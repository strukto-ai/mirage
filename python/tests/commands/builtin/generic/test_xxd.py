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
from mirage.commands.config import Context
from mirage.commands.spec.types import FlagValue
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import materialize
from mirage.types import PathSpec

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
        [],
        Context(),
        _stream,
    )
    assert (await materialize(stdout)).decode() == out
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("seek", ["-10", "+-2"])
async def test_a_seek_before_the_start_cannot_seek(seek):
    stdout, io = await xxd_generic(
        XxdFlags(seek=parse_seek(seek)), [F], [], Context(), _stream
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
        XxdFlags(seek=parse_seek(seek)), [], [], Context(stdin=DATA), _empty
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
        _flags(flags), [F], [], Context(flags=flags), _stream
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
            [],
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
