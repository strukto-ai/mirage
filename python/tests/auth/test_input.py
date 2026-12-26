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

import pytest

from mirage import (
    MCPVFS,
    VFS,
    Auth,
    DiscordVFS,
    GitHubVFS,
    SlackVFS,
    Workspace,
    build_vfs,
)
from mirage.auth.input import tool_input, vfs_input
from mirage.config import WorkspaceConfig, resolve_secrets
from mirage.core.github.config import GitHubConfig
from mirage.core.mcp.config import MCPConfig, MCPMountConfig
from mirage.tools.sources import CLITool, GraphQLTool, MCPTool

TOKEN = "private-test-credential"
REPO = {"owner": "org", "repo": "private"}
AUTH: Auth = {"type": "token", "token": TOKEN}
GH = {"source": {"cli": "gh"}, "auth": AUTH}
URL = "https://example.org/api"


def test_github_constructor_uses_resolved_credentials_offline():
    assert GitHubVFS(**REPO).client.account.anonymous
    github = GitHubVFS(**REPO, auth=AUTH)
    assert isinstance(github, VFS)
    assert github.client.account.config.token.get_secret_value() == TOKEN
    assert TOKEN not in json.dumps(github.get_state())
    app: Auth = {
        "type": "github_app",
        "app_id": "Iv1.id",
        "installation_id": 3,
        "private_key": TOKEN,
        "permissions": {"contents": "read"},
    }
    settings = GitHubConfig(**REPO, base_url=URL, timeout=12, ref="dev")
    github = GitHubVFS(settings, auth=app)
    account = github.client.account.config
    assert (account.base_url, account.timeout, github.client.ref) == (
        URL,
        12,
        "dev",
    )
    assert account.app.private_key.get_secret_value() == TOKEN
    assert account.app.permissions == {"contents": "read"}
    assert TOKEN not in json.dumps(github.get_state())
    assert settings.app is None


def test_github_constructor_refuses_ambiguous_or_unresolved_auth():
    with pytest.raises(ValueError, match="cannot be combined"):
        GitHubVFS(GitHubConfig(**REPO, token="other"), auth=AUTH)
    with pytest.raises(ValueError, match="auth type"):
        GitHubVFS(**REPO, auth={"type": "api_key", "api_key": TOKEN})
    ref = {"from": "env", "key": "GITHUB_TOKEN"}
    with pytest.raises(ValueError, match="invalid connection token"):
        GitHubVFS(**REPO, auth={"type": "token", "token": ref})
    with pytest.raises(ValueError, match="invalid GitHub App"):
        GitHubVFS(
            **REPO,
            auth={
                "type": "github_app",
                "app_id": "Iv1.id",
                "installation_id": 3,
                "private_key": ref,
            },
        )


@pytest.mark.parametrize("backend", [SlackVFS, DiscordVFS])
def test_chat_mounts_require_one_resolved_token(backend):
    mount = backend(auth=AUTH)
    assert mount.config.token.get_secret_value() == TOKEN
    assert TOKEN not in json.dumps(mount.get_state())
    with pytest.raises(ValueError, match="cannot be combined"):
        backend(mount.config, auth=AUTH)
    with pytest.raises(ValueError, match="auth type"):
        backend(auth={"type": "api_key", "api_key": TOKEN})
    ref = {"from": "env", "key": "TOKEN"}
    with pytest.raises(ValueError, match="invalid connection token"):
        backend(auth={"type": "token", "token": ref})


def test_vfs_accepts_auth_and_preserves_raw_inputs():
    settings = {**REPO, "auth": AUTH}
    for config in [settings, {**REPO, "token": TOKEN}]:
        github = build_vfs("github", config)
        assert github.config.token.get_secret_value() == TOKEN
        assert TOKEN not in json.dumps(github.get_state())
    assert settings == {**REPO, "auth": AUTH}
    key = {"type": "api_key", "api_key": TOKEN}
    assert vfs_input("notion", {"auth": key}) == {"api_key": TOKEN}
    assert tool_input({"source": {"cli": "ntn"}, "auth": key})["config"] == {
        "api_key": TOKEN
    }


