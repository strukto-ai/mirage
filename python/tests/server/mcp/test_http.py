import asyncio
import json
import os
import socket
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from unittest import mock

import httpx
import httpx2
import pytest
import uvicorn
from fastapi import FastAPI
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from mcp.server.subscriptions import ToolsListChanged
from mcp.server.transport_security import DEFAULT_MAX_REQUEST_BODY_SIZE
from mcp.shared.exceptions import MCPError
from mcp.types import INVALID_PARAMS, CallToolResult

from mirage.policy.types import Deny
from mirage.server import build_app
from mirage.server.auth import AuthConfig, AuthMode
from mirage.server.env import (
    ENV_GRACEFUL_TIMEOUT,
    ENV_HOME,
    ENV_WORKER_TYPE,
    ENV_WORKERS,
)

CONFIG = {"config": {"mounts": {"/": {"vfs": "ram", "mode": "WRITE"}}}}


@asynccontextmanager
async def daemon(
    tmp_path, auth_config: AuthConfig | None = None
) -> AsyncIterator[tuple[str, FastAPI]]:
    app = build_app(pid_file=tmp_path / "daemon.pid", auth_config=auth_config)
    server = uvicorn.Server(
        uvicorn.Config(
            app, host="127.0.0.1", port=0, log_level="warning", ws="none"
        )
    )
    task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    try:
        yield f"http://127.0.0.1:{port}", app
    finally:
        server.should_exit = True
        await task


async def create_workspace(base: str) -> str:
    async with httpx.AsyncClient(base_url=base) as http:
        created = await http.post("/v1/workspaces", json=CONFIG)
    assert created.status_code == 201
    return created.json()["id"]


async def call(url: str, name: str, arguments: dict) -> CallToolResult:
    async with Client(url) as client:
        return await client.call_tool(name, arguments)


