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

import asyncio
import logging
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Mapping,
)
from contextlib import (
    AbstractAsyncContextManager,
    AsyncExitStack,
    asynccontextmanager,
)
from typing import Any, TypeVar

import anyio
import jsonschema
from mcp.server import (
    InitializationOptions,
    NotificationOptions,
    Server,
    ServerRequestContext,
)
from mcp.server.subscriptions import (
    InMemorySubscriptionBus,
    ListenHandler,
    ServerEvent,
    ToolsListChanged,
)
from mcp.shared.exceptions import MCPError
from mcp.types import (
    INVALID_PARAMS,
    CallToolRequestParams,
    CallToolResult,
    ListToolsResult,
    PaginatedRequestParams,
    SubscriptionsListenRequestParams,
    SubscriptionsListenResult,
    TextContent,
    Tool,
    ToolAnnotations,
)
from mcp.types.version import HANDSHAKE_PROTOCOL_VERSIONS
from referencing import Registry
from referencing.exceptions import Unresolvable

from mirage import __version__
from mirage.core.render.json import compact_json_text
from mirage.execution.types import MachineName
from mirage.resources.refs import connection_refs
from mirage.server.errors import HttpError, fs_error, param_of
from mirage.server.io_serde import (
    answered,
    body_of,
    checked,
    explanation_to_dict,
)
from mirage.server.mcp.progress import McpToolOperations, OutputProgress
from mirage.server.routers.machines import to_finding
from mirage.server.vfs_calls import VFS_CALLS, VfsCall, schema_of
from mirage.types import JsonValue
from mirage.workspace.agent.descriptions import (
    CODE_EXECUTE_DESCRIPTION,
    CODE_EXECUTE_INPUT,
    CODE_WAIT_DESCRIPTION,
    CODE_WAIT_INPUT,
    EDIT_DESCRIPTION,
    EDIT_INPUT,
    GLOB_DESCRIPTION,
    GLOB_INPUT,
    GREP_DESCRIPTION,
    GREP_INPUT,
    LS_DESCRIPTION,
    LS_INPUT,
    READ_DESCRIPTION,
    READ_INPUT,
    SHELL_DESCRIPTION,
    SHELL_INPUT,
    WRITE_DESCRIPTION,
    WRITE_INPUT,
)
from mirage.workspace.agent.operations import MirageToolOperations
from mirage.workspace.agent.types import MCPTool, ToolResult
from mirage.workspace.workspace import Session, Workspace

logger = logging.getLogger(__name__)

T = TypeVar("T")

READ_ONLY = ToolAnnotations(read_only_hint=True)

TOOLS = [
    Tool(
        name="shell",
        description=SHELL_DESCRIPTION,
        input_schema=SHELL_INPUT,
    ),
    Tool(
        name="read",
        description=READ_DESCRIPTION,
        annotations=READ_ONLY,
        input_schema=READ_INPUT,
    ),
    Tool(
        name="write",
        description=WRITE_DESCRIPTION,
        input_schema=WRITE_INPUT,
    ),
    Tool(
        name="edit",
        description=EDIT_DESCRIPTION,
        input_schema=EDIT_INPUT,
    ),
    Tool(
        name="ls",
        description=LS_DESCRIPTION,
        annotations=READ_ONLY,
        input_schema=LS_INPUT,
    ),
    Tool(
        name="grep",
        description=GREP_DESCRIPTION,
        annotations=READ_ONLY,
        input_schema=GREP_INPUT,
    ),
    Tool(
        name="glob",
        description=GLOB_DESCRIPTION,
        annotations=READ_ONLY,
        input_schema=GLOB_INPUT,
    ),
    Tool(
        name="code_execute",
        description=CODE_EXECUTE_DESCRIPTION,
        input_schema=CODE_EXECUTE_INPUT,
    ),
    Tool(
        name="code_wait",
        description=CODE_WAIT_DESCRIPTION,
        input_schema=CODE_WAIT_INPUT,
    ),
]


EXPLAIN: dict[str, JsonValue] = {
    "type": "boolean",
    "description": "Answer what the call would do instead of doing it.",
}


