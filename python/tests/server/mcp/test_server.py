import asyncio
import json

import pytest
from mcp import Client
from mcp.server.subscriptions import ToolsListChanged
from mcp.shared.exceptions import MCPError
from mcp.types import INVALID_PARAMS, CallToolResult, TextContent, Tool

from mirage import (
    CLI,
    RAMVFS,
    CLIHandler,
    CommandSpec,
    IOResult,
    MountMode,
    Workspace,
    functions_cli,
)
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.mcp.types import MCPTool as NativeMCPTool
from mirage.commands.types import Context
from mirage.core.api.base import ConfigClient
from mirage.runtime.python.monty import MontyRuntime
from mirage.server.mcp.server import MirageMcpServer, listed_tools
from mirage.server.vfs_calls import VFS_CALLS
from mirage.types import JsonValue, PathSpec
from mirage.workspace.agent.descriptions import SHELL_DESCRIPTION
from mirage.workspace.agent.operations import MirageToolOperations
from mirage.workspace.agent.types import MCPTool, ToolResult
from mirage.workspace.tools.constants import MCP_TOOL_NAMES


async def list_tools(server: MirageMcpServer) -> list[Tool]:
    async with Client(server.server) as client:
        return (await client.list_tools()).tools


async def call_tool(
    server: MirageMcpServer, name: str, arguments: dict
) -> CallToolResult:
    async with Client(server.server) as client:
        return await client.call_tool(name, arguments)


@pytest.fixture
def workspace():
    return Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)


@pytest.fixture
def server(workspace):
    return MirageMcpServer(workspace)


@pytest.mark.asyncio
async def test_lists_the_tools(server):
    tools = await list_tools(server)
    assert sorted(t.name for t in tools) == [
        "edit",
        "glob",
        "grep",
        "ls",
        "read",
        "shell",
        "tools_list",
        "tools_search",
        "write",
    ]


@pytest.mark.asyncio
async def test_tool_changes_notify_current_subscribers(server, workspace):
    async with (
        asyncio.timeout(10),
        Client(server.server) as client,
        client.listen(tools_list_changed=True) as changes,
    ):
        assert client.server_capabilities.tools.list_changed
        await workspace.add_tools(
            {"repo": {"source": {"cli": "git"}, "interfaces": {"mcp": True}}}
        )
        assert isinstance(await anext(changes), ToolsListChanged)
        assert "mcp__repo__version" in {
            t.name for t in (await client.list_tools()).tools
        }
        await workspace.set_session_profile(
            workspace.default_session_id, {"commands": {"repo": "deny"}}
        )
        assert isinstance(await anext(changes), ToolsListChanged)
        assert "mcp__repo__version" not in {
            t.name for t in (await client.list_tools()).tools
        }
        await workspace.set_session_profile(workspace.default_session_id, {})
        assert isinstance(await anext(changes), ToolsListChanged)
        release = workspace.clis()["repo"].activity.acquire()
        removing = asyncio.create_task(workspace.remove_tool("repo"))
        try:
            assert isinstance(await anext(changes), ToolsListChanged)
            assert not removing.done()
            assert "mcp__repo__version" not in {
                t.name for t in (await client.list_tools()).tools
            }
        finally:
            release()
            await removing
        await workspace.close()
        assert await anext(changes, None) is None


@pytest.mark.asyncio
async def test_tool_changes_ignore_hidden_sources(workspace):
    workspace.create_session("reader", profile={"commands": {"repo": "deny"}})
    server = MirageMcpServer(workspace, session_id="reader")
    async with (
        asyncio.timeout(10),
        Client(server.server) as client,
        client.listen(tools_list_changed=True) as changes,
    ):
        await workspace.add_tools(
            {"repo": {"source": {"cli": "git"}, "interfaces": {"mcp": True}}}
        )
        assert not any(
            t.name.startswith("mcp__repo__")
            for t in (await client.list_tools()).tools
        )
        await workspace.close()
        assert await anext(changes, None) is None


