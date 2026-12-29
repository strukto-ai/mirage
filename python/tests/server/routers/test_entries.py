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


from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from mirage.resources.base import ResourceStore
from mirage.resources.errors import ResourceError
from mirage.resources.memory import MemoryRecords, MemorySealer
from mirage.resources.store import RecordResourceStore
from mirage.resources.types import EntryInput, TemplateInput
from mirage.server import build_app

DATASET = {
    "name": "hf_datasets",
    "type": "hf_datasets",
    "fields": {"repo_id": "example/data", "token": "hf_x"},
}
# A GitHub App's fields as an entry writes them, its block's as
# `app.<field>`.
APP = {"app.app_id": "7", "app.private_key": "k", "app.installation_id": 42}
SCOPE = {
    "start_time": "2026-01-01T00:00:00Z",
    "end_time": "2026-02-01T00:00:00Z",
}


@pytest.fixture
def records() -> MemoryRecords:
    return MemoryRecords()


@pytest.fixture
def store(records: MemoryRecords) -> ResourceStore:
    return RecordResourceStore("local", records, MemorySealer())


@pytest.fixture
def app(store: ResourceStore) -> FastAPI:
    return build_app(idle_grace_seconds=10.0, resource_store=store)


@pytest_asyncio.fixture
async def client(app: FastAPI) -> AsyncIterator[AsyncClient]:
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as c:
        yield c


@pytest.mark.asyncio
async def test_an_entry_answers_its_sealed_fields_by_name_only(client, store):
    r = await client.post("/v1/vfs", json=DATASET)
    assert r.status_code == 201, r.text
    created = r.json()
    assert created["config"] == {"repo_id": "example/data"}
    assert "hf_x" not in r.text
    assert created["id"] == "hf_datasets"
    assert created["kind"] == "vfs"
    assert created["builtin"] is False
    r = await client.get("/v1/vfs/hf_datasets")
    assert r.json()["sealed"] == ["token"]
    assert "hf_x" not in r.text
    listed = (await client.get("/v1/vfs")).json()["items"]
    assert [i["name"] for i in listed] == ["hf_datasets"]
    assert "used_by" not in listed[0]
    assert "sealed" not in listed[0]
    assert "hf_x" not in str(listed)
    revealed = await store.reveal_entry("vfs", "hf_datasets")
    assert revealed.sealed == {"token": "hf_x"}


