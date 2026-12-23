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
from collections import deque
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
    Set,
)
from dataclasses import dataclass
from typing import cast

from mirage.cache.index.config import row_json
from mirage.errors.fs import MissingPathError, fs_strerror, is_aborting
from mirage.errors.types import SearchIndexError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import check_memory, memory_budget, memory_room
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.yield_budget import YieldBudget
from mirage.policy.errors import PolicyError
from mirage.types import FileEntry, FileRead, FileStat, FileType, PathSpec
from mirage.utils.sanitize import byte_length
from mirage.workspace.planner.constants import WALK_ROWS

logger = logging.getLogger(__name__)

# The most bytes of names and metadata one page of a search answer holds.
SEARCH_PAGE_BYTES = 1024 * 1024
# The pages a search can hold at once: the walk's, the one before it while its
# files are still read, one read ahead, and the next folder's first.
PAGES_HELD = 4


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


def _weighed(
    entry: FileEntry | MissingPathError,
) -> tuple[FileEntry | MissingPathError, int]:
    """A row as it is kept, and the bytes of its path, index wire row and
    content.

    Args:
        entry (FileEntry | MissingPathError): the row, after the inline
            limit.
    """
    size = byte_length(entry.path.virtual) + byte_length(entry.path.vfs_path)
    if isinstance(entry, MissingPathError):
        return entry, size
    if entry.stat is not None:
        try:
            size += byte_length(row_json(entry.stat))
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
    return entry, size + (0 if entry.content is None else len(entry.content))


class SearchRowsHeld:
    """The bytes of the rows that the searches of one command hold together."""

    def __init__(self) -> None:
        self._whole = 0
        # A page begun lets go of the one PAGES_HELD before it.
        self._pages: deque[int] = deque(maxlen=PAGES_HELD)

    def keep(self, size: int) -> None:
        """Count ``size`` more bytes of an answer held to the command's end.

        Args:
            size (int): the bytes.
        """
        self._whole += size
        self._check()

    def release(self, size: int) -> None:
        """Take back rows of an answer that failed.

        Args:
            size (int): their bytes.
        """
        self._whole -= size

    def turn_page(self) -> None:
        """Begin a page."""
        self._pages.append(0)

    def keep_on_page(self, size: int) -> None:
        """Count ``size`` more bytes of the page begun last.

        Args:
            size (int): the bytes.
        """
        self._pages[-1] += size
        self._check()

    def _check(self) -> None:
        check_memory(self._whole + sum(self._pages))


