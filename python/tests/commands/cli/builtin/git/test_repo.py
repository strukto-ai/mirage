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
import subprocess
from collections import Counter
from pathlib import Path

import pytest
from dulwich.objects import Commit
from dulwich.walk import Walker

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.constants import GITLINK
from mirage.commands.cli.builtin.git.patch import file_patch
from mirage.commands.cli.builtin.git.repo import (
    Abbreviator,
    read_config,
    unique_width,
)
from mirage.commands.cli.builtin.git.types import RepoLocation

from .conftest import (
    REPO,
    commit_file,
    mounted,
    open_mounted,
    pack_everything,
    repo_context,
)

HEAD = b"HEAD"
MAIN = b"refs/heads/main"


@pytest.mark.asyncio
async def test_config_preserves_repeated_values_before_overrides(
    workspace, repo_path
):
    (repo_path / ".git/config").write_text(
        "[VersionSort]\n\tsuffix = -rc\n\tsuffix = -pre\n"
    )
    vfs = repo_context(workspace).vfs
    assert vfs is not None
    gitdir = REPO.join(".git")
    location = RepoLocation(
        gitdir=gitdir,
        commondir=gitdir,
        worktree=REPO,
        mount_root=REPO,
        overrides=(("versionsort.suffix", "-test"), ("diff.noprefix", None)),
    )
    cfg = await read_config(vfs, location)
    assert list(cfg.get_multivar((b"versionsort",), b"suffix")) == [
        b"-rc",
        b"-pre",
        b"-test",
    ]
    assert cfg.get((b"diff",), b"noprefix") == b"true"


@pytest.mark.asyncio
async def test_opens_a_loose_object_repository(workspace):
    repo = await open_mounted(workspace)
    assert MAIN in repo.refs.allkeys()
    head = repo[repo.refs[MAIN]]
    assert isinstance(head, Commit)
    assert head.message == b"third"


@pytest.mark.asyncio
async def test_reads_a_loose_commit_once(workspace, monkeypatch):
    reads = Counter()
    original = workspace.dispatch

    async def counting(op, path, *args, **kwargs):
        if op == "read":
            reads[path.virtual] += 1
        return await original(op, path, *args, **kwargs)

    monkeypatch.setattr(workspace, "dispatch", counting)
    repo = await open_mounted(workspace)
    oid = await asyncio.to_thread(lambda: repo.refs[MAIN])
    name = oid.decode()
    reads.clear()
    commit = await asyncio.to_thread(repo.__getitem__, oid)
    assert isinstance(commit, Commit)
    assert commit.message == b"third"
    assert reads[f"/repo/.git/objects/{name[:2]}/{name[2:]}"] == 1


@pytest.mark.asyncio
async def test_opens_a_packed_repository(repo_path, workspace):
    # Toolathlon's repositories arrive packed, so serving one whose
    # objects are not loose at all is the real case, not an edge case.
    pack_everything(repo_path)
    repo = await open_mounted(workspace)
    head = repo[repo.refs[MAIN]]
    assert head.message == b"third"
    assert len(list(Walker(repo.object_store, [head.id]))) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "rev-list --all --count",
        "log --all --format=%H",
        "show --stat --format=%s HEAD~1",
        "diff HEAD~2 HEAD~1",
    ],
)
async def test_reads_the_index_once_and_a_small_pack_in_three_ranges(
    repo_path, monkeypatch, command
):
    pack_everything(repo_path)
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        reads = Counter()
        original = ws.dispatch

        async def counting(op, path, *args, **kwargs):
            if op == "read" and path.virtual.endswith((".pack", ".idx")):
                reads[path.virtual] += 1
            return await original(op, path, *args, **kwargs)

        monkeypatch.setattr(ws, "dispatch", counting)
        outputs = []
        for _ in range(2):
            reads.clear()
            result = await ws.shell(f"git -C /repo {command}")
            assert result.exit_code == 0
            assert not result.stderr
            outputs.append(result.stdout)
            packs = [n for path, n in reads.items() if path.endswith(".pack")]
            indexes = [n for path, n in reads.items() if path.endswith(".idx")]
            assert indexes == [1]
            assert packs == [3]
        assert outputs[0] == outputs[1]


@pytest.mark.asyncio
async def test_history_walks_across_both_storage_forms(repo_path, workspace):
    # A repository packed once and committed to since holds its history
    # in the pack and its tip loose; neither reader alone can walk it.
    pack_everything(repo_path)
    commit_file(repo_path, "c.txt", "three\n", "fourth")
    repo = await open_mounted(workspace)
    head = repo[repo.refs[MAIN]]
    assert head.message == b"fourth"
    messages = [
        entry.commit.message for entry in Walker(repo.object_store, [head.id])
    ]
    assert messages == [b"fourth", b"third", b"second", b"first"]


@pytest.mark.asyncio
async def test_head_resolves_through_its_symbolic_ref(workspace):
    repo = await open_mounted(workspace)
    assert repo.refs[HEAD] == repo.refs[MAIN]


@pytest.mark.asyncio
async def test_blob_content_survives_the_round_trip(workspace):
    repo = await open_mounted(workspace)
    head = repo[repo.refs[MAIN]]
    tree = repo[head.tree]
    _mode, blob_id = tree[b"a.txt"]
    assert repo[blob_id].data == b"one changed\n"


