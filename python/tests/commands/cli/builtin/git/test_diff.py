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
import os
import shlex
import subprocess
from pathlib import Path

import pytest

from mirage.commands.cli.builtin.git import GIT
from mirage.workspace import Workspace
from tests.commands.cli.builtin.git.conftest import (
    commit_file,
    commit_gitlink,
    mounted,
)


@pytest.mark.asyncio
async def test_two_revisions_diff_against_each_other(git_ws):
    result = await git_ws.shell("git -C /repo diff HEAD~1 HEAD")
    text = result.stdout.decode()
    assert result.exit_code == 0
    assert "diff --git a/a.txt b/a.txt" in text
    assert "-one" in text
    assert "+one changed" in text


@pytest.mark.asyncio
async def test_one_revision_diffs_it_against_head(git_ws):
    result = await git_ws.shell("git -C /repo diff HEAD~1")
    assert result.exit_code == 0
    assert "+one changed" in result.stdout.decode()


@pytest.mark.asyncio
async def test_a_revision_against_itself_prints_nothing(git_ws):
    result = await git_ws.shell("git -C /repo diff HEAD HEAD")
    assert result.exit_code == 0
    assert result.stdout == b""


@pytest.mark.asyncio
async def test_no_operand_prints_nothing_yet(git_ws):
    # Comparing against the working tree needs the index and a worktree
    # scan, neither of which exists. Until then a bare `git diff` is
    # silent rather than wrong.
    result = await git_ws.shell("git -C /repo diff")
    assert result.exit_code == 0
    assert result.stdout == b""


@pytest.mark.asyncio
async def test_a_file_added_between_two_revisions_shows_as_new(git_ws):
    result = await git_ws.shell("git -C /repo diff HEAD~2 HEAD~1")
    text = result.stdout.decode()
    assert "diff --git a/b.txt b/b.txt" in text
    assert "new file mode" in text
    assert "+two" in text


@pytest.mark.asyncio
async def test_the_older_side_may_be_named_second(git_ws):
    # Argument order decides direction, so this is the reverse patch.
    result = await git_ws.shell("git -C /repo diff HEAD HEAD~1")
    text = result.stdout.decode()
    assert "-one changed" in text
    assert "+one" in text


@pytest.mark.asyncio
async def test_an_unknown_revision_is_a_fatal(git_ws):
    result = await git_ws.shell("git -C /repo diff nope HEAD")
    assert result.exit_code == 128
    assert result.stderr.startswith(b"fatal: ambiguous argument 'nope'")


@pytest.mark.asyncio
async def test_an_unreadable_work_tree_file_is_refused_in_git_words(
    git_rw, repo_path: Path
):
    (repo_path / "a.txt").write_text("new\n", encoding="utf-8")
    await git_rw.set_session_profile(
        git_rw.default_session_id,
        {
            "commands": {
                "*": {
                    "decision": "deny",
                    "reason": "sealed",
                    "paths": ["/repo/a.txt"],
                }
            }
        },
    )
    result = await git_rw.shell("git -C /repo diff")
    assert result.exit_code == 128
    assert result.stderr == (
        b'error: open("a.txt"): Permission denied\nfatal: cannot hash a.txt\n'
    )


COMMITTER = {
    "GIT_AUTHOR_NAME": "Ada",
    "GIT_AUTHOR_EMAIL": "ada@example.com",
    "GIT_COMMITTER_NAME": "Ada",
    "GIT_COMMITTER_EMAIL": "ada@example.com",
}


async def native(repo_path, line):
    """Run real git in the repository.

    Args:
        repo_path (Path): the working tree.
        line (str): the words after ``git``.
    """
    return await asyncio.to_thread(
        subprocess.run,
        ["git", "-C", str(repo_path), *shlex.split(line)],
        capture_output=True,
        env=COMMITTER,
    )


async def conflicted(repo_path):
    """Stop a real merge of ``side`` on a conflict in ``a.txt``.

    Args:
        repo_path (Path): the working tree.
    """
    await native(repo_path, "checkout -q -b side HEAD~1")
    (repo_path / "a.txt").write_text("one side\n", encoding="utf-8")
    await native(repo_path, "commit -q -am side")
    await native(repo_path, "checkout -q main")
    await native(repo_path, "merge -q side")


