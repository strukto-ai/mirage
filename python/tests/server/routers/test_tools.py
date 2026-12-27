import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from httpx import ASGITransport, AsyncClient

from mirage.core.api.client import ApiResponse
from mirage.core.graphql.client import MAX_DEPTH, GraphQLClient
from mirage.execution.line.types import LineState
from mirage.server import build_app
from mirage.server.routers import tools as tools_router


async def _create_workspace(
    client: AsyncClient, *, monty: bool = False
) -> str:
    mode = "EXEC" if monty else "WRITE"
    config = {"mounts": {"/": {"vfs": "ram", "mode": mode}}}
    if monty:
        config["machines"] = {
            "py": {"provider": "in_process", "runtime": "monty"}
        }
    r = await client.post("/v1/workspaces", json={"config": config})
    assert r.status_code == 201
    return r.json()["id"]


async def _tool(client: AsyncClient, wid: str, name: str, body: dict) -> dict:
    r = await client.post(f"/v1/workspaces/{wid}/tools/{name}", json=body)
    assert r.status_code == 200, r.text
    return r.json()


@pytest.mark.asyncio
async def test_code_wait_joins_the_cell_from_the_previous_request():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client, monty=True)
        other = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "other"}
        )
        assert other.status_code == 201
        started = await _tool(
            client,
            wid,
            "code_execute",
            {"code": "print(42)", "yield_time_ms": 0},
        )
        assert started["cell_id"] in started["text"]
        wait = {"cell_id": started["cell_id"]}
        foreign = await _tool(
            client,
            wid,
            "code_wait?session_id=other",
            {**wait, "terminate": True},
        )
        assert foreign["is_error"] is True
        assert await _tool(client, wid, "code_wait", wait) == {
            "text": "Script completed\n42\n",
            "is_error": False,
        }
        repeated = await _tool(
            client, wid, "call", {"name": "code_wait", "arguments": wait}
        )
        assert repeated["is_error"] is True


@pytest.mark.asyncio
async def test_every_tool_answers_over_http():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        written = await _tool(
            client, wid, "write", {"path": "/src/a.py", "content": "Needle\n"}
        )
        read = await _tool(client, wid, "read", {"path": "/src/a.py"})
        edited = await _tool(
            client,
            wid,
            "edit",
            {"path": "/src/a.py", "old_string": "Needle", "new_string": "pin"},
        )
        listed = await _tool(client, wid, "ls", {"path": "/src"})
        found = await _tool(
            client,
            wid,
            "grep",
            {"pattern": "PIN", "path": "/src", "ignore_case": True},
        )
        globbed = await _tool(client, wid, "glob", {"pattern": "**/*.py"})
        shelled = await _tool(client, wid, "shell", {"command": "echo hi"})
    assert written == {"text": "Written: /src/a.py", "is_error": False}
    assert read == {"text": "     1\tNeedle\n", "is_error": False}
    assert edited["is_error"] is False
    assert listed["text"] == "a.py\n"
    assert found == {"text": "/src/a.py:1:pin\n", "is_error": False}
    assert globbed == {"text": "/src/a.py\n", "is_error": False}
    assert shelled == {"text": "hi\n", "is_error": False}


@pytest.mark.asyncio
async def test_the_session_keeps_its_stamps_across_requests():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        await client.post(
            f"/v1/workspaces/{wid}/shell", json={"command": "echo one > /a"}
        )
        refused = await _tool(
            client, wid, "write", {"path": "/a", "content": "x"}
        )
        await _tool(client, wid, "read", {"path": "/a"})
        written = await _tool(
            client, wid, "write", {"path": "/a", "content": "x"}
        )
    assert refused["is_error"] is True
    assert written["is_error"] is False


@pytest.mark.asyncio
async def test_bad_arguments_and_unknown_targets_are_refused():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        bad = await client.post(f"/v1/workspaces/{wid}/tools/read", json={})
        workspace = await client.post(
            "/v1/workspaces/nope/tools/read", json={"path": "/a"}
        )
        session = await client.post(
            f"/v1/workspaces/{wid}/tools/read",
            params={"session_id": "nope"},
            json={"path": "/a"},
        )
    assert (bad.status_code, bad.json()) == (
        400,
        {
            "error": {
                "code": "invalid_request",
                "message": "arguments do not fit tool read's input schema",
            }
        },
    )
    assert workspace.status_code == 404
    assert workspace.json()["error"]["message"] == "workspace not found"
    assert session.status_code == 404
    assert session.json()["error"]["message"] == "session not found"


