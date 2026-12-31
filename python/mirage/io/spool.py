import asyncio
import errno
import tempfile
from collections.abc import AsyncIterator, Sequence
from contextlib import aclosing
from typing import Any, BinaryIO

from mirage.concurrency.limiter import run_blocking
from mirage.io.constants import CHUNK_SIZE, IO_BUFFER_SIZE, SPOOL_MEMORY_LIMIT
from mirage.io.cooperative import chunks
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource


class ByteSpool:
    """Retain replayable bytes, spilling large contents outside the event loop.

    An append that fails leaves no telling which of its bytes were kept,
    so every call after it fails too, rather than read bytes from where
    the append never put them. Cancellation keeps a whole batch or none,
    unless rolling back a partial write fails and leaves the spool
    unusable. Pending bytes go at their final offset so a flush that
    failed or was cancelled writes them there again.
    A reader that ``hold``s the spool keeps it open: a ``close`` while
    it is held takes effect at the last ``unhold``.

    Args:
        memory_limit (int): maximum bytes retained in memory before spilling.
        buffer_size (int): pending bytes that trigger a scratch-file write.
    """

    def __init__(
        self,
        memory_limit: int = SPOOL_MEMORY_LIMIT,
        buffer_size: int = IO_BUFFER_SIZE,
    ) -> None:
        if memory_limit < 0:
            raise ValueError("spool memory limit must be nonnegative")
        if buffer_size <= 0:
            raise ValueError("spool buffer size must be positive")
        self.size = 0
        self.memory_limit = memory_limit
        self.buffer_size = buffer_size
        self._memory = bytearray()
        self._file: BinaryIO | None = None
        self._lock = asyncio.Lock()
        self._closed = False
        self._lost: Exception | None = None
        self._stored = 0
        self._holders = 0
        self._closing = False
        self._cache = b""
        self._cache_offset = 0

    @property
    def closed(self) -> bool:
        return self._closed

    def _usable(self) -> None:
        if self._closed:
            raise ValueError("spool is closed")
        if self._lost is not None:
            raise OSError(errno.EIO, "spool lost a write") from self._lost

    async def append(self, data: bytes) -> None:
        async with self._lock:
            self._usable()
            try:
                await self._append(data)
            except Exception as exc:
                self._lost = exc
                raise

    async def write(self, offset: int, data: bytes) -> None:
        """Overwrite an existing window without changing the spool length.

        Args:
            offset (int): first byte to replace.
            data (bytes): replacement bytes, entirely inside the spool.
        """
        async with self._lock:
            self._usable()
            if offset < 0 or offset + len(data) > self.size:
                raise ValueError("spool write must stay within its size")
            self._cache = b""
            try:
                if self._file is None:
                    self._memory[offset : offset + len(data)] = data
                else:
                    await self._flush()
                    await run_blocking(self._write, data, offset)
            except Exception as exc:
                self._lost = exc
                raise

    async def _append(self, data: bytes) -> None:
        self._cache = b""
        if self._file is None and self.size + len(data) > self.memory_limit:

            def open_file() -> None:
                self._file = tempfile.TemporaryFile(mode="w+b")
                self._file.write(self._memory)

            await run_blocking(open_file)
            self._stored = len(self._memory)
            self._memory.clear()
        if (
            self._file is not None
            and not self._memory
            and len(data) >= self.buffer_size
        ):
            await run_blocking(self._append_direct, data)
            return
        self._memory.extend(data)
        self.size += len(data)
        if self._file is not None and len(self._memory) >= self.buffer_size:
            await self._flush()

    def _append_direct(self, data: bytes) -> None:
        """Write a full batch without copying it into the pending buffer.

        The worker commits both counts or removes any partial write under
        the caller's lock before cancellation can mask a write error.

        Args:
            data (bytes): a batch at least as large as the buffer.
        """
        try:
            self._write(data, self._stored)
        except BaseException:
            assert self._file is not None
            try:
                self._file.truncate(self._stored)
            except Exception as exc:
                self._lost = exc
                raise
            raise
        self._stored += len(data)
        self.size += len(data)

    async def _flush(self) -> None:
        if self._memory:
            # The lock and settled worker keep the buffer unchanged until
            # the write ends, including when the awaiting task is cancelled.
            await run_blocking(self._write, self._memory, self._stored)
            self._stored += len(self._memory)
            self._memory.clear()

    def _write(self, data: bytes | bytearray, offset: int) -> None:
        assert self._file is not None
        self._file.seek(offset)
        if self._file.write(data) != len(data):
            raise OSError(errno.EIO, "short write to spool")

    async def fill(self, source: ByteSource) -> None:
        async with aclosing(chunks(source)) as stream:
            async for chunk in stream:
                await self.append(chunk)

    def read_nowait(self, offset: int, size: int) -> bytes | None:
        """Return a buffered window, or None if a read could suspend.

        Args:
            offset (int): first byte of the window.
            size (int): maximum bytes to return.
        """
        if self._lock.locked():
            return None
        return self._buffered_read(offset, size)

    def _buffered_read(self, offset: int, size: int) -> bytes | None:
        if offset < 0 or size < 0:
            raise ValueError("spool window must be nonnegative")
        self._usable()
        if self._file is None:
            with memoryview(self._memory) as held:
                return bytes(held[offset : offset + size])
        start = offset - self._cache_offset
        if (
            not self._memory
            and size <= CHUNK_SIZE
            and start >= 0
            and start + size <= len(self._cache)
        ):
            return self._cache[start : start + size]
        return None

    async def read(self, offset: int, size: int) -> bytes:
        async with self._lock:
            data = self._buffered_read(offset, size)
            if data is not None:
                return data
            await self._flush()
            if size > CHUNK_SIZE:
                return await run_blocking(self._read, offset, size)
            base = offset // IO_BUFFER_SIZE * IO_BUFFER_SIZE
            self._cache = await run_blocking(
                self._read,
                base,
                max(IO_BUFFER_SIZE, offset + size - base),
            )
            self._cache_offset = base
            start = offset - base
            return self._cache[start : start + size]

    def _read(self, offset: int, size: int) -> bytes:
        assert self._file is not None
        self._file.seek(offset)
        return self._file.read(size)

    async def gather(self, windows: Sequence[tuple[int, int]]) -> bytes:
        """Several windows' bytes, joined, read in one worker call that
        fills no cache: scattered windows would each refill it.

        Args:
            windows (Sequence[tuple[int, int]]): each window's offset and
                size, inside the spool.
        """
        async with self._lock:
            self._usable()
            if self._file is None:
                return b"".join(self._memory[o : o + n] for o, n in windows)
            await self._flush()
            return await run_blocking(
                lambda: b"".join(self._read(o, n) for o, n in windows)
            )

    async def stream(
        self,
        offset: int = 0,
        size: int | None = None,
        piece: int = CHUNK_SIZE,
    ) -> AsyncIterator[bytes]:
        """The spool's bytes from ``offset``, ``piece`` bytes at a time.

        Args:
            offset (int): where to start.
            size (int | None): how many bytes, None for the rest.
            piece (int): the most bytes one step hands on: a bounded
                reader keeps ``CHUNK_SIZE``, a writer of the whole spool
                takes ``IO_BUFFER_SIZE``, one worker read per step.
        """
        end = self.size if size is None else min(self.size, offset + size)
        while offset < end:
            data = await self.read(offset, min(piece, end - offset))
            if not data:
                return
            offset += len(data)
            yield data

    async def drain(self) -> AsyncIterator[bytes]:
        """Every byte once, then close. Each piece in memory is let go of as
        it is handed on, so a reader that keeps them all never holds the
        spool's copy too. Nothing else may use the spool meanwhile.
        """
        try:
            self._usable()
            if self._file is not None:
                async for data in self.stream():
                    yield data
                return
            while self._memory:
                data = bytes(self._memory[:CHUNK_SIZE])
                del self._memory[:CHUNK_SIZE]
                yield data
        finally:
            await self.close()

    async def file(self) -> BinaryIO:
        """Borrow a seekable file for synchronous codecs run in a worker."""
        async with self._lock:
            self._usable()
            if self._file is None:
                self._file = await run_blocking(
                    tempfile.TemporaryFile, mode="w+b"
                )
            await self._flush()
            await run_blocking(self._file.seek, 0)
            return self._file

    async def output(self, offset: int = 0) -> ByteSource:
        """Transfer the stored contents from ``offset`` to a reader that
        owns their lifetime, every write to scratch storage done first, so
        one that fails fails here, with the spool closed.

        Args:
            offset (int): where the reader's bytes start; what comes
                before went out already.
        """
        if self.size - offset <= self.memory_limit:
            data = await self.read(offset, self.size - offset)
            await self.close()
            return data
        try:
            async with self._lock:
                self._usable()
                await self._flush()
        except BaseException:
            await self.close()
            raise
        return OutputStream(
            self.stream(offset, piece=IO_BUFFER_SIZE), self.close
        )

    def hold(self) -> None:
        """Keep the spool open until ``unhold``, for a reader that took
        windows of it."""
        self._holders += 1

    async def unhold(self) -> None:
        """Let go of a ``hold``; the last one runs a ``close`` it held off."""
        self._holders -= 1
        if self._closing and not self._holders:
            await self.close()

    async def close(self) -> None:
        if self._holders:
            self._closing = True
            return
        async with self._lock:
            self._closed = True
            self._memory.clear()
            self._cache = b""
            if self._file is not None:
                file, self._file = self._file, None
                await run_blocking(file.close)

    async def __aenter__(self) -> "ByteSpool":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()


