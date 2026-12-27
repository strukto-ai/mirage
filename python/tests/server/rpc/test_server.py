import asyncio
import base64
import json
from unittest.mock import AsyncMock

import pytest

from mirage import MountMode, Workspace
from mirage.runtime.python.monty import MontyRuntime
from mirage.server.rpc import server as rpc_server
from mirage.server.rpc.server import MirageRpcServer
from mirage.vfs.ram import RAMVFS


def server() -> MirageRpcServer:
    return MirageRpcServer(Workspace({"/": RAMVFS()}, mode=MountMode.WRITE))


async def call(rpc: MirageRpcServer, method: str, params: dict) -> dict:
    response = await rpc.handle(
        {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    )
    assert response is not None
    return response


def b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


@pytest.mark.asyncio
async def test_initialize_names_the_session_and_the_methods():
    rpc = server()
    result = (await call(rpc, "initialize", {}))["result"]
    assert result["protocol_version"] == "1"
    assert result["session_id"] == rpc.session_id
    assert "shell" in result["methods"]
    assert "vfs/read" in result["methods"]


@pytest.mark.asyncio
async def test_shell_answers_like_session_shell():
    rpc = server()
    result = (await call(rpc, "shell", {"command": "echo hi; echo err >&2"}))[
        "result"
    ]
    assert result["exit_code"] == 0
    assert result["stdout"] == "hi\n"
    assert result["stderr"] == "err\n"
    stdin = await call(rpc, "shell", {"command": "wc -c", "stdin": b64("abc")})
    assert stdin["result"]["stdout"].strip() == "3"


@pytest.mark.asyncio
async def test_vfs_methods_mirror_the_ops():
    rpc = server()
    assert (await call(rpc, "vfs/mkdir", {"path": "/d"}))["result"] == {}
    await call(rpc, "vfs/write", {"path": "/d/a.txt", "data": b64("one\n")})
    await call(rpc, "vfs/append", {"path": "/d/a.txt", "data": b64("two\n")})
    read = (await call(rpc, "vfs/read", {"path": "/d/a.txt"}))["result"][
        "data"
    ]
    assert base64.b64decode(read) == b"one\ntwo\n"
    sliced = await call(
        rpc, "vfs/read", {"path": "/d/a.txt", "offset": 4, "size": 3}
    )
    assert base64.b64decode(sliced["result"]["data"]) == b"two"
    stat = (await call(rpc, "vfs/stat", {"path": "/d/a.txt"}))["result"][
        "entry"
    ]
    assert stat["type"] == "file"
    assert stat["size"] == 8
    listed = (await call(rpc, "vfs/readdir", {"path": "/d"}))["result"][
        "items"
    ]
    assert [name.rsplit("/", 1)[-1] for name in listed] == ["a.txt"]
    await call(rpc, "vfs/rename", {"src": "/d/a.txt", "dst": "/d/b.txt"})
    await call(rpc, "vfs/truncate", {"path": "/d/b.txt", "length": 3})
    assert (await call(rpc, "vfs/exists", {"path": "/d/b.txt"}))["result"] == {
        "exists": True
    }
    await call(rpc, "vfs/unlink", {"path": "/d/b.txt"})
    await call(rpc, "vfs/rmdir", {"path": "/d"})
    assert (await call(rpc, "vfs/exists", {"path": "/d"}))["result"] == {
        "exists": False
    }


@pytest.mark.asyncio
async def test_code_tool_uses_the_session_schema():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        rpc = MirageRpcServer(ws)
        code, wait = (await call(rpc, "tools/list", {}))["result"]["tools"][
            -2:
        ]
        assert wait["name"] == "code_wait"
        assert code["name"] == "code_execute"
        assert "print(value)" in code["description"]
        assert code["inputSchema"]["required"] == ["code"]
        result = await call(rpc, "tools/code_execute", {"code": "print(42)"})
        assert result["result"] == {"text": "42\n", "is_error": False}
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_tools_are_the_mcp_tools():
    rpc = server()
    tools = (await call(rpc, "tools/list", {}))["result"]["tools"]
    assert [t["name"] for t in tools] == [
        "shell",
        "read",
        "write",
        "edit",
        "ls",
        "grep",
        "glob",
    ]
    written = await call(
        rpc,
        "tools/call",
        {"name": "write", "arguments": {"path": "/n.txt", "content": "x\n"}},
    )
    assert written["result"] == {"text": "Written: /n.txt", "is_error": False}
    bad = await call(rpc, "tools/call", {"name": "read", "arguments": {}})
    assert bad["error"]["code"] == -32602


@pytest.mark.asyncio
async def test_rpc_does_not_send_a_resolved_call_to_a_reinstalled_source(
    monkeypatch,
):
    ws = Workspace({})
    try:
        rpc = MirageRpcServer(ws)
        tools = {
            "repo": {"source": {"cli": "git"}, "interfaces": {"mcp": True}}
        }
        await ws.add_tools(tools)
        resolve = rpc_server.resolve_tool

        async def replace_after_resolution(operations, name):
            tool = await resolve(operations, name)
            await ws.remove_tool("repo")
            await ws.add_tools(tools)
            return tool

        request = {"name": "mcp__repo__version", "arguments": {}}
        with monkeypatch.context() as patch:
            patch.setattr(rpc_server, "resolve_tool", replace_after_resolution)
            stale = await call(rpc, "tools/call", request)
        assert stale["result"] == {
            "text": "mcp__repo__version: tool unavailable",
            "is_error": True,
        }
        fresh = await call(rpc, "tools/call", request)
        assert fresh["result"]["text"].startswith("git version ")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_errors_carry_codes_and_the_errno():
    rpc = server()
    missing = await call(rpc, "vfs/read", {"path": "/nope"})
    assert missing["error"]["code"] == -32004
    assert missing["error"]["data"]["errno"] == "ENOENT"
    unknown = await call(rpc, "nope", {})
    assert unknown["error"]["code"] == -32601
    typed = await call(rpc, "vfs/read", {"path": 3})
    assert typed["error"]["code"] == -32602
    assert await rpc.handle({"jsonrpc": "2.0", "method": "shell"}) is None


@pytest.mark.asyncio
async def test_unknown_failure_is_redacted_in_message_and_data(monkeypatch):
    monkeypatch.setattr(
        "mirage.server.rpc.server.answered",
        AsyncMock(side_effect=RuntimeError("token=secret")),
    )
    result = await call(server(), "vfs/read", {"path": "/x"})
    assert result["error"] == {
        "code": -32603,
        "message": "internal server error",
        "data": {"code": "internal", "message": "internal server error"},
    }


@pytest.mark.asyncio
async def test_a_message_without_jsonrpc_2_0_runs_nothing():
    rpc = server()
    await call(rpc, "vfs/write", {"path": "/keep.txt", "data": b64("x")})
    refused = await rpc.handle(
        {"id": 2, "method": "vfs/unlink", "params": {"path": "/keep.txt"}}
    )
    assert refused is not None
    assert refused["error"]["code"] == -32600
    kept = await call(rpc, "vfs/exists", {"path": "/keep.txt"})
    assert kept["result"] == {"exists": True}


@pytest.mark.asyncio
async def test_serve_answers_lines_and_cancels_a_running_request():
    rpc = server()
    lines: asyncio.Queue[str] = asyncio.Queue()
    out: list[dict] = []

    async def write_line(text: str) -> None:
        out.append(json.loads(text))

    serving = asyncio.create_task(rpc.serve(lines.get, write_line))
    await lines.put(
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "shell",
                "params": {"command": "sleep 20"},
            }
        )
        + "\n"
    )
    await lines.put(
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "shell",
                "params": {"command": "echo fast"},
            }
        )
        + "\n"
    )
    await asyncio.sleep(0.3)
    await lines.put(
        json.dumps(
            {
                "jsonrpc": "2.0",
                "method": "$/cancelRequest",
                "params": {"id": 1},
            }
        )
        + "\n"
    )
    await lines.put("not json\n")
    await lines.put("")
    await asyncio.wait_for(serving, 5)
    by_id = {message.get("id"): message for message in out}
    assert by_id[1]["error"]["code"] == -32800
    assert by_id[None]["error"]["code"] == -32700
    assert 2 in by_id