A1 = "d04348a1" + "0" * 32
A2 = "d04348a2" + "0" * 32
FAR = "d0ffff" + "0" * 34


@pytest.mark.parametrize(
    "oid,width,expected",
    [
        (A1, 7, 8),
        (A2, 4, 8),
        (FAR, 4, 4),
        ("d04348a3" + "0" * 32, 4, 8),
        (A1, 12, 12),
        (A1, 40, 40),
    ],
)
def test_a_width_grows_past_the_neighbours_it_shares(oid, width, expected):
    assert unique_width(oid, width, sorted([A1, A2, FAR])) == expected


def test_an_id_alone_in_its_bucket_keeps_its_width():
    assert unique_width(A1, 4, []) == 4


# Two blobs whose ids share their first seven digits (51d2738), which git
# prints with eight wherever it abbreviates them.
CLASHING = ("4827\n", "11742\n")


def _native(root: Path, *args: str) -> str:
    return subprocess.run(
        [
            "git",
            "-C",
            str(root),
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            *args,
        ],
        capture_output=True,
        check=True,
        text=True,
    ).stdout


def _clashing(root: Path) -> None:
    _native(root, "init", "-q", "-b", "main")
    _native(root, "commit", "-q", "--allow-empty", "-m", "first")
    for index, text in enumerate(CLASHING):
        (root / f"f{index}").write_text(text)
    _native(root, "add", ".")
    _native(root, "commit", "-q", "-m", "second")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "diff --raw HEAD~1 HEAD",
        "diff HEAD~1 HEAD",
        "diff --raw --abbrev=4 HEAD~1 HEAD",
        "show --format=%h --raw HEAD",
        "ls-files -s --abbrev",
    ],
)
async def test_ids_that_share_a_prefix_lengthen_as_git_does(tmp_path, command):
    _clashing(tmp_path)
    with mounted(tmp_path) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(f"git -C /repo {command}")
        out = await result.stdout_str()
    assert out == _native(tmp_path, *command.split())
    assert "51d2738" in out


@pytest.mark.asyncio
async def test_cuts_only_learned_ids_and_the_null_and_whole_ids_freely(
    tmp_path,
):
    _native(tmp_path, "init", "-q", "-b", "main")
    _native(tmp_path, "commit", "-q", "--allow-empty", "-m", "first")
    head = _native(tmp_path, "rev-parse", "HEAD").strip()
    with mounted(tmp_path) as ws:
        repo = await open_mounted(ws)
        ids = Abbreviator(repo)
        assert ids.cut("0" * 40, 7) == "0000000"
        assert ids.cut(head, 40) == head
        with pytest.raises(RuntimeError, match="before learning"):
            ids.cut(head, 7)
        await ids.learn([head])
        assert ids.cut(head, 7) == head[:7]


# One of two clashing blobs packed and the other loose: learning on the
# loop reads the pack index and the loose directory as the store's own
# listing does off it.
@pytest.mark.asyncio
async def test_learns_a_packed_id_and_its_loose_twin_alike(tmp_path):
    _native(tmp_path, "init", "-q", "-b", "main")
    (tmp_path / "f0").write_text(CLASHING[0])
    _native(tmp_path, "add", ".")
    _native(tmp_path, "commit", "-q", "-m", "packed")
    pack_everything(tmp_path)
    (tmp_path / "f1").write_text(CLASHING[1])
    _native(tmp_path, "add", "f1")
    packed, loose = (
        _native(tmp_path, "hash-object", name).strip() for name in ("f0", "f1")
    )
    with mounted(tmp_path) as ws:
        repo = await open_mounted(ws)
        on_loop = await Abbreviator(repo).learn([packed, loose])
        off_loop = await asyncio.to_thread(
            Abbreviator(repo).learn_blocking, [packed, loose]
        )
    for ids in (on_loop, off_loop):
        assert [ids.cut(packed, 7), ids.cut(loose, 7)] == [
            packed[:8],
            loose[:8],
        ]


# A submodule whose commit id clashes, with changes of its own: the index
# line lengthens the commit's id as git does, without the -dirty the work
# tree adds.
@pytest.mark.asyncio
async def test_lengthens_a_dirty_gitlink_id_without_its_suffix(tmp_path):
    _native(tmp_path, "init", "-q", "-b", "main")
    for index, text in enumerate(CLASHING):
        (tmp_path / f"f{index}").write_text(text)
    _native(tmp_path, "add", ".")
    _native(tmp_path, "commit", "-q", "-m", "clashing")
    first = _native(tmp_path, "hash-object", "f0").strip()
    second = _native(tmp_path, "hash-object", "f1").strip()
    with mounted(tmp_path) as ws:
        repo = await open_mounted(ws)
        patch = await asyncio.to_thread(
            file_patch,
            repo,
            Abbreviator(repo),
            "sub",
            "sub",
            (GITLINK, first.encode()),
            (GITLINK, f"{second}-dirty".encode()),
            None,
            7,
        )
    text = patch.decode()
    assert f"index {first[:8]}..{second[:8]} 160000\n" in text
    assert f"+Subproject commit {second}-dirty\n" in text
