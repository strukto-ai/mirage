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
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from io import BytesIO

from mirage.concurrency.limiter import FirstDone, owned_task
from mirage.io.constants import CHUNK_SIZE, SPOOL_MEMORY_LIMIT
from mirage.io.spool import ByteSpool
from mirage.io.stream import close_quietly
from mirage.observe.record import OpRecord

logger = logging.getLogger(__name__)

# The most bytes of files a command has read ahead that are held for it.
AHEAD_BYTES = 1 << 20


@dataclass(frozen=True)
class Fill:
    """A cold whole-file read in progress, which readers of its file share.

    Args:
        generation (int): the read generation it began in.
        sent (int): the tick it was sent at.
        answer (asyncio.Future): its bytes and their token once fetched;
            ``Unshared`` or the fetch's own error otherwise.
    """

    generation: int
    sent: int
    answer: "asyncio.Future[tuple[bytes, str | None]]"

    def done(self, data: bytes, token: str | None) -> None:
        """Answer the fill's joiners.

        Args:
            data (bytes): the bytes fetched.
            token (str | None): the token they were kept with.
        """
        self.answer.set_result((data, token))

    def fail(self, error: BaseException) -> None:
        """Fail the shared answer, marking the failure seen so a fill no
        reader joined logs no unretrieved error.

        Args:
            error (BaseException): what its joiners raise.
        """
        self.answer.set_exception(error)
        self.answer.exception()


class ReadAhead:
    """The files one command has read ahead and not read yet, the newest
    ``AHEAD_BYTES`` of them, each with its token and the change it was read
    after. The file cache holds them too, until a host drops it."""

    def __init__(self) -> None:
        self._files: dict[str, tuple[bytes, str | None, int]] = {}
        self._size = 0

    def hold(
        self, key: str, data: bytes, token: str | None, changed: int
    ) -> None:
        """Hold a file until it is read or newer ones need its room.

        Args:
            key (str): file cache key.
            data (bytes): the file.
            token (str | None): the token it was read with.
            changed (int): the last change before it was read.
        """
        self.take(key, changed)
        self._files[key] = (data, token, changed)
        self._size += len(data)
        while self._size > AHEAD_BYTES:
            self.take(next(iter(self._files)), changed)

    def holds(self, key: str, changed: int) -> bool:
        """Whether the file is held and nothing has changed since.

        Args:
            key (str): file cache key.
            changed (int): the last change so far.
        """
        held = self._files.get(key)
        return held is not None and held[2] == changed

    def take(self, key: str, changed: int) -> tuple[bytes, str | None] | None:
        """The file and its token, held no longer; None for one not held
        or changed since.

        Args:
            key (str): file cache key.
            changed (int): the last change so far.
        """
        held = self._files.pop(key, None)
        if held is None:
            return None
        data, token, read_after = held
        self._size -= len(data)
        return (data, token) if read_after == changed else None