@pytest.mark.asyncio
async def test_catalog_validates_before_changing_the_workspace(workspace):
    server = MirageMcpServer(workspace, manage_tools=True)
    async with Client(server.server) as client:
        tools = (await client.list_tools()).tools
        assert {t.name for t in tools if t.name.startswith("tools_")} == set(
            MCP_TOOL_NAMES
        )
        for name, args in [
            ("tools_list", {"session_id": "other"}),
            ("tools_search", {"query": " "}),
            ("tools_search", {"query": "git", "limit": 101}),
            ("tools_search", {"query": "git", "mcp": "false"}),
            ("tools_add", {"tools": {}}),
            (
                "tools_add",
                {
                    "tools": {
                        "gh": {"source": {"cli": "gh"}, "connection": "work"}
                    }
                },
            ),
            ("tools_remove", {"name": ""}),
        ]:
            assert (await client.call_tool(name, args)).is_error
        repo = {"source": {"cli": "git"}}
        invalid = {"source": {"cli": "private-value"}}
        failed = await client.call_tool(
            "tools_add", {"tools": {"repo": repo, "bad": invalid}}
        )
        assert (
            failed.is_error and "private-value" not in failed.content[0].text
        )
        assert await workspace.tools.list() == []
        assert not (
            await client.call_tool("tools_add", {"tools": {"repo": repo}})
        ).is_error
        assert (await workspace.tools.list())[0]["name"] == "repo"
        assert not (
            await client.call_tool("tools_remove", {"name": "repo"})
        ).is_error
        assert await workspace.tools.list() == []


@pytest.mark.asyncio
async def test_read_only_tools_are_annotated(server):
    annotations = {
        t.name: t.annotations and t.annotations.read_only_hint
        for t in await list_tools(server)
    }
    assert annotations["tools_list"] is True
    assert annotations["tools_search"] is True
    assert annotations["read"] is True
    assert annotations["ls"] is True
    assert annotations["grep"] is True
    assert annotations["glob"] is True
    assert annotations["shell"] is None
    assert annotations["write"] is None
    assert annotations["edit"] is None


@pytest.mark.asyncio
async def test_every_tool_declares_its_required_arguments(server):
    # write and edit take one change or a list of them, so neither form's
    # fields are required at the top; each list item requires its own.
    tools = {t.name: t.input_schema for t in await list_tools(server)}
    required = {name: schema["required"] for name, schema in tools.items()}
    assert required["shell"] == ["command"]
    assert required["read"] == ["path"]
    assert required["write"] == []
    assert required["edit"] == []
    assert required["ls"] == ["path"]
    assert required["grep"] == ["pattern", "path"]
    assert required["glob"] == ["pattern"]
    files = tools["write"]["properties"]["files"]["items"]
    edits = tools["edit"]["properties"]["edits"]["items"]
    assert files["required"] == ["path", "content"]
    assert edits["required"] == ["path", "old_string", "new_string"]


@pytest.mark.asyncio
async def test_read_and_edit_advertise_their_argument_types(server):
    tools = {t.name: t for t in await list_tools(server)}
    read = tools["read"].input_schema["properties"]
    edit = tools["edit"].input_schema["properties"]
    assert read["path"]["type"] == "string"
    assert (read["offset"]["type"], read["offset"]["minimum"]) == (
        "integer",
        0,
    )
    assert (read["limit"]["type"], read["limit"]["minimum"]) == ("integer", 1)
    assert edit["replace_all"]["type"] == "boolean"
    for tool in tools.values():
        for name, prop in tool.input_schema["properties"].items():
            assert prop["description"], (tool.name, name)


@pytest.mark.asyncio
async def test_call_shell(server):
    result = await call_tool(server, "shell", {"command": "echo hi"})
    assert "hi" in result.content[0].text
    assert result.is_error is False


@pytest.mark.asyncio
async def test_call_write_then_read(server):
    written = await call_tool(
        server, "write", {"path": "/a.txt", "content": "x\ny\n"}
    )
    assert written.is_error is False
    read = await call_tool(server, "read", {"path": "/a.txt"})
    assert read.content[0].text == "     1\tx\n     2\ty\n"


@pytest.mark.asyncio
async def test_call_read_offset_and_limit(server):
    await call_tool(
        server, "write", {"path": "/m.txt", "content": "a\nb\nc\n"}
    )
    read = await call_tool(
        server, "read", {"path": "/m.txt", "offset": 1, "limit": 1}
    )
    assert read.content[0].text == "     2\tb\n"


