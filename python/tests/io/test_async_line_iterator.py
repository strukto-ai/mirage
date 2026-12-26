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
import logging

import pytest

from mirage.io.async_line_iterator import (
    RELEASE,
    AsyncLineIterator,
    SharedInput,
    char_width,
    line_buffer,
    share,
)
from mirage.io.cooperative import chunks
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import DeviceInput, DirectoryInput, materialize


async def _chunks(parts: list[bytes]):
    for p in parts:
        yield p


@pytest.mark.asyncio
async def test_clean_boundaries():
    source = _chunks([b"hello\nworld\n"])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == [b"hello", b"world"]


@pytest.mark.asyncio
async def test_read1_answers_one_pull_up_to_its_size_and_keeps_the_rest():
    pulled = []

    async def source():
        pulled.append(1)
        yield b"abcdef"
        pulled.append(2)
        yield b"gh"

    reader = AsyncLineIterator(source())
    assert await reader.read1(4) == b"abcd"
    assert await reader.read1(4) == b"ef"
    assert pulled == [1]
    assert await reader.read1(4) == b"gh"
    assert await reader.read1(0) == b""
    assert await reader.read1(4) == b""


@pytest.mark.asyncio
async def test_read1_walks_a_buffered_chunk_in_small_reads():
    reader = AsyncLineIterator(_chunks([b"abc\ndef\n", b"gh"]))
    assert [await reader.read1(1) for _ in range(3)] == [b"a", b"b", b"c"]
    assert reader.position == 3
    assert await reader.readline() == b""
    assert await reader.read1(8) == b"def\n"
    assert await reader.read1(8) == b"gh"
    assert await reader.read1(8) == b""


@pytest.mark.asyncio
async def test_split_across_chunks():
    source = _chunks([b"hel", b"lo\nwor", b"ld\n"])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == [b"hello", b"world"]


@pytest.mark.asyncio
async def test_no_trailing_newline():
    source = _chunks([b"hello\nworld"])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == [b"hello", b"world"]


@pytest.mark.asyncio
async def test_empty_input():
    source = _chunks([])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == []


@pytest.mark.asyncio
async def test_empty_chunk():
    source = _chunks([b"", b"hello\n", b""])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == [b"hello"]


@pytest.mark.asyncio
async def test_single_large_line():
    big = b"x" * 100000 + b"\n"
    source = _chunks([big[:8192], big[8192:]])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == [b"x" * 100000]


@pytest.mark.asyncio
async def test_many_lines_one_chunk():
    source = _chunks([b"a\nb\nc\nd\n"])
    lines = [line async for line in AsyncLineIterator(source)]
    assert lines == [b"a", b"b", b"c", b"d"]


@pytest.mark.asyncio
async def test_early_termination():
    pull_count = 0

    async def _counting_chunks():
        nonlocal pull_count
        for i in range(1000):
            pull_count += 1
            yield f"line{i}\n".encode()

    lines = []
    async for line in AsyncLineIterator(_counting_chunks()):
        lines.append(line)
        if len(lines) >= 3:
            break
    assert len(lines) == 3
    assert pull_count < 10


def test_char_width_steps_one_utf8_character_at_a_time():
    assert char_width(b"a") == 1
    assert char_width("é".encode()) == 2
    assert char_width("€".encode()) == 3
    assert char_width("😀".encode()) == 4
    # Bytes that decode to one replacement character each: a stray
    # continuation byte, a lead the encoding never uses, and a sequence
    # cut short by a byte that cannot continue it.
    assert char_width(b"\x80") == 1
    assert char_width(b"\xff") == 1
    assert char_width(b"\xe0A") == 1
    assert char_width(b"\xe0\xa0A") == 2
    # Never past the end of what is there.
    assert char_width("é".encode()[:1]) == 1


@pytest.mark.asyncio
async def test_read_chars_counts_characters_not_bytes():
    """`read -n 1` on `éx` takes `é` and leaves `x`, as bash does in a
    UTF-8 locale; counting bytes would split the character and leave
    the other half to corrupt the next read."""
    it = AsyncLineIterator(_chunks(["éx".encode()]))
    first, complete = await it.read_chars(1, b"\n")
    assert (first.decode(), complete) == ("é", True)
    second, complete = await it.read_chars(1, b"\n")
    assert (second.decode(), complete) == ("x", True)


@pytest.mark.asyncio
async def test_read_chars_spanning_a_chunk_boundary():
    it = AsyncLineIterator(_chunks([b"\xc3", b"\xa9x"]))
    data, complete = await it.read_chars(2, None)
    assert (data.decode(), complete) == ("éx", True)


