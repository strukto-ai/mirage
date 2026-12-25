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

import asyncio
import gc
import weakref
from collections.abc import AsyncIterator, Buffer
from contextvars import ContextVar
from typing import SupportsIndex

import pytest

from mirage.commands.builtin.utils.limit import (
    guard_io,
    guard_output,
    run_with_timeout,
)
from mirage.errors.types import CommandTimeoutError
from mirage.io.types import IOResult, materialize
from mirage.shell.console import Channel
from mirage.shell.console.utils import interleaved
from mirage.types import Limit, OnExceed

_TEN = b"".join(f"line{i}\n".encode() for i in range(10))


async def _stream(data: bytes) -> AsyncIterator[bytes]:
    for i in range(0, len(data), 7):
        yield data[i : i + 7]


async def _const(value):
    return value


class _Record:
    pass


def _noop() -> None:
    pass


class _Scanned(bytes):
    """A chunk that keeps how it was scanned for line ends."""

    scans: list[str]

    def count(
        self,
        sub: Buffer | SupportsIndex,
        start: SupportsIndex | None = None,
        end: SupportsIndex | None = None,
        /,
    ) -> int:
        self.scans.append("count")
        return super().count(sub, start, end)

    def find(
        self,
        sub: Buffer | SupportsIndex,
        start: SupportsIndex | None = None,
        end: SupportsIndex | None = None,
        /,
    ) -> int:
        self.scans.append("find")
        return super().find(sub, start, end)


@pytest.mark.asyncio
async def test_no_limit_passthrough():
    out, err, code = await guard_output(_TEN, None, 0, None)
    assert out == _TEN and code == 0 and err is None


@pytest.mark.asyncio
async def test_under_limit_not_truncated():
    sg = Limit(max_lines=100)
    out, err, _ = await guard_output(_TEN, None, 0, sg)
    assert out == _TEN and err is None


@pytest.mark.asyncio
async def test_truncate_by_lines():
    sg = Limit(max_lines=3)
    out, err, code = await guard_output(_TEN, None, 0, sg)
    assert out == b"line0\nline1\nline2\n"
    assert code == 0
    assert b"truncated" in (await materialize(err))


@pytest.mark.asyncio
async def test_error_by_lines_prints_nothing_and_exits_1():
    sg = Limit(max_lines=3, on_exceed=OnExceed.ERROR)
    out, err, code = await guard_output(_TEN, None, 0, sg)
    assert out == b""
    assert code == 1
    assert b"truncated" in (await materialize(err))


@pytest.mark.asyncio
async def test_truncate_by_bytes():
    sg = Limit(max_bytes=10)
    out, err, _ = await guard_output(_TEN, None, 0, sg)
    assert out == _TEN[:10]
    assert b"truncated" in (await materialize(err))


@pytest.mark.asyncio
async def test_streaming_input_truncates_and_stops_early():
    sg = Limit(max_lines=2)
    out, err, _ = await guard_output(_stream(_TEN), None, 0, sg)
    assert out == b"line0\nline1\n"
    assert b"truncated" in (await materialize(err))


@pytest.mark.asyncio
@pytest.mark.parametrize("on_exceed", list(OnExceed))
@pytest.mark.parametrize("streamed", [False, True])
async def test_the_notice_follows_what_the_command_says_as_it_ends(
    on_exceed, streamed
):
    io = IOResult()

    async def source():
        denied = b"grep: x: Permission denied\n"
        try:
            yield _TEN
        finally:
            if streamed:
                io.stderr = _stream(denied)
            else:
                io.add_stderr(denied)

    limit = Limit(max_lines=1, on_exceed=on_exceed)
    pairs = interleaved(guard_io(source(), io, limit, "grep"), io)
    said = [data async for channel, data in pairs if channel is Channel.STDERR]
    assert said[0] == b"grep: x: Permission denied\n"
    assert said[1].startswith(b"grep: output truncated")
    assert len(said) == 2 and not io.stderr


@pytest.mark.asyncio
async def test_run_with_timeout_returns_result_when_under_budget():
    assert await run_with_timeout(_const(42), 1.0, "sleep") == 42


