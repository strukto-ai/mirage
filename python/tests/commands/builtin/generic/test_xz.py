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


# Pinned on xz 5.8.1.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "echo hi > /d/a; xz /d/a; ls /d; unxz /d/a.xz; cat /d/a",
            "a.xz\nhi\n",
            "",
            0,
        ),
        ("echo hi > /d/a; xz -k /d/a; ls /d", "a\na.xz\n", "", 0),
        ("echo hi | xz | xz -d", "hi\n", "", 0),
        (
            "echo hi > /d/a.xz; xz /d/a.xz",
            "",
            "xz: /d/a.xz: File already has '.xz' suffix, skipping\n",
            2,
        ),
        (
            "echo hi > /d/a; touch /d/a.xz; xz /d/a",
            "",
            "xz: /d/a.xz: File exists\n",
            1,
        ),
        ("xz /d/nosuch", "", "xz: /d/nosuch: No such file or directory\n", 1),
        ("mkdir /d/s; xz /d/s", "", "xz: /d/s: Is a directory, skipping\n", 2),
        (
            "echo plain > /d/p; xz -d /d/p",
            "",
            "xz: /d/p: File format not recognized\n",
            1,
        ),
        (
            "echo hi | xz > /d/valid; xz -d /d/valid",
            "",
            "xz: /d/valid: Filename has an unknown suffix, skipping\n",
            2,
        ),
        (
            "printf junk | xz -d",
            "",
            "xz: (stdin): File format not recognized\n",
            1,
        ),
        (
            "xz -T x",
            "",
            "xz: x: Value is not a non-negative decimal integer\n",
            1,
        ),
        (
            "xz --check=bad",
            "",
            "xz: bad: Unsupported integrity check type\n",
            1,
        ),
        (
            "unxz -Z",
            "",
            "unxz: invalid option -- 'Z'\nunxz: Try 'unxz --help' for more "
            "information.\n",
            1,
        ),
        ("xz -q /d/nosuch 2>/dev/null; echo $?", "1\n", "", 0),
    ],
)
async def test_xz_unxz(line, stdout, stderr, code):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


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
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "cd /d; printf 'hello\\n' | xz -6vv 2>&1 >/dev/null | head -4",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -6vv -T1 2>&1 >/dev/null "
                "| head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: 94 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "(stdin): 64 B / 6 B > 9.999\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -0vv -T4 2>&1 >/dev/null "
                "| head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=256KiB,lc=3,lp=0,pb=2,mode=fast,nice=128,"
                "mf=hc3,depth=4\n"
                "xz: Using up to 4 threads.\n"
                "xz: 23 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 1 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -2vv -T2 2>&1 >/dev/null "
                "| head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=2MiB,lc=3,lp=0,pb=2,mode=fast,nice=273,mf"
                "=hc4,depth=24\n"
                "xz: Using up to 2 threads.\n"
                "xz: 69 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 3 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -9evv -T2 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=64MiB,lc=3,lp=0,pb=2,mode=normal,nice=273"
                ",mf=bt4,depth=512\n"
                "xz: Using up to 2 threads.\n"
                "xz: 2499 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 65 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -3evv -F lzma 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma1=dict=4MiB,lc=3,lp=0,pb=2,mode=normal,nice=192,"
                "mf=bt4,depth=0\n"
                "xz: 48 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 5 MiB of memory.\n"
                "(stdin): 29 B / 6 B = 4.833\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -7vv -T1 2>&1 >/dev/null "
                "| head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=16MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,"
                "mf=bt4,depth=0\n"
                "xz: 186 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 17 MiB of memory.\n"
                "(stdin): 64 B / 6 B > 9.999\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -vv -T max 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 16384 threads.\n"
                "xz: 2705018 MiB of memory is required. The limiter is "
                "disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -vv -T +1 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -vv -T +0 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -vv -T1 -T2 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 2 threads.\n"
                "xz: 331 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -vv -T 3 -F lzma 2>&1 "
                ">/dev/null | head -4"
            ),
            (
                "xz: Filter chain: "
                "--lzma1=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: 94 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "(stdin): 29 B / 6 B = 4.833\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz -vv -F raw 2>&1 >/dev/null",
            (
                "xz: Using a preset in raw mode is discouraged.\n"
                "xz: The exact options of the presets may vary between "
                "software versions.\n"
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: 94 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "(stdin): 10 B / 6 B = 1.667\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz -vvv -T1 2>&1 >/dev/null",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: 94 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "(stdin): 64 B / 6 B > 9.999\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz -vvq 2>&1 >/dev/null",
            "(stdin): 72 B / 6 B > 9.999\n",
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz -vvvq 2>&1 >/dev/null",
            "(stdin): 72 B / 6 B > 9.999\n",
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz -vvt 2>&1 >/dev/null",
            "xz: (stdin): File format not recognized\n",
            "",
            1,
        ),
        (
            "cd /d; printf 'hello\\n' | lzma -vv 2>&1 >/dev/null",
            (
                "lzma: Filter chain: "
                "--lzma1=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "lzma: 94 MiB of memory is required. The limiter is disabled.\n"
                "lzma: Decompression will need 9 MiB of memory.\n"
                "(stdin): 29 B / 6 B = 4.833\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; cp f g; xz -vv f g 2>&1; ls",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "f: 72 B / 6 B > 9.999\n"
                "g: 72 B / 6 B > 9.999\n"
                "f.xz\n"
                "g.xz\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; xz -vv /nonexistent 2>&1",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "xz: /nonexistent: No such file or directory\n"
            ),
            "",
            1,
        ),
        (
            "cd /d; printf 'hello\\n' > f.xz; xz -vv f.xz 2>&1",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "xz: f.xz: File already has '.xz' suffix, skipping\n"
            ),
            "",
            2,
        ),
    ],
)
async def test_xz_vv_describes_its_encoder_as_xz_does(
    line, stdout, stderr, code
):
    """xz 5.8.1 starts a compression at -vv with its filter chain, the threads
    a threaded encoder may use, the memory the encoder needs and the memory
    a decoder of its output will, once per run whatever its files do; -T1,
    lzma and raw run unthreaded, -T +1 threaded with one thread, and a
    decompression or test says none of it."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -l f.xz f.xz; "
                "echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "------------------------------------------------------"
                "-------------------------\n"
                "    2       2        144 B         12 B    ---  CRC64 "
                "  2 files\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz > f.xz; xz -lvv f.xz; echo rc=$?",
            (
                "f.xz (1/1)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   72 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check      "
                "CheckVal          Header  Flags        CompSize    "
                "MemUsage  Filters\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64      "
                "e0fdf694f19760a5      20  cu                 10       "
                "9 MiB  --lzma2=dict=8MiB\n"
                "  Memory needed:     9 MiB\n"
                "  Sizes in headers:  Yes\n"
                "  Minimum XZ Utils version: 5.0.0\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz > f.xz; xz -l < f.xz; echo rc=$?",
            "rc=1\n",
            "xz: --list does not support reading from standard input\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -l - < f.xz; "
                "echo rc=$?"
            ),
            "rc=1\n",
            "xz: --list does not support reading from standard input\n",
            0,
        ),
        (
            "cd /d; printf x > g; xz -l g; echo rc=$?",
            "rc=1\n",
            "xz: g: Too small to be a valid .xz file\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -l "
                "--format=lzma f.xz; echo rc=$?"
            ),
            "rc=1\n",
            (
                "xz: --list works only on .xz files (--format=xz or "
                "--format=auto)\n"
                "xz: Try 'lzmainfo' with .lzma files.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -l "
                "--format=raw f.xz; echo rc=$?"
            ),
            "rc=1\n",
            (
                "xz: --list works only on .xz files (--format=xz or "
                "--format=auto)\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz --robot -lvv "
                "f.xz; echo rc=$?"
            ),
            (
                "name\tf.xz\n"
                "file\t1\t1\t72\t6\t---\tCRC64\t0\n"
                "stream\t1\t1\t0\t0\t72\t6\t---\tCRC64\t0\n"
                "block\t1\t1\t1\t12\t0\t40\t6\t6.667\tCRC64\te0fdf694f19760a5\t20\t"
                "cu\t10\t8454776\t--lzma2=dict=8MiB\n"
                "summary\t8454776\tyes\t50000002\n"
                "totals\t1\t1\t72\t6\t---\tCRC64\t0\t1\t8454776\tyes\t50000002\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; cat f.xz f.xz > "
                "m.xz; xz -lv m.xz; echo rc=$?"
            ),
            (
                "m.xz (1/1)\n"
                "  Streams:           2\n"
                "  Blocks:            2\n"
                "  Compressed size:   144 B\n"
                "  Uncompressed size: 12 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "         2         1              72               6  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64\n"
                "         2         1              84               6  "
                "            40               6  6.667  CRC64\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf '' | xz > e.xz; xz -lv e.xz; echo rc=$?",
            (
                "e.xz (1/1)\n"
                "  Streams:           1\n"
                "  Blocks:            0\n"
                "  Compressed size:   32 B\n"
                "  Uncompressed size: 0 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         0               0               0  "
                "            32               0    ---  CRC64            0\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -C sha256 > s.xz; xz -l "
                "s.xz; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         96 B          6 B    ---  SHA-256 s.xz\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; head -c 40 f.xz "
                "> t.xz; xz -l t.xz; echo rc=$?"
            ),
            "rc=1\n",
            "xz: t.xz: Compressed data is corrupt\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; { cat f.xz; "
                "printf '\\0\\0\\0\\0'; } > p.xz; xz -lv p.xz; echo rc=$?"
            ),
            (
                "p.xz (1/1)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   76 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    4 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            4\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; { cat f.xz; "
                "printf '\\0\\0\\0'; } > q.xz; xz -l q.xz; echo rc=$?"
            ),
            "rc=1\n",
            "xz: q.xz: Compressed data is corrupt\n",
            0,
        ),
        (
            "cd /d; mkdir dd; xz -l dd; echo rc=$?",
            "rc=2\n",
            "xz: dd: Is a directory, skipping\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -l f.xz "
                "nofile f.xz; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "------------------------------------------------------"
                "-------------------------\n"
                "    2       2        144 B         12 B    ---  CRC64 "
                "  2 files\n"
                "rc=1\n"
            ),
            "xz: nofile: No such file or directory\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -lk f.xz; ls; "
                "echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "f.xz\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; head -c 100000 /dev/zero | xz -9 > z.xz; xz "
                "-lvv z.xz; echo rc=$?"
            ),
            (
                "z.xz (1/1)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   156 B\n"
                "  Uncompressed size: 97.7 KiB (100000 B)\n"
                "  Ratio:             0.002\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "           156          100000  0.002  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check      "
                "CheckVal          Header  Flags        CompSize    "
                "MemUsage  Filters\n"
                "         1         1              12               0  "
                "           120          100000  0.001  CRC64      "
                "f170e318a294c68f      20  cu                 91      "
                "65 MiB  --lzma2=dict=64MiB\n"
                "  Memory needed:     65 MiB\n"
                "  Sizes in headers:  Yes\n"
                "  Minimum XZ Utils version: 5.0.0\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; printf 'garbage' "
                ">> f.xz; xz -l f.xz; echo rc=$?"
            ),
            "rc=1\n",
            "xz: f.xz: Compressed data is corrupt\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -lv nofile "
                "f.xz; echo rc=$?"
            ),
            (
                "nofile (1/2)\n"
                "\n"
                "f.xz (2/2)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   72 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64\n"
                "rc=1\n"
            ),
            "xz: nofile: No such file or directory\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -lv f.xz - < "
                "f.xz; echo rc=$?"
            ),
            (
                "f.xz (1/2)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   72 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64\n"
                "\n"
                "(stdin) (2/2)\n"
                "rc=1\n"
            ),
            "xz: --list does not support reading from standard input\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; mkdir dd; xz -lQ "
                "dd f.xz; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "rc=0\n"
            ),
            "xz: dd: Is a directory, skipping\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; mkdir dd; xz -lq "
                "dd f.xz; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64   f.xz\n"
                "rc=2\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz > f.xz; lzma -l f.xz; echo rc=$?",
            "rc=1\n",
            (
                "lzma: --list works only on .xz files (--format=xz or "
                "--format=auto)\n"
                "lzma: Try 'lzmainfo' with .lzma files.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -lqq "
                "--format=raw f.xz; echo rc=$?"
            ),
            "rc=1\n",
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -lq "
                "--format=lzma f.xz; echo rc=$?"
            ),
            "rc=1\n",
            (
                "xz: --list works only on .xz files (--format=xz or "
                "--format=auto)\n"
                "xz: Try 'lzmainfo' with .lzma files.\n"
            ),
            0,
        ),
        (
            "cd /d; xz -lqq nofile; echo rc=$?",
            "rc=1\n",
            "",
            0,
        ),
        (
            "cd /d; xz --robot -lvv nofile; echo rc=$?",
            ("totals\t0\t0\t0\t0\t---\tNone\t0\t0\t0\tyes\t50000002\nrc=1\n"),
            "xz: nofile: No such file or directory\n",
            0,
        ),
        (
            (
                "cd /d; printf '%024d' 0 | tr 0 '\\0' > z24; xz -l z24; "
                "echo rc=$?"
            ),
            "rc=1\n",
            "xz: z24: File format not recognized\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; cp f.xz "
                "$'a\\tb.xz'; xz -l $'a\\tb.xz'; xz --robot -l "
                "$'a\\tb.xz'; xz -lv $'a\\tb.xz'; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64 "
                "  a?b.xz\n"
                "name\ta?b.xz\n"
                "file\t1\t1\t72\t6\t---\tCRC64\t0\n"
                "totals\t1\t1\t72\t6\t---\tCRC64\t0\t1\n"
                "a?b.xz (1/1)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   72 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz > f.xz; xz -lz f.xz; echo rc=$?",
            "rc=2\n",
            "xz: f.xz: File already has '.xz' suffix, skipping\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; ln -s f.xz l.xz; "
                "xz -l l.xz; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    1       1         72 B          6 B    ---  CRC64   l.xz\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz --robot -lv "
                "nofile f.xz; echo rc=$?"
            ),
            (
                "name\tf.xz\n"
                "file\t1\t1\t72\t6\t---\tCRC64\t0\n"
                "stream\t1\t1\t0\t0\t72\t6\t---\tCRC64\t0\n"
                "block\t1\t1\t1\t12\t0\t40\t6\t6.667\tCRC64\n"
                "totals\t1\t1\t72\t6\t---\tCRC64\t0\t1\n"
                "rc=1\n"
            ),
            "xz: nofile: No such file or directory\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz -C crc32 > c.xz; printf "
                "'hello\\n' | xz -C sha256 > s.xz; cat c.xz s.xz > "
                "cs.xz; xz -l cs.xz; xz -lvv cs.xz; echo rc=$?"
            ),
            (
                "Strms  Blocks   Compressed Uncompressed  Ratio  Check "
                "  Filename\n"
                "    2       2        164 B         12 B    ---  "
                "CRC32,SHA-256 cs.xz\n"
                "cs.xz (1/1)\n"
                "  Streams:           2\n"
                "  Blocks:            2\n"
                "  Compressed size:   164 B\n"
                "  Uncompressed size: 12 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC32, SHA-256\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            68               6    ---  CRC32            0\n"
                "         2         1              68               6  "
                "            96               6    ---  SHA-256          0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check      "
                "CheckVal                                              "
                "            Header  Flags        CompSize    MemUsage "
                " Filters\n"
                "         1         1              12               0  "
                "            36               6  6.000  CRC32      "
                "363a3020                                              "
                "                20  cu                 10       9 MiB "
                " --lzma2=dict=8MiB\n"
                "         2         1              80               6  "
                "            64               6    ---  SHA-256    "
                "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2"
                "e846f6be03      20  cu                 10       9 MiB "
                " --lzma2=dict=8MiB\n"
                "  Memory needed:     9 MiB\n"
                "  Sizes in headers:  Yes\n"
                "  Minimum XZ Utils version: 5.0.0\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz -lvv f.xz "
                "f.xz; echo rc=$?"
            ),
            (
                "f.xz (1/2)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   72 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check      "
                "CheckVal          Header  Flags        CompSize    "
                "MemUsage  Filters\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64      "
                "e0fdf694f19760a5      20  cu                 10       "
                "9 MiB  --lzma2=dict=8MiB\n"
                "  Memory needed:     9 MiB\n"
                "  Sizes in headers:  Yes\n"
                "  Minimum XZ Utils version: 5.0.0\n"
                "\n"
                "f.xz (2/2)\n"
                "  Streams:           1\n"
                "  Blocks:            1\n"
                "  Compressed size:   72 B\n"
                "  Uncompressed size: 6 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         1               0               0  "
                "            72               6    ---  CRC64            0\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check      "
                "CheckVal          Header  Flags        CompSize    "
                "MemUsage  Filters\n"
                "         1         1              12               0  "
                "            40               6  6.667  CRC64      "
                "e0fdf694f19760a5      20  cu                 10       "
                "9 MiB  --lzma2=dict=8MiB\n"
                "  Memory needed:     9 MiB\n"
                "  Sizes in headers:  Yes\n"
                "  Minimum XZ Utils version: 5.0.0\n"
                "\n"
                "Totals:\n"
                "  Number of files:   2\n"
                "  Streams:           2\n"
                "  Blocks:            2\n"
                "  Compressed size:   144 B\n"
                "  Uncompressed size: 12 B\n"
                "  Ratio:             ---\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    0 B\n"
                "  Memory needed:     9 MiB\n"
                "  Sizes in headers:  Yes\n"
                "  Minimum XZ Utils version: 5.0.0\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 1 300000 | xz -0 > a.xz; head -c 50000 "
                "a.xz > t.xz; xz -l t.xz; xz -lvv t.xz; echo rc=$?"
            ),
            ("t.xz (1/1)\nrc=1\n"),
            (
                "xz: t.xz: Compressed data is corrupt\n"
                "xz: t.xz: Compressed data is corrupt\n"
            ),
            0,
        ),
        (
            (
                "cd /d; seq 1 300000 | xz -0 > a.xz; { cat a.xz; head "
                "-c 8192 /dev/zero; cat a.xz; head -c 16384 /dev/zero; "
                "} > p.xz; xz -lv p.xz; echo rc=$?"
            ),
            (
                "p.xz (1/1)\n"
                "  Streams:           2\n"
                "  Blocks:            4\n"
                "  Compressed size:   172.2 KiB (176304 B)\n"
                "  Uncompressed size: 3884.6 KiB (3977790 B)\n"
                "  Ratio:             0.044\n"
                "  Check:             CRC64\n"
                "  Stream Padding:    24.0 KiB (24576 B)\n"
                "  Streams:\n"
                "    Stream    Blocks      CompOffset    UncompOffset  "
                "      CompSize      UncompSize  Ratio  Check      Padding\n"
                "         1         2               0               0  "
                "         75864         1988895  0.038  CRC64         8192\n"
                "         2         2           84056         1988895  "
                "         75864         1988895  0.038  CRC64        16384\n"
                "  Blocks:\n"
                "    Stream     Block      CompOffset    UncompOffset  "
                "     TotalSize      UncompSize  Ratio  Check\n"
                "         1         1              12               0  "
                "         40036         1048576  0.038  CRC64\n"
                "         1         2           40048         1048576  "
                "         35784          940319  0.038  CRC64\n"
                "         2         1           84068         1988895  "
                "         40036         1048576  0.038  CRC64\n"
                "         2         2          124104         3037471  "
                "         35784          940319  0.038  CRC64\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
    ],
)
async def test_xz_l_lists_streams_and_blocks_as_xz_does(
    line, stdout, stderr, code
):
    """xz 5.8.1 -l reads each file's streams from its end: the index of each,
    its padding and its header, then under -vv each block's header and
    check field; it prints a table, -v's summary and tables or --robot's
    tab-separated lines, and totals past one file or always under --robot.
    Under -v each operand gets a heading numbered among them all, failing
    ones too; standard input is refused, a directory skipped with a
    warning, a format other than xz or auto refused before any file, and
    names are shown with each byte that is not printable ASCII as ?."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "cd /d; xz -d $'a\\tb.xz'; echo rc=$?",
            "rc=1\n",
            "xz: a?b.xz: No such file or directory\n",
            0,
        ),
        (
            "cd /d; xz -d $'\\xc3\\xa9.xz'; echo rc=$?",
            "rc=1\n",
            "xz: ??.xz: No such file or directory\n",
            0,
        ),
        (
            "cd /d; printf 'hi\\n' > $'a\\tb'; xz -v $'a\\tb'; echo rc=$?",
            "rc=0\n",
            "a?b: 68 B / 3 B > 9.999\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hi\\n' > $'a\\tb'; xz $'a\\tb'; xz "
                "$'a\\tb'; echo rc=$?"
            ),
            "rc=1\n",
            "xz: a?b: No such file or directory\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hi\\n' > $'a\\tb.xz'; xz -d $'a\\tb.xz'; "
                "echo rc=$?"
            ),
            "rc=1\n",
            "xz: a?b.xz: File format not recognized\n",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; xz --robot -v f; echo rc=$?; ls",
            ("rc=1\nf\n"),
            (
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; xz --robot f; echo rc=$?; ls",
            ("rc=1\nf\n"),
            (
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz --robot -dv "
                "f.xz; echo rc=$?"
            ),
            "rc=1\n",
            (
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz --robot -tv "
                "f.xz; echo rc=$?"
            ),
            "rc=1\n",
            (
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; xz --robot -vv f; echo rc=$?",
            "rc=1\n",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | xz --robot -c | xz -d; echo rc=$?",
            "rc=1\n",
            (
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
                "xz: (stdin): File format not recognized\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | xz > f.xz; xz --robot -d "
                "nofile; echo rc=$?"
            ),
            "rc=1\n",
            (
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; xz --robot -vvvv f; echo rc=$?",
            "rc=1\n",
            (
                "xz: Filter chain: "
                "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,m"
                "f=bt4,depth=0\n"
                "xz: Using up to 1 threads.\n"
                "xz: 166 MiB of memory is required. The limiter is disabled.\n"
                "xz: Decompression will need 9 MiB of memory.\n"
                "xz: Compression and decompression with --robot are "
                "not supported yet.\n"
            ),
            0,
        ),
    ],
)
async def test_xz_masks_names_and_refuses_robot_outside_list(
    line, stdout, stderr, code
):
    """xz 5.8.1 shows a name with each byte that is not printable ASCII as ?
    in every line it prints, and refuses --robot outside --list after the
    lines a run starts with, before any file, exit 1."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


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