@pytest.mark.asyncio
async def test_connection_types_show_destinations_and_write_only_fields(
    client,
):
    types = (await client.get("/v1/connections/types")).json()
    assert set(types) == {
        "airtable",
        "discord",
        "github",
        "graphql",
        "linear",
        "mcp",
        "notion",
        "openapi",
        "slack",
    }
    github = {f["name"]: f for f in types["github"]}
    assert github["app.private_key"]["secret"] is True
    assert github["app.repositories"]["type"] == "list"
    assert github["token"]["required"] is False
    assert "base_url" not in github
    for kind, names in [
        ("graphql", ["base_url"]),
        ("mcp", ["url"]),
        ("openapi", ["spec", "base_url"]),
    ]:
        assert [f["name"] for f in types[kind] if f["required"]] == [
            *names,
            "token",
        ]
        assert [f["name"] for f in types[kind] if f["secret"]] == ["token"]
        auth = {f["name"]: f for f in types[kind] if f.get("group") == "auth"}
        assert set(auth) == {"auth.type", "auth.name", "auth.username"}
        assert auth["auth.type"]["options"] == ["bearer", "header", "basic"]
        assert auth["auth.type"]["default"] == "bearer"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "settings", "secret"),
    [
        ("github", {}, "token"),
        ("notion", {}, "api_key"),
        (
            "github",
            {
                "app.app_id": "7",
                "app.installation_id": 42,
                "app.repositories": ["mirage"],
            },
            "app.private_key",
        ),
        ("graphql", {"base_url": "https://example.org/graphql"}, "token"),
        ("mcp", {"url": "https://mcp.example.com/tools"}, "token"),
        (
            "mcp",
            {
                "url": "https://mcp.example.com/tools",
                "auth.type": "header",
                "auth.name": "X-Key",
            },
            "token",
        ),
        (
            "graphql",
            {
                "base_url": "https://example.org/graphql",
                "auth.type": "basic",
                "auth.username": "agent",
            },
            "token",
        ),
        (
            "openapi",
            {
                "spec": "https://docs.example.com/api.json",
                "base_url": "https://api.example.com/v2",
            },
            "token",
        ),
    ],
)
async def test_connections_rotate_only_credentials(
    client, store, kind, settings, secret
):
    route = "/v1/connections/work"
    body = {
        "name": "work",
        "type": kind,
        "fields": {**settings, secret: "secret-old"},
    }
    created = await client.post("/v1/connections", json=body)
    assert created.status_code == 201, created.text
    assert created.json()["config"] == settings
    assert created.json()["kind"] == "connection"
    assert (await client.get("/v1/tools/work")).status_code == 404
    listed = await client.get(f"/v1/connections?type={kind}")
    assert listed.json()["items"] == [created.json()]
    got = await client.get(route)
    assert got.json()["sealed"] == [secret]
    for response in (created, listed, got):
        assert "secret-old" not in response.text
        assert "revision" not in response.text
    other = "github" if kind != "github" else "mcp"
    edits = [
        {"type": other, "fields": settings},
        {"fields": {**settings, secret: None}},
    ]
    changed = {"app.installation_id": 43, "app.repositories": ["other"]}
    for name in settings:
        value = changed.get(name, "https://other.example.com")
        edits.append({"fields": {**settings, name: value}})
    for edit in edits:
        refused = await client.put(route, json=edit)
        assert refused.status_code == 400, edit
        assert "secret-old" not in refused.text
    assert (
        await client.put(route, json={"fields": settings})
    ).status_code == 200
    assert (await store.reveal_entry("connection", "work")).sealed == {
        secret: "secret-old"
    }
    rotated = await client.put(
        route, json={"fields": {**settings, secret: "secret-new"}}
    )
    assert rotated.status_code == 200
    assert "secret-new" not in rotated.text
    assert "revision" not in rotated.text
    assert (await store.reveal_entry("connection", "work")).sealed == {
        secret: "secret-new"
    }
    assert (await client.delete(route)).status_code == 204
    assert (await client.get(route)).status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("force", [False, True])
async def test_missing_credential_keeps_inventory_available(
    client, records, store, force
):
    route = "/v1/connections/work"
    await records.write("connection", "work", {"type": "github", "fields": {}})
    good = {"name": "other", "type": "notion", "fields": {"api_key": "hidden"}}
    saved = await client.post("/v1/connections", json=good)
    filtered = await client.get("/v1/connections?type=notion&q=other")
    assert filtered.json() == {"items": [saved.json()]}
    listed = await client.get("/v1/connections")
    assert [i["name"] for i in listed.json()["items"]] == ["other", "work"]
    assert "hidden" not in listed.text
    got = await client.get(route)
    assert got.status_code == 200
    assert got.json()["sealed"] == []
    with pytest.raises(ResourceError) as exc:
        await store.reveal_entry("connection", "work")
    assert exc.value.code == "invalid"
    target = f"{route}?force=true" if force else route
    assert (await client.delete(target)).status_code == 204
    assert (await client.get("/v1/connections")).json() == {
        "items": [saved.json()]
    }
    assert (await client.delete(target)).status_code == 404
    invalid = await client.delete("/v1/connections/INVALID?force=true")
    assert invalid.status_code == 400