class BatchCollector:
    """Validate and collect file rows within the command’s memory budget.

    Args:
        page_files (int | None): the most files one page may name; None
            collects the whole answer.
        held (SearchRowsHeld | None): what the command's other searches
            hold beside this one's rows.
    """

    def __init__(
        self,
        page_files: int | None = None,
        held: SearchRowsHeld | None = None,
    ) -> None:
        self.page_files = page_files
        self._held = SearchRowsHeld() if held is None else held
        # Set once the index paged last has no more rows to send, or is
        # closed.
        self.answered = asyncio.Event()
        # The answer handed over in pages, for the command to close if it is
        # stopped before it gets it.
        self.cursor: SearchCursor | None = None

    def failure(self, exc: Exception) -> Exception:
        """What a failure of the index becomes. Read in pages, it ends the
        search of its folder alone, unless the command was stopped, its
        memory is full or a policy is broken.

        Args:
            exc (Exception): what the index raised.
        """
        if (
            self.page_files is None
            or isinstance(exc, (MemoryExhausted, PolicyError))
            or is_aborting(exc)
        ):
            return exc
        return SearchIndexError(fs_strerror(exc) or str(exc))

    def pages(
        self, stream: AsyncIterator[FileEntry], allowance: int
    ) -> AsyncIterator[list[FileEntry]]:
        """Hand over a covering, ordered cursor a page at a time. Closing
        the pages closes the cursor, even before the first is pulled.

        Args:
            stream (AsyncIterator[FileEntry]): the backend's search result.
            allowance (int): maximum bytes to retain across all candidates.
        """
        answered = self.answered = asyncio.Event()
        rows = aiter(stream)

        async def close() -> None:
            await close_quietly(rows)
            answered.set()

        pages = self._each_page(rows, allowance, answered)
        return cast(
            AsyncIterator[list[FileEntry]],
            OutputStream(cast(AsyncIterator[bytes], pages), close),
        )

    async def _each_page(
        self,
        rows: AsyncIterator[FileEntry],
        allowance: int,
        answered: asyncio.Event,
    ) -> AsyncIterator[list[FileEntry]]:
        """The pages of a cursor.

        Args:
            rows (AsyncIterator[FileEntry]): the cursor.
            allowance (int): maximum bytes to retain across all candidates.
            answered (asyncio.Event): set once it has sent all it has.
        """
        page_files = WALK_ROWS if self.page_files is None else self.page_files
        budget = YieldBudget()
        while not answered.is_set():
            page: list[FileEntry] = []
            size = files = 0
            while (
                len(page) < WALK_ROWS
                and files < page_files
                and size < SEARCH_PAGE_BYTES
            ):
                await budget.run()
                try:
                    found = await anext(rows)
                except StopAsyncIteration:
                    answered.set()
                    break
                except Exception as exc:
                    raise self.failure(exc)
                entry = _candidate(found, allowance)
                if entry.content is not None:
                    allowance -= len(entry.content)
                row, weight = _weighed(entry)
                if not page:
                    self._held.turn_page()
                self._held.keep_on_page(weight)
                size += weight
                page.append(cast(FileEntry, row))
                if (
                    entry.stat is None
                    or entry.stat.type is not FileType.DIRECTORY
                ):
                    files += 1
            if page:
                yield page

    async def candidates(
        self, stream: AsyncIterator[FileEntry], allowance: int
    ) -> list[FileEntry]:
        """Collect every row of a search.

        Args:
            stream (AsyncIterator[FileEntry]): the backend's search result.
            allowance (int): maximum bytes to retain across all candidates.
        """
        return cast(
            list[FileEntry],
            await self._collect(stream, allowance, _candidate),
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
    ) -> list[FileEntry | MissingPathError]:
        """Drain and close the cursor while the mount and caller are bound.
        A cursor that fails keeps none of its rows, so what they held is
        released.

        Args:
            stream (AsyncIterator[T]): rows from the backend.
            allowance (int): remaining inline bytes.
            prepare (Callable): validate a row against the remaining space.
        """
        entries: list[FileEntry | MissingPathError] = []
        budget = YieldBudget()
        kept = 0
        try:
            async for row in stream:
                await budget.run()
                entry = prepare(row, allowance)
                if entry is None:
                    continue
                if isinstance(entry, FileEntry) and entry.content is not None:
                    allowance -= len(entry.content)
                if memory_budget() is not None:
                    entry, size = _weighed(entry)
                    kept += size
                    self._held.keep(size)
                entries.append(entry)
        except BaseException:
            # Another folder's answer can be coming in beside this one.
            self._held.release(kept)
            raise
        finally:
            await close_quietly(stream)
        return entries


