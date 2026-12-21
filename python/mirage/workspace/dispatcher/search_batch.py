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

import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import cast

from mirage.cache.index.config import row_json
from mirage.errors.fs import MissingPathError
from mirage.io.memory import check_memory, memory_budget, memory_room
from mirage.io.stream import close_quietly
from mirage.io.yield_budget import YieldBudget
from mirage.types import FileEntry, FileRead, FileStat, FileType, PathSpec
from mirage.utils.sanitize import byte_length

logger = logging.getLogger(__name__)


def _candidate(entry: FileEntry, left: int) -> FileEntry:
    """Keep the path even when a search row cannot supply stat or data.

    Args:
        entry (FileEntry): a search result.
        left (int): remaining inline bytes.
    """
    stat, data = entry.stat, entry.content
    if stat is not None:
        if stat.type is FileType.DIRECTORY and data is None:
            return entry
        if stat.type is not FileType.FILE or (
            data is not None and stat.size not in (None, len(data))
        ):
            return FileEntry(path=entry.path)
    if data is not None and (left <= 0 or len(data) > left):
        return FileEntry(path=entry.path, stat=stat)
    return entry


# True ends the cursor, False keeps probing, None drains without probing.
SearchStop = Callable[[FileEntry], Awaitable[bool | None]]


class BatchCollector:
    """Validate and collect file rows within the command’s memory budget."""

    def __init__(self, stop: SearchStop | None = None) -> None:
        self._held = 0
        self.stop = stop
        self.stopped = False

    async def candidates(
        self, stream: AsyncIterator[FileEntry], allowance: int
    ) -> list[FileEntry]:
        """Collect a search cursor or an explicitly allowed ordered prefix.

        Args:
            stream (AsyncIterator[FileEntry]): the backend's search result.
            allowance (int): maximum bytes to retain across all candidates.
        """
        # A retry after invalidation must never reuse a prefix counter.
        stop, self.stop = self.stop, None
        self.stopped = False
        return cast(
            list[FileEntry],
            await self._collect(stream, allowance, _candidate, stop),
        )

    async def reads(
        self,
        stream: AsyncIterator[FileRead | MissingPathError],
        scopes: Mapping[str, PathSpec],
        limit: int,
        whole: bool,
        rows_only: bool,
        each: int | None = None,
        oversize_stats: bool = False,
    ) -> list[FileEntry | MissingPathError]:
        """Keep only unambiguous answers for the requested files.

        Args:
            stream (AsyncIterator[FileRead | MissingPathError]): the
                backend's read result.
            scopes (Mapping[str, PathSpec]): requested files by virtual path.
            limit (int): maximum bytes to retain.
            whole (bool): whether the answer must cover the whole file.
            rows_only (bool): the request asked for no lines, so a file
                answers with the stat the backend gave and no bytes.
            each (int | None): the most bytes one file may answer with,
                None for no bound; a longer one is left out before it
                counts toward ``limit``.
            oversize_stats (bool): a bounded request can supply just
                the stat of a file past its remaining byte allowance.
        """
        seen: set[str] = set()
        duplicates: set[str] = set()
        malformed = False

        def requested(
            answer: FileRead | MissingPathError, left: int
        ) -> FileEntry | MissingPathError | None:
            nonlocal malformed
            virtual = answer.path.virtual
            path = scopes.get(virtual)
            if path is None or path.vfs_path != answer.path.vfs_path:
                malformed = True
                return None
            if virtual in seen:
                duplicates.add(virtual)
                return None
            seen.add(virtual)
            if isinstance(answer, MissingPathError):
                return MissingPathError(path)
            row = answer.stat
            if rows_only or (
                oversize_stats
                and whole
                and not answer.data
                and row is not None
                and row.size is not None
                and row.size > left
            ):
                if row is None or row.type is not FileType.FILE:
                    return None
                return FileEntry(path, stat=row)
            size = len(answer.data)
            stat = row or FileStat(
                name=virtual.rsplit("/", 1)[-1],
                type=FileType.FILE,
                size=size if whole else None,
            )
            if (
                stat.type is not FileType.FILE
                or size > left
                or (each is not None and size > each)
                or (whole and stat.size not in (None, size))
                or (stat.size is not None and stat.size < size)
            ):
                return None
            return FileEntry(path, stat=stat, content=answer.data)

        room = memory_room()
        allowance = limit if room is None else min(limit, room)
        entries = await self._collect(stream, allowance, requested)
        if not duplicates and not malformed:
            return entries
        return [
            entry
            for entry in entries
            if entry.path.virtual not in duplicates
            and not (malformed and isinstance(entry, MissingPathError))
        ]

    async def _collect[T](
        self,
        stream: AsyncIterator[T],
        allowance: int,
        prepare: Callable[[T, int], FileEntry | MissingPathError | None],
        stop: SearchStop | None = None,
    ) -> list[FileEntry | MissingPathError]:
        """Drain and close the cursor while the mount and caller are bound.
        A cursor that fails keeps none of its rows, so what they held is
        released.

        Args:
            stream (AsyncIterator[T]): rows from the backend.
            allowance (int): remaining inline bytes.
            prepare (Callable): validate a row against the remaining space.
            stop (Callable | None): decide when an ordered prefix suffices.
        """
        entries: list[FileEntry | MissingPathError] = []
        budget = YieldBudget()
        kept = 0
        try:
            async for row in stream:
                await budget.run()
                entry = prepare(row, allowance)
                if entry is not None:
                    if (
                        isinstance(entry, FileEntry)
                        and entry.content is not None
                    ):
                        allowance -= len(entry.content)
                    held = self._held
                    try:
                        entry = self._retain(entry)
                    finally:
                        kept += self._held - held
                    entries.append(entry)
                    if stop is not None and isinstance(entry, FileEntry):
                        decision = await stop(entry)
                        if decision is None:
                            stop = None
                        elif decision:
                            self.stopped = True
                            break
        except BaseException:
            # Another folder's answer can be coming in beside this one.
            self._held -= kept
            raise
        finally:
            await close_quietly(stream)
        return entries

    def _retain(
        self, entry: FileEntry | MissingPathError
    ) -> FileEntry | MissingPathError:
        """Charge the path, index wire row and any retained bytes.

        Args:
            entry (FileEntry | MissingPathError): candidate after the
                inline limit.
        """
        if memory_budget() is None:
            return entry
        self._held += byte_length(entry.path.virtual) + byte_length(
            entry.path.vfs_path
        )
        if isinstance(entry, MissingPathError):
            check_memory(self._held)
            return entry
        if entry.stat is not None:
            try:
                self._held += byte_length(row_json(entry.stat))
            except (TypeError, ValueError, RecursionError) as exc:
                logger.debug(
                    "Using ordinary stat for opaque search metadata: %s", exc
                )
                # A versioned read needs its original stamp for replay.
                stamped = (
                    entry.stat.revision is not None
                    or entry.stat.fingerprint is not None
                )
                entry = FileEntry(
                    entry.path, content=None if stamped else entry.content
                )
        if entry.content is not None:
            self._held += len(entry.content)
        check_memory(self._held)
        return entry


