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

from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import AbstractAsyncContextManager, nullcontext
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import cast

from mirage.cache.file.io import mutation_lock
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index.config import (
    DirRead,
    DirStamp,
    Evicted,
    IndexSnapshot,
    ListResult,
    LookupResult,
    LookupStatus,
)
from mirage.cache.index.ram import RAMIndexCacheStore, stat_row
from mirage.cache.index.store import IndexCacheStore
from mirage.rs.ram_index import Served, Stored, StoredRow, Terms
from mirage.types import FileStat


class IndexView(IndexCacheStore):
    """A mount-owned view over a VFS's metadata index.

    Backend calls retain this view across awaits. Ownership is checked under
    the same lock that retires mount cache state, so late metadata writes
    cannot refill a replacement mount's index.
    """

    def __init__(
        self,
        store: IndexCacheStore,
        cache: FileCacheMixin,
        prefix: str,
        owns: Callable[[str], bool],
        *,
        locked: bool = False,
        read_ttl: float | None = None,
        on_gone: Callable[[list[Evicted]], Awaitable[None]] | None = None,
        may_serve_listing: Callable[[str, str | None], Awaitable[bool]]
        | None = None,
        note_written: Callable[[str], None] | None = None,
        listed_this_command: Callable[[str], bool] | None = None,
        excluded_prefixes: Callable[[], tuple[str, ...]] = tuple,
        owns_by_prefix: bool = False,
    ) -> None:
        """Args:
        store (IndexCacheStore): the VFS's own index.
        cache (FileCacheMixin): workspace file cache whose mutation lock
            fences these writes.
        prefix (str): mount prefix.
        owns (Callable[[str], bool]): whether this mount still owns a
            key.
        locked (bool): skip the non-reentrant mutation lock already
            held by the caller; the view must not outlive that hold.
        read_ttl (float | None): listing lifetime cap, or None.
        on_gone (Callable[[list[Evicted]], Awaitable[None]] | None): the
            mount's cleanup for the children a re-list found gone, or None.
        may_serve_listing (Callable[[str, str | None], Awaitable[bool]]
            | None): the mount's listing gate, asked with the folder and
            its stored version before a cached listing is served; None
            serves every cached listing.
        note_written (Callable[[str], None] | None): told each folder
            whose listing this view has just written.
        listed_this_command (Callable[[str], bool] | None): whether the
            running command fetched a folder's listing; None answers False.
        excluded_prefixes (Callable[[], tuple[str, ...]]): live nested
            mount roots protected from recursive deletion.
        owns_by_prefix (bool): ``owns`` owns exactly the keys under
            ``prefix`` and outside ``excluded_prefixes``, so a RAM store
            reads in one call and checks ownership itself; otherwise each
            key is asked of ``owns``.
        """
        super().__init__(store.clock)
        self._unverified = False
        self._store = store
        self.read_ahead = store.read_ahead
        self._cache = cache
        self._prefix = prefix or "/"
        self._owns = owns
        self._locked = locked
        self._read_ttl = read_ttl
        self._on_gone = on_gone
        self._may_serve_listing = may_serve_listing
        self._note_written = note_written
        self._command_listed = listed_this_command
        self._excluded_prefixes = excluded_prefixes
        self._owns_by_prefix = owns_by_prefix

    @property
    def store(self) -> IndexCacheStore:
        """The store this view writes through."""
        return self._store

    def listed_this_command(self, folder: str) -> bool:
        return self._command_listed is not None and self._command_listed(
            folder
        )

    @property
    def ttl(self) -> float:
        if self._read_ttl is None:
            return self._store.ttl
        return min(self._store.ttl, self._read_ttl)

    def _fence(self) -> AbstractAsyncContextManager[None]:
        return nullcontext() if self._locked else mutation_lock(self._cache)

    def _deadline(self, expired_at: datetime | None) -> datetime | None:
        """Cap the expiry, preserving the store's default when it is shorter.

        Args:
            expired_at (datetime | None): the expiry the writer asked for.
        """
        if expired_at is not None:
            return self._cap(expired_at)
        if self._read_ttl is None or self._store.ttl <= self._read_ttl:
            return None
        now = datetime.fromtimestamp(self.clock.now(), timezone.utc)
        return now + timedelta(seconds=self._read_ttl)

    def _cap(self, at: datetime) -> datetime:
        """Shorten an explicit expiry to this mount's bound.

        Args:
            at (datetime): the expiry the writer asked for.
        """
        if self._read_ttl is None:
            return at
        now = datetime.fromtimestamp(self.clock.now(), timezone.utc)
        return min(at, now + timedelta(seconds=self._read_ttl))

    async def get(self, vfs_path: str) -> LookupResult:
        # A lookup may flush a queued snapshot, so reads share the write fence.
        async with self._fence():
            if not self._owns(vfs_path):
                return LookupResult(status=LookupStatus.NOT_FOUND)
            result = await self._store.get(vfs_path)
            return (
                result
                if self._owns(vfs_path)
                else LookupResult(status=LookupStatus.NOT_FOUND)
            )

    async def get_many(self, vfs_paths: Sequence[str]) -> dict[str, FileStat]:
        store = self._ram()
        if store is not None:
            async with self._fence():
                prefix, owned, nested, *_ = self._terms(store)
                return store.rs.get_many(
                    list(dict.fromkeys(vfs_paths)), prefix, owned, nested
                )
        async with self._fence():
            paths = [
                path for path in dict.fromkeys(vfs_paths) if self._owns(path)
            ]
            if not paths:
                return {}
            rows = await self._store.get_many(paths)
            return {
                path: rows[path]
                for path in paths
                if self._owns(path) and path in rows
            }

    async def list_dir(
        self, vfs_path: str, child: str | None = None
    ) -> ListResult:
        result = await self._fenced_list_dir(vfs_path, child)
        # Asked outside the fence, since a gate may reach the backend, and
        # only about a listing the store has: a NOT_FOUND must stay one.
        # A refusal leaves the listing stored for the re-list to diff.
        if (
            result.entries is not None or result.partial_entries is not None
        ) and not await self.serves_listing(vfs_path, result.version):
            return ListResult(status=LookupStatus.EXPIRED)
        return result

    async def serves_listing(self, folder: str, version: str | None) -> bool:
        gate = self._may_serve_listing
        served = gate is None or await gate(folder, version)
        # Either may have changed as the gate was asked, or since a listing
        # was read ahead.
        return served and not self._unverified and self._owns(folder)

    def serves_ahead(self, read: DirRead) -> bool:
        return self._store.serves_ahead(read)

    def serves_row(self, vfs_path: str) -> bool:
        return self._owns(vfs_path)

    async def _fenced_list_dir(
        self, vfs_path: str, child: str | None
    ) -> ListResult:
        async with self._fence():
            if not self._owns(vfs_path):
                return ListResult(status=LookupStatus.NOT_FOUND)
            if self._unverified:
                return ListResult(status=LookupStatus.EXPIRED)
            result = await self._store.list_dir(vfs_path, child)
            if not self._owns(vfs_path):
                return ListResult(status=LookupStatus.NOT_FOUND)
            nested = set(self._excluded_prefixes())
            if not nested and child is not None:
                return result
            return self._without(nested, result)

    def _without(self, nested: set[str], listing: ListResult) -> ListResult:
        """A listing without the nested mounts it names.

        A child of a folder this mount owns is its own too, unless a nested
        mount sits at that very name.

        Args:
            nested (set[str]): the nested mounts' roots.
            listing (ListResult): the listing as the store holds it.
        """

        def kept(paths: list[str]) -> list[str]:
            return [p for p in paths if p not in nested or self._owns(p)]

        return listing.model_copy(
            update={
                "entries": None
                if listing.entries is None
                else kept(listing.entries),
                "partial_entries": None
                if listing.partial_entries is None
                else kept(listing.partial_entries),
            }
        )

    async def read_dirs(
        self, folders: Sequence[str], excluded: tuple[str, ...] = ()
    ) -> dict[str, DirRead]:
        async with self._fence():
            if self._unverified or not self._owns(folders[-1]):
                return {}
            nested = self._excluded_prefixes()
            read = await self._store.read_dirs(
                [folder for folder in folders if self._owns(folder)],
                excluded + nested,
            )
            return {
                folder: replace(
                    found,
                    listing=self._without(set(nested), found.listing),
                    rows=None
                    if found.rows is None
                    else {
                        child: row
                        for child, row in found.rows.items()
                        if self._owns(child)
                    },
                )
                for folder, found in read.items()
                if self._owns(folder)
            }

    def _ram(self) -> RAMIndexCacheStore | None:
        """The RAM store this view reads in one call, None where each key's
        ownership is asked of ``owns`` or the store is another kind."""
        store = self._store
        if self._owns_by_prefix and isinstance(store, RAMIndexCacheStore):
            return store
        return None

    def _terms(self, store: RAMIndexCacheStore) -> Terms:
        """This view's terms on reading a RAM store: its prefix, whether
        the mount still owns it, the nested mounts, whether the store is
        unverified, whether a listing gate is asked, and what the caller is
        served from.

        Args:
            store (RAMIndexCacheStore): the store read.
        """
        return (
            self._prefix,
            self._owns(self._prefix),
            self._excluded_prefixes(),
            self._unverified,
            self._may_serve_listing is not None,
            store.since(),
        )

    async def _read(
        self,
        store: RAMIndexCacheStore,
        read: Callable[[Terms, Served, float], StoredRow],
    ) -> StoredRow:
        """Read a RAM store under this view's terms, in one call behind
        the write fence, asking the listing gate of each listing the read
        would serve and reading again with its answer.

        Args:
            store (RAMIndexCacheStore): the store read.
            read (Callable[[Terms, Served, float], StoredRow]): the read,
                given the terms, the gate's answers so far and the time.
        """
        served: Served = []
        while True:
            async with self._fence():
                answer = read(self._terms(store), served, self.clock.now())
            tag, asked = answer
            gate = self._may_serve_listing
            if tag != Stored.ASK or gate is None:
                return answer
            folder, version, stamp = asked
            served.append((folder, stamp, await gate(folder, version)))

    async def stored_listing(
        self, key: str, glob: bool = False
    ) -> list[str] | None:
        store = self._ram()
        if store is None:
            return await super().stored_listing(key, glob)

        def read(terms: Terms, served: Served, now: float) -> StoredRow:
            return store.rs.stored_listing(key, glob, *terms, served, now)

        return cast("list[str] | None", (await self._read(store, read))[1])

    async def stored_stat(
        self, key: str, proves: Callable[[str], bool] | None = None
    ) -> FileStat | None:
        store = self._ram()
        if store is None:
            return await super().stored_stat(key, proves)

        def read(terms: Terms, served: Served, now: float) -> StoredRow:
            return store.rs.stored_stat(key, *terms, served, now)

        tag, row = await self._read(store, read)
        return stat_row(tag, row, key, proves)

    async def stored_tree(
        self, key: str, limit: int | None = None, *, level: bool = False
    ) -> dict[str, FileStat] | None:
        # A gated tree asks the gate of each folder as the walk reaches it,
        # which the host's walk does once a folder.
        store = self._ram()
        if store is None or self._may_serve_listing is not None:
            return await super().stored_tree(key, limit, level=level)

        def read(terms: Terms, served: Served, now: float) -> StoredRow:
            return store.rs.stored_tree(key, *terms, served, now, limit, level)

        tag, rows = await self._read(store, read)
        self._check_tree_limit(tag == Stored.OVER)
        return cast("dict[str, FileStat] | None", rows)

    async def put(self, vfs_path: str, entry: FileStat) -> None:
        async with self._fence():
            if self._owns(vfs_path):
                await self._store.put(vfs_path, entry)

    async def add_entry(
        self,
        vfs_path: str,
        entry: FileStat,
        expired_at: datetime | None = None,
    ) -> None:
        async with self._fence():
            if self._owns(vfs_path):
                await self._store.add_entry(
                    vfs_path, entry, self._deadline(expired_at)
                )

    async def replace_if_unchanged(
        self, vfs_path: str, predecessor: str, entry: FileStat
    ) -> bool:
        async with self._fence():
            if not self._owns(vfs_path):
                return False
            return await self._store.replace_if_unchanged(
                vfs_path, predecessor, entry
            )

    async def set_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None = None,
        *,
        window: bool = False,
        excluded: tuple[str, ...] = (),
        version: str | None = None,
    ) -> list[Evicted]:
        gone = await self._store_owned(
            vfs_path,
            entries,
            expired_at,
            partial=False,
            window=window,
            excluded=excluded,
            version=version,
        )
        await self.report_gone(gone)
        return gone

    async def set_partial_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None = None,
    ) -> None:
        await self._store_owned(
            vfs_path, entries, expired_at, partial=True, window=False
        )

    async def _store_owned(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None,
        *,
        partial: bool,
        window: bool,
        excluded: tuple[str, ...] = (),
        version: str | None = None,
    ) -> list[Evicted]:
        async with self._fence():
            if not self._owns(vfs_path):
                return []
            prefix = vfs_path.rstrip("/") + "/"
            owned = [
                (name, entry)
                for name, entry in entries
                if self._owns(prefix + name)
            ]
            deadline = self._deadline(expired_at)
            if partial:
                await self._store.set_partial_dir(vfs_path, owned, deadline)
                self._noted(vfs_path)
                return []
            gone = await self._store.set_dir(
                vfs_path,
                owned,
                deadline,
                window=window,
                excluded=excluded + self._excluded_prefixes(),
                version=version,
            )
            self._noted(vfs_path)
            return [child for child in gone if self._owns(child.path)]

    def _noted(self, vfs_path: str) -> None:
        # After the store holds it, never before: a reader trusting the note
        # must find the listing the note is about.
        if self._note_written is not None:
            self._note_written(vfs_path)

    async def report_gone(self, gone: list[Evicted]) -> None:
        # Outside the fence: cleanup evicts file-cache entries, and the
        # mount table can change after the write, so ownership is asked
        # again at the moment of cleanup.
        if self._on_gone is None:
            return
        owned = [child for child in gone if self._owns(child.path)]
        if owned:
            await self._on_gone(owned)

    def scope_snapshot(self, snapshot: IndexSnapshot) -> IndexSnapshot:
        return IndexSnapshot(
            entries={
                path: entry
                for path, entry in snapshot.entries.items()
                if self._owns(path)
            },
            children={
                path: [key for key in keys if self._owns(key)]
                for path, keys in snapshot.children.items()
                if self._owns(path)
            },
            version=snapshot.version,
        )

    def seed(
        self,
        entries: dict[str, FileStat],
        children: dict[str, list[str]],
        expires_at: datetime,
        *,
        version: str | None = None,
    ) -> None:
        if not self._owns(self._prefix):
            return
        snapshot = self.scope_snapshot(
            IndexSnapshot(entries, children, version)
        )
        self._store.seed(
            snapshot.entries,
            snapshot.children,
            self._cap(expires_at),
            version=snapshot.version,
        )
        for folder in snapshot.children:
            self._noted(folder)

    async def entries(self) -> dict[str, FileStat]:
        async with self._fence():
            if not self._owns(self._prefix):
                return {}
            entries = await self._store.entries()
            return {
                path: entry
                for path, entry in entries.items()
                if self._owns(path)
            }

    async def refill_token(self) -> str:
        async with self._fence():
            if self._unverified and self._owns(self._prefix):
                await self._store.invalidate_prefix(
                    self._prefix,
                    excluded=self._excluded_prefixes(),
                    remember=True,
                )
                self._unverified = False
            return await self._store.refill_token()

    async def invalidate_missing(self, paths: Sequence[str]) -> bool:
        async with self._fence():
            owned = [p for p in paths if self._owns(p)]
            if not owned:
                return False
            try:
                if self._unverified:
                    await self._store.invalidate_prefix(
                        self._prefix,
                        excluded=self._excluded_prefixes(),
                        remember=True,
                    )
                result = await self._store.invalidate_missing(owned)
                self._unverified = False
                return result
            except Exception:
                self._unverified = True
                raise

    async def refill_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        token: str,
        expired_at: datetime | None = None,
        *,
        partial: bool = False,
        window: bool = False,
        excluded: tuple[str, ...] = (),
        version: str | None = None,
        current: Callable[[], bool] | None = None,
    ) -> list[Evicted] | None:
        async with self._fence():
            if (
                self._unverified
                or not self._owns(vfs_path)
                or (current is not None and not current())
            ):
                return None
            prefix = vfs_path.rstrip("/") + "/"
            owned = [
                (name, row)
                for name, row in entries
                if self._owns(prefix + name)
            ]
            gone = await self._store.refill_dir(
                vfs_path,
                owned,
                token,
                self._deadline(expired_at),
                partial=partial,
                window=window,
                excluded=excluded + self._excluded_prefixes(),
                version=version,
            )
            if gone is None:
                return None
            if current is not None and not current():
                await self._store.invalidate_dir(vfs_path)
                return None
            self._noted(vfs_path)
            gone = [child for child in gone if self._owns(child.path)]
        await self.report_gone(gone)
        return gone

    async def held_dirs(self, folders: Sequence[str]) -> dict[str, DirStamp]:
        async with self._fence():
            if self._unverified:
                return {}
            held = await self._store.held_dirs(
                [folder for folder in folders if self._owns(folder)]
            )
            return {
                folder: stamp
                for folder, stamp in held.items()
                if self._owns(folder)
            }

    async def refill_dirs(
        self,
        listings: Sequence[tuple[str, Sequence[tuple[str, FileStat]]]],
        token: str,
        expired_at: datetime | None = None,
        *,
        excluded: tuple[str, ...] = (),
        refused: Mapping[str, str] | None = None,
        written: dict[str, list[Evicted]] | None = None,
    ) -> dict[str, list[Evicted]]:
        giving_way = dict(refused or {})
        if self._may_serve_listing is not None:
            # Asked outside the fence, as for ``list_dir``. The stamp names
            # the listing the gate refused, so a newer one still stays.
            held = await self.held_dirs([folder for folder, _ in listings])
            for folder, stamp in held.items():
                if not await self.serves_listing(folder, stamp.version):
                    giving_way[folder] = stamp.stamp
        written = {} if written is None else written
        # A write that fails leaves the other folders' written, and their
        # deletions are reported nowhere else.
        try:
            async with self._fence():
                if self._unverified:
                    return written
                owned: list[tuple[str, list[tuple[str, FileStat]]]] = []
                for folder, entries in listings:
                    if self._owns(folder):
                        prefix = folder.rstrip("/") + "/"
                        owned.append(
                            (
                                folder,
                                [
                                    (name, row)
                                    for name, row in entries
                                    if self._owns(prefix + name)
                                ],
                            )
                        )
                stored: dict[str, list[Evicted]] = {}
                try:
                    await self._store.refill_dirs(
                        owned,
                        token,
                        self._deadline(expired_at),
                        excluded=excluded + self._excluded_prefixes(),
                        refused=giving_way,
                        written=stored,
                    )
                finally:
                    for folder, children in stored.items():
                        self._noted(folder)
                        written[folder] = [
                            child
                            for child in children
                            if self._owns(child.path)
                        ]
        finally:
            await self.report_gone(
                [child for children in written.values() for child in children]
            )
        return written

    async def invalidate_entry(self, vfs_path: str) -> None:
        async with self._fence():
            if self._owns(vfs_path):
                await self._store.invalidate_entry(vfs_path)

    async def invalidate_dir(self, vfs_path: str) -> None:
        async with self._fence():
            if self._owns(vfs_path):
                await self._store.invalidate_dir(vfs_path)

    async def invalidate_prefix(
        self,
        vfs_path: str,
        *,
        excluded: tuple[str, ...] = (),
        remember: bool = False,
    ) -> None:
        async with self._fence():
            if self._owns(vfs_path):
                await self._store.invalidate_prefix(
                    vfs_path,
                    excluded=excluded + self._excluded_prefixes(),
                    remember=remember,
                )

    async def holds_subtree(self, vfs_path: str) -> bool:
        # No ownership filter: answering False for a path a nested mount
        # owns would keep that subtree cached, the non-conservative way.
        async with self._fence():
            return await self._store.holds_subtree(vfs_path)

    async def invalidate(self) -> None:
        async with self._fence():
            if self._owns(self._prefix):
                await self._store.invalidate()

    async def clear(self) -> None:
        await self.invalidate_prefix(self._prefix)
