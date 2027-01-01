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
import threading
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from unittest.mock import patch

import pytest
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.errors import (
    NotAWorkTreeError,
    NoWorkingDirectoryError,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.io.types import ByteSource, IOResult
from mirage.types import MountMode, PathSpec
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.mount import Mount
from tests.commands.cli.builtin.git.conftest import (
    answers,
    mounted,
    repo_context,
)

from .conftest import REPO

# A checkout whose second commit adds files named HEAD, a bare copy, a git
# directory of another name, a submodule's and a linked worktree's, the
# last two at the first commit.
PLACES = r"""
git init -q -b main /repo/w && cd /repo/w &&
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com &&
echo 1 > f && git add f && git commit -qm c1 &&
mkdir d && echo 2 > f && echo x > HEAD && echo x > d/HEAD &&
git add . && git commit -qm c2 &&
cp -r .git ../b.git && rm ../b.git/index &&
sed 's/bare = false/bare = true/' .git/config > ../b.git/config &&
cp -r .git ../meta && mkdir .git/modules && cp -r ../meta .git/modules/sub &&
echo '	worktree = ../../../d' >> .git/modules/sub/config &&
rm .git/modules/sub/index && mkdir -p .git/worktrees/side/logs &&
git rev-parse HEAD~1 | tee .git/modules/sub/HEAD > .git/worktrees/side/HEAD &&
echo ../.. > .git/worktrees/side/commondir
"""
NO_WORK_TREE = ("b.git", "b.git/refs", "w/.git", "w/.git/refs")


async def _answers(
    asked: Iterable[tuple[str, str]],
) -> dict[tuple[str, str], tuple[int, str, str]]:
    """The exit code, the words printed and the error of git lines, each
    run in one folder of PLACES.

    Args:
        asked (Iterable[tuple[str, str]]): the folder, then the line less
            its leading ``git``.
    """
    answers = {}
    with Workspace({"/repo/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        made = await ws.shell(PLACES)
        assert made.exit_code == 0, await made.stderr_str()
        for where, line in asked:
            done = await ws.shell(f"cd /repo/{where} && git {line}")
            words = (await done.stdout_str()).split()
            answers[where, line] = (
                done.exit_code,
                " ".join(words),
                await done.stderr_str(),
            )
    return answers


@pytest.mark.asyncio
async def test_no_workspace_behind_the_cli_is_a_fatal():
    # Only reachable when a leaf is called directly: inside a workspace
    # the dispatcher always offers the facts a leaf declares.
    with pytest.raises(NotAWorkTreeError):
        await opened(Context(), FlagView({"C": REPO}))


@pytest.mark.asyncio
async def test_a_missing_plane_is_enough_to_fail(workspace):
    # git reads the repository through the session's files, so a
    # record without them cannot open one even with the session wired.
    ctx = replace(repo_context(workspace), vfs=None)
    with pytest.raises(NotAWorkTreeError):
        await opened(ctx, FlagView({"C": REPO}))


@pytest.mark.asyncio
async def test_opening_reports_both_the_gitdir_and_its_worktree(workspace):
    repo, location = await opened(
        repo_context(workspace), FlagView({"C": REPO})
    )
    assert isinstance(repo, BaseRepo)
    assert location.gitdir.virtual == "/repo/.git"
    assert location.worktree.virtual == "/repo"


@pytest.mark.asyncio
async def test_every_verb_inherits_the_same_discovery_walk(workspace):
    _repo, location = await opened(
        repo_context(workspace), FlagView({"C": REPO})
    )
    assert location.mount_root.virtual == "/repo"


@pytest.mark.asyncio
async def test_a_directory_that_is_not_there_is_gits_chdir_fatal(workspace):
    # The mount root at /repo is itself a repository, so a path inside it
    # always discovers one; what is left to reach from here is the other
    # fatal. Giving up at the mount root is covered in test_discover.
    with pytest.raises(NoWorkingDirectoryError) as excinfo:
        await opened(
            repo_context(workspace),
            FlagView({"C": PathSpec.from_str_path("/nowhere")}),
        )
    assert str(excinfo.value) == (
        "cannot change to '/nowhere': No such file or directory"
    )


@pytest.mark.asyncio
async def test_a_read_only_work_tree_keeps_its_own_error(repo_path, tmp_path):
    tree = tmp_path / "tree"
    tree.mkdir()
    (tree / "a.txt").write_text("one changed\n")
    mounts = {
        "/repo": DiskVFS(root=str(repo_path)),
        "/tree": Mount(vfs=DiskVFS(root=str(tree)), mode=MountMode.READ),
    }
    with Workspace(mounts, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        result = await ws.shell(
            "git --git-dir=/repo/.git --work-tree=/tree "
            "restore --source=HEAD~1 a.txt"
        )
    assert result.exit_code == 1, await result.stderr_str()
    assert b"/tree/" in result.stderr
    assert b"index.lock" not in result.stderr


@pytest.mark.asyncio
async def test_a_line_with_no_work_tree_reads_words_and_paths_from_the_top():
    # Such a folder holds a file named HEAD, and git looks for none there
    # (git 2.50.1).
    lines = {
        "log --format=%s HEAD": "c2 c1",
        "log --format=%s HEAD -- f": "c2 c1",
        "log --format=%s HEAD -- d": "c2",
        "rev-list --count HEAD": "2",
        "shortlog -s HEAD": "2 A",
        "diff --name-only HEAD~1 HEAD": "HEAD d/HEAD f",
        "diff-tree --name-only HEAD~1 HEAD -- f": "f",
        "show --format=%s --name-only HEAD -- f": "c2 f",
        "ls-tree --name-only HEAD": "HEAD d f",
        "ls-tree --name-only HEAD f": "f",
        "grep -n 2 HEAD": "HEAD:f:1:2",
    }
    asked = {
        (where, line): (0, words, "")
        for where in NO_WORK_TREE
        for line, words in lines.items()
    }
    # The file has to be there for a word that is no revision.
    asked["b.git", "log HEAD config"] = (0, "", "")
    asked["w/.git", "ls-files"] = (0, "HEAD d/HEAD f", "")
    assert await _answers(asked) == asked


@pytest.mark.asyncio
async def test_a_line_with_no_work_tree_is_refused_where_it_needs_one():
    refused = (128, "", "fatal: this operation must be run in a work tree\n")
    lines = ("diff", "diff HEAD", "grep 2", "ls-files -o", "stash list")
    asked = {
        (where, line): refused for where in NO_WORK_TREE for line in lines
    }
    asked["w", "--work-tree=/repo/none diff"] = refused
    assert await _answers(asked) == asked


@pytest.mark.asyncio
async def test_a_line_takes_the_git_directory_it_stands_in():
    # Not the checkout's around it, whose HEAD is another commit (git
    # 2.50.1).
    side, sub = "w/.git/worktrees/side", "w/.git/modules/sub"
    printed = {
        (side, "log --format=%s HEAD"): "c1",
        (f"{side}/logs", "log --format=%s HEAD -- f"): "c1",
        (side, "rev-parse --git-dir --git-common-dir"): ". /repo/w/.git",
        (sub, "log --format=%s HEAD"): "c1",
        (f"{sub}/refs", "ls-tree --name-only HEAD"): "f",
        ("meta", "log --format=%s HEAD"): "c2 c1",
        ("meta/refs", "rev-parse --git-dir"): "/repo/meta",
        # The config names a work tree, so the line has one.
        (sub, "rev-parse --show-toplevel --show-cdup"): "/repo/w/d /repo/w/d",
        (f"{sub}/refs", "status --short"): "D f ?? HEAD",
    }
    asked = {line: (0, words, "") for line, words in printed.items()}
    for where in (side, "meta"):
        asked[where, "status"] = (
            128,
            "",
            "fatal: this operation must be run in a work tree\n",
        )
    assert await _answers(asked) == asked


@pytest.mark.asyncio
async def test_a_core_bare_git_cannot_read_ends_every_verb():
    refused = (
        128,
        "",
        "fatal: bad boolean config value 'maybe' for 'core.bare'\n",
    )
    verbs = ("log", "status", "branch", "rev-parse HEAD", "ls-files")
    asked = {("w", f"-c core.bare=maybe {verb}"): refused for verb in verbs}
    asked["b.git", "-c core.bare=maybe log"] = refused
    assert await _answers(asked) == asked


@pytest.mark.asyncio
async def test_a_file_named_as_a_revision_is_refused_in_the_work_tree():
    refused = (
        128,
        "",
        "fatal: ambiguous argument 'HEAD': both revision and filename\n"
        "Use '--' to separate paths from revisions, like this:\n"
        "'git <command> [<revision>...] -- [<file>...]'\n",
    )
    # A line that names the git directory has the folder it runs in for
    # its work tree.
    asked = {
        ("w", "log HEAD"): refused,
        ("w/d", "rev-list HEAD"): refused,
        ("w/.git", "--git-dir=. log HEAD"): refused,
        ("w/.git", "--work-tree=.. log HEAD"): refused,
        ("w", "--git-dir=../b.git log --format=%s HEAD"): (0, "c2 c1", ""),
    }
    assert await _answers(asked) == asked


@pytest.mark.asyncio
async def test_rev_parse_tells_where_a_line_stands():
    # In the git directory, bare, in the work tree (git 2.50.1).
    states = {
        ("w", ""): "false false true",
        ("w/d", ""): "false false true",
        ("w", "-c core.bare=true"): "false false true",
        ("w/.git", ""): "true false false",
        ("w/.git", "-c core.bare=true"): "true true false",
        ("w/.git", "--git-dir=."): "false false true",
        ("w/.git", "--work-tree=.."): "false false true",
        ("b.git", ""): "true true false",
        ("b.git", "-c core.bare=false"): "true false false",
        ("b.git", "--git-dir=."): "false true false",
        ("b.git", "--work-tree=."): "false false true",
        ("b.git", "--work-tree=../w"): "false false false",
        ("w", "--git-dir=../b.git"): "false true false",
    }
    line = (
        "rev-parse --is-inside-git-dir --is-bare-repository "
        "--is-inside-work-tree"
    )
    asked = {
        (where, f"{options} {line}".strip()): (0, told, "")
        for (where, options), told in states.items()
    }
    asked["w/.git", "--work-tree=.. rev-parse --show-cdup"] = (0, "../", "")
    asked["b.git", "--work-tree=../w rev-parse --show-cdup"] = (
        0,
        "/repo/w",
        "",
    )
    asked["w/.git", "--work-tree=.. rev-parse --show-toplevel"] = (
        0,
        "/repo/w",
        "",
    )
    assert await _answers(asked) == asked


@pytest.mark.asyncio
async def test_output_on_a_read_only_mount_is_a_fatal(repo_path):
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        for line in ("log --output=out", "reflog --output=out"):
            got = await ws.shell(f"cd /repo && git {line}")
            assert (got.exit_code, got.stdout or b"") == (128, b"")
            assert got.stderr == (
                b"fatal: could not open 'out' for writing: "
                b"Read-only file system\n"
            )


@pytest.mark.asyncio
async def test_output_opens_a_file_as_linux_does():
    refused = "fatal: could not open '{}' for writing: {}\n"
    folder, missing = "Is a directory", "No such file or directory"
    setup = (
        "git init -q /repo && cd /repo && mkdir d && echo kept > f && "
        "git add f && git commit -qm one"
    )
    top = {
        "f/": ("f/", folder),
        "none/": ("none/", folder),
        "d": ("d", folder),
        "f/.": ("f/.", "Not a directory"),
        "f/x/y": ("f/x/y", "Not a directory"),
        "none/x": ("none/x", missing),
        "none/../out": ("none/../out", missing),
        "": ("", missing),
    }
    # git names a file from the top of the work tree.
    below = {
        "x/": ("d/x/", folder),
        "none/x": ("d/none/x", missing),
        "../f/x": ("d/../f/x", "Not a directory"),
        "/none/x": ("/none/x", missing),
        "": ("d/", folder),
    }
    for where, words in (("/repo", top), ("/repo/d", below)):
        for verb in ("log", "diff --cached"):
            asked = {
                f"{verb} --output='{word}'": (128, "", refused.format(*told))
                for word, told in words.items()
            }
            assert await answers(setup, asked, where) == asked
    # A link is followed before the dots after it are read.
    linked = f"{setup} && mkdir -p o/deep && ln -s /repo/o/deep d/link"
    with Workspace({"/repo/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        assert (await ws.shell(linked)).exit_code == 0
        for where, word in (("", "d/link/../new"), ("d", "link/../new")):
            line = f"git log --format=%s --output={word} && cat /repo/o/new"
            got = await ws.shell(
                f"cd /repo/{where} && rm -f /repo/o/new; {line}"
            )
            assert await got.stdout_str() == "one\n"
    kept = f"{setup} && git log --output=f/; cat f"
    with Workspace({"/repo/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        assert await (await ws.shell(kept)).stdout_str() == "kept\n"


class _HeldRAM(RAMVFS):
    """Files whose first write to a path that matches ``gate`` waits to be
    let on."""

    def __init__(self) -> None:
        super().__init__()
        self.gate: str | None = None
        self.arrived, self.let_on = asyncio.Event(), asyncio.Event()

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        if self.gate is not None and re.search(self.gate, path.virtual):
            self.gate = None
            self.arrived.set()
            await self.let_on.wait()
        await super().write(path, data, atomic=atomic)


async def _held_repo(lines: str) -> tuple[Workspace, _HeldRAM]:
    files = _HeldRAM()
    ws = Workspace({"/r": files}, mode=MountMode.WRITE)
    ws.register_cli("git", GIT)
    made = await ws.shell(
        "cd /r; git init -q -b main; echo old > f; git add f; "
        f"git commit -qm base; {lines}"
    )
    assert await made.stderr_str() == ""
    return ws, files


OBJECT = r"objects/[0-9a-f]{2}/"


async def _queued(
    ws: Workspace, line: str, cwd: str = "/r"
) -> asyncio.Task[IOResult]:
    """Start ``line``, and go on once it has come to its repository's queue,
    whose name it asks for as it does."""
    came = asyncio.Event()
    named = NamespaceReader.storage_key

    def storage_key(reader: NamespaceReader, path: str) -> str:
        came.set()
        return named(reader, path)

    with patch.object(NamespaceReader, "storage_key", storage_key):
        task = asyncio.create_task(ws.shell(line, cwd=cwd))
        await came.wait()
    return task


async def _let_run(theirs: Workspace, line: str) -> None:
    """Give what is in the queue the time that ``line`` takes twice in
    ``theirs``, where nothing waits: it would end by then, if it didn't."""
    for _ in range(2):
        assert (await theirs.shell(line, cwd="/r")).exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("lines", "gate", "first", "second", "seen", "left"),
    [
        pytest.param(
            "echo new > f; echo b > b; git add b",
            r"\.git/index$",
            "git commit -qam A",
            "git commit -q --allow-empty -m B",
            "git log --format=%s; git show HEAD:f HEAD:b; git status --short",
            "B\nA\nbase\nnew\nb\n",
            id="the commit of a tracked change",
        ),
        pytest.param(
            "",
            OBJECT,
            "git commit -q --allow-empty -m A",
            "git commit -q --allow-empty -m B",
            "git log --format=%s",
            "B\nA\nbase\n",
            id="another commit",
        ),
        pytest.param(
            "git branch other",
            r"\.git/HEAD$",
            "git switch -q other",
            "git commit -q --allow-empty -m B",
            "git log --format=%s other; git log --format=%s main",
            "B\nbase\nbase\n",
            id="a switch",
        ),
        pytest.param(
            "git checkout -q --detach",
            OBJECT,
            "git commit -q --allow-empty -m A",
            "git switch -q main && git commit -q --allow-empty -m B",
            "git branch --show-current; git log --format=%s main",
            "main\nB\nbase\n",
            id="the commit of a detached HEAD",
        ),
        pytest.param(
            "echo a > a; echo b > b",
            r"\.git/index$",
            "git add a",
            "git add b",
            "git status --short",
            "A  a\nA  b\n",
            id="an add",
        ),
    ],
)
async def test_a_verb_starts_from_what_one_beside_it_left(
    lines, gate, first, second, seen, left
):
    ws, files = await _held_repo(lines)
    theirs, _ = await _held_repo(lines)
    try:
        files.gate = gate
        one = asyncio.create_task(ws.shell(first, cwd="/r"))
        await files.arrived.wait()
        other = await _queued(ws, second)
        await _let_run(theirs, second)
        files.let_on.set()
        for result in await asyncio.gather(one, other):
            assert (result.exit_code, await result.stderr_str()) == (0, "")
        found = await ws.shell(seen, cwd="/r")
        assert await found.stdout_str() == left
    finally:
        await ws.close()
        await theirs.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("git", "cwd"),
    [
        pytest.param("git2", "/r", id="another install of git"),
        pytest.param("git", "/r/link", id="a link to it"),
        pytest.param("git", "/other", id="another workspace with its store"),
    ],
)
async def test_a_verb_waits_for_one_that_came_to_the_repository_otherwise(
    git, cwd
):
    ws, files = await _held_repo("ln -s /r /r/link")
    theirs, _ = await _held_repo("")
    beside = Workspace({"/other": files}, mode=MountMode.WRITE)
    commit = "commit -q --allow-empty -m"
    try:
        ws.register_cli("git2", GIT)
        beside.register_cli("git", GIT)
        files.gate = OBJECT
        one = asyncio.create_task(ws.shell(f"git {commit} A", cwd="/r"))
        await files.arrived.wait()
        at = beside if cwd == "/other" else ws
        other = await _queued(at, f"{git} {commit} B", cwd)
        await _let_run(theirs, f"git {commit} B")
        files.let_on.set()
        for result in await asyncio.gather(one, other):
            assert (result.exit_code, await result.stderr_str()) == (0, "")
        log = await ws.shell("git log --format=%s", cwd="/r")
        assert await log.stdout_str() == "B\nA\nbase\n"
    finally:
        await beside.close()
        await ws.close()
        await theirs.close()


@pytest.mark.asyncio
async def test_a_verb_waits_for_none_stopped_as_its_store_hung():
    ws, files = await _held_repo("")
    commit = "git commit -q --allow-empty -m"
    try:
        files.gate = OBJECT
        first = asyncio.create_task(ws.shell(f"{commit} A", cwd="/r"))
        await files.arrived.wait()
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert (await ws.shell(f"{commit} B", cwd="/r")).exit_code == 0
        files.let_on.set()
        log = await ws.shell("git log --format=%s", cwd="/r")
        assert await log.stdout_str() == "B\nbase\n"
    finally:
        await ws.close()


def test_a_verb_waits_for_none_on_another_loop(tmp_path):
    arrived, let_on = threading.Event(), threading.Event()

    class Held(DiskVFS):
        async def write(
            self, path: PathSpec, data: ByteSource, *, atomic: bool = False
        ) -> None:
            if re.search(OBJECT, path.virtual):
                arrived.set()
                await asyncio.to_thread(let_on.wait)
            await super().write(path, data, atomic=atomic)

    async def run(vfs: DiskVFS, line: str) -> int:
        ws = Workspace({"/r": vfs}, mode=MountMode.WRITE)
        ws.register_cli("git", GIT)
        try:
            return (await ws.shell(line, cwd="/r")).exit_code
        finally:
            await ws.close()

    root = str(tmp_path)
    commit = "git commit -q --allow-empty -m"
    assert asyncio.run(run(DiskVFS(root), f"git init -q; {commit} base")) == 0
    with ThreadPoolExecutor() as pool:
        held = pool.submit(asyncio.run, run(Held(root), f"{commit} A"))
        try:
            assert arrived.wait(10)
            other = pool.submit(asyncio.run, run(DiskVFS(root), f"{commit} B"))
            assert other.result(10) == 0
        finally:
            let_on.set()
        assert held.result(10) == 0


@pytest.mark.asyncio
async def test_a_verb_still_waits_when_one_between_them_is_cancelled():
    ws, files = await _held_repo("")
    theirs, _ = await _held_repo("")

    commit = "git commit -q --allow-empty -m"
    try:
        files.gate = OBJECT
        first = asyncio.create_task(ws.shell(f"{commit} A", cwd="/r"))
        await files.arrived.wait()
        second = await _queued(ws, f"{commit} B")
        second.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second
        third = await _queued(ws, f"{commit} C")
        await _let_run(theirs, f"{commit} C")
        files.let_on.set()
        for result in await asyncio.gather(first, third):
            assert (result.exit_code, await result.stderr_str()) == (0, "")
        log = await ws.shell("git log --format=%s", cwd="/r")
        assert await log.stdout_str() == "C\nA\nbase\n"
    finally:
        await ws.close()
        await theirs.close()


@pytest.mark.asyncio
async def test_a_verb_waits_for_no_other_repository_nor_workspace():
    ws, files = await _held_repo("git init -q -b main other")
    theirs, _ = await _held_repo("")
    commit = "git commit -q --allow-empty -m B"
    try:
        files.gate = OBJECT
        line = ws.shell("git commit -q --allow-empty -m A", cwd="/r")
        first = asyncio.create_task(line)
        await files.arrived.wait()
        async with asyncio.timeout(5):
            assert (await ws.shell(commit, cwd="/r/other")).exit_code == 0
            assert (await theirs.shell(commit, cwd="/r")).exit_code == 0
        files.let_on.set()
        assert (await first).exit_code == 0
    finally:
        await ws.close()
        await theirs.close()