@pytest.mark.asyncio
async def test_rotation_cannot_overwrite_a_recreated_connection(
    client, store, monkeypatch
):
    original = EntryInput("work", "github", {}, {"token": "first"})
    replacement = EntryInput("work", "github", {}, {"token": "replacement"})
    await store.create_entry("connection", original)
    update = store.update_entry

    async def replace_before_update(kind, edit):
        await store.delete_entry(kind, edit.name)
        await store.create_entry(kind, replacement)
        return await update(kind, edit)

    monkeypatch.setattr(store, "update_entry", replace_before_update)
    refused = await client.put(
        "/v1/connections/work", json={"fields": {"token": "stale-token"}}
    )
    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "conflict"
    assert "stale-token" not in refused.text
    assert "replacement" not in refused.text
    assert (await store.reveal_entry("connection", "work")).sealed == {
        "token": "replacement"
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["rotated", "recreated"])
async def test_delete_cannot_remove_a_changed_connection(
    client, store, monkeypatch, change
):
    original = EntryInput("work", "github", {}, {"token": "first"})
    replacement = EntryInput("work", "github", {}, {"token": "replacement"})
    await store.create_entry("connection", original)
    remove = store.delete_entry

    async def change_before_delete(kind, name, *args, **kwargs):
        if change == "recreated":
            await remove(kind, name)
            await store.create_entry(kind, replacement)
        else:
            await store.update_entry(kind, replacement)
        await remove(kind, name, *args, **kwargs)

    monkeypatch.setattr(store, "delete_entry", change_before_delete)
    refused = await client.delete("/v1/connections/work")
    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "conflict"
    assert "replacement" not in refused.text
    assert (await store.reveal_entry("connection", "work")).sealed == {
        "token": "replacement"
    }


@pytest.mark.asyncio
async def test_connections_refuse_invalid_references_and_destinations(client):
    https = "https://example.com/mcp"
    pointer = {"from": "aws", "ref": "box", "key": "token"}
    cases = [
        ("github", {}),
        ("github", {**APP, "token": "secret-x"}),
        ("github", {**APP, "app.installation_id": -1}),
        ("github", {**APP, "app.repositories": []}),
        ("github", {"token": pointer}),
        ("github", {"token": {**pointer, "from": "strukto"}}),
        ("github", {"token": {**pointer, "from": "dotenv"}}),
        ("github", {"token": {**pointer, "from": "env"}}),
        ("github", {"token": {"from": "env", "key": "bad key"}}),
        ("github", {"token": {"from": "aws-sm", "key": "secret-x"}}),
        ("github", {"token": {**pointer, "from": "1password"}}),
        (
            "github",
            {"token": {"from": "1password", "ref": "op://a/b/x", "key": "y"}},
        ),
        ("mcp", {"url": https, "token": "secret-x", "headers": {}}),
        ("mcp", {"url": https, "token": "secret-x\n"}),
        ("mcp", {"url": https}),
        (
            "openapi",
            {"spec": "local.json", "base_url": https, "token": "secret-x"},
        ),
    ]
    for url in (
        "http://example.com",
        "https://user:secret-x@example.com",
        "https://example.com:invalid",
        "https://example.com/\nsecret-x",
        "https://example.com?key=secret-x",
        "https://example.com#secret-x",
        pointer,
        {"from": "env", "key": "HOST_URL"},
    ):
        cases.append(("mcp", {"url": url, "token": "secret-x"}))
    for kind, fields in cases:
        r = await client.post(
            "/v1/connections",
            json={"name": "work", "type": kind, "fields": fields},
        )
        assert r.status_code == 400, fields
        assert "secret-x" not in r.text
    assert (await client.get("/v1/connections")).json() == {"items": []}


@pytest.mark.asyncio
async def test_connections_require_a_single_account(app, client):
    app.state.registry.accounts_required = True
    refused = await client.get("/v1/connections")
    assert refused.status_code == 501
    assert refused.json()["error"]["message"] == (
        "saved resources require a single-account server"
    )
    assert (await client.get("/v1/connections/types")).status_code == 501
    refused = await client.delete("/v1/connections/work?force=true")
    assert refused.status_code == 501


@pytest.mark.asyncio
async def test_a_name_is_taken_once_across_kinds(client):
    assert (await client.post("/v1/vfs", json=DATASET)).status_code == 201
    r = await client.post("/v1/vfs", json=DATASET)
    assert r.status_code == 409
    assert r.json()["error"]["message"] == "hf_datasets already exists"
    gh = {"name": "hf_datasets", "type": "gh", "fields": {"token": "t"}}
    assert (await client.post("/v1/tools", json=gh)).status_code == 409


