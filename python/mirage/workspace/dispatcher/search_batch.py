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
from functools import partial
from typing import cast

from mirage.cache.index.config import row_json
from mirage.errors.fs import MissingPathError, fs_strerror, is_aborting
from mirage.errors.types import SearchIndexError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import check_memory, memory_budget, memory_room
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.yield_budget import YieldBudget
from mirage.observe.trace import operation_span
from mirage.policy.errors import PolicyError
from mirage.types import FileEntry, FileRead, FileStat, FileType, PathSpec
from mirage.utils.sanitize import byte_length
from mirage.workspace.planner.constants import WALK_ROWS

logger = logging.getLogger(__name__)

# The most bytes of names and metadata one page of a search answer holds.
SEARCH_PAGE_BYTES = 1024 * 1024
# The pages a search can hold at once: the walk's, the one before it while its
# files are still read, and the next folder's first.
PAGES_HELD = 3


async def trace_search[T](method: str, ask: Callable[[], Awaitable[T]]) -> T:
    """Trace one admitted search through handoff of its answer or first page.

    Args:
        method (str): the directory search operation.
        ask (Callable[[], Awaitable[T]]): fetch and check the candidates.
    """
    with operation_span(
        "search.index", {"mirage.search.method": method}
    ) as span:
        try:
            answer = await ask()
        except BaseException:
            span.set_attribute("mirage.search.outcome", "failed")
            raise
        if answer is None:
            span.set_attribute("mirage.search.outcome", "declined")
        elif isinstance(answer, SearchCursor):
            span.set_attribute("mirage.search.outcome", "paged")
        else:
            span.set_attribute("mirage.search.outcome", "candidates")
            if isinstance(answer, FileBatch):
                span.set_attribute(
                    "mirage.search.candidate_count", len(answer.paths)
                )
            elif isinstance(answer, list):
                span.set_attribute(
                    "mirage.search.candidate_count", len(answer)
                )
        return answer


def ends_command(exc: Exception) -> bool:
    """Whether a failure ends the whole command, not only the folder or the
    store it was met in: the command was stopped, its memory is full or a
    policy is broken.

    Args:
        exc (Exception): the failure.
    """
    return isinstance(exc, (MemoryExhausted, PolicyError)) or is_aborting(exc)


