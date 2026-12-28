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
import tracemalloc

import pytest

from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.shell.console import (
    Capture,
    Channel,
    Held,
    JobConsole,
    Outside,
    StreamOwner,
    Tee,
    Terminal,
)
from mirage.shell.descriptors import Inherited, Recorder


class _Paced(JobConsole):
    """A reader that lets the loop turn before it takes each chunk."""

    async def emit(self, channel: Channel, data: bytes) -> None:
        await asyncio.sleep(0)
        await super().emit(channel, data)


async def _write_until(
    tty: Terminal, started: asyncio.Event, stop: asyncio.Event
) -> None:
    """Write a numbered line as a job on every turn of the loop.

    Args:
        tty (Terminal): the terminal the job writes to.
        started (asyncio.Event): set once the job has queued output.
        stop (asyncio.Event): ends the writes once set.
    """
    count = 0
    while not stop.is_set():
        count += 1
        await tty.jobs.emit(Channel.STDOUT, f"{count}\n".encode())
        started.set()
        await asyncio.sleep(0)


class _Stalled(JobConsole):
    """A reader whose writes wait for ``release``."""

    def __init__(self) -> None:
        super().__init__()
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def emit(self, channel: Channel, data: bytes) -> None:
        self.entered.set()
        await self.release.wait()
        await super().emit(channel, data)


@pytest.mark.asyncio
async def test_a_line_takes_what_reached_the_terminal_in_order():
    tty = Terminal()
    await tty.jobs.emit(Channel.STDOUT, b"early\n")
    await tty.emit(Channel.STDOUT, b"line\n")
    await tty.emit(Channel.STDERR, b"warn\n")
    await tty.jobs.emit(Channel.STDOUT, b"late\n")
    assert tty.take() == (b"early\nline\nlate\n", b"warn\n")
    assert tty.take() == (b"", b"")


@pytest.mark.asyncio
async def test_an_entry_takes_what_reached_the_terminal_since_the_one_before():
    tty = Terminal()
    await tty.attach(None)
    await tty.emit(Channel.STDOUT, b"a\n")
    assert tty.entry() == (b"a\n", b"")
    await tty.emit(Channel.STDOUT, b"b\n")
    await tty.emit(Channel.STDERR, b"w\n")
    tty.put_back(*tty.drain())
    await tty.emit(Channel.STDOUT, b"c\n")
    assert tty.entry() == (b"b\nc\n", b"w\n")
    assert tty.entry() == (b"", b"")
    assert tty.take() == (b"a\nb\nc\n", b"w\n")


@pytest.mark.asyncio
async def test_a_job_writes_into_the_statement_running_never_one_already_left():
    tty = Terminal()
    statement = Recorder()
    abandoned = Recorder()
    leave = tty.jobs.record(statement)
    await tty.jobs.emit(Channel.STDOUT, b"bg\n")
    leave_abandoned = tty.jobs.record(abandoned)
    await tty.jobs.emit(Channel.STDOUT, b"inner\n")
    leave()
    leave_abandoned()
    await tty.jobs.emit(Channel.STDOUT, b"after\n")
    assert await statement.take() == [(Channel.STDOUT, b"bg\n")]
    assert await abandoned.take() == [(Channel.STDOUT, b"inner\n")]
    assert tty.take() == (b"after\n", b"")


@pytest.mark.asyncio
async def test_a_reader_gets_what_waited_and_then_everything():
    tty = Terminal()
    await tty.jobs.emit(Channel.STDOUT, b"waited\n")
    reader = JobConsole()
    await tty.attach(reader)
    await tty.emit(Channel.STDOUT, b"now\n")
    assert await reader.snapshot(Channel.STDOUT) == b"waited\nnow\n"
    assert tty.take() == (b"", b"")


@pytest.mark.asyncio
async def test_streamed_stdout_prefix_is_bounded_and_resets_per_line():
    tty = Terminal()
    await tty.jobs.emit(Channel.STDOUT, b"queued ")
    reader = JobConsole()
    await tty.attach(reader)
    payload = ("€" * CHUNK_SIZE).encode()
    await tty.emit(Channel.STDOUT, payload[:2])
    await tty.emit(Channel.STDERR, b"warning")
    await tty.emit(Channel.STDOUT, payload[2:])
    assert tty.stdout_prefix == (b"queued " + payload)[:CHUNK_SIZE]
    assert await reader.snapshot(Channel.STDOUT) == b"queued " + payload
    assert tty.take() == (b"", b"")
    assert tty.stdout_prefix == b""
    await tty.attach(JobConsole())
    await tty.emit(Channel.STDOUT, b"next")
    assert tty.stdout_prefix == b"next"
    tty.drop_line()
    assert tty.stdout_prefix == b""


