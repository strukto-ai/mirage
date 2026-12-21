# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import json
from typing import Any

from agents import (
    AgentBase,
    CustomTool,
    FunctionTool,
    ModelBehaviorError,
    RunContextWrapper,
)
from agents.mcp import MCPServer
from agents.tool_context import ToolContext
from mcp.types import (
    CallToolResult,
    GetPromptResult,
    ListPromptsResult,
    TextContent,
    Tool,
)

from mirage.agents.deferred import DeferredTools
from mirage.runtime.types import CodeRuntime
from mirage.workspace.agent.operations import code_mode as bind_code_mode
from mirage.workspace.workspace import Session, Workspace


class _DeferredServer(MCPServer):
    """In-process tool provider refreshed by the runner on each turn."""

    def __init__(self, session: Session | Workspace) -> None:
        super().__init__(use_structured_content=True)
        self._tools = DeferredTools(session)

    @property
    def name(self) -> str:
        return "mirage"

    async def connect(self) -> None:
        """The session already owns the connections."""

    async def cleanup(self) -> None:
        """Leave the caller's workspace open."""

    async def list_tools(
        self,
        run_context: RunContextWrapper[Any] | None = None,
        agent: AgentBase[Any] | None = None,
    ) -> list[Tool]:
        _ = run_context, agent
        return [
            Tool.model_validate(tool.definition)
            if tool.definition
            else Tool(
                name=tool.name,
                description=tool.description,
                input_schema=tool.input_schema,
            )
            for tool in await self._tools.list()
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None,
        meta: dict[str, Any] | None = None,
    ) -> CallToolResult:
        result = await self._tools.call(tool_name, arguments or {})
        if result.mcp is not None:
            return CallToolResult.model_validate(result.mcp)
        return CallToolResult(
            content=[TextContent(type="text", text=result.text)],
            is_error=result.is_error,
        )

    async def list_prompts(self) -> ListPromptsResult:
        return ListPromptsResult(prompts=[])

    async def get_prompt(
        self, name: str, arguments: dict[str, Any] | None = None
    ) -> GetPromptResult:
        raise ValueError("Mirage does not serve prompts")


def deferred_tools(session: Session | Workspace) -> MCPServer:
    """Pass one instance per conversation to Agent(mcp_servers=[...]).

    Args:
        session (Session | Workspace): session whose individual MCP tools the
            agent can discover, or a workspace for its default session.
    """
    return _DeferredServer(session)


def code_mode(
    session: Session | Workspace, runtime: CodeRuntime | None = None
) -> CustomTool | FunctionTool:
    """Give an OpenAI agent one tool for running code in a Mirage session.

    With QuickJS as the sole or pinned runtime in Codex mode, Responses
    receives ``exec``, a custom tool taking raw JavaScript. Other bindings
    use the ``code_execute`` function with JSON arguments.

    Pass ``tools=[code_mode(session)]`` to ``Agent`` after installing the
    workspace's CLIs. The program shares files, permissions and stored
    values with other calls in the same session.

    Args:
        session (Session | Workspace): A loaded session or a workspace
            to use its default session.
        runtime (CodeRuntime | None): Pin ``monty`` or ``quickjs``, or let
            the agent choose when both are available.

    Raises:
        ValueError: The session cannot run code on the requested runtime.
    """
    code = bind_code_mode(session, runtime)
    if code.raw_js:

        async def execute(_context: ToolContext[Any], source: str) -> str:
            result = await code.execute({"code": source})
            if result.is_error:
                return f"Script failed\n{result.text}"
            return result.text

        intro, _, details = code.description.partition("\n")
        return CustomTool(
            name="exec",
            description=(
                f"{intro}\n"
                "- Accepts raw JavaScript source text, not JSON, quoted "
                "strings, or markdown code fences.\n"
                f"{details}"
            ),
            format={
                "type": "grammar",
                "syntax": "lark",
                "definition": "start: SOURCE\nSOURCE: /[\\s\\S]+/\n",
            },
            on_invoke_tool=execute,
        )

    async def invoke(_context: ToolContext[Any], arguments: str) -> str:
        try:
            args = json.loads(arguments)
        except json.JSONDecodeError as exc:
            raise ModelBehaviorError(
                "code_execute expects JSON arguments"
            ) from exc
        return (await code.execute(args)).text

    return FunctionTool(
        name=code.name,
        description=code.description,
        params_json_schema=code.input_schema,
        on_invoke_tool=invoke,
    )
