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

import copy
import threading
from collections import Counter, OrderedDict
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, replace
from time import monotonic
from weakref import WeakSet

from mirage.cache.index.config import DirRead, ListResult, ReadMark
from mirage.cache.index.constants import (
    DROPS_KEPT,
    LISTING_TRUST_WINDOW,
    ROW_READ_BATCH,
)
from mirage.cache.index.scope import (
    command_started,
    sole_command_started,
    tick,
)
from mirage.types import FileStat
from mirage.utils.clock import Clock

_WRITES_BY_PREFIX: Counter[str] = Counter()
_ROW_WRITES_BY_PREFIX: Counter[str] = Counter()
# Each row written within the last window, with its write count and time.
_ROWS_WRITTEN_BY_PREFIX: dict[str, OrderedDict[str, tuple[int, float]]] = {}
# The drops by this process's host, oldest first: the tick each came at, and
# the index's generation it replaced with the one it began.
_DROPS_BY_PREFIX: dict[str, list[tuple[int, str, str]]] = {}
# The open memos on each prefix, which share its write count.
_HOLDERS_BY_PREFIX: dict[str, WeakSet["ListingMemo"]] = {}
_PREFIX_LOCK = threading.Lock()


@dataclass
class _Read:
    writes_before: int
    read_at: float
    expires_at: float
    listing: ListResult
    row_writes: int
    rows: dict[str, FileStat | None]
    # Where each listed key sits, built on the first lookup of one.
    positions: dict[str, int] | None = None


def _positions(kept: _Read) -> dict[str, int]:
    if kept.positions is None:
        keys = kept.listing.entries or kept.listing.partial_entries or []
        kept.positions = {key: at for at, key in enumerate(keys)}
    return kept.positions


def _copied(row: FileStat) -> FileStat:
    """A kept row as a caller is handed it, whose edit never reaches it."""
    return replace(row, extra=copy.deepcopy(row.extra))


def _answer(
    listing: ListResult, child: str | None, kept: _Read | None
) -> ListResult:
    """A listing as ``read`` answers it: a kept one copied, so a
    caller's edit never reaches it, or, given ``child``, narrowed to
    that key where it is listed.

    Args:
        listing (ListResult): the listing read.
        child (str | None): the key to narrow the entries to.
        kept (_Read | None): the read that keeps the listing, if any.
    """
    if child is None and kept is None:
        return listing
    named = child is not None and (
        child in (listing.entries or listing.partial_entries or [])
        if kept is None
        else child in _positions(kept)
    )

    def keys(entries: list[str] | None) -> list[str] | None:
        if entries is None:
            return None
        if child is None:
            return list(entries)
        return [child] if named else []

    return listing.model_copy(
        update={
            "entries": keys(listing.entries),
            "partial_entries": keys(listing.partial_entries),
        }
    )


