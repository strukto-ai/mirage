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

GNU_READLINK_STDIN = [
    (
        "printf a > f; readlink /dev/fd/0 < f; readlink /dev/stdin/ < f; echo rc=$?",
        "/data/f\nrc=1\n",
        "",
        0,
    ),
    (
        "readlink -v /dev/fd/0 <&-; echo rc=$?",
        "rc=1\n",
        "readlink: /dev/fd/0: No such file or directory\n",
        0,
    ),
    (
        "printf a > f; readlink -e /dev/stdin < f; "
        "readlink -m /dev/stdin <&- | sed 's#/proc/[0-9]*/#/proc/PID/#'",
        "/data/f\n/proc/PID/fd/0\n",
        "",
        0,
    ),
    (
        "readlink /dev/stdin <&-",
        "/proc/self/fd/0\n",
        "",
        0,
    ),
    (
        "readlink /dev/fd/0 < /dev/null",
        "/dev/null\n",
        "",
        0,
    ),
    (
        "mkdir d; readlink /dev/fd/0 < d",
        "/data/d\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_READLINK_STDIN
)
async def test_readlink_reads_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin links to /proc/self/fd/0 and /dev/fd/0
    # to what the descriptor has open, missing with none open.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_readlink_f_walks_a_closed_stdin_to_the_running_process():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("readlink -f /dev/stdin <&-; echo $BASHPID")
        walked, pid = (await io.stdout_str()).splitlines()
        assert walked == f"/proc/{pid}/fd/0"
    finally:
        await ws.close()
