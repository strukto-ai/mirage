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


def test_numfmt_scales_to_and_from_units(env):
    assert env.run("numfmt --to=si 1000") == "1.0k\n"


def test_numfmt_suffix_and_grouping(env):
    assert env.run("numfmt --grouping --suffix=B 1234B") == "1234B\n"


ANSWERS = [
    (
        "printf '%s\\n' 25.75 -25.5 1000 1500 | numfmt --to iec-i --format "
        "%.1f",
        "26.0\n-26.0\n1000.0\n1.5Ki\n",
        "",
        0,
    ),
    (
        "printf 'a -25.75 x\\n' | numfmt --to-unit 7 --field 2; printf 'a "
        "100000 b\\n' | numfmt --to iec --field 2 --format '<%f>'",
        "a  -3.68 x\na <   98K> b\n",
        "",
        0,
    ),
    (
        "printf '100000 x\\n' | numfmt --to iec; printf 'a 100000\\n' | "
        "numfmt -d ' ' --to iec --field 2",
        "98K x\na 98K\n",
        "",
        0,
    ),
    (
        "numfmt --grouping --to si 1000; echo $?; numfmt --round down --to "
        "iec --format %.2f -- 25.75 -25.0001",
        "1\n25.00\n-26.00\n",
        "numfmt: grouping cannot be combined with --to\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), ANSWERS)
async def test_numfmt_answers_as_numfmt_does(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
    # directory.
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
