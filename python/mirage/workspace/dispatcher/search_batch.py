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
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from mirage.cache.index.config import row_json
from mirage.io.memory import check_memory, memory_budget
from mirage.types import FileEntry, FileStat, PathSpec
from mirage.utils.sanitize import byte_length

logger = logging.getLogger(__name__)


class SearchBudget:
    """Retained candidate payload across all scopes of one command."""

    def __init__(self) -> None:
        self._held = 0

    def retain(self, entry: FileEntry) -> FileEntry:
        """Charge the path, index wire row and any retained bytes.

        Args:
            entry (FileEntry): candidate after the inline limit is applied.
        """
        if memory_budget() is None:
            return entry
        self._held += byte_length(entry.path.virtual) + byte_length(
            entry.path.vfs_path
        )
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
class SearchBatch:
    """A search's candidate paths with on-demand access to admitted answers.

    Args:
        paths (frozenset[str]): canonical virtual names of candidate files.
        candidates_current (Callable[[PathSpec], bool]): whether the
            candidate snapshot still applies to a file.
        read (Callable[[PathSpec], Awaitable[bytes | None]]): return stored
            bytes through the read boundary, if the search supplied them.
        stat (Callable[[PathSpec], Awaitable[FileStat | None]]): return a row
            through the stat boundary, if the search supplied one.
        _can_prune (Callable[[], bool]): whether traversal may omit all misses.
    """

    paths: frozenset[str]
    candidates_current: Callable[[PathSpec], bool]
    read: Callable[[PathSpec], Awaitable[bytes | None]]
    stat: Callable[[PathSpec], Awaitable[FileStat | None]]
    _can_prune: Callable[[], bool]

    @property
    def covers_tree(self) -> bool:
        """Whether the search can still replace listing this scope."""
        return self._can_prune()
