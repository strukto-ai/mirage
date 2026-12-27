import asyncio
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from types import AsyncGeneratorType
from weakref import WeakKeyDictionary

from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import PipeClosed
from mirage.io.yield_budget import run_first

CAPACITY = 4 * CHUNK_SIZE
READER_TURNS = 16


class BytePipe:
    """One reader and bounded asynchronous writes.

    A completed write means the pipe accepted the bytes. ``drain`` waits
    for their consumption. Closing either endpoint wakes blocked writers;
    ending the producer lets the reader consume the remaining bytes first.

    Args:
        capacity (int): the most bytes held before a write waits.
        gate (Callable[[], Awaitable[None]] | None): awaited before each
            write and read, to hold a paused job.
        shell (bool): a pipe between two commands of a shell line, whose
            writer may go on once its reader left (``runs_on``).

    Attributes:
        unread (Callable[[], bool] | None): whether nobody reads any more
            what the reader hands on, for a pipe that relays a command's
            output: its writer is refused then, as one writing there
            itself is.
        drains_to_eof (bool): the active reader committed to consuming stdin.
        run_on_room (int | None): space left while the executor accounts
            for writes after reader exit, otherwise None.
        feeders (list[BytePipe]): the pipes the writer may read: its
            stdin, the ``<( )`` files of the command writing now and those
            open where the pipe was made.
        fed_unsteadily (bool): the writer reads an input that is no pipe
            of a shell line, which may wait on anything.
        shared (bool): commands read here in turn, through something that
            outlasts each of them and calls ``check_reader`` and
            ``note_reader`` for them (an ``AsyncLineIterator``, a ``<( )``).
        feeds (BytePipe | None): the pipe the pipeline's stage reading here
            writes.
        read_last (bool): that stage is the pipeline's last.
        passed_on (bool): only the shell reads here, to pass it on.
        onward (BytePipe | None): the pipe it passes it on to, if any.
    """

    def __init__(
        self,
        capacity: int = CAPACITY,
        gate: Callable[[], Awaitable[None]] | None = None,
        shell: bool = False,
    ) -> None:
        if (
            isinstance(capacity, bool)
            or not isinstance(capacity, int)
            or not CHUNK_SIZE <= capacity <= 2**53 - 1
        ):
            raise ValueError(
                "pipe capacity must be an integer from 16384 to 9007199254740991"
            )
        self._capacity = capacity
        self._gate = gate
        self._shell = shell
        self.unread: Callable[[], bool] | None = None
        self.drains_to_eof = False
        self.run_on_room: int | None = None
        self.feeders: list[BytePipe] = []
        self.fed_unsteadily = False
        self.shared = False
        self.feeds: BytePipe | None = None
        self.read_last = False
        self.passed_on = False
        self.onward: BytePipe | None = None
        self._reader: _Writer | None = None
        self._started = False
        self._paced = 0
        self._begun = 0
        self._writing = 0
        self._left = False
        self._begun_by_then: int | None = None
        self._later: int | None = None
        self._chunks: deque[bytes] = deque()
        self._bytes = 0
        self._ended = False
        self._reader_closed = False
        self._reading = False
        self._waiting = False
        self._delivered = 0
        self._given = 0
        self._accepted = 0
        self._failure: BaseException | None = None
        self._changed = asyncio.Event()

    @property
    def buffered_bytes(self) -> int:
        return self._bytes

    @property
    def closed_reader(self) -> bool:
        if (
            not self._reader_closed
            and self.unread is not None
            and self.unread()
        ):
            self.close_reader()
        return self._reader_closed

    @property
    def capacity(self) -> int:
        return self._capacity

    def _upstream(self) -> Iterator["BytePipe"]:
        """The pipes that feed this one, directly or through others, each
        once: nested pipelines share theirs."""
        seen: set[BytePipe] = set()
        pending = list(self.feeders)
        while pending:
            pipe = pending.pop()
            if pipe not in seen:
                seen.add(pipe)
                pending.extend(pipe.feeders)
                yield pipe

    def begin_writer(
        self, steady: bool, relayed: "BytePipe | None" = None
    ) -> None:
        """Note a command starting to write here. A write between two of
        them (a loop's builtins, a job) counts as several new ones'.

        Args:
            steady (bool): its output waits on nothing but storage and
                its input (``OutputStream.steady``).
            relayed (BytePipe | None): the pipe it passes on, whose
                writer it waits on instead.
        """
        self._begun += 1
        self._writing += 1
        if relayed is not None:
            self.feeders.append(relayed)
            relayed.onward = self
        elif not steady:
            self._paced += 1

    def end_writer(
        self, steady: bool, relayed: "BytePipe | None" = None
    ) -> None:
        """Note that a command has written all it will.

        Args:
            steady (bool): what it was begun with.
            relayed (BytePipe | None): what it was begun with.
        """
        self._writing -= 1
        if relayed is not None:
            self.feeders.remove(relayed)
        elif not steady:
            self._paced -= 1

    def runs_on(self) -> bool:
        """Whether a steady command goes on writing here once the reader
        left (``run_on``): on a shell's pipe, unless what it reads may
        wait on a program, the network or an input that is no pipe."""
        return (
            self._shell
            and not self.fed_unsteadily
            and not any(
                pipe._paced > 0 or pipe.fed_unsteadily
                for pipe in self._upstream()
            )
        )

    def run_on(self, ahead: int) -> None:
        """Let the command writing here go on though its reader left, as a
        writer process does into a kernel pipe's buffer. What was written
        by then was on its way to it, so it ends with a broken pipe only
        once it passes the room the buffer had, or was handed what came
        later (``handed_later``): at its next write (``take_room``), or
        when it reads on without one (``check_reader``).

        Args:
            ahead (int): the bytes its reader was handed last, which
                count as unread.
        """
        self.run_on_room = self._capacity
        self.take_room(ahead)

    def take_room(self, size: int) -> None:
        """Count bytes written once the reader left against the room the
        buffer had, or refuse them.

        Args:
            size (int): how many.
        """
        self.check_remaining(size)
        if size and any(feeder.handed_later() for feeder in self.feeders):
            raise PipeClosed()
        if self.run_on_room is not None:
            self.run_on_room -= size

    def stop_run_on(self) -> None:
        """End ``run_on``, leaving what is left of its input to the next
        command."""
        self.run_on_room = None

    def _leave(self) -> None:
        """Note that the reader left: what the commands begun by now write
        into the pipes that feed this one is told from what comes later.
        A pipe passed on loses its reader with the one it goes on to,
        which told them first."""
        if self._left:
            return
        self._left = True
        if self._ended or (self.onward is not None and self.onward._left):
            return
        self.settle()

    def settle(self) -> None:
        """Count what has been written by now into the pipes that feed this
        one as written by the time the reader left."""
        for pipe in self._upstream():
            pipe._begun_by_then, pipe._later = pipe._begun, None
            pipe._changed.set()

    async def settled(self) -> None:
        """Wait for the turn after which nothing more counts as written by
        the time the reader left (``settle``), so that whoever waits for
        the reader's process to end writes later."""
        if self._ended:
            return
        # The writer wakes, goes on and settles: a turn each (`_run_on`).
        for _ in range(3):
            await run_first()

    def handed_later(self) -> bool:
        """Whether the reader was handed bytes that came after a reader
        further down the line left."""
        return self._later is not None and self._given > self._later

    def reader_ends(self) -> bool:
        """Whether the command that asks, which reads here, goes on past
        its own reader (``run_on``) and was handed bytes that came after
        it, so its next write is refused."""
        reader = _WRITER.get()
        pipe = None if reader is None else reader.pipe
        return (
            pipe is not None
            and pipe.run_on_room is not None
            and self.handed_later()
        )

    def check_reader(self) -> None:
        """End the command that comes back to read here if it has come to
        its end (``reader_ends``) without a write."""
        if self.reader_ends():
            raise PipeClosed()

    def note_reader(self) -> None:
        """Note the command that takes what comes here next (``writes_to``),
        which may have to wait for it. One that writes for nobody
        (``_unheard``) tells whoever waits for a job on a pipe up the
        line, too."""
        reader = _WRITER.get()
        if reader is self._reader:
            return
        self._reader = reader
        if self._unheard():
            for pipe in (self, *self._upstream()):
                pipe._changed.set()

    def _idle(self) -> bool:
        """Whether whoever reads here waits for more to come."""
        return self._waiting and not self._chunks

    def _unheard(self) -> bool:
        """Whether the command reading here writes for nobody: the reader
        of its pipe, or one further down the line, left."""
        seen: set[BytePipe] = set()
        reader = self._reader
        while reader is not None:
            pipe = reader.pipe
            if pipe is None or pipe in seen:
                return False
            if pipe.closed_reader:
                return True
            seen.add(pipe)
            reader = pipe._reader
        return False

    def check_remaining(self, remaining: int) -> None:
        """Stop a copy that cannot fit after its reader has left.

        Args:
            remaining (int): bytes still to copy, known by the source.
        """
        if self.run_on_room is not None and remaining > self.run_on_room:
            raise PipeClosed()

    def _downstream(self) -> Iterator["BytePipe"]:
        """This pipe and those down the line, up to one whose reader
        left."""
        pipe: BytePipe | None = self
        while pipe is not None:
            yield pipe
            pipe = None if pipe.closed_reader else pipe.onward or pipe.feeds

    def _calm(self) -> bool:
        """Whether every reader down the line waits for more to come, or
        left."""
        return all(
            pipe.closed_reader or pipe._idle() for pipe in self._downstream()
        )

    async def readers_first(self) -> None:
        """Let the readers down the line go first as a program that writes
        here starts: a process takes longer to start than they take to read
        what was written by then, and to leave. They start themselves while
        the first program does, so it gives them one turn only, unless the
        pipeline's last command reads here. The shell alone passing it on
        to no pipe leaves nobody to wait for."""
        read = self
        while read.passed_on:
            if read.onward is None:
                return
            read = read.onward
        starting = not (read._started or read.read_last)
        read._started = True
        for _ in range(1 if starting else READER_TURNS):
            if self._calm():
                return
            await run_first()

    async def write(self, data: bytes) -> None:
        """Accept bytes in bounded chunks, waiting for available capacity.

        Args:
            data (bytes): bytes owned by the caller.
        """
        if self._gate is not None:
            await self._gate()
        if not self._writing:
            self._begun += 2
        for start in range(0, len(data), CHUNK_SIZE):
            chunk = data[start : start + CHUNK_SIZE]
            if self.closed_reader:
                raise PipeClosed(start)
            while (
                self._bytes + len(chunk) > self._capacity
                and not self._reader_closed
                and not self._ended
            ):
                self._changed.clear()
                await self._changed.wait()
            if self._reader_closed or self._ended:
                raise PipeClosed(start)
            if (
                self._later is None
                and self._begun_by_then is not None
                and (
                    self._begun > self._begun_by_then
                    or any(feeder.handed_later() for feeder in self.feeders)
                )
            ):
                self._later = self._delivered
            self._chunks.append(chunk)
            self._bytes += len(chunk)
            self._delivered += 1
            self._changed.set()

    async def drain(self) -> None:
        """Wait until the reader consumes accepted writes or closes."""
        while self._accepted < self._delivered and not self._reader_closed:
            self._changed.clear()
            await self._changed.wait()

    async def handed(self) -> None:
        """Wait until the reader has been handed every accepted write, or
        closes: unlike ``drain``, not until it comes back for more."""
        while self._given < self._delivered and not self._reader_closed:
            self._changed.clear()
            await self._changed.wait()

    def end(self, error: BaseException | None = None) -> None:
        """Close the writer, preserving buffered bytes and a late failure.

        Args:
            error (BaseException | None): failure delivered after buffered bytes.
        """
        if not self._ended:
            self._failure = error
            self._ended = True
            self._changed.set()

    def close_reader(self) -> None:
        self._leave()
        self._reader_closed = True
        self._chunks.clear()
        self._bytes = 0
        self._changed.set()

    def release(self) -> None:
        self.close_reader()

    async def asked(self) -> None:
        """Wait until the reader first asks for bytes or closes."""
        while not (self._reading or self._reader_closed):
            self._changed.clear()
            await self._changed.wait()

    async def reader_gone(self) -> None:
        """Wait until nobody waits for a job left to write here: the
        reader closes, or waits for more only to write it for nobody
        (``_unheard``), and the job was started beside more than one
        command that wrote. It may never end, nor write, and a single
        command's reader waits as for any input."""
        while not (
            self._reader_closed
            or (self._begun > 1 and self._idle() and self._unheard())
        ):
            self._changed.clear()
            await self._changed.wait()

    async def stream(self, joined: bool = False) -> AsyncIterator[bytes]:
        """Read once; abandoning the iterator closes its endpoint.

        Args:
            joined (bool): take everything buffered in each read, as a
                kernel pipe's read does, for a reader that keeps no write
                boundaries: one behind a writer that filled the pipe wakes
                once for the lot rather than once per chunk. Otherwise
                each read is one chunk as written.
        """
        if self._reading:
            raise RuntimeError("byte pipe already has a reader")
        self._reading = True
        self._changed.set()
        try:
            if not self.shared:
                self.note_reader()
            while not self._reader_closed:
                if self._chunks:
                    count = len(self._chunks) if joined else 1
                    # What came later never joins what came by then.
                    if self._later is not None and self._later > self._given:
                        count = min(count, self._later - self._given)
                    if count == 1:
                        chunk = self._chunks.popleft()
                    elif count == len(self._chunks):
                        chunk = b"".join(self._chunks)
                        self._chunks.clear()
                    else:
                        chunk = b"".join(
                            self._chunks.popleft() for _ in range(count)
                        )
                    self._bytes -= len(chunk)
                    self._changed.set()
                    if self._gate is not None:
                        await self._gate()
                    self._given += count
                    self._changed.set()
                    yield chunk
                    self._accepted += count
                    self._changed.set()
                    if not self.shared:
                        self.check_reader()
                        self.note_reader()
                elif self._ended:
                    if self._failure is not None:
                        raise self._failure
                    return
                else:
                    self._changed.clear()
                    self._waiting = True
                    await self._changed.wait()
                    self._waiting = False
        finally:
            self.release()


