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
from dataclasses import dataclass

from mirage.cache.types import BatchFlush
from mirage.observe.record import OpRecord

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class _Joined:
    virtual: str
    data: bytes
    answer: "asyncio.Future[list[OpRecord]]"
    waiter: "asyncio.Future[list[OpRecord]]"
    sent: bool = False


class WriteBatch:
    """The writes one call makes together, collected so each store takes
    its share in one request.

    Each write runs the whole path a single write runs, every check
    included, and holds a seat. Where its store would be asked, a write
    whose mount writes a batch joins with its bytes; any other leaves.
    Once every seat has joined or left, each store is handed what joined
    on it in one ``batch_write``, and each joined write goes on with its
    own share of the answer. The handing runs as a task of its own, so a
    write cancelled while it waits never strands the others: one whose
    cancel reached it before its store's request took its bytes is left
    out of it, even when it has not run since, and one cancelled after
    waits for that request to settle before it goes, so its bytes never
    land after its caller let the file go.

    Args:
        size (int): the number of writes, one seat each.
    """

    def __init__(self, size: int) -> None:
        self._waiting = size
        self._groups: dict[str, tuple[BatchFlush, list[_Joined]]] = {}
        self._flushing: asyncio.Task[None] | None = None

    def seat(self) -> "WriteSeat":
        """A seat for one more of the writes."""
        return WriteSeat(self)

    async def _join(
        self, group: str, flush: BatchFlush, virtual: str, data: bytes
    ) -> list[OpRecord]:
        answer: asyncio.Future[list[OpRecord]] = (
            asyncio.get_running_loop().create_future()
        )
        joined = _Joined(virtual, data, answer, asyncio.shield(answer))
        self._groups.setdefault(group, (flush, []))[1].append(joined)
        self._arrive()
        try:
            return await joined.waiter
        except asyncio.CancelledError:
            if not joined.sent:
                answer.cancel()
                raise
            while not answer.done():
                try:
                    await asyncio.shield(answer)
                except asyncio.CancelledError:
                    logger.debug("a cancelled write waits for its request")
                except Exception as exc:
                    logger.debug("a cancelled write's request failed: %s", exc)
            raise

    def _arrive(self) -> None:
        self._waiting -= 1
        if self._waiting == 0:
            groups, self._groups = self._groups, {}
            self._flushing = asyncio.ensure_future(self._flush(groups))

    async def _flush(
        self, groups: dict[str, tuple[BatchFlush, list[_Joined]]]
    ) -> None:
        await asyncio.gather(
            *(_flush_group(flush, joined) for flush, joined in groups.values())
        )


async def _flush_group(flush: BatchFlush, joined: list[_Joined]) -> None:
    """Hand one store the writes that joined on it and answer each.

    A write cancelled while it waited is left out: a cancel cancels
    the shield it waits on at once, before the write runs again. The
    failure of the request is every write's; a cancelled request cancels
    every write's answer, so none waits on it for ever.

    Args:
        flush (BatchFlush): the store's batch write.
        joined (list[_Joined]): the writes that joined on it.
    """
    live = [
        one
        for one in joined
        if not (one.answer.done() or one.waiter.cancelled())
    ]
    if not live:
        return
    for one in live:
        one.sent = True
    try:
        records = await flush([(one.virtual, one.data) for one in live])
    except asyncio.CancelledError:
        logger.debug("batch write of %d files was cancelled", len(live))
        for one in live:
            one.answer.cancel()
        raise
    except Exception as exc:
        logger.debug("batch write of %d files failed: %s", len(live), exc)
        for one in live:
            if not one.answer.done():
                one.answer.set_exception(exc)
        return
    for one in live:
        if not one.answer.done():
            one.answer.set_result(list(records.get(one.virtual, ())))


class WriteSeat:
    """One write's place in a ``WriteBatch``: it joins once, with its
    bytes, or leaves.

    Args:
        batch (WriteBatch): the batch the seat belongs to.
    """

    def __init__(self, batch: WriteBatch) -> None:
        self._batch = batch
        self._taken = False

    @property
    def open(self) -> bool:
        """Whether the write may still join."""
        return not self._taken

    async def join(
        self, group: str, flush: BatchFlush, virtual: str, data: bytes
    ) -> list[OpRecord]:
        """Hand the store's request this write's bytes and wait for it.

        Args:
            group (str): the store the write lands on; writes of one group
                go in one request.
            flush (BatchFlush): that store's batch write.
            virtual (str): the file's virtual path.
            data (bytes): its whole content.

        Returns:
            list[OpRecord]: what the request recorded for this file.
        """
        self._taken = True
        return await self._batch._join(group, flush, virtual, data)

    def leave(self) -> None:
        """Give the seat up: the write lands on its own or not at all. A
        seat already joined or left stays as it is."""
        if not self._taken:
            self._taken = True
            self._batch._arrive()
