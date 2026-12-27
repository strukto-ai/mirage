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
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from mirage import Workspace
from mirage.concurrency.limiter import on_loop
from mirage.resources.memory import memory_resource_store
from mirage.server import build_app

TOKEN = "pat_saved"
CONNECTION = "/v1/connections/work"
WORKSPACE = "/v1/workspaces/demo"
BASES = {
    "vfs": "airtable",
    "connection": "work",
    "config": {"base_ids": ["appExample"]},
}
TABLES = {"source": {"cli": "airtable"}, "connection": "work"}
REVIEWS = {**TABLES, "interfaces": {"cli": "pulls"}}


@pytest.fixture
def app(tmp_path) -> FastAPI:
    return build_app(
        state_root=tmp_path / "state",
        resource_store=memory_resource_store(),
    )


@pytest_asyncio.fixture
async def client(app: FastAPI) -> AsyncIterator[AsyncClient]:
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        try:
            saved = await client.post(
                "/v1/connections",
                json={
                    "type": "airtable",
                    "name": "work",
                    "fields": {"token": TOKEN},
                },
            )
            assert saved.status_code == 201, saved.text
            assert TOKEN not in saved.text
            assert saved.json()["used_by"] == 0
            assert "workspaces" not in saved.json()
            yield client
        finally:
            await app.state.registry.close_all()


async def _assert_usage(client: AsyncClient, *ids: str) -> None:
    listed = await client.get("/v1/connections")
    detail = await client.get(CONNECTION)
    for response in (listed, detail):
        assert response.status_code == 200, response.text
        assert TOKEN not in response.text
    [item] = listed.json()["items"]
    assert item["used_by"] == len(ids)
    assert "workspaces" not in item
    assert detail.json()["used_by"] == len(ids)
    assert detail.json()["workspaces"] == list(ids)


def _assert_bound(app: FastAPI, token: str) -> None:
    ws = app.state.registry.get("demo").runner.ws
    assert ws.mount("/bases").vfs.config.token.get_secret_value() == token
    assert ws.clis()["airtable"].config.token.get_secret_value() == token


@pytest.mark.asyncio
async def test_sdk_auth_is_not_a_daemon_credential(client):
    auth = {"type": "token", "token": TOKEN}
    block = {"vfs": "airtable", "config": {**BASES["config"], "auth": auth}}
    tool = {"source": {"cli": "airtable"}, "auth": auth}
    for config in [
        {"mounts": {"/bases": block}},
        {"mounts": {}, "tools": {"airtable": tool}},
    ]:
        refused = await client.post("/v1/workspaces", json={"config": config})
        assert refused.status_code == 400
        assert TOKEN not in refused.text


@pytest.mark.asyncio
async def test_github_connection_can_run_gh_but_cannot_supply_a_mount(client):
    saved = await client.post(
        "/v1/connections",
        json={"type": "github", "name": "code", "fields": {"token": TOKEN}},
    )
    assert saved.status_code == 201, saved.text
    mount = {"connection": "code"}
    refused = await client.post(
        "/v1/workspaces", json={"config": {"mounts": {"/src": mount}}}
    )
    assert refused.status_code == 400, refused.text
    assert "no default VFS" in refused.text
    assert TOKEN not in refused.text
    tool = {"source": {"cli": "gh"}, "connection": "code"}
    config = {"mounts": {}, "tools": {"gh": tool}}
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    ran = await client.post(
        f"{WORKSPACE}/shell", json={"command": "gh auth token"}
    )
    assert ran.status_code == 200, ran.text
    assert "never printed" in ran.json()["stderr"]
    assert TOKEN not in ran.text


