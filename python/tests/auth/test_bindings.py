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
from unittest.mock import AsyncMock

import pytest
from graphql import build_schema, get_introspection_query, graphql_sync

from mirage import Connection, Workspace
from mirage.auth.bindings import bind_mount, bind_tool, infer_vfs
from mirage.config import WorkspaceConfig, resolve_secrets
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.types import GraphQLAnswer
from mirage.core.openapi.client import OpenAPIClient
from mirage.resources.refs import connection_refs

TOKEN = "test-credential"
MCP = "https://tools.example.org/mcp"
SPEC = "https://orders.example.org/openapi.json"
BASE = "https://orders.example.org/api"
DOCUMENT = "query Orders { orders { total } }"
SCHEMA = "type Query { orders: [Order!]! } type Order { total: Int! }"
CONNECTIONS = {
    "reports": Connection("graphql", {"base_url": BASE, "token": TOKEN}),
    "wiki": Connection("mcp", {"url": MCP, "token": TOKEN}),
    "orders": Connection(
        "openapi", {"spec": SPEC, "base_url": BASE, "token": TOKEN}
    ),
    "work": Connection("github", {"token": TOKEN}),
    "notes": Connection("notion", {"api_key": TOKEN}),
}


@pytest.mark.parametrize(
    "kind",
    ["airtable", "discord", "mcp", "notion", "slack"],
)
def test_infer_mountable_provider(kind):
    assert infer_vfs(kind) == kind


@pytest.mark.parametrize(
    "kind", ["github", "graphql", "linear", "openapi", "unknown"]
)
def test_no_default_for_tool_only_or_unknown_provider(kind):
    with pytest.raises(ValueError, match="no default VFS"):
        infer_vfs(kind)


@pytest.mark.parametrize(
    "auth",
    [
        {"type": "bearer"},
        {"type": "header", "name": "X-API-Key"},
        {"type": "basic", "username": "agent"},
    ],
)
def test_remote_auth_binds_once_for_files_and_tools(auth):
    fields = {f"auth.{key}": value for key, value in auth.items()}
    expected = {**auth, "token": TOKEN}
    for name, source in [
        ("wiki", "mcp"),
        ("orders", "openapi"),
        ("reports", {"graphql": DOCUMENT}),
    ]:
        account = CONNECTIONS[name]
        entries = {
            name: Connection(account.type, {**account.fields, **fields})
        }
        bound = bind_tool(name, entries, source, {})
        assert bound["config"]["auth"] == expected
        if name == "wiki":
            bound["config"]["auth"]["token"] = "changed"
            mount = bind_mount(name, entries, None, {})
            assert mount["config"] == {"url": MCP, "auth": expected}


@pytest.mark.parametrize(
    "settings",
    [
        {"auth.type": "query"},
        {"auth.type": None},
        {"auth.name": "X-API-Key"},
        {"auth.type": "basic"},
        {"auth.type": "basic", "auth.username": "a:b"},
        {"auth.type": "basic", "auth.username": "a\nb"},
        {
            "auth.type": "basic",
            "auth.username": {"from": "env", "key": "USER"},
        },
        {"auth.type": "header"},
        {"auth.type": "header", "auth.name": "X-Key", "auth.username": "a"},
        {"auth.type": "bearer", "auth.token": "other"},
        *[
            {"auth.type": "header", "auth.name": name}
            for name in (
                "Bad Header",
                "hoST",
                "Content-Length",
                "Content_Length",
                "__proto__",
                "Mcp-Session-Id",
                "Authorization",
                "X-Forwarded-Host",
                "Proxy-Authorization",
                "Cookie",
                "Transfer-Encoding",
                "Sec-Fetch-Mode",
                "X-Key\n",
            )
        ],
    ],
)
def test_connection_auth_rejects_unsafe_or_irrelevant_fields(settings):
    fields = {"url": MCP, "token": TOKEN, **settings}
    with pytest.raises(ValueError) as error:
        bind_mount("wiki", {"wiki": Connection("mcp", fields)}, None, {})
    assert TOKEN not in str(error.value)