@pytest.mark.asyncio
async def test_none_leaves_credentials_to_the_source_schema():
    settings = {**REPO, "auth": None}
    assert build_vfs("github", settings).config.token is None
    assert settings == {**REPO, "auth": None}
    with pytest.raises(ValueError, match="token"):
        build_vfs("airtable", {"auth": None})
    block = {
        "source": {"graphql": "query Orders { orders { total } }"},
        "auth": None,
        "config": {"base_url": URL},
    }
    with Workspace({}) as ws:
        await ws.add_tools({"api": block})
        assert ws.clis()["api"].config.base_url == URL
        assert ws.clis()["api"].config.auth is None
        assert block["auth"] is None
        with pytest.raises(ValueError, match="CLI 'gh': config"):
            await ws.add_tools({"gh": {**GH, "auth": None}})
        assert "gh" not in ws.clis()


@pytest.mark.asyncio
async def test_github_app_and_cli_resolve_secret_references(monkeypatch):
    monkeypatch.setenv("AUTH_TEST_KEY", TOKEN)
    ref = {"from": "env", "key": "AUTH_TEST_KEY"}
    app = {
        "app_id": "Iv1.id",
        "installation_id": 3,
        "private_key": ref,
        "permissions": {"contents": "read"},
    }
    config = {**REPO, "auth": {"type": "github_app", **app}}
    cfg = WorkspaceConfig.model_validate(
        {"mounts": {"/src": {"vfs": "github", "config": config}}}
    )
    resolved = await resolve_secrets(cfg)
    github = build_vfs("github", resolved.mounts["/src"].config)
    assert github.config.app.private_key.get_secret_value() == TOKEN
    assert github.config.app.permissions == {"contents": "read"}
    assert TOKEN not in json.dumps(github.get_state())
    assert cfg.mounts["/src"].config == config
    block = {**GH, "auth": {"type": "token", "token": ref}}
    with Workspace({}) as ws:
        await ws.add_tools({"gh": block})
        assert ws.clis()["gh"].config.token.get_secret_value() == TOKEN
        assert "config" not in block


@pytest.mark.parametrize("kind", ["mcp", "openapi", "graphql"])
def test_http_schemes_use_one_transport_config(kind):
    source = {kind: URL if kind != "graphql" else "query List { items }"}
    for fields in [
        {"type": "bearer"},
        {"type": "header", "name": "X-Key"},
        {"type": "basic", "username": "user"},
    ]:
        auth = {
            **fields,
            "token": "päss" if fields["type"] == "basic" else TOKEN,
        }
        tool = tool_input({"source": source, "auth": auth})
        assert tool["config"] == {"auth": auth}
    oauth = {
        "client_id": "client",
        "refresh_token": {"from": "env", "key": "REFRESH"},
        "token_url": URL,
    }
    grant = {"type": "oauth2", **oauth}
    tool = tool_input({"source": source, "auth": grant})
    assert tool["config"] == {"oauth": oauth}
    assert vfs_input("mcp", {"url": URL, "auth": grant}) == {
        "url": URL,
        "oauth": oauth,
    }


@pytest.mark.asyncio
async def test_basic_password_is_encoded_after_secret_resolution(monkeypatch):
    monkeypatch.setenv("AUTH_TEST_PASSWORD", "päss")
    ref = {"from": "env", "key": "AUTH_TEST_PASSWORD"}
    basic: Auth = {"type": "basic", "username": "user", "token": ref}
    literal: Auth = {"type": "basic", "username": "user", "token": "päss"}
    mount = {"vfs": "mcp", "config": {"url": URL, "auth": basic}}
    cfg = WorkspaceConfig.model_validate({"mounts": {"/wiki": mount}})
    resolved = await resolve_secrets(cfg)
    for mcp in (
        MCPVFS(url=URL, auth=literal),
        build_vfs("mcp", resolved.mounts["/wiki"].config),
    ):
        assert (
            mcp.client.headers()["Authorization"] == "Basic dXNlcjpww6Rzcw=="
        )
        assert "päss" not in json.dumps(mcp.get_state(), ensure_ascii=False)
    with pytest.raises(ValueError, match="invalid connection token"):
        MCPVFS(url=URL, auth=basic)
    with Workspace({}) as ws:
        tool = GraphQLTool(
            "query List { items }", auth=basic, config={"base_url": URL}
        )
        await ws.add_tools({"api": tool})
        assert ws.clis()["api"].config.auth.token.get_secret_value() == "päss"
        with pytest.raises(ValueError, match="invalid connection token"):
            await ws.add_tools(
                {"wiki": MCPTool(URL, auth={"type": "bearer", "token": ref})}
            )