@pytest.mark.asyncio
async def test_an_entry_answers_only_under_its_kind(client):
    await client.post("/v1/vfs", json=DATASET)
    r = await client.get("/v1/tools/hf_datasets")
    assert r.status_code == 404
    assert r.json()["error"]["message"] == "tool not found"


@pytest.mark.asyncio
async def test_put_keeps_a_sealed_field_left_out_and_null_removes_it(
    client, store
):
    await client.post("/v1/vfs", json=DATASET)
    r = await client.put(
        "/v1/vfs/hf_datasets", json={"fields": {"repo_id": "o/r"}}
    )
    assert r.status_code == 200, r.text
    assert r.json()["config"] == {"repo_id": "o/r"}
    assert (await store.reveal_entry("vfs", "hf_datasets")).sealed == {
        "token": "hf_x"
    }
    r = await client.put(
        "/v1/vfs/hf_datasets",
        json={"fields": {"repo_id": "o/r", "token": "hf_y"}},
    )
    assert (await store.reveal_entry("vfs", "hf_datasets")).sealed == {
        "token": "hf_y"
    }
    r = await client.put(
        "/v1/vfs/hf_datasets",
        json={"fields": {"repo_id": "o/r", "token": None}},
    )
    assert r.status_code == 200, r.text
    assert (await client.get("/v1/vfs/hf_datasets")).json()["sealed"] == []
    await client.post(
        "/v1/tools",
        json={
            "name": "mcp1",
            "type": "mcp",
            "fields": {
                "url": "https://mcp.example.com",
                "auth.type": "bearer",
                "auth.token": "s",
            },
        },
    )
    r = await client.put(
        "/v1/tools/mcp1",
        json={
            "fields": {"url": "https://mcp.example.com", "auth.token": None}
        },
    )
    assert r.status_code == 200, r.text
    assert (await client.get("/v1/tools/mcp1")).json()["sealed"] == []


@pytest.mark.asyncio
async def test_fields_are_checked_against_the_type(client):
    cases = [
        ({"type": "nope", "fields": {}}, "type must be a vfs: "),
        (
            {"type": "hf_datasets", "fields": {"token": "t", "x": 1}},
            "hf_datasets has no field x; it takes ",
        ),
        (
            {"type": "hf_datasets", "fields": {"token": "t", "timeout": "1"}},
            "timeout must be a number",
        ),
        ({"type": "hf_datasets", "fields": []}, "fields must be an object"),
    ]
    for body, detail in cases:
        r = await client.post("/v1/vfs", json={"name": "x", **body})
        assert r.status_code == 400, body
        assert r.json()["error"]["message"].startswith(detail), r.json()
    r = await client.post(
        "/v1/tools",
        json={"name": "m", "type": "mcp", "fields": {"url": "http://a.b"}},
    )
    assert (
        r.json()["error"]["message"]
        == "url must be the MCP server's https URL"
    )
    r = await client.post("/v1/vfs", json={**DATASET, "name": "sec_x"})
    assert r.status_code == 400
    assert "not look like an id" in r.json()["error"]["message"]
    for fields, message in [
        ({}, "gh takes exactly one of token or app; got neither"),
        (
            {"token": "t", **APP},
            "gh takes exactly one of token or app; got both",
        ),
        ({"app.app_id": "7"}, "app.private_key is required"),
    ]:
        r = await client.post(
            "/v1/tools", json={"name": "g", "type": "gh", "fields": fields}
        )
        assert r.status_code == 400
        assert r.json()["error"]["message"] == message
    r = await client.post(
        "/v1/tools", json={"name": "app", "type": "gh", "fields": APP}
    )
    assert r.status_code == 201, r.text
    public = {"type": "hf_datasets", "fields": {"repo_id": "o/r"}}
    r = await client.post("/v1/vfs", json={"name": "public", **public})
    assert r.status_code == 201, r.text


