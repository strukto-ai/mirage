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

import importlib
from pathlib import Path

import pytest

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.clone import (
    default_directory,
    remote_head,
)
from mirage.commands.cli.builtin.git.transport import Advertisement
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.commands.cli.builtin.git.conftest import (
    branch_with_paths,
    odd_names,
)

ADV = Advertisement(
    {
        "HEAD": "c" * 40,
        "refs/heads/main": "c" * 40,
        "refs/heads/topic": "b" * 40,
        "refs/tags/v1": "t" * 40,
    },
    {"refs/tags/v1": "a" * 40},
    "refs/heads/main",
)


@pytest.mark.parametrize(
    "url,expected",
    [
        ("src", "src"),
        ("src/", "src"),
        ("src/.git", "src"),
        ("repos/proj.git", "proj"),
        ("repos/proj.git/", "proj"),
        ("https://github.com/octocat/Hello-World.git", "Hello-World"),
        ("git@github.com:octocat/Hello-World", "Hello-World"),
    ],
)
def test_the_directory_is_named_after_the_repository(url, expected):
    assert default_directory(url) == expected


@pytest.mark.parametrize(
    "chosen,expected",
    [
        (None, ("main", "c" * 40)),
        ("topic", ("topic", "b" * 40)),
        ("v1", (None, "a" * 40)),
        ("nosuch", ("nosuch", None)),
    ],
)
def test_the_checkout_follows_head_or_the_named_branch_or_tag(
    chosen, expected
):
    assert remote_head(ADV, chosen) == expected


def test_a_detached_remote_head_is_checked_out_detached():
    adv = Advertisement({"HEAD": "c" * 40, "refs/heads/main": "b" * 40})
    assert remote_head(adv, None) == (None, "c" * 40)


@pytest.mark.asyncio
async def test_a_third_operand_is_too_many_arguments():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        await ws.shell("mkdir /w/b && echo x > /w/b/f")
        result = await ws.shell("cd /w && git clone a b c")
    assert result.exit_code == 129
    assert result.stderr.startswith(
        b"fatal: Too many arguments.\n\nusage: git clone "
    )


@pytest.mark.asyncio
async def test_clone_keeps_the_repository_when_checkout_meets_an_invalid_path(
    git_parent, repo_path: Path
):
    branch_with_paths(
        repo_path,
        "odd",
        {
            "../above.txt": b"above\n",
            "a.txt": b"a\n",
            "sub/.git/config": b"[core]\n",
        },
    )
    result = await git_parent.shell("cd /w && git clone -b odd work dst")
    assert (result.exit_code, result.stderr) == (
        128,
        b"Cloning into 'dst'...\n"
        b"done.\n"
        b"error: invalid path '../above.txt'\n"
        b"fatal: unable to checkout working tree\n"
        b"warning: Clone succeeded, but checkout failed.\n"
        b"You can inspect what was checked out with 'git status'\n"
        b"and retry with 'git restore --source=HEAD :/'\n\n",
    )
    dst = repo_path.parent / "dst"
    assert not (repo_path.parent / "above.txt").exists()
    assert sorted(p.name for p in dst.iterdir()) == [".git"]
    log = await git_parent.shell("git -C /w/dst log --format=%s -1")
    assert log.stdout == b"odd\n"


@pytest.mark.asyncio
async def test_clone_keeps_the_repository_when_checkout_meets_an_empty_name(
    git_parent, repo_path: Path
):
    branch_with_paths(repo_path, "odd", {"/x.txt": b"x\n", "a.txt": b"a\n"})
    result = await git_parent.shell("cd /w && git clone -b odd work dst")
    assert (result.exit_code, result.stderr) == (
        128,
        b"Cloning into 'dst'...\n"
        b"done.\n"
        b"fatal: empty filename in tree entry\n"
        b"warning: Clone succeeded, but checkout failed.\n"
        b"You can inspect what was checked out with 'git status'\n"
        b"and retry with 'git restore --source=HEAD :/'\n\n",
    )
    dst = repo_path.parent / "dst"
    assert sorted(p.name for p in dst.iterdir()) == [".git"]
    log = await git_parent.shell("git -C /w/dst log --format=%s -1")
    assert log.stdout == b"odd\n"


@pytest.mark.asyncio
async def test_a_clone_failing_past_gits_refusals_leaves_nothing_behind(
    git_parent, repo_path: Path, monkeypatch
):
    async def refused(vfs, commondir, chunks, ids):
        await chunks.aclose()
        raise MemoryError("over the memory limit")

    fetch = importlib.import_module("mirage.commands.cli.builtin.git.fetch")
    monkeypatch.setattr(fetch, "store_pack", refused)
    result = await git_parent.shell("cd /w && git clone work dst")
    assert (result.exit_code, result.stderr) == (
        1,
        b"git clone: over the memory limit\n",
    )
    assert not (repo_path.parent / "dst").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("branch", "refused", "left"),
    [
        (
            "file",
            b"error: unable to create file d/\xff: Invalid argument\n"
            b"fatal: unable to checkout working tree\n",
            b"a.txt\nd\nz.txt\n",
        ),
        (
            "main",
            b"fatal: cannot create directory at 'e\xff': Invalid argument\n",
            b"a.txt\nd\n",
        ),
    ],
)
async def test_a_clone_stays_when_its_store_cannot_hold_a_name(
    branch: str, refused: bytes, left: bytes
):
    # git 2.50.1 on a disk that refuses the name.
    async with odd_names() as shell:
        code, _, err = await shell(f"git clone -b {branch} /r/a /t/a")
        assert code == 128
        assert err == (
            b"Cloning into '/t/a'...\ndone.\n" + refused + b"warning: Clone "
            b"succeeded, but checkout failed.\n"
            b"You can inspect what was checked out with 'git status'\n"
            b"and retry with 'git restore --source=HEAD :/'\n\n"
        )
        assert await shell("ls /t/a") == (0, left, b"")