@pytest.mark.asyncio
async def test_blank_secret_references_fail_for_mounts_and_tools(monkeypatch):
    monkeypatch.setenv("AUTH_TEST_BLANK", "  ")
    ref = {"from": "env", "key": "AUTH_TEST_BLANK"}
    for auth, message in [
        ({"type": "token", "token": ref}, "invalid connection token"),
        (
            {
                "type": "github_app",
                "app_id": "Iv1.id",
                "installation_id": 3,
                "private_key": ref,
            },
            "invalid GitHub App credentials",
        ),
    ]:
        mount = {"vfs": "github", "config": {**REPO, "auth": auth}}
        cfg = WorkspaceConfig.model_validate({"mounts": {"/src": mount}})
        with pytest.raises(ValueError, match=message):
            await resolve_secrets(cfg)
        with Workspace({}) as ws:
            with pytest.raises(ValueError, match=message):
                await ws.add_tools({"gh": CLITool("gh", auth=auth)})
            assert not ws.clis()


@pytest.mark.asyncio
async def test_mcp_credentials_require_secure_transport_for_tools_and_mounts():
    remote = "http://remote.example/mcp"
    local = "http://127.0.0.1:9000/mcp"
    bearer = {"type": "bearer", "token": TOKEN}
    assert MCPConfig(url=remote).auth is None
    assert build_vfs("mcp", {"url": remote}).config.auth is None
    assert MCPVFS(url=remote).config.view == "all"
    with pytest.raises(ValueError, match="^mcp: config: value_error$"):
        MCPVFS(url=remote, auth=bearer)
    with Workspace({}) as ws:
        with pytest.raises(ValueError, match="HTTPS"):
            await ws.add_tools({"demo": MCPTool(remote, auth=bearer)})
    for credentials in [
        {"auth": bearer},
        {"headers": {"X-Key": TOKEN}},
        {"oauth": {"client_id": "client", "client_secret": TOKEN}},
    ]:
        with pytest.raises(ValueError, match="HTTPS") as refused:
            MCPConfig.model_validate({"url": remote, **credentials})
        assert TOKEN not in str(refused.value)
        with pytest.raises(ValueError):
            build_vfs("mcp", {"url": remote, **credentials})
        assert (
            MCPConfig.model_validate({"url": local, **credentials}).url
            == local
        )
        assert (
            build_vfs("mcp", {"url": local, **credentials}).config.url == local
        )


@pytest.mark.asyncio
async def test_live_graphql_with_oauth_uses_public_query(monkeypatch):
    monkeypatch.setenv("AUTH_TEST_REFRESH", TOKEN)
    grant = {
        "type": "oauth2",
        "client_id": "client",
        "refresh_token": {"from": "env", "key": "AUTH_TEST_REFRESH"},
        "token_url": URL,
    }
    block = {
        "source": {"graphql": "query Orders { orders { total } }"},
        "auth": grant,
        "config": {"base_url": URL},
    }
    with Workspace({}) as ws:
        await ws.add_tools({"api": block})
        assert (
            ws.clis()["api"].config.oauth.refresh_token.get_secret_value()
            == TOKEN
        )
        assert TOKEN not in str(await ws.tools.search("Orders"))
    assert block["config"] == {"base_url": URL}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "block",
    [
        {**GH, "connection": "work"},
        {**GH, "config": {"token": "raw"}},
        {**GH, "config": {"app": {}}},
        {**GH, "auth": False, "config": {"token": TOKEN}},
        {**GH, "auth": {"type": "token", "token": None}},
        {**GH, "auth": {"type": "token", "other": TOKEN}},
        {**GH, "source": {"cli": "linear"}},
        {**GH, "source": {"script": "./script.py"}},
        {**GH, "source": {"mcp": {"command": "run"}}, "machine": "box"},
        {**GH, "source": {"mcp": URL}},
        {
            "source": {"mcp": URL},
            "auth": {"type": "header", "name": "Host", "token": TOKEN},
        },
        {
            "source": {"graphql": "query List { items }"},
            "config": {
                "base_url": URL,
                "auth": {"type": "header", "name": "Host", "token": TOKEN},
            },
        },
        {
            "source": {"openapi": URL},
            "auth": {
                "type": "oauth2",
                "client_id": "a",
                "client_secret": TOKEN,
            },
        },
        {
            "source": {"mcp": URL},
            "auth": {"type": "oauth2", "client_id": "a", "other": TOKEN},
        },
        {
            "source": {"mcp": URL},
            "auth": {"type": "oauth2", "client_id": "a", "refresh_token": " "},
        },
        {
            "source": {"graphql": "query List { items }"},
            "config": {"base_url": URL},
            "auth": {
                "type": "oauth2",
                "client_id": "a",
                "client_secret": TOKEN,
                "token_url": "https://example.org:invalid/token",
            },
        },
    ],
)
async def test_incompatible_bindings_fail_before_installation(block):
    with Workspace({}) as ws:
        with pytest.raises(ValueError) as exc:
            await ws.add_tools({"first": GH, "second": block})
        assert TOKEN not in str(exc.value)
        assert not ws.clis()