@pytest.mark.asyncio
async def test_read_chars_keeps_partial_characters_and_delimiters():
    prefix = b"x" * 127
    it = AsyncLineIterator(
        _chunks([prefix + b"\0\xc3", b"\xa9\r", b"\nnext\0end"])
    )
    assert await it.read_chars(129, b"\r\n") == (prefix + b"\xc3\xa9", True)
    assert it.position == 132
    assert await it.read_chars(4, b"\0") == (b"next", True)
    assert await it.read_chars(1, b"\0") == (b"", True)
    assert await it.read_chunk() == b"end"


@pytest.mark.asyncio
async def test_read_chars_checks_the_byte_limit_across_batches():
    it = AsyncLineIterator(b"x" * 128 + "é".encode())
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            MemoryBudget(129, lambda: 0), it.read_chars(129, None)
        )


@pytest.mark.asyncio
async def test_reads_of_every_kind_share_one_offset_into_a_chunk():
    it = AsyncLineIterator(_chunks([b"ab\ncd\xc3\xa9\nrest", b"!\n"]))
    assert await it.readline() == b"ab"
    assert await it.read_chars(3, None) == (b"cd\xc3\xa9", True)
    assert it.position == 7
    it.unread(b"Z")
    assert await it.peek()
    assert await it.read_until(b"\n") == (b"Z", True)
    assert await it.read_chunk() == b"rest"
    assert await it.readline() == b"!"


@pytest.mark.asyncio
async def test_ready_line_reads_only_a_line_that_has_arrived():
    it = AsyncLineIterator(_chunks([b"a\n\nb\\\nc\nd", b"e\n"]))
    assert it.ready_line() is None
    assert await it.readline() == b"a"
    assert it.ready_line() == b""
    # A backslash may carry the line on, which the reader decides.
    assert it.ready_line() is None
    assert await it.readline() == b"b\\"
    assert it.ready_line() == b"c"
    assert it.ready_line() is None
    assert it.position == 8
    assert await it.readline() == b"de"
    assert it.ready_line() is None


@pytest.mark.asyncio
async def test_ready_line_leaves_a_line_holding_a_nul():
    it = AsyncLineIterator(_chunks([b"a\nb\\\0\nc\n"]))
    assert await it.readline() == b"a"
    assert it.ready_line() is None
    assert await it.readline() == b"b\\\0"
    assert it.ready_line() == b"c"


@pytest.mark.asyncio
async def test_ready_line_leaves_a_line_past_the_memory_left():
    it = AsyncLineIterator(_chunks([b"a\nabcdefgh\nb\n"]))
    assert await it.readline() == b"a"

    async def ready() -> bytes | None:
        return it.ready_line()

    assert await run_with_memory(MemoryBudget(4, lambda: 0), ready()) is None
    assert await ready() == b"abcdefgh"


@pytest.mark.asyncio
async def test_read_chars_stops_at_the_delimiter():
    it = AsyncLineIterator(_chunks([b"ab:cd"]))
    data, complete = await it.read_chars(4, b":")
    assert (data, complete) == (b"ab", True)


@pytest.mark.asyncio
async def test_read_chars_reports_a_short_read_at_eof():
    it = AsyncLineIterator(_chunks([b"ab"]))
    data, complete = await it.read_chars(5, None)
    assert (data, complete) == (b"ab", False)


@pytest.mark.asyncio
async def test_shared_input_hands_over_what_a_line_read_left():
    shared = SharedInput(_chunks([b"a\nb\n", b"c\n"]))
    assert await shared.lines.readline() == b"a"
    assert await materialize(shared) == b"b\nc\n"
    assert await shared.lines.readline() is None


@pytest.mark.asyncio
async def test_shared_input_reads_bytes():
    shared = SharedInput(b"a\nb\n")
    assert await shared.lines.readline() == b"a"
    assert await materialize(shared) == b"b\n"


@pytest.mark.asyncio
async def test_a_dup_is_another_descriptor_on_the_same_offset():
    shared = SharedInput(b"a\nb\nc\n")
    copy = shared.dup()
    assert copy is not shared
    assert await shared.lines.readline() == b"a"
    assert await copy.lines.readline() == b"b"
    assert await materialize(shared) == b"c\n"


def test_a_descriptor_on_a_directory_keeps_it_through_a_dup():
    # `exec 3< d` then `<&3`: the copy still names the directory, so a
    # command reading it reports EISDIR and knows which directory it is.
    directory = DirectoryInput("/data/d")
    shared = SharedInput(directory)
    assert shared.directory is directory
    assert shared.dup().directory is directory
    assert SharedInput(b"x").dup().directory is None


@pytest.mark.asyncio
async def test_a_reader_that_stops_early_leaves_the_rest():
    shared = SharedInput(_chunks([b"a\n", b"b\n"]))
    reader = chunks(shared)
    assert await reader.__anext__() == b"a\n"
    await reader.aclose()
    assert await shared.lines.readline() == b"b"


