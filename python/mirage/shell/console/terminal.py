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
from collections import deque
from collections.abc import Awaitable, Callable
from functools import cached_property
from io import BytesIO
from itertools import islice
from typing import Any

from mirage.concurrency.limiter import owned_task
from mirage.io.errors import LineEnded, PipeClosed
from mirage.io.memory import check_memory, memory_room
from mirage.io.pipe import BytePipe
from mirage.observe.observer import kept_output_bytes
from mirage.shell.console.job_console import JobConsole, Outside
from mirage.shell.console.types import Channel, OwnedStream, StreamOwner


class Terminal(JobConsole):
    """A shell's screen: what its lines and its background jobs wrote,
    in the order it arrived, until a line takes it.

    A line writes here through the sink it runs with, a background job
    through ``jobs``, the line's own ``JobOutput``. A job that writes
    while no line runs waits here for the next one, as bash's job prints
    to the terminal whenever it likes. With a reader attached (a caller
    streaming the line), every chunk goes straight on to it; what it
    keeps must fit in what the workspace's ``max_memory`` has left. A
    session has one (``tty``), shared by every fork of it.

    Args:
        outside (Outside | None): for a capture (``Capture``).
    """

    def __init__(self, outside: Outside | None = None) -> None:
        super().__init__()
        self.outside = outside
        self.chunks: deque[tuple[Channel, bytes, bool]] = deque()
        self.held = 0
        self.reader: JobConsole | None = None
        self.ended = 0
        self.attaching: asyncio.Event | None = None
        self._prefix = bytearray()
        self._err_prefix = bytearray()
        # What the line's record takes of each stream: its history's
        # start, and its span's when that is longer.
        self._kept = 0
        # The chunks at the head of ``chunks`` the line's history entries
        # took, and the bytes of each channel they took in all.
        self._taken = 0
        self._marked = (0, 0)
        self._draining: asyncio.Task[None] | None = None

    @cached_property
    def jobs(self) -> "JobOutput":
        """The line's own ``JobOutput``, made once a job needs it: a nested
        line's terminal (``Held``) never does."""
        return JobOutput(JobSide(self))

    @property
    def stdout_prefix(self) -> bytes:
        """A bounded prefix of stdout handed to the current line's reader."""
        return bytes(self._prefix)

    @property
    def stderr_prefix(self) -> bytes:
        """A bounded prefix of stderr handed to the current line's reader."""
        return bytes(self._err_prefix)

    def _remember(self, channel: Channel, data: bytes) -> None:
        kept = self._prefix if channel == Channel.STDOUT else self._err_prefix
        kept.extend(data[: max(0, self._kept - len(kept))])

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        return (
            self.reader.pipe_for(channel) if self.reader is not None else None
        )

    def unread(self, channel: Channel) -> bool:
        return self.reader is not None and self.reader.unread(channel)

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Take what the line wrote.

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        await self.put(channel, data, False)

    async def put(self, channel: Channel, data: bytes, job: bool) -> None:
        """Pass a chunk to the reader, or keep it for the line; while a
        reader takes what waited (``attach``), keep it and wait. What was
        handed back to an attached reader (``hand_over``) goes to it
        first, all of it even if the writer is cancelled meanwhile: the
        reader is the line's, not the writer's.

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
            job (bool): whether a background job wrote it.

        Raises:
            LineEnded: the line ended, its reader with it, beneath the
                write.
        """
        if not data:
            return
        reader = self.reader
        if reader is not None and not self.chunks:
            self._remember(channel, data)
            ended = self.ended
            try:
                await reader.emit(channel, data)
            except PipeClosed as closed:
                if self.ended == ended:
                    raise
                raise LineEnded(closed.written) from closed
            return
        check_memory(self.held + len(data))
        self._keep(channel, data, job)
        if reader is not None:
            self.reader = None
            self._draining = owned_task(self._pass(reader))
            await asyncio.shield(self._draining)
        elif self.attaching is not None:
            await self.attaching.wait()

    async def attach(self, reader: JobConsole | None) -> None:
        """Start a line, handing a streaming caller what waited for it.

        The reader takes the chunks one at a time and becomes the line's
        only once none is left. A job that writes meanwhile lands behind
        what waited and waits until the reader is attached, so each
        writer adds at most one chunk and a noisy job cannot hold the
        line back; a line ended before that never attaches the reader.

        Args:
            reader (JobConsole | None): where the caller streams the line,
                None to collect it.
        """
        self._prefix.clear()
        self._err_prefix.clear()
        self._kept = 0 if reader is None else kept_output_bytes()
        self._taken = 0
        self._marked = (0, 0)
        if reader is None:
            self.reader = None
            return
        await self._pass(reader)

    async def _pass(self, reader: JobConsole) -> None:
        """Hand ``reader`` what waits, one chunk at a time, and make it
        the line's reader once none is left.

        Args:
            reader (JobConsole): where the caller streams the line.
        """
        ended = self.ended
        attaching = self.attaching = asyncio.Event()
        try:
            while self.chunks:
                channel, data, _ = self.chunks.popleft()
                self.held -= len(data)
                self._taken = max(0, self._taken - 1)
                self._remember(channel, data)
                await reader.emit(channel, data)
                if self.ended != ended:
                    return
            self.reader = reader
        finally:
            if self.attaching is attaching:
                self.attaching = None
            attaching.set()

    def hand_over(self, to: "Terminal") -> None:
        """Once its last line has ended, give ``to`` what is left here,
        ahead of what reached it meanwhile, and send there what jobs
        write from now on. A reader attached to ``to`` takes it before
        anything written after.

        Args:
            to (Terminal): the terminal that takes the rest.
        """
        to.chunks = self.chunks + to.chunks
        to.held += self.held
        self.chunks = deque()
        self.held = 0
        self._kept = kept_output_bytes()
        self.reader = to.jobs

    @property
    def has_job_stdout(self) -> bool:
        """Whether draining now would mix background output into stdout."""
        return any(job and c == Channel.STDOUT for c, _, job in self.chunks)

    def note(self, text: str) -> None:
        """Keep a line of the host's own on stderr, after what the line
        wrote, unless ``max_memory`` has no room left for it.

        Args:
            text (str): the note.
        """
        data = f"{text}\n".encode()
        room = memory_room()
        if room is None or self.held + len(data) <= room:
            self._keep(Channel.STDERR, data, False)

    def _keep(self, channel: Channel, data: bytes, job: bool) -> None:
        self.chunks.append((channel, data, job))
        self.held += len(data)

    def drain(self) -> tuple[bytes, bytes]:
        """What reached the terminal so far, stdout and stderr, taken out
        to be bounded and put back (``put_back``)."""
        chunks, self.chunks = self.chunks, deque()
        self.held = 0
        self._taken = 0
        return (
            b"".join(d for c, d, _ in chunks if c == Channel.STDOUT),
            b"".join(d for c, d, _ in chunks if c == Channel.STDERR),
        )

    def entry(self) -> tuple[bytes, bytes]:
        """What reached the terminal for one history entry of the line,
        since the entry before it: a line bash's reader reads as several
        commands records each with what it wrote. With a reader attached,
        what it was handed, its prefix starting again for the next."""
        if self.reader is not None:
            shown = (bytes(self._prefix), bytes(self._err_prefix))
            self._prefix.clear()
            self._err_prefix.clear()
            return shown
        fresh = list(islice(self.chunks, self._taken, None))
        self._taken = len(self.chunks)
        out = b"".join(d for c, d, _ in fresh if c == Channel.STDOUT)
        err = b"".join(d for c, d, _ in fresh if c == Channel.STDERR)
        self._marked = (self._marked[0] + len(out), self._marked[1] + len(err))
        return out, err

    def put_back(self, out: bytes, err: bytes) -> None:
        """Return drained output ahead of whatever arrived meanwhile,
        what the line's history entries took of it first.

        Args:
            out (bytes): the stdout to return.
            err (bytes): the stderr to return.
        """
        start = min(self._marked[0], len(out))
        start_err = min(self._marked[1], len(err))
        taken = [
            (channel, data, False)
            for channel, data in (
                (Channel.STDOUT, out[:start]),
                (Channel.STDERR, err[:start_err]),
            )
            if data
        ]
        rest = [
            (channel, data, False)
            for channel, data in (
                (Channel.STDOUT, out[start:]),
                (Channel.STDERR, err[start_err:]),
            )
            if data
        ]
        self.chunks = deque(taken + rest) + self.chunks
        self.held += len(out) + len(err)
        self._taken = len(taken)
        self._marked = (start, start_err)

    def take(self) -> tuple[bytes, bytes]:
        """End a line: its stdout and stderr, jobs' output among them."""
        self._end()
        return self.drain()

    def drop_line(self) -> None:
        """End an abandoned line: what it wrote goes, its jobs' stays."""
        self.chunks = deque(chunk for chunk in self.chunks if chunk[2])
        self.held = sum(len(data) for _, data, _ in self.chunks)
        self._end()

    def _end(self) -> None:
        """Detach the line's reader and let go the writers waiting on
        its attach."""
        self.reader = None
        self._prefix.clear()
        self._err_prefix.clear()
        self._taken = 0
        self._marked = (0, 0)
        self.ended += 1
        if self.attaching is not None:
            self.attaching.set()
            self.attaching = None


