import asyncio

import pytest

from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import PipeClosed
from mirage.io.pipe import CAPACITY, BytePipe


@pytest.mark.asyncio
@pytest.mark.parametrize("capacity", [CHUNK_SIZE, CAPACITY, 262144])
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
    await pipe.write(b"a" * CAPACITY)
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
    writing = asyncio.create_task(pipe.write(b"x" * (2 * CAPACITY)))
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


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", [True, False])
async def test_a_reader_can_wait_until_what_may_never_end_writes(stage):
    # A pipeline waits for its stages, not for a <( ).
    pipe = BytePipe(shell=stage)
    pipe.begin_writer(False)
    assert pipe.steadily_fed() is stage
    await pipe.write(b"a")
    assert not pipe.steadily_fed()
    pipe.end_writer()
    assert pipe.steadily_fed()


@pytest.mark.parametrize(
    "fed_by,own,goes_on",
    [
        ([True], [True], True),
        ([], [True], False),
        ([False], [True], False),
        ([True, True], [True], False),
        ([True], [True, True], False),
    ],
)
def test_beside_a_job_only_first_commands_that_end_run_on(
    fed_by, own, goes_on
):
    fed, pipe = BytePipe(shell=True), BytePipe(shell=True)
    pipe.feeders.append(fed)
    fed.jobs = True
    for steady in fed_by:
        fed.begin_writer(steady)
        fed.end_writer()
    for steady in own:
        pipe.begin_writer(steady)
    assert pipe.runs_on(eager=True) is goes_on


@pytest.mark.asyncio
async def test_a_second_command_runs_on_only_where_it_fetches_nothing():
    fed, pipe = BytePipe(shell=True), BytePipe(shell=True)
    pipe.feeders.append(fed)
    pipe.begin_writer(True)
    assert pipe.runs_on(eager=False)
    pipe.begin_writer(True)
    assert pipe.runs_on(eager=True)
    assert not pipe.runs_on(eager=False)
    await fed.write(b"a")
    await anext(fed.stream())
    assert pipe.runs_on(eager=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("commands", [1, 2])
async def test_what_several_commands_write_later_is_a_later_write(commands):
    first, middle, last = (BytePipe(shell=True) for _ in range(3))
    middle.feeders.append(first)
    last.feeders.append(middle)
    source = first.stream()
    for _ in range(commands):
        first.begin_writer(True)
    await first.write(b"a")
    before = last.fed_so_far()
    await anext(source)
    assert not last.fed_since(before)
    await first.write(b"b")
    assert not last.fed_since(before)
    await anext(source)
    assert last.fed_since(before) is (commands > 1)
