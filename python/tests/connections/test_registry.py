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
import time
from unittest.mock import AsyncMock

import pytest

from mirage import Connection, Workspace
from mirage.config import WorkspaceConfig, resolve_secrets
from mirage.connections.registry import ConnectionRegistry
from mirage.core.github import client
from mirage.workspace.snapshot.state import to_state_dict

TOKEN = "initial-token"
GH = {"source": {"cli": "gh"}, "connection": "work"}


def test_registry_releases_private_copies_of_accounts():
    repos = ["one"]
    account = Connection(
        "github",
        {
            "app.app_id": 7,
            "app.installation_id": 42,
            "app.private_key": TOKEN,
            "app.repositories": repos,
        },
    )
    registry = ConnectionRegistry({"work": account})
    repos.append("two")
    assert TOKEN not in repr(registry)
    assert registry.for_registration(None)["work"].fields[
        "app.repositories"
    ] == ["one"]
    registry.close()
    assert not registry.for_registration(None)


@pytest.mark.parametrize(
    "accounts",
    [
        [],
        {"/invalid": Connection("github", {"token": TOKEN})},
        {"work": {"token": TOKEN}},
        {"work": Connection("github", {"token": TOKEN + "\n"})},
    ],
)
def test_invalid_registry_never_quotes_a_credential(accounts):
    with pytest.raises(ValueError) as error:
        Workspace({}, connections=accounts)
    assert TOKEN not in str(error.value)


@pytest.mark.asyncio
async def test_registration_accounts_and_workspace_accounts_have_different_lifetimes():
    work = Connection("github", {"token": TOKEN})
    extra = {"once": Connection("github", {"token": "second-token"})}
    ws = Workspace({}, connections={"work": work})
    work.fields.clear()
    once = {**GH, "connection": "once"}
    try:
        with pytest.raises(ValueError, match="duplicate connection"):
            await ws.add_tools({"gh": GH}, connections={"work": extra["once"]})
        assert not ws.clis()
        await ws.add_tools({"gh": GH, "other": once}, connections=extra)
        assert await client.github_token(ws.clis()["gh"].accessor) == TOKEN
        assert (
            await client.github_token(ws.clis()["other"].accessor)
            == "second-token"
        )
        state = await to_state_dict(ws)
        assert "connections" not in state
        assert TOKEN not in repr(state)
        assert "second-token" not in repr(state)
        await ws.remove_tool("other")
        await ws.remove_tool("gh")
        with pytest.raises(ValueError, match="unknown connection"):
            await ws.add_tools({"other": once})
        await ws.add_tools({"gh": GH})
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_workspace_copy_cannot_open_parent_accounts():
    ws = Workspace(
        {}, connections={"work": Connection("github", {"token": TOKEN})}
    )
    try:
        copy = await ws.copy()
        try:
            with pytest.raises(ValueError, match="unknown connection"):
                await copy.add_tools({"gh": GH})
        finally:
            await copy.close()
        account = Connection("github", {"token": "copy-token"})
        sibling = await ws.copy(connections={"work": account})
        try:
            await sibling.add_tools({"gh": GH})
            await ws.add_tools({"gh": GH})
            assert (
                await client.github_token(sibling.clis()["gh"].accessor)
                == "copy-token"
            )
            assert await client.github_token(ws.clis()["gh"].accessor) == TOKEN
        finally:
            await sibling.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_shared_app_renews_once_across_repositories_and_live_tools(
    monkeypatch,
):
    mint = AsyncMock(
        side_effect=[("expired", 0), ("renewed", time.time() + 3600)]
    )
    monkeypatch.setattr(client, "_mint", mint)
    fields = {
        "app.app_id": 7,
        "app.installation_id": 42,
        "app.private_key": TOKEN,
    }
    config = WorkspaceConfig.model_validate(
        {
            "mounts": {
                f"/{repo}": {
                    "vfs": "github",
                    "connection": "work",
                    "config": {"owner": "acme", "repo": repo},
                }
                for repo in ("one", "two")
            }
        }
    )
    resolved = await resolve_secrets(
        config, connections={"work": Connection("github", fields)}
    )
    kwargs = resolved.to_workspace_kwargs()
    ws = Workspace(**kwargs)
    try:
        await ws.add_tools({"gh": GH})
        first, second = (
            mount.vfs.accessor.account for mount in kwargs["mounts"].values()
        )
        cli = ws.clis()["gh"].accessor
        assert first.pool is second.pool is cli.pool
        assert await client.github_token(first) == "expired"
        assert await asyncio.gather(
            client.github_token(second), client.github_token(cli)
        ) == [
            "renewed",
            "renewed",
        ]
        assert await client.github_token(first) == "renewed"
        assert mint.await_count == 2
        state = repr(await to_state_dict(ws))
        assert TOKEN not in state
        assert "renewed" not in state
    finally:
        await ws.close()
