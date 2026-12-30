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

from collections.abc import Mapping
from typing import Any

from mirage.core.render.json import compact_json_text
from mirage.utils.activity import Activity
from mirage.workspace.agent.descriptions import source_hints
from mirage.workspace.agent.operations import same_operation
from mirage.workspace.agent.types import MCPTool, ToolResult
from mirage.workspace.tools.catalog import select_tools
from mirage.workspace.tools.constants import SEARCH_LIMIT
from mirage.workspace.workspace import Session, Workspace


class DeferredTools:
    """Offer one conversation the MCP operations it has discovered.

    Args:
        session (Session | Workspace): the session or a workspace whose
            current default session controls visibility and execution.
    """

    def __init__(self, session: Session | Workspace) -> None:
        self._session = (
            session if isinstance(session, Session) else Session(session, None)
        )
        self._selected: dict[str, tuple[Activity | None, tuple[str, ...]]] = {}

    def _search(self, hints: str) -> MCPTool:
        description = (
            "Find tools by name or keyword. Matching tools become "
            "available on your next turn."
        )
        return MCPTool(
            name="tools_search",
            description=f"{description}\n{hints}" if hints else description,
            input_schema={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "pattern": r"\S",
                        "maxLength": 256,
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "default": SEARCH_LIMIT,
                    },
                },
                "required": ["query"],
                "additionalProperties": False,
            },
            execute=self._load,
        )

    async def _load(self, args: Mapping[str, Any]) -> ToolResult:
        if not isinstance(args, Mapping) or args.keys() - {"query", "limit"}:
            return ToolResult("Expected query and optional limit", True)
        await self._session._loaded()
        entries = self._session._tool_catalog()
        try:
            matches = select_tools(
                entries,
                args.get("query", ""),
                cli=False,
                mcp=True,
                code_mode=False,
                limit=args.get("limit", SEARCH_LIMIT),
            )
        except ValueError as exc:
            return ToolResult(str(exc), True)
        names = []
        for entry in matches:
            if entry.mcp is not None:
                self._selected[entry.mcp] = (entry.fn.owner, entry.fn.words)
                names.append(entry.mcp)
        return ToolResult(
            compact_json_text({"items": [{"mcp": name} for name in names]})
        )

    async def list(self) -> list[MCPTool]:
        """Return search and the matching tools that are still available."""
        await self._session._loaded()
        visible = self._session._bound_tools("mcp")
        tools = [self._search(source_hints(visible.values()))]
        for name, (owner, words) in tuple(self._selected.items()):
            fn = visible.get(name)
            if same_operation(fn, owner, words):
                tools.append(self._session.tools._mcp_tool(fn))
            else:
                del self._selected[name]
        return tools

    async def call(
        self, name: str, arguments: Mapping[str, Any]
    ) -> ToolResult:
        """Invoke an operation loaded in this conversation.

        Args:
            name (str): tool name from the model.
            arguments (Mapping[str, Any]): JSON arguments from the model.
        """
        if name == "tools_search":
            return await self._load(arguments)
        if name not in self._selected:
            return ToolResult(f"{name}: tool unavailable", True)
        owner, words = self._selected[name]
        return await self._session.tools._invoke_mcp(
            name, owner, words, arguments
        )