def _explainable(schema: Mapping[str, JsonValue]) -> dict[str, JsonValue]:
    properties = schema["properties"]
    if not isinstance(properties, dict):
        raise TypeError("an input schema lists its properties")
    return {**schema, "properties": {**properties, "explain": EXPLAIN}}


EXPLAINED_SHELL = Tool(
    name="shell",
    description=SHELL_DESCRIPTION,
    input_schema=_explainable(SHELL_INPUT),
)

DISCOVERY_TOOLS = [
    Tool(
        name="tools_list",
        description=(
            "List tool sources visible in this session and the interfaces enabled "
            "for each one."
        ),
        annotations=READ_ONLY,
        input_schema={
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": False,
        },
    ),
    Tool(
        name="tools_search",
        description=(
            "Find operations, schemas and read-only hints by keyword. "
            "Omit filters for all interfaces or combine them to match any."
        ),
        annotations=READ_ONLY,
        input_schema={
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": (
                        "A few words of the name, description or parameters, and "
                        'the source, such as "linear create issue".'
                    ),
                    "pattern": "\\S",
                    "maxLength": 256,
                },
                "cli": {
                    "type": "boolean",
                    "description": "Include shell commands.",
                },
                "mcp": {
                    "type": "boolean",
                    "description": "Include individual MCP tools.",
                },
                "code_mode": {
                    "type": "boolean",
                    "description": "Include Code Mode functions.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum results. Defaults to 8.",
                    "minimum": 1,
                    "maximum": 100,
                },
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    ),
]

MANAGEMENT_TOOLS = [
    Tool(
        name="tools_add",
        description=(
            "Add sources to the running workspace for all sessions. Use the tools "
            "map from workspace YAML. Only the host can attach a connection."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "tools": {
                    "type": "object",
                    "description": (
                        "Entries keyed by source name, e.g. "
                        '{"repo":{"source":{"cli":"git"},"interfaces":{"mcp":true}}}.'
                    ),
                    "minProperties": 1,
                    "additionalProperties": {
                        "type": "object",
                        "required": ["source"],
                        "properties": {
                            "source": {
                                "type": "object",
                                "description": (
                                    "One of cli, graphql, mcp, openapi, "
                                    "functions, script or program."
                                ),
                                "minProperties": 1,
                                "maxProperties": 1,
                            },
                            "interfaces": {
                                "type": "object",
                                "description": (
                                    "Choose how agents can call this source."
                                ),
                                "properties": {
                                    "cli": {
                                        "type": ["boolean", "string"],
                                        "description": (
                                            "Enable the command or set its alias."
                                        ),
                                    },
                                    "mcp": {"type": "boolean"},
                                    "code_mode": {"type": "boolean"},
                                },
                                "additionalProperties": False,
                            },
                            "config": {"type": "object"},
                            "machine": {"type": "string"},
                            "runtime": {"type": ["string", "null"]},
                        },
                        "additionalProperties": False,
                    },
                }
            },
            "required": ["tools"],
            "additionalProperties": False,
        },
    ),
    Tool(
        name="tools_remove",
        description=(
            "Remove a source and all its operations from the running workspace "
            "for all sessions."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": (
                        "Source name from tools_list, independent of the shell "
                        "alias."
                    ),
                    "minLength": 1,
                }
            },
            "required": ["name"],
            "additionalProperties": False,
        },
    ),
]

DOCTOR_TOOL = Tool(
    name="doctor",
    description=(
        "Check what each machine the workspace runs programs on has of what "
        "Mirage needs there, changing nothing: whether it answers, what "
        "serving the workspace there takes, whether its runs join a cgroup. "
        "Each finding names its fix. A machine that reaching would start, "
        "such as an E2B sandbox not running for the workspace, is not checked."
    ),
    annotations=READ_ONLY,
    input_schema={
        "type": "object",
        "properties": {
            "machine": {
                "type": "string",
                "description": "Only this machine, as provider:name.",
            }
        },
        "additionalProperties": False,
    },
)

VFS_TOOLS: dict[str, tuple[Tool, VfsCall]] = {
    f"vfs_{call.name}": (
        Tool(
            name=f"vfs_{call.name}",
            description=call.description,
            input_schema=_explainable(schema_of(call)),
        ),
        call,
    )
    for call in VFS_CALLS
}