class Capture(Terminal):
    """What a command substitution writes, kept for its value.

    A value that goes whole into a variable may hold ``limit`` bytes.
    Past them the variable would refuse it, so nothing more is kept:
    ``full`` ends the substitution, as bash's ends once bash fails to
    allocate its value, and what writes on finds its reader gone.

    Args:
        limit (int | None): the most bytes the value may hold, None for
            no limit.
        full (Callable[[], None]): called once the value passes it.
        outside (Outside | None): the streams the substitution's shell was
            handed from around it, and where they go on.
        errors (Callable[[bytes], Awaitable[None]] | None): writes to its
            shell's own stderr, which is its too; None keeps what it says
            for its shell to write.
    """

    def __init__(
        self,
        limit: int | None = None,
        full: Callable[[], None] = lambda: None,
        outside: Outside | None = None,
        errors: Callable[[bytes], Awaitable[None]] | None = None,
    ) -> None:
        super().__init__(outside)
        self.limit = limit
        self.errors = errors
        self.over = False
        self._full = full
        # What went to ``errors``, which its shell keeps as this keeps the rest.
        self._said = 0
        # The value so far: the output less its NUL bytes and the newlines
        # it ends in, which count once anything follows them.
        self._size = 0
        self._newlines = 0

    async def put(self, channel: Channel, data: bytes, job: bool) -> None:
        if channel == Channel.STDOUT and self.limit is not None:
            if not self.over and self._grown(data) > self.limit:
                self.over = True
                self.chunks = deque(
                    held for held in self.chunks if held[0] != Channel.STDOUT
                )
                self.held = sum(len(kept) for _, kept, _ in self.chunks)
                self._full()
                # What was asked to end ends here, not where it waits next.
                await asyncio.sleep(0)
            if self.over:
                raise PipeClosed()
        check_memory(self.held + self._said + len(data))
        if channel == Channel.STDERR and self.errors is not None:
            self._said += len(data)
            await self.errors(data)
        else:
            await super().put(channel, data, job)

    def _grown(self, data: bytes) -> int:
        """The value's size with a chunk at its end.

        Args:
            data (bytes): the chunk.
        """
        end = len(data.rstrip(b"\n\0"))
        if end:
            self._size += self._newlines + end - data.count(0, 0, end)
            self._newlines = 0
        self._newlines += data.count(b"\n", end)
        return self._size