class ListingMemo:
    """The listings one store read for the running commands.

    A read is served again only to the command that made it, only while
    no listing write to the key prefix has finished since the read began,
    for under LISTING_TRUST_WINDOW seconds, and never past the listing's
    own expiry. A command's first lookup of one child in a folder reads
    only that child and keeps nothing; a later one reads and keeps the
    whole listing. Row reads batch at most ROW_READ_BATCH siblings and share
    this lifetime, a row the batch did not find is left to a lookup of its
    own, and a row-only write drops that row alone. Each fill drops the
    oldest reads no command can be served any more, so a read stays held
    for about one window. The key prefix's write count lives while an open
    memo holds the prefix.

    Args:
        key_prefix (str): the store's key prefix, whose writes count.
        clock (Clock): the store's clock, whose wall time a listing's
            expiry is compared with.
    """

    def __init__(self, key_prefix: str, clock: Clock) -> None:
        self._key_prefix = key_prefix
        self._clock = clock
        self._reads: OrderedDict[tuple[int, str], _Read] = OrderedDict()
        # The folders each command looked a child up in, and when.
        self._looked: OrderedDict[tuple[int, str], float] = OrderedDict()
        self._closed = False
        with _PREFIX_LOCK:
            _HOLDERS_BY_PREFIX.setdefault(key_prefix, WeakSet()).add(self)

    def _current(
        self, writes: int, read_at: float, expires_at: float | None
    ) -> bool:
        return (
            writes == _WRITES_BY_PREFIX[self._key_prefix]
            and monotonic() - read_at < LISTING_TRUST_WINDOW
            and (expires_at is None or self._clock.now() < expires_at)
        )

    def _live(self, kept: _Read) -> bool:
        return self._current(kept.writes_before, kept.read_at, kept.expires_at)

    def stands(self, read: DirRead) -> bool:
        """Whether a listing read ahead may still be used: for as long as a
        kept one is served, and while no row has been written either.

        Args:
            read (DirRead): the listing, with where its read began.
        """
        mark = read.mark
        return mark is None or (
            self._current(mark.writes, mark.at, read.expires_at)
            and mark.row_writes == _ROW_WRITES_BY_PREFIX[self._key_prefix]
        )

    def allows(self, paths: Sequence[str]) -> bool:
        """Whether this command's live listings already name every path.

        Args:
            paths (Sequence[str]): observed immediate child keys.
        """
        stamp = sole_command_started()
        if stamp is None:
            return False
        for path in paths:
            folder = path.rsplit("/", 1)[0] or "/"
            kept = self._reads.get((stamp, folder))
            if kept is None or not self._live(kept):
                return False
            if path not in _positions(kept):
                return False
        return True

    def contradicts(self, paths: Sequence[str]) -> bool:
        """Whether a live listing any open memo on this prefix keeps
        leaves out one of the paths.

        Args:
            paths (Sequence[str]): observed immediate child keys.
        """
        observed: dict[str, list[str]] = {}
        for path in paths:
            observed.setdefault(path.rsplit("/", 1)[0] or "/", []).append(path)
        with _PREFIX_LOCK:
            memos = list(_HOLDERS_BY_PREFIX.get(self._key_prefix, ()))
        return any(
            memo._live(kept)
            and any(path not in _positions(kept) for path in observed[folder])
            for memo in memos
            for (_, folder), kept in list(memo._reads.items())
            if folder in observed
        )

    async def read(
        self,
        folder: str,
        fetch: Callable[[], Awaitable[tuple[ListResult, float | None]]],
        child: str | None = None,
        narrow: Callable[[], Awaitable[tuple[ListResult, float | None]]]
        | None = None,
    ) -> ListResult:
        """A folder's listing, read from Redis at most once per command.

        Args:
            folder (str): the listed folder's key.
            fetch (Callable[[], Awaitable[tuple[ListResult, float | None]]]):
                reads the listing from Redis and answers it with its
                expiry, or with None when there is no live listing to keep.
            child (str | None): the one key a lookup asks about, to
                narrow the entries to.
            narrow (Callable[[], Awaitable[tuple[ListResult, float | None]]]
                | None): reads the listing narrowed to ``child`` alone.
        """
        stamp = sole_command_started()
        if stamp is None:
            if narrow is not None:
                return (await narrow())[0]
            return _answer((await fetch())[0], child, None)
        kept = self._reads.get((stamp, folder))
        if kept is not None and self._live(kept):
            return _answer(kept.listing, child, kept)
        if narrow is not None and self._first_lookup(stamp, folder):
            return (await narrow())[0]
        mark = self.mark()
        listing, expires_at = await fetch()
        read = (
            None
            if expires_at is None
            else self.keep(mark, folder, listing, expires_at, {})
        )
        return _answer(listing, child, read)

    def mark(self) -> ReadMark:
        """Where a read of Redis begins, for ``keep`` once it has answered."""
        return ReadMark(
            sole_command_started(),
            _WRITES_BY_PREFIX[self._key_prefix],
            _ROW_WRITES_BY_PREFIX[self._key_prefix],
            monotonic(),
        )

    def keep(
        self,
        mark: ReadMark,
        folder: str,
        listing: ListResult,
        expires_at: float,
        rows: dict[str, FileStat],
    ) -> _Read | None:
        """Keep a copy of a listing for the command that read it, None where
        no command did or a listing write has finished since.

        Args:
            mark (ReadMark): where the read began.
            folder (str): the listed folder's key.
            listing (ListResult): the listing read.
            expires_at (float): the listing's own expiry.
            rows (dict[str, FileStat]): the rows read with it.
        """
        if (
            mark.stamp is None
            or _WRITES_BY_PREFIX[self._key_prefix] != mark.writes
        ):
            return None
        while self._reads and not self._live(next(iter(self._reads.values()))):
            self._reads.popitem(last=False)
        read = _Read(
            mark.writes,
            mark.at,
            expires_at,
            listing,
            mark.row_writes,
            {path: _copied(row) for path, row in rows.items()},
        )
        read.listing = _answer(listing, None, read)
        self._reads.pop((mark.stamp, folder), None)
        self._reads[mark.stamp, folder] = read
        return read

    def whole(self, folder: str) -> DirRead | None:
        """The listing the running command keeps of a folder, with the row of
        every child, None where it lacks one.

        Args:
            folder (str): the listed folder's key.
        """
        stamp = sole_command_started()
        kept = None if stamp is None else self._reads.get((stamp, folder))
        if kept is None or not self._live(kept):
            return None
        self._drop_rewritten(kept)
        rows: dict[str, FileStat] = {}
        for child in kept.listing.entries or []:
            row = kept.rows.get(child)
            if row is None:
                return None
            rows[child] = _copied(row)
        return DirRead(
            _answer(kept.listing, None, kept),
            rows,
            ReadMark(stamp, kept.writes_before, kept.row_writes, kept.read_at),
            kept.expires_at,
        )

    def _drop_rewritten(self, kept: _Read) -> None:
        """Drop the rows of a kept listing written since they were read.

        Args:
            kept (_Read): the kept listing.
        """
        writes = _ROW_WRITES_BY_PREFIX[self._key_prefix]
        if kept.row_writes == writes:
            return
        with _PREFIX_LOCK:
            written = _ROWS_WRITTEN_BY_PREFIX.get(self._key_prefix)
            for done, (count, _) in (written or {}).items():
                if count > kept.row_writes:
                    kept.rows.pop(done, None)
        kept.row_writes = writes

    def _first_lookup(self, stamp: int, folder: str) -> bool:
        now = monotonic()
        while (
            self._looked
            and now - next(iter(self._looked.values())) >= LISTING_TRUST_WINDOW
        ):
            self._looked.popitem(last=False)
        if (stamp, folder) in self._looked:
            return False
        self._looked[stamp, folder] = now
        return True

    async def row(
        self,
        path: str,
        fetch: Callable[[Sequence[str]], Awaitable[dict[str, FileStat]]],
    ) -> FileStat | None:
        """Batch a listed row with its siblings within the listing's lifetime.

        Args:
            path (str): the row's index key.
            fetch (Callable[[Sequence[str]], Awaitable[dict[str, FileStat]]]):
                reads the listed rows in one request.
        """
        stamp = sole_command_started()
        if stamp is None:
            return None
        folder = path.rsplit("/", 1)[0] or "/"
        key = (stamp, folder)
        kept = self._reads.get(key)
        if kept is None or not self._live(kept):
            return None
        self._drop_rewritten(kept)
        writes = kept.row_writes
        if path in kept.rows:
            row = kept.rows[path]
        else:
            position = _positions(kept).get(path)
            if position is None:
                return None
            paths = kept.listing.entries or kept.listing.partial_entries or []
            start = position // ROW_READ_BATCH * ROW_READ_BATCH
            missing = [
                p
                for p in paths[start : start + ROW_READ_BATCH]
                if p not in kept.rows
            ]
            fetched = await fetch(missing)
            found = {p: fetched.get(p) for p in missing}
            if (
                self._live(kept)
                and _ROW_WRITES_BY_PREFIX[self._key_prefix] == writes
            ):
                kept.rows.update(found)
            row = found[path]
        return None if row is None else _copied(row)

    def row_wrote(self, path: str) -> None:
        """Count a finished write of one row, keeping its siblings' reads.

        Args:
            path (str): the written row's index key.
        """
        now = monotonic()
        with _PREFIX_LOCK:
            _ROW_WRITES_BY_PREFIX[self._key_prefix] += 1
            written = _ROWS_WRITTEN_BY_PREFIX.setdefault(
                self._key_prefix, OrderedDict()
            )
            written.pop(path, None)
            written[path] = (_ROW_WRITES_BY_PREFIX[self._key_prefix], now)
            while (
                now - next(iter(written.values()))[1] >= LISTING_TRUST_WINDOW
            ):
                written.popitem(last=False)

    def wrote(self) -> None:
        """Count a finished listing write to the key prefix."""
        with _PREFIX_LOCK:
            _WRITES_BY_PREFIX[self._key_prefix] += 1

    def dropped(self, before: str, after: str) -> None:
        """Note a drop by the host, which replaced one generation of the
        index with the next. Each mount's store on the prefix makes one of
        its own.

        Args:
            before (str): the generation replaced.
            after (str): the generation begun.
        """
        with _PREFIX_LOCK:
            drops = _DROPS_BY_PREFIX.setdefault(self._key_prefix, [])
            drops.append((tick(), before, after))
            if len(drops) > DROPS_KEPT:
                drops.pop(0)

    def served(self, current: str) -> list[str]:
        """The generations the running command is served listings of: the
        current one, and each that only drops by this host since it began
        have replaced. Each drop names the generation it replaced, so they
        link up in whichever order Redis answered them.

        Args:
            current (str): the index's generation now.
        """
        served = [current]
        started = command_started()
        if started is None:
            return served
        with _PREFIX_LOCK:
            replaced = {
                after: before
                for at, before, after in _DROPS_BY_PREFIX.get(
                    self._key_prefix, ()
                )
                if at > started
            }
        while (before := replaced.pop(served[-1], None)) is not None:
            served.append(before)
        return served

    def close(self) -> None:
        """Drop the kept listings and release the key prefix.

        The last open memo on a prefix drops its write count, so a host
        that cycles through prefixes keeps none it no longer uses.
        """
        self._reads.clear()
        self._looked.clear()
        if self._closed:
            return
        self._closed = True
        with _PREFIX_LOCK:
            holders = _HOLDERS_BY_PREFIX.get(self._key_prefix)
            if holders is not None:
                holders.discard(self)
            if not holders:
                _HOLDERS_BY_PREFIX.pop(self._key_prefix, None)
                _WRITES_BY_PREFIX.pop(self._key_prefix, None)
                _DROPS_BY_PREFIX.pop(self._key_prefix, None)
                _ROW_WRITES_BY_PREFIX.pop(self._key_prefix, None)
                _ROWS_WRITTEN_BY_PREFIX.pop(self._key_prefix, None)