def _builtins(names: tuple[str, ...], all_calls: bool) -> list[Tool]:
    tools = [tool for tool in TOOLS if tool.name in names]
    if not all_calls:
        return tools
    return [EXPLAINED_SHELL if t.name == "shell" else t for t in tools] + [
        *(tool for tool, _ in VFS_TOOLS.values()),
        DOCTOR_TOOL,
    ]


async def listed_tools(
    ops: MirageToolOperations,
    *,
    all_calls: bool = False,
    extra: tuple[Tool, ...] = (),
) -> list[Tool]:
    """List the current session's tools with the agent-facing Code Mode schema.

    Args:
        ops (MirageToolOperations): the session's tool table.
        all_calls (bool): include the VFS calls, explain and doctor.
        extra (tuple[Tool, ...]): additional operations served by this transport.
    """
    names = await ops.offered()
    tools = [
        tool.model_copy(update={"description": ops.shell_description})
        if tool.name == "shell"
        else tool
        for tool in _builtins(names, all_calls)
    ]
    tools.extend(extra)
    code = ops.code_tool() if "code_execute" in names else None
    if code is not None:
        tools = [
            Tool(
                name=code.name,
                description=code.description,
                input_schema=code.input_schema,
            )
            if tool.name == code.name
            else tool
            for tool in tools
        ]
    reserved = {tool.name for tool in TOOLS + tools}
    tools.extend(
        Tool.model_validate(tool.definition)
        if tool.definition is not None
        else Tool(
            name=tool.name,
            description=tool.description,
            input_schema=tool.input_schema,
        )
        for tool in ops.mcp.values()
        if tool.name not in reserved
    )
    return tools


async def resolve_tool(
    ops: MirageToolOperations, name: str, *, all_calls: bool = False
) -> Tool | MCPTool | None:
    """Resolve a visible tool with its full wire schema, including runtime.

    Args:
        ops (MirageToolOperations): the session's tool table.
        name (str): the requested name.
        all_calls (bool): include the VFS calls, explain and doctor.
    """
    for tool in _builtins(await ops.offered(), all_calls):
        if tool.name == name:
            return tool
    if any(tool.name == name for tool in TOOLS):
        return None
    return ops.mcp.get(name)


def tool_input_error(
    tool: Tool | MCPTool, arguments: Mapping[str, Any]
) -> tuple[str, str] | None:
    """Check a tool input without fetching remote schema references.

    Args:
        tool (Tool | MCPTool): the visible tool.
        arguments (Mapping[str, Any]): the call's arguments.

    Returns:
        tuple[str, str] | None: the validation message and field, if invalid.
    """
    try:
        jsonschema.validate(arguments, tool.input_schema, registry=Registry())
    except jsonschema.ValidationError as exc:
        why = "input does not match the schema"
        required = tool.input_schema.get("required")
        if isinstance(required, list):
            for key in required:
                if isinstance(key, str) and key not in arguments:
                    why = f"'{key}' is a required property"
                    break
        return (
            f"Invalid arguments for tool {tool.name}: {why}",
            param_of(list(exc.absolute_path)),
        )
    except (jsonschema.SchemaError, Unresolvable) as exc:
        logger.debug(
            "invalid input schema for %s: %s", tool.name, type(exc).__name__
        )
        return f"Invalid input schema for tool {tool.name}", ""
    return None


def tool_response(result: ToolResult) -> dict[str, JsonValue]:
    """Serialize a tool result for HTTP and RPC.

    Args:
        result (ToolResult): the tool's text and any native MCP result.
    """
    body: dict[str, JsonValue] = {
        "text": result.text,
        "is_error": result.is_error,
    }
    if result.mcp is not None:
        body["mcp"] = result.mcp
    if result.cell_id is not None:
        body["cell_id"] = result.cell_id
    return body


def _to_mcp(result: ToolResult) -> CallToolResult:
    if result.mcp is not None:
        return CallToolResult.model_validate(result.mcp)
    return CallToolResult(
        content=[TextContent(type="text", text=result.text)],
        is_error=result.is_error,
        structured_content=(
            {"cell_id": result.cell_id} if result.cell_id is not None else None
        ),
    )