@pytest.mark.asyncio
async def test_saved_reference_resolves_at_start_and_live_install(
    app, client, monkeypatch
):
    key = "MIRAGE_TEST_HOST_AIRTABLE_TOKEN"
    monkeypatch.delenv(key, raising=False)
    fields = {"token": {"from": "env", "key": key}}
    changed = await client.put(CONNECTION, json={"fields": fields})
    assert changed.status_code == 200, changed.text
    detail = await client.get(CONNECTION)
    assert detail.json()["credential_sources"] == {"token": "env"}
    assert key not in detail.text
    config = {"mounts": {"/bases": BASES}, "tools": {"airtable": TABLES}}
    body = {"id": "demo", "config": config}
    missing = await client.post("/v1/workspaces", json=body)
    assert missing.status_code == 400
    assert key not in missing.text
    await _assert_usage(client)

    monkeypatch.setenv(key, TOKEN)
    made = await client.post("/v1/workspaces", json=body)
    assert made.status_code == 201, made.text
    _assert_bound(app, TOKEN)
    assert await app.state.registry.saved_config("demo", None) == config
    monkeypatch.setenv(key, "pat_rotated")
    added = await client.post(
        f"{WORKSPACE}/tools", json={"tools": {"reviews": REVIEWS}}
    )
    assert added.status_code == 204, added.text
    _assert_bound(app, TOKEN)
    ws = app.state.registry.get("demo").runner.ws
    assert ws.clis()["pulls"].config.token.get_secret_value() == "pat_rotated"
    assert (await client.post(f"{WORKSPACE}/stop")).status_code == 200
    assert (await client.post(f"{WORKSPACE}/start")).status_code == 200
    _assert_bound(app, "pat_rotated")
    saved = await app.state.resources.reveal_entry("connection", "work")
    assert saved.sealed == fields
    await _assert_usage(client, "demo")


@pytest.mark.asyncio
async def test_restart_reopens_one_connection_for_a_mount_and_a_tool(
    app, client
):
    short = {"connection": "work", "config": BASES["config"]}
    config = {
        "mounts": {"/bases": short, "/mirror": BASES},
        "tools": {"airtable": TABLES},
    }
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    assert TOKEN not in made.text
    _assert_bound(app, TOKEN)
    await _assert_usage(client, "demo")
    listed = await client.get(f"{WORKSPACE}/tools")
    assert listed.status_code == 200
    assert TOKEN not in listed.text
    snapshot = await client.get(f"{WORKSPACE}/snapshot")
    assert snapshot.status_code == 200
    assert TOKEN.encode() not in snapshot.content

    assert (await client.post(f"{WORKSPACE}/stop")).status_code == 200
    assert await app.state.registry.saved_config("demo", None) == config
    stopped = await client.get(WORKSPACE)
    assert stopped.status_code == 200, stopped.text
    assert [mount["vfs"] for mount in stopped.json()["mounts"]] == [
        "airtable",
        "airtable",
    ]
    await _assert_usage(client, "demo")
    refused = await client.delete(CONNECTION)
    assert refused.status_code == 409
    assert refused.json()["error"]["param"] == "force"
    assert refused.json()["error"]["message"] == (
        "work is used by workspaces demo"
    )
    updated = await client.put(
        CONNECTION, json={"fields": {"token": "pat_rotated"}}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["used_by"] == 1
    assert "workspaces" not in updated.json()
    assert "pat_rotated" not in updated.text
    started = await client.post(f"{WORKSPACE}/start")
    assert started.status_code == 200, started.text
    assert "pat_rotated" not in started.text
    _assert_bound(app, "pat_rotated")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("provider", "cli", "field", "settings"),
    [
        ("airtable", "airtable", "token", {"base_ids": ["appExample"]}),
        (
            "discord",
            "discord",
            "token",
            {"start_time": "2026-01-01T00:00:00Z"},
        ),
        ("notion", "ntn", "api_key", {}),
        ("slack", "slack", "token", {"end_time": "2026-02-01T00:00:00Z"}),
    ],
)
async def test_one_account_binds_to_both_consumers(
    app, client, provider, cli, field, settings
):
    saved = await client.post(
        "/v1/connections",
        json={"type": provider, "name": "team", "fields": {field: TOKEN}},
    )
    assert saved.status_code == 201, saved.text
    detail = await client.get("/v1/connections/team")
    assert detail.json()["sealed"] == [field]
    assert TOKEN not in detail.text
    assert TOKEN not in saved.text
    mount = {"vfs": provider, "connection": "team", "config": settings}
    tool = {"source": {"cli": cli}, "connection": "team"}
    config = {"mounts": {"/data": mount}, "tools": {"work": tool}}
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    assert TOKEN not in made.text
    ws = app.state.registry.get("demo").runner.ws
    assert (
        getattr(ws.mount("/data").vfs.config, field).get_secret_value()
        == TOKEN
    )
    assert getattr(ws.clis()["work"].config, field).get_secret_value() == TOKEN
    assert await app.state.registry.saved_config("demo", None) == config