@pytest.mark.asyncio
async def test_serves_the_tools(tmp_path):
    async with daemon(tmp_path) as (base, _):
        url = f"{base}/v1/workspaces/{await create_workspace(base)}/mcp"
        async with Client(url) as client:
            tools = sorted(t.name for t in (await client.list_tools()).tools)
            written = await client.call_tool(
                "write", {"path": "/a.txt", "content": "hi\n"}
            )
            read = await client.call_tool("read", {"path": "/a.txt"})
    assert tools == [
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
    assert written.is_error is False
    assert read.content[0].text == "     1\thi\n"


@pytest.mark.asyncio
async def test_code_progress_is_flushed_on_the_request_loop(tmp_path):
    updates = []

    async def progress(value, total, message):
        updates.append(message)

    async with daemon(tmp_path) as (base, _):
        config = {
            "mounts": {"/": {"vfs": "ram", "mode": "EXEC"}},
            "machines": {"py": {"provider": "in_process", "runtime": "monty"}},
        }
        async with httpx.AsyncClient(base_url=base) as http:
            created = await http.post(
                "/v1/workspaces", json={"config": config}
            )
        wid = created.json()["id"]
        async with Client(f"{base}/v1/workspaces/{wid}/mcp") as client:
            result = await client.call_tool(
                "code_execute",
                {"code": "notify('ready')\nprint(42)"},
                progress_callback=progress,
                meta={"progress_token": "code-http"},
            )
            assert result.content[0].text == "[Notification] ready\n42\n"
            assert updates == ["[Notification] ready"]
            started = await client.call_tool(
                "code_execute",
                {"code": "notify('after')", "yield_time_ms": 0},
                progress_callback=progress,
                meta={"progress_token": "code-yield"},
            )
            assert started.structured_content is not None
            done = await client.call_tool(
                "code_wait", {"cell_id": started.structured_content["cell_id"]}
            )
            assert (
                done.content[0].text
                == "Script completed\n[Notification] after\n"
            )
            assert updates == ["[Notification] ready"]


@pytest.mark.asyncio
async def test_the_session_outlives_each_request(tmp_path):
    async with daemon(tmp_path) as (base, _):
        url = f"{base}/v1/workspaces/{await create_workspace(base)}/mcp"
        await call(url, "shell", {"command": "mkdir /d && cd /d"})
        pwd = await call(url, "shell", {"command": "pwd"})
    assert pwd.content[0].text == "/d\n"


@pytest.mark.asyncio
async def test_session_id_names_the_session(tmp_path):
    async with daemon(tmp_path) as (base, _):
        workspace_id = await create_workspace(base)
        async with httpx.AsyncClient(base_url=base) as http:
            await http.post(
                f"/v1/workspaces/{workspace_id}/sessions",
                json={"session_id": "agent"},
            )
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        await call(
            f"{url}?session_id=agent",
            "shell",
            {"command": "mkdir /d && cd /d"},
        )
        named = await call(
            f"{url}?session_id=agent", "shell", {"command": "pwd"}
        )
        default = await call(url, "shell", {"command": "pwd"})
    assert named.content[0].text == "/d\n"
    assert default.content[0].text == "/\n"


@pytest.mark.asyncio
async def test_a_read_guards_the_next_requests_edit(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        await call(url, "write", {"path": "/a.txt", "content": "first"})
        await call(url, "read", {"path": "/a.txt"})
        runner = app.state.registry.get(workspace_id).runner
        await runner.call(runner.ws.vfs.write("/a.txt", b"external"))
        stale = await call(
            url,
            "edit",
            {"path": "/a.txt", "old_string": "external", "new_string": "x"},
        )
    assert stale.is_error is True
    assert "changed since it was read" in stale.content[0].text


@pytest.mark.asyncio
async def test_an_unknown_workspace_or_session_is_not_found(tmp_path):
    async with daemon(tmp_path) as (base, _):
        workspace_id = await create_workspace(base)
        async with httpx.AsyncClient(base_url=base) as http:
            workspace = await http.post("/v1/workspaces/nope/mcp", json={})
            session = await http.post(
                f"/v1/workspaces/{workspace_id}/mcp?session_id=nope", json={}
            )
    assert workspace.status_code == 404
    assert workspace.json()["error"]["message"] == "workspace not found"
    assert session.status_code == 404
    assert session.json()["error"]["message"] == "session not found"


@pytest.mark.asyncio
async def test_mcp_add_applies_workspace_admission_before_install(tmp_path):
    async with daemon(tmp_path) as (base, app):
        root = f"{base}/v1/workspaces/{await create_workspace(base)}"
        args = {"tools": {"repo": {"source": {"cli": "git"}}}}
        async with Client(f"{root}/mcp?manage_tools=true") as client:
            with mock.patch.object(
                app.state.registry,
                "refusal",
                return_value=Deny("private-value"),
            ) as refusal:
                failed = await client.call_tool("tools_add", args)
                refusal.assert_awaited_once_with(args, None)
            assert failed.is_error
            assert "policy_refused" in failed.content[0].text
            assert "private-value" not in failed.content[0].text
            assert (
                await client.call_tool("tools_list", {})
            ).structured_content == {"items": []}


@pytest.mark.asyncio
async def test_manage_tools_is_opt_in_and_scoped_to_the_connection(tmp_path):
    async with daemon(tmp_path) as (base, _):
        url = f"{base}/v1/workspaces/{await create_workspace(base)}/mcp"
        block = {
            "source": {"cli": "git"},
            "interfaces": {"cli": "vcs", "mcp": True},
        }
        args = {"tools": {"repo": block}}
        async with (
            Client(f"{url}?calls=all&manage_tools=true") as manager,
            Client(f"{url}?calls=all") as reader,
        ):
            names = {t.name for t in (await manager.list_tools()).tools}
            assert {"tools_add", "tools_remove", "vfs_read"} <= names
            for op, body in [
                ("tools_add", args),
                ("tools_remove", {"name": "repo"}),
            ]:
                with pytest.raises(MCPError, match="not found"):
                    await reader.call_tool(op, body)
            gh = {"source": {"cli": "gh"}, "connection": "work"}
            refused = await manager.call_tool(
                "tools_add", {"tools": {"gh": gh}}
            )
            assert refused.is_error
            assert refused.content[0].text == (
                "Only the host can attach a connection."
            )
            assert not (await manager.call_tool("tools_add", args)).is_error
            assert (await manager.call_tool("tools_add", args)).is_error
            result = await reader.call_tool("tools_list", {})
            payload = json.loads(result.content[0].text)
            assert result.structured_content == payload
            assert [row["name"] for row in payload["items"]] == ["repo"]
            query = {"query": "vcs version", "mcp": True, "limit": 1}
            match = await reader.call_tool("tools_search", query)
            (row,) = match.structured_content["items"]
            assert row["mcp"] == "mcp__repo__version" and "cli" not in row
            result = await reader.call_tool(row["mcp"], {})
            assert result.content[0].text.startswith("git version ")
            assert (
                await manager.call_tool("tools_remove", {"name": "vcs"})
            ).is_error
            assert not (
                await manager.call_tool("tools_remove", {"name": "repo"})
            ).is_error
            assert (
                await reader.call_tool("tools_search", query)
            ).structured_content == {"items": []}
        async with httpx.AsyncClient() as http:
            for value in ("yes", "false&manage_tools=true"):
                refused = await http.post(
                    f"{url}?manage_tools={value}", json={}
                )
                assert refused.status_code == 400


@pytest.mark.asyncio
async def test_disconnecting_listener_releases_workspace(
    tmp_path, monkeypatch
):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        ws = app.state.registry.get(workspace_id).runner.ws
        subscribe = ws.on_tools_changed
        released = asyncio.Event()

        def track(callback):
            unsubscribe = subscribe(callback)

            def release():
                unsubscribe()
                released.set()

            return release

        monkeypatch.setattr(ws, "on_tools_changed", track)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        async with asyncio.timeout(10), Client(url) as client:
            async with client.listen(tools_list_changed=True) as changes:
                assert changes.honored.tools_list_changed
            await released.wait()
            assert (await client.list_tools()).tools


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "endpoint, workers", [(True, 1), (False, 1), (True, 2)]
)
async def test_daemon_ends_subscriptions_before_waiting_for_http(
    tmp_path, endpoint, workers
):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        base = f"http://127.0.0.1:{listener.getsockname()[1]}"
        server = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "uvicorn",
            "mirage.server.daemon:app",
            "--fd",
            str(listener.fileno()),
            "--log-level",
            "warning",
            pass_fds=(listener.fileno(),),
            env={
                **os.environ,
                ENV_HOME: str(tmp_path),
                ENV_GRACEFUL_TIMEOUT: "5" if endpoint else "0",
                ENV_WORKERS: str(workers),
                ENV_WORKER_TYPE: "thread",
            },
        )
    try:
        async with (
            asyncio.timeout(20),
            httpx.AsyncClient(base_url=base, timeout=15) as http,
        ):
            created = await http.post("/v1/workspaces", json=CONFIG)
            assert created.status_code == 201, created.text
            url = f"{base}/v1/workspaces/{created.json()['id']}/mcp"
            async with (
                Client(url) as client,
                client.listen(tools_list_changed=True) as changes,
                client.listen(prompts_list_changed=True) as other,
            ):
                if endpoint:
                    result = await http.post("/v1/daemon/shutdown")
                    assert result.json()["pid"] == server.pid
                else:
                    server.terminate()
                assert await anext(changes, None) is None
                assert await anext(other, None) is None
                await server.wait()
                assert not (tmp_path / "daemon.pid").exists()
    finally:
        if server.returncode is None:
            server.kill()
            await server.wait()


