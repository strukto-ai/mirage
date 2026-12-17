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
from collections.abc import Iterable
from pathlib import Path
from typing import TypedDict, cast

from mirage.concurrency.limiter import owned_task, settle
from mirage.workspace.record.disk import DiskRecordClient

logger = logging.getLogger(__name__)


class WorkerRecord(TypedDict):
    binding: list[str]
    deleting: list[str]
    live: list[tuple[str, str]]


class WorkerConnections:
    """One atomic record per worker in the pool's private, temporary directory.

    Publish an intent before checking peers. If a binding overlaps deletion,
    at least one of the two must see the other's intent. Replacing a binding
    intent with the live workspace IDs takes one atomic rename.

    Args:
        socket (str): this worker's private socket path.
    """

    def __init__(self, socket: str) -> None:
        path = Path(socket)
        self._name = path.name
        self._records = DiskRecordClient(str(path.parent), "connections")
        self._writer = asyncio.Lock()
        self._pending: WorkerRecord | None = None
        self._retry: asyncio.Task[None] | None = None

    def discard(self) -> None:
        """Forget a dead worker's reservations and live clients."""
        Path(self._records.path(self._name)).unlink(missing_ok=True)

    async def publish(
        self,
        binding: Iterable[str],
        deleting: Iterable[str],
        live: Iterable[tuple[str, str]],
        *,
        reserving: bool = False,
    ) -> None:
        """Publish only names, never credentials or workspace documents.

        Args:
            binding (Iterable[str]): accounts being opened.
            deleting (Iterable[str]): accounts reserved for deletion.
            live (Iterable[tuple[str, str]]): account and workspace pairs.
            reserving (bool): fail before any change if intent cannot be written.
        """
        record: WorkerRecord = {
            "binding": list(binding),
            "deleting": list(deleting),
            "live": list(live),
        }

        async def write() -> None:
            async with self._writer:
                if reserving:
                    await self._records.put(self._name, dict(record))
                    self._pending = None
                    return
                self._pending = record
                for _ in range(2):
                    if await self._flush():
                        return
                if self._retry is None:
                    logger.warning(
                        "worker connection usage is stale, retrying"
                    )
                    self._retry = asyncio.create_task(self._recover())

        task = owned_task(write())
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            await settle(task)
            raise

    async def _flush(self) -> bool:
        """Publish the latest committed snapshot while holding the writer lock."""
        if self._pending is None:
            return True
        try:
            await self._records.put(self._name, dict(self._pending))
        except OSError:
            logger.debug(
                "could not publish worker connection usage", exc_info=True
            )
            return False
        self._pending = None
        return True

    async def _recover(self) -> None:
        """Retry without blocking newer snapshots or replaying an older one."""
        delay = 1
        try:
            while self._pending is not None:
                await asyncio.sleep(delay)
                async with self._writer:
                    if await self._flush():
                        return
                delay = min(delay * 2, 30)
        finally:
            self._retry = None

    async def close(self) -> None:
        """Stop retrying before the pool discards this worker's record."""
        async with self._writer:
            task = self._retry
            if task is not None:
                task.cancel()
        if task is not None:
            try:
                await task
            except asyncio.CancelledError:
                logger.debug("cancelled worker connection retry on shutdown")

    async def peers(self) -> list[WorkerRecord]:
        """Read other workers' most recently published records."""
        return [
            cast(WorkerRecord, fields)
            for name, (fields, _) in (await self._records.get_all()).items()
            if name != self._name
        ]