@pytest.mark.asyncio
async def test_linear_connection_binds_to_the_scoped_cli_only(app, client):
    saved = await client.post(
        "/v1/connections",
        json={"type": "linear", "name": "team", "fields": {"api_key": TOKEN}},
    )
    assert saved.status_code == 201, saved.text
    assert TOKEN not in saved.text
    mount = {"connection": "team"}
    refused = await client.post(
        "/v1/workspaces",
        json={"id": "bad", "config": {"mounts": {"/data": mount}}},
    )
    assert refused.status_code == 400, refused.text
    assert TOKEN not in refused.text
    tool = {
        "source": {"cli": "linear"},
        "connection": "team",
        "config": {"team_ids": ["team"]},
    }
    config = {"mounts": {}, "tools": {"work": tool}}
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    assert TOKEN not in made.text
    ws = app.state.registry.get("demo").runner.ws
    bound = ws.clis()["work"].config
    assert bound.api_key.get_secret_value() == TOKEN
    assert bound.team_ids == ["team"]
    assert await app.state.registry.saved_config("demo", None) == config


@pytest.mark.asyncio
async def test_live_tools_can_bind_but_cannot_retarget_a_connection(
    app, client
):
    config = {"mounts": {"/bases": BASES}}
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    route = f"{WORKSPACE}/tools"
    changed = {**TABLES, "config": {"base_url": "https://other.example"}}
    refused = await client.post(route, json={"tools": {"airtable": changed}})
    assert refused.status_code == 400
    assert refused.json()["error"]["code"] == "invalid_request"
    assert TOKEN not in refused.text
    ws = app.state.registry.get("demo").runner.ws
    assert "airtable" not in ws.clis()
    updated = await client.put(
        CONNECTION, json={"fields": {"token": "pat_rotated"}}
    )
    assert updated.status_code == 200, updated.text
    added = await client.post(route, json={"tools": {"airtable": TABLES}})
    assert added.status_code == 204, added.text
    assert ws.mount("/bases").vfs.config.token.get_secret_value() == TOKEN
    assert (
        ws.clis()["airtable"].config.token.get_secret_value() == "pat_rotated"
    )


@pytest.mark.asyncio
async def test_live_usage_tracks_successful_installs_by_source_name(client):
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": {"mounts": {}}}
    )
    assert made.status_code == 201, made.text
    route = f"{WORKSPACE}/tools"
    bad = {"source": {"cli": "git"}, "connection": "work"}
    failed = await client.post(
        route, json={"tools": {"reviews": REVIEWS, "bad": bad}}
    )
    assert failed.status_code == 400
    await _assert_usage(client)

    registration = {"tools": {"reviews": REVIEWS}}
    assert (await client.post(route, json=registration)).status_code == 204
    assert (await client.delete(f"{route}/pulls")).status_code == 404
    await _assert_usage(client, "demo")
    assert (await client.delete(CONNECTION)).status_code == 409
    assert (await client.delete(f"{route}/reviews")).status_code == 204
    await _assert_usage(client)

    assert (await client.post(route, json=registration)).status_code == 204
    assert (await client.post(f"{WORKSPACE}/stop")).status_code == 200
    await _assert_usage(client)
    assert (await client.delete(CONNECTION)).status_code == 204