@pytest.mark.asyncio
async def test_draining_refuses_new_subscriptions(tmp_path):
    async with daemon(tmp_path) as (base, app):
        url = f"{base}/v1/workspaces/{await create_workspace(base)}/mcp"
        app.state.registry.draining = True
        async with httpx.AsyncClient() as http:
            response = await http.post(
                url,
                json={
                    "jsonrpc": "2.0",
                    "method": "subscriptions/listen",
                    "id": 1,
                    "params": {"notifications": {"toolsListChanged": True}},
                },
            )
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "shutting_down"


@pytest.mark.asyncio
async def test_an_existing_mcp_session_sees_live_registrations(tmp_path):
    async with daemon(tmp_path) as (base, _):
        root = f"/v1/workspaces/{await create_workspace(base)}"
        async with (
            asyncio.timeout(10),
            Client(f"{base}{root}/mcp") as client,
            client.listen(tools_list_changed=True) as changes,
            httpx.AsyncClient(base_url=base) as http,
        ):
            name = "mcp__repo__version"
            assert name not in [
                t.name for t in (await client.list_tools()).tools
            ]
            block = {
                "source": {"cli": "git"},
                "interfaces": {"cli": False, "mcp": True},
            }
            r = await http.post(
                f"{root}/tools", json={"tools": {"repo": block}}
            )
            assert r.status_code == 204, r.text
            assert isinstance(await anext(changes), ToolsListChanged)
            assert name in [t.name for t in (await client.list_tools()).tools]
            result = await client.call_tool(name, {})
            assert result.content[0].text.startswith("git version ")
            removed = await http.delete(f"{root}/tools/repo")
            assert removed.status_code == 204
            assert isinstance(await anext(changes), ToolsListChanged)
            assert name not in [
                t.name for t in (await client.list_tools()).tools
            ]
            with pytest.raises(MCPError, match="not found"):
                await client.call_tool(name, {})


