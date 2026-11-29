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
import re

import pytest
from httpx import ASGITransport, AsyncClient

from mirage.execution.line.types import LineState
from mirage.server import build_app
from mirage.types import MountMode


def _minimal_config() -> dict:
    return {
        "config": {
            "mounts": {"/": {"vfs": "ram", "mode": "WRITE"}},
        },
    }


async def _create_workspace(client: AsyncClient) -> str:
    r = await client.post("/v1/workspaces", json=_minimal_config())
    return r.json()["id"]


@pytest.mark.asyncio
async def test_create_list_delete_session_round_trip():
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)

        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "agent_a"}
        )
        assert r.status_code == 201, r.text
        assert r.json()["session_id"] == "agent_a"

        r = await client.get(f"/v1/workspaces/{wid}/sessions")
        ids = {s["session_id"] for s in r.json()["items"]}
        assert "agent_a" in ids
        assert len(ids) == 2

        r = await client.delete(f"/v1/workspaces/{wid}/sessions/agent_a")
        assert r.status_code == 200

        r = await client.get(f"/v1/workspaces/{wid}/sessions")
        ids = {s["session_id"] for s in r.json()["items"]}
        assert "agent_a" not in ids


@pytest.mark.asyncio
async def test_a_session_is_created_on_the_workspace_loop(monkeypatch):
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        runner = app.state.registry.get(wid).runner
        create = runner.ws.create_session
        loops = []

        def recording(*args, **kwargs):
            loops.append(asyncio.get_running_loop())
            return create(*args, **kwargs)

        monkeypatch.setattr(runner.ws, "create_session", recording)
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "agent_a"}
        )
        assert r.status_code == 201, r.text
        assert loops == [runner.loop]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body", [{}, {"session_id": ""}, {"session_id": None}]
)
async def test_create_session_without_id_auto_assigns(body):
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(f"/v1/workspaces/{wid}/sessions", json=body)
        assert r.status_code == 201
        sid = r.json()["session_id"]
        assert re.fullmatch(r"sess_[0-9a-f]{12}", sid)


@pytest.mark.asyncio
async def test_create_session_collision_409():
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "dup"}
        )
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "dup"}
        )
        assert r.status_code == 409


@pytest.mark.asyncio
async def test_delete_unknown_session_404():
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.delete(f"/v1/workspaces/{wid}/sessions/nonexistent")
        assert r.status_code == 404


@pytest.mark.asyncio
async def test_create_session_refuses_a_bare_mount_list():
    # A list of prefixes used to mean "only these mounts". A profile now
    # narrows the mounts it names and never decides whether one exists,
    # so the list would be a silent no-op that still reads like
    # confinement: the entry point refuses it instead.
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions",
            json={
                "session_id": "agent_a",
                "mounts": ["/"],
            },
        )
        assert r.status_code == 400, r.text


@pytest.mark.asyncio
async def test_create_session_with_mount_modes():
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions",
            json={
                "session_id": "agent_b",
                "mounts": {"/": "read"},
            },
        )
        assert r.status_code == 201, r.text

        registry = app.state.registry
        sess = registry.get(wid).runner.ws.get_session("agent_b")
        assert sess.mount_modes is not None
        assert sess.mount_modes.get("/") == MountMode.READ


@pytest.mark.asyncio
async def test_create_session_rejects_bad_profile():
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions",
            json={
                "session_id": "agent_c",
                "mounts": {"/": "admin"},
            },
        )
        assert r.status_code == 400, r.text


@pytest.mark.asyncio
async def test_create_session_rejects_an_unknown_profile():
    # PolicyError is not a ValueError, so naming an unknown profile used to
    # escape the handler as a 500: the caller's typo read as our bug.
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions",
            json={
                "session_id": "agent_d",
                "profile": "nope",
            },
        )
        assert r.status_code == 400, r.text
        assert "nope" in r.text


@pytest.mark.asyncio
async def test_session_isolated_per_workspace():
    app = build_app(idle_grace_seconds=10.0)
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        wid_a = await _create_workspace(client)
        wid_b = await _create_workspace(client)
        await client.post(
            f"/v1/workspaces/{wid_a}/sessions",
            json={"session_id": "only_in_a"},
        )
        r = await client.get(f"/v1/workspaces/{wid_b}/sessions")
        ids = {s["session_id"] for s in r.json()["items"]}
        assert "only_in_a" not in ids


async def _wait_status(app, wid: str, session_id: str, status: str) -> None:
    """Wait for the session's line to be running, or canceled."""
    table = app.state.registry.get(wid).runner.ws.line_table
    for _ in range(500):
        if any(
            line.session_id == session_id
            and (
                line.signal is not None
                if status == "canceled"
                else line.state == LineState.RUNNING
            )
            for line in table.lines()
        ):
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"session {session_id}'s line never reached {status}")


