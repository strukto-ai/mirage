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
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.fetch import (
    Row,
    Wanted,
    ignore_funny,
    prettify,
    summary_lines,
)
from mirage.types import MountMode
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

SCENARIO = Path(__file__).resolve().parents[6] / "integ/fixtures/git/remote.sh"
ENV = {
    **os.environ,
    "LC_ALL": "C",
    "LANG": "C",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "A",
    "GIT_AUTHOR_EMAIL": "a@example.com",
    "GIT_COMMITTER_NAME": "A",
    "GIT_COMMITTER_EMAIL": "a@example.com",
    "GIT_AUTHOR_DATE": "2024-01-01T00:00:00Z",
    "GIT_COMMITTER_DATE": "2024-01-01T00:00:00Z",
}
# macOS git writes these two into every new repository's config.
HOST_ONLY = b"\tignorecase = true\n\tprecomposeunicode = true\n"


def test_a_ref_git_refuses_to_name_locally_is_dropped_with_its_error():
    oid = "a" * 40
    wanted = [
        Wanted("refs/heads/main", oid, "refs/remotes/o/main"),
        Wanted("refs/tags/../../x", oid, "refs/tags/../../x"),
        Wanted("refs/heads/main", oid, "HEAD"),
        Wanted("HEAD", oid, None),
    ]
    kept, notes = ignore_funny(wanted)
    assert kept == [wanted[0], wanted[3]]
    assert notes == (
        "error: * Ignoring funny ref 'refs/tags/../../x' "
        "locally\nerror: * Ignoring funny ref 'HEAD' locally\n"
    )


def test_prettify_strips_the_three_namespaces():
    assert [
        prettify(r)
        for r in ("refs/heads/a", "refs/tags/b", "refs/remotes/o/c", "HEAD")
    ] == ["a", "b", "o/c", "HEAD"]


def test_the_summary_columns_widen_for_a_long_ref():
    rows = [
        Row("*", "[new branch]", "a-very-long-branch-name", "o/x", "", True),
        Row(" ", "1234567..89abcde", "main", "o/main", "", True),
    ]
    assert summary_lines("/w/src.git/", rows, 7) == (
        "From /w/src\n"
        " * [new branch]      a-very-long-branch-name -> o/x\n"
        "   1234567..89abcde  main                    -> o/main\n"
    )


@pytest.mark.parametrize(
    ("wide", "lead"),
    [
        ("\u65e5" * 11, 22),
        ("\u65e5" * 12, 10),
        ("\u00e9" * 23, 23),
        ("\u00e9" * 24, 10),
        ("\udcff" + "\u00e9" * 11, 23),
        ("\udcff" + "\u00e9" * 12, 10),
    ],
)
def test_the_ref_column_counts_columns_and_pads_by_bytes(wide, lead):
    # git 2.50.1, a fetch of the two branches.
    rows = [
        Row("*", "[new branch]", name, f"origin/{name}", "", True)
        for name in ("\u00e9", wide)
    ]
    assert summary_lines("/w/src", rows, 7) == (
        "From /w/src\n"
        f" * [new branch]      \u00e9{' ' * (lead - 2)} -> origin/\u00e9\n"
        f" * [new branch]      {wide} -> origin/{wide}\n"
    )


@pytest.mark.asyncio
async def test_warm_fetch_reads_local_branches_once_and_follows_new_tags():
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        setup = await ws.shell(
            "cd /w && git init -q -b main src && echo first > src/a && "
            "git -C src add a && git -C src -c user.name=A "
            "-c user.email=a@example.com commit -q -m first && "
            "git clone -q --depth 1 file:///w/src dst"
        )
        assert setup.exit_code == 0, setup.stderr
        for tag in (False, True):
            if tag:
                created = await ws.shell("git -C /w/src tag v1")
                assert created.exit_code == 0, created.stderr
            start = len(ws.vfs.records)
            fetched = await ws.shell("git -C /w/dst fetch origin main")
            assert fetched.exit_code == 0, fetched.stderr
            reads = [
                rec.path
                for rec in list(ws.vfs.records)[start:]
                if rec.op == "read"
                and rec.path == "/w/dst/.git/refs/heads/main"
            ]
            assert len(reads) == 1
        assert (await ws.shell("git -C /w/dst tag")).stdout == b"v1\n"