@pytest.mark.asyncio
async def test_a_job_writing_while_a_reader_attaches_lands_after_what_waited():
    tty = Terminal()
    await tty.jobs.emit(Channel.STDOUT, b"one\n")
    await tty.jobs.emit(Channel.STDOUT, b"two\n")
    reader = _Stalled()
    attach = asyncio.create_task(tty.attach(reader))
    await reader.entered.wait()
    job = asyncio.create_task(tty.jobs.emit(Channel.STDOUT, b"meanwhile\n"))
    await asyncio.sleep(0)
    assert not job.done()
    reader.release.set()
    await attach
    await job
    assert await reader.snapshot(Channel.STDOUT) == b"one\ntwo\nmeanwhile\n"
    assert tty.reader is reader


@pytest.mark.asyncio
async def test_a_noisy_job_does_not_hold_a_reader_from_attaching():
    tty = Terminal()
    started = asyncio.Event()
    stop = asyncio.Event()
    job = asyncio.create_task(_write_until(tty, started, stop))
    reader = _Paced()
    try:
        await asyncio.wait_for(started.wait(), 1)
        await asyncio.wait_for(tty.attach(reader), 1)
        assert tty.reader is reader
    finally:
        stop.set()
        await job
    lines = (await reader.snapshot(Channel.STDOUT)).decode().split()
    assert len(lines) >= 2
    assert lines == [str(n) for n in range(1, len(lines) + 1)]


@pytest.mark.asyncio
async def test_a_line_ended_while_its_reader_attaches_never_attaches_it():
    tty = Terminal()
    await tty.jobs.emit(Channel.STDOUT, b"waited\n")
    reader = _Stalled()
    attach = asyncio.create_task(tty.attach(reader))
    await reader.entered.wait()
    job = asyncio.create_task(tty.jobs.emit(Channel.STDOUT, b"meanwhile\n"))
    await asyncio.sleep(0)
    tty.drop_line()
    await job
    reader.release.set()
    await attach
    assert tty.reader is None
    await tty.jobs.emit(Channel.STDOUT, b"later\n")
    assert tty.take() == (b"meanwhile\nlater\n", b"")


@pytest.mark.asyncio
async def test_an_abandoned_line_keeps_only_its_jobs_output():
    tty = Terminal()
    await tty.emit(Channel.STDOUT, b"line\n")
    await tty.jobs.emit(Channel.STDOUT, b"job\n")
    tty.drop_line()
    assert tty.take() == (b"job\n", b"")


@pytest.mark.asyncio
async def test_a_hand_over_puts_what_is_left_ahead_on_the_next_terminal():
    tty, to = Terminal(), Terminal()
    await tty.jobs.emit(Channel.STDOUT, b"left\n")
    await to.jobs.emit(Channel.STDOUT, b"meanwhile\n")
    tty.hand_over(to)
    assert not tty.chunks
    await tty.jobs.emit(Channel.STDOUT, b"after\n")
    assert to.take() == (b"left\nmeanwhile\nafter\n", b"")


@pytest.mark.asyncio
async def test_an_attached_reader_takes_what_was_handed_back_first():
    tty, to = Terminal(), Terminal()
    reader = JobConsole()
    await to.attach(reader)
    await tty.jobs.emit(Channel.STDOUT, b"saved\n")
    tty.hand_over(to)
    await to.emit(Channel.STDOUT, b"newer\n")
    assert await reader.snapshot(Channel.STDOUT) == b"saved\nnewer\n"
    assert to.reader is reader


@pytest.mark.asyncio
async def test_a_cancelled_writer_leaves_the_handed_back_output_whole():
    tty, to = Terminal(), Terminal()
    reader = _Stalled()
    await to.attach(reader)
    await tty.jobs.emit(Channel.STDOUT, b"saved\n")
    tty.hand_over(to)
    writer = asyncio.create_task(to.jobs.emit(Channel.STDOUT, b"newer\n"))
    await asyncio.wait_for(reader.entered.wait(), 5)
    writer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await writer
    reader.release.set()
    await asyncio.wait_for(to.emit(Channel.STDOUT, b"later\n"), 5)
    assert await reader.snapshot(Channel.STDOUT) == b"saved\nnewer\nlater\n"
    assert to.reader is reader


@pytest.mark.asyncio
async def test_bounded_output_goes_back_ahead_of_later_output():
    tty = Terminal()
    await tty.emit(Channel.STDOUT, b"long line\n")
    out, err = tty.drain()
    await tty.jobs.emit(Channel.STDOUT, b"later\n")
    tty.put_back(out[:4], err)
    assert tty.take() == (b"longlater\n", b"")


@pytest.mark.asyncio
async def test_tee_keeps_the_console_and_copies_the_bytes():
    console, copy = JobConsole(), JobConsole()
    tee = Tee(console, copy)
    await tee.emit(Channel.STDOUT, b"x")
    assert await console.snapshot(Channel.STDOUT) == b"x"
    assert await copy.snapshot(Channel.STDOUT) == b"x"