@pytest.mark.asyncio
async def test_session_cancel_stops_its_jobs_and_spares_the_others():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await client.post(
            "/v1/workspaces",
            json={
                "config": {"mounts": {"/": {"vfs": "ram", "mode": "WRITE"}}}
            },
        )
        wid = r.json()["id"]
        for sid in ("a", "b"):
            await client.post(
                f"/v1/workspaces/{wid}/sessions", json={"session_id": sid}
            )
        running = []
        for sid in ("a", "b"):
            running.append(
                asyncio.create_task(
                    client.post(
                        f"/v1/workspaces/{wid}/shell",
                        params={"session_id": sid},
                        json={"command": "sleep 30"},
                    )
                )
            )
            await _wait_status(app, wid, sid, "running")
        r = await client.post(f"/v1/workspaces/{wid}/sessions/a/cancel")
        assert r.status_code == 200
        assert r.json() == {"canceled": 1}
        await _wait_status(app, wid, "a", "canceled")
        await _wait_status(app, wid, "b", "running")
        r = await client.post(f"/v1/workspaces/{wid}/sessions/nope/cancel")
        assert r.status_code == 404
        await client.delete(f"/v1/workspaces/{wid}")
        await asyncio.gather(*running, return_exceptions=True)


@pytest.mark.asyncio
async def test_session_kill_stops_background_jobs_and_keeps_the_session():
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await client.post(
            "/v1/workspaces",
            json={
                "config": {"mounts": {"/": {"vfs": "ram", "mode": "WRITE"}}}
            },
        )
        wid = r.json()["id"]
        await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "a"}
        )
        await client.post(
            f"/v1/workspaces/{wid}/shell",
            params={"session_id": "a"},
            json={"command": "sleep 30 &"},
        )
        r = await client.post(f"/v1/workspaces/{wid}/sessions/a/kill")
        assert r.json() == {"killed": 1}
        r = await client.post(
            f"/v1/workspaces/{wid}/shell",
            params={"session_id": "a"},
            json={"command": "jobs; echo alive"},
        )
        assert "alive" in r.json()["stdout"]
        await client.delete(f"/v1/workspaces/{wid}")


@pytest.mark.asyncio
async def test_update_session_takes_a_profile_document(tmp_path):
    app = build_app(idle_grace_seconds=10.0, state_root=tmp_path / "state")
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "a"}
        )
        r = await client.patch(
            f"/v1/workspaces/{wid}/sessions/a",
            json={"profile": {"commands": {"*": "deny", "whoami": "allow"}}},
        )
        assert r.status_code == 200, r.text
        r = await client.post(
            f"/v1/workspaces/{wid}/shell",
            params={"session_id": "a"},
            json={"command": "whoami"},
        )
        assert r.json()["stderr"] == (
            "whoami: cannot find name for user ID 1000\n"
        )
        r = await client.patch(
            f"/v1/workspaces/{wid}/sessions/a",
            json={"profile": {"command": "bogus", "paths": []}},
        )
        assert r.status_code == 400
        r = await client.patch(
            f"/v1/workspaces/{wid}/sessions/a", json={"profile": 42}
        )
        assert (r.status_code, r.json()) == (
            400,
            {
                "error": {
                    "code": "invalid_value",
                    "message": "profile is not valid",
                    "param": "profile",
                }
            },
        )
        await client.delete(f"/v1/workspaces/{wid}")


@pytest.mark.asyncio
async def test_a_workspace_at_max_sessions_refuses_another():
    app = build_app(idle_grace_seconds=10.0, max_sessions=2)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        wid = await _create_workspace(client)
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "a"}
        )
        assert r.status_code == 201, r.text
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "b"}
        )
        assert r.status_code == 429
        assert (
            r.json()["error"]["message"] == "workspace is at max_sessions (2)"
        )
        assert (
            r.json()["error"]["fix"]
            == "close a session, or raise max_sessions"
        )
        await client.delete(f"/v1/workspaces/{wid}/sessions/a")
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "b"}
        )
        assert r.status_code == 201, r.text
    await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_the_host_ceilings_hold_what_a_tenant_lifts():
    app = build_app(
        idle_grace_seconds=10.0,
        max_memory="1MB",
        max_processes=8,
        max_line_seconds=1.5,
    )
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        r = await client.post(
            "/v1/workspaces",
            json={
                "config": {
                    "mounts": {"/": {"vfs": "ram", "mode": "WRITE"}},
                    "max_memory": None,
                    "processes": {"max": None},
                    "command_limits": {"@line": {"timeout_seconds": 0}},
                }
            },
        )
        assert r.status_code == 201, r.text
        wid = r.json()["id"]
        r = await client.post(
            f"/v1/workspaces/{wid}/sessions", json={"session_id": "lifted"}
        )
        assert r.status_code == 201, r.text
        r = await client.patch(
            f"/v1/workspaces/{wid}/sessions/lifted",
            json={"profile": {"processes": {"max": 1000}}},
        )
        assert r.status_code == 200, r.text
        ws = app.state.registry.get(wid).runner.ws
        assert ws.registry.memory is not None
        assert ws.registry.memory.limit == 1 << 20
        assert ws.process_table.ceiling == 8
        r = await client.post(
            f"/v1/workspaces/{wid}/shell",
            params={"session_id": "lifted"},
            json={"command": "sleep 5; echo no"},
        )
        assert r.json()["exit_code"] == 124, r.text
