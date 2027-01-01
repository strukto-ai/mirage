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

from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Any, cast

from mirage.cache.index.config import (
    DirRead,
    Evicted,
    ListResult,
    LookupResult,
    LookupStatus,
    parse_row,
    row_json,
)
from mirage.cache.index.constants import DROPS_KEPT
from mirage.cache.index.scope import command_started, tick
from mirage.cache.index.store import IndexCacheStore
from mirage.errors.fs import enoent
from mirage.rs.ram_index import RAW, RAMIndex, Stored, Terms
from mirage.types import FileStat, FileType
from mirage.utils.clock import Clock


def stat_row(
    tag: int,
    row: Any,
    key: str,
    proves: Callable[[str], bool] | None,
) -> FileStat | None:
    """The row a stored stat answers with, None for one the backend must.

    Args:
        tag (int): the answer's ``Stored``.
        row (Any): the row it carries.
        key (str): the path's key.
        proves (Callable[[str], bool] | None): whether a folder's
            complete listing proves a name it leaves out absent; None for
            every one.

    Raises:
        FileNotFoundError: a complete, live listing of the parent leaves
            the path out and proves it absent.
    """
    if tag == Stored.ROW:
        return row if isinstance(row, FileStat) else None
    if tag == Stored.ABSENT and (
        proves is None or proves(key.rsplit("/", 1)[0] or "/")
    ):
        raise enoent(key)
    return None


def _stamp(at: datetime | None) -> float | None:
    return None if at is None else at.timestamp()