def test_native_auth_cannot_be_replaced_by_header_credentials():
    fields = {"api_key": TOKEN, "auth.type": "header", "auth.name": "X-Key"}
    with pytest.raises(ValueError, match="invalid connection fields"):
        bind_tool(
            "notes",
            {"notes": Connection("notion", fields)},
            {"cli": "ntn"},
            {},
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("shorthand", [False, True])
async def test_resolve_connections_without_changing_the_document(shorthand):
    config = WorkspaceConfig.model_validate(
        {
            "mounts": {
                "/wiki": {
                    "vfs": "mcp",
                    "connection": "wiki",
                    "config": {"view": "skills"},
                }
            },
            "tools": {
                "search": {
                    "source": "mcp" if shorthand else {"mcp": MCP},
                    "connection": "wiki",
                },
                "orders": {
                    "source": "openapi" if shorthand else {"openapi": SPEC},
                    "connection": "orders",
                    "config": {"tags": ["read"]},
                },
            },
        }
    )
    assert connection_refs(config.model_dump()) == ["wiki", "orders"]
    with pytest.raises(ValueError, match="connection"):
        config.to_workspace_kwargs()
    with pytest.raises(ValueError, match="unknown connection"):
        await resolve_secrets(config)
    result = await resolve_secrets(config, connections=CONNECTIONS)
    auth = {"type": "bearer", "token": TOKEN}
    assert result.mounts["/wiki"].config == {
        "url": MCP,
        "auth": auth,
        "view": "skills",
    }
    assert result.tools["search"].config == {"auth": auth}
    assert result.tools["orders"].config == {
        "auth": auth,
        "base_url": BASE,
        "tags": ["read"],
    }
    assert TOKEN not in config.model_dump_json()
    assert TOKEN not in repr(CONNECTIONS)
    if shorthand:
        assert config.tools["search"].source == "mcp"
        assert config.tools["orders"].source == "openapi"
    else:
        config.tools["search"].source["mcp"] = MCP + "/other"
    assert result.tools["search"].source == {"mcp": MCP}
    assert result.tools["orders"].source == {"openapi": SPEC}


@pytest.mark.parametrize(
    "block",
    [
        {"source": "mcp"},
        {"source": "openapi"},
        {"source": "graphql"},
        {"source": "gh", "connection": "work"},
    ],
)
def test_source_shorthand_requires_a_named_remote_connection(block):
    with pytest.raises(ValueError, match="source"):
        WorkspaceConfig.model_validate({"mounts": {}, "tools": {"api": block}})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "block",
    [
        {"source": "mcp", "connection": "work"},
        {"source": "openapi", "connection": "wiki"},
        {"source": "graphql", "connection": "wiki"},
        {
            "source": "mcp",
            "connection": "wiki",
            "config": {"headers": {"Host": "other"}},
        },
        {
            "source": "openapi",
            "connection": "orders",
            "config": {"base_url": MCP},
        },
        {
            "source": "graphql",
            "connection": "reports",
            "config": {"base_url": MCP},
        },
    ],
)
async def test_source_shorthand_keeps_connection_restrictions(block):
    ws = Workspace({})
    try:
        with pytest.raises(ValueError, match="connection"):
            await ws.add_tools({"api": block}, connections=CONNECTIONS)
        assert not ws.clis()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_live_graphql_shorthand_has_the_operations_of_its_endpoint(
    monkeypatch,
):
    described = graphql_sync(build_schema(SCHEMA), get_introspection_query())
    assert described.data is not None
    query = AsyncMock(return_value=GraphQLAnswer(described.data, None))
    monkeypatch.setattr(GraphQLClient, "query", query)
    bound = bind_tool("reports", CONNECTIONS, {"graphql": BASE}, {})
    assert bound["source"] == {"graphql": BASE}
    ws = Workspace({})
    try:
        await ws.add_tools(
            {"api": {"source": "graphql", "connection": "reports"}},
            connections=CONNECTIONS,
        )
        query.assert_awaited_once()
        assert ws.clis()["api"].config.base_url == BASE
        assert list(ws.clis()["api"].cli.handlers) == ["orders"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_managed_graphql_keeps_the_host_document_and_typed_results():
    source = {"graphql": DOCUMENT}
    config = {"schema_sdl": SCHEMA}
    tool = {"source": source, "connection": "reports", "config": config}
    bound = bind_tool("reports", CONNECTIONS, source, config)
    assert bound["config"] == {
        "base_url": BASE,
        "auth": {"type": "bearer", "token": TOKEN},
        "schema_sdl": SCHEMA,
    }
    with Workspace({}) as ws:
        await ws.add_tools({"api": tool}, connections=CONNECTIONS)
        source["graphql"] = "query Other { items }"
        assert bound["source"] == {"graphql": DOCUMENT}
        (hit,) = await ws.tools.search("Orders")
        orders = hit["outputSchema"]["properties"]["orders"]
        assert orders["type"] == "array"
        assert orders["items"]["properties"]["total"]["type"] == "integer"
        assert TOKEN not in str(hit)
        assert config == {"schema_sdl": SCHEMA}


@pytest.mark.asyncio
async def test_live_openapi_shorthand_uses_the_approved_spec(monkeypatch):
    operation = {"operationId": "list", "summary": "List orders"}
    document = {"openapi": "3.0.0", "paths": {"/orders": {"get": operation}}}
    fetch = AsyncMock(return_value=json.dumps(document))
    monkeypatch.setattr(OpenAPIClient, "fetch_spec", fetch)
    ws = Workspace({})
    tool = {"source": "openapi", "connection": "orders"}
    try:
        await ws.add_tools({"api": tool}, connections=CONNECTIONS)
        fetch.assert_awaited_once()
        config = ws.clis()["api"].config
        assert (config.spec, config.base_url) == (SPEC, BASE)
        assert tool == {"source": "openapi", "connection": "orders"}
    finally:
        await ws.close()


@pytest.mark.parametrize(
    ("name", "config"),
    [
        ("notes", {"branch": "main"}),
        ("notes", {"api_key": "other"}),
        ("wiki", {"url": MCP + "/other"}),
        ("wiki", {"auth": {"type": "bearer", "token": "other"}}),
    ],
)
def test_mount_refuses_tool_settings_and_account_overrides(name, config):
    with pytest.raises(ValueError, match="^unsupported connection setting$"):
        bind_mount(name, CONNECTIONS, None, config)


@pytest.mark.parametrize(
    ("name", "source", "config"),
    [
        ("reports", {"graphql": DOCUMENT}, {"base_url": MCP}),
        ("reports", {"graphql": DOCUMENT}, {"auth": {}}),
        ("reports", {"graphql": DOCUMENT}, {"oauth": {}}),
        ("reports", {"graphql": DOCUMENT}, {"headers": {"Host": "other"}}),
        ("reports", {"graphql": DOCUMENT, "cli": "gh"}, {}),
        ("reports", {"graphql": " "}, {}),
        ("reports", {"graphql": MCP}, {}),
        ("reports", {"openapi": SPEC}, {}),
        ("orders", {"graphql": DOCUMENT}, {}),
        ("notes", {"cli": "ntn"}, {"api_key": "other"}),
        ("notes", {"cli": "ntn"}, {"base_url": BASE}),
        ("notes", {"cli": "linear"}, {}),
        ("work", {"cli": "gh"}, {"base_url": BASE}),
        ("work", {"cli": "gh"}, {"ref": "main"}),
        ("work", {"functions": "script.py"}, {}),
        ("work", {"script": "script.py"}, {}),
        ("work", {"cli": "git"}, {}),
        ("wiki", {"mcp": MCP + "/other"}, {}),
        ("wiki", {"mcp": MCP}, {"headers": {"Host": "other"}}),
        ("wiki", {"mcp": MCP}, {"auth": {"type": "bearer", "token": "other"}}),
        ("orders", {"openapi": SPEC}, {"base_url": MCP}),
        ("orders", {"openapi": MCP}, {}),
        ("orders", {"openapi": SPEC}, {"oauth": {}}),
    ],
)
def test_refuse_redirects_and_credential_overrides(name, source, config):
    with pytest.raises(ValueError, match="connection") as error:
        bind_tool(name, CONNECTIONS, source, config)
    assert TOKEN not in str(error.value)


@pytest.mark.parametrize("name", ["", "../other", "space here", 1])
def test_invalid_connection_name(name):
    with pytest.raises(ValueError, match="connection"):
        WorkspaceConfig.model_validate(
            {"mounts": {"/notes": {"vfs": "notion", "connection": name}}}
        )
    with pytest.raises(ValueError, match="connection"):
        WorkspaceConfig.model_validate(
            {
                "mounts": {},
                "tools": {"gh": {"source": {"cli": "gh"}, "connection": name}},
            }
        )


@pytest.mark.parametrize("config", [None, []])
def test_bound_mount_config_must_be_a_mapping(config):
    mount = {"vfs": "mcp", "connection": "wiki", "config": config}
    with pytest.raises(ValueError, match="config"):
        WorkspaceConfig.model_validate({"mounts": {"/wiki": mount}})


@pytest.mark.parametrize(
    "spec",
    [
        "HTTPS://example.org/spec",
        "http://localhost/spec",
        "https://@example.org/spec",
        "https://%65xample.org/spec",
        "https://example.org/spec?",
        "https://example.org/spec#",
        r"https://example.org/a\b",
        "https://bad^host/spec",
        "https://example.org:/spec",
        "https://[::1]:",
    ],
)
def test_openapi_requires_a_fetchable_spec_url(spec):
    fields = {"spec": spec, "base_url": BASE, "token": TOKEN}
    host = {"orders": Connection("openapi", fields)}
    with pytest.raises(ValueError, match="spec must be an HTTPS URL") as error:
        bind_tool("orders", host, {"openapi": spec}, {})
    assert TOKEN not in str(error.value)


def test_provider_allows_escapes_and_at_signs_in_the_path():
    url = "https://example.org:8443/team%20docs/@me"
    host = {"wiki": Connection("mcp", {"url": url, "token": TOKEN})}
    assert bind_mount("wiki", host, None, {})["config"]["url"] == url


def test_host_values_are_validated_before_use():
    with pytest.raises(ValueError, match="does not match"):
        bind_tool("work", CONNECTIONS, {"cli": "gh", "mcp": MCP}, {})
    with pytest.raises(ValueError, match="does not match"):
        bind_mount("wiki", CONNECTIONS, "notion", {})
    with pytest.raises(ValueError, match="no default VFS"):
        bind_mount("orders", CONNECTIONS, None, {})
    invalid = {"wiki": Connection("mcp", {"url": MCP, "token": TOKEN + "\n"})}
    with pytest.raises(ValueError, match="invalid connection token") as error:
        bind_mount("wiki", invalid, "mcp", {})
    assert TOKEN not in str(error.value)


def test_app_installation_and_repository_scope():
    app = {
        "app_id": "42",
        "installation_id": 12,
        "private_key": "key",
        "repositories": ["project"],
    }
    host = {
        "app": Connection("github", {f"app.{k}": v for k, v in app.items()})
    }
    with pytest.raises(ValueError, match="no default VFS"):
        bind_mount("app", host, None, {})
    bound = bind_tool("app", host, {"cli": "gh"}, {})["config"]
    assert bound == {"app": app}
    app["repositories"].append("other")
    assert bound["app"]["repositories"] == ["project"]


@pytest.mark.asyncio
async def test_registration_is_atomic_on_mismatch():
    ws = Workspace({})
    gh = {"source": {"cli": "gh"}, "connection": "work"}
    try:
        with pytest.raises(ValueError, match="connection"):
            await ws.add_tools(
                {
                    "gh": gh,
                    "bad": {"source": {"mcp": MCP}, "connection": "work"},
                },
                connections=CONNECTIONS,
            )
        assert "gh" not in ws.clis()
        await ws.add_tools({"gh": gh}, connections=CONNECTIONS)
        assert ws.clis()["gh"].config.token.get_secret_value() == TOKEN
    finally:
        await ws.close()