# A saved mcp tool names its server by URL or by command, as a tools
# entry does; the workspace's tool block names the machine.
@pytest.mark.asyncio
async def test_a_saved_mcp_tool_takes_a_url_or_a_command(client):
    cases = [
        (
            {"url": "https://a.b", "command": "npx"},
            "mcp takes exactly one of url or command; got both",
        ),
        ({}, "mcp takes exactly one of url or command; got neither"),
        (
            {"command": "npx", "auth.type": "bearer", "auth.token": "t"},
            "auth and oauth go with a url, not a command",
        ),
        (
            {"url": "https://a.b", "args": ["-y"]},
            "args and cwd go with a command",
        ),
        ({"command": "npx", "machine": "box"}, "mcp has no field machine"),
        ({"command": "   "}, "command must not be empty"),
        ({"command": "npx", "args": ["-y", 1]}, "args must be a list"),
    ]
    for fields, message in cases:
        r = await client.post(
            "/v1/tools", json={"name": "m", "type": "mcp", "fields": fields}
        )
        assert r.status_code == 400, fields
        assert r.json()["error"]["message"].startswith(message), r.json()
    command = {"command": "npx", "args": ["-y", "srv", ""], "cwd": "/w"}
    r = await client.post(
        "/v1/tools", json={"name": "m", "type": "mcp", "fields": command}
    )
    assert r.status_code == 201, r.text


@pytest.mark.asyncio
async def test_a_pointer_is_refused_until_its_store_is_saved(client):
    pointer = {"from": "aws", "ref": "data", "key": "token"}
    body = {**DATASET, "fields": {**DATASET["fields"], "token": pointer}}
    r = await client.post("/v1/vfs", json=body)
    assert r.status_code == 400
    assert r.json() == {
        "error": {
            "code": "invalid_request",
            "message": "no such secret store: aws",
            "missing": ["aws"],
            "fix": "add aws under Secret stores",
        }
    }
    r = await client.get("/v1/stores")
    assert r.status_code == 404


@pytest.mark.asyncio
async def test_delete_wipes_even_while_a_template_uses_it(client, store):
    await client.post("/v1/vfs", json=DATASET)
    config = {
        "mounts": {
            "/data": {
                "vfs": "hf_datasets",
                "config": {
                    "token": {
                        "from": "strukto",
                        "ref": "hf_datasets",
                        "key": "token",
                    }
                },
            }
        }
    }
    await store.put_template(TemplateInput(name="agent", config=config))
    assert "used_by" not in (await client.get("/v1/vfs")).json()["items"][0]
    assert (await client.delete("/v1/vfs/hf_datasets")).status_code == 204
    assert (await store.get_template("agent")).config == config
    assert (await client.get("/v1/vfs/hf_datasets")).status_code == 404
    assert (await client.delete("/v1/vfs/hf_datasets")).status_code == 404
    await client.post(
        "/v1/vfs",
        json={**DATASET, "fields": {**DATASET["fields"], "token": "n"}},
    )
    assert (await store.reveal_entry("vfs", "hf_datasets")).sealed == {
        "token": "n"
    }


@pytest.mark.asyncio
async def test_list_filters_by_type_and_name(client):
    await client.post("/v1/vfs", json=DATASET)
    await client.post(
        "/v1/vfs",
        json={
            "name": "work-alt",
            "type": "hf_datasets",
            "fields": DATASET["fields"],
        },
    )
    await client.post(
        "/v1/vfs",
        json={"name": "notes", "type": "notion", "fields": {"api_key": "k"}},
    )

    async def names(query: str) -> list[str]:
        items = (await client.get(f"/v1/vfs{query}")).json()["items"]
        return [i["name"] for i in items]

    assert await names("") == ["hf_datasets", "notes", "work-alt"]
    assert await names("?type=hf_datasets") == ["hf_datasets", "work-alt"]
    assert await names("?q=notes&q=ALT&type=notion&type=hf_datasets") == [
        "work-alt"
    ]
    assert await names("?q=ALT") == ["work-alt"]
    assert await names("?q=%20&type=") == ["hf_datasets", "notes", "work-alt"]