@pytest.mark.asyncio
async def test_a_deadline_keeps_nothing_of_its_call_once_it_returned():
    # The deadline's timers stay on the loop, cancelled, until their
    # time; holding the context they were made in, they would keep what
    # a line bound in it alive that long.
    held: ContextVar[_Record] = ContextVar("held")
    record = _Record()
    gone = weakref.ref(record)
    token = held.set(record)
    try:
        assert await run_with_timeout(_const(1), 600, "line", None, _noop) == 1
    finally:
        held.reset(token)
    del record
    gc.collect()
    assert gone() is None


@pytest.mark.asyncio
async def test_a_passed_deadline_tells_its_caller_in_its_context():
    held: ContextVar[str] = ContextVar("held")
    told: list[str] = []
    held.set("line")
    with pytest.raises(CommandTimeoutError):
        await run_with_timeout(
            asyncio.Event().wait(),
            0.01,
            "line",
            None,
            lambda: told.append(held.get("none")),
        )
    assert told == ["line"]


@pytest.mark.asyncio
async def test_run_with_timeout_no_timeout_when_seconds_falsy():
    assert await run_with_timeout(_const(7), None, "sleep") == 7


@pytest.mark.asyncio
@pytest.mark.parametrize("chunk_size", [1, 2, 20])
@pytest.mark.parametrize(
    "data,limit,expected,truncated",
    [
        (b"a\nb\n", Limit(max_lines=2), b"a\nb\n", False),
        (b"a\nb\nc\nd\n", Limit(max_lines=2, max_bytes=7), b"a\nb\n", True),
        (b"abc", Limit(max_lines=0), b"", True),
        (b"abc", Limit(max_bytes=0), b"", True),
        (b"abc", Limit(max_bytes=3), b"abc", False),
        (b"a\nb", Limit(max_lines=1), b"a\n", True),
        (b"a\nb\nc\nd\n", Limit(max_lines=3, max_bytes=5), b"a\nb\nc", True),
        (b"x\n" * 1000, Limit(max_lines=999), b"x\n" * 999, True),
    ],
)
async def test_bounds_are_independent_of_chunks(
    chunk_size, data, limit, expected, truncated
):
    async def source():
        for at in range(0, len(data), chunk_size):
            yield data[at : at + chunk_size]

    result, err, _ = await guard_output(source(), None, 0, limit)
    assert result == expected
    assert (b"truncated" in await materialize(err)) is truncated


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "lines, max_lines, expected, scans",
    [
        (100_000, 1, b"x\n", ["find"]),
        (100_000, 3, b"x\n" * 3, ["find"] * 3),
        (1000, 10**6, b"x\n" * 1000, ["count"]),
        (1000, 999, b"x\n" * 999, ["count"] + ["find"] * 999),
    ],
)
async def test_a_line_limit_reads_a_chunk_no_further_than_it_keeps(
    lines, max_lines, expected, scans
):
    # A short limit over a long chunk finds its lines one at a time and
    # never counts the chunk; a long limit counts it first, and finds
    # line by line only in the chunk the limit falls in.
    chunk = _Scanned(b"x\n" * lines)
    chunk.scans = []

    async def source():
        yield chunk

    result, _, _ = await guard_output(
        source(), None, 0, Limit(max_lines=max_lines)
    )
    assert result == expected
    assert chunk.scans == scans


@pytest.mark.asyncio
async def test_limit_closes_its_source_when_output_is_cut():
    closed = False

    async def source():
        nonlocal closed
        try:
            yield b"a\nb\nc\n"
            pytest.fail("a capped reader must not request another chunk")
        finally:
            closed = True

    result, _, _ = await guard_output(source(), None, 0, Limit(max_lines=1))
    assert result == b"a\n"
    assert closed


async def _connection_timeout():
    raise TimeoutError("connect failed")


@pytest.mark.asyncio
async def test_an_inner_timeout_keeps_its_own_reason():
    with pytest.raises(TimeoutError, match="connect failed"):
        await run_with_timeout(_connection_timeout(), 1, "ssh")


@pytest.mark.asyncio
async def test_run_with_timeout_closes_the_producer_its_call_reads():
    closed = asyncio.Event()

    async def follow():
        try:
            await asyncio.Event().wait()
            yield b"x"
        finally:
            closed.set()

    with pytest.raises(CommandTimeoutError, match="line: timed out"):
        await run_with_timeout(materialize(follow()), 0.05, "line")
    assert closed.is_set()