@pytest.mark.asyncio
async def test_what_a_terminal_keeps_must_fit_in_the_memory_budget():
    tty = Terminal()

    async def write(data: bytes) -> None:
        await tty.emit(Channel.STDOUT, data)

    await run_with_memory(MemoryBudget(8, lambda: 0), write(b"abcd"))
    await run_with_memory(MemoryBudget(8, lambda: 0), write(b"efgh"))
    with pytest.raises(MemoryExhausted):
        await run_with_memory(MemoryBudget(8, lambda: 0), write(b"i"))
    assert tty.take() == (b"abcdefgh", b"")
    await run_with_memory(MemoryBudget(8, lambda: 0), write(b"12345678"))
    assert tty.held == 8


@pytest.mark.asyncio
async def test_a_terminal_counts_nothing_it_hands_to_its_reader():
    tty = Terminal()
    reader = JobConsole()
    await tty.attach(reader)

    async def write() -> None:
        await tty.emit(Channel.STDOUT, b"x" * 16)

    await run_with_memory(MemoryBudget(8, lambda: 0), write())
    assert tty.held == 0


@pytest.mark.asyncio
async def test_a_capture_past_its_limit_keeps_only_what_was_said():
    ended: list[bool] = []
    capture = Capture(4, lambda: ended.append(True))
    # A newline counts once something follows it, and a NUL byte never.
    for chunk in (b"ab\n\0", b"c", b"\n\n"):
        await capture.emit(Channel.STDOUT, chunk)
    assert not capture.over
    for _ in range(2):
        with pytest.raises(PipeClosed):
            await capture.emit(Channel.STDOUT, b"d")
    await capture.emit(Channel.STDERR, b"why\n")
    assert (capture.over, ended) == (True, [True])
    assert capture.take() == (b"", b"why\n")


# A capture (`$( )`) keeps what its shell and its jobs write, except to a
# stream they were handed from around it.
@pytest.mark.asyncio
async def test_a_capture_sends_a_stream_from_outside_on():
    around, shell = JobConsole(), StreamOwner()
    capture = Capture(outside=Outside(around, frozenset({shell})))
    copied = Inherited(shell, Channel.STDOUT)
    await capture.emit_to(copied, b"line\n")
    await capture.jobs.emit_to(copied, b"job\n")
    await capture.emit_to(Inherited(StreamOwner(), Channel.STDOUT), b"kept\n")
    assert await around.snapshot(Channel.STDOUT) == b"line\njob\n"
    assert [data for _, data, _ in capture.chunks] == [b"kept\n"]


# Its shell's stderr is its own too, so what it and its jobs say there goes out
# at once, and only its value is kept.
@pytest.mark.asyncio
async def test_a_capture_says_its_stderr_as_its_shell_does():
    said: list[bytes] = []

    async def say(data: bytes) -> None:
        said.append(data)

    capture = Capture(errors=say)
    await capture.emit(Channel.STDERR, b"line")
    await capture.jobs.emit(Channel.STDERR, b"job")
    await capture.emit(Channel.STDOUT, b"value")
    assert said == [b"line", b"job"]
    assert capture.take() == (b"value", b"")


@pytest.mark.asyncio
async def test_held_output_is_not_there_twice_when_it_is_taken():
    size, count = 1 << 18, 64
    held = Held()
    tracemalloc.start()
    try:
        for fill in range(count):
            await held.emit(Channel.STDOUT, bytes([fill]) * size)
        await held.emit(Channel.STDERR, b"warn\n")
        out, err = held.drain()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert out == b"".join(bytes([fill]) * size for fill in range(count))
    assert err == b"warn\n"
    assert peak < 1.5 * size * count
    assert held.drain() == (b"", b"")


@pytest.mark.asyncio
async def test_held_output_fits_in_max_memory():
    held = Held()

    async def write() -> None:
        await held.emit(Channel.STDOUT, b"abc")
        with pytest.raises(MemoryExhausted):
            await held.emit(Channel.STDERR, b"def")

    await run_with_memory(MemoryBudget(5, lambda: 0), write())
    assert held.drain() == (b"abc", b"")


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [Terminal, Held])
async def test_the_hosts_notes_follow_what_the_line_wrote_while_they_fit(kind):
    tty = kind()

    async def write() -> None:
        await tty.emit(Channel.STDOUT, b"a\n")
        await tty.emit(Channel.STDERR, b"warn\n")
        for note in ("one", "two", "three"):
            tty.note(note)

    await run_with_memory(MemoryBudget(18, lambda: 0), write())
    assert tty.held == 15
    assert tty.drain() == (b"a\n", b"warn\none\ntwo\n")
    tty.note("free")
    assert tty.take() == (b"", b"free\n")