async def assert_matches_git(ws, repo_path, command):
    """Compare a Mirage run with real git's.

    Args:
        ws (Workspace): the workspace mounting the repository.
        repo_path (Path): the working tree.
        command (str): the words after ``git``.
    """
    expected = await native(repo_path, command)
    actual = await ws.shell("git -C /repo " + command)
    assert (actual.exit_code, actual.stdout or b"", actual.stderr or b"") == (
        expected.returncode,
        expected.stdout,
        expected.stderr,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "diff-files",
        "diff-files -R",
        "diff -R --raw",
        "diff-files --name-status",
        "diff-files --stat",
        "diff-files --numstat",
        "diff-files -p",
    ],
)
async def test_diff_files_on_a_conflict_matches_git(
    git_ws, repo_path, command
):
    await conflicted(repo_path)
    await assert_matches_git(git_ws, repo_path, command)


@pytest.mark.asyncio
@pytest.mark.parametrize("deleted_here", [False, True])
@pytest.mark.parametrize("edited", [False, True])
async def test_modify_delete_conflict_matches_git(
    git_ws: Workspace, repo_path: Path, deleted_here: bool, edited: bool
) -> None:
    await native(repo_path, "checkout -q -b drop HEAD~1")
    await native(repo_path, "rm -q a.txt")
    await native(repo_path, "commit -q -m drop")
    if not deleted_here:
        await native(repo_path, "checkout -q main")
    result = await native(
        repo_path, "merge -q main" if deleted_here else "merge -q drop"
    )
    assert result.returncode == 1
    if edited:
        (repo_path / "a.txt").write_text(
            "one changed\nadded \n", encoding="utf-8"
        )
    for command in (
        "diff",
        "diff-files -p",
        "diff --check",
        "diff --check --exit-code",
    ):
        await assert_matches_git(git_ws, repo_path, command)


@pytest.mark.asyncio
async def test_combined_whitespace_matches_git(git_ws, repo_path):
    await conflicted(repo_path)
    (repo_path / "a.txt").write_text("one  changed \n", encoding="utf-8")
    await assert_matches_git(git_ws, repo_path, "diff-files -p -w")
    await native(repo_path, "add a.txt")
    await native(repo_path, "commit -q -m merge")
    await assert_matches_git(git_ws, repo_path, "show --format= --cc -w HEAD")
    await assert_matches_git(git_ws, repo_path, "show --format= -c -b HEAD")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "diff-tree -c HEAD",
        "diff-tree --cc HEAD",
        "diff-tree -c --full-index HEAD",
        "diff-tree -c --diff-filter=M HEAD",
        "diff-tree -c --diff-filter=A HEAD",
        "diff-tree -c --diff-filter=m HEAD",
        "show --format= --cc --no-prefix HEAD",
        "show --format= --cc --full-index HEAD",
    ],
)
async def test_a_resolved_merge_matches_git(git_ws, repo_path, command):
    await conflicted(repo_path)
    (repo_path / "a.txt").write_text("resolved\n", encoding="utf-8")
    await native(repo_path, "add a.txt")
    await native(repo_path, "commit -q -m merge")
    await assert_matches_git(git_ws, repo_path, command)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "diff -b --exit-code HEAD~1 HEAD",
        "diff -w --quiet --name-only HEAD~1 HEAD",
        "diff -w --stat --exit-code HEAD~1 HEAD",
        "diff --ignore-space-at-eol --numstat HEAD~1 HEAD",
        "diff-tree -r -w --quiet HEAD~1 HEAD",
        "diff-tree -r -w --quiet HEAD",
        "diff-tree -r -w -p --exit-code HEAD",
        "diff-tree -r -w --no-commit-id --numstat --exit-code HEAD",
        "log -1 --ignore-cr-at-eol --format= --numstat",
    ],
)
async def test_whitespace_only_commit_matches_git(
    git_ws: Workspace, repo_path: Path, command: str
) -> None:
    await asyncio.to_thread(
        commit_file, repo_path, "a.txt", "one  changed \r\n", "spacing"
    )
    await assert_matches_git(git_ws, repo_path, command)