def _json(value: JsonValue, is_error: bool = False) -> CallToolResult:
    text = compact_json_text(value)
    return _to_mcp(ToolResult(text, is_error))


class ToolNotifications(Server[dict[str, Any]]):
    """Serve tool changes on a subscription or a legacy duplex connection."""

    def __init__(
        self,
        name: str,
        *,
        version: str,
        on_list_tools: Callable[
            [ServerRequestContext, PaginatedRequestParams | None],
            Awaitable[ListToolsResult],
        ],
        on_call_tool: Callable[
            [ServerRequestContext, CallToolRequestParams],
            Awaitable[CallToolResult],
        ],
        watch: Callable[
            [], AbstractAsyncContextManager[AsyncIterator[ServerEvent]]
        ],
    ) -> None:
        self._watch = watch

        async def listing(
            ctx: ServerRequestContext, params: PaginatedRequestParams | None
        ) -> ListToolsResult:
            if (
                ctx.protocol_version in HANDSHAKE_PROTOCOL_VERSIONS
                and ctx.request is None
            ):
                state = ctx.lifespan_context
                async with state["lock"]:
                    if not state.get("watching"):
                        await state["tasks"].start(self._legacy, ctx)
                        state["watching"] = True
            return await on_list_tools(ctx, params)

        super().__init__(
            name,
            version=version,
            lifespan=self._lifetime,
            on_list_tools=listing,
            on_call_tool=on_call_tool,
            on_subscriptions_listen=self.listen,
        )

    def create_initialization_options(
        self,
        notification_options: NotificationOptions | None = None,
        experimental_capabilities: dict[str, dict[str, Any]] | None = None,
        extensions: dict[str, dict[str, Any]] | None = None,
    ) -> InitializationOptions:
        return super().create_initialization_options(
            notification_options or NotificationOptions(tools_changed=True),
            experimental_capabilities,
            extensions,
        )

    @asynccontextmanager
    async def _lifetime(
        self, server: Server[dict[str, Any]]
    ) -> AsyncIterator[dict[str, Any]]:
        async with anyio.create_task_group() as tasks:
            try:
                yield {"tasks": tasks, "lock": asyncio.Lock()}
            finally:
                tasks.cancel_scope.cancel()

    async def _legacy(
        self,
        ctx: ServerRequestContext,
        *,
        task_status: anyio.abc.TaskStatus[None],
    ) -> None:
        async with self._watch() as changes:
            task_status.started()
            async for _ in changes:
                await ctx.session.send_tool_list_changed()

    async def listen(
        self,
        ctx: ServerRequestContext,
        params: SubscriptionsListenRequestParams,
        *,
        stopping: asyncio.Event | None = None,
    ) -> SubscriptionsListenResult:
        """Subscribe before acknowledging so no change is lost during setup.

        Args:
            ctx (ServerRequestContext): The subscribe request's stream.
            params (SubscriptionsListenRequestParams): The events requested.
            stopping (asyncio.Event | None): Ends HTTP streams before the
                server waits for connections to close.
        """
        bus = InMemorySubscriptionBus()
        handler = ListenHandler(bus)
        async with (
            AsyncExitStack() as stack,
            anyio.create_task_group() as tasks,
        ):
            if params.notifications.tools_list_changed:
                changes = await stack.enter_async_context(self._watch())

                async def forward() -> None:
                    try:
                        async for change in changes:
                            await bus.publish(change)
                    finally:
                        handler.close()

                tasks.start_soon(forward)
            if stopping is not None:

                async def close_on_shutdown() -> None:
                    await stopping.wait()
                    handler.close()

                tasks.start_soon(close_on_shutdown)
            try:
                result = await handler(ctx, params)
            finally:
                tasks.cancel_scope.cancel()
        return result