@pytest.mark.asyncio
async def test_open_stdin_reads_what_stdin_write_sends():
    rpc = server()
    running = asyncio.create_task(
        rpc.handle(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "shell",
                "params": {"command": "cat", "open_stdin": True},
            }
        )
    )
    await asyncio.sleep(0)
    for word in ("one\n", "two\n"):
        written = await call(rpc, "stdin/write", {"id": 7, "data": b64(word)})
        assert written["result"] is None
    assert (await call(rpc, "stdin/close", {"id": 7}))["result"] is None
    response = await asyncio.wait_for(running, 5)
    assert response is not None
    assert response["result"]["stdout"] == "one\ntwo\n"
    gone = await call(rpc, "stdin/write", {"id": 7, "data": b64("x")})
    assert gone["error"]["code"] == -32004


@pytest.mark.asyncio
async def test_open_stdin_refuses_stdin_and_explain():
    rpc = server()
    both = await call(
        rpc, "shell", {"command": "cat", "open_stdin": True, "stdin": b64("x")}
    )
    assert both["error"]["code"] == -32602
    explained = await call(
        rpc, "shell", {"command": "cat", "open_stdin": True, "explain": True}
    )
    assert explained["error"]["code"] == -32602


@pytest.mark.asyncio
async def test_a_cancelled_stdin_write_stops_waiting():
    rpc = server()
    running = asyncio.create_task(
        rpc.handle(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "shell",
                "params": {"command": "sleep 0.2; cat", "open_stdin": True},
            }
        )
    )
    await asyncio.sleep(0)
    write = asyncio.create_task(
        rpc.handle(
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "stdin/write",
                "params": {"id": 7, "data": b64("x" * (1024 * 1024))},
            }
        )
    )
    await asyncio.sleep(0.05)
    assert not write.done()
    write.cancel()
    with pytest.raises(asyncio.CancelledError):
        await write
    await call(rpc, "stdin/close", {"id": 7})
    await asyncio.wait_for(running, 5)