def test_share_wraps_once_and_leaves_dev_null_as_it_is():
    shared = share(b"x")
    assert isinstance(shared, SharedInput)
    assert share(shared) is shared
    device = DeviceInput()
    assert share(device) is device
    assert share(None) is None


@pytest.mark.asyncio
async def test_line_buffer_reads_a_shared_input_in_place():
    shared = SharedInput(b"a\nb\n")
    assert line_buffer(shared) is shared.lines
    assert await line_buffer(b"a\nb\n").readline() == b"a"


@pytest.mark.asyncio
async def test_a_line_past_the_memory_budget_is_refused():
    async def first(parts: list[bytes]) -> bytes | None:
        return await AsyncLineIterator(_chunks(parts)).readline()

    assert await run_with_memory(
        MemoryBudget(8, lambda: 0), first([b"abcd", b"ef\n"])
    ) == (b"abcdef")
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            MemoryBudget(8, lambda: 0), first([b"abcd", b"efgh", b"ij\n"])
        )


async def _gated(
    gate: asyncio.Event,
    waiting: asyncio.Event,
    after: list[bytes],
    closed: list[bool] | None = None,
    fails: bool = False,
):
    try:
        yield b"a\n"
        waiting.set()
        await gate.wait()
        for part in after:
            yield part
    finally:
        if closed is not None:
            closed.append(True)
        if fails:
            raise ValueError("close")


async def _peeked_line(reader: AsyncLineIterator) -> bytes | None:
    await reader.peek()
    return await reader.readline()


async def _chars(reader: AsyncLineIterator) -> bytes:
    text, _ = await reader.read_chars(8, b"\n")
    return text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "read",
    [AsyncLineIterator.readline, _peeked_line, _chars],
    ids=["readline", "peek", "chars"],
)
async def test_a_second_pull_waits_for_the_first(read):
    gate, waiting = asyncio.Event(), asyncio.Event()
    reader = AsyncLineIterator(_gated(gate, waiting, [b"b\nc\n", b"d\n"]))
    assert await reader.readline() == b"a"
    first = asyncio.create_task(read(reader))
    await waiting.wait()
    second = asyncio.create_task(read(reader))
    for _ in range(100):
        if reader._pull_lock._waiters:
            break
        await asyncio.sleep(0)
    assert reader._pull_lock._waiters
    assert not second.done()
    gate.set()
    # One pull at a time, and the one that waited reads on from the buffer
    # the first left: together the reads hold b and c, however a character
    # read splits them, where a stale buffer would give d in place of c.
    assert b"".join(sorted(await asyncio.gather(first, second))) == b"bc"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "read",
    [AsyncLineIterator.readline, _peeked_line],
    ids=["readline", "peek"],
)
async def test_a_pull_that_waited_reads_what_the_first_left(read):
    gate, waiting, stall = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def source():
        yield b"a\n"
        waiting.set()
        await gate.wait()
        yield b"b\nc\n"
        await stall.wait()
        yield b"d\n"

    reader = AsyncLineIterator(source())
    assert await reader.readline() == b"a"
    first = asyncio.create_task(read(reader))
    await waiting.wait()
    second = asyncio.create_task(read(reader))
    for _ in range(100):
        if reader._pull_lock._waiters:
            break
        await asyncio.sleep(0)
    gate.set()
    reads = await asyncio.wait_for(asyncio.gather(first, second), 1)
    assert sorted(reads) == [b"b", b"c"]


@pytest.mark.asyncio
async def test_a_chunk_read_that_waited_pulls_its_own():
    gate, waiting = asyncio.Event(), asyncio.Event()
    reader = AsyncLineIterator(_gated(gate, waiting, [b"b\n", b"c\n"]))
    assert await reader.readline() == b"a"
    first = asyncio.create_task(reader.read_chunk())
    await waiting.wait()
    second = asyncio.create_task(reader.read_chunk())
    for _ in range(100):
        if reader._pull_lock._waiters:
            break
        await asyncio.sleep(0)
    gate.set()
    assert sorted(await asyncio.gather(first, second)) == [b"b\n", b"c\n"]


