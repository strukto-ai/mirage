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

from collections.abc import AsyncIterator, Awaitable, Callable
from types import AsyncGeneratorType
from weakref import WeakKeyDictionary

from mirage.io.async_line_iterator import SharedInput
from mirage.io.memory import check_memory
from mirage.io.pipe import CAPACITY, BytePipe
from mirage.io.types import ByteSource
from mirage.shell.console.job_console import JobConsole, Outside
from mirage.shell.console.types import Channel, OwnedStream

_READERS: WeakKeyDictionary[AsyncIterator[bytes], BytePipe] = (
    WeakKeyDictionary()
)


def _pipe_reader_of(stdin: ByteSource | None) -> BytePipe | None:
    given = stdin.lines.input if isinstance(stdin, SharedInput) else stdin
    return (
        _READERS.get(given) if isinstance(given, AsyncGeneratorType) else None
    )


def inherit_pipe_reader(
    stdin: ByteSource, reader: AsyncIterator[bytes]
) -> None:
    """Carry the input pipe through a transparent rechunking reader.

    Args:
        stdin (ByteSource): the original input, possibly shared.
        reader (AsyncIterator[bytes]): the wrapper yielding the same bytes.
    """
    pipe = _pipe_reader_of(stdin)
    if pipe is not None:
        _READERS[reader] = pipe


def mark_pipe_reader_draining(
    stdin: ByteSource | None,
) -> Callable[[], None] | None:
    """Mark a live EOF consumer until it exits, even on shared stdin.

    Args:
        stdin (ByteSource | None): input selected for the full scan.

    Returns:
        A callback to release the mark on exit, or None without a live pipe.
    """
    pipe = _pipe_reader_of(stdin)
    if pipe is None or pipe.closed_reader:
        return None
    pipe.drains_to_eof = True

    def release() -> None:
        pipe.drains_to_eof = False

    return release


class PipeConsole(JobConsole):
    """Route a shell's piped channels through the shared bounded byte pipe.

    Stderr that is not piped goes on to ``errors`` as it is written, as a
    pipeline stage's goes to the shell's own fd 2, or is kept here,
    checked against the workspace's memory, when there is none.

    Args:
        pipe_stderr (bool): stderr goes into the pipe too (``|&``).
        buffer_bytes (int): the pipe's capacity.
        gate (Callable[[], Awaitable[None]] | None): awaited before a
            write, to hold a paused job.
        errors (JobConsole | None): where stderr that is not piped goes.
        ordered (bool): the last stage's, whose stdout reaches the
            shell's own fd (``errors``) as bash writes it there directly:
            stderr waits until the stdout written before it has been
            handed on, so the two keep their order where they meet
            (``{ a | b; } 2>&1``), never until a reader downstream asks
            for more; and once that fd's reader has left, a write of
            stdout is refused, as bash's is.
        outside (Outside | None): the streams a writer here was handed
            from around the pipe, and where they go on.
    """

    def __init__(
        self,
        pipe_stderr: bool = False,
        buffer_bytes: int = CAPACITY,
        gate: Callable[[], Awaitable[None]] | None = None,
        errors: JobConsole | None = None,
        ordered: bool = False,
        outside: Outside | None = None,
    ) -> None:
        super().__init__()
        self.outside = outside
        self._pipe_stderr = pipe_stderr
        self._pipe = BytePipe(buffer_bytes, gate, shell=True)
        self._errors = errors
        self._ordered = ordered
        self._shell_fd = errors if ordered else None
        self._held = 0

    async def emit(self, channel: Channel, data: bytes) -> None:
        if channel == Channel.STDOUT or self._pipe_stderr:
            fd = (
                self._shell_fd.pipe_for(Channel.STDOUT)
                if self._shell_fd is not None and channel == Channel.STDOUT
                else None
            )
            if fd is not None and fd.closed_reader:
                self._pipe.close_reader()
            await self._pipe.write(data)
            return
        if (
            channel == Channel.STDERR
            and self._ordered
            and self._errors is not None
        ):
            # The wait can see the pipeline fail and go quiet, so where
            # the stderr goes is decided after it.
            await self._pipe.handed()
        if channel == Channel.STDERR and self._errors is not None:
            if not self.finished and not self.store.closed:
                await self._errors.emit(channel, data)
        else:
            if channel == Channel.STDERR:
                self._held += len(data)
                check_memory(self._held)
            await super().emit(channel, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        if (
            self._ordered
            and self.outside is not None
            and stream.owner in self.outside.owners
        ):
            # Behind the stdout written before it, as stderr goes.
            await self._pipe.handed()
        await super().emit_to(stream, data)

    def quiet(self) -> None:
        """Keep stderr here from now on, for a pipeline that is failing:
        what its stages say after it fails goes with it, as before."""
        self._errors = None
        self.outside = None

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        return (
            self._pipe
            if channel == Channel.STDOUT or self._pipe_stderr
            else None
        )

    async def drain(self) -> None:
        await self._pipe.drain()

    @property
    def closed_reader(self) -> bool:
        return self._pipe.closed_reader

    async def reader_gone(self) -> None:
        await self._pipe.reader_gone()

    def end(self, error: BaseException | None = None) -> None:
        self._pipe.end(error)

    def close_reader(self) -> None:
        self._pipe.close_reader()

    def stream(self) -> AsyncIterator[bytes]:
        reader = self._pipe.stream(joined=True)
        _READERS[reader] = self._pipe
        return reader

    def reads(
        self, stdin: ByteSource | None, substitutions: list[BytePipe]
    ) -> None:
        """Name the inputs this pipe's writer reads, so the writer goes on
        past a reader that left only while they are steadily fed too
        (``BytePipe.runs_on``): its stdin, which may wait on anything
        unless it is none, bytes or another shell pipe, and the ``<( )``
        open where it runs, which it may read by path.

        Args:
            stdin (ByteSource | None): the writer's input.
            substitutions (list[BytePipe]): the pipes of those ``<( )``
                (``EvaluationContext.substitution_pipes``).
        """
        self._pipe.feeders.extend(substitutions)
        given = stdin.lines.input if isinstance(stdin, SharedInput) else stdin
        if given is None or isinstance(given, bytes):
            return
        feeder = _pipe_reader_of(stdin)
        if feeder is None:
            self._pipe.fed_unsteadily = True
        else:
            self._pipe.feeders.append(feeder)