class StreamFlight:
    """A cold streamed read in progress, which readers of its file share.

    One task pulls the source, only while a reader waits past what is
    buffered, so no reader's cancellation lands inside the shared
    source. Each reader keeps its own place: one that joins late replays
    the buffered chunks, then follows. The source runs while any reader
    is attached; the last to leave before the end closes it, keeping
    nothing. At the end the bytes are kept, then the readers see the end.
    Past the budget the flight takes no new reader. Only the unread
    bytes of existing readers are spooled, in two rotating segments.
    Mirrors TypeScript's ``StreamFlight``.

    Args:
        source (AsyncIterator[bytes]): the cold stream.
        records (list[OpRecord]): what its backend records.
        generation (int): the read generation it began in.
        sent (int): the tick it was opened at.
        budget (int): bytes it may buffer to be kept.
        keep (Callable[[bytes], Awaitable[None]]): keeps the whole file.
        leave (Callable[[], None]): takes it off its manager's map.
    """

    def __init__(
        self,
        source: AsyncIterator[bytes],
        records: list[OpRecord],
        generation: int,
        sent: int,
        budget: int,
        keep: Callable[[bytes], Awaitable[None]],
        leave: Callable[[], None],
    ) -> None:
        self.records = records
        self.generation = generation
        self.sent = sent
        self._source = source
        self._budget = budget
        self._keep = keep
        self._leave = leave
        self._prefix = BytesIO()
        self._last = b""
        self._replay: list[tuple[int, ByteSpool]] = []
        self._retiring: set[asyncio.Task[bytes]] = set()
        self._size = 0
        self._over = False
        self._done = False
        self._closed = False
        self._pulling = False
        self._error: BaseException | None = None
        self._at: dict[int, int] = {}
        self._readers = 0
        self._wanted = asyncio.Event()
        self._moved = asyncio.Event()
        self._pump = asyncio.create_task(self._run())

    @property
    def joinable(self) -> bool:
        """Whether a new reader may still join from the first byte."""
        return not (
            self._over or self._done or self._closed or self._error is not None
        )

    def reader(self) -> "_Reader":
        """Attach at byte zero, even before the first pull."""
        me = self._readers
        self._readers += 1
        self._at[me] = 0
        return _Reader(self, me)

    async def _next(self, me: int) -> bytes:
        while me in self._at:
            at = self._at[me]
            if at < self._size:
                start = self._size - len(self._last)
                if at == start:
                    chunk = self._last
                elif not self._replay:
                    end = min(start, at + CHUNK_SIZE)
                    chunk = bytes(self._prefix.getbuffer()[at:end])
                else:
                    base, spool = self._replay[-1]
                    if at < base:
                        base, spool = self._replay[0]
                    chunk = await self._read_replay(
                        spool, at - base, min(start - at, CHUNK_SIZE)
                    )
                    if me not in self._at:
                        break
                    if self._at[me] != at:
                        continue
                    if not chunk:
                        raise OSError("short read from shared stream spool")
                self._at[me] = at + len(chunk)
                return chunk
            if self._error is not None:
                raise self._error
            if self._done:
                break
            moved = self._moved
            self._wanted.set()
            await moved.wait()
            if (
                at == self._size
                and not self._done
                and self._error is None
                and me in self._at
            ):
                return b""
        raise StopAsyncIteration

    async def _read_replay(
        self, spool: ByteSpool, offset: int, size: int
    ) -> bytes:
        data = spool.read_nowait(offset, size)
        if data is not None:
            return data
        # A worker already holding the spool lock must finish before close.
        # Let the flight keep it alive without delaying the cancelled reader.
        read = owned_task(spool.read(offset, size))
        try:
            await FirstDone([read])
        except asyncio.CancelledError:
            read.cancel()
            self._retiring.add(read)
            read.add_done_callback(self._read_done)
            raise
        return read.result()

    def _read_done(self, read: asyncio.Task[bytes]) -> None:
        self._retiring.discard(read)
        if not read.cancelled() and read.exception() is not None:
            logger.debug("shared stream replay failed after reader left")

    def _detach(self, me: int) -> None:
        del self._at[me]
        if self._at:
            return
        self._closed = True
        self._wanted.set()
        if not self._done and self._error is None:
            self._leave()
            if self._pulling:
                self._pump.cancel()
        self._prefix.close()
        self._last = b""

    async def _run(self) -> None:
        try:
            while True:
                await self._wanted.wait()
                if self._closed:
                    return
                self._pulling = True
                try:
                    chunk = await anext(self._source)
                except StopAsyncIteration:
                    break
                finally:
                    self._pulling = False
                if chunk and not self._closed:
                    await self._add(chunk)
                if self._closed:
                    return
                self._wanted.clear()
                self._notify()
            if not (self._over or self._closed):
                await self._keep(self._prefix.getvalue())
            self._done = True
        except BaseException as exc:
            if not self._closed:
                self._error = exc
            elif isinstance(exc, Exception):
                logger.debug(
                    "shared stream failed after its readers left: %s", exc
                )
            if not isinstance(exc, Exception):
                raise
        finally:
            self._leave()
            self._notify()
            await close_quietly(self._source)

            if self._replay:
                try:
                    self._wanted.clear()
                    if self._at and not self._pump.cancelling():
                        await self._wanted.wait()
                finally:
                    while self._replay:
                        await self._release()

    async def _release(self) -> None:
        _, spool = self._replay.pop(0)
        try:
            await spool.close()
        except Exception as exc:
            logger.debug("shared stream spool close failed: %s", exc)

    async def _add(self, chunk: bytes) -> None:
        # Live readers take the source chunk directly. Only a reader behind
        # it needs replay, or the cache while the whole file still fits.
        end = self._size + len(chunk)
        if end <= self._budget:
            self._prefix.write(chunk)
        else:
            if not self._over:
                self._over = True
                self._leave()
            low = min(self._at.values())
            if self._replay or low < self._size:
                await self._save(low)
            self._prefix.close()
        if not self._closed:
            self._last = chunk
            self._size = end

    async def _save(self, low: int) -> None:
        # Keep at most two segments. Once all readers have passed the older
        # one we can retire it, even if they never quite catch the leader.
        while self._replay:
            base, spool = self._replay[0]
            if base + spool.size > low or (
                low < self._size and spool.size < SPOOL_MEMORY_LIMIT
            ):
                break
            await self._release()
        if low == self._size or self._closed:
            return
        if not self._replay:
            spool = ByteSpool()
            self._replay.append((low, spool))
            prior = (
                self._last if self._prefix.closed else self._prefix.getvalue()
            )
            await spool.append(prior[low - self._size :])
        else:
            if (
                len(self._replay) == 1
                and self._replay[0][1].size >= SPOOL_MEMORY_LIMIT
            ):
                self._replay.append(
                    (self._size - len(self._last), ByteSpool())
                )
            await self._replay[-1][1].append(self._last)

    def _notify(self) -> None:
        moved, self._moved = self._moved, asyncio.Event()
        moved.set()


class _Reader(AsyncIterator[bytes]):
    """Detach on close, exhaustion or collection, including before a pull."""

    def __init__(self, flight: StreamFlight, me: int) -> None:
        self._flight: StreamFlight | None = flight
        self._me = me
        self._detach = weakref.finalize(self, flight._detach, me)

    async def __anext__(self) -> bytes:
        if self._flight is None:
            raise StopAsyncIteration
        try:
            return await self._flight._next(self._me)
        except asyncio.CancelledError:
            # The pump owns any pending scratch write and its cleanup.
            self._drop()
            raise
        except BaseException:
            await self.aclose()
            raise

    def _drop(self) -> StreamFlight | None:
        flight, self._flight = self._flight, None
        self._detach()
        return flight

    async def aclose(self) -> None:
        flight = self._drop()
        if flight is not None and not flight._at:
            await asyncio.wait([flight._pump])