@pytest.mark.asyncio
async def test_call_edit(server, workspace):
    await workspace.vfs.write("/e.txt", b"foo bar")
    result = await call_tool(
        server,
        "edit",
        {"path": "/e.txt", "old_string": "bar", "new_string": "qux"},
    )
    assert result.is_error is False
    assert await workspace.vfs.read("/e.txt") == b"foo qux"


@pytest.mark.asyncio
async def test_call_ls_and_grep(server):
    await call_tool(
        server, "write", {"path": "/d/a.txt", "content": "needle\n"}
    )
    listing = await call_tool(server, "ls", {"path": "/d"})
    assert "a.txt" in listing.content[0].text
    found = await call_tool(server, "grep", {"pattern": "needle", "path": "/"})
    assert "needle" in found.content[0].text
    globbed = await call_tool(server, "glob", {"pattern": "**/*.txt"})
    assert globbed.content[0].text == "/d/a.txt\n"


@pytest.mark.asyncio
async def test_failure_sets_is_error(server):
    result = await call_tool(server, "read", {"path": "/missing.txt"})
    assert result.is_error is True
    assert "not found" in result.content[0].text


@pytest.mark.asyncio
async def test_unknown_tool_is_a_protocol_error(server):
    async with Client(server.server) as client:
        with pytest.raises(MCPError) as caught:
            await client.call_tool("nope", {})
    assert caught.value.code == INVALID_PARAMS
    assert caught.value.message == "Tool nope not found"


@pytest.mark.asyncio
async def test_missing_argument_is_an_error_result(server):
    result = await call_tool(server, "read", {})
    assert result.is_error is True
    assert result.content[0].text == (
        "Input validation error: Invalid arguments for tool read: "
        "'path' is a required property"
    )


@pytest.mark.asyncio
async def test_argument_outside_the_schema_is_an_error_result(server):
    result = await call_tool(server, "read", {"path": "/a.txt", "offset": -1})
    assert result.is_error is True
    assert "Input validation error" in result.content[0].text


def test_server_advertises_name_and_version(workspace):
    from mirage import __version__

    server = MirageMcpServer(workspace)
    assert server.server.name == "mirage"
    assert server.server.version == __version__


@pytest.mark.asyncio
async def test_stale_write_protection_reaches_the_tools(workspace):
    server = MirageMcpServer(workspace, stale_write_protection=False)
    await workspace.vfs.write("/a.txt", b"hello world")
    await call_tool(server, "read", {"path": "/a.txt"})
    await workspace.vfs.write("/a.txt", b"hello there")
    result = await call_tool(
        server,
        "edit",
        {"path": "/a.txt", "old_string": "hello", "new_string": "goodbye"},
    )
    assert result.is_error is False


@pytest.mark.asyncio
async def test_a_profile_narrows_the_tool_list():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    ws.create_session("ro", profile={"mounts": {"/": "read"}})
    server = MirageMcpServer(ws, session_id="ro")
    assert [t.name for t in await list_tools(server)] == [
        "shell",
        "read",
        "ls",
        "grep",
        "glob",
        "tools_list",
        "tools_search",
    ]
    async with Client(server.server) as client:
        with pytest.raises(MCPError) as caught:
            await client.call_tool("write", {"path": "/x", "content": "y"})
    assert caught.value.message == "Tool write not found"


ORDERS = """
def quote(weight: float, service: str = "standard") -> dict:
    \"\"\"Price a shipment.\"\"\"
    return {"service": service, "price": weight * 5}
"""


@pytest.mark.asyncio
async def test_code_execute_is_offered_once_a_sandbox_runs_programs(server):
    assert {"code_execute", "code_wait"}.isdisjoint(
        t.name for t in await list_tools(server)
    )
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"py": MontyRuntime()},
    )
    ws.register_cli("orders", functions_cli(ORDERS))
    coding = MirageMcpServer(ws)
    tools = {t.name: t for t in await list_tools(coding)}
    assert "code_execute" in tools
    said = tools["code_execute"].description or ""
    assert "Python" in said and "JavaScript" not in said
    assert "await tool_search(" in said and "- orders — " in said
    assert "mcp__orders__quote" not in said
    schema = tools["code_execute"].input_schema
    assert schema["required"] == ["code"]
    assert set(schema["properties"]) == {
        "code",
        "yield_time_ms",
        "max_output_tokens",
    }
    assert tools["code_wait"].input_schema["required"] == ["cell_id"]
    result = await call_tool(
        coding,
        "code_execute",
        {
            "code": "said = await mcp__orders__quote(weight=2)\n"
            "print(said['isError'], said['content'][0]['text'])",
        },
    )
    assert result.is_error is False
    assert result.content[0].text == (
        'False {"service": "standard", "price": 10}\n'
    )
    started = await call_tool(
        coding, "code_execute", {"code": "print(42)", "yield_time_ms": 0}
    )
    assert started.structured_content is not None
    cell_id = started.structured_content["cell_id"]
    result = await call_tool(coding, "code_wait", {"cell_id": cell_id})
    assert result.content[0].text == "Script completed\n42\n"
    assert result.structured_content is None
    await ws.close()