@pytest.mark.asyncio
async def test_secret_references_cannot_become_public_http_settings():
    ref = {"from": "env", "key": "AUTH_TEST_UNREAD"}
    settings = [
        {"auth": {"type": "basic", "username": ref, "token": TOKEN}},
        {"auth": {"type": "header", "name": ref, "token": TOKEN}},
        {"auth": {"type": ref, "token": TOKEN}},
        {"oauth": {"client_id": ref, "refresh_token": TOKEN}},
        {
            "oauth": {
                "client_id": "id",
                "token_url": ref,
                "client_secret": TOKEN,
            }
        },
        {"oauth": {"client_id": "id", "scope": ref, "client_secret": TOKEN}},
    ]
    for fields in [*settings, {"url": ref}]:
        mount = {"vfs": "mcp", "config": {"url": URL, **fields}}
        cfg = WorkspaceConfig.model_validate({"mounts": {"/wiki": mount}})
        with pytest.raises(ValueError, match="must be public"):
            await resolve_secrets(cfg)

    with Workspace({}) as ws:
        for source in (
            {"mcp": URL},
            {"openapi": URL},
            {"graphql": "query Q { items }"},
        ):
            for fields in settings:
                with pytest.raises(ValueError, match="must be public"):
                    await ws.add_tools(
                        {"api": {"source": source, "config": fields}}
                    )
        assert not ws.clis()


def test_oauth_requires_a_client_id_in_native_and_sdk_settings():
    oauth = {"client_id": "  ", "refresh_token": TOKEN}
    with pytest.raises(ValueError, match="client_id must not be blank") as err:
        MCPConfig.model_validate({"url": URL, "oauth": oauth})
    assert TOKEN not in str(err.value)
    with pytest.raises(ValueError, match="invalid OAuth 2 credentials"):
        vfs_input("mcp", {"url": URL, "auth": {"type": "oauth2", **oauth}})


def test_mount_refuses_a_second_credential():
    with pytest.raises(ValueError, match="combined"):
        build_vfs("github", {**REPO, "token": TOKEN, "auth": AUTH})


def test_mcp_constructor_rejects_unresolved_or_conflicting_credentials():
    ref = {"from": "env", "key": "MCP_TOKEN"}
    with pytest.raises(ValueError, match="invalid connection token"):
        MCPVFS(url=URL, auth={"type": "bearer", "token": ref})
    with pytest.raises(ValueError, match="^mcp: oauth.refresh_token:"):
        MCPVFS(
            url=URL,
            auth={"type": "oauth2", "client_id": "id", "refresh_token": ref},
        )
    settings = MCPMountConfig.model_validate(
        {"url": URL, "oauth": {"client_id": "id", "client_secret": TOKEN}}
    )
    with pytest.raises(ValueError, match="only one credential"):
        MCPVFS(settings, auth={"type": "bearer", "token": TOKEN})
    with pytest.raises(ValueError, match="config or server settings"):
        MCPVFS(settings, url=URL)


def test_mcp_mount_uses_oauth_discovery_and_keeps_raw_auth():
    grant: Auth = {
        "type": "oauth2",
        "client_id": "client",
        "client_secret": TOKEN,
    }
    for mcp in (
        build_vfs("mcp", {"url": URL, "auth": grant}),
        MCPVFS(url=URL, auth=grant, view="skills"),
        MCPVFS(MCPMountConfig(url=URL), auth=grant),
    ):
        assert mcp.config.oauth.client_secret.get_secret_value() == TOKEN
        assert TOKEN not in json.dumps(mcp.get_state())
    with pytest.raises(ValueError, match="HTTPS"):
        build_vfs("mcp", {"url": "http://remote.example/mcp", "auth": grant})
    header = {"type": "header", "name": "X-Key", "token": TOKEN}
    raw = {"url": URL, "auth": header, "headers": {"X-Team": "one"}}
    assert build_vfs("mcp", raw).config.auth.name == "X-Key"
    with pytest.raises(ValueError, match="safe auth.name"):
        build_vfs("mcp", {**raw, "auth": {**header, "name": "Host"}})
