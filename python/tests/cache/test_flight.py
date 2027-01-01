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
import threading
import weakref
from collections.abc import AsyncIterator

import pytest

from mirage.cache.flight import ReadAhead, StreamFlight
from mirage.io.constants import CHUNK_SIZE, SPOOL_MEMORY_LIMIT
from mirage.io.spool import ByteSpool


class _Source:
    """Yields each chunk once its gate opens; records whether it closed."""

    def __init__(self, *chunks: bytes) -> None:
        self.chunks = chunks
        self.gates = [asyncio.Event() for _ in chunks]
        self.closed = False

    async def pull(self) -> AsyncIterator[bytes]:
        try:
            for gate, chunk in zip(self.gates, self.chunks):
                await gate.wait()
                yield chunk
        finally:
            self.closed = True


def _flight(
    source: _Source, budget: int = 1024
) -> tuple[StreamFlight, list[bytes], list[int]]:
    kept: list[bytes] = []
    left: list[int] = []

    async def keep(data: bytes) -> None:
        kept.append(data)

    flight = StreamFlight(
        source.pull(), [], 0, 0, budget, keep, lambda: left.append(1)
    )
    return flight, kept, left


async def _drain(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


@pytest.mark.asyncio
async def test_a_late_reader_replays_what_is_buffered_and_the_file_is_kept() -> (
    None
):
    block = b"a" * CHUNK_SIZE
    source = _Source(b"", block, b"b")
    flight, kept, left = _flight(source, budget=CHUNK_SIZE + 1)
    first = flight.reader()
    source.gates[0].set()
    assert await anext(first) == b""
    source.gates[1].set()
    assert await anext(first) == block
    late = asyncio.create_task(_drain(flight.reader()))
    source.gates[2].set()
    assert await anext(first) == b"b"
    assert await _drain(first) == b""
    assert await late == block + b"b"
    assert flight._prefix.closed
    assert kept == [block + b"b"]
    assert left
    assert not flight.joinable


@pytest.mark.asyncio
async def test_past_the_budget_it_takes_no_reader_and_keeps_nothing() -> None:
    chunks = [bytes([c]) * (SPOOL_MEMORY_LIMIT // 2 + 1) for c in b"abcdefgh"]
    source = _Source(*chunks)
    flight, kept, left = _flight(source, budget=SPOOL_MEMORY_LIMIT)
    fast, slow = flight.reader(), flight.reader()
    for gate in source.gates:
        gate.set()
    assert await _drain(fast) == b"".join(chunks)
    spools = [spool for _, spool in flight._replay]
    assert 0 < len(spools) <= 2
    assert any(spool.size > spool.memory_limit for spool in spools)
    assert await _drain(slow) == b"".join(chunks)
    assert all(spool.closed for spool in spools)
    assert kept == []
    assert left
    assert not flight.joinable


@pytest.mark.asyncio
async def test_replay_retires_segments_while_both_readers_advance() -> None:
    size = SPOOL_MEMORY_LIMIT + 1
    chunks = [bytes([c]) * size for c in b"abcdef"]
    source = _Source(*chunks)
    flight, _, _ = _flight(source, budget=0)
    fast, slow = flight.reader(), flight.reader()
    received = bytearray()
    for i, chunk in enumerate(chunks):
        retired = flight._replay[0][1] if i >= 3 else None
        source.gates[i].set()
        assert await anext(fast) == chunk
        if retired is not None:
            assert retired.closed and not source.closed
        assert sum(s.size for _, s in flight._replay) <= 2 * size
        while len(received) < (i - 1) * size:
            received.extend(await anext(slow))
    assert await _drain(fast) == b""
    received.extend(await _drain(slow))
    assert received == b"".join(chunks)


@pytest.mark.asyncio
@pytest.mark.parametrize("reading", [False, True], ids=["write", "read"])
async def test_last_reader_cancellation_does_not_wait_for_replay_io(
    monkeypatch: pytest.MonkeyPatch, reading: bool
) -> None:
    loop = asyncio.get_running_loop()
    started, resume = asyncio.Event(), threading.Event()
    read_bytes, write_bytes = ByteSpool._read, ByteSpool._write

    def block() -> None:
        loop.call_soon_threadsafe(started.set)
        assert resume.wait(10)

    def blocked_read(spool: ByteSpool, offset: int, size: int) -> bytes:
        block()
        return read_bytes(spool, offset, size)

    def blocked_write(
        spool: ByteSpool, data: bytes | bytearray, offset: int
    ) -> None:
        block()
        write_bytes(spool, data, offset)

    if reading:
        monkeypatch.setattr(ByteSpool, "_read", blocked_read)
    else:
        monkeypatch.setattr(ByteSpool, "_write", blocked_write)
    source = _Source(b"a" * (SPOOL_MEMORY_LIMIT + 1), b"b")
    flight, _, _ = _flight(source, budget=0)
    fast, slow = flight.reader(), flight.reader()
    for gate in source.gates:
        gate.set()
    await anext(fast)
    if reading:
        await anext(fast)
    read = asyncio.create_task(anext(slow if reading else fast))
    try:
        async with asyncio.timeout(5):
            await started.wait()
        spool = flight._replay[0][1]
        assert spool.read_nowait(0, 1) is None
        await (fast if reading else slow).aclose()
        read.cancel()
        done, _ = await asyncio.wait([read], timeout=2)
        assert read in done and read.cancelled()
        assert not flight._at and not spool.closed
    finally:
        resume.set()
        await fast.aclose()
        await slow.aclose()
        await asyncio.wait([flight._pump, read])
    assert source.closed and spool.closed
    assert not flight._retiring


@pytest.mark.asyncio
async def test_a_closed_reader_releases_the_flight_even_before_a_pull() -> (
    None
):
    source = _Source(b"ab", b"cd")
    flight, kept, _ = _flight(source)
    first, idle = flight.reader(), flight.reader()
    await idle.aclose()
    for gate in source.gates:
        gate.set()
    assert await _drain(first) == b"abcd"
    assert kept == [b"abcd"]
    ref = weakref.ref(flight)
    del flight
    gc.collect()
    assert ref() is None
    assert await anext(first, None) is None
    assert await anext(idle, None) is None


@pytest.mark.asyncio
async def test_the_last_reader_leaving_closes_the_source_and_keeps_nothing() -> (
    None
):
    source = _Source(b"a", b"b")
    flight, kept, left = _flight(source)
    stream = flight.reader()
    source.gates[0].set()
    assert await anext(stream) == b"a"
    await stream.aclose()
    assert source.closed
    assert kept == []
    assert left
    assert not flight.joinable


def test_what_is_read_ahead_is_held_until_it_is_read():
    ahead = ReadAhead()
    ahead.hold("/a", b"a", "token", 1)
    assert ahead.holds("/a", 1)
    assert not ahead.holds("/a", 2)
    assert not ahead.holds("/b", 1)
    assert ahead.take("/a", 1) == (b"a", "token")
    assert ahead.take("/a", 1) is None
    ahead.hold("/a", b"a", None, 1)
    assert ahead.take("/a", 2) is None
    half = bytes(1 << 19)
    for key in ("/a", "/b", "/b", "/c"):
        ahead.hold(key, half, None, 2)
    assert [ahead.holds(key, 2) for key in ("/a", "/b", "/c")] == [
        False,
        True,
        True,
    ]
    ahead.hold("/d", bytes((1 << 20) + 1), None, 2)
    assert not any(ahead.holds(key, 2) for key in ("/b", "/c", "/d"))