class RAMIndexCacheStore(IndexCacheStore):
    """In-memory index cache, kept by mirage-rs (``rs``).

    Each path's row, each folder's listing and the tombstones a complete
    re-list diffs against live in the Rust store; the rows are this host's
    own objects. An invalidation in a large folder buries what changed since
    the last one, not every child, and a stored stat, listing or subtree
    read is one call.

    Args:
        ttl (float): seconds a listing lives when its writer names no expiry.
        clock (Clock | None): the clock expiries are stamped and compared
            on; None means the system clock.
        rows (int | None): the most rows held before a write sheds the
            folders used longest ago, each listing and row they hold
            going whole; None for no bound.
    """

    def __init__(
        self,
        ttl: float = 600,
        clock: Clock | None = None,
        rows: int | None = None,
    ) -> None:
        super().__init__(clock)
        self.rs = RAMIndex(ttl, FileType.DIRECTORY, rows)
        # The host's drops, oldest first: the tick each came at, and what a
        # command begun after it is served from.
        self._drops: list[tuple[int, int]] = []
        self._forgotten = 0

    def seed(
        self,
        entries: dict[str, FileStat],
        children: dict[str, list[str]],
        expires_at: datetime,
        *,
        version: str | None = None,
    ) -> None:
        self.rs.seed(entries, children, expires_at.timestamp(), version)

    async def entries(self) -> dict[str, FileStat]:
        return self.rs.entries()

    @property
    def ttl(self) -> float:
        return self.rs.ttl

    async def get(self, vfs_path: str) -> LookupResult:
        entry = self.rs.get(vfs_path)
        if entry is None:
            return LookupResult(status=LookupStatus.NOT_FOUND)
        return LookupResult(entry=entry)

    async def get_many(self, vfs_paths: Sequence[str]) -> dict[str, FileStat]:
        return self.rs.get_many(list(dict.fromkeys(vfs_paths)), None, True, ())

    async def put(self, vfs_path: str, entry: FileStat) -> None:
        self.rs.put(vfs_path, entry)

    async def add_entry(
        self,
        vfs_path: str,
        entry: FileStat,
        expired_at: datetime | None = None,
    ) -> None:
        self.rs.add_entry(
            vfs_path,
            entry,
            _stamp(expired_at),
            self.clock.now(),
            self.since(),
        )

    async def replace_if_unchanged(
        self, vfs_path: str, predecessor: str, entry: FileStat
    ) -> bool:
        current = self.rs.get(vfs_path)
        if current is None or current != parse_row(predecessor):
            return False
        return self.rs.replace(vfs_path, entry)

    async def list_dir(
        self, vfs_path: str, child: str | None = None
    ) -> ListResult:
        status, children, version, partial, window = self.rs.list_dir(
            vfs_path, child, self.clock.now(), self.since()
        )
        if status == 0:
            return ListResult(status=LookupStatus.NOT_FOUND)
        if status == 1:
            return ListResult(status=LookupStatus.EXPIRED)
        if partial:
            return ListResult(partial_entries=children, version=version)
        return ListResult(entries=children, version=version, window=window)

    async def set_partial_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None = None,
    ) -> None:
        await self._set_dir(
            vfs_path, entries, expired_at, partial=True, evict=False
        )

    async def _set_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None,
        *,
        partial: bool,
        evict: bool,
        excluded: tuple[str, ...] = (),
        version: str | None = None,
        refill: str | None = None,
    ) -> list[Evicted] | None:
        gone = self.rs.set_dir(
            vfs_path,
            entries,
            _stamp(expired_at),
            partial,
            evict,
            excluded,
            version,
            refill,
            self.clock.now(),
        )
        if gone is None:
            return None
        return [Evicted(path, folder=folder) for path, folder in gone]

    async def refill_token(self) -> str:
        return str(self.rs.refill_token())

    async def invalidate_missing(self, paths: Sequence[str]) -> bool:
        return self.rs.invalidate_missing(list(paths), self.clock.now())

    async def invalidate_entry(self, vfs_path: str) -> None:
        self.rs.invalidate_entry(vfs_path)

    async def invalidate_dir(self, vfs_path: str) -> None:
        self.rs.invalidate_dir(vfs_path)

    async def invalidate_prefix(
        self,
        vfs_path: str,
        *,
        excluded: tuple[str, ...] = (),
        remember: bool = False,
    ) -> None:
        self.rs.invalidate_prefix(vfs_path, excluded, remember)

    async def holds_subtree(self, vfs_path: str) -> bool:
        return self.rs.holds_subtree(vfs_path)

    async def invalidate(self) -> None:
        self.rs.invalidate(self.clock.now())

    async def outdate(self) -> None:
        self._drops.append((tick(), self.rs.outdate()))
        if len(self._drops) > DROPS_KEPT:
            _, self._forgotten = self._drops.pop(0)

    def since(self) -> int:
        """What the running command is served from: the last drop by the
        host that came before it began, and the last of all outside any
        command."""
        if not self._drops:
            return 0
        started = command_started()
        for at, since in reversed(self._drops):
            if started is None or at < started:
                return since
        return self._forgotten

    def _raw(self) -> Terms:
        since = self.since()
        return (None, True, (), False, False, since) if since else RAW

    async def clear(self) -> None:
        self.rs.clear()

    async def stored_listing(
        self, key: str, glob: bool = False
    ) -> list[str] | None:
        _, children = self.rs.stored_listing(
            key, glob, *self._raw(), [], self.clock.now()
        )
        return cast("list[str] | None", children)

    async def stored_stat(
        self, key: str, proves: Callable[[str], bool] | None = None
    ) -> FileStat | None:
        tag, row = self.rs.stored_stat(key, *self._raw(), [], self.clock.now())
        return stat_row(tag, row, key, proves)

    def serves_ahead(self, read: DirRead) -> bool:
        # To read again is one call here, so a gated walk always does.
        return False

    async def stored_tree(
        self, key: str, limit: int | None = None, *, level: bool = False
    ) -> dict[str, FileStat] | None:
        tag, rows = self.rs.stored_tree(
            key, *self._raw(), [], self.clock.now(), limit, level
        )
        self._check_tree_limit(tag == Stored.OVER)
        return cast("dict[str, FileStat] | None", rows)


class ListingCheckStore(RAMIndexCacheStore):
    """The empty, throwaway store a ``read: fresh`` check stats through.

    The listing gate and the read probe pass it to say a request is what
    they want. A root stat asks the backend for its head only through this
    store. Through any other index it names no version and reads nothing,
    so a getattr of the root never sends a request or reads the index. A
    backend that lists a parent to answer a miss may ask for the one path
    instead, since the store is dropped right after.
    """

    def __init__(self, hints: IndexCacheStore | None = None) -> None:
        super().__init__(clock=hints.clock if hints is not None else None)
        self._hints = hints
        self.hinted_rows: dict[str, str] = {}

    async def hint(self, vfs_path: str) -> FileStat | None:
        """Offer the mount row as a lead the backend must confirm live.

        Args:
            vfs_path (str): mount-absolute key of the path being checked.
        """
        if self._hints is None:
            return None
        entry = (await self._hints.get(vfs_path)).entry
        if entry is not None:
            self.hinted_rows[vfs_path] = row_json(entry)
        return entry