def size_of(data: bytes | ByteSpool) -> int:
    """The byte length of a payload held whole or in a spool.

    Args:
        data (bytes | ByteSpool): the payload.
    """
    return data.size if isinstance(data, ByteSpool) else len(data)


async def slice_of(data: bytes | ByteSpool, start: int, size: int) -> bytes:
    """``size`` bytes of a payload from ``start``, fewer at its end.

    Args:
        data (bytes | ByteSpool): the payload.
        start (int): the first byte.
        size (int): how many bytes.
    """
    if isinstance(data, ByteSpool):
        return await data.read(start, size)
    return data[start : start + size]


async def spooled(source: ByteSource | None) -> ByteSource | None:
    """Hold ``source`` in a spool: its bytes when they fit in memory, a
    stream that owns the spool past that, None when it is empty.

    Args:
        source (ByteSource | None): the input, consumed.
    """
    store = ByteSpool()
    try:
        await store.fill(source or b"")
        if not store.size:
            await store.close()
            return None
        return await store.output()
    except BaseException:
        await store.close()
        raise


async def spooled_pair(
    stdout: ByteSource | None, stderr: ByteSource | None
) -> tuple[ByteSource | None, ByteSource | None]:
    """``spooled`` over both outputs of a run; when one fails, what the
    other holds is closed.

    Args:
        stdout (ByteSource | None): the first output, consumed.
        stderr (ByteSource | None): the second, consumed.
    """
    try:
        out = await spooled(stdout)
    except BaseException:
        await close_quietly(stderr)
        raise
    try:
        return out, await spooled(stderr)
    except BaseException:
        await close_quietly(out)
        raise


class ByteSlice:
    """A window of a spool, sized and sliced as the bytes it stands for.

    Args:
        source (ByteSpool): the spool.
        offset (int): where the window starts in it.
        size (int): its length.
    """

    def __init__(self, source: ByteSpool, offset: int, size: int) -> None:
        self.source, self.offset, self.size = source, offset, size

    def __len__(self) -> int:
        return self.size

    def __getitem__(self, window: slice) -> "ByteSlice":
        start, stop, _ = window.indices(self.size)
        return ByteSlice(
            self.source, self.offset + start, max(0, stop - start)
        )

    def stream(self) -> AsyncIterator[bytes]:
        return self.source.stream(self.offset, self.size)