@pytest.mark.asyncio
async def test_deletion_cannot_race_opening_a_connection(
    app, client, monkeypatch
):
    store = app.state.resources
    reveal = store.reveal_entry
    statuses = []

    async def during_open(kind, name):
        credential = await reveal(kind, name)
        statuses.append((await client.delete(CONNECTION)).status_code)
        return credential

    monkeypatch.setattr(store, "reveal_entry", during_open)
    made = await client.post(
        "/v1/workspaces",
        json={"id": "demo", "config": {"mounts": {"/bases": BASES}}},
    )
    assert made.status_code == 201, made.text
    assert (await client.delete(WORKSPACE)).status_code == 204
    made = await client.post(
        "/v1/workspaces", json={"id": "live", "config": {"mounts": {}}}
    )
    assert made.status_code == 201, made.text
    added = await client.post(
        "/v1/workspaces/live/tools", json={"tools": {"airtable": TABLES}}
    )
    assert added.status_code == 204, added.text
    assert statuses == [409, 409]
    assert (
        await client.delete("/v1/workspaces/live/tools/airtable")
    ).status_code == 204
    assert (await client.delete(CONNECTION)).status_code == 204


async def _add_live_reviews(client):
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": {"mounts": {}}}
    )
    assert made.status_code == 201, made.text
    added = await client.post(
        f"{WORKSPACE}/tools", json={"tools": {"reviews": REVIEWS}}
    )
    assert added.status_code == 204, added.text


@pytest.mark.asyncio
async def test_live_tool_protects_connection_until_runner_stops(app, client):
    await _add_live_reviews(client)
    registry = app.state.registry
    statuses = []

    async def during_stop():
        assert registry.visible("demo", None) is None
        await _assert_usage(client, "demo")
        statuses.append((await client.delete(CONNECTION)).status_code)

    registry.get("demo").before_stop = during_stop
    stopped = await client.post(f"{WORKSPACE}/stop")
    assert stopped.status_code == 200, stopped.text
    assert statuses == [409]
    await _assert_usage(client)
    assert (await client.delete(CONNECTION)).status_code == 204