@pytest.mark.asyncio
async def test_a_chunk_read_that_waited_keeps_what_a_line_read_left():
    gate, waiting = asyncio.Event(), asyncio.Event()
    reader = AsyncLineIterator(_gated(gate, waiting, [b"b\nc\n", b"d\n"]))
    assert await reader.readline() == b"a"
    first = asyncio.create_task(reader.readline())
    await waiting.wait()
    second = asyncio.create_task(reader.read_chunk())
    for _ in range(100):
        if reader._pull_lock._waiters:
            break
        await asyncio.sleep(0)
    gate.set()
    assert await asyncio.gather(first, second) == [b"b", b"c\n"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("read", "answer"),
    [(AsyncLineIterator.peek, True), (AsyncLineIterator.read_chunk, b"c")],
    ids=["peek", "read_chunk"],
)
async def test_a_pull_that_gave_a_turn_reads_what_landed_meanwhile(
    monkeypatch, read, answer
):
    gate, waiting = asyncio.Event(), asyncio.Event()
    reader = AsyncLineIterator(_gated(gate, waiting, [b"bc", b"d"]))
    assert await reader.readline() == b"a"
    first = asyncio.create_task(reader.read1(1))
    await waiting.wait()
    with monkeypatch.context() as patch:
        patch.setattr("mirage.io.yield_budget.YIELD_CALLS", 0)
        second = asyncio.create_task(read(reader))
        await asyncio.sleep(0)
    gate.set()
    assert await asyncio.gather(first, second) == [b"b", answer]
    assert reader.loaded == len(b"a\nbc")


@pytest.mark.asyncio
async def test_a_discard_during_a_pull_closes_once_the_pull_settles():
    gate, waiting, closed = asyncio.Event(), asyncio.Event(), []
    reader = AsyncLineIterator(_gated(gate, waiting, [b"b\n"], closed))
    assert await reader.readline() == b"a"
    pending = asyncio.create_task(reader.readline())
    await waiting.wait()
    await reader.discard()
    assert closed == []
    gate.set()
    assert await pending == b"b"
    assert closed == [True]
    assert await reader.readline() is None


@pytest.mark.asyncio
async def test_a_deferred_close_that_fails_leaves_the_pull_its_chunk(caplog):
    gate, waiting = asyncio.Event(), asyncio.Event()
    reader = AsyncLineIterator(_gated(gate, waiting, [b"b\n"], fails=True))
    assert await reader.readline() == b"a"
    pending = asyncio.create_task(reader.readline())
    await waiting.wait()
    with caplog.at_level(
        logging.DEBUG, logger="mirage.io.async_line_iterator"
    ):
        await reader.discard()
        gate.set()
        assert await pending == b"b"
    failures = [r for r in caplog.records if r.exc_info is not None]
    assert [type(r.exc_info[1]) for r in failures] == [ValueError]


@pytest.mark.asyncio
async def test_a_deferred_close_that_failed_is_tried_again_by_the_last_owner():
    gate, waiting = asyncio.Event(), asyncio.Event()
    closes: list[bool] = []

    class Input:
        def __aiter__(self) -> "Input":
            return self

        async def __anext__(self) -> bytes:
            waiting.set()
            await gate.wait()
            return b"a\n"

        async def aclose(self) -> None:
            closes.append(True)
            if len(closes) == 1:
                raise ValueError("close")

    reader = AsyncLineIterator(Input())
    pending = asyncio.create_task(reader.readline())
    await waiting.wait()
    await reader.discard()
    gate.set()
    assert await pending == b"a"
    assert closes == [True]
    await reader.release()
    assert closes == [True, True]


@pytest.mark.asyncio
async def test_a_second_discard_during_the_close_leaves_it_to_finish():
    gate, waiting, closing, closed = (asyncio.Event() for _ in range(4))

    async def source():
        try:
            yield b"a\n"
            waiting.set()
            await gate.wait()
            yield b"b\n"
        finally:
            closing.set()
            await closed.wait()

    reader = AsyncLineIterator(source())
    assert await reader.readline() == b"a"
    pending = asyncio.create_task(reader.readline())
    await waiting.wait()
    await reader.discard()
    gate.set()
    # The deferred close is now suspended in the source's own cleanup; a
    # second discard must leave it to finish rather than close it again.
    await closing.wait()
    await reader.discard()
    closed.set()
    assert await pending == b"b"


@pytest.mark.asyncio
async def test_a_close_that_failed_is_tried_again_by_the_last_owner():
    closes: list[bool] = []

    class Input:
        def __aiter__(self) -> "Input":
            return self

        async def __anext__(self) -> bytes:
            raise StopAsyncIteration

        async def aclose(self) -> None:
            closes.append(True)
            if len(closes) == 1:
                raise ValueError("busy")

    reader = AsyncLineIterator(Input())
    with pytest.raises(ValueError):
        await reader.discard()
    await reader.release()
    assert closes == [True, True]


@pytest.mark.asyncio
async def test_a_reader_lets_go_of_a_long_line_it_read():
    reader = AsyncLineIterator(_chunks([b"x" * (RELEASE * 2) + b"\nend\n"]))
    assert await reader.readline() == b"x" * (RELEASE * 2)
    assert len(reader._buf) - reader._pos == 4
    assert len(reader._buf) < RELEASE
    assert await reader.readline() == b"end"
    assert len(reader._buf) == 0
