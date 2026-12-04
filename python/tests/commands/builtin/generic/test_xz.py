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
import zlib

import pytest

from mirage import RAMVFS, MountMode, Workspace
from tests.fixtures.compression import check_case, compression_cases


@pytest.mark.asyncio
@pytest.mark.parametrize("line,stdout,stderr,code", compression_cases("xz"))
async def test_xz(line, stdout, stderr, code):
    await check_case(line, stdout, stderr, code)


# "hello\n" as xz writes it, and as lzip writes it.
HELLO_XZ = bytes.fromhex(
    "fd377a585a000004e6d6b44604c00a06210116000000000000000000aa308ea6"
    "01000568656c6c6f0a000000a56097f194f6fde0000126063a933b0a1fb6f37d"
    "010000000004595a"
)
HELLO_LZIP = bytes.fromhex(
    "4c5a4950010c00341949ee8ddd3d3adfffffdd12000020303a36060000000000"
    "00002a00000000000000"
)
WARNING = "Unsupported type of integrity check; not verifying file integrity"


def _with_check(stream: bytes, check: int) -> bytes:
    """An .xz stream's flags rewritten to name ``check``, its header and
    footer CRCs made good again.

    Args:
        stream (bytes): one .xz stream.
        check (int): the check id.
    """
    out = bytearray(stream)
    flags = bytes([0, check])
    out[6:8] = flags
    out[8:12] = zlib.crc32(flags).to_bytes(4, "little")
    footer = len(out) - 12
    out[footer + 8 : footer + 10] = flags
    out[footer : footer + 4] = zlib.crc32(
        out[footer + 4 : footer + 10]
    ).to_bytes(4, "little")
    return bytes(out)


def _printf(data: bytes) -> str:
    return "printf '" + "".join(f"\\x{byte:02x}" for byte in data) + "'"


UNKNOWN = _printf(_with_check(HELLO_XZ, 5))
TWICE = _printf(_with_check(HELLO_XZ, 5) * 2)
AFTER = _printf(HELLO_XZ + _with_check(HELLO_XZ, 5))
XZ = _printf(HELLO_XZ)
XZ_TWICE = _printf(HELLO_XZ * 2)
BAD_CHECK = _printf(
    HELLO_XZ[:44] + bytes([HELLO_XZ[44] ^ 0xFF]) + HELLO_XZ[45:]
)
LZIP = _printf(HELLO_LZIP)