@dataclass(frozen=True, slots=True)
class FileBatch:
    """Admitted paths and their command-local read and stat answers.

    Args:
        paths (Set[str]): canonical virtual names of candidate files, in
            the order the search named them.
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

    paths: Set[str]
    candidates_current: Callable[[PathSpec], bool]
    read: Callable[..., Awaitable[bytes | None]]
    stat: Callable[[PathSpec], Awaitable[FileStat | None]]
    retained_read: Callable[[PathSpec], Awaitable[bytes | None]]
    _can_prune: Callable[[], bool]

    @property
    def covers_tree(self) -> bool:
        """Whether the search can still replace listing this scope."""
        return self._can_prune()


def walk_place(path: str) -> list[str]:
    """What a depth-first walk that takes each folder's entries by name
    sorts ``path`` by.

    Args:
        path (str): a virtual or mount-relative path.
    """
    return path.split("/")


class PageOrder:
    """Holds a paged answer to its promise of unique paths in walk order."""

    def __init__(self) -> None:
        self._last: str | None = None

    def follow(self, key: str) -> None:
        """Take in the next row's path.

        Args:
            key (str): the path, below the mount.

        Raises:
            SearchIndexError: the row breaks the promise.
        """
        last = self._last
        if key == last:
            raise SearchIndexError(f"search index named '{key}' twice")
        if last is not None and walk_place(last) > walk_place(key):
            raise SearchIndexError(
                f"search index named '{key}' out of walk order"
            )
        self._last = key


class SearchCursor:
    """A covering search's answer, read a page at a time as the walk moves
    on. It lists each folder from the paths below it, and lets a page go
    once the walk needs the next. The answer is a snapshot: no later change
    adds a file or takes one away, and each is still admitted when it is
    read.

    Args:
        first (Sequence[FileEntry]): the first page's rows.
        pages (AsyncIterator[list[FileEntry]]): the pages after it.
        hold (Callable): holds a page's rows for the walk.
        answered (asyncio.Event): set once the index has no more rows to
            send, or is closed.
    """

    def __init__(
        self,
        first: Sequence[FileEntry],
        pages: AsyncIterator[list[FileEntry]],
        hold: Callable[[Sequence[FileEntry], PageOrder], FileBatch | None],
        answered: asyncio.Event,
    ) -> None:
        self.answered = answered
        self._pages = pages
        self._hold = hold
        self._order = PageOrder()
        # The page's paths, and the place of the first the walk has not taken.
        self._names: tuple[str, ...] = ()
        self._at = 0
        self._folder: str | None = None
        self._ended = False
        self._ahead: list[FileEntry] | None = None
        self._turn(first)

    @property
    def empty(self) -> bool:
        """Whether the first page named nothing."""
        return not self._names

    def _turn(self, rows: Sequence[FileEntry]) -> None:
        self._page = self._hold(rows, self._order)
        self._names = () if self._page is None else tuple(self._page.paths)
        self._at = 0

    def batch_for(self, path: PathSpec) -> FileBatch | None:
        """The page holding ``path``, None for a file the ordinary reads
        must answer.

        Args:
            path (PathSpec): the file.
        """
        page = self._page
        return page if page and path.virtual in page.paths else None

    async def stat(self, path: PathSpec) -> FileStat | None:
        """The row a page holds for ``path``, or the folder the walk is
        about to enter.

        Args:
            path (PathSpec): a path ``children`` handed over.
        """
        if path.virtual == self._folder:
            return FileStat(
                name=path.virtual.rsplit("/", 1)[-1], type=FileType.DIRECTORY
            )
        page = self.batch_for(path)
        return None if page is None else await page.stat(path)

    async def _read_ahead(self) -> bool:
        """Whether another page follows, read now if none waits."""
        if self._ahead is None and not self._ended:
            self._ahead = await anext(self._pages, None)
            self._ended = self._ahead is None
        return self._ahead is not None

    async def _head(self) -> str | None:
        """The next path the walk has to take, from the next page once this
        one is done."""
        while self._at == len(self._names) and await self._read_ahead():
            rows, self._ahead = self._ahead, None
            self._turn(rows or ())
        return self._names[self._at] if self._at < len(self._names) else None

    async def names_up_to(
        self,
        folder: str,
        last: str,
        listing: Callable[[], Awaitable[list[str]]],
    ) -> list[str]:
        """The names in the folder the walk enters that sort no later than
        ``last``, which ``rg`` needs before the folder's first file: they
        can hold ignore rules.

        Args:
            folder (str): the folder's virtual path.
            last (str): the last name that matters.
            listing (Callable): the folder's ordinary listing, for a page
                that ends before it can tell.
        """
        prefix = folder.rstrip("/") + "/"
        end = walk_place(prefix + last)

        def past(path: str) -> bool:
            return not path.startswith(prefix) or walk_place(path) > end

        head = await self._head()
        if head is None or past(head):
            return []
        names: dict[str, None] = {}
        for at in range(self._at, len(self._names)):
            path = self._names[at]
            if past(path):
                return list(names)
            names[prefix + path[len(prefix) :].split("/", 1)[0]] = None
        # The page ends inside the folder: only the last page is sure to
        # name all.
        return await listing() if await self._read_ahead() else list(names)

    async def children(self, folder: str) -> AsyncGenerator[str, None]:
        """The entries of one folder the walk enters, as the pages reach
        them.

        Args:
            folder (str): the folder's virtual path.
        """
        prefix = folder.rstrip("/") + "/"
        last = None
        while True:
            head = await self._head()
            if head is None or not head.startswith(prefix):
                return
            end = head.find("/", len(prefix))
            child = head if end < 0 else head[:end]
            if end < 0 or child == last:
                self._at += 1
            if child == last:
                continue
            self._folder = None if end < 0 else child
            last = child
            yield child

    async def aclose(self) -> None:
        """Close the index's stream."""
        self._ended = True
        await close_quietly(self._pages)
