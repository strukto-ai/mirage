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

from collections.abc import Callable, Mapping, Sequence
from datetime import datetime

from mirage.cache.index.config import (
    DirRead,
    DirStamp,
    Evicted,
    IndexSnapshot,
    ListResult,
    LookupResult,
)
from mirage.errors.fs import enoent
from mirage.errors.types import WalkDeclinedError
from mirage.types import FileStat, FileType
from mirage.utils.clock import Clock, SystemClock


class IndexCacheStore:
    """Per-VFS metadata index for remote mounts.

    Abstract base. Maps VFS paths to index rows.
    Subclasses implement storage and concurrency.

    Args:
        clock (Clock | None): the clock every expiry in this index is
            stamped and compared on; None means the system clock.
    """

    read_ahead: int = 1

    def __init__(self, clock: Clock | None = None) -> None:
        super().__init__()
        self._closed = False
        self._clock: Clock = clock if clock is not None else SystemClock()

    @property
    def clock(self) -> Clock:
        """The clock this index reads time through."""
        return self._clock

    @property
    def ttl(self) -> float:
        """Seconds a listing lives when its writer names no expiry."""
        raise NotImplementedError

    def scope_snapshot(self, snapshot: IndexSnapshot) -> IndexSnapshot:
        """Apply this index's ownership rules to a refill snapshot.

        Args:
            snapshot (IndexSnapshot): rows returned by the current refill.
        """
        return snapshot

    async def get(self, vfs_path: str) -> LookupResult:
        raise NotImplementedError

    async def get_many(self, vfs_paths: Sequence[str]) -> dict[str, FileStat]:
        """Read retained rows by path, omitting missing entries.

        Args:
            vfs_paths (Sequence[str]): mount-absolute entry keys.
        """
        rows: dict[str, FileStat] = {}
        for path in dict.fromkeys(vfs_paths):
            entry = (await self.get(path)).entry
            if entry is not None:
                rows[path] = entry
        return rows

    def seed(
        self,
        entries: dict[str, FileStat],
        children: dict[str, list[str]],
        expires_at: datetime,
        *,
        version: str | None = None,
    ) -> None:
        """Merge a snapshot; flush deferred writes before operations or close.

        Repeated seeds merge by path. Clear discards queued snapshots.

        Args:
            entries (dict[str, FileStat]): rows by path.
            children (dict[str, list[str]]): each listed folder's children.
            expires_at (datetime): when the listings expire.
            version (str | None): the backend version the snapshot was read
                at; it replaces the version of every listed folder, and
                None clears it.
        """
        raise NotImplementedError

    async def put(self, vfs_path: str, entry: FileStat) -> None:
        raise NotImplementedError

    async def add_entry(
        self,
        vfs_path: str,
        entry: FileStat,
        expired_at: datetime | None = None,
    ) -> None:
        """Keep a row a create just made, named in its parent's listing.

        A listing held for the parent gains the name, in order, and stays
        what it was: a complete one stays complete, since the create is
        the only change to it. Replacing a directory with a file leaves
        the parent partial so a coexisting prefix can be listed again.
        With none held, the parent gets a partial
        listing that names the one entry, which proves it without proving
        anything absent.

        Args:
            vfs_path (str): mount-absolute entry key.
            entry (FileStat): the created entry.
            expired_at (datetime | None): the latest a listing this starts
                may live, None for the store's own lifetime.
        """
        raise NotImplementedError

    async def replace_if_unchanged(
        self, vfs_path: str, predecessor: str, entry: FileStat
    ) -> bool:
        """Replace an existing row atomically without renewing its listing.

        Custom stores may decline this optimization without writing.

        Args:
            vfs_path (str): mount-absolute entry key.
            predecessor (str): serialized row captured before the probe.
            entry (FileStat): confirmed replacement metadata.
        """
        return False

    async def list_dir(
        self, vfs_path: str, child: str | None = None
    ) -> ListResult:
        """A directory's listing.

        Given ``child``, the one key a lookup asks about, its entries are
        narrowed to that key, kept where the listing names it, so a stat
        of each child of a large directory costs no scan or copy of the
        whole listing, which made ``ls`` of one quadratic
        (strukto-ai/mirage#1840). A custom store may answer the whole
        listing instead: callers check the key against the entries
        either way.

        Args:
            vfs_path (str): the directory's key.
            child (str | None): the key to narrow the entries to.
        """
        raise NotImplementedError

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
        """Cache a complete directory listing.

        A complete listing names every child, so a child the previous
        listing named and this one does not is gone: its row goes, and a
        gone directory takes its listing and every row beneath it. Rows
        only ``put`` wrote were never named, so they stay. A window (the
        newest N messages, the last N days) is served as the listing but
        proves nothing absent, so it evicts nothing.

        Args:
            vfs_path (str): the listed directory's virtual path.
            entries (Sequence[tuple[str, FileStat]]): every child.
            expired_at (datetime | None): optional freshness deadline.
            window (bool): the entries are a capped window, not every
                child.
            excluded (tuple[str, ...]): nested mount roots to preserve.
            version (str | None): the backend version the listing was read
                at; it replaces the stored one, and None clears it.

        Returns:
            list[Evicted]: the children the previous listing named and
            this one does not.
        """
        result = await self._set_dir(
            vfs_path,
            entries,
            expired_at,
            partial=False,
            evict=not window,
            excluded=excluded,
            version=version,
        )
        assert result is not None
        return result

    async def report_gone(self, gone: list[Evicted]) -> None:
        """Hand children a re-list found gone to the mount's cleanup.

        A raw store belongs to no mount, so there is nothing to clean.

        Args:
            gone (list[Evicted]): the children the backend no longer has.
        """
        return None

    async def entries(self) -> dict[str, FileStat]:
        raise NotImplementedError

    async def set_partial_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None = None,
    ) -> None:
        """Cache observed children without claiming a complete directory.

        Stores supporting partial freshness return these keys under
        ``ListResult.partial_entries`` until expiry or invalidation. A
        partial listing proves nothing complete, so it carries no version.
        The default preserves the conservative put-only behavior for custom
        stores: their next lookup refreshes the parent.

        Args:
            vfs_path (str): the listed directory's virtual path.
            entries (Sequence[tuple[str, FileStat]]): observed children.
            expired_at (datetime | None): optional freshness deadline.
        """
        await self.invalidate_dir(vfs_path)
        for name, entry in entries:
            await self.put(f"{vfs_path.rstrip('/')}/{name}", entry)

    async def refill_token(self) -> str:
        """Token captured before fetching listings, including descendant seeds."""
        raise NotImplementedError

    async def invalidate_missing(self, paths: Sequence[str]) -> bool:
        """Expire complete parent listings contradicted by observed paths.

        Args:
            paths (Sequence[str]): immediate child keys, scoped by the mount.
        """
        raise NotImplementedError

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
    ) -> list[Evicted] | None:
        """Commit a fetched listing unless a point observation retired it.

        None means rejected; rejected listings report no deletions.

        Args:
            vfs_path (str): directory key.
            entries (Sequence[tuple[str, FileStat]]): fetched children.
            token (str): token captured before the backend fetch.
            expired_at (datetime | None): optional deadline.
            partial (bool): incomplete page.
            window (bool): capped view which proves nothing absent.
            excluded (tuple[str, ...]): nested mounts to preserve.
            version (str | None): backend listing version.
        """
        return await self._set_dir(
            vfs_path,
            entries,
            expired_at,
            partial=partial,
            evict=not partial and not window,
            excluded=excluded,
            version=version,
            refill=token,
        )

    async def held_dirs(self, folders: Sequence[str]) -> dict[str, DirStamp]:
        """Which listing each folder holds, of those with a complete, live one.

        Args:
            folders (Sequence[str]): directory keys.
        """
        held: dict[str, DirStamp] = {}
        for folder in folders:
            listing = await self.list_dir(folder)
            if listing.entries is not None:
                held[folder] = DirStamp(listing.version, "")
        return held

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
        """Commit the complete listings one fetch proved, a folder before
        those below it, each as ``refill_dir`` does.

        A folder that holds a live listing keeps it: one that landed while
        the fetch ran may be newer, and replacing it would report its newer
        children gone.

        Args:
            listings (Sequence[tuple[str, Sequence[tuple[str, FileStat]]]]):
                each directory key with its fetched children.
            token (str): token captured before the backend fetch.
            expired_at (datetime | None): optional deadline.
            excluded (tuple[str, ...]): nested mounts to preserve.
            refused (Mapping[str, str] | None): the stamp ``held_dirs`` gave
                each live listing that may not be served, which gives way.
            written (dict[str, list[Evicted]] | None): what is returned,
                filled as folders are written, so a caller that passes it has
                their deletions when another folder's write fails.

        Returns:
            dict[str, list[Evicted]]: the deletions of each folder written;
            one that kept its listing, or whose fetch was retired, is left
            out.
        """
        written = {} if written is None else written
        for folder, entries in listings:
            if folder not in (refused or {}):
                if (await self.list_dir(folder)).entries is not None:
                    continue
            gone = await self.refill_dir(
                folder, entries, token, expired_at, excluded=excluded
            )
            if gone is not None:
                written[folder] = gone
        return written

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
        """The one listing write ``set_dir`` and ``refill_dir`` go through;
        a stale ``refill`` token answers None."""
        raise NotImplementedError

    async def invalidate_entry(self, vfs_path: str) -> None:
        """Drop a changed row and demote its parent listing to partial.

        Retain siblings, the original deadline and deletion history. Clear
        the parent's version and window without recording a new observation.
        Missing or stale membership must never become fresh.

        Args:
            vfs_path (str): mount-absolute entry key.
        """
        raise NotImplementedError

    async def invalidate_dir(self, vfs_path: str) -> None:
        raise NotImplementedError

    async def invalidate_prefix(
        self,
        vfs_path: str,
        *,
        excluded: tuple[str, ...] = (),
        remember: bool = False,
    ) -> None:
        """Drop ``vfs_path`` and everything cached below it.

        ``invalidate_dir`` drops one directory's listing and its direct
        children's entries, which is enough for a mutation that named a
        path. A push notification that can only name a scope needs the
        whole subtree gone, because the listings further down were
        cached independently and nothing above them expires them.

        Args:
            vfs_path (str): Mount-absolute root of the subtree.
            excluded (tuple[str, ...]): nested mount roots to preserve.
            remember (bool): retain current membership as deletion history
                for the next complete listing; False forgets it.
        """
        raise NotImplementedError

    def listed_this_command(self, folder: str) -> bool:
        """Whether the running command fetched ``folder``'s listing itself.

        A raw store belongs to no mount and no command, so it cannot tell
        and answers False; a mount's view answers from its cache manager.

        Args:
            folder (str): mount-absolute listing key.
        """
        return False

    async def stored_listing(
        self, key: str, glob: bool = False
    ) -> list[str] | None:
        """A directory's listing as the index holds it, None when the index
        holds no complete, live listing for it.

        The mount's read policy rides the index: a listing past its bound,
        or one a ``fresh`` mount's check refuses, answers None here. A
        window (the newest messages, the last days) answers no glob: the
        backend moves its window to the span the glob asks for.

        Args:
            key (str): the directory's key.
            glob (bool): the listing answers a glob word.
        """
        listing = await self.list_dir(key)
        if glob and listing.window:
            return None
        return listing.entries

    async def stored_stat(
        self, key: str, proves: Callable[[str], bool] | None = None
    ) -> FileStat | None:
        """A stat the stored listings answer, None when none does.

        The row the parent's listing holds answers it, so a listing costs
        one request and the stat of each child after it none. A complete
        listing that does not name the path answers ENOENT the same way,
        where ``proves`` says its folder's listing proves a name absent; a
        window that does not answers nothing, and neither does a listing
        that proves nothing. A directory whose own listing is held answers
        with the row a subtree read kept for it.

        Args:
            key (str): the path's key, below the mount root.
            proves (Callable[[str], bool] | None): whether a folder's
                complete listing proves a name it leaves out absent; None
                for every one.

        Raises:
            FileNotFoundError: a complete, live listing of the parent does
                not name the path.
        """
        folder = key.rsplit("/", 1)[0] or "/"
        listing = await self.list_dir(folder, key)
        if listing.entries is not None:
            if key not in listing.entries:
                if listing.window or (
                    proves is not None and not proves(folder)
                ):
                    return None
                raise enoent(key)
        elif key not in (listing.partial_entries or []):
            if await self.stored_listing(key) is None:
                return None
        row = (await self.get(key)).entry
        return row if isinstance(row, FileStat) else None

    @staticmethod
    def _check_tree_limit(over: bool) -> None:
        if over:
            raise WalkDeclinedError("cached tree exceeds walk limit")

    async def read_dirs(
        self, folders: Sequence[str], excluded: tuple[str, ...] = ()
    ) -> dict[str, DirRead]:
        """The last folder's listing, and those a walk of the tree opens
        after it, as far as one read goes.

        A walk opens the last folder first and then the folders in it, so a
        store that reads ahead follows that order. This one reads no
        further than the last folder, and leaves its rows to ``get``.

        Args:
            folders (Sequence[str]): the directory keys still to open, a
                walk handing the last ``read_ahead`` of them.
            excluded (tuple[str, ...]): nested mounts to stay out of.
        """
        return {folders[-1]: DirRead(await self.list_dir(folders[-1]))}

    async def serves_listing(self, folder: str, version: str | None) -> bool:
        """Whether a live listing may be served as it is.

        A raw store belongs to no mount, so it serves each one; a mount's
        view asks the mount's read policy, and whether it still owns the
        folder.

        Args:
            folder (str): the listed directory's key.
            version (str | None): the version stored with the listing.
        """
        return True

    def serves_ahead(self, read: DirRead) -> bool:
        """Whether what was read of a folder stands, asked as the walk opens
        it and once the listing gate has answered.

        False once something written here since may have changed it. A store
        that cannot tell serves what it read.

        Args:
            read (DirRead): what ``read_dirs`` answered of the folder.
        """
        return True

    def serves_row(self, vfs_path: str) -> bool:
        """Whether a row read ahead with its listing may be served now.

        A raw store belongs to no mount, so it serves each one; a mount's
        view asks whether the mount still owns the key.

        Args:
            vfs_path (str): the row's key.
        """
        return True

    async def stored_tree(
        self, key: str, limit: int | None = None, *, level: bool = False
    ) -> dict[str, FileStat] | None:
        """A subtree read the stored listings answer, None when one does not.

        Every entry below the directory as its parent's listing holds it,
        keyed by its path below ``key``: what a walk of ``readdir`` and
        ``stat`` over the same listings would see. None while any directory
        under it has no complete, live listing; a window is not one.

        Args:
            key (str): the directory's key.
            limit (int | None): cap a level or decline a larger tree.
            level (bool): ask only for an ordered prefix of this directory.
                A store without that shortcut leaves the listing to readdir.
        """
        if level:
            return None
        found: dict[str, FileStat] = {}
        base = "" if key == "/" else key
        pending = [key]
        ahead: dict[str, DirRead] = {}
        while pending:
            folder = pending[-1]
            read = ahead.pop(folder, None)
            if read is None or not self.serves_ahead(read):
                ahead = await self.read_dirs(pending[-self.read_ahead :])
                read = ahead.pop(folder, None)
            if (
                read is None
                or read.listing.window
                or read.listing.entries is None
                or not await self.serves_listing(folder, read.listing.version)
            ):
                return None
            if not self.serves_ahead(read):
                # The gate answered for a version, so what is read again may
                # be served where that has not moved.
                version = read.listing.version
                ahead = await self.read_dirs(pending[-self.read_ahead :])
                read = ahead.pop(folder, None)
                if (
                    read is None
                    or read.listing.window
                    or read.listing.version != version
                ):
                    return None
            children = read.listing.entries
            if children is None:
                return None
            pending.pop()
            if limit is not None:
                self._check_tree_limit(len(found) + len(children) > limit)
            for child in children:
                row = None
                if read.rows is None:
                    row = (await self.get(child)).entry
                elif self.serves_row(child):
                    row = read.rows.get(child)
                if not isinstance(row, FileStat):
                    return None
                found[child[len(base) + 1 :]] = row
                if row.type is FileType.DIRECTORY:
                    pending.append(child)
        return found

    async def holds_subtree(self, vfs_path: str) -> bool:
        """Whether a listing is cached at ``vfs_path`` or anywhere under it.

        Asked when a removed path may be a folder, to avoid a subtree scan
        for each plain-file delete. Only a retained listing counts, even
        one past its ttl (expiry is checked when it is read). A row or
        tombstone does not prove a listing remains below the path. A
        children-first delete stream may already have removed every
        listing before the folder's own event arrives.

        A store that cannot tell answers True, so callers conservatively
        drop the subtree and refetch it.

        Args:
            vfs_path (str): Mount-absolute path that was removed.
        """
        return True

    async def invalidate(self) -> None:
        """Mark every entry stale without discarding it.

        The difference from ``clear`` is what a later lookup can tell.
        ``clear`` leaves an empty store, which reads exactly like a store
        that was never filled, so a backend whose index *is* its listing
        cannot tell an invalidation from an empty repository. Expiring
        instead keeps that distinction: the lookup answers EXPIRED and
        the backend knows to refetch.
        """
        raise NotImplementedError

    async def outdate(self) -> None:
        """Mark every entry stale to the commands that begin after this.

        For a host that drops its caches and names no change. A command
        already running keeps the listings it has, and any it is waiting
        for, as it would with no cache at all. A store that cannot tell its
        readers apart expires them for all.
        """
        await self.invalidate()

    async def clear(self) -> None:
        raise NotImplementedError

    async def close(self) -> None:
        self._closed = True
