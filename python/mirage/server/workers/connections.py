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
from collections.abc import Iterable
from pathlib import Path
from typing import TypedDict, cast

from mirage.concurrency.limiter import settle
from mirage.workspace.record.disk import DiskRecordClient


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

    def discard(self) -> None:
        """Forget a dead worker's reservations and live clients."""
        Path(self._records.path(self._name)).unlink(missing_ok=True)

    async def publish(
        self,
        binding: Iterable[str],
        deleting: Iterable[str],
        live: Iterable[tuple[str, str]],
    ) -> None:
        """Publish only names, never credentials or workspace documents.

        Args:
            binding (Iterable[str]): accounts being opened.
            deleting (Iterable[str]): accounts reserved for deletion.
            live (Iterable[tuple[str, str]]): account and workspace pairs.
        """
        record = {
            "binding": list(binding),
            "deleting": list(deleting),
            "live": list(live),
        }
        async with self._writer:
            write = asyncio.create_task(self._records.put(self._name, record))
            try:
                await asyncio.shield(write)
            except asyncio.CancelledError:
                await settle(write)
                raise

    async def peers(self) -> list[WorkerRecord]:
        """Read other workers' most recently published records."""
        return [
            cast(WorkerRecord, fields)
            for name, (fields, _) in (await self._records.get_all()).items()
            if name != self._name
        ]
