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

from dataclasses import replace
from pathlib import Path

import pytest
from dulwich.index import FLAG_VALID

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.index_codec import (
    parse_index,
    render_index,
)
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.types import Limit, MountMode
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.commands.cli.builtin.git.conftest import (
    MOUNT,
    TOPIC,
    answers,
    commit_file,
    mounted,
    run,
)

STOPPED = b"fatal: stopped after 2 files (walk_limit); narrow the pathspec\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, answer",
    [
        ("grep -e e", (128, b"a.txt:one changed\n", STOPPED)),
        ("grep --cached -e e", (128, b"a.txt:one changed\n", STOPPED)),
        ("grep -e e -- c.txt", (0, b"c.txt:three\n", b"")),
        ("grep -q -e one", (0, b"", b"")),
    ],
)
async def test_a_search_past_the_walk_limit_stops_with_a_fatal(
    repo_path: Path, line: str, answer: tuple[int, bytes, bytes]
):
    commit_file(repo_path, "c.txt", "three\n", "fourth")
    vfs = DiskVFS(root=str(repo_path))
    limits = {ALL_COMMANDS: Limit(walk_limit=2)}
    with Workspace({MOUNT: (vfs, MountMode.READ, limits)}) as ws:
        ws.register_cli("git", GIT)
        assert await run(ws, line) == answer


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flag, marked, answer",
    [
        ("", False, ("a.txt:one\n128\n", STOPPED.decode())),
        ("--cached ", False, ("a.txt:one\nc.txt:three\n0\n", "")),
        # git reads an assume-unchanged file from the repository.
        ("", True, ("a.txt:one\nc.txt:three\n0\n", "")),
    ],
)
async def test_a_work_tree_counts_against_the_mount_serving_it(
    flag: str, marked: bool, answer: tuple[str, str]
):
    with Workspace(
        {
            "/meta/": (
                RAMVFS(),
                MountMode.WRITE,
                {ALL_COMMANDS: Limit(walk_limit=-1)},
            ),
            "/data/": (
                RAMVFS(),
                MountMode.WRITE,
                {ALL_COMMANDS: Limit(walk_limit=2)},
            ),
        },
        mode=MountMode.WRITE,
    ) as ws:
        ws.register_cli("git", GIT)
        git = "git --git-dir=/meta/.git --work-tree=/data"
        await ws.shell(
            "git init -q /meta && echo one > /data/a.txt && "
            "echo two > /data/b.txt && echo three > /data/c.txt && "
            f"{git} add a.txt b.txt c.txt"
        )
        if marked:
            version, rows = parse_index(await ws.vfs.read("/meta/.git/index"))
            valid = [
                row._replace(
                    entry=replace(
                        row.entry, flags=row.entry.flags | FLAG_VALID
                    )
                )
                for row in rows
            ]
            await ws.vfs.write(
                "/meta/.git/index", render_index(version, valid)
            )
        result = await ws.shell(f"{git} grep {flag}-e e; echo $?")
        assert (await result.stdout_str(), await result.stderr_str()) == answer


@pytest.mark.asyncio
async def test_grep_checks_the_words_that_follow_the_pattern():
    asked = {
        "grep 2 main -- d": (0, "main:d/h:2", ""),
        "grep 2 main d": (0, "main:d/h:2", ""),
        "grep 2 topic": (
            128,
            "",
            "fatal: ambiguous argument 'topic': both revision and filename\n"
            "Use '--' to separate paths from revisions, like this:\n"
            "'git <command> [<revision>...] -- [<file>...]'\n",
        ),
        "grep 2 main d nosuch": (
            128,
            "",
            "fatal: nosuch: no such path in the working tree.\n"
            "Use 'git <command> -- <path>...' to specify paths that do not "
            "exist locally.\n",
        ),
        "grep 2 main d -c": (
            128,
            "",
            "fatal: option '-c' must come before non-option arguments\n",
        ),
        "grep 2 main:nosuch -- d": (
            128,
            "",
            "fatal: unable to resolve revision: main:nosuch\n",
        ),
    }
    assert await answers(TOPIC, asked) == asked


@pytest.mark.asyncio
async def test_a_perl_search_past_its_limit_is_a_fatal(repo_path: Path):
    (repo_path / "a.txt").write_text("a" * 40 + "b\n", encoding="utf-8")
    with mounted(repo_path) as ws:
        ws.register_cli("git", GIT)
        code, out, err = await run(ws, r"grep -P '(a+)+\1$'")
    assert (code, out) == (128, b"")
    assert err == (
        b"fatal: pcre2_jit_match failed with error code -47: "
        b"match limit exceeded\n"
    )


# As git 2.50.1 answers without color, but for the name of its function.
@pytest.mark.asyncio
async def test_a_line_is_picked_by_the_first_match_in_it():
    line = "ok " + "a" * 40 + "b"
    setup = f"git init -q /repo && cd /repo && echo {line} > f && git add f"
    slow = r"(a+)+\1$"
    limit = (
        128,
        "",
        "fatal: pcre2_jit_match failed with error code -47: "
        "match limit exceeded\n",
    )
    asked = {
        f"grep -P 'ok|{slow}'": (0, f"f:{line}", ""),
        f"grep -Pw 'ok|{slow}'": (0, f"f:{line}", ""),
        f"grep -P --column 'ok|{slow}'": (0, f"f:1:{line}", ""),
        f"grep -Pco 'ok|{slow}'": (0, "f:1", ""),
        f"grep -Pv 'ok|{slow}'": (1, "", ""),
        f"grep -Po 'ok|{slow}'": limit,
        # Each pattern is asked for its first match, but under -v.
        f"grep -Pl -e ok -e '{slow}'": limit,
        f"grep -Pv -e ok -e '{slow}'": (1, "", ""),
        f"grep -Pv -e '{slow}' -e ok": limit,
    }
    assert await answers(setup, asked) == asked