def index_failure(exc: Exception) -> Exception:
    """What a failure of a search index becomes: the end of its folder's
    search alone, unless it ends the command.

    Args:
        exc (Exception): what the index raised.
    """
    if ends_command(exc):
        return exc
    failed = SearchIndexError(fs_strerror(exc) or str(exc))
    failed.__cause__ = exc
    return failed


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
        """Count ``size`` more bytes of an answer held whole, until it is
        let go.

        Args:
            size (int): the bytes.
        """
        self._whole += size
        self._check()

    def release(self, size: int) -> None:
        """Take back ``size`` bytes of an answer held whole.

        Args:
            size (int): the bytes.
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

    def drop_page(self) -> None:
        """Take back the page begun last."""
        self._pages.pop()

    def _check(self) -> None:
        check_memory(self._whole + sum(self._pages))


@dataclass(frozen=True, slots=True)
class SearchPage:
    """One page of an index's answer.

    Args:
        rows (list[FileEntry]): the rows.
        last (bool): whether the index has sent all it has.
    """

    rows: list[FileEntry]
    last: bool


class BatchCollector:
    """Validate and collect file rows within the command’s memory budget.

    Args:
        page_files (int | None): the most files one page may name; None
            collects the whole answer.
        held (SearchRowsHeld | None): what the command's other searches
            hold beside this one's rows.
        ends_at (Callable[[PathSpec], bool] | None): for a search that may
            stop at any file, whether a page may end at one. Its first page
            is then one file, and each page after it as many as all before
            it. None fills every page.
    """

    def __init__(
        self,
        page_files: int | None = None,
        held: SearchRowsHeld | None = None,
        ends_at: Callable[[PathSpec], bool] | None = None,
    ) -> None:
        self.page_files = page_files
        self.ends_at = ends_at
        self._held = SearchRowsHeld() if held is None else held
        # The bytes counted for a whole answer.
        self._kept = 0
        # Whether the page begun last is this answer's.
        self._paged = False
        # The answer handed over in pages, for the command to close if it is
        # stopped before it gets it.
        self.cursor: SearchCursor | None = None

    def pages(
        self, stream: AsyncIterator[FileEntry], allowance: int
    ) -> AsyncIterator[SearchPage]:
        """Hand over a covering, ordered cursor a page at a time. Closing
        the pages closes the cursor, even before the first is pulled.

        Args:
            stream (AsyncIterator[FileEntry]): the backend's search result.
            allowance (int): maximum bytes to retain across all candidates.
        """
        cursor = aiter(stream)
        pages = cast(AsyncIterator[bytes], self._each_page(cursor, allowance))
        return cast(
            AsyncIterator[SearchPage],
            OutputStream(pages, partial(close_quietly, cursor)),
        )

    async def _each_page(
        self, cursor: AsyncIterator[FileEntry], allowance: int
    ) -> AsyncIterator[SearchPage]:
        page_files = WALK_ROWS if self.page_files is None else self.page_files
        budget = YieldBudget()
        last = False
        seen = 0
        while not last:
            rows: list[FileEntry] = []
            size = files = ends = 0
            most = page_files if self.ends_at is None else max(1, seen)
            while (
                len(rows) < WALK_ROWS
                and files < page_files
                and ends < most
                and size < SEARCH_PAGE_BYTES
            ):
                await budget.run()
                try:
                    entry = _candidate(await anext(cursor), allowance)
                    if entry.content is not None:
                        allowance -= len(entry.content)
                    row, weight = _weighed(entry)
                    if not rows:
                        self._held.turn_page()
                        self._paged = True
                    self._held.keep_on_page(weight)
                    size += weight
                    rows.append(cast(FileEntry, row))
                    if (
                        entry.stat is None
                        or entry.stat.type is not FileType.DIRECTORY
                    ):
                        files += 1
                        ends += self.ends_at is None or self.ends_at(
                            entry.path
                        )
                except StopAsyncIteration:
                    last = True
                    break
                except Exception as exc:
                    raise index_failure(exc)
            seen += files
            yield SearchPage(rows, last)

    def let_go(self) -> None:
        """Stop counting a whole answer the command has dropped."""
        self._held.release(self._kept)
        self._kept = 0

    def drop_page(self) -> None:
        """Stop counting the page of an answer dropped for a new one."""
        if self._paged:
            self._held.drop_page()
            self._paged = False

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
                    self._kept += size
                    self._held.keep(size)
                entries.append(entry)
        except BaseException:
            # Another folder's answer can be coming in beside this one.
            self.let_go()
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
        leaves (Callable[[PathSpec], bool]): whether a hit is left to its
            own read, the batch neither holding nor fetching it.
        fetches (Callable[[PathSpec], bool]): whether the batch has yet to
            fetch a hit, with the ones after it, when the command reads it.
        let_go (Callable[[], None]): stops counting the rows.
    """

    paths: Set[str]
    candidates_current: Callable[[PathSpec], bool]
    read: Callable[..., Awaitable[bytes | None]]
    stat: Callable[[PathSpec], Awaitable[FileStat | None]]
    retained_read: Callable[[PathSpec], Awaitable[bytes | None]]
    _can_prune: Callable[[], bool]
    leaves: Callable[[PathSpec], bool]
    fetches: Callable[[PathSpec], bool]
    let_go: Callable[[], None]

    @property
    def covers_tree(self) -> bool:
        """Whether the search can still replace listing this scope."""
        return self._can_prune()

    async def aclose(self) -> None:
        """Stop counting the rows, once the command has dropped them."""
        self.let_go()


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
        pages (AsyncIterator[SearchPage]): the index's pages.
        hold (Callable): checks a page's rows and holds them for the walk.
    """

    def __init__(
        self,
        pages: AsyncIterator[SearchPage],
        hold: Callable[[Sequence[FileEntry], PageOrder], FileBatch | None],
    ) -> None:
        # Set once the index has sent all it has, or is closed.
        self.answered = asyncio.Event()
        self._pages = pages
        self._hold = hold
        self._order = PageOrder()
        self._page: FileBatch | None = None
        # The page's paths, and the place of the first the walk has not taken.
        self._names: tuple[str, ...] = ()
        self._at = 0
        self._folder: str | None = None

    @property
    def empty(self) -> bool:
        """Whether the first page named nothing."""
        return not self._names

    async def turn(self) -> None:
        """Take the next page, the first before the walk begins. A failure
        closes the index."""
        try:
            page = await anext(self._pages, SearchPage([], True))
            self._page = self._hold(page.rows, self._order)
        except BaseException:
            await self.aclose()
            raise
        self._names = () if self._page is None else tuple(self._page.paths)
        self._at = 0
        if page.last:
            self.answered.set()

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

    async def _head(self) -> str | None:
        """The next path the walk has to take, from the next page once this
        one is done."""
        while self._at == len(self._names) and not self.answered.is_set():
            await self.turn()
        return self._names[self._at] if self._at < len(self._names) else None

    async def names_up_to(self, folder: str, last: str) -> list[str]:
        """The names this page holds in the folder the walk enters that sort
        no later than ``last``, which ``rg`` needs before the folder's first
        file: they can hold ignore rules. A name the next page holds comes
        too late.

        Args:
            folder (str): the folder's virtual path.
            last (str): the last name that matters.
        """
        prefix = folder.rstrip("/") + "/"
        end = walk_place(prefix + last)
        names: dict[str, None] = {}
        await self._head()
        for at in range(self._at, len(self._names)):
            path = self._names[at]
            if not path.startswith(prefix) or walk_place(path) > end:
                break
            names[prefix + path[len(prefix) :].split("/", 1)[0]] = None
        return list(names)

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
        await close_quietly(self._pages)
        self.answered.set()