# Pinned on xz 5.8.1: a check xz cannot verify is a warning (exit 2, the
# output kept, -q hiding it, -Q leaving the status alone); -v frames a
# line once the decoder has taken and made something; --single-stream
# leaves what follows the first stream unread; --ignore-check skips the
# check; and -v counts the input the decoder took, not what was read.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            f"{UNKNOWN} > /d/u.xz; xz -d /d/u.xz; echo $?; ls /d; cat /d/u",
            "2\nu\nhello\n",
            f"xz: /d/u.xz: {WARNING}\n",
            0,
        ),
        (
            f"{UNKNOWN} | xz -dcv",
            "hello\n",
            f"xz: (stdin): {WARNING}\n(stdin): 72 B / 6 B > 9.999\n",
            2,
        ),
        (
            f"{AFTER} > /d/m.xz; xz -dcv /d/m.xz",
            "hello\nhello\n",
            "/d/m.xz: 58.3 %, 84 B / 6 B > 9.999\n"
            f"xz: /d/m.xz: {WARNING}\n"
            "/d/m.xz: 144 B / 12 B > 9.999\n",
            2,
        ),
        (
            f"{TWICE} | xz -dcv",
            "hello\nhello\n",
            f"xz: (stdin): {WARNING}\n"
            "(stdin): 84 B / 6 B > 9.999\n"
            f"xz: (stdin): {WARNING}\n"
            "(stdin): 144 B / 12 B > 9.999\n",
            2,
        ),
        (
            f"{UNKNOWN} | head -c 40 | xz -dcv",
            "hello",
            f"xz: (stdin): {WARNING}\n"
            "(stdin): 40 B / 5 B = 8.000\n"
            "xz: (stdin): Unexpected end of input\n"
            "(stdin): 40 B / 5 B = 8.000\n",
            1,
        ),
        (f"{UNKNOWN} | xz -dcq; echo $?", "hello\n2\n", "", 0),
        (
            f"{UNKNOWN} | head -c 40 | xz -dcq; echo $?",
            "hello1\n",
            "xz: (stdin): Unexpected end of input\n",
            0,
        ),
        (f"{UNKNOWN} | head -c 40 | xz -dcqq; echo $?", "hello1\n", "", 0),
        (
            f"{UNKNOWN} | xz -dcvQ; echo $?",
            "hello\n0\n",
            f"xz: (stdin): {WARNING}\n(stdin): 72 B / 6 B > 9.999\n",
            0,
        ),
        (f"{UNKNOWN} | xz -dc --ignore-check; echo $?", "hello\n0\n", "", 0),
        (
            "mkdir /d/s; xz -Q /d/s; echo $?",
            "0\n",
            "xz: /d/s: Is a directory, skipping\n",
            0,
        ),
        (
            f"{XZ} | head -c 13 | xz -dcv",
            "",
            "xz: (stdin): Unexpected end of input\n",
            1,
        ),
        (
            f"({XZ}; printf junk) | xz -dcv",
            "hello\n",
            "(stdin): 76 B / 6 B > 9.999\n"
            "xz: (stdin): Unexpected end of input\n"
            "(stdin): 76 B / 6 B > 9.999\n",
            1,
        ),
        (
            f"{XZ_TWICE} | xz -dcv --single-stream",
            "hello\n",
            "(stdin): 72 B / 6 B > 9.999\n",
            0,
        ),
        (f"({XZ}; printf junk) | xz -dc --single-stream", "hello\n", "", 0),
        (
            f"{BAD_CHECK} | xz -dcv",
            "hello\n",
            "(stdin): 52 B / 6 B = 8.667\n"
            "xz: (stdin): Compressed data is corrupt\n"
            "(stdin): 52 B / 6 B = 8.667\n",
            1,
        ),
        (f"{BAD_CHECK} | xz -dc --ignore-check", "hello\n", "", 0),
        (
            f"({LZIP}; printf X) | xz -dcv",
            "hello\n",
            "(stdin): 42 B / 6 B = 7.000\n",
            0,
        ),
        (
            f"({LZIP}; printf LX) | xz -dcv",
            "hello\n",
            "(stdin): 43 B / 6 B = 7.167\n",
            0,
        ),
    ],
)
async def test_xz_decoder_lines(line, stdout, stderr, code):
    await check_case(line, stdout, stderr, code)


GNU_VERBOSITY = [
    (
        "xz -qqv missing; echo rc=$?",
        "rc=1\n",
        "xz: missing: No such file or directory\n",
        0,
    ),
    (
        "xz -qqvq missing; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "xz -qvq missing; echo rc=$?",
        "rc=1\n",
        "xz: missing: No such file or directory\n",
        0,
    ),
    (
        "xz -vqq missing; echo rc=$?",
        "rc=1\n",
        "xz: missing: No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_VERBOSITY)
async def test_xz_counts_each_q_and_v_in_turn(line, stdout, stderr, status):
    # Outputs from xz 5.8.1 (debian:stable-slim).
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


class _TrickledRAM(RAMVFS):
    async def read(self, path, offset=0, size=None):
        data = await super().read(path, offset, size)
        for at in range(0, len(data), 3):
            yield data[at : at + 3]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr"),
    [
        ("xz f; xz -d f.xz; cat f", "hello", ""),
        ("xz --format=lzma f; xz -d f.lzma; cat f", "hello", ""),
        (
            "mv f f.xz; xz -d f.xz; echo rc=$?",
            "rc=1\n",
            "xz: f.xz: File format not recognized\n",
        ),
    ],
)
async def test_xz_knows_a_format_whose_header_comes_in_pieces(
    line, stdout, stderr
):
    ws = Workspace({"/data": _TrickledRAM()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data; printf hello > f")
        io = await ws.shell(line)
        assert (await io.stdout_str(), await io.stderr_str()) == (
            stdout,
            stderr,
        )
    finally:
        await ws.close()
