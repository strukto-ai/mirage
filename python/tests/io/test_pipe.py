import asyncio

import pytest

from mirage.io.constants import CHUNK_SIZE, PIPE_CAPACITY
from mirage.io.errors import PipeClosed
from mirage.io.pipe import BytePipe, writes_to
from mirage.io.yield_budget import run_first


@pytest.mark.asyncio
@pytest.mark.parametrize("capacity", [CHUNK_SIZE, PIPE_CAPACITY, 262144])
@pytest.mark.parametrize("joined", [False, True])
async def test_large_write_waits_at_capacity_and_preserves_bytes(
    capacity, joined
):
    read = capacity if joined else CHUNK_SIZE
    pipe = BytePipe(capacity)
    data = b"a" * (capacity * 3 + 7)
    writing = asyncio.create_task(pipe.write(data))
    await asyncio.sleep(0)
    assert pipe.buffered_bytes == capacity
    assert not writing.done()

    async def produce():
        await writing
        pipe.end()

    finishing = asyncio.create_task(produce())
    parts = []
    async for part in pipe.stream(joined):
        assert len(part) <= read
        assert pipe.buffered_bytes <= capacity
        parts.append(part)
    await finishing
    assert b"".join(parts) == data
    assert len(parts[0]) == read


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["reader", "writer"])
async def test_close_wakes_a_blocked_writer(endpoint):
    pipe = BytePipe()
    await pipe.write(b"a" * PIPE_CAPACITY)
    writing = asyncio.create_task(pipe.write(b"b"))
    await asyncio.sleep(0)
    assert not writing.done()
    if endpoint == "reader":
        pipe.close_reader()
    else:
        pipe.end()
    with pytest.raises(PipeClosed):
        await asyncio.wait_for(writing, 1)


@pytest.mark.asyncio
async def test_reader_close_wakes_a_parked_reader():
    pipe = BytePipe()
    reading = asyncio.create_task(anext(pipe.stream()))
    await asyncio.sleep(0)
    pipe.close_reader()
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(reading, 1)


@pytest.mark.asyncio
async def test_late_failure_follows_buffered_output():
    pipe = BytePipe()
    await pipe.write(b"prefix")
    pipe.end(ValueError("late failure"))
    source = pipe.stream()
    assert await anext(source) == b"prefix"
    with pytest.raises(ValueError, match="late failure"):
        await anext(source)


@pytest.mark.asyncio
async def test_early_reader_exit_releases_a_blocked_writer():
    pipe = BytePipe()
    writing = asyncio.create_task(pipe.write(b"x" * (2 * PIPE_CAPACITY)))
    source = pipe.stream()
    assert len(await anext(source)) == CHUNK_SIZE
    await source.aclose()
    with pytest.raises(PipeClosed):
        await asyncio.wait_for(writing, 1)


@pytest.mark.asyncio
async def test_a_relay_refuses_a_write_nobody_reads_any_more():
    pipe, onward = BytePipe(), BytePipe()
    pipe.unread = lambda: onward.closed_reader
    await pipe.write(b"read")
    onward.close_reader()
    with pytest.raises(PipeClosed):
        await pipe.write(b"refused")
    assert pipe.closed_reader


def test_a_reader_that_leaves_is_told_once_to_each_pipe_upstream():
    # Nested pipelines share the pipes that feed them: following every way
    # through these would take 2**40 steps.
    pipe = BytePipe(shell=True)
    for _ in range(40):
        fed = BytePipe(shell=True)
        fed.feeders += [pipe, pipe]
        pipe = fed
    assert pipe.runs_on()
    pipe.close_reader()


def test_a_command_goes_on_past_its_reader_unless_its_input_waits():
    feed, passed_on, out = (BytePipe(shell=True) for _ in range(3))
    out.feeders.append(feed)
    assert out.runs_on()
    feed.begin_writer(False)
    assert not out.runs_on()
    feed.end_writer(False)
    feed.begin_writer(True, passed_on)
    assert out.runs_on()
    passed_on.begin_writer(False)
    assert not out.runs_on()
    feed.end_writer(True, passed_on)
    assert out.runs_on()
    feed.fed_unsteadily = True
    assert not out.runs_on()


@pytest.mark.asyncio
async def test_a_reader_that_writes_for_nobody_frees_a_job_up_the_line():
    # The stage between them waits already, so nothing else wakes the job's
    # shell when a command that lost its reader takes over at its pipe.
    job, passed_on, out = (BytePipe(shell=True) for _ in range(3))
    passed_on.feeders.append(job)
    passed_on.shared = True
    for _ in range(2):
        job.begin_writer(True)
        job.end_writer(True)

    async def stage() -> None:
        with writes_to(passed_on):
            async for _ in job.stream():
                pass

    reading = asyncio.create_task(stage())
    waiting = asyncio.create_task(job.reader_gone())
    try:
        out.close_reader()
        await run_first()
        await run_first()
        assert not waiting.done()
        with writes_to(out):
            passed_on.note_reader()
            async with asyncio.timeout(5):
                await waiting
    finally:
        waiting.cancel()
        job.end()
        await reading