class Held(Terminal):
    """What a line inside another wrote, kept until its policies have judged
    it. Each stream grows in one buffer, so a big output is not there twice
    when they ask for it whole.
    """

    def __init__(self) -> None:
        super().__init__()
        self._out, self._err = BytesIO(), BytesIO()

    def _keep(self, channel: Channel, data: bytes, job: bool) -> None:
        (self._out if channel == Channel.STDOUT else self._err).write(data)
        self.held += len(data)

    def drain(self) -> tuple[bytes, bytes]:
        out, err = self._out.getvalue(), self._err.getvalue()
        self._out, self._err = BytesIO(), BytesIO()
        self.held = 0
        return out, err


class JobSide(JobConsole):
    """Where the background jobs write on a terminal.

    Args:
        terminal (Terminal): the terminal.
    """

    def __init__(self, terminal: Terminal) -> None:
        super().__init__()
        self.terminal = terminal
        self.outside = terminal.outside

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Take what a job wrote.

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        await self.terminal.put(channel, data, True)


class JobOutput(JobConsole):
    """Where the background jobs one shell (a line, a subshell, a job,
    a substitution, a pipe stage) starts write.

    Into the statement that shell is running, among what the statement
    writes, so the two keep the order they were written in; when it runs
    none (between statements, or once it has ended), on to where the
    shell itself writes. A session's ``job_output`` is None in a typed
    line, whose jobs write through its terminal's ``jobs``.

    Args:
        target (JobConsole): where the shell writes.
        own (StreamOwner | None): the terminal of a forked shell. Its
            streams (``exec 3>&1``) are the ones the shell was given, so
            past the shell they are its stdout and stderr.
    """

    def __init__(
        self, target: JobConsole, own: StreamOwner | None = None
    ) -> None:
        super().__init__()
        self.target = target
        self.own = own
        self.recorder: JobConsole | None = None
        self._taken: list[JobConsole] = []
        self._tail: asyncio.Future[Any] | None = None
        self._turns = 0

    def hold_until(self, after: asyncio.Future[None]) -> None:
        """Keep what jobs write from now behind ``after``, in the order
        they write: a statement that stops recording them still lands
        what it recorded first.

        Args:
            after (asyncio.Future[None]): resolved once that has landed.
        """
        self._queue(
            after if self._tail is None else asyncio.gather(self._tail, after)
        )

    def _queue(self, turn: asyncio.Future[Any]) -> None:
        self._turns += 1
        self._tail = turn
        turn.add_done_callback(self._turned)

    def _turned(self, turn: asyncio.Future[Any]) -> None:
        self._turns -= 1
        if self._turns == 0:
            self._tail = None

    async def _in_turn(self, write: Callable[[], Awaitable[None]]) -> None:
        """Run ``write`` once every write queued before it has run.

        Args:
            write (Callable[[], Awaitable[None]]): the write.
        """
        before = self._tail
        done: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._queue(done)
        try:
            if before is not None:
                await asyncio.shield(before)
            await write()
        finally:
            if not done.done():
                done.set_result(None)

    def _destination(self) -> JobConsole:
        return self.recorder if self.recorder is not None else self.target

    def record(self, recorder: JobConsole) -> Callable[[], None]:
        """Send what jobs write into ``recorder`` until the returned call
        puts back what was there before.

        That call also ends every recording begun inside this one: a run
        its caller abandoned (timeout's) can end after the caller has, and
        then has nothing left to put back.

        Args:
            recorder (JobConsole): where jobs write meanwhile.
        """
        held = self.recorder
        depth = len(self._taken)
        self._taken.append(recorder)
        self.recorder = recorder

        def leave() -> None:
            if len(self._taken) <= depth or self._taken[depth] is not recorder:
                return
            del self._taken[depth:]
            self.recorder = held

        return leave

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Write what a job wrote where it belongs now.

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        if self._tail is None:
            await self._destination().emit(channel, data)
        else:
            await self._in_turn(
                lambda: self._destination().emit(channel, data)
            )

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        """Write what a job wrote to a stream a level owns, keeping the
        stream.

        Args:
            stream (OwnedStream): the stream the bytes were written to.
            data (bytes): the bytes.
        """
        if self._tail is None:
            await self._send(stream, data)
        else:
            await self._in_turn(lambda: self._send(stream, data))

    async def _send(self, stream: OwnedStream, data: bytes) -> None:
        if self.recorder is None and stream.owner is self.own:
            await self.target.emit(stream.channel, data)
        else:
            await self._destination().emit_to(stream, data)

    def passes(
        self, streams: set[Channel | OwnedStream]
    ) -> set[Channel | OwnedStream]:
        """Which of the writes of the shell this leads to (``target``),
        or the streams above it, a job's streams reach: a shell passes
        them on, its own (``own``) on their channel, a redirect
        (``JobRoute``) through its descriptors.

        Args:
            streams (set[Channel | OwnedStream]): what the job writes.
        """
        return {
            stream.channel
            if not isinstance(stream, Channel) and stream.owner is self.own
            else stream
            for stream in streams
        }


class Tee(JobConsole):
    """A job's output, kept in its own console and copied to where the
    shell that started it writes.

    Args:
        console (JobConsole): the job's console.
        copy (JobConsole): where the shell writes.
    """

    def __init__(self, console: JobConsole, copy: JobConsole) -> None:
        super().__init__()
        self.console = console
        self.copy = copy

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Write to both.

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        await self.console.emit(channel, data)
        await self.copy.emit(channel, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        """Write to both, the copy keeping the stream.

        Args:
            stream (OwnedStream): the stream the bytes were written to.
            data (bytes): the bytes.
        """
        await self.console.emit(stream.channel, data)
        await self.copy.emit_to(stream, data)
