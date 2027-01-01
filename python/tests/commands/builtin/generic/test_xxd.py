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

from mirage.commands.builtin.generic.xxd import (
    XxdFlags,
    XxdSeek,
    parse_flags,
    xxd_generic,
)
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import materialize
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM

DATA = b"defgh"
F = PathSpec(virtual="/f", directory="/", vfs_path="f", raw_path="/f")


def _flags(flags: dict[str, FlagValue]) -> XxdFlags:
    parsed = parse_flags(flags)
    assert isinstance(parsed, XxdFlags)
    return parsed


def parse_seek(raw: str) -> XxdSeek:
    return _flags({"s": raw}).seek


@pytest.mark.parametrize(
    "raw,seek",
    [
        ("2", XxdSeek(2)),
        ("+2", XxdSeek(2, relative=True)),
        ("-2", XxdSeek(2, back=True)),
        ("+-2", XxdSeek(2, relative=True, back=True)),
    ],
)
def test_parse_seek_reads_the_signs(raw, seek):
    assert parse_seek(raw) == seek


async def _stream(path):
    yield DATA


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "seek,limit,out",
    [
        (
            "2",
            None,
            "00000002: 6667 68                                  fgh\n",
        ),
        ("-2", 1, "00000003: 67                                       g\n"),
        ("10", None, ""),
        ("1", 0, ""),
        (
            "0",
            None,
            "00000000: 6465 6667 68                             defgh\n",
        ),
    ],
)
async def test_a_dump_starts_its_addresses_at_the_seek(seek, limit, out):
    stdout, io = await xxd_generic(
        XxdFlags(seek=parse_seek(seek), limit=limit),
        [F],
        Context(),
        _stream,
    )
    assert (await materialize(stdout)).decode() == out
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("seek", ["-10", "+-2"])
async def test_a_seek_before_the_start_cannot_seek(seek):
    stdout, io = await xxd_generic(
        XxdFlags(seek=parse_seek(seek)), [F], Context(), _stream
    )
    assert (stdout, io.exit_code, io.stderr) == (
        None,
        4,
        b"xxd: Sorry, cannot seek.\n",
    )


async def _empty(path):
    yield b""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "seek,code,out",
    [
        ("2", 0, "00000002: 6667 68                                  fgh\n"),
        ("-2", 4, ""),
        ("10", 4, ""),
    ],
)
async def test_stdin_is_read_off_and_cannot_seek_back(seek, code, out):
    stdout, io = await xxd_generic(
        XxdFlags(seek=parse_seek(seek)), [], Context(stdin=DATA), _empty
    )
    got = b"" if stdout is None else await materialize(stdout)
    assert (got.decode(), io.exit_code) == (out, code)


@pytest.mark.parametrize(
    "raw,limit", [(None, None), ("2", 2), ("0", 0), ("x", 0), ("-1", None)]
)
def test_parse_limit_reads_no_limit_for_a_negative_count(raw, limit):
    assert _flags({} if raw is None else {"args_l": raw}).limit == limit