@pytest.mark.asyncio
async def test_types_are_read_off_the_config_schemas(client):
    vfs = (await client.get("/v1/vfs/types")).json()
    token = next(f for f in vfs["hf_datasets"] if f["name"] == "token")
    assert token == {
        "name": "token",
        "type": "string",
        "secret": True,
        "required": False,
        "description": "Hugging Face access token; unset sends anonymous "
        "requests, which reach public repositories only.",
    }
    assert "github" not in vfs
    assert "ram" not in vfs
    clis = (await client.get("/v1/tools/types")).json()
    key = next(f for f in clis["gh"] if f["name"] == "app.private_key")
    assert key["group"] == "app"
    assert key["secret"] is True
    assert key["required"] is True
    assert "git" not in clis
    auth = {f["name"]: f for f in clis["mcp"]}["auth.type"]
    assert auth["group"] == "auth"
    assert auth["options"] == ["bearer", "header", "basic"]
    machines = (await client.get("/v1/machines/types")).json()
    key = {f["name"]: f for f in machines["daytona"]}["api_key"]
    assert key["secret"] is True
    ssh = {f["name"]: f for f in machines["ssh"]}
    assert ssh["host"]["type"] == "string"
    assert ssh["host"]["required"] is True
    assert ssh["port"]["type"] == "number"
    assert ssh["port"]["required"] is False
    assert ssh["timeout"]["default"] == 30
    assert ssh["mount_type"]["options"] == ["ssh", "mirage", "own", "both"]
    assert ssh["private_key"]["secret"] is True
    kubernetes = {f["name"]: f for f in machines["kubernetes"]}
    assert kubernetes["token"]["secret"] is True
    assert "env" not in ssh
    assert "on_pause" not in ssh
    e2b = {f["name"]: f for f in machines["e2b"]}
    assert e2b["on_pause"]["options"] == ["pause"]
    assert e2b["on_pause"]["required"] is False


# Settings a model checks or rewrites as it reads them.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "secret", "fields", "built"),
    [
        (
            "databricks_volume",
            "token",
            {
                "catalog": "main",
                "schema": "raw",
                "volume": "files",
                "host": "https://dbc.example.com/",
                "root_path": "/team/",
            },
            {"host": "https://dbc.example.com", "root_path": "/team"},
        ),
        (
            "tidb_filesystem",
            "token",
            {"host": "https://fs.example.com/", "root_path": "team"},
            {"host": "https://fs.example.com", "root_path": "/team"},
        ),
        (
            "hf_buckets",
            "token",
            {"bucket": "acme/files", "key_prefix": "/team"},
            {"key_prefix": "team/"},
        ),
        (
            "hf_datasets",
            "token",
            {"repo_id": "acme/data", "key_prefix": "/team"},
            {"key_prefix": "team/"},
        ),
        ("slack", "token", SCOPE, SCOPE),
        ("discord", "token", SCOPE, SCOPE),
        ("wandb", "api_key", {"entities": ["acme"]}, {"entities": ["acme"]}),
    ],
)
async def test_a_workspace_mounts_with_what_an_entry_saves(
    app, client, kind, secret, fields, built
):
    given = {**fields, secret: "x-1"}
    saved = await client.post(
        "/v1/vfs", json={"name": "data", "type": kind, "fields": given}
    )
    assert saved.status_code == 201, saved.text
    assert saved.json()["config"] == fields
    config = {
        key: {"from": "strukto", "ref": "data", "key": key} for key in given
    }
    mounts = {"/data": {"vfs": kind, "config": config}}
    created = await client.post(
        "/v1/workspaces", json={"config": {"mounts": mounts}}
    )
    assert created.status_code == 201, created.text
    ws = app.state.registry.get(created.json()["id"]).runner.ws
    mounted = ws.mount("/data").vfs.config
    assert {name: getattr(mounted, name) for name in built} == built


