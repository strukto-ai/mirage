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

import pytest

from mirage.io.async_line_iterator import SharedInput
from mirage.io.stream import (
    OutputStream,
    SharedStdin,
    async_chain,
    close_quietly,
    counted,
    discard_streams,
    drain,
    ensure_stream,
    feed,
    rechunk,
    slice_stream,
)
from mirage.io.yield_budget import YIELD_CALLS


async def _make_stream(*items):
    for item in items:
        yield item


@pytest.mark.asyncio
async def test_byte_window_closes_a_custom_iterator_once():
    class Source:
        pulls = 0
        closes = 0

        def __aiter__(self):
            return self

        async def __anext__(self):
            self.pulls += 1
            return b"abc"

        async def aclose(self):
            self.closes += 1

    source = Source()
    window = slice_stream(source, 1, 1)
    assert [chunk async for chunk in window] == [b"b"]
    await window.aclose()
    assert (source.pulls, source.closes) == (1, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("part", [b"", b"x"])
async def test_byte_window_yields_while_skipping_ready_chunks(part):
    turned = asyncio.Event()

    async def source():
        asyncio.get_running_loop().call_soon(turned.set)
        for _ in range(YIELD_CALLS):
            yield part
        assert turned.is_set()
        yield b"ab"
        pytest.fail("read past the requested window")

    window = slice_stream(source(), len(part) * YIELD_CALLS, 1)
    assert [chunk async for chunk in window] == [b"a"]


def test_drain_consumes_without_accumulating():
    async def run():
        stream = _make_stream(b"hello", b"world")
        await drain(stream)

    asyncio.run(run())


def test_drain_none():
    async def run():
        await drain(None)

    asyncio.run(run())


def test_drain_bytes():
    async def run():
        await drain(b"hello")

    asyncio.run(run())


def test_async_chain_two_streams():
    async def run():
        a = _make_stream(b"hello ")
        b = _make_stream(b"world")
        chunks = []
        async for chunk in async_chain([a, b]):
            chunks.append(chunk)
        assert b"".join(chunks) == b"hello world"

    asyncio.run(run())


def test_async_chain_with_none():
    async def run():
        a = None
        b = _make_stream(b"world")
        chunks = []
        async for chunk in async_chain([a, b]):
            chunks.append(chunk)
        assert b"".join(chunks) == b"world"

    asyncio.run(run())


def test_async_chain_with_bytes():
    async def run():
        a = b"hello "
        b = b"world"
        chunks = []
        async for chunk in async_chain([a, b]):
            chunks.append(chunk)
        assert b"".join(chunks) == b"hello world"

    asyncio.run(run())


def test_async_chain_closes_the_stream_it_leaves():
    closed: list[str] = []

    async def producer():
        try:
            yield b"a"
            yield b"b"
        finally:
            closed.append("done")

    async def run():
        chain = async_chain([producer()])
        assert await anext(chain) == b"a"
        await chain.aclose()
        assert closed == ["done"]

    asyncio.run(run())


def test_async_chain_is_as_steady_as_its_parts():
    async def close():
        pass

    async def run():
        steady = OutputStream(_make_stream(b"a"), close, steady=True)
        assert async_chain([None, b"x", steady]).steady
        assert not async_chain([steady, _make_stream(b"b")]).steady

    asyncio.run(run())


def test_async_chain_empty():
    async def run():
        chunks = []
        async for chunk in async_chain([None, None]):
            chunks.append(chunk)
        assert chunks == []

    asyncio.run(run())


def test_close_quietly_fires_finally():
    """Explicit aclose runs the producer's finally promptly."""
    from mirage.io.stream import close_quietly

    closed = []

    async def producer():
        try:
            for i in range(100):
                yield f"chunk{i}\n".encode()
        finally:
            closed.append("done")

    async def _run():
        p = producer()
        async for _ in p:
            break
        assert closed == [], "finally fires only on close"
        await close_quietly(p)
        assert closed == ["done"], "finally fires after explicit close"

    asyncio.run(_run())


def test_close_quietly_safe_on_bytes_and_none():
    """close_quietly is harmless on non-iterator inputs."""
    from mirage.io.stream import close_quietly

    async def _run():
        await close_quietly(None)
        await close_quietly(b"some bytes")

    asyncio.run(_run())


def test_close_quietly_swallows_exceptions():
    """A broken aclose impl shouldn't propagate."""
    from mirage.io.stream import close_quietly

    class Bad:
        async def aclose(self):
            raise RuntimeError("boom")

    async def _run():
        await close_quietly(Bad())  # should not raise

    asyncio.run(_run())


@pytest.mark.asyncio
async def test_a_shared_input_outlives_a_close_and_not_a_discard():
    closed = False

    async def source():
        nonlocal closed
        try:
            yield b"a\n"
            yield b"b\n"
            yield b"c\n"
        finally:
            closed = True

    shared = SharedInput(source())
    assert await shared.lines.readline() == b"a"
    await close_quietly(shared)
    assert await shared.lines.readline() == b"b"
    await discard_streams(shared)
    assert closed
    assert await shared.lines.readline() is None


@pytest.mark.asyncio
async def test_shared_stdin_keeps_what_a_reader_gave_back_and_serializes_readers():
    pulls = []

    async def source():
        for chunk in [b"", b"abc", b"", b"def"]:
            await asyncio.sleep(0)
            pulls.append(chunk)
            yield chunk

    shared = SharedStdin(source())
    assert not pulls
    first = aiter(shared)
    assert await anext(first) == b"abc"
    shared.lines.unread(b"bc")
    second = aiter(shared)
    results = await asyncio.gather(anext(second), anext(second))
    assert b"".join(results) == b"bcdef"
    with pytest.raises(StopAsyncIteration):
        await anext(first)
    with pytest.raises(StopAsyncIteration):
        await anext(second)
    assert pulls == [b"", b"abc", b"", b"def"]


@pytest.mark.asyncio
async def test_ensure_stream_wraps_bytes_and_passes_a_stream_through():
    assert [c async for c in ensure_stream(b"hello")] == [b"hello"]
    source = _make_stream(b"foo", b"bar")
    assert ensure_stream(source) is source


@pytest.mark.asyncio
async def test_rechunk_joins_boundaries_and_reuses_aligned_blocks() -> None:
    block = b"ijkl"
    source = _make_stream(b"a", b"", b"b", b"cdefgh", block, b"mnopqr")
    chunks = [chunk async for chunk in rechunk(source, 4)]
    assert chunks == [b"abcd", b"efgh", block, b"mnop", b"qr"]
    assert chunks[2] is block


@pytest.mark.asyncio
async def test_rechunk_closes_a_partly_consumed_source() -> None:
    source = _make_stream(b"abcdef", b"unread")
    stream = rechunk(source, 4)
    assert await anext(stream) == b"abcd"
    await stream.aclose()
    assert await anext(source, None) is None


def test_rechunk_requires_a_positive_size() -> None:
    with pytest.raises(ValueError, match="positive"):
        rechunk(b"data", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("rechunked", [False, True])
async def test_a_close_cancels_the_pull_in_flight_in_the_consumers_task(
    rechunked: bool,
) -> None:
    # Each pull runs in the consumer's own task, so a close from another
    # task cancels the step it waits on, as cancelling a pull task did.
    consumer: list[asyncio.Task | None] = []
    events: list[str] = []
    started = asyncio.Event()

    async def source():
        consumer.append(asyncio.current_task())
        try:
            started.set()
            await asyncio.Event().wait()
            yield b"never"
        finally:
            events.append("source closed")

    async def close():
        events.append("handler closed")

    stream = OutputStream(source(), close)
    if rechunked:
        stream = rechunk(stream, 4)
    pulling = asyncio.ensure_future(anext(stream))
    await started.wait()
    await stream.aclose()
    with pytest.raises(asyncio.CancelledError):
        await pulling
    assert consumer == [pulling]
    assert events == ["source closed", "handler closed"]


@pytest.mark.asyncio
@pytest.mark.parametrize("raises", [True, False])
async def test_a_cancel_of_its_closer_ends_a_program_that_runs_on(
    raises: bool,
) -> None:
    # The program hears one cancel and its cleanup is let finish; the
    # closer ends cancelled however the program ended.
    events: list[str] = []
    started = asyncio.Event()

    async def close():
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            events.append("stopped")
            await asyncio.sleep(0)
            events.append("cleaned up")
            if raises:
                raise

    stream = OutputStream(_make_stream(), close, runs_on=True)
    closing = asyncio.ensure_future(stream.aclose())
    await started.wait()
    closing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await closing
    assert events == ["stopped", "cleaned up"]


@pytest.mark.asyncio
@pytest.mark.parametrize("started", [False, True])
async def test_chain_closes_all_owned_sources_even_when_not_started(started):
    closed = []

    async def close_first():
        closed.append("first")

    async def close_second():
        closed.append("second")

    chain = async_chain(
        [
            OutputStream(_make_stream(b"a"), close_first),
            OutputStream(_make_stream(b"b"), close_second),
        ]
    )
    if started:
        assert await anext(chain) == b"a"
    await close_quietly(chain)
    assert closed == ["first", "second"]


async def _resets_after_a_chunk():
    yield b"a"
    raise ConnectionResetError("the source went away")


async def _closed_input(chunk: bytes) -> None:
    raise BrokenPipeError


# An input that fails as it is read fails the run, whatever its error, so
# the program's own error path runs rather than waiting on an end.
@pytest.mark.asyncio
async def test_feed_fails_on_an_input_that_fails_as_it_is_read():
    written: list[bytes] = []

    async def write(chunk: bytes) -> None:
        written.append(chunk)

    async def end() -> None:
        written.append(b"<end>")

    with pytest.raises(ConnectionResetError):
        await feed(_resets_after_a_chunk(), write, end, lambda: False)
    assert written == [b"a"]


# A program that closed its input has taken what it wanted.
@pytest.mark.asyncio
async def test_feed_ends_quietly_once_the_program_closed_its_input():
    ended: list[bool] = []

    async def end() -> None:
        ended.append(True)

    await feed(_make_stream(b"a", b"b"), _closed_input, end, lambda: False)
    assert ended == []


@pytest.mark.asyncio
async def test_counted_counts_what_was_read_and_closes_its_source():
    closed: list[bool] = []

    async def source():
        try:
            yield b"ab"
            yield b"cde"
        finally:
            closed.append(True)

    count = [0]
    stream = counted(source(), count)
    assert await anext(stream) == b"ab"
    assert (count, closed) == ([2], [])
    await stream.aclose()
    assert (count, closed) == ([2], [True])