@pytest.mark.asyncio
async def test_mcp_serves_only_visible_operations_and_keeps_their_arguments():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"py": MontyRuntime()},
    )
    ws.register_cli(
        "orders",
        functions_cli('''
def quote(weight: float, explain: bool = False) -> dict:
    """Price a shipment."""
    return {"price": weight * 5, "explain": explain}

def cancel():
    """Cancel a shipment."""
    return "cancelled"
'''),
        code_mode=False,
        mcp=True,
    )
    ws.create_session(
        "agent", profile={"commands": {"orders": {"cancel": "deny"}}}
    )
    server = MirageMcpServer(ws, session_id="agent", all_calls=True)
    try:
        async with Client(server.server) as client:
            tools = (await client.list_tools()).tools
            visible = [tool for tool in tools if tool.name.startswith("mcp__")]
            assert [tool.name for tool in visible] == ["mcp__orders__quote"]
            search = await client.call_tool(
                "tools_search", {"query": "orders"}
            )
            assert [
                row["mcp"] for row in search.structured_content["items"]
            ] == ["mcp__orders__quote"]
            assert visible[0].description == "Price a shipment."
            assert visible[0].input_schema["required"] == ["weight"]
            assert len(tools) == len({tool.name for tool in tools})
            missing = await client.call_tool("mcp__orders__quote", {})
            assert missing.is_error and "weight" in missing.content[0].text
            result = await client.call_tool(
                "mcp__orders__quote", {"weight": 2, "explain": True}
            )
            assert not result.is_error
            assert json.loads(result.content[0].text) == {
                "price": 10,
                "explain": True,
            }
            with pytest.raises(MCPError, match="not found"):
                await client.call_tool("mcp__orders__cancel", {})
            await ws.unregister_cli("orders")
            with pytest.raises(MCPError, match="not found"):
                await client.call_tool("mcp__orders__quote", {"weight": 2})
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mcp_lists_cli_result_schema_and_returns_structured_content(
    workspace: Workspace,
) -> None:
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {"id": {"type": "integer"}},
    }
    reply = '{"id": 42}'

    async def order(
        _client: ConfigClient,
        _paths: list[PathSpec],
        _texts: list[str],
        _ctx: Context,
    ) -> tuple[bytes, IOResult]:
        return reply.encode(), IOResult()

    cli = CLI(
        spec=CommandSpec(
            name="orders",
            subcommands=(CommandSpec(name="get"), CommandSpec(name="create")),
        ),
        handlers={
            "get": CLIHandler(fn=order, output_schema=schema),
            "create": CLIHandler(fn=order, write=True, output_schema=schema),
        },
    )
    workspace.register_cli("orders", cli, mcp=True)
    server = MirageMcpServer(workspace)
    try:
        async with Client(server.server) as client:
            tools = {t.name: t for t in (await client.list_tools()).tools}
            get = tools["mcp__orders__get"]
            assert get.output_schema == schema
            assert get.annotations is not None
            assert get.annotations.read_only_hint is True
            create = tools["mcp__orders__create"]
            assert create.output_schema == schema
            assert not (
                create.annotations and create.annotations.read_only_hint
            )
            result = await client.call_tool(get.name, {})
            assert not result.is_error
            assert isinstance(result.content[0], TextContent)
            assert result.content[0].text == reply
            assert result.structured_content == {"id": 42}
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_native_mcp_keeps_metadata_and_structured_results(
    workspace, monkeypatch
):
    definition = {
        "name": "list-items",
        "title": "Items",
        "description": "List items.",
        "inputSchema": {
            "type": "object",
            "properties": {"explain": {"type": "boolean"}},
        },
        "outputSchema": {
            "type": "object",
            "properties": {"ok": {"type": "boolean"}},
        },
        "annotations": {"readOnlyHint": True},
        "_meta": {"example.com/key": "value"},
    }
    response = {
        "content": [{"type": "text", "text": "OK"}],
        "structuredContent": {"ok": True},
        "_meta": {"example.com/cursor": 42},
    }

    async def execute(arguments):
        assert arguments == {"explain": True}
        return ToolResult("flattened", mcp=response)

    operations = workspace.tools
    native = MCPTool(
        definition["description"],
        definition["inputSchema"],
        execute,
        definition["name"],
        definition=definition,
    )
    shadow = MCPTool("Shadow", definition["inputSchema"], execute, "vfs_read")
    invalid_schema = {"type": "object", "$ref": "#/missing"}
    broken = MCPTool("Broken", invalid_schema, execute, "broken")
    direct = {tool.name: tool for tool in (native, shadow, broken)}
    monkeypatch.setattr(type(operations), "mcp", property(lambda self: direct))
    server = MirageMcpServer(workspace, operations=operations, all_calls=True)
    async with Client(server.server) as client:
        tools = (await client.list_tools()).tools
        reads = [tool for tool in tools if tool.name == "vfs_read"]
        assert len(reads) == 1
        assert "path" in reads[0].input_schema["properties"]
        invalid = await client.call_tool("vfs_read", {})
        assert invalid.is_error and "path" in invalid.content[0].text
        invalid = await client.call_tool(broken.name, {})
        assert (
            invalid.is_error
            and "Invalid input schema" in invalid.content[0].text
        )
        listed = next(t for t in tools if t.name == native.name)
        assert (
            listed.model_dump(by_alias=True, exclude_none=True) == definition
        )
        rejected = await client.call_tool(
            native.name, {"explain": "private-value"}
        )
        assert (
            rejected.is_error
            and "private-value" not in rejected.content[0].text
        )
        result = await client.call_tool(native.name, {"explain": True})
        wire = result.model_dump(by_alias=True, exclude_none=True)
        assert wire["content"] == response["content"]
        assert wire["structuredContent"] == response["structuredContent"]
        assert wire["_meta"]["example.com/cursor"] == 42