@pytest.mark.asyncio
async def test_a_machine_is_checked_against_its_field_types(client):
    made = await client.post(
        "/v1/machines",
        json={
            "name": "box",
            "type": "ssh",
            "fields": {"host": "h", "port": 2222},
        },
    )
    assert made.status_code == 201, made.text
    assert made.json()["config"] == {"host": "h", "port": 2222}
    hostless = await client.post(
        "/v1/machines",
        json={"name": "box2", "type": "ssh", "fields": {"port": 22}},
    )
    assert hostless.status_code == 400


@pytest.mark.asyncio
async def test_a_machine_saves_its_runtime_and_sandbox_settings(client):
    engine = await client.post(
        "/v1/machines",
        json={
            "name": "js",
            "type": "in_process",
            "fields": {"runtime": "quickjs", "home": "/opt/qjs"},
        },
    )
    assert engine.status_code == 201, engine.text
    assert engine.json()["config"] == {
        "runtime": "quickjs",
        "home": "/opt/qjs",
    }
    host = await client.post(
        "/v1/machines",
        json={
            "name": "box",
            "type": "host",
            "fields": {"sandbox.fs_writable": ["/tmp/w"]},
        },
    )
    assert host.status_code == 201, host.text
    assert host.json()["config"] == {"sandbox.fs_writable": ["/tmp/w"]}


@pytest.mark.asyncio
async def test_a_machine_keeps_its_credential_sealed(client):
    r = await client.post(
        "/v1/machines",
        json={
            "name": "dt",
            "type": "daytona",
            "fields": {"sandbox_id": "s1", "api_key": "k"},
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["config"] == {"sandbox_id": "s1"}


@pytest.mark.asyncio
async def test_a_remote_monty_takes_a_url_and_seals_its_key(client):
    machines = (await client.get("/v1/machines/types")).json()
    fields = {f["name"]: f for f in machines["remote"]}
    assert set(fields) == {
        "runtime",
        "url",
        "api_key",
        "max_memory",
        "captures",
    }
    assert fields["runtime"]["options"] == ["monty"]
    assert fields["runtime"]["required"] is True
    assert fields["url"]["required"] is False
    assert fields["api_key"]["secret"] is True
    assert not {"url", "api_key"} & {f["name"] for f in machines["in_process"]}
    made = await client.post(
        "/v1/machines",
        json={
            "name": "py",
            "type": "remote",
            "fields": {"runtime": "monty", "url": "https://m", "api_key": "k"},
        },
    )
    assert made.status_code == 201, made.text
    assert made.json()["config"] == {"runtime": "monty", "url": "https://m"}


@pytest.mark.asyncio
async def test_delete_refuses_an_entry_a_workspace_names_unless_forced(
    tmp_path, store
):
    data = tmp_path / "data"
    data.mkdir()
    box = EntryInput(
        name="box", type="disk", fields={}, sealed={"root": str(data)}
    )
    await store.create_entry("vfs", box)
    root = {"from": "strukto", "ref": "box", "key": "root"}
    config = {"mounts": {"/": {"vfs": "disk", "config": {"root": root}}}}
    app = build_app(
        idle_grace_seconds=10.0,
        resource_store=store,
        state_root=tmp_path / "state",
    )
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        body = {"id": "demo", "config": config}
        assert (
            await client.post("/v1/workspaces", json=body)
        ).status_code == 201
        assert (
            await client.post("/v1/workspaces/demo/stop")
        ).status_code == 200
        r = await client.delete("/v1/vfs/box")
        assert (r.status_code, r.json()["error"]) == (
            409,
            {
                "code": "conflict",
                "message": "box is used by workspaces demo",
                "param": "force",
            },
        )
        r = await client.delete("/v1/vfs/box?force=true")
        assert r.status_code == 204
        r = await client.post("/v1/workspaces/demo/start")
        assert (r.status_code, r.json()["error"]["message"]) == (
            400,
            "box is not saved as a VFS, tool or machine",
        )
        await store.create_entry("vfs", box)
        r = await client.post("/v1/workspaces/demo/start")
        assert r.status_code == 200, r.text
        await client.post("/v1/vfs", json=DATASET)
        assert (await client.delete("/v1/vfs/hf_datasets")).status_code == 204
        await client.delete("/v1/workspaces/demo")
