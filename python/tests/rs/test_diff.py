import asyncio
import random
from functools import partial

import pytest

from mirage.rs import diff
from mirage.rs.diff import compare_pair
from mirage.rs.diff_types import DiffOptions
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import open_stream


async def _bytes(value: bytes = b"a\n") -> bytes:
    return value


async def _failing_close():
    try:
        yield b"a\n"
        yield b"more"
    finally:
        raise OSError("close failed")


async def _failing_close_input():
    return _failing_close()


def _noise(seed: int) -> bytes:
    """Lines so alike that a comparison of two such inputs takes long."""
    pick = random.Random(seed)
    return b"".join(b"%d\n" % pick.randrange(20) for _ in range(40_000))


@pytest.mark.asyncio
async def test_says_how_two_inputs_differ():
    result = await compare_pair(DiffOptions(), _bytes, partial(_bytes, b"b\n"))
    assert (result.outcome, result.status, result.stderr) == (
        "different",
        1,
        (),
    )
    assert b"".join(result.output) == b"1c1\n< a\n---\n> b\n"
    same = await compare_pair(DiffOptions(), _bytes, _bytes)
    assert (same.outcome, same.status, same.output) == ("equal", 0, ())


@pytest.mark.asyncio
async def test_a_long_comparison_leaves_the_loop_to_other_tasks():
    turns = 0

    async def tick():
        nonlocal turns
        while True:
            turns += 1
            await asyncio.sleep(0)

    ticker = asyncio.create_task(tick())
    result = await compare_pair(
        DiffOptions(), partial(_bytes, _noise(1)), partial(_bytes, _noise(2))
    )
    ticker.cancel()
    assert result.status == 1
    assert turns > 5


@pytest.mark.asyncio
async def test_a_cancelled_comparison_stops_where_it_is(monkeypatch):
    streams = []

    def opened(kind, config):
        streams.append(open_stream(kind, config))
        return streams[-1]

    monkeypatch.setattr(diff, "open_stream", opened)
    task = asyncio.create_task(
        compare_pair(
            DiffOptions(),
            partial(_bytes, _noise(1)),
            partial(_bytes, _noise(2)),
        )
    )
    while not (streams and streams[0].busy()):
        await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not streams[0].live


@pytest.mark.asyncio
async def test_output_past_the_kept_size_goes_to_a_spool(monkeypatch):
    monkeypatch.setattr(diff, "KEPT_BYTES", 1024)
    result = await compare_pair(
        DiffOptions(),
        partial(_bytes, b"a" * 500000),
        partial(_bytes, b"b" * 500000),
    )
    assert len(result.output) == 2
    kept, spooled = result.output
    assert isinstance(kept, bytes)
    if not isinstance(spooled, bytes):
        spooled = b"".join([chunk async for chunk in spooled])
    note = b"\n\\ No newline at end of file\n"
    assert kept + spooled == (
        b"1c1\n< " + b"a" * 500000 + note + b"---\n> " + b"b" * 500000 + note
    )


@pytest.mark.asyncio
async def test_large_output_comes_in_bounded_parts():
    result = await compare_pair(
        DiffOptions(),
        partial(_bytes, b"a" * 500000),
        partial(_bytes, b"b" * 500000),
    )
    assert result.status == 1
    assert all(len(part) <= 64 * 1024 for part in result.output)
    assert sum(map(len, result.output)) > 1000000


@pytest.mark.asyncio
async def test_ed_incomplete_lines_keep_their_diagnostics_and_trouble_status():
    result = await compare_pair(
        DiffOptions(mode="ed", old_label="a", new_label="b"),
        partial(_bytes, b"a"),
        partial(_bytes, b"b"),
    )
    assert result.outcome == "different"
    assert result.status == 2
    assert b"".join(result.output) == b"1c\nb\n.\n"
    assert b"".join(result.stderr) == (
        b"diff: a: No newline at end of file\n\n"
        b"diff: b: No newline at end of file\n\n"
    )
    equal = await compare_pair(
        DiffOptions(mode="ed"),
        partial(_bytes, b"a"),
        partial(_bytes, b"a"),
    )
    assert equal.outcome == "equal" and equal.status == 2
    assert not equal.output


@pytest.mark.asyncio
async def test_a_config_the_engine_refuses_is_refused():
    with pytest.raises(StreamRefusal) as refused:
        await compare_pair(DiffOptions(context=-1), _bytes, _bytes)
    assert refused.value.message.startswith(
        "bad stream config: a count cannot be negative"
    )
    assert refused.value.output == b""


@pytest.mark.asyncio
async def test_brief_closes_both_inputs_when_one_close_fails():
    closed = []

    async def tracked():
        try:
            yield b"b\n"
            yield b"more"
        finally:
            closed.append(True)

    async def new():
        return tracked()

    with pytest.raises(OSError, match="close failed"):
        await compare_pair(DiffOptions(brief=True), _failing_close_input, new)
    assert closed == [True]