@pytest.mark.asyncio
async def test_mcp_exposure_is_per_install_and_needs_no_sandbox(tmp_path):
    git = {"source": {"cli": "git"}}
    config = {
        **CONFIG["config"],
        "tools": {"git": {**git, "interfaces": {"mcp": True}}, "other": git},
    }
    async with daemon(tmp_path) as (base, _):
        async with httpx.AsyncClient(base_url=base) as http:
            created = await http.post(
                "/v1/workspaces", json={"config": config}
            )
            assert created.status_code == 201
            url = f"{base}/v1/workspaces/{created.json()['id']}/mcp"
        async with Client(url) as client:
            names = [t.name for t in (await client.list_tools()).tools]
            assert "mcp__git__version" in names
            assert "mcp__other__version" not in names
            assert "code_execute" not in names and "vfs_read" not in names
            result = await client.call_tool("mcp__git__version", {})
            assert result.content[0].text.startswith("git version ")
            with pytest.raises(MCPError, match="not found"):
                await client.call_tool("mcp__other__version", {})


@pytest.mark.asyncio
async def test_calls_all_serves_the_vfs_calls_and_explain(tmp_path):
    async with daemon(tmp_path) as (base, _):
        url = f"{base}/v1/workspaces/{await create_workspace(base)}/mcp"
        async with Client(f"{url}?calls=all") as client:
            names = [t.name for t in (await client.list_tools()).tools]
            await client.call_tool(
                "vfs_write", {"path": "/a.txt", "data": "aGk="}
            )
            read = await client.call_tool("vfs_read", {"path": "/a.txt"})
            said = await client.call_tool(
                "shell", {"command": "rm /a.txt", "explain": True}
            )
            doctor = await client.call_tool("doctor", {})
        async with httpx.AsyncClient() as http:
            refused = await http.post(f"{url}?calls=some", json={})
    assert len(names) == 33 and "doctor" in names
    assert [
        f["check"] for f in json.loads(doctor.content[0].text)["items"]
    ] == ["reachable"]
    assert json.loads(read.content[0].text) == {"data": "aGk="}
    assert json.loads(said.content[0].text)["outcome"] == "allow"
    assert refused.status_code == 400
    assert (
        refused.json()["error"]["message"] == "calls must be one of tools, all"
    )


@pytest.mark.asyncio
async def test_get_and_delete_are_not_allowed(tmp_path):
    async with daemon(tmp_path) as (base, _):
        url = f"/v1/workspaces/{await create_workspace(base)}/mcp"
        async with httpx.AsyncClient(base_url=base) as http:
            got = await http.get(url)
            deleted = await http.delete(url)
    assert got.status_code == 405
    assert got.json()["error"]["message"] == "Method not allowed."
    assert deleted.status_code == 405


@pytest.mark.asyncio
async def test_an_unknown_tool_is_a_protocol_error(tmp_path):
    async with daemon(tmp_path) as (base, _):
        url = f"{base}/v1/workspaces/{await create_workspace(base)}/mcp"
        async with Client(url) as client:
            with pytest.raises(MCPError) as caught:
                await client.call_tool("nope", {})
    assert caught.value.code == INVALID_PARAMS
    assert caught.value.message == "Tool nope not found"