@pytest.mark.asyncio
async def test_a_profile_that_denies_the_interpreter_loses_code_execute():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"py": MontyRuntime()},
    )
    ws.create_session("plain", profile={"commands": {"python3": "deny"}})
    server = MirageMcpServer(ws, session_id="plain")
    assert "code_execute" not in [t.name for t in await list_tools(server)]


@pytest.mark.asyncio
async def test_the_tool_list_is_read_on_every_request():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    # The server is built before the session exists, as it is for a
    # stored session that loads later: the list still follows its profile.
    server = MirageMcpServer(ws, session_id="late")
    ws.create_session("late", profile={"mounts": {"/": "read"}})
    assert "write" not in [t.name for t in await list_tools(server)]


class _Apart(MirageToolOperations):
    @property
    def shell_description(self) -> str:
        return "Each call has a shell of its own."


@pytest.mark.asyncio
@pytest.mark.parametrize("all_calls", [False, True])
async def test_the_tool_table_says_what_shell_tells_the_model(
    workspace, all_calls
):
    async def told(ops: MirageToolOperations) -> Tool:
        tools = await listed_tools(ops, all_calls=all_calls)
        return next(tool for tool in tools if tool.name == "shell")

    assert (await told(workspace.tools)).description == SHELL_DESCRIPTION
    session = await workspace.session(workspace.default_session_id)
    own = await told(_Apart(session))
    assert own.description == "Each call has a shell of its own."
    assert own.input_schema["required"] == ["command"]


