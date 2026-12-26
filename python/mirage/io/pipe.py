import asyncio
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable

from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import PipeClosed

CAPACITY = 4 * CHUNK_SIZE


class BytePipe:
    """One reader and bounded asynchronous writes.

    A completed write means the pipe accepted the bytes. ``drain`` waits
    for their consumption. Closing either endpoint wakes blocked writers;
    ending the producer lets the reader consume the remaining bytes first.

    Args:
        capacity (int): the most bytes held before a write waits.
        gate (Callable[[], Awaitable[None]] | None): awaited before each
            write and read, to hold a paused job.
        shell (bool): a pipe between two commands of a shell line, which
            a steadily fed writer goes on filling once its reader left
            (``runs_on``), as a writer process fills a kernel pipe.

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
        jobs (bool): the writer started a job, which writes here too and
            may never end.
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
        self._steady = True
        self._first_steady = False
        self._commands = 0
        self._begun = 0
        self._taken = 0
        self.feeders: list[BytePipe] = []
        self.fed_unsteadily = False
        self.jobs = False
        self._chunks: deque[bytes] = deque()
        self._bytes = 0
        self._ended = False
        self._reader_closed = False
        self._reading = False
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

    def steadily_fed(self) -> bool:
        """Whether whoever reads this pipe can wait for more, as bash's
        reader does: nothing that may never end writes here now
        (``begin_writer``), nor feeds what does. A pipeline waits for
        each of its stages, and one that has written nothing yet cannot
        tell that its reader left, so waiting for its first write is
        free. It does not wait for a job, which can hold the pipe open
        for ever, so beside one (``beside_job``) only the first command
        of each writer is waited for."""
        return self._fed_steadily(self.beside_job())

    def _fed_steadily(self, beside_job: bool) -> bool:
        own = (
            self._first_steady
            if beside_job
            else self._steady
            or (self._shell and self._delivered == self._begun)
        )
        return (
            own
            and not self.fed_unsteadily
            and all(
                feeder._fed_steadily(beside_job) for feeder in self.feeders
            )
        )

    def beside_job(self) -> bool:
        """Whether a shell that writes here, or what it reads, has started
        a job (``jobs``)."""
        return self.jobs or any(feeder.beside_job() for feeder in self.feeders)

    def begin_writer(self, steady: bool) -> None:
        """Note a command starting to write here, until ``end_writer``.

        Args:
            steady (bool): its output waits on no clock or program
                (``OutputStream.steady``).
        """
        self._steady = steady
        self._first_steady = steady and self._commands == 0
        self._commands += 1
        self._begun = self._delivered
        self._taken = self._handed_in()

    def end_writer(self) -> None:
        """Note that the command writing here has ended."""
        self._steady = True

    def _handed_in(self) -> int:
        return sum(feeder._given for feeder in self.feeders)

    def runs_on(self, eager: bool) -> bool:
        """Whether the writer goes on once the reader left, as a writer
        process does: on a shell's pipe, steadily fed. The second command
        a writer runs, and each after it, goes on only when it reads
        nothing or what it is piped: the rest of a file nobody reads is
        not fetched.

        Args:
            eager (bool): the command writing now reads nothing
                (``OutputStream.eager``).
        """
        return (
            self._shell
            and self.steadily_fed()
            and (
                self._commands == 1 or eager or self._handed_in() > self._taken
            )
        )

    def fed_more_at_once(self) -> bool:
        """Whether a stage that writes what this writer reads may have
        more to write without waiting: it has not ended, and no job is
        about (``beside_job``)."""
        return not self.beside_job() and any(
            not feeder._ended for feeder in self.feeders
        )

    def fed_so_far(self) -> dict["BytePipe", int]:
        """How many chunks have been written to each pipe the writer's
        input comes through."""
        fed = {}
        for feeder in self.feeders:
            fed[feeder] = feeder._delivered
            fed.update(feeder.fed_so_far())
        return fed

    def fed_since(self, before: dict["BytePipe", int]) -> bool:
        """Whether the writer has been handed what a shell that runs
        several commands wrote after ``before``. A single command's output
        is made as it is read here, where a process has written it by
        then, so that never counts.

        Args:
            before (dict[BytePipe, int]): an earlier ``fed_so_far``.
        """
        return any(
            feeder._commands > 1 and feeder._given > delivered
            for feeder, delivered in before.items()
        )

    def check_remaining(self, remaining: int) -> None:
        """Stop a copy that cannot fit after its reader has left.

        Args:
            remaining (int): bytes still to copy, known by the source.
        """
        if self.run_on_room is not None and remaining > self.run_on_room:
            raise PipeClosed()

    async def write(self, data: bytes) -> None:
        """Accept bytes in bounded chunks, waiting for available capacity.

        Args:
            data (bytes): bytes owned by the caller.
        """
        if self._gate is not None:
            await self._gate()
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
        """Wait until the reader closes."""
        while not self._reader_closed:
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
            while not self._reader_closed:
                if self._chunks:
                    count = len(self._chunks) if joined else 1
                    chunk = (
                        self._chunks.popleft()
                        if count == 1
                        else b"".join(self._chunks)
                    )
                    if count > 1:
                        self._chunks.clear()
                    self._bytes -= len(chunk)
                    self._changed.set()
                    if self._gate is not None:
                        await self._gate()
                    self._given += count
                    self._changed.set()
                    yield chunk
                    self._accepted += count
                    self._changed.set()
                elif self._ended:
                    if self._failure is not None:
                        raise self._failure
                    return
                else:
                    self._changed.clear()
                    await self._changed.wait()
        finally:
            self.release()