@pytest.mark.asyncio
@pytest.mark.no_auth_override
async def test_the_endpoint_sits_behind_auth(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    auth = AuthConfig(mode=AuthMode.LOCAL, local_token="secret")
    async with daemon(tmp_path, auth) as (base, _):
        headers = {"Authorization": "Bearer secret"}
        async with httpx.AsyncClient(base_url=base, headers=headers) as http:
            created = await http.post("/v1/workspaces", json=CONFIG)
        url = f"{base}/v1/workspaces/{created.json()['id']}/mcp"
        async with httpx.AsyncClient() as http:
            refused = await http.post(url, json={})
        async with httpx2.AsyncClient(headers=headers) as http:
            transport = streamable_http_client(url, http_client=http)
            async with Client(transport) as client:
                tools = (await client.list_tools()).tools
    assert refused.status_code == 401
    assert len(tools) == 9


@pytest.mark.asyncio
async def test_a_recreated_session_starts_a_fresh_tool_table(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        sessions = f"/v1/workspaces/{workspace_id}/sessions"
        url = f"{base}/v1/workspaces/{workspace_id}/mcp?session_id=agent"
        async with httpx.AsyncClient(base_url=base) as http:
            await http.post(sessions, json={"session_id": "agent"})
            await call(url, "write", {"path": "/a.txt", "content": "first"})
            await call(url, "read", {"path": "/a.txt"})
            runner = app.state.registry.get(workspace_id).runner
            await runner.call(runner.ws.vfs.write("/a.txt", b"external"))
            await http.delete(f"{sessions}/agent")
            await http.post(sessions, json={"session_id": "agent"})
        edited = await call(
            url,
            "edit",
            {"path": "/a.txt", "old_string": "external", "new_string": "x"},
        )
    assert edited.is_error is False


@pytest.mark.asyncio
async def test_a_write_larger_than_a_mebibyte_goes_through(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        content = "x" * (2 * 1024 * 1024)
        written = await call(
            url, "write", {"path": "/big.txt", "content": content}
        )
        runner = app.state.registry.get(workspace_id).runner
        stored = await runner.call(runner.ws.vfs.read("/big.txt"))
    assert written.is_error is False
    assert len(stored) == len(content)


@pytest.mark.asyncio
async def test_shell_runs_as_a_daemon_job(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        await call(url, "shell", {"command": "echo from-mcp"})
        lines = app.state.registry.get(workspace_id).runner.ws.line_table
        commands = [line.command for line in lines.lines()]
    assert "echo from-mcp" in commands


MCP_HEADERS = {
    "content-type": "application/json",
    "accept": "application/json, text/event-stream",
}


async def job_status(app: FastAPI, workspace_id: str, command: str) -> str:
    table = app.state.registry.get(workspace_id).runner.ws.line_table
    statuses: list[str] = []
    for _ in range(100):
        statuses = [
            "canceled" if line.signal is not None else line.state.value
            for line in table.lines()
            if line.command == command
        ]
        if statuses and statuses[0] == "canceled":
            return statuses[0]
        await asyncio.sleep(0.05)
    return statuses[0] if statuses else "missing"


def shell_call(request_id: int, command: str) -> dict:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "tools/call",
        "params": {"name": "shell", "arguments": {"command": command}},
    }


@pytest.mark.asyncio
async def test_a_dropped_request_cancels_its_shell_job(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        async with httpx.AsyncClient() as http:
            with pytest.raises(httpx.TimeoutException):
                await http.post(
                    url,
                    json=shell_call(1, "sleep 20"),
                    headers=MCP_HEADERS,
                    timeout=0.5,
                )
        assert await job_status(app, workspace_id, "sleep 20") == "canceled"


@pytest.mark.asyncio
async def test_a_clients_cancel_reaches_its_shell_job(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        async with httpx.AsyncClient(timeout=10) as http:
            running = asyncio.create_task(
                http.post(
                    url, json=shell_call(7, "sleep 20"), headers=MCP_HEADERS
                )
            )
            await asyncio.sleep(0.5)
            cancelled = await http.post(
                url,
                json={
                    "jsonrpc": "2.0",
                    "method": "notifications/cancelled",
                    "params": {"requestId": 7},
                },
                headers=MCP_HEADERS,
            )
            assert cancelled.status_code == 202
            answered = await asyncio.wait_for(running, 5)
        assert answered.status_code < 300
        assert await job_status(app, workspace_id, "sleep 20") == "canceled"


@pytest.mark.asyncio
async def test_lets_go_of_a_call_once_its_answer_is_read(tmp_path):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        url = f"{base}/v1/workspaces/{workspace_id}/mcp"
        inflight = app.state.mcp.inflight
        with (
            mock.patch.object(inflight, "add", wraps=inflight.add) as added,
            mock.patch.object(
                inflight, "discard", wraps=inflight.discard
            ) as discarded,
        ):
            async with httpx.AsyncClient(timeout=10) as http:
                answered = await http.post(
                    url, json=shell_call(1, "echo hi"), headers=MCP_HEADERS
                )
            for _ in range(200):
                if discarded.called:
                    break
                await asyncio.sleep(0.01)
        assert "hi" in answered.text
        added.assert_called_once()
        discarded.assert_called_with(*added.call_args.args)


@pytest.mark.asyncio
async def test_a_body_over_the_limit_is_refused_before_it_is_all_read(
    tmp_path,
):
    async with daemon(tmp_path) as (base, app):
        workspace_id = await create_workspace(base)
        chunk = b" " * 65536
        read = 0
        statuses: list[int] = []

        async def receive() -> dict:
            nonlocal read
            read += len(chunk)
            await asyncio.sleep(0)
            return {"type": "http.request", "body": chunk, "more_body": True}

        async def send(message: dict) -> None:
            if message["type"] == "http.response.start":
                statuses.append(message["status"])

        scope = {
            "type": "http",
            "method": "POST",
            "path": f"/v1/workspaces/{workspace_id}/mcp",
            "path_params": {"workspace_id": workspace_id},
            "query_string": b"",
            "headers": [(b"content-type", b"application/json")],
            "state": {"account": None},
        }
        await asyncio.wait_for(app.state.mcp(scope, receive, send), 10)
        assert statuses == [413]
        assert read <= DEFAULT_MAX_REQUEST_BODY_SIZE + len(chunk)