class MirageMcpServer:
    """Serves one workspace's tools over the MCP protocol.

    The handlers are bound methods handed to the SDK's constructor, so
    the tool table stays readable and nothing nests.
    With ``all_calls`` it also serves each ``session.vfs`` call as a
    ``vfs_<call>`` tool, and ``shell`` and every ``vfs_<call>`` take
    ``explain``, as the HTTP routes do.

    Args:
        workspace (Workspace): The workspace to serve.
        stale_write_protection (bool): False lets an agent overwrite a
            file that changed since it read it.
        name (str): Server name advertised to the client.
        version (str): Server version advertised to the client.
        session_id (str | None): The session the tools act as; None is
            the workspace's default session.
        operations (MirageToolOperations | None): The tool table to
            serve; a streaming table for the session when None. The
            daemon passes one that runs each call through its API.
        all_calls (bool): Also serve the VFS calls and explain.
        manage_tools (bool): Let trusted clients add and remove workspace sources.
    """

    def __init__(
        self,
        workspace: Workspace,
        stale_write_protection: bool = True,
        name: str = "mirage",
        version: str = __version__,
        session_id: str | None = None,
        operations: MirageToolOperations | None = None,
        all_calls: bool = False,
        manage_tools: bool = False,
    ) -> None:
        session = Session(workspace, session_id)
        self._session = session
        self._workspace = workspace
        self._all_calls = all_calls
        self._manage_tools = manage_tools
        if operations is not None:
            self._ops = operations
        else:
            self._ops = McpToolOperations(
                workspace, session_id, stale_write_protection
            )
        self.server = ToolNotifications(
            name,
            version=version,
            on_list_tools=self.list_tools,
            on_call_tool=self.call_tool,
            watch=self._watch,
        )

    @asynccontextmanager
    async def _watch(self) -> AsyncIterator[AsyncIterator[ServerEvent]]:
        loop = asyncio.get_running_loop()
        changed = asyncio.Event()

        def wake() -> None:
            loop.call_soon_threadsafe(changed.set)

        async def events() -> AsyncIterator[ServerEvent]:
            previous = initial
            while True:
                await changed.wait()
                changed.clear()
                if self._workspace._shutting_down or not any(
                    session is current
                    for current in self._workspace.list_sessions()
                ):
                    return
                tools = await listed_tools(self._ops)
                if tools != previous:
                    previous = tools
                    yield ToolsListChanged()

        unsubscribe = self._workspace.on_tools_changed(wake)
        try:
            initial = await listed_tools(self._ops)
            session = self._session.state
            yield events()
        finally:
            unsubscribe()

    async def hop(self, work: Coroutine[Any, Any, T]) -> T:
        """Run a Session call where the workspace lives.

        Args:
            work (Coroutine[Any, Any, T]): the call.

        Returns:
            T: its result.
        """
        return await work

    def _catalog(
        self, ctx: ServerRequestContext[dict[str, Any]]
    ) -> tuple[Tool, ...]:
        if self._can_manage(ctx):
            return (*DISCOVERY_TOOLS, *MANAGEMENT_TOOLS)
        return tuple(DISCOVERY_TOOLS)

    def _can_manage(self, ctx: ServerRequestContext[dict[str, Any]]) -> bool:
        return self._manage_tools

    async def _change_tools(
        self,
        ctx: ServerRequestContext[dict[str, Any]],
        name: str,
        arguments: dict[str, Any],
    ) -> None:
        if name == "tools_add":
            await self._workspace.add_tools(arguments["tools"])
        else:
            await self._workspace.remove_tool(arguments["name"])

    async def list_tools(
        self,
        ctx: ServerRequestContext[dict[str, Any]],
        params: PaginatedRequestParams | None,
    ) -> ListToolsResult:
        """Report the tool table.

        Args:
            ctx (ServerRequestContext[dict[str, Any]]): The request context.
            params (PaginatedRequestParams | None): The page cursor;
                every tool fits on one page.

        Returns:
            ListToolsResult: The tools the session's profile leaves it,
                then the VFS calls when this server serves them.
        """
        return ListToolsResult(
            tools=await listed_tools(
                self._ops, all_calls=self._all_calls, extra=self._catalog(ctx)
            )
        )

    async def call_tool(
        self,
        ctx: ServerRequestContext[dict[str, Any]],
        params: CallToolRequestParams,
    ) -> CallToolResult:
        """Run one tool call.

        A tool this server does not serve, or one the session's profile
        does not leave it, is a protocol error, as the TypeScript twin
        answers it. Arguments outside the tool's input
        schema and a raised exception are the tool's answer, with
        `is_error` set, so the agent reads them and can retry. A VFS
        call and an explanation answer JSON, as the HTTP routes do; a
        failed VFS call answers the HTTP route's error body.

        Args:
            ctx (ServerRequestContext[dict[str, Any]]): The request
                context; unused.
            params (CallToolRequestParams): The tool name and arguments.

        Returns:
            CallToolResult: The tool's answer.

        Raises:
            MCPError: The tool name is not one this server serves.
        """
        catalog = self._catalog(ctx)
        tool: Tool | MCPTool | None = next(
            (t for t in catalog if t.name == params.name), None
        )
        if tool is None:
            tool = await resolve_tool(
                self._ops, params.name, all_calls=self._all_calls
            )
        if tool is None:
            raise MCPError(INVALID_PARAMS, f"Tool {params.name} not found")
        arguments = params.arguments or {}
        if params.name == "tools_add" and connection_refs(arguments):
            return _to_mcp(
                ToolResult("Only the host can attach a connection.", True)
            )
        issue = tool_input_error(tool, arguments)
        if issue is not None:
            return _to_mcp(
                ToolResult(f"Input validation error: {issue[0]}", True)
            )
        try:
            if tool in DISCOVERY_TOOLS:
                items = (
                    await self._ops.list()
                    if params.name == "tools_list"
                    else await self._ops.search(**arguments)
                )
                payload: dict[str, Any] = {"items": items}
                return CallToolResult(
                    content=[
                        TextContent(
                            type="text", text=compact_json_text(payload)
                        )
                    ],
                    structured_content=payload,
                )
            if tool in MANAGEMENT_TOOLS:
                await self._change_tools(ctx, params.name, arguments)
                text = (
                    "Added tools."
                    if params.name == "tools_add"
                    else "Removed tool source."
                )
                return _to_mcp(ToolResult(text, False))
            if not isinstance(tool, Tool):

                async def execute() -> ToolResult:
                    return await tool.execute(arguments)

                return _to_mcp(await self.hop(execute()))
            explain = arguments.get("explain", False)
            given = {k: v for k, v in arguments.items() if k != "explain"}
            if params.name in VFS_TOOLS:
                call = VFS_TOOLS[params.name][1]
                return _json(
                    body_of(
                        call,
                        await self.hop(
                            answered(
                                self._session,
                                call,
                                checked(call, given),
                                explain,
                            )
                        ),
                        explain,
                    )
                )
            if tool is DOCTOR_TOOL:
                machine = given.get("machine")
                where = None if machine is None else MachineName.parse(machine)
                found = await self.hop(self._workspace.doctor(where))
                return _json(
                    {
                        "items": [
                            to_finding(f).model_dump(mode="json")
                            for f in found
                        ]
                    }
                )
            if tool is EXPLAINED_SHELL and explain:
                said = await self.hop(
                    self._session.explain.shell(given["command"])
                )
                return _json(explanation_to_dict(said))
            if params.name in (
                "shell",
                "code_execute",
                "code_wait",
            ) and isinstance(self._ops, McpToolOperations):
                token = (
                    ctx.meta.get("progress_token")
                    if ctx.meta is not None
                    else None
                )
                progress = None
                if isinstance(token, (str, int)):

                    async def send(value: float, message: str) -> None:
                        await ctx.session.report_progress(
                            value, message=message
                        )

                    progress = OutputProgress(send)
                if params.name == "shell":
                    return _to_mcp(
                        await self._ops.shell(given["command"], progress)
                    )
                if progress is not None:
                    return _to_mcp(
                        await self.hop(
                            self._ops.code(params.name, given, progress)
                        )
                    )
            return _to_mcp(await self._ops.call(params.name, given))
        except Exception as exc:
            if tool in MANAGEMENT_TOOLS:
                logger.debug(
                    "mcp tool %s failed: %s", params.name, type(exc).__name__
                )
                reason = (
                    exc.code.value
                    if isinstance(exc, HttpError)
                    else "check the source name and configuration"
                )
                return _to_mcp(
                    ToolResult(f"{params.name} failed: {reason}", True)
                )
            logger.debug("mcp tool %s failed", params.name, exc_info=True)
            if isinstance(tool, Tool) and params.name in VFS_TOOLS:
                return _json(fs_error(exc).record(), True)
            return _to_mcp(ToolResult(str(exc), True))