@dataclass(frozen=True, slots=True)
class FileBatch:
    """Admitted paths and their command-local read and stat answers.

    Args:
        paths (frozenset[str]): canonical virtual names of candidate files.
        candidates_current (Callable[[PathSpec], bool]): whether the
            candidate snapshot still applies to a file.
        read (Callable[..., Awaitable[bytes | None]]): return stored
            bytes for a path through the read boundary, if the batch
            supplied them; a second argument, how many more of its files
            the reader may still read (None for no cap), bounds what is
            fetched ahead with them. Set ``take`` to consume the bytes
            of a file that will be read only once.
        stat (Callable[[PathSpec], Awaitable[FileStat | None]]): return a row
            through the stat boundary, if the batch supplied one.
        retained_read (Callable): answer an ordinary read from retained
            content only, without starting read-ahead.
        _can_prune (Callable[[], bool]): whether traversal may omit all misses.
    """

    paths: frozenset[str]
    candidates_current: Callable[[PathSpec], bool]
    read: Callable[..., Awaitable[bytes | None]]
    stat: Callable[[PathSpec], Awaitable[FileStat | None]]
    retained_read: Callable[[PathSpec], Awaitable[bytes | None]]
    _can_prune: Callable[[], bool]

    @property
    def covers_tree(self) -> bool:
        """Whether the search can still replace listing this scope."""
        return self._can_prune()