@pytest.mark.asyncio
async def test_a_body_over_the_limit_is_refused():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(
            f"/v1/workspaces/{wid}/tools/read",
            content=b" " * (4 * 1024 * 1024 + 1),
        )
        assert r.status_code == 413


async def _ignore_sent(message):
    return None


async def _start_shell(app, wid: str):
    body = json.dumps({"command": "sleep 60"}).encode()
    path = f"/v1/workspaces/{wid}/tools/shell"
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [
            (b"host", b"test"),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode()),
        ],
        "client": ("127.0.0.1", 1),
        "server": ("test", 80),
    }
    incoming: asyncio.Queue[dict] = asyncio.Queue()
    await incoming.put(
        {"type": "http.request", "body": body, "more_body": False}
    )
    calling = asyncio.create_task(app(scope, incoming.get, _ignore_sent))
    for _ in range(500):
        running = [
            request
            for request in app.state.jobs.requests()
            if request.line.record.state == LineState.RUNNING
        ]
        if running:
            return calling, incoming, running[0]
        await asyncio.sleep(0.01)
    raise AssertionError("the shell never started")


async def _shell_app():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
    return app, wid


@pytest.mark.asyncio
async def test_a_caller_that_disconnects_cancels_the_shell():
    app, wid = await _shell_app()
    calling, incoming, job = await _start_shell(app, wid)
    await incoming.put({"type": "http.disconnect"})
    await asyncio.wait_for(calling, 5)
    assert job.line.record.signal == 2


@pytest.mark.asyncio
async def test_a_canceled_request_cancels_the_shell():
    app, wid = await _shell_app()
    calling, _, job = await _start_shell(app, wid)
    calling.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(calling, 5)
    assert job.line.record.signal == 2


@pytest.mark.asyncio
async def test_http_search_describes_only_installed_graphql_queries():
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        config = {"base_url": "https://example.invalid/graphql"}
        query = "query ListTeams($first: Int!) { groups: teams(first: $first) { id } }"
        tracker = {
            "source": {"graphql": query},
            "config": config,
            "interfaces": {"cli": "work", "mcp": True},
        }
        created = await client.post(
            "/v1/workspaces",
            json={"config": {"mounts": {}, "tools": {"tracker": tracker}}},
        )
        assert created.status_code == 201, created.text
        wid = created.json()["id"]
        invalid = {
            "source": {
                "graphql": query + " mutation RemoveTeam { removeTeam }"
            },
            "config": config,
        }
        rejected = await client.post(
            f"/v1/workspaces/{wid}/tools", json={"tools": {"invalid": invalid}}
        )
        assert rejected.status_code == 400, rejected.text
        found = await _tool(client, wid, "search", {"query": "ListTeams"})
        [match] = found["items"]
        assert match["source"] == "tracker"
        assert match["cli"] == "work list-teams"
        assert match["mcp"] == "mcp__tracker__list_teams"
        assert match["readOnlyHint"] is True
        assert match["inputSchema"] == {
            "type": "object",
            "properties": {"first": {"type": "integer"}},
            "required": ["first"],
        }
        assert match["outputSchema"] == {
            "type": "object",
            "properties": {"groups": {}},
        }
    await app.state.registry.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("cli", ["work", False])