@pytest.mark.asyncio
async def test_gitlink_change_is_not_whitespace(
    git_ws: Workspace, repo_path: Path
) -> None:
    await asyncio.to_thread(commit_gitlink, repo_path, "sub")
    await asyncio.to_thread(commit_gitlink, repo_path, "sub")
    await assert_matches_git(
        git_ws, repo_path, "diff-tree -r -w --quiet HEAD~1 HEAD"
    )
    await assert_matches_git(
        git_ws, repo_path, "diff-tree -r -w --numstat HEAD"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "diff --name-status HEAD~1 HEAD",
        "diff -R -z --name-status HEAD~1 HEAD",
        "diff --patch-with-stat --stat-width=36 -R HEAD~1 HEAD",
        "diff --patch-with-raw -U0 HEAD~1 HEAD",
        "diff -U --src-prefix=old/ --dst-prefix=new/ HEAD~1 HEAD",
        "diff --raw HEAD~1 HEAD",
        "diff --stat HEAD~2 HEAD",
        "diff -p HEAD HEAD~1",
        "diff --name-only HEAD~1 HEAD -- a",
        "show --format= --name-status HEAD",
        "show --format= --stat HEAD~1",
        "diff-tree -r --name-status HEAD",
        "diff-tree -r -R --name-status HEAD~1 HEAD",
        "diff-tree -R --quiet --diff-filter=A HEAD~1 HEAD -- a.txt",
        "diff-tree -r --root --name-only HEAD~2",
        "log --format=%s --name-status",
    ],
)
async def test_a_file_swapped_for_a_directory_matches_git(
    git_ws, repo_path, command
):
    (repo_path / "deep" / "x").mkdir(parents=True)
    (repo_path / "deep" / "x" / "y.txt").write_text("kept\n", encoding="utf-8")
    (repo_path / "a").write_text("a file\n", encoding="utf-8")
    await native(repo_path, "add -A")
    await native(repo_path, "commit -q -m swap-first")
    (repo_path / "a").unlink()
    (repo_path / "a").mkdir()
    (repo_path / "a" / "b.txt").write_text(
        "now a directory\n", encoding="utf-8"
    )
    (repo_path / "a.txt").chmod(0o755)
    await native(repo_path, "add -A")
    await native(repo_path, "commit -q -m swap-second")
    await assert_matches_git(git_ws, repo_path, command)


SUBMODULE = r"""
git init -q -b main sub && echo 1 > sub/f && git -C sub add f &&
git -C sub commit -qm one && git init -q -b main . &&
git -c advice.addEmbeddedRepo=false add sub 2> /dev/null &&
git commit -qm base
"""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        "echo new > sub/new",
        "echo 2 > sub/f",
        "echo 2 > sub/f && git -C sub commit -qam two",
        "rm -r sub && echo file > sub",
    ],
)
async def test_submodules_are_left_out_as_git_leaves_them(
    tmp_path: Path, change: str
):
    who = {f"GIT_{who}_NAME": "a" for who in ("AUTHOR", "COMMITTER")}
    who |= {f"GIT_{who}_EMAIL": "a@b" for who in ("AUTHOR", "COMMITTER")}
    env = {**os.environ, **who, "GIT_CONFIG_GLOBAL": "/dev/null"}
    script = f"{SUBMODULE.strip()} && {change}"
    subprocess.run(["bash", "-c", script], check=True, cwd=tmp_path, env=env)
    with mounted(tmp_path) as ws:
        ws.register_cli("git", GIT)
        for line in (
            "diff",
            "diff --name-only --ignore-submodules",
            "diff --name-only --ignore-submodules=dirty",
            "diff --name-only --ignore-submodules=untracked",
            "diff --name-only --ignore-submodules=none",
            "diff --ignore-submodules=all --ignore-submodules=none --stat",
            "diff-files --name-only",
            "status --short",
            "status --short --ignore-submodules",
            "status --short --ignore-submodules=dirty",
            "status --short --ignore-submodules=untracked",
        ):
            native = subprocess.run(
                ["git", "-C", str(tmp_path), *line.split()],
                capture_output=True,
                env=env,
            )
            got = await ws.shell(f"git -C /repo {line}")
            assert (line, got.exit_code, got.stdout) == (
                line,
                native.returncode,
                native.stdout,
            )
