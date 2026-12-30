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
from tests.fixtures.copy_strategies import COPY_CASES, check_copy_case, run
from tests.fixtures.fault_ram import FaultRAM


@pytest.mark.asyncio
async def test_same_file_via_directory_target_errors():
    files = {"/d/a.txt": b"AAA", "/d/keep": b"K"}
    _, io = await run(files, {"/d"}, ["/d/a.txt", "/d"])
    assert io.exit_code == 1
    assert b"are the same file" in io.stderr
    assert files["/d/a.txt"] == b"AAA"


def test_cp_n(env):
    env.create_file("src.txt", b"new")
    env.create_file("dst.txt", b"old")
    env.run("cp -n /data/src.txt /data/dst.txt")
    assert env.run("cat /data/dst.txt") == "old"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"),
    COPY_CASES["cross_mount_refusals"],
)
async def test_cp_f_across_mounts_removes_a_refused_destination(
    faults, line, stdout, stderr, status
):
    # A copy from another mount goes through transfer_file. GNU's -f does
    # not depend on the device: these are the outputs coreutils 9.7 gives
    # an unprivileged user on one device, each refusal made there by a chmod
    # and here by the mount.
    ws = Workspace(
        {"/data": FaultRAM(faults), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
    await check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPY_CASES["stdin_links"]
)
async def test_cp_sees_the_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin is root's link to /proc/self/fd/0, and
    # /dev/fd/0 the owner's link to what the descriptor has open, gone
    # with none open.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    await check_copy_case(ws, line, stdout, stderr, status)
