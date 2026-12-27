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

import os
import shlex
import subprocess
from pathlib import Path

import pytest

from mirage.commands.cli.builtin.git import GIT
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.types import Limit, MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.commands.cli.builtin.git.conftest import answers

ENV = {
    **os.environ,
    "LC_ALL": "C",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_CONFIG_NOSYSTEM": "1",
}
# A repository `r` beside a folder that no repository holds.
PLACES = r"""
mkdir -p r/a/k r/b/z out && git init -q -b main r && cd r &&
seq 1 30 > a/old && seq 1 30 > b/new && echo f > a/x && echo g > b/x &&
echo 1 > a/k/f && echo 1 > b/k && printf 'x \n' > b/ws &&
printf 'x\n' > a/ws && echo q > 'a/q"t' && ln -s old a/l && ln -s new b/l &&
printf '\0\1' > a/bin && printf '\0\2' > b/bin && echo t > t && ln -s a la &&
ln -s a/k lk &&
echo o > ../out/f && printf 'o \n' > ../out/g
"""
LINES = [
    ("r", "diff --no-index a b"),
    ("r", "diff --no-index --name-status a b"),
    ("r", "diff --no-index --name-only --no-renames a b"),
    ("r", "diff --no-index --stat --summary a b"),
    ("r", "diff --no-index --numstat -z a b"),
    ("r", "diff --no-index --raw --no-renames a b"),
    ("r", "diff --no-index --binary a/bin b/bin"),
    ("r", "diff --no-index --check a/ws b/ws"),
    ("r", "diff --no-index a/l b/l"),
    ("r", "diff --no-index a/l b/x"),
    ("r", "diff --no-index a/x b"),
    ("r", "diff --no-index a b/x"),
    ("r", "diff --no-index a/x/ b/x"),
    ("r", "diff --no-index --name-status la b"),
    ("r", "diff --no-index --name-status la/ b"),
    ("r", "diff --no-index --exit-code a/x a/x"),
    ("r", "diff --no-index -R /dev/null t"),
    ("r", "diff --no-index a nosuch"),
    ("r", "diff --no-index lk/../x b/x"),
    ("r/b", "diff --no-index x ../lk/../x"),
    ("r", "diff --no-index --name-status lk/.. b"),
    ("r", "diff --no-index lk/../t b/x"),
    ("r/a", "diff --no-index --relative ./x ../b/x"),
    ("r/a", "diff ../../out/f x"),
    ("r/a", "diff --name-only -- ../../out/f ../../out/g"),
    ("r", "diff a/x b/x"),
    ("out", "diff f g"),
    ("out", "diff --quiet f g"),
    ("out", "diff f nosuch"),
]


@pytest.mark.asyncio
async def test_two_paths_compare_as_git_compares_them(tmp_path: Path):
    subprocess.run(["bash", "-c", PLACES], check=True, cwd=tmp_path, env=ENV)
    with Workspace({"/w/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("git", GIT)
        made = await ws.shell(f"cd /w && ({PLACES.strip()})")
        assert made.exit_code == 0
        for where, line in LINES:
            native = subprocess.run(
                ["git", "-C", str(tmp_path / where), *shlex.split(line)],
                capture_output=True,
                env=ENV,
            )
            got = await ws.shell(f"cd /w/{where} && git {line}")
            assert (line, got.exit_code, got.stdout, got.stderr or b"") == (
                line,
                native.returncode,
                native.stdout,
                native.stderr,
            )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, limit, refused",
    [("a b", 3, True), ("a b", 4, False), ("a/x b/x", 0, False)],
)
async def test_folders_past_the_walk_limit_are_not_compared(
    line: str, limit: int, refused: bool
):
    limits = {ALL_COMMANDS: Limit(walk_limit=limit)}
    with Workspace(
        {"/w/": (RAMVFS(), MountMode.WRITE, limits)}, mode=MountMode.WRITE
    ) as ws:
        ws.register_cli("git", GIT)
        setup = "mkdir -p a/k b/k && for f in a/x a/k/f; do echo 1 > $f; done"
        setup += " && for f in b/x b/k/f; do echo 2 > $f; done"
        assert (await ws.shell(f"cd /w && {setup}")).exit_code == 0
        got = await ws.shell(f"cd /w && git diff --no-index --quiet {line}")
    told = f"fatal: more than {limit} files in the folders (walk_limit)\n"
    want = (128, told) if refused else (1, "")
    assert (got.exit_code, await got.stderr_str()) == want


@pytest.mark.asyncio
async def test_a_path_that_is_not_there_is_named_as_it_is_typed():
    # As git 2.56.1 says it: 2.50.1 names one from the top of the work tree
    # and reads an empty one as the folder the line runs in.
    asked = {
        "diff --no-index x ../nosuch": "../nosuch",
        "diff --no-index '' x": "",
        "diff --no-index x ''": "",
    }
    setup = "git init -q /repo && mkdir /repo/a && echo f > /repo/a/x"
    assert await answers(setup, asked, "/repo/a") == {
        line: (1, "", f"error: Could not access '{path}'\n")
        for line, path in asked.items()
    }
