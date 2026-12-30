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

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.copy_strategies import COPY_CASES, check_copy_case


def test_cp_basic(env):
    env.create_file("src.txt", b"hello")
    env.run("cp /data/src.txt /data/dst.txt")
    assert env.run("cat /data/dst.txt") == "hello"


def test_cp_v(env):
    env.create_file("src.txt", b"hello")
    result = env.run("cp -v /data/src.txt /data/dst.txt")
    assert "src.txt" in result and "->" in result and "dst.txt" in result


def test_cp_f(env):
    env.create_file("src.txt", b"hello")
    env.create_file("dst.txt", b"old")
    env.run("cp -f /data/src.txt /data/dst.txt")
    assert env.run("cat /data/dst.txt") == "hello"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPY_CASES["single_mount"]
)
async def test_cp_answers_as_gnu_coreutils(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    await check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPY_CASES["cross_mount"]
)
async def test_cp_across_mounts_answers_as_gnu_coreutils(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
    # directory holding a directory m, which mirage mounts on its own; the
    # hard-link rows were pinned with a tmpfs mounted at m.
    ws = Workspace(
        {"/data": RAMVFS(), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
    await check_copy_case(ws, line, stdout, stderr, status)
