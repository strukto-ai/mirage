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
from collections.abc import AsyncIterator

import pytest

from mirage.cache.flight import StreamFlight
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.spool import MEMORY_LIMIT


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
    assert kept == [block + b"b"]
    assert left
    assert not flight.joinable


@pytest.mark.asyncio
async def test_past_the_budget_it_takes_no_reader_and_keeps_nothing() -> None:
    chunks = [bytes([c]) * (MEMORY_LIMIT // 2 + 1) for c in b"abcdefgh"]
    source = _Source(*chunks)
    flight, kept, left = _flight(source, budget=MEMORY_LIMIT)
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
