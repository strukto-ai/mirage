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

import pytest

from mirage import Workspace, build_vfs
from mirage.auth.github_config import GitHubAppAuth
from mirage.commands.cli.builtin.gh import GH
from mirage.core.github.client import GitHubClient
from mirage.core.github.config import GhConfig
from mirage.core.github.constants import RAW_BASE
from mirage.core.github.tree_entry import TreeEntry
from mirage.vfs.github import GitHubConfig, GitHubVFS
from mirage.vfs.ram import RAMVFS
from tests.core.github.conftest import BLOBS


@pytest.mark.asyncio
async def test_a_gh_install_rides_the_github_mounts_pool_on_one_token(repo):
    await repo.create({"note": b"hello"}, private=True)
    await repo.run.record_requests("authorization")
    config = {"base_url": repo.run.url}
    reader = {"type": "token", "token": "reader"}
    writer = {"type": "token", "token": "writer"}
    vfs = build_vfs(
        "github",
        {**config, "owner": repo.owner, "repo": repo.name, "auth": reader},
    )
    ws = Workspace({"/gh": vfs})
    try:
        tool = {"source": {"cli": "gh"}, "config": config}
        await ws.add_tools(
            {"gh": {**tool, "auth": reader}, "w": {**tool, "auth": writer}}
        )
        pool = vfs.client.account.pool
        assert ws.clis()["gh"].client.pool is pool
        transport = vfs.client.account.transport
        assert ws.clis()["gh"].client.transport is transport
        assert ws.clis()["w"].client.transport is not transport
        assert ws.clis()["w"].client.pool is not pool
        for command in ("gh api user", "w api user"):
            assert (await ws.shell(command)).exit_code == 0
        session = pool.get()
        await ws.unregister_cli("gh")
        assert not session.closed
        assert await (await ws.shell("cat /gh/note")).stdout_str() == "hello"
        assert await repo.run.headers("GET", "/user") == [
            {"authorization": "Bearer reader"},
            {"authorization": "Bearer writer"},
        ]
        assert await repo.run.headers("GET", BLOBS) == [
            {"authorization": "Bearer reader"}
        ]
    finally:
        await ws.close()
    assert session.closed


@pytest.mark.asyncio
async def test_only_the_original_app_scope_can_share_a_transport():
    app = GitHubAppAuth(
        app_id=7,
        private_key="key",
        installation_id=42,
        repositories=["r"],
        permissions={"contents": "read", "issues": "read"},
    )
    config = GhConfig(app=app)
    original = config.model_copy(deep=True)
    async with GitHubClient(config) as account:
        app.repositories.append("another")
        async with GitHubClient(config) as broader:
            broader.join([account])
            assert broader.transport is not account.transport
        app.repositories.pop()
        app.permissions["contents"] = "write"
        async with GitHubClient(config) as writer:
            writer.join([account])
            assert writer.transport is not account.transport
        async with GitHubClient(original) as peer:
            peer.join([account])
            assert peer.transport is account.transport


@pytest.mark.asyncio
async def test_a_gh_write_reaches_github_mounts_on_its_api_base_alone():
    # Whatever token a mount reads with: two tokens can reach one
    # repository, so narrowing by token would leave a mount stale.
    mine = GitHubVFS(GitHubConfig(token="t", owner="o", repo="r"))
    theirs = GitHubVFS(GitHubConfig(token="u", owner="o", repo="r"))
    elsewhere = GitHubVFS(
        GitHubConfig(
            token="t", owner="o", repo="r", base_url="https://ghe.test/api"
        )
    )
    ram = RAMVFS()
    ws = Workspace(
        {"/gh": mine, "/theirs": theirs, "/ghe": elsewhere, "/ram": ram}
    )
    gh = ws.register_cli("gh", GH, {"token": "t"}).client
    assert gh.reaches(mine.client) and gh.reaches(theirs.client)
    assert not gh.reaches(elsewhere.client)
    assert not gh.reaches(ram.client)
    await ws.close()


@pytest.mark.asyncio
async def test_an_explicit_github_api_base_is_the_default_one():
    # A gh install naming github.com's API reaches, and shares with, a
    # mount that leaves the base unset: both call the same API.
    vfs = GitHubVFS(GitHubConfig(token="t", owner="o", repo="r"))
    ws = Workspace({"/gh": vfs})
    gh = ws.register_cli(
        "gh", GH, {"token": "t", "base_url": "https://api.github.com/"}
    ).client
    assert gh.reaches(vfs.client)
    assert gh.pool is vfs.client.account.pool
    await ws.close()


def test_forget_drops_the_tree_so_the_next_listing_fetches_it():
    client = GitHubVFS(GitHubConfig(token="t", owner="o", repo="r")).client
    client.tree = {
        "a.txt": TreeEntry(path="a.txt", type="blob", sha="s", size=1)
    }
    client.tree_loaded = client.truncated = True
    client.head = "c0ffee"
    client.forget()
    assert (
        client.tree,
        client.tree_loaded,
        client.truncated,
        client.head,
    ) == ({}, False, False, None)


# Only an anonymous account on github.com downloads files: a credential
# reads blobs as before, and an Enterprise host has no raw host to ask.
@pytest.mark.parametrize(
    ("config", "anonymous", "raw_base"),
    [
        ({}, True, RAW_BASE),
        ({"base_url": "https://api.github.com/"}, True, RAW_BASE),
        ({"base_url": "https://ghe.test/api/v3"}, True, None),
        ({"token": "t"}, False, None),
    ],
)
def test_only_an_anonymous_account_on_github_com_downloads_files(
    config, anonymous, raw_base
):
    vfs = GitHubVFS(GitHubConfig(owner="o", repo="r", **config))
    assert vfs.client.account.anonymous is anonymous
    assert vfs.client.account.raw_base == raw_base