async def test_clone_rebuilds_graphql_results_from_replacement_config(
    cli: str | bool,
) -> None:
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        root = f"/v1/workspaces/{wid}"
        endpoint = {"base_url": "https://example.invalid/graphql"}
        tracker = {
            "source": {"graphql": "query Scores { score }"},
            "config": {**endpoint, "schema_sdl": "type Query { score: Int! }"},
            "interfaces": {"cli": cli, "mcp": True},
        }
        added = await client.post(
            f"{root}/tools", json={"tools": {"tracker": tracker}}
        )
        assert added.status_code == 204, added.text
        for config, expected in (
            (
                {**endpoint, "schema_sdl": "type Query { score: String! }"},
                {"type": "string"},
            ),
            (endpoint, {}),
            ({**endpoint, "schema_sdl": "type Query { other: Int }"}, None),
        ):
            override = {"tools": {"tracker": {"config": config}}}
            clone = await client.post(
                f"{root}/clone", json={"override": override}
            )
            if expected is None:
                assert clone.status_code == 400, clone.text
                continue
            assert clone.status_code == 201, clone.text
            found = await _tool(
                client, clone.json()["id"], "search", {"query": "Scores"}
            )
            (hit,) = found["items"]
            assert hit["outputSchema"]["properties"]["score"] == expected
            assert hit.get("cli") == ("work scores" if cli else None)
            assert hit["mcp"] == "mcp__tracker__scores"
    await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_a_graphql_reply_as_deep_as_it_may_be_is_written_whole(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    levels = MAX_DEPTH - 2
    deep = "[" * levels + "]" * levels
    body = f'{{"data":{{"score":{deep}}}}}'.encode()
    monkeypatch.setattr(
        GraphQLClient,
        "_request",
        AsyncMock(return_value=ApiResponse(body, 200, {})),
    )
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        tracker = {
            "source": {"graphql": "query Scores { score }"},
            "config": {"base_url": "https://example.invalid/graphql"},
            "interfaces": {"mcp": True},
        }
        added = await client.post(
            f"/v1/workspaces/{wid}/tools", json={"tools": {"tracker": tracker}}
        )
        assert added.status_code == 204, added.text
        call = {"name": "mcp__tracker__scores", "arguments": {}}
        answer = await _tool(client, wid, "call", call)
    assert answer["is_error"] is False
    assert answer["text"] == f'{{"score":{deep}}}'
    await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_discovery_and_calls_follow_live_registrations_and_profiles():
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client, monty=True)
        root = f"/v1/workspaces/{wid}"
        tools = f"{root}/tools"
        assert (await client.get(tools)).json() == {"items": []}
        registered = await client.post(
            tools,
            json={
                "tools": {
                    "repo": {
                        "source": {"cli": "git"},
                        "interfaces": {
                            "cli": False,
                            "mcp": True,
                            "code_mode": False,
                        },
                    },
                    "private": {
                        "source": {"cli": "git"},
                        "interfaces": {
                            "cli": False,
                            "mcp": False,
                            "code_mode": True,
                        },
                    },
                }
            },
        )
        assert registered.status_code == 204, registered.text
        entries = (await client.get(tools)).json()["items"]
        assert {
            "name": "repo",
            "kind": "cli",
            "cli": None,
            "mcp": True,
            "code_mode": False,
        } in entries
        search = {"query": " version ", "mcp": True, "limit": 1}
        [operation] = (await _tool(client, wid, "search", search))["items"]
        assert operation["source"] == "repo"
        assert operation["mcp"] == "mcp__repo__version"
        assert "cli" not in operation and "code_mode" not in operation
        assert operation["inputSchema"]["type"] == "object"
        call = {"name": operation["mcp"], "arguments": {}}
        result = await _tool(client, wid, "call", call)
        assert result["text"].startswith("git version ")
        assert result["is_error"] is False
        coding = await _tool(
            client,
            wid,
            "search",
            {"query": "version", "code_mode": True, "limit": 1},
        )
        [code] = coding["items"]
        assert code["code_mode"] == {"monty": "mcp__private__version"}
        assert "mcp" not in code
        private = {"name": code["code_mode"]["monty"], "arguments": {}}
        assert (
            await client.post(f"{tools}/call", json=private)
        ).status_code == 404
        created = await client.post(
            f"{root}/sessions", json={"session_id": "agent"}
        )
        assert created.status_code == 201
        params = {"session_id": "agent"}
        assert (await client.get(tools, params=params)).json()[
            "items"
        ] == entries
        restricted = await client.patch(
            f"{root}/sessions/agent",
            json={"profile": {"commands": {"repo": "deny"}}},
        )
        assert restricted.status_code == 200
        entries = (await client.get(tools, params=params)).json()["items"]
        assert all(entry["name"] != "repo" for entry in entries)
        found = await client.post(
            f"{tools}/search", params=params, json=search
        )
        assert found.json() == {"items": []}
        denied = await client.post(f"{tools}/call", params=params, json=call)
        assert denied.status_code == 404
        for method, args in [
            ("tools/list", {}),
            ("tools/call", call),
            ("tools/call", private),
        ]:
            response = await client.post(
                f"{root}/rpc",
                params=params,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": method,
                    "params": args,
                },
            )
            if method == "tools/list":
                assert all(
                    not t["name"].startswith("mcp__")
                    for t in response.json()["result"]["tools"]
                )
            else:
                assert response.json()["error"]["code"] == -32602
        answer = await _tool(
            client,
            wid,
            "call",
            {"name": "shell", "arguments": {"command": "echo hi"}},
        )
        assert answer == {"text": "hi\n", "is_error": False}
    await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_cli_alias_keeps_the_source_name_for_search_and_calls():
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        route = f"/v1/workspaces/{wid}/tools"
        repo = {
            "source": {"cli": "git"},
            "interfaces": {
                "cli": "vcs",
                "mcp": True,
                "code_mode": False,
            },
        }
        added = await client.post(route, json={"tools": {"repo": repo}})
        assert added.status_code == 204, added.text
        [source] = (await client.get(route)).json()["items"]
        assert source == {
            "name": "repo",
            "kind": "cli",
            "cli": "vcs",
            "mcp": True,
            "code_mode": False,
        }
        found = await _tool(
            client, wid, "search", {"query": "vcs version", "limit": 1}
        )
        [match] = found["items"]
        assert match["source"] == source["name"]
        assert match["cli"] == "vcs version"
        assert match["mcp"] == "mcp__repo__version"
        result = await _tool(
            client, wid, "call", {"name": match["mcp"], "arguments": {}}
        )
        assert result["text"].startswith("git version ")
        assert (await client.delete(f"{route}/vcs")).status_code == 404
        removed = await client.delete(f"{route}/repo")
        assert (removed.status_code, removed.content) == (204, b"")
        assert (await client.get(route)).json() == {"items": []}
        assert (await _tool(client, wid, "search", {"query": "version"}))[
            "items"
        ] == []
        stale = await client.post(
            f"{route}/call", json={"name": match["mcp"], "arguments": {}}
        )
        assert stale.status_code == 404
        missing = await client.delete(f"{route}/repo")
        assert missing.status_code == 404
        assert missing.json()["error"] == {
            "code": "not_found",
            "message": "tool source not found",
        }
    await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_a_reinstalled_source_cannot_receive_a_resolved_call(
    monkeypatch,
):
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        runner = app.state.registry.get(wid).runner
        tools = {
            "repo": {"source": {"cli": "git"}, "interfaces": {"mcp": True}}
        }
        await runner.call(runner.ws.add_tools(tools))
        resolve = tools_router.resolve_tool

        async def replace_after_resolution(operations, name):
            tool = await resolve(operations, name)
            await runner.call(runner.ws.remove_tool("repo"))
            await runner.call(runner.ws.add_tools(tools))
            return tool

        request = {"name": "mcp__repo__version", "arguments": {}}
        with monkeypatch.context() as patch:
            patch.setattr(
                tools_router, "resolve_tool", replace_after_resolution
            )
            stale = await _tool(client, wid, "call", request)
        assert stale == {
            "text": "mcp__repo__version: tool unavailable",
            "is_error": True,
        }
        fresh = await _tool(client, wid, "call", request)
        assert fresh["text"].startswith("git version ")
    await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_discovery_and_calls_validate_the_request():
    app = build_app()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        tools = f"/v1/workspaces/{wid}/tools"
        missing = await client.get(tools, params={"session_id": "absent"})
        assert missing.status_code == 404
        for body in [
            {},
            {"query": " "},
            {"query": "x" * 257},
            {"query": "x", "limit": 0},
            {"query": "x", "limit": 101},
            {"query": "x", "limit": 1.5},
            {"query": "x", "mcp": "yes"},
            {"query": "x", "unknown": True},
        ]:
            r = await client.post(f"{tools}/search", json=body)
            assert r.status_code == 400, r.text
        for body in [
            {},
            {"name": "read"},
            {"name": "read", "arguments": []},
            {"name": "read", "arguments": {}},
            {"name": "read", "arguments": {"path": "/a"}, "extra": True},
        ]:
            r = await client.post(f"{tools}/call", json=body)
            assert r.status_code == 400, r.text
    await app.state.registry.close_all()