@dataclass(slots=True, eq=False)
class _Writer:
    """A command whose output is pulled into a pipe (``writes_to``).

    Args:
        pipe (BytePipe | None): the pipe, None once it was pulled for the
            last time.
    """

    pipe: BytePipe | None


# The command whose output is pulled by what runs now.
_WRITER: ContextVar[_Writer | None] = ContextVar("mirage_writer", default=None)


@contextmanager
def writes_to(pipe: BytePipe | None) -> Iterator[None]:
    """Pull a command that writes to ``pipe``, which the pipes it reads
    meanwhile know it by (``BytePipe.reader_ends``).

    Args:
        pipe (BytePipe | None): the pipe, None for a command that writes
            to none, or goes on once nobody reads it (``tee -p``).
    """
    writer = None if pipe is None else _Writer(pipe)
    token = _WRITER.set(writer)
    try:
        yield
    finally:
        _WRITER.reset(token)
        if writer is not None:
            writer.pipe = None


# The pipe of a shell line each stage's stream reads, by the stream.
_READERS: WeakKeyDictionary[AsyncIterator[bytes], BytePipe] = (
    WeakKeyDictionary()
)


def reads_pipe(stream: AsyncIterator[bytes], pipe: BytePipe) -> None:
    """Note the pipe of a shell line that ``stream`` reads.

    Args:
        stream (AsyncIterator[bytes]): a stage's input, or what passes it
            on (``inherit_pipe_reader``).
        pipe (BytePipe): the pipe.
    """
    _READERS[stream] = pipe


def pipe_read_by(
    stream: bytes | AsyncIterator[bytes] | None,
) -> BytePipe | None:
    """The pipe of a shell line ``stream`` reads (``reads_pipe``), None
    when it reads none.

    Args:
        stream (bytes | AsyncIterator[bytes] | None): the stream.
    """
    return (
        _READERS.get(stream)
        if isinstance(stream, AsyncGeneratorType)
        else None
    )
