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

import base64
from unittest.mock import AsyncMock, patch

import pytest

from mirage.accessor.github import GitHubAccount
from mirage.commands.cli.builtin.gh.repo import (
    clone_cmd,
    gist_clone_cmd,
    token_header,
)
from mirage.commands.config import Context
from mirage.core.github.config import GhConfig
from mirage.io.types import IOResult
from mirage.types import PathSpec

REPO = "mirage.commands.cli.builtin.gh.repo"


def basic(token: str) -> dict[str, str]:
    secret = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    return {"Authorization": f"Basic {secret}"}


def context(argv: tuple[str, ...], **fields) -> Context:
    return Context(argv=argv, cwd=PathSpec.from_str_path("/data"), **fields)


@pytest.mark.asyncio
@patch(f"{REPO}.git_clone", new_callable=AsyncMock)
async def test_git_gets_the_url_the_directory_after_it_and_flags_before_it(
    git_clone,
):
    git_clone.return_value = (None, IOResult())
    await clone_cmd(
        GitHubAccount(GhConfig(token="t")),
        [],
        ["octo/hello", "dir", "--depth", "1"],
        context(("repo", "clone", "octo/hello", "dir", "--", "--depth", "1")),
    )
    _, _, operands, git, headers = git_clone.await_args.args
    assert operands == ["https://github.com/octo/hello.git", "dir"]
    assert git.argv == (
        "clone",
        "--depth",
        "1",
        "https://github.com/octo/hello.git",
        "dir",
    )
    assert headers == basic("t")


@pytest.mark.asyncio
@patch(f"{REPO}.login", new_callable=AsyncMock)
@patch(f"{REPO}.git_clone", new_callable=AsyncMock)
async def test_a_repository_without_an_owner_is_named_after_the_login(
    git_clone, login
):
    git_clone.return_value = (None, IOResult())
    login.return_value = "me"
    await clone_cmd(
        GitHubAccount(GhConfig(token="t")),
        [],
        ["hello"],
        context(("repo", "clone", "hello")),
    )
    assert git_clone.await_args.args[2] == ["https://github.com/me/hello.git"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "config,url",
    [
        ({}, "https://gist.github.com/abc123.git"),
        (
            {"base_url": "https://ghe.example/api/v3"},
            "https://ghe.example/gist/abc123.git",
        ),
    ],
    ids=["github", "enterprise"],
)
@patch(f"{REPO}.git_clone", new_callable=AsyncMock)
async def test_a_gist_is_cloned_by_its_id_from_the_install_origin(
    git_clone, config, url
):
    git_clone.return_value = (None, IOResult())
    spec = "https://gist.github.com/octo/abc123.git/"
    await gist_clone_cmd(
        GitHubAccount(GhConfig(token="t", **config)),
        [],
        [spec],
        context(("gist", "clone", spec)),
    )
    assert git_clone.await_args.args[2] == [url]
    assert git_clone.await_args.args[4] == basic("t")


@pytest.mark.asyncio
@patch(f"{REPO}.git_clone", new_callable=AsyncMock)
async def test_the_token_stays_back_from_a_clone_of_another_origin(git_clone):
    git_clone.return_value = (None, IOResult())
    env = {"HOME": "/home/agent"}
    await clone_cmd(
        GitHubAccount(GhConfig(token="t")),
        [],
        ["o/r", "dir", "extra"],
        context(("repo", "clone", "o/r", "dir", "--", "extra"), env=env),
    )
    _, _, operands, git, headers = git_clone.await_args.args
    assert operands == ["extra", "https://github.com/o/r.git", "dir"]
    assert (git.env, headers) == (env, None)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "token,password", [("app", "app"), (None, "")], ids=["app", "anonymous"]
)
@patch(f"{REPO}.github_token", new_callable=AsyncMock)
async def test_git_gets_an_app_installation_s_current_token(
    github_token, token, password
):
    github_token.return_value = token
    assert await token_header(GitHubAccount(GhConfig(token="unused"))) == (
        basic(password)
    )
