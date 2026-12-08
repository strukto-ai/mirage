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

from mirage.io.stream import close_quietly
from mirage.observe.record import OpRecord

logger = logging.getLogger(__name__)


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


class StreamFlight:
    """A cold streamed read in progress, which readers of its file share.

    One task pulls the source, only while a reader waits past what is
    buffered, so no reader's cancellation lands inside the shared
    source. Each reader keeps its own place: one that joins late replays
    the buffered chunks, then follows. The source runs while any reader
    is attached; the last to leave before the end closes it, keeping
    nothing. At the end the bytes are kept, then the readers see the end.
    Past the budget the flight takes no new reader and keeps nothing.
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
        self._chunks: list[bytes] = []
        self._base = 0
        self._freed = 0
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

    def reader(self) -> AsyncIterator[bytes]:
        """A reader from the first byte, attached until it is closed.

        A reader dropped before its first pull never reaches its
        ``finally``, so its collection detaches it.
        """
        me = self._readers
        self._readers += 1
        self._at[me] = self._base
        stream = self._read(me)
        weakref.finalize(stream, self._detach, me)
        return stream

    async def _read(self, me: int) -> AsyncIterator[bytes]:
        try:
            while True:
                at = self._at[me]
                if at < self._base + len(self._chunks):
                    self._at[me] = at + 1
                    chunk = self._chunks[at - self._base]
                    self._trim()
                    yield chunk
                    continue
                if self._error is not None:
                    raise self._error
                if self._done:
                    return
                moved = self._moved
                self._wanted.set()
                await moved.wait()
        finally:
            self._detach(me)
            if not self._at:
                await asyncio.wait([self._pump])

    def _detach(self, me: int) -> None:
        if self._at.pop(me, None) is None:
            return
        self._trim()
        if self._at or self._done or self._error is not None:
            return
        self._closed = True
        self._leave()
        self._wanted.set()
        if self._pulling:
            self._pump.cancel()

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
                self._wanted.clear()
                self._add(chunk)
                self._notify()
            if not (self._over or self._closed):
                await self._keep(b"".join(self._chunks))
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

    def _add(self, chunk: bytes) -> None:
        self._chunks.append(chunk)
        self._size += len(chunk)
        if not self._over and self._size > self._budget:
            # shortcut: past the budget the chunks between the slowest and
            # the fastest reader stay buffered; detach laggards to their
            # own fetch if a stalled reader of a large file shows up.
            self._over = True
            self._leave()
        self._trim()

    def _trim(self) -> None:
        if not self._over or not self._at:
            return
        low = min(self._at.values()) - self._base
        for at in range(self._freed, low):
            self._chunks[at] = b""
        self._freed = max(self._freed, low)
        if self._freed * 2 > len(self._chunks):
            del self._chunks[: self._freed]
            self._base += self._freed
            self._freed = 0

    def _notify(self) -> None:
        moved, self._moved = self._moved, asyncio.Event()
        moved.set()
