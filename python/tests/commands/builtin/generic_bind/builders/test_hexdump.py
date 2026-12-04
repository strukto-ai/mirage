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


@pytest.mark.asyncio
async def test_a_format_file_and_a_dash_name_files_in_the_working_directory() -> (
    None
):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "cd /d && printf '%s\\n' '1/1 \"<%c>\" \"\\n\"' > fmt && "
            "printf hi > ./- && echo no | hexdump -f fmt -"
        )
        assert (result.exit_code, result.stdout, result.stderr) == (
            0,
            b"<h>\n<i>\n",
            None,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_format_string_keeps_its_bytes() -> None:
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "printf h > /d/a && hexdump -e '1/1 \"\u00e9%c\\n\"' /d/a"
        )
        assert (result.exit_code, result.stdout) == (
            0,
            "\u00e9h\n".encode(),
        )
    finally:
        await ws.close()


HD_ROWS = [
    (
        "printf 'hello world, this is hd\\n' > f; hd f",
        (
            "00000000  68 65 6c 6c 6f 20 77 6f  72 6c 64 2c 20 74 68 69  |hello world"
            ", thi|\n"
            "00000010  73 20 69 73 20 68 64 0a                           |s is hd.|\n"
            "00000018\n"
        ),
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; hd -x f",
        (
            "0000000    6568    6c6c    0a6f                                        \n"
            "0000006\n"
        ),
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; hd -C f",
        (
            "00000000  68 65 6c 6c 6f 0a                                 |hello.|\n"
            "00000006\n"
        ),
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; hd -n 4 f",
        (
            "00000000  68 65 6c 6c                                       |hell|\n"
            "00000004\n"
        ),
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; hd -s 6 f",
        (
            "00000006  77 6f 72 6c 64 0a                                 |world.|\n"
            "0000000c\n"
        ),
        "",
        0,
    ),
    (
        "hd < /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'abc' | hd",
        "00000000  61 62 63                                          |abc|\n00000003\n",
        "",
        0,
    ),
    (
        "hd missing; echo rc=$?",
        "rc=1\n",
        "hd: missing: No such file or directory\nhd: all input file arguments failed\n",
        0,
    ),
    (
        "printf 'a' > f; hd f missing; echo rc=$?",
        (
            "00000000  61                                                |a|\n"
            "00000001\n"
            "rc=1\n"
        ),
        "hd: missing: No such file or directory\n",
        0,
    ),
    (
        "hd -Z f; echo rc=$?",
        "rc=1\n",
        "hd: invalid option -- 'Z'\nTry 'hd --help' for more information.\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; hd -e '\"%_p\"' f; echo",
        "hel*\no.\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; hd -v f",
        (
            "00000000  68 65 6c 6c 6f 0a                                 |hello.|\n"
            "00000006\n"
        ),
        "",
        0,
    ),
    (
        "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' > f; hd f",
        (
            "00000000  61 61 61 61 61 61 61 61  61 61 61 61 61 61 61 61  |aaaaaaaaaaa"
            "aaaaa|\n"
            "*\n"
            "00000030\n"
        ),
        "",
        0,
    ),
    (
        "hd -n; echo rc=$?",
        "rc=1\n",
        (
            "hd: option requires an argument -- 'n'\n"
            "Try 'hd --help' for more information.\n"
        ),
        0,
    ),
    (
        "printf 'hello\\n' > f; hd -b f",
        (
            "0000000 150 145 154 154 157 012                                        \n"
            "0000006\n"
        ),
        "",
        0,
    ),
    (
        "mkdir d; hd d; echo rc=$?",
        "rc=0\n",
        "hd: d: Is a directory\n",
        0,
    ),
    (
        "hd <&-; echo rc=$?",
        "rc=0\n",
        "hd: hd: Bad file descriptor\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), HD_ROWS)
async def test_hd_is_hexdump_with_the_canonical_display_and_its_own_name(
    line, stdout, stderr, status
):
    # Outputs from util-linux 2.41.5 hd (debian:stable-slim), each line in a
    # fresh directory: the canonical display unless a format is given, and
    # hd naming itself in every diagnostic.
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /d")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
