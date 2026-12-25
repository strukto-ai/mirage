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

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass

from mirage.io.pipe import BytePipe
from mirage.shell.bytes import encode_text
from mirage.shell.console.constants import END_OF_CONSOLE
from mirage.shell.console.ram import RAMConsoleStore
from mirage.shell.console.store import ConsoleStore
from mirage.shell.console.types import (
    Channel,
    ConsoleChunk,
    OwnedStream,
    ReadResult,
    StreamOwner,
)


@dataclass(frozen=True, slots=True)
class Outside:
    """What is around a pipe or a capture a child shell writes into: the
    streams the child was handed that are not of its making (``3>&1`` on
    a group around the pipeline), which it writes past the pipe.

    Args:
        console (JobConsole): where those streams go on.
        owners (frozenset[StreamOwner]): who owns them.
    """

    console: JobConsole
    owners: frozenset[StreamOwner]


class JobConsole:
    """Everything one job has printed, readable from any position.

    A job writes here as it runs, and any number of readers consume at
    their own pace. A reader's whole state is one integer, so readers
    cost nothing, may join late, and may disappear without the console
    noticing.

    Args:
        store (ConsoleStore | None): where chunks live. Defaults to
            memory, which is the right home whenever the job and its
            readers share a process.
        finished (bool): whether the job has already ended, set when
            rebuilding a finished console from a snapshot.
    """

    # Whether what this console takes on stderr goes where its stdout goes
    # (``2>&1``): a redirect level's, set when its descriptors are opened;
    # a job's own console keeps them apart. The session's ``exec`` stdout
    # and stderr bindings as the level began running, which the join holds
    # under (``joined``).
    joins_errors: bool = False
    exec_streams: tuple[str | None, str | None] = (None, None)
    outside: Outside | None = None

    def __init__(
        self, store: ConsoleStore | None = None, finished: bool = False
    ) -> None:
        self._store = store if store is not None else RAMConsoleStore()
        self._finished = finished
        self._process: str | None = None

    @property
    def process(self) -> str | None:
        """The id of the process whose output this is, as text."""
        return self._process

    def joined(self, exec_stdout: str | None, exec_stderr: str | None) -> bool:
        """Whether a program writing here now writes its stderr where its
        stdout goes: the level joined the two, and no ``exec`` it ran since
        pointed either elsewhere (``{ exec 2>f; prog; } 2>&1``). A binding
        made before the level stays under it (``exec >log; prog 2>&1``).

        Args:
            exec_stdout (str | None): the session's ``exec`` stdout binding.
            exec_stderr (str | None): its ``exec`` stderr binding.
        """
        return self.joins_errors and self.exec_streams == (
            exec_stdout,
            exec_stderr,
        )

    def unread(self, channel: Channel) -> bool:
        """Whether the reader of what a writer puts on ``channel`` has
        left, however many commands hand it on (``xargs``, ``nohup``).

        Args:
            channel (Channel): the stream written.
        """
        pipe = self.pipe_for(channel)
        return pipe is not None and pipe.closed_reader

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        """The pipe that reads what this console takes on ``channel``,
        which a writer drains to keep pace with its reader; None when no
        pipe reads it.

        Args:
            channel (Channel): the stream written.
        """
        return None

    def bind_process(self, process: str) -> None:
        """Associate this job's output with its one managed process.

        Args:
            process (str): the process's id, as text.
        """
        if self._process is not None and self._process != process:
            raise ValueError("console already belongs to another process")
        self._process = process

    @property
    def store(self) -> ConsoleStore:
        """Where this console's chunks live.

        A job's console is the one its job store names, which every
        workspace on that store reads and ends.
        """
        return self._store

    @property
    def finished(self) -> bool:
        """Whether this process has seen the job end.

        Reflects the CONTROL chunk this console wrote or restored. With a
        shared store, a job ended by another process is observed by
        reading, not through this flag.
        """
        return self._finished

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Append output produced by the job.

        Ignored once the job has ended, so a runner still unwinding after
        a kill cannot append past the ending chunk and strand readers
        that already stopped following. Ignored too once the store is
        closed: the console was discarded, and a Redis store written
        after close would open a client that nothing closes.

        Args:
            channel (Channel): which stream the bytes came from.
            data (bytes): the payload.
        """
        if self._finished or self._store.closed:
            return
        await self._store.append(channel, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        """Append output written to a stream a level owns: past this
        console when the stream is of the shell outside, else on its
        channel.

        Args:
            stream (OwnedStream): the stream the bytes were written to.
            data (bytes): the payload.
        """
        if self.outside is not None and stream.owner in self.outside.owners:
            await self.outside.console.emit_to(stream, data)
        else:
            await self.emit(stream.channel, data)

    async def finish(self, outcome: str) -> None:
        """Record how the job ended and release every waiting reader.

        Idempotent, so a job killed while it was already exiting does not
        get two endings.

        Args:
            outcome (str): ``exit:<code>`` or ``killed``.
        """
        if self._finished:
            return
        self._finished = True
        if self._store.closed:
            return
        await self._store.append(Channel.CONTROL, encode_text(outcome))

    async def read_from(
        self, seq: int, limit: int | None = None
    ) -> ReadResult:
        """Read chunks at or after a cursor.

        Args:
            seq (int): cursor to read from.
            limit (int | None): most chunks to return, or None for all.
        """
        return await self._store.read_from(seq, limit)

    async def follow(self, seq: int = 0) -> AsyncIterator[ConsoleChunk]:
        """Yield chunks as they arrive, ending when the job does.

        Ends on a closed store as well as on the job's ending chunk: a
        discarded console will never produce either, and waking once
        would only send this loop back to waiting.

        Args:
            seq (int): cursor to start from. The default replays the
                console from the beginning.
        """
        while True:
            chunks, seq, _ = await self._store.read_from(seq)
            for chunk in chunks:
                yield chunk
                if chunk.channel == Channel.CONTROL:
                    return
            await self._store.wait(seq)
            if self._store.closed:
                return

    async def wait_finished(self) -> None:
        """Return once the job has ended.

        Safe to await from a different thread and event loop than the one
        running the job, which is what makes it the join point for kill
        and for ``wait``. Returns on a closed store too, so a console
        discarded while someone was joining on it does not strand them.
        """
        seq = 0
        while True:
            chunks, seq, _ = await self._store.read_from(seq)
            if any(c.channel == Channel.CONTROL for c in chunks):
                return
            await self._store.wait(seq)
            if self._store.closed:
                return

    async def outcome(self) -> str | None:
        """How the job ended, or None while no ending is stored.

        Reads only the last chunk, wherever the store keeps it: a read
        past the end answers the console's length, and the ending is
        always the last chunk. This is how a workspace learns how
        another one's job ended.
        """
        _, end, _ = await self._store.read_from(END_OF_CONSOLE)
        if end == 0:
            return None
        chunks, _, _ = await self._store.read_from(end - 1, 1)
        last = chunks[-1] if chunks else None
        if last is None or last.channel != Channel.CONTROL:
            return None
        return last.data.decode()

    async def snapshot(self, channel: Channel | None = None) -> bytes:
        """Join everything the job has printed so far.

        Args:
            channel (Channel | None): restrict to one stream. The default
                joins stdout and stderr in the order they were produced,
                and omits the CONTROL chunk, which is status rather than
                output.
        """
        chunks, _, _ = await self._store.read_from(0)
        if channel is None:
            return b"".join(
                c.data for c in chunks if c.channel != Channel.CONTROL
            )
        return b"".join(c.data for c in chunks if c.channel == channel)

    async def close(self) -> None:
        """Release the underlying store."""
        await self._store.close()