@pytest.mark.asyncio
@pytest.mark.parametrize("committed", [False, True])
async def test_cancelled_removal_tracks_the_install(
    app, client, monkeypatch, committed
):
    await _add_live_reviews(client)
    ws = app.state.registry.get("demo").runner.ws
    remove = ws.remove_tool
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()

    async def pause(name):
        if committed:
            await remove(name)
        loop.call_soon_threadsafe(entered.set)
        await asyncio.Future()

    monkeypatch.setattr(ws, "remove_tool", pause)
    task = asyncio.create_task(client.delete(f"{WORKSPACE}/tools/reviews"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert ("pulls" not in ws.clis()) == committed
    await _assert_usage(client, *([] if committed else ["demo"]))


@asynccontextmanager
async def _retiring_reviews(app, client, *, cancel=False):
    await _add_live_reviews(client)
    runner = app.state.registry.get("demo").runner
    loop = asyncio.get_running_loop()
    unpublished = asyncio.Event()
    release = runner.ws.clis()["pulls"].activity.acquire()

    def changed():
        if cancel:
            loop.call_soon_threadsafe(removing.cancel)
        loop.call_soon_threadsafe(unpublished.set)

    async def still_installed():
        return runner.ws.registry.tools.by_source("reviews") is not None

    unsubscribe = runner.ws.on_tools_changed(changed)
    removing = asyncio.create_task(client.delete(f"{WORKSPACE}/tools/reviews"))
    try:
        async with asyncio.timeout(5):
            await unpublished.wait()
            assert not await runner.call(still_installed())
            yield
            assert (await client.delete(CONNECTION)).status_code == 409
    finally:
        unsubscribe()
        runner.loop.call_soon_threadsafe(release)
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(removing, 5)
        else:
            removed = await asyncio.wait_for(removing, 5)
            assert removed.status_code == 204, removed.text


@pytest.mark.asyncio
async def test_cancelled_removal_keeps_usage_until_the_last_call_finishes(
    app, client
):
    async with _retiring_reviews(app, client, cancel=True):
        await _assert_usage(client, "demo")
    await _assert_usage(client)
    assert (await client.delete(CONNECTION)).status_code == 204


@pytest.mark.asyncio
async def test_duplicate_removal_keeps_the_active_calls_connection(
    app, client
):
    async with _retiring_reviews(app, client):
        duplicate = await client.delete(f"{WORKSPACE}/tools/reviews")
        assert duplicate.status_code == 404
        await _assert_usage(client, "demo")
    await _assert_usage(client)
    assert (await client.delete(CONNECTION)).status_code == 204


@pytest.mark.asyncio
async def test_reinstall_keeps_each_connection_until_its_own_removal(
    app, client
):
    team = "/v1/connections/team"
    async with _retiring_reviews(app, client):
        saved = await client.post(
            "/v1/connections",
            json={
                "type": "airtable",
                "name": "team",
                "fields": {"token": "team-token"},
            },
        )
        assert saved.status_code == 201, saved.text
        replacement = {**REVIEWS, "connection": "team"}
        added = await client.post(
            f"{WORKSPACE}/tools", json={"tools": {"reviews": replacement}}
        )
        assert added.status_code == 204, added.text
        for connection in (CONNECTION, team):
            usage = await client.get(connection)
            assert usage.json()["workspaces"] == ["demo"]
            assert usage.json()["used_by"] == 1
    assert (await client.get(CONNECTION)).json()["workspaces"] == []
    assert (await client.delete(CONNECTION)).status_code == 204
    assert (await client.get(team)).json()["workspaces"] == ["demo"]
    assert (await client.delete(team)).status_code == 409
    assert (
        await client.delete(f"{WORKSPACE}/tools/reviews")
    ).status_code == 204
    assert (await client.delete(team)).status_code == 204


@pytest.mark.asyncio
async def test_clone_retries_if_an_unreserved_binding_appears(
    app, client, monkeypatch
):
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": {"mounts": {}}}
    )
    assert made.status_code == 201, made.text
    registry = app.state.registry
    claim = registry.claim

    async def install_during_claim(*args, **kwargs):
        result = await claim(*args, **kwargs)
        added = await client.post(
            f"{WORKSPACE}/tools", json={"tools": {"reviews": REVIEWS}}
        )
        assert added.status_code == 204, added.text
        return result

    with monkeypatch.context() as patch:
        patch.setattr(registry, "claim", install_during_claim)
        refused = await client.post(f"{WORKSPACE}/clone", json={"id": "copy"})
    assert refused.status_code == 409, refused.text
    assert "tool connections changed during clone" in refused.text
    await _assert_usage(client, "demo")
    retry = await client.post(f"{WORKSPACE}/clone", json={"id": "copy"})
    assert retry.status_code == 201, retry.text
    await _assert_usage(client, "copy", "demo")


@pytest.mark.asyncio
async def test_clone_keeps_a_live_tool_removed_during_rebuild(
    app, client, monkeypatch
):
    await _add_live_reviews(client)
    rebuild = Workspace._from_state
    loop = asyncio.get_running_loop()

    async def during_rebuild(*args, **kwargs):
        removed = await on_loop(
            client.delete(f"{WORKSPACE}/tools/reviews"), loop
        )
        assert removed.status_code == 204, removed.text
        refused = await on_loop(client.delete(CONNECTION), loop)
        assert refused.status_code == 409, refused.text
        assert "connection change in progress" in refused.text
        return await rebuild(*args, **kwargs)

    monkeypatch.setattr(Workspace, "_from_state", during_rebuild)
    clone = await client.post(f"{WORKSPACE}/clone", json={"id": "copy"})
    assert clone.status_code == 201, clone.text
    assert "pulls" in app.state.registry.get("copy").runner.ws.clis()
    await _assert_usage(client, "copy")
    assert (await client.delete(CONNECTION)).status_code == 409
    assert (await client.delete("/v1/workspaces/copy")).status_code == 204
    assert (await client.delete(CONNECTION)).status_code == 204


@pytest.mark.asyncio
async def test_clone_counts_only_the_bindings_it_keeps(client):
    config = {"mounts": {"/bases": BASES}, "tools": {"reviews": REVIEWS}}
    made = await client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    mounts = {"mounts": {"/bases/": {"vfs": "ram"}}}
    tools = {"tools": {"reviews": {"config": {"token": TOKEN}}}}
    for name, override in [
        ("kept", {}),
        ("browse", tools),
        ("review", mounts),
        ("replaced", {**mounts, **tools}),
    ]:
        clone = await client.post(
            f"{WORKSPACE}/clone", json={"id": name, "override": override}
        )
        assert clone.status_code == 201, clone.text
        assert TOKEN not in clone.text
    await _assert_usage(client, "browse", "demo", "kept", "review")
    assert (await client.post(f"{WORKSPACE}/stop")).status_code == 200
    for name in ("demo", "kept", "browse"):
        assert (
            await client.delete(f"/v1/workspaces/{name}")
        ).status_code == 204
    await _assert_usage(client, "review")
    assert (await client.delete(CONNECTION)).status_code == 409
    removed = await client.delete("/v1/workspaces/review/tools/reviews")
    assert removed.status_code == 204
    await _assert_usage(client)
    assert (await client.delete(CONNECTION)).status_code == 204


@pytest.mark.asyncio
async def test_inline_credentials_never_reach_policy_or_storage(
    app, client, monkeypatch
):
    registry = app.state.registry
    refused = AsyncMock(wraps=registry.refusal)
    explain = AsyncMock(wraps=registry.explanation)
    monkeypatch.setattr(registry, "refusal", refused)
    monkeypatch.setattr(registry, "explanation", explain)
    config = {
        "connections": {
            "local": {"type": "airtable", "token": "inline-test-token"}
        },
        "mounts": {},
    }
    for url, body in [
        ("/v1/workspaces", {"id": "demo", "config": config}),
        ("/v1/workspaces?explain=true", {"config": config}),
        ("/v1/templates", {"name": "demo", "config": config}),
        (f"{WORKSPACE}/clone", {"override": config}),
        ("/v1/workspaces/load", {"key": "sample.tar", "override": config}),
    ]:
        response = await client.post(url, json=body)
        assert response.status_code == 400, response.text
        assert "mirage connection create" in response.text
        assert "inline-test-token" not in response.text
    refused.assert_not_awaited()
    explain.assert_not_awaited()
    assert await registry.saved_config("demo", None) is None
    assert (await client.get("/v1/templates")).json() == {"items": []}


@pytest.mark.asyncio
async def test_recheck_inferred_provider_after_policy(
    app, client, monkeypatch
):
    target = AsyncMock(return_value={"type": "notion"})
    monkeypatch.setattr(app.state.resources, "connection_target", target)
    short = {"connection": "work"}
    config = {"mounts": {"/bases": short, "/mirror": short}}
    refused = await client.post("/v1/workspaces", json={"config": config})
    assert refused.status_code == 400, refused.text
    assert "connection destination changed" in refused.text
    assert TOKEN not in refused.text
    target.assert_awaited_once_with("work")


@pytest.mark.asyncio
async def test_connections_cannot_supply_arbitrary_fields(client):
    pointer = {"from": "strukto", "ref": "work", "key": "token"}
    for config in [
        {"mounts": {"/": {**BASES, "connection": "missing"}}},
        {"mounts": {"/": {"vfs": "ram", "connection": "work"}}},
        {
            "mounts": {"/bases": BASES},
            "env": {"TOKEN": {**pointer, "readonly": True}},
        },
        {
            "mounts": {"/bases": BASES},
            "tools": {
                "airtable": {
                    "source": {"cli": "airtable"},
                    "config": {"token": pointer},
                }
            },
        },
    ]:
        refused = await client.post("/v1/workspaces", json={"config": config})
        assert refused.status_code == 400, refused.text
        assert TOKEN not in refused.text