@pytest.mark.asyncio
async def test_all_calls_preserves_native_tools_with_the_same_names(workspace):
    normal = await list_tools(MirageMcpServer(workspace))
    full = await list_tools(MirageMcpServer(workspace, all_calls=True))
    names = {t.name for t in full} - {t.name for t in normal}
    source = MCPSource(
        "Vendor",
        tuple(
            NativeMCPTool(name, "Vendor", {"type": "object"}, {})
            for name in sorted(names)
        ),
    )
    workspace.registry.tools.install_source(
        "vendor", source, {"url": "https://example.invalid"}
    )
    try:
        for all_calls in (False, True):
            server = MirageMcpServer(workspace, all_calls=all_calls)
            listed = {t.name: t.description for t in await list_tools(server)}
            for name in names:
                assert listed[f"mcp__vendor__{name}"] == "Vendor"
                assert (name in listed) == all_calls
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_all_calls_serves_the_vfs_calls_and_explain(workspace):
    server = MirageMcpServer(workspace, all_calls=True)
    tools = {
        t.name: t.input_schema["properties"] for t in await list_tools(server)
    }
    assert len(tools) == 9 + len(VFS_CALLS) + 1
    assert "explain" in tools["shell"] and "explain" in tools["vfs_write"]
    assert "explain" not in tools["read"]
    await call_tool(server, "vfs_write", {"path": "/a", "data": "aGk="})
    read = await call_tool(server, "vfs_read", {"path": "/a"})
    missing = await call_tool(server, "vfs_read", {"path": "/nope"})
    line = await call_tool(
        server, "shell", {"command": "rm /a", "explain": True}
    )
    unlink = await call_tool(
        server, "vfs_unlink", {"path": "/a", "explain": True}
    )
    assert json.loads(read.content[0].text) == {"data": "aGk="}
    assert (
        json.loads(unlink.content[0].text)["explanation"]["call"] == "unlink"
    )
    assert missing.is_error is True
    assert json.loads(missing.content[0].text)["errno"] == "ENOENT"
    assert json.loads(line.content[0].text)["outcome"] == "allow"
    assert await workspace.vfs.exists("/a")
    # The doctor answers the HTTP route's findings; the workspace's own
    # host is all this one runs programs on.
    doctor = await call_tool(server, "doctor", {})
    [host] = json.loads(doctor.content[0].text)["items"]
    assert (host["check"], host["state"], host["fix"]) == (
        "reachable",
        "ok",
        None,
    )
    assert host["machine"].startswith("host:")


@pytest.mark.asyncio
async def test_code_progress_ends_at_yield_and_buffers_later_notifications():
    ready = asyncio.Event()
    release = asyncio.Event()
    monty = MontyRuntime()
    monty.external_lookup = {"ready": ready.wait, "release": release.wait}
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[monty])
    updates = []

    async def progress(value, total, message):
        updates.append((value, total, message))
        ready.set()

    server = MirageMcpServer(ws)
    try:
        async with asyncio.timeout(5), Client(server.server) as client:
            started = await client.call_tool(
                "code_execute",
                {
                    "code": "notify('first')\nawait ready()\nyield_control()\n"
                    "await release()\nnotify('late')"
                },
                progress_callback=progress,
                meta={"progress_token": "code-test"},
            )
            assert started.structured_content is not None
            assert started.content[0].text.endswith("[Notification] first\n")
            release.set()
            result = await client.call_tool(
                "code_wait", {"cell_id": started.structured_content["cell_id"]}
            )
            assert result.content[0].text == (
                "Script completed\n[Notification] late\n"
            )
            assert updates == [(1, None, "[Notification] first")]
            plain = await client.call_tool(
                "code_execute", {"code": "notify('plain')"}
            )
            assert plain.content[0].text == "[Notification] plain\n"
    finally:
        ready.set()
        release.set()
        await ws.close()


@pytest.mark.asyncio
async def test_progress_previews_arrive_before_completion_and_keep_final_result(
    workspace,
):
    updates = []
    first = asyncio.Event()

    async def progress(value, total, message):
        updates.append((value, total, message))
        first.set()

    server = MirageMcpServer(workspace)
    async with Client(server.server) as client:
        task = asyncio.create_task(
            client.call_tool(
                "shell",
                {
                    "command": (
                        "echo ready; while [ ! -f /gate ]; do sleep 0.01; done; "
                        "echo problem >&2; false"
                    )
                },
                progress_callback=progress,
                meta={"progress_token": "preview-test"},
            )
        )
        try:
            await asyncio.wait_for(first.wait(), 5)
            assert not task.done()
            await workspace.vfs.write("/gate", b"ready")
            result = await asyncio.wait_for(task, 5)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    assert result.content[0].text == "ready\n\nproblem\n"
    assert result.is_error
    assert updates[0] == (1, None, "[stdout] ready\n")
    assert any(item[2] == "[stderr] problem\n" for item in updates)
    assert [item[0] for item in updates] == list(range(1, len(updates) + 1))