@pytest.fixture(scope="module")
def scenario(tmp_path_factory):
    base = tmp_path_factory.mktemp("remote")
    native, ours = base / "native", base / "mirage"
    subprocess.run(
        ["bash", str(SCENARIO), str(native)],
        check=True,
        capture_output=True,
        env=ENV,
    )
    shutil.copytree(native, ours, symlinks=True)
    return native, ours


def _native(root: Path, line: str) -> tuple[int, bytes, bytes]:
    done = subprocess.run(
        ["bash", "-c", line], cwd=root, capture_output=True, env=ENV
    )
    spelled = [str(root.resolve()).encode(), str(root).encode()]

    def local(data: bytes) -> bytes:
        for path in spelled:
            data = data.replace(path, b"/w")
        return data.replace(HOST_ONLY, b"")

    # Git 2.56 can omit the ref prefix and compact the summary for a
    # full object id. Keep requiring Mirage's exact 2.54 spelling.
    stderr = re.sub(
        rb"^error: (trying to write non-commit object [0-9a-f]{40} "
        rb"to branch '(refs/heads/[^'\n]+)')\n",
        rb"error: cannot update ref '\2': \1\n",
        local(done.stderr),
    )
    stderr = re.sub(
        rb"(?m)^( [*!] \[new ref\]) ([0-9a-f]{40} -> )",
        rb"\1         \2",
        stderr,
    )
    # Git 2.50 says it as it reaches the ref, after those above it.
    stderr = re.sub(
        rb"\A((?:(?!error: ).*\n)+)(error: cannot update ref .*\n)",
        rb"\2\1",
        stderr,
    )
    return done.returncode, local(done.stdout), stderr


@pytest.mark.asyncio
async def test_clone_and_fetch_between_workspace_repositories_match_git(
    scenario,
):
    native, ours = scenario
    steps = json.loads(SCENARIO.with_suffix(".json").read_text())
    for step in steps:
        if step.startswith("!"):
            for root in (native, ours):
                subprocess.run(
                    ["bash", "-ec", step[1:]],
                    cwd=root,
                    check=True,
                    capture_output=True,
                    env=ENV,
                )
            continue
        with Workspace(
            {"/w/": DiskVFS(root=str(ours))}, mode=MountMode.WRITE
        ) as ws:
            ws.register_cli("git", GIT)
            result = await ws.shell(f"cd /w && {step}")
        actual = (result.exit_code, result.stdout or b"", result.stderr or b"")
        assert actual == _native(native, step), step


@pytest.mark.asyncio
async def test_a_bare_repository_guards_no_branch_and_reads_paths_from_here():
    setup = """
git init -q -b main /w/src && cd /w/src && echo 1 > a && git add . &&
git commit -qm one && git clone -q /w/src /w/dst &&
git init -q --bare /w/b.git && echo 2 > a && git commit -qam two
"""
    guarded = (
        "fatal: refusing to fetch into branch 'refs/heads/main' "
        "checked out at '/w/dst'\n"
    )
    asked = {
        "cd /w/dst && git fetch ../src HEAD:main": (128, guarded),
        # What the line says of core.bare counts (git 2.50.1).
        "cd /w/dst && git -c core.bare=true fetch ../src HEAD:main": (
            0,
            "From ../src\n   {}..{}  HEAD       -> main\n",
        ),
        "cd /w/b.git/refs && git fetch -q ../../src main:new": (0, ""),
        "cd /w/b.git/refs && git ls-remote -q ../../src nosuch": (0, ""),
        "cd /w && git --git-dir=b.git fetch -q src main:other": (0, ""),
    }
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        assert (await ws.shell(setup)).exit_code == 0
        ids = await ws.shell("git -C /w/src log --reverse --format=%h")
        old_new = (await ids.stdout_str()).split()
        for line, (code, told) in asked.items():
            got = await ws.shell(line)
            assert (line, got.exit_code, await got.stderr_str()) == (
                line,
                code,
                told.format(*old_new),
            )