@pytest.mark.asyncio
async def test_a_direct_call_takes_integer_counts():
    flags: dict[str, FlagValue] = {"c": 4, "g": 1}
    stdout, io = await xxd_generic(
        _flags(flags), [F], Context(flags=flags), _stream
    )
    assert (await materialize(stdout)).decode() == (
        "00000000: 64 65 66 67  defg\n00000004: 68           h\n"
    )
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_reverse_patches_a_file_larger_than_the_memory_budget():
    size = 34 << 20
    written = 0
    last = b""
    target = PathSpec.from_str_path("/large")

    async def read(path):
        if path.virtual == F.virtual:
            yield f"00000000: 6162\n{size - 1:08x}: 7a\n".encode()
        else:
            for _ in range(size // 16384):
                yield b"x" * 16384

    async def write(path, source):
        nonlocal written, last
        assert path == target
        assert not isinstance(source, bytes)
        async for part in source:
            if not written:
                assert part.startswith(b"abxx")
            written += len(part)
            last = part[-1:]

    async def run():
        _, io = await xxd_generic(
            _flags({"r": True}),
            [F, target],
            Context(flags={"r": True}),
            read,
            write,
        )
        assert io.exit_code == 0

    await run_with_memory(MemoryBudget(32 << 20, lambda: 0), run())
    assert written == size
    assert last == b"z"


def test_xxd_u(env):
    data = b"\xab\xcd"
    result = env.run("xxd -u", stdin=data)
    assert "AB" in result or "CD" in result


def test_xxd_r(env):
    data = b"hello"
    hex_out = env.run("xxd -p", stdin=data)
    restored = env.run("xxd -r -p", stdin=hex_out.encode())
    assert "hello" in restored


def test_xxd_p(env):
    data = b"AB"
    result = env.run("xxd -p", stdin=data)
    assert "4142" in result or "4142" in result.lower()


def test_xxd_l(env):
    data = b"hello world"
    result = env.run("xxd -l 5", stdin=data)
    assert "worl" not in result


def test_xxd_g(env):
    data = b"ABCD"
    result = env.run("xxd -g 4", stdin=data)
    assert len(result.strip()) > 0


def test_xxd_c(env):
    data = b"hello world"
    result = env.run("xxd -c 4", stdin=data)
    lines = result.strip().splitlines()
    assert len(lines) >= 2


def test_xxd_s(env):
    data = b"hello world"
    result = env.run("xxd -s 5", stdin=data)
    assert "6865" not in result.lower()


GNU_XXD = [
    (
        "printf 'hello world\\n' > f; xxd f",
        "00000000: 6865 6c6c 6f20 776f 726c 640a            hello world.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -p f",
        "68656c6c6f20776f726c640a\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -c 4 f",
        "00000000: 6865 6c6c  hell\n"
        "00000004: 6f20 776f  o wo\n"
        "00000008: 726c 640a  rld.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -g 1 f",
        "00000000: 68 65 6c 6c 6f 20 77 6f 72 6c 64 0a              hello world.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -l 5 f",
        "00000000: 6865 6c6c 6f                             hello\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -s 6 f",
        "00000006: 776f 726c 640a                           world.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -u f",
        "00000000: 6865 6C6C 6F20 776F 726C 640A            hello world.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -b -l 2 f",
        "00000000: 01101000 01100101                                      he\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -i f",
        "unsigned char f[] = {\n"
        "  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a\n"
        "};\n"
        "unsigned int f_len = 12;\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -p f | xxd -r -p",
        "hello world\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd f | xxd -r",
        "hello world\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -e f",
        "00000000: 6c6c6568 6f77206f 0a646c72           hello world.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -o 16 -l 4 f",
        "00000010: 6865 6c6c                                hell\n",
        "",
        0,
    ),
    (
        "xxd nope; echo rc=$?",
        "rc=2\n",
        "xxd: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'hello\\n' | xxd",
        "00000000: 6865 6c6c 6f0a                           hello.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -C -i f",
        "unsigned char F[] = {\n"
        "  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a\n"
        "};\n"
        "unsigned int F_LEN = 12;\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -n arr -i f",
        "unsigned char arr[] = {\n"
        "  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a\n"
        "};\n"
        "unsigned int arr_len = 12;\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -d -l 4 f",
        "00000000: 6865 6c6c                                hell\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -s -3 f",
        "00000009: 6c64 0a                                  ld.\n",
        "",
        0,
    ),
    (
        "printf 'hello world\\n' > f; xxd -c 0 f",
        "00000000: 6865 6c6c 6f20 776f 726c 640a            hello world.\n",
        "",
        0,
    ),
    (
        "xxd -r nope; echo rc=$?",
        "rc=2\n",
        "xxd: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'abc' > f; xxd -l 0 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -c 2 -g 2 f",
        "00000000: 6162  ab\n00000002: 63    c\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -c 300 f; echo rc=$?",
        "rc=1\n",
        "xxd: invalid number of columns (max. 256).\n",
        0,
    ),
    (
        "printf 'abc' > f; xxd -g 0 f",
        "00000000: 616263                            abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -g 9 f",
        "00000000: 616263                             abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -b -c 2 f",
        "00000000: 01100001 01100010  ab\n00000002: 01100011           c\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -e -g 2 f",
        "00000000: 6261   63                                abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -e -g 3 f; echo rc=$?",
        "rc=1\n",
        "xxd: number of octets per group must be a power of 2 with -e.\n",
        0,
    ),
    (
        "printf 'abc' > f; xxd -i -c 2 f",
        "unsigned char f[] = {\n"
        "  0x61, 0x62,\n"
        "  0x63\n"
        "};\n"
        "unsigned int f_len = 3;\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -i < f",
        "  0x61, 0x62, 0x63\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -p -c 2 f",
        "6162\n63\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -ps f",
        "616263\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -plain f",
        "616263\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -s 1 -l 1 f",
        "00000001: 62                                       b\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -s x f; echo rc=$?",
        "00000000: 6162 63                                  abc\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -o -1 f",
        "ffffffffffffffff: 6162 63                                  abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -o 0x10 f",
        "00000010: 6162 63                                  abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -d f",
        "00000000: 6162 63                                  abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd f out; cat out",
        "00000000: 6162 63                                  abc\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -p f | xxd -r -p > g; cat g",
        "abc",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd f | xxd -r - g; cat g",
        "abc",
        "",
        0,
    ),
    (
        "printf '00000010: 6162 63  abc\\n' | xxd -r -s -16 > g; "
        "od -c g | head -1",
        "0000000   a   b   c\n",
        "",
        0,
    ),
    (
        "printf '6162\\n63\\n' | xxd -r -p",
        "abc",
        "",
        0,
    ),
    (
        "printf 'zz\\n' | xxd -r -p | od -c | head -1",
        "0000000\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -u -p f",
        "616263\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; xxd -bogus f; echo rc=$?",
        "00000000: 01100001 01100010 01100011                             abc\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; xxd d; echo rc=$?",
        "rc=2\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "mkdir -p /ghost; xxd /ghost; echo rc=$?",
        "rc=2\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "mkdir -p /data/rfdir; xxd /data/rfdir; echo rc=$?",
        "rc=2\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "printf 'hi\\n' > /data/xxd_od_in; "
        "mkdir /data/xxd_od; "
        "xxd /data/xxd_od_in /data/xxd_od; "
        "echo rc=$?",
        "rc=3\n",
        "xxd: /data/xxd_od: Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf 'abc' > f; xxd d out; echo rc=$?",
        "rc=2\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "mkdir d; xxd -p d; echo rc=$?",
        "rc=2\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "mkdir d; xxd d out; echo rc=$?; ls; wc -c < out",
        "rc=2\nd\nout\n0\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf zz > out; xxd d out; echo rc=$?; wc -c < out",
        "rc=2\n0\n",
        "xxd: Is a directory\n",
        0,
    ),
    (
        "printf ab > f; xxd f f; echo rc=$?; wc -c < f",
        "rc=0\n0\n",
        "",
        0,
    ),
    (
        "mkdir d; xxd -r d out; echo rc=$?; ls; wc -c < out",
        "rc=0\nd\nout\n0\n",
        "",
        0,
    ),
    (
        "mkdir d; printf zz > out; xxd -r d out; echo rc=$?; cat out",
        "rc=0\nzz",
        "",
        0,
    ),
    (
        "mkdir d; xxd -r -p d out; echo rc=$?; ls",
        "rc=0\nd\nout\n",
        "",
        0,
    ),
    (
        "mkdir d; xxd -r -s 3 d out; echo rc=$?; wc -c < out",
        "rc=0\n0\n",
        "",
        0,
    ),
    (
        "mkdir d; xxd -r d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; xxd -r d -; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf abcdefgh > a; xxd -b -i a; xxd -u -s 2 a; xxd -b -c 4 a",
        "unsigned char a[] = {\n  0b01100001, 0b01100010, 0b01100011, "
        "0b01100100, 0b01100101, 0b01100110,\n  0b01100111, 0b01101000\n};\n"
        "unsigned int a_len = 8;\n00000002: 6364 6566 6768                   "
        "        cdefgh\n00000000: 01100001 01100010 01100011 01100100  "
        "abcd\n00000004: 01100101 01100110 01100111 01101000  efgh\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_XXD)
async def test_xxd_answers_as_xxd_does(line, stdout, stderr, status):
    # Outputs from xxd 2024-12-07 (vim) (debian:stable-slim), each line in a
    # fresh directory.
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


GNU_XXD_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; xxd f; echo rc=$?",
        "rc=2\n",
        "xxd: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; xxd -r f; echo rc=$?",
        "rc=2\n",
        "xxd: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; xxd -b f; echo rc=$?",
        "rc=2\n",
        "xxd: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; xxd -i f; echo rc=$?",
        "rc=2\n",
        "xxd: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; xxd f out; echo rc=$?",
        "rc=2\n",
        "xxd: f: Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/d/o", "EACCES"),
            ("create", "/d/o", "EACCES"),
        ],
        "mkdir d; printf 'a\\n' > f; xxd f d/o; echo rc=$?",
        "rc=3\n",
        "xxd: d/o: Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/d/o", "EACCES"),
            ("create", "/d/o", "EACCES"),
        ],
        "mkdir d; printf '00000000: 61\\n' > f; xxd -r f d/o; echo rc=$?",
        "rc=3\n",
        "xxd: d/o: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_XXD_REFUSALS
)
async def test_xxd_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from xxd 2024-12-07 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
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
