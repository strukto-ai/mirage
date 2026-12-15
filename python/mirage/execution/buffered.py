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
import json
import logging
import threading
from abc import abstractmethod
from collections.abc import Callable, Iterable, Iterator
from typing import Literal

from mirage.execution.base import ExecutionStore
from mirage.execution.line.types import Line
from mirage.execution.process.types import Process
from mirage.execution.serde import (
    line_from_fields,
    line_to_fields,
    process_from_fields,
    process_to_fields,
)
from mirage.execution.types import LineId, ProcessId
from mirage.workspace.record.types import RecordFields

logger = logging.getLogger(__name__)

RecordKind = Literal["line", "process"]
HistoryRow = tuple[RecordKind, str, str, float | None]


class BufferedExecutionStore(ExecutionStore):
    """Batch line and process updates for a persistent store.

    Line names are strings and pids are integers, so the two can share a
    map. A batch stays visible to local readers until the write completes.
    A listing that overlaps a commit reads storage again for the records
    the backend kept after pruning, then overlays uncommitted updates.

    Args:
        lease_seconds (float | None): see ExecutionStore.
    """

    def __init__(self, lease_seconds: float | None) -> None:
        super().__init__(lease_seconds)
        self._pending: dict[str | int, Line | Process] = {}
        self._inflight: dict[str | int, Line | Process] = {}
        self._commits = 0
        self._commit_lock = asyncio.Lock()
        self._pending_lock = threading.Lock()
        self._writing = False
        self._writer: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    @abstractmethod
    async def _write_records(self, rows: Iterable[HistoryRow]) -> None:
        """Persist one batch and prune the ended records.

        Args:
            rows (Iterable[HistoryRow]): kind, name, JSON and end time.
        """
        raise NotImplementedError

    @abstractmethod
    async def _fields(
        self, kind: RecordKind, name: str
    ) -> RecordFields | None:
        raise NotImplementedError

    @abstractmethod
    async def _records(self, kind: RecordKind) -> Iterable[RecordFields]:
        raise NotImplementedError

    def note(self, record: Line | Process) -> None:
        key = record.id.value if isinstance(record, Line) else record.pid
        with self._pending_lock:
            self._pending[key] = record
            if self._writing:
                return
            self._writing = True
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            if self._loop is None or self._loop.is_closed():
                with self._pending_lock:
                    self._writing = False
                return
            self._loop.call_soon_threadsafe(self._write_soon)
            return
        self._write_soon()

    def _write_soon(self) -> None:
        if self._writing and self._writer is None:
            writer = asyncio.create_task(self._write_pending())
            if not writer.done():
                self._writer = writer
                writer.add_done_callback(self._writer_done)

    def _writer_done(self, writer: asyncio.Task[None]) -> None:
        """A cancelled task might never have entered its coroutine.

        Args:
            writer (asyncio.Task[None]): the stopped writer.
        """
        if writer.cancelled():
            with self._pending_lock:
                self._pending = {**self._inflight, **self._pending}
                self._inflight = {}
                self._writing = False
                self._writer = None

    def _rows(self) -> Iterator[HistoryRow]:
        """Serialize only the last update for each id in this batch."""
        for record in self._inflight.values():
            if isinstance(record, Line):
                yield (
                    "line",
                    record.id.value,
                    json.dumps(line_to_fields(record)),
                    record.ended_at,
                )
            else:
                yield (
                    "process",
                    str(record.pid),
                    json.dumps(process_to_fields(record)),
                    record.ended_at,
                )

    async def _write_pending(self) -> None:
        while True:
            with self._pending_lock:
                self._inflight, self._pending = self._pending, {}
                if not self._inflight:
                    self._writing = False
                    self._writer = None
                    return
            try:
                async with self._commit_lock:
                    await self._write_records(self._rows())
                    self._commits += 1
            except Exception:
                logger.debug("execution records not written")

    async def _flush(self) -> None:
        """Drain even a batch queued by a thread before its callback runs."""
        with self._pending_lock:
            if self._pending:
                self._writing = True
        self._write_soon()
        if self._writer is not None:
            await asyncio.shield(self._writer)

    async def get_line(self, line_id: LineId) -> Line | None:
        key = line_id.value
        with self._pending_lock:
            noted = self._pending.get(key) or self._inflight.get(key)
        if isinstance(noted, Line):
            return noted
        fields = await self._fields("line", key)
        return line_from_fields(fields) if fields is not None else None

    async def get_process(self, process_id: ProcessId) -> Process | None:
        key = process_id.pid
        with self._pending_lock:
            noted = self._pending.get(key) or self._inflight.get(key)
        if isinstance(noted, Process):
            return noted
        fields = await self._fields("process", str(key))
        return process_from_fields(fields) if fields is not None else None

    async def _listed(
        self, kind: RecordKind, collect: Callable[[Line | Process], None]
    ) -> Iterable[RecordFields]:
        commits = self._commits
        rows = await self._records(kind)
        if commits != self._commits:
            # Serialize only the refresh so a busy writer cannot force retries.
            async with self._commit_lock:
                rows = await self._records(kind)
        with self._pending_lock:
            for batch in (self._inflight, self._pending):
                for record in batch.values():
                    collect(record)
        return rows

    async def find_lines(self, session_id: str | None = None) -> list[Line]:
        found: dict[LineId, Line] = {}

        def collect(record: Line | Process) -> None:
            if isinstance(record, Line):
                found[record.id] = record

        rows = await self._listed("line", collect)
        for line in map(line_from_fields, rows):
            found.setdefault(line.id, line)
        return sorted(
            (
                line
                for line in found.values()
                if session_id is None or line.session_id == session_id
            ),
            key=lambda line: line.started_at,
        )

    async def find_processes(
        self, session_id: str | None = None
    ) -> list[Process]:
        found: dict[int, Process] = {}

        def collect(record: Line | Process) -> None:
            if isinstance(record, Process):
                found[record.pid] = record

        rows = await self._listed("process", collect)
        for process in map(process_from_fields, rows):
            found.setdefault(process.pid, process)
        return sorted(
            (
                p
                for p in found.values()
                if session_id is None or p.session_id == session_id
            ),
            key=lambda p: p.pid,
        )
