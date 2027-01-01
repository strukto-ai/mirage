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
from collections import Counter, deque
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Mapping,
)
from contextlib import suppress
from dataclasses import dataclass
from functools import partial
from itertools import batched, product
from typing import Protocol

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.generic.rg import walk_filter
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    dispatched_call,
    feeds_pipe,
)
from mirage.commands.builtin.grep_pushdown import (
    BesideSearch,
    CompiledHints,
    SearchBinding,
    SearchHints,
    SearchInputs,
    SearchLookup,
    SearchOriginals,
)
from mirage.commands.builtin.grep_select import (
    dir_admitted,
    excluded_by,
    file_admitted,
)
from mirage.commands.builtin.rg_filetypes import selects_types
from mirage.commands.builtin.rg_glob import IgnoreRules, walk_candidate
from mirage.commands.builtin.rg_scan import last_rule_name
from mirage.commands.builtin.types import (
    FolderListing,
    FolderOverLimit,
    FolderRefused,
    FolderSearch,
    FolderWalk,
    GrepFlags,
    NextReads,
    RgFlags,
    SearchTerms,
)
from mirage.commands.builtin.utils.links import (
    crosses_mounts,
    links_of,
    mount_root,
    mount_view,
    mounts_of,
    own_output,
)
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.errors import UsageError
from mirage.commands.types import Context, WalkCharge
from mirage.context.session_context import current_caller
from mirage.core.generic.find import TreeCursor
from mirage.errors.fs import fs_strerror, is_confirmed_missing
from mirage.errors.types import SearchIndexError, WalkLimitError
from mirage.io.memory import memory_room
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource, IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.observe.context import revision_for
from mirage.policy.errors import PolicyDenied
from mirage.rs.stream import OpenStream
from mirage.types import (
    FileSearchQuery,
    FileStat,
    FileType,
    PathSpec,
    ReaddirFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.encoding import bom_of
from mirage.utils.errors import CycleError
from mirage.utils.filetype import get_extension, name_matches
from mirage.utils.glob_walk import glob_level
from mirage.utils.key_prefix import mount_key, under_path
from mirage.utils.path import glob_prefix_match, parent, respell_one
from mirage.view.types import LinkView, MountView
from mirage.workspace.dispatcher.search_batch import (
    FileBatch,
    SearchCursor,
    index_failure,
    walk_place,
)
from mirage.workspace.files import reader_of
from mirage.workspace.planner.constants import (
    READ_AHEAD_BYTES,
    READ_AHEAD_HELD,
    WALK_ROWS,
)
from mirage.workspace.planner.types import ReadTree
from mirage.workspace.planner.walk import (
    SiblingReads,
    defer_subtrees,
    first_read,
    lists_locally,
    paged_subtrees,
    tree_walk,
)

logger = logging.getLogger(__name__)


def _queries(
    hints: CompiledHints,
    grouped: bool,
    *,
    line_output: bool,
    reads_binary: bool,
) -> tuple[SearchTerms | None, SearchTerms | None]:
    """Use the stronger literals only for a grouped lookup. Keep the
    conservative query for any scopes it declines.
    """

    def query(hint: SearchHints | None) -> SearchTerms | None:
        if hint is None:
            return None
        return SearchTerms(
            hint.texts,
            hint.whole_word,
            hint.ignore_case,
            line_output,
            reads_binary,
        )

    containing = query(hints.containing)
    return (
        query(hints.grouped) if grouped and hints.grouped else containing
    ), containing


def grep_terms(
    f: GrepFlags, hints: CompiledHints, grouped: bool
) -> tuple[SearchTerms | None, SearchTerms | None]:
    return _queries(
        hints,
        grouped,
        line_output=not (
            f.line_numbers
            or f.byte_offsets
            or f.after_context is not None
            or f.before_context is not None
            or f.null_data
        ),
        reads_binary=f.binary_mode == "text",
    )


def rg_terms(
    f: RgFlags, hints: CompiledHints, grouped: bool
) -> tuple[SearchTerms | None, SearchTerms | None]:
    return _queries(
        hints,
        grouped,
        line_output=not (
            f.line_numbers
            or f.byte_offsets
            or f.column
            or f.vimgrep
            or f.context_after
            or f.context_before
            or f.stop_on_nonmatch
            or f.null_data
            or f.multiline
        ),
        reads_binary=f.text or f.null_data or f.binary,
    )


def _linked(links: LinkView | None, virtual: str) -> bool:
    """Whether a link leads ``virtual`` elsewhere, at its name or above it.

    A mount's search sees only what its backend holds, never a link, so it
    can judge no such path.

    Args:
        links (LinkView | None): the namespace's symlink facts.
        virtual (str): the walked path.
    """
    if links is None:
        return False
    try:
        return links.resolve(virtual) != virtual
    except CycleError as exc:
        logger.debug("%s: a link loop stands in it: %s", virtual, exc)
        return True


def candidate_reads(
    stream: ReadStreamFn,
    narrowed: Callable[[PathSpec], Awaitable[ByteSource | None]],
) -> ReadStreamFn:
    """A read that searches what ``narrowed`` answers for a file.

    The walk still lists, filters, orders and labels every file; a file
    ``narrowed`` answers empty prints exactly what one with no match
    would (-c counts 0, -L lists it), one it answers with lines is
    searched over them, and None reads the file.

    Args:
        stream (ReadStreamFn): the bound read op.
        narrowed (Callable[[PathSpec], Awaitable[ByteSource | None]]):
            what to search in place of a file, or None for the file
            itself.
    """

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        data = await narrowed(path)
        if isinstance(data, bytes):
            if data:
                yield data
            return
        chunks = stream(path) if data is None else data
        try:
            async for chunk in chunks:
                if chunk:
                    yield chunk
        finally:
            await close_quietly(chunks)

    return read


# A walked operand, and whether the limit is the one on an index's hits.
type _Limit = tuple[str, bool]


@dataclass(slots=True)
class FoundFile:
    """A file a walk found, and what was to read it then. The walk can be in
    another folder by the time the command gets there.

    Args:
        virtual (str): the file.
        page (FileBatch | None): the page, or the folder's whole answer, held
            until the command is past the file; None where it holds none.
        alone (bool): whether its read starts no batch of the files around it.
        inputs (SearchInputs | None): what the walk was reading through,
            where the folders of a line have one each.
    """

    virtual: str
    page: FileBatch | None
    alone: bool = False
    inputs: SearchInputs | None = None


class WaitingFiles:
    """The files a walk has found that the command is not past yet.

    A walk that goes on ahead of the command must not pass the file a limit
    stops it at. So each file waiting counts as one the command may charge
    to the limit it was found under, whatever the search said of it, until
    it is charged there or the command is past it. Nor may it go so far that
    the command holds more than two of an index's pages for the files
    waiting.

    Args:
        taken (Mapping[_Limit, int]): how many files each limit has charged.
        bounds (Mapping[_Limit, int]): the limits, those below 0 left out.
    """

    def __init__(
        self, taken: Mapping[_Limit, int], bounds: Mapping[_Limit, int]
    ) -> None:
        self.taken = taken
        self.bounds = bounds
        self.files: deque[FoundFile] = deque()
        self.newest: FileBatch | None = None
        self.reading = False
        self.due: dict[str, tuple[int, _Limit]] = {}
        self.counts: Counter[_Limit] = Counter()
        self.holds = False

    def add(
        self, virtual: str, limit: _Limit | None, page: FileBatch | None
    ) -> FoundFile:
        """Count a file the walk found.

        Args:
            virtual (str): the file.
            limit (_Limit | None): the limit its read may charge, None for
                one that costs nothing.
            page (FileBatch | None): the page, or the folder's whole answer,
                held until the command is past the file; None where it holds
                none.
        """
        found = FoundFile(virtual, page)
        self.files.append(found)
        if page is not None:
            self.newest = page
        if limit is not None:
            times, limit = self.due.get(virtual, (0, limit))
            self.due[virtual] = times + 1, limit
            if times == 0:
                self.counts[limit] += 1
        return found

    def read_through(self, virtual: str, inputs: SearchInputs) -> None:
        """Say what reads the file the walk found last.

        Args:
            virtual (str): that file.
            inputs (SearchInputs): what the walk was reading through.
        """
        found = self.files[-1]
        if found.virtual != virtual:
            raise RuntimeError(f"{virtual} is not the file found last")
        found.inputs = inputs

    def hold(self) -> None:
        """Keep the walk at the file it found last until the command has
        read it."""
        self.holds = True

    def limit(self, virtual: str) -> _Limit | None:
        """The limit a file waiting was found under.

        Args:
            virtual (str): the file.
        """
        _, limit = self.due.get(virtual, (0, None))
        return limit

    def current(self, virtual: str) -> FoundFile | None:
        """What the walk found, for the command's read of the file it is
        at; None where no walk goes ahead.

        Args:
            virtual (str): that file.
        """
        if not self.reading or not self.files:
            return None
        found = self.files[0]
        if found.virtual != virtual:
            raise RuntimeError(f"{virtual} is not the file being read")
        return found

    def below(self, folder: str) -> bool:
        """Whether the command has yet to pass a file below ``folder``.

        Args:
            folder (str): the folder's virtual path.
        """
        return any(under_path(file.virtual, folder) for file in self.files)

    def reached(self) -> None:
        """The command is at the next file, and past the one before."""
        if self.reading:
            virtual = self.files.popleft().virtual
            times, limit = self.due.get(virtual, (0, None))
            if times > 1 and limit is not None:
                self.due[virtual] = times - 1, limit
            else:
                self.charged(virtual)
        self.reading = True
        if len(self.files) == 1:
            self.holds = False

    def charged(self, virtual: str) -> None:
        """A file that is charged costs nothing more.

        Args:
            virtual (str): the file.
        """
        _, limit = self.due.pop(virtual, (0, None))
        if limit is not None:
            self.counts[limit] -= 1

    def room(self) -> bool:
        """Whether the walk may go on: it is not held, the files waiting are
        of one page, and none may be one a limit stops it at."""
        if self.holds:
            return False
        oldest = next(
            (file.page for file in self.files if file.page is not None), None
        )
        if oldest is not None and oldest is not self.newest:
            return False
        return all(
            not waiting
            or limit not in self.bounds
            or self.taken.get(limit, 0) + waiting <= self.bounds[limit]
            for limit, waiting in self.counts.items()
        )


class ChargeRead(Protocol):
    """Count a file the mount's search hands over in place of a read. It
    answers how many more the walk may read under that operand, None for no
    cap."""

    def __call__(
        self, path: PathSpec, batch: FileBatch | None, *, indexed: bool = False
    ) -> int | None: ...


class AwaitRead(Protocol):
    """Count a file among those waiting, as ``ChargeRead`` would, with the
    ``page`` held for it."""

    def __call__(
        self,
        path: PathSpec,
        batch: FileBatch | None,
        *,
        indexed: bool,
        page: FileBatch | None,
    ) -> FoundFile: ...


@dataclass(frozen=True, slots=True)
class CappedReads:
    """The readers of one search, which count each file once toward a limit.

    Args:
        walked (ReadStreamFn): reads a file the walk lists.
        indexed (ReadStreamFn): reads a file a path-only index answer names,
            like a current indexed candidate.
        charge (ChargeRead): counts a file that is not read.
        waiting (WaitingFiles): the files a walk found ahead of the command.
        awaits (AwaitRead): counts a file among them.
        left (Callable[[str], int | None]): how many more files a path-only
            index's answer may have read below the operand holding a path,
            None for no cap.
    """

    walked: ReadStreamFn
    indexed: ReadStreamFn
    charge: ChargeRead
    waiting: WaitingFiles
    awaits: AwaitRead
    left: Callable[[str], int | None]


class ChargedReads:
    """The files a search has counted toward its limits, each once."""

    def __init__(self) -> None:
        self._files: set[str] = set()
        # The last file counted below each operand read in walk order, which
        # tells them all.
        self._last: dict[str, list[str] | None] = {}

    def in_walk_order(self, root: str) -> None:
        """From here on the files below an operand come in walk order.

        Args:
            root (str): the operand.
        """
        self._last.setdefault(root, None)

    def has(self, root: str, path: str) -> bool:
        """Whether a file was counted.

        Args:
            root (str): the operand above it.
            path (str): the file's virtual path.
        """
        # A file can be counted before the walk reaches its first folder of
        # pages.
        if path in self._files:
            return True
        last = self._last.get(root)
        return last is not None and walk_place(path) <= last

    def add(self, root: str, path: str) -> None:
        """Count a file.

        Args:
            root (str): the operand above it.
            path (str): the file's virtual path.
        """
        if root in self._last:
            self._last[root] = walk_place(path)
        else:
            self._files.add(path)


def capped_reads(
    stream: ReadStreamFn,
    operands: list[PathSpec],
    mounts: MountView | None,
    links: LinkView | None = None,
    charge_walk_read: WalkCharge | None = None,
    charged: ChargedReads | None = None,
) -> CappedReads:
    """Readers for ordinary walks and for complete path-only index answers.

    A file counts once against the deepest walked operand above it, so a
    file named as an operand counts nothing; the one past the limit
    raises WalkLimitError in its place, and grep or rg stops walking the
    directory. A file the search rules out is never read, so it costs
    nothing.

    A fetch brings no more of the directory's files than the limit leaves,
    also when a file named as an operand starts it. With n of them, a
    directory limited to L files has at most L + n * (L + 2) fetched, and up
    to L - 1 more where the index leaves files out, whose own reads can use
    up the limit first.

    Args:
        stream (ReadStreamFn): the bound read op.
        operands (list[PathSpec]): the operands walked.
        mounts (MountView | None): the mount boundaries, which name each
            operand's limit.
        links (LinkView | None): resolve a followed walk's limit at its owner.
        charge_walk_read (WalkCharge | None): share the allowance for this
            scope and its originating operand.
        charged (ChargedReads | None): the files counted so far.
    """
    counted = ChargedReads() if charged is None else charged
    limits: dict[str, int] = {}
    indexed_limits: dict[str, int] = {}
    if mounts is not None and mounts.walk_limit is not None:
        for d in operands:
            try:
                virtual = links.resolve(d.virtual) if links else d.virtual
            except CycleError as exc:
                logger.debug("search limit for %s: %s", d.virtual, exc)
                continue
            limits[d.virtual] = mounts.walk_limit(virtual)
            if mounts.search_limit is not None:
                bound = mounts.search_limit(virtual)
                if bound is not None and bound != limits[d.virtual]:
                    indexed_limits[d.virtual] = bound
    capped = sorted(
        (
            d
            for d in operands
            if charge_walk_read is not None
            or limits.get(d.virtual, -1) >= 0
            or indexed_limits.get(d.virtual, -1) >= 0
        ),
        key=lambda d: len(d.virtual.rstrip("/")),
        reverse=True,
    )
    # Found twice where its folder is named too, a named file costs nothing
    # either time.
    named = {d.virtual for d in operands}
    taken: dict[_Limit, int] = {}
    bounds = {
        (virtual, separate): limit
        for separate, found in ((False, limits), (True, indexed_limits))
        for virtual, limit in found.items()
        if limit >= 0
    }
    waiting = WaitingFiles(taken, bounds)

    def allowance(
        path: PathSpec, batch: FileBatch | None, indexed: bool
    ) -> tuple[PathSpec, bool] | None:
        for d in capped:
            if path.virtual.startswith(d.virtual.rstrip("/") + "/"):
                found = waiting.limit(path.virtual)
                separate = d.virtual in indexed_limits and (
                    found[1]
                    if found is not None
                    else indexed
                    or (batch is not None and batch.candidates_current(path))
                )
                return d, separate
        return None

    def costs(d: PathSpec, path: PathSpec) -> bool:
        return path.virtual not in named and not counted.has(
            d.virtual, path.virtual
        )

    def charge(
        path: PathSpec, batch: FileBatch | None, *, indexed: bool = False
    ) -> int | None:
        found = allowance(path, batch, indexed)
        if found is None:
            return None
        d, separate = found
        key = (d.virtual, separate)
        count = taken.get(key, 0)
        limit = bounds.get(key, -1)
        if costs(d, path):
            if charge_walk_read is not None:
                charge_walk_read(d, limit, count, separate)
            elif 0 <= limit <= count:
                raise WalkLimitError(d, limit, indexed=separate)
            count += 1
            taken[key] = count
            counted.add(d.virtual, path.virtual)
            waiting.charged(path.virtual)
        # A shared allowance (``charge_walk_read``) spans other walks, so
        # what is left of it is not known here.
        if charge_walk_read is not None:
            return 0
        return None if limit < 0 else max(0, limit - count)

    def awaits(
        path: PathSpec,
        batch: FileBatch | None,
        *,
        indexed: bool,
        page: FileBatch | None,
    ) -> FoundFile:
        found = allowance(path, batch, indexed)
        limit = None
        if found is not None and costs(found[0], path):
            limit = found[0].virtual, found[1]
        return waiting.add(path.virtual, limit, page)

    def left(virtual: str) -> int | None:
        for d in capped:
            if virtual.startswith(d.virtual.rstrip("/") + "/"):
                key = (d.virtual, d.virtual in indexed_limits)
                limit = bounds.get(key)
                return (
                    None
                    if limit is None
                    else max(0, limit - taken.get(key, 0))
                )
        return None

    if not capped:
        return CappedReads(stream, stream, charge, waiting, awaits, left)

    async def read(
        path: PathSpec, *, indexed: bool = False
    ) -> AsyncIterator[bytes]:
        charge(path, None, indexed=indexed)
        chunks = stream(path)
        try:
            async for chunk in chunks:
                yield chunk
        finally:
            await close_quietly(chunks)

    return CappedReads(
        read,
        partial(read, indexed=True) if indexed_limits else read,
        charge,
        waiting,
        awaits,
        left,
    )


async def _candidate_lines(
    files: CommandFiles, path: PathSpec, terms: SearchTerms, drops_mark: bool
) -> ByteSource | None:
    """Use matching lines directly only when the command needs no offsets or context."""
    lines = files.lines_containing
    if terms.line_output and len(terms.texts) == 1:
        found: ByteSource | None = await lines(
            path, terms.texts[0], ignore_case=terms.ignore_case
        )
        if found is not None and drops_mark:
            found = await _unmarked(found)
        return found
    for text in terms.texts:
        found = await lines(path, text, ignore_case=terms.ignore_case)
        if found is None:
            return None
        if await _holds_line(found):
            return None
    return b""


async def _unmarked(found: ByteSource) -> ByteSource | None:
    """rg's ``lines_containing`` answer as it stands, or None, so the file
    is read, when it starts with a byte-order mark: rg drops a mark only
    where the file starts, which an answer cannot say it does. Under
    ``-E none`` rg keeps the mark, so its answer is not asked here.

    Args:
        found (ByteSource): the answer.
    """
    if isinstance(found, bytes):
        return None if bom_of(found) is not None else found
    head = b""
    async for chunk in found:
        head += chunk
        if len(head) >= 3:
            break
    if bom_of(head) is not None:
        await close_quietly(found)
        return None
    return _replayed(head, found)


async def _replayed(
    head: bytes, rest: AsyncIterator[bytes]
) -> AsyncIterator[bytes]:
    try:
        if head:
            yield head
        async for chunk in rest:
            yield chunk
    finally:
        await close_quietly(rest)


async def _holds_line(found: ByteSource) -> bool:
    """Whether a ``lines_containing`` answer holds a line.

    A stream is pulled to its first non-empty chunk and closed.

    Args:
        found (ByteSource): the answer.
    """
    if isinstance(found, bytes):
        return bool(found)
    try:
        async for chunk in found:
            if chunk:
                return True
        return False
    finally:
        await close_quietly(found)


def _call_width(
    concurrent_reads: Callable[[str], int] | None,
) -> Callable[[PathSpec], int] | None:
    """How many calls ``glob_level`` makes together for a list of operands.

    Args:
        concurrent_reads (Callable[[str], int] | None): how many calls the
            mount at a path takes at once, None for one at a time.
    """
    if concurrent_reads is None:
        return None
    return lambda path: concurrent_reads(path.virtual)


async def _directories(
    files: CommandFiles,
    paths: list[PathSpec],
    missing: dict[str, OSError],
    concurrent_reads: Callable[[str], int] | None,
) -> list[PathSpec]:
    """The operands that stat as directories, the scopes a walk covers,
    each stat asked together with the others its mount takes at once.

    Args:
        files (CommandFiles): the command's files.
        paths (list[PathSpec]): resolved operands.
        missing (dict[str, OSError]): definitive misses for the later walk.
        concurrent_reads (Callable[[str], int] | None): how many stats
            the mount at a path takes at once, None for one at a time.
    """

    async def kind(
        path: PathSpec,
    ) -> tuple[PathSpec, FileStat | None, OSError | ValueError | None]:
        try:
            return path, await files.stat(path), None
        except (OSError, ValueError) as exc:
            return path, None, exc

    found: list[PathSpec] = []
    async for path, info, exc in glob_level(
        paths, kind, _call_width(concurrent_reads)
    ):
        if info is None:
            if isinstance(exc, OSError) and is_confirmed_missing(exc, path):
                missing[path.virtual] = exc
            logger.debug("search scope %s: %s", path.virtual, exc)
            continue
        if info.type == FileType.DIRECTORY:
            found.append(path)
    return found


def _refusable(scope: PathSpec, links: LinkView | None) -> bool:
    """Whether the mount under a folder can judge a search of it, and so
    refuse one: the dispatcher checks a dotted spelling (``/db/.``)
    before the mount sees the call, but a mount knows no link.

    Args:
        scope (PathSpec): the folder searched.
        links (LinkView | None): the namespace's symlink facts.
    """
    return (
        scope.pattern is None
        and scope.walk_error is None
        and not _linked(links, scope.virtual)
    )


def _search_scope(scope: PathSpec, links: LinkView | None) -> bool:
    """Whether a mount's answer for a folder can stand in for its walk,
    which also needs the plain spelling the answer names its files in.

    Args:
        scope (PathSpec): the folder searched.
        links (LinkView | None): the namespace's symlink facts.
    """
    return _refusable(scope, links) and (
        scope.dotted is None or scope.dotted == scope.virtual + "/"
    )


def _index_only_operands(
    paths: list[PathSpec], mounts: MountView | None
) -> set[str]:
    """Find operands with walking disabled and a configured search limit.

    Args:
        paths (list[PathSpec]): resolved operands.
        mounts (MountView | None): the limits of each operand's mount.
    """
    if (
        mounts is None
        or mounts.walk_limit is None
        or mounts.search_limit is None
    ):
        return set()
    return {
        path.virtual
        for path in paths
        if mounts.walk_limit(path.virtual) == 0
        and mounts.search_limit(path.virtual) is not None
    }


def _independent_scopes(
    dirs: list[PathSpec], links: LinkView | None
) -> set[str]:
    """Choose explicit, unambiguous roots that do not overlap other operands.

    Args:
        dirs (list[PathSpec]): known or possible directory operands.
        links (LinkView | None): the namespace's symlink facts.
    """
    scopes = {d.virtual for d in dirs}
    eligible = scopes.copy()
    for directory in dirs:
        if not _search_scope(directory, links):
            eligible.discard(directory.virtual)

        # A listing has no originating operand. Keep overlapping roots on
        # the ordinary walk so one answer cannot hide another scope.
        ancestor = directory.virtual
        while ancestor != "/":
            ancestor = parent(ancestor)
            if ancestor in scopes:
                eligible.discard(ancestor)
                eligible.discard(directory.virtual)
                break
    return eligible


def _batch_counts(
    f: RgFlags,
    paths: list[PathSpec],
    cwd: str,
    mounts: MountView | None,
    links: LinkView | None,
) -> bool:
    """Offer one bounded batch before rg stats its count operands.

    A whole-file answer supplies both stat and bytes. A folder the mount
    leaves out still goes through the ordinary directory search.

    Args:
        f (RgFlags): the parsed search options.
        paths (list[PathSpec]): the resolved operands.
        cwd (str): the current directory.
        mounts (MountView | None): known mount boundaries.
        links (LinkView | None): namespace links.
    """
    return (
        not f.quiet
        and f.max_count is None
        and not f.stop_on_nonmatch
        and f.pre is None
        and not f.search_zip
        and f.sort in (None, "none", "path")
        and mounts is not None
        and not feeds_pipe()
        and all(
            not is_stdin(p)
            and p.dotted is None
            and not p.raw_path.endswith("/")
            and p.virtual != cwd
            and not mounts.is_root(p.virtual)
            and not mounts.descendants(p.virtual)
            for p in paths
        )
        and len(_independent_scopes(paths, links))
        == len({p.virtual for p in paths})
    )


def _prune_grep(flags: GrepFlags) -> bool:
    return (
        flags.recursive
        and not flags.dereference
        and not flags.count_only
        and not flags.invert
        and not flags.files_without_match
    )


async def _containing_hits(
    files: CommandFiles,
    scopes: Iterable[PathSpec],
    texts: tuple[str, ...],
    *,
    whole_word: bool,
    ignore_case: bool,
    prune: bool,
    settled: dict[str, FolderSearch] | None,
) -> set[str] | None:
    """Union complete answers in bounded batches. A pruned tree needs the
    virtual spelling, while a walk checks case-folded mount keys. With
    ``settled``, a scope whose index fails is refused there and names no
    file, and the others are still asked; without it the failure is raised.
    A search a rule denies answers None once its batch is in, so no answer
    settles a scope after the walk began.
    """

    async def ask(scope: PathSpec, text: str) -> list[PathSpec] | None:
        try:
            return await files.files_containing(
                scope,
                text,
                whole_word=whole_word,
                ignore_case=ignore_case,
                prune=prune,
            )
        except PolicyDenied as exc:
            logger.debug("search refused, reading each file: %s", exc)
            return None
        except Exception as exc:
            if settled is None:
                raise
            failure = index_failure(exc)
            if not isinstance(failure, SearchIndexError):
                raise
            settled[scope.virtual] = FolderRefused(str(failure))
            return []

    found: set[str] = set()
    queries = product(scopes, dict.fromkeys(texts))
    for batch in batched(queries, OPERAND_CONCURRENCY):
        answers = await asyncio.gather(
            *(ask(scope, text) for scope, text in batch)
        )
        for answer in answers:
            if answer is None:
                return None
            found.update(
                hit.virtual if prune else hit.vfs_path.lower()
                for hit in answer
            )
    return found


async def _containing_tree(
    files: CommandFiles,
    root: PathSpec,
    flags: GrepFlags | RgFlags,
    fixed_pattern: str | None,
    terms: SearchTerms | None,
    links: LinkView | None,
    settled: dict[str, FolderSearch],
    *,
    read_ahead: bool,
) -> dict[str, list[str]] | None:
    """Prune only if the index covers every alternative in the query."""
    # Path-only hits carry no sizes. Keep rg's listing when a batch needs
    # those sizes to avoid downloading large files twice. grep already
    # skips the listing, so leave each hit to its own read there.
    bounded = files.answers("bounded_read_ahead")
    if isinstance(flags, RgFlags):
        # A path-only answer omits ignore files whose contents did not match.
        sources = flags.ignore_sources
        ordered = files.answers("search_in_walk_order")
        if (
            flags.text
            or flags.null_data
            or flags.binary
            # Multiline search uses the listing's size to allocate once.
            or flags.multiline
            or flags.max_filesize is not None
            or flags.sort not in (None, "none", "path")
            or (not bounded and not (flags.quiet and ordered))
            or (
                (sources.dot or sources.vcs or sources.exclude) and not ordered
            )
        ):
            return None
    elif flags.binary_mode == "text":
        return None
    # -F may supply a literal too short for the compiled hints.
    texts = terms.texts if terms is not None else (fixed_pattern or "",)
    if not texts or any(not text or "\n" in text for text in texts):
        return None
    paths = await _containing_hits(
        files,
        (root,),
        texts,
        whole_word=terms is not None and terms.whole_word,
        ignore_case=terms.ignore_case
        if terms is not None
        else flags.ignore_case,
        prune=True,
        settled=settled,
    )
    if paths is None or root.virtual in settled:
        return None
    tree = _candidate_tree(root.virtual, paths, links)
    if (
        tree is not None
        and read_ahead
        and bounded
        and 1 < len(paths) <= WALK_ROWS
    ):
        base = root.virtual.rstrip("/")
        hidden = isinstance(flags, GrepFlags) or flags.hidden
        files.reads_tree(
            root.virtual,
            (p for p in paths if hidden or "/." not in p[len(base) :]),
        )
    return tree


def _candidate_tree(
    root: str, hits: Iterable[str], links: LinkView | None
) -> dict[str, list[str]] | None:
    """Name the candidate files and the directories that lead to them."""
    base = root.rstrip("/") or "/"
    prefix = base.rstrip("/") + "/"
    tree: dict[str, set[str]] = {}
    for child in hits:
        if not child.startswith(prefix) or _linked(links, child):
            return None
        while child != base:
            folder = parent(child)
            siblings = tree.setdefault(folder, set())
            if child in siblings:
                break
            siblings.add(child)
            child = folder
    return {folder: sorted(children) for folder, children in tree.items()}


def _index_covers(
    path: PathSpec,
    key: str,
    named: set[str],
    globs: tuple[str, ...] | None,
    unsearchable: tuple[str, ...],
) -> bool:
    """Whether a directory index can rule out this file on a miss."""
    return (
        path.virtual not in named
        and revision_for(path.virtual) is None
        and not name_matches(path.virtual, unsearchable)
        and (globs is None or any(glob_prefix_match(key, g) for g in globs))
    )


def _query_for(
    f: GrepFlags | RgFlags,
    paths: list[PathSpec],
    cwd: str,
    excluded: Callable[[str], bool] | None,
    terms: SearchTerms | None,
    originals: SearchOriginals | None,
    scope: PathSpec,
) -> FileSearchQuery:
    """Combine the content query with the paths any operand may reach.

    Match each entry as the walk of each operand above it spells and
    counts it. Always enter a folder holding an operand, since its walk
    starts inside that folder.

    Args:
        f (GrepFlags | RgFlags): the parsed flags.
        paths (list[PathSpec]): the line's operands.
        cwd (str): the session's working directory, which rg's globs
            are matched from.
        excluded (Callable[[str], bool] | None): whether a walked file's
            mount leaves it unread, by its virtual path.
        terms (SearchTerms | None): alternative literal hints.
        originals (SearchOriginals | None): patterns with resolved matching rules.
        scope (PathSpec): the folder searched.
    """
    query = partial(
        FileSearchQuery,
        texts=terms.texts if terms else (),
        whole_word=terms.whole_word if terms else False,
        ignore_case=terms.ignore_case if terms else False,
        patterns=originals.patterns if originals else None,
        syntax=originals.syntax if originals else None,
        modes=originals.modes if originals else None,
    )
    # A complete batch can still replace the directory walk at -m0.
    # No regular file can contribute a match. Keep directory diagnostics.
    if isinstance(f, RgFlags) and f.max_count == 0:
        return query(should_search_file=lambda _key: False)
    root = scope.virtual.rstrip("/")
    inside = [
        p.virtual.rstrip("/")
        for p in paths
        if p.virtual.startswith(root + "/")
    ]

    def holds_operand(child: str) -> bool:
        return any(
            below == child or below.startswith(child + "/") for below in inside
        )

    if isinstance(f, GrepFlags):
        filters = f.filters

        return query(
            should_search_file=lambda key: (
                file_admitted(key, filters)
                and (excluded is None or not excluded(f"{root}/{key}"))
            ),
            should_enter_directory=lambda key: (
                dir_admitted(key, filters) or holds_operand(f"{root}/{key}")
            ),
        )
    walk = walk_filter(f, excluded=excluded)
    depth = f.max_depth
    bases = [
        (p.virtual.rstrip("/") + "/", p.virtual, p.raw_path) for p in paths
    ]

    def admits_rg(key: str, is_dir: bool) -> bool:
        child = f"{root}/{key}"
        name = key.rsplit("/", 1)[-1]
        return (is_dir and holds_operand(child)) or any(
            (depth is None or child.count("/", len(above)) + is_dir < depth)
            and walk.may_admit(
                walk_candidate(respell_one(child, base, shown), cwd),
                name,
                is_dir,
                child,
            )
            for above, base, shown in bases
            if child.startswith(above)
        )

    return query(
        should_search_file=lambda key: admits_rg(key, False),
        should_enter_directory=lambda key: admits_rg(key, True),
        max_filesize=f.max_filesize,
    )


def _prints_names(f: GrepFlags | RgFlags) -> bool:
    """Whether the search prints at most one line for each file.

    Args:
        f (GrepFlags | RgFlags): the parsed flags.
    """
    return (
        f.files_only
        or f.files_without_match
        or f.count_only
        or (isinstance(f, RgFlags) and f.count_matches)
    )


def _page_limit(root: PathSpec, mounts: MountView | None) -> int:
    """The most files one page of a search may name: enough to tell that the
    search passed its limit.

    Args:
        root (PathSpec): the folder searched.
        mounts (MountView | None): the mount's limits.
    """
    limit = None
    if mounts is not None and mounts.search_limit is not None:
        limit = mounts.search_limit(root.virtual)
    if limit is None and mounts is not None and mounts.walk_limit is not None:
        limit = mounts.walk_limit(root.virtual)
    if limit is None or limit < 0:
        return WALK_ROWS
    return min(WALK_ROWS, limit + 1)


def _page_ends(
    f: GrepFlags | RgFlags, root: PathSpec
) -> Callable[[PathSpec], bool]:
    """Where a page may end in a search that may stop at any file: grep's
    after each, and rg's after one that sorts past the names that can hold
    ignore rules, in its folder and in those above it, which rg looks up as
    it enters each (``SearchCursor.names_up_to``).

    Args:
        f (GrepFlags | RgFlags): the parsed flags.
        root (PathSpec): the folder searched.
    """
    if isinstance(f, GrepFlags):
        return lambda path: True
    rules = last_rule_name(f.ignore_sources)
    above = root.virtual.rstrip("/") + "/"
    return lambda path: all(
        name > rules
        for name in path.virtual.removeprefix(above).strip("/").split("/")
    )


async def _page_stat(
    pages: SearchCursor, needs_size: bool, path: PathSpec
) -> FileStat | None:
    """The row a page holds for a path, None where a size the search needs
    is missing.

    Args:
        pages (SearchCursor): the answer.
        needs_size (bool): whether the search filters files by size.
        path (PathSpec): the path.
    """
    row = await pages.stat(path)
    if (
        needs_size
        and row is not None
        and row.type is FileType.FILE
        and row.size is None
    ):
        return None
    return row


async def _asked(
    files: CommandFiles,
    scope: PathSpec,
    query: FileSearchQuery,
    settled: dict[str, FolderSearch],
    *,
    inline_bytes: int,
    prune: bool,
    kept: bool = True,
    page_files: int | None = None,
    ends_at: Callable[[PathSpec], bool] | None = None,
) -> FileBatch | SearchCursor | None:
    """The scope's answer to ``query``, or None when its mount declines
    or refuses the search, its index fails or a policy denies it. The
    message is kept for the scope, as ``before_full_walk`` takes a refusal:
    the walk then reports the operand and reads nothing there. The mount
    decides which errors end the command instead
    (``index_failure``).

    Args:
        files (CommandFiles): the command's files.
        scope (PathSpec): the folder searched.
        query (FileSearchQuery): what the search asks.
        settled (dict[str, FolderSearch]): collects each refused scope.
        inline_bytes (int): the content the answer may carry.
        prune (bool): whether the answer may stand in for the walk.
        kept (bool): whether the command keeps the answer; one it drops
            holds none of the allowance its kept answers share.
        page_files (int | None): the most files a page of the answer may
            name; None collects it whole.
        ends_at (Callable[[PathSpec], bool] | None): where a page may end,
            for a search that may stop at any file (``_page_ends``).
    """
    try:
        return await files.search_files(
            scope,
            query,
            inline_bytes=inline_bytes,
            prune=prune,
            kept=kept,
            page_files=page_files,
            ends_at=ends_at,
        )
    except SearchIndexError as exc:
        settled[scope.virtual] = FolderRefused(str(exc))
    except OSError as exc:
        denied = fs_strerror(exc)
        if denied is None:
            raise
        settled[scope.virtual] = FolderRefused(denied)
    return None


async def _ask_refusal(
    files: CommandFiles,
    scope: PathSpec,
    query: FileSearchQuery,
    settled: dict[str, FolderSearch],
) -> None:
    """Ask a folder's mount only whether it refuses a search the walk
    runs anyway (``_asked``). A file-system error is no refusal: it leaves
    the folder to the walk, which meets and reports it as GNU's does.

    Args:
        files (CommandFiles): the command's files.
        scope (PathSpec): the folder searched.
        query (FileSearchQuery): what the search asks.
        settled (dict[str, FolderSearch]): collects each refused scope.
    """
    try:
        await files.search_files(
            scope, query, inline_bytes=0, prune=False, kept=False
        )
    except (SearchIndexError, OSError) as exc:
        refused = isinstance(exc, SearchIndexError)
        cause = exc.__cause__ if refused else exc
        if cause is not None and fs_strerror(cause) is not None:
            logger.debug("search refusal at %s: %s", scope.virtual, exc)
        elif refused:
            settled[scope.virtual] = FolderRefused(str(exc))
        else:
            raise


async def _ask_refusals(
    files: CommandFiles,
    scopes: list[PathSpec],
    settled: dict[str, FolderSearch],
    query_for: Callable[[PathSpec], FileSearchQuery],
    concurrent_reads: Callable[[str], int] | None,
) -> None:
    """Ask each distinct folder's mount whether it refuses the search
    (``_ask_refusal``), as many together as the mount takes.

    Args:
        files (CommandFiles): the command's files.
        scopes (list[PathSpec]): the folders searched.
        settled (dict[str, FolderSearch]): collects each refused scope.
        query_for (Callable[[PathSpec], FileSearchQuery]): each scope's
            query.
        concurrent_reads (Callable[[str], int] | None): how many calls the
            mount at a path takes at once, None for one at a time.
    """

    async def ask(scope: PathSpec) -> None:
        await _ask_refusal(files, scope, query_for(scope), settled)

    distinct = list({scope.virtual: scope for scope in scopes}.values())
    async for _ in glob_level(distinct, ask, _call_width(concurrent_reads)):
        pass


async def _search_batches(
    files: CommandFiles,
    dirs: list[PathSpec],
    links: LinkView | None,
    reads_binary: bool,
    settled: dict[str, FolderSearch],
    *,
    prune_scopes: set[str],
    redirected: bool,
    query_for: Callable[[PathSpec], FileSearchQuery],
    page_files: int | None,
    ends_at: Callable[[PathSpec], bool] | None,
    sharing: int,
    concurrent_reads: Callable[[str], int] | None,
    inline_bytes: Callable[[str], int | None] | None,
) -> dict[str, FileBatch | SearchCursor]:
    """Ask once per distinct scope, as many together as the mount takes,
    sharing one allowance across operands, ``sharing`` of them at least, or
    what the mount serving one raises it to (``inline_bytes``), with
    what the walk may search below each (``_query_for``); a scope
    whose mount refuses is settled (``_asked``). A dotted
    scope's answer cannot stand in for its walk, so its mount is asked
    only whether it refuses."""
    scopes = {d.virtual: d for d in dirs if _search_scope(d, links)}
    await _ask_refusals(
        files,
        [d for d in dirs if d.virtual not in scopes and _refusable(d, links)],
        settled,
        query_for,
        concurrent_reads,
    )
    if not scopes:
        return {}
    room = memory_room()
    among = max(len(scopes), sharing)

    def allowance(scope: PathSpec) -> int:
        if redirected:
            return 0
        raised = inline_bytes(scope.virtual) if inline_bytes else None
        budget = READ_AHEAD_BYTES if raised is None else raised
        return (budget if room is None else min(budget, room)) // among

    async def asked(
        scope: PathSpec,
    ) -> tuple[str, FileBatch | SearchCursor | None]:
        prune = scope.virtual in prune_scopes and not reads_binary
        batch = await _asked(
            files,
            scope,
            query_for(scope),
            settled,
            inline_bytes=allowance(scope),
            prune=prune,
            page_files=page_files if prune else None,
            ends_at=ends_at,
        )
        return scope.virtual, batch

    return {
        scope: batch
        async for scope, batch in glob_level(
            list(scopes.values()), asked, _call_width(concurrent_reads)
        )
        if batch is not None
    }


async def _blind_refusals(
    files: CommandFiles,
    dirs: list[PathSpec],
    links: LinkView | None,
    settled: dict[str, FolderSearch],
    query_for: Callable[[PathSpec], FileSearchQuery],
    concurrent_reads: Callable[[str], int] | None,
) -> None:
    """Before a search no index narrows reads every file below each
    directory operand, or meets the walk limit of a folder only its
    index may search, ask the operand's mount with no texts and no
    patterns, so it can refuse the search (``_ask_refusal``). Any other
    answer leaves the files to the walk.

    Args:
        files (CommandFiles): the command's files.
        dirs (list[PathSpec]): the directory operands.
        links (LinkView | None): the namespace's links.
        settled (dict[str, FolderSearch]): collects each refused scope.
        query_for (Callable[[PathSpec], FileSearchQuery]): the query of
            each scope, with neither texts nor patterns.
        concurrent_reads (Callable[[str], int] | None): how many calls the
            mount at a path takes at once, None for one at a time.
    """
    await _ask_refusals(
        files,
        [d for d in dirs if _refusable(d, links)],
        settled,
        query_for,
        concurrent_reads,
    )


async def ruled_out(
    files: CommandFiles,
    ctx: Context,
    dirs: list[PathSpec],
    named: set[str],
    terms: SearchTerms,
    *,
    read_ahead: bool = False,
    left: Callable[[str], int | None] | None = None,
    settled: dict[str, FolderSearch] | None = None,
    hits: set[str] | None = None,
) -> Callable[[PathSpec], Awaitable[bool]] | None:
    """A test for the walked files a search for ``terms`` cannot match,
    by the search of the mount serving each of ``dirs``; None when one of
    them does not answer for every file below it, or a rule refuses the
    search of one: its files are then read one by one, and each is judged
    by its own read.

    The test is true for a file the search rules out: one it does not
    name, among those it covers (``searchable``). A path named on the
    line is never ruled out by a search asked about directories, nor one
    pinned to a revision, since a search sees the current content, nor a
    file whose name the mount's search leaves out (``unsearchable``), nor
    a path a link leads elsewhere, which a mount's search never sees, nor a
    file the read cache holds (the warm read), which a read serves as it
    was cached. Each file ruled out is judged as the read it stands in
    for, so one a path rule refuses reports ``Permission denied``. A
    command on one mount asks that mount; one that walks across mounts
    (``crosses_mounts``: a CLI such as git) asks the mount each directory
    lands on, and rules out only the files of a mount that answered.
    With ``read_ahead``, a command on one mount also tells its files which
    of the files it lists the walk reads (``reads_every``), so the files
    the search leaves in are read ahead together. Mirrors TypeScript's
    ``ruledOut``.

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): parsed invocation context.
        dirs (list[PathSpec]): the directories the command walks.
        named (set[str]): the virtual paths named on the line.
        terms (SearchTerms): what the search is asked for.
        read_ahead (bool): whether the walk reads every file the search
            leaves in, so they may be read ahead.
        left (Callable[[str], int | None] | None): how many more of them the
            walk may read (``CappedReads.left``).
        settled (dict[str, FolderSearch] | None): takes each directory whose
            search fails as refused (``_containing_hits``); None raises.
        hits (set[str] | None): takes the files the search names, each as its
            key below the mount in lower case.
    """
    vfs = ctx.vfs
    if not dirs or vfs is None:
        return None
    crossing = crosses_mounts(ctx)
    view = mount_view(vfs)
    if crossing:
        if view is None or view.answers is None:
            return None
        if not all(view.answers(d.virtual, "files_containing") for d in dirs):
            return None
    elif not files.answers("files_containing"):
        return None
    scopes = {d.virtual: d for d in dirs}
    found = await _containing_hits(
        files,
        scopes.values(),
        terms.texts,
        whole_word=terms.whole_word,
        ignore_case=terms.ignore_case,
        prune=False,
        settled=settled,
    )
    if found is None:
        return None
    if hits is not None:
        hits.update(found)
    links = links_of(ctx)
    asked = (
        {view.root_of(path) for path in scopes} if crossing and view else set()
    )
    served = mount_root(ctx)
    mounts = mounts_of(ctx)
    covered = (
        mounts.searchable(dirs[0].virtual)
        if mounts is not None and mounts.searchable is not None
        else None
    )
    left_out = (
        mounts.unsearchable(dirs[0].virtual)
        if mounts is not None and mounts.unsearchable is not None
        else ()
    )
    dispatch = vfs.dispatch
    reader = reader_of(vfs) if crossing else None

    async def misses(path: PathSpec) -> bool:
        if _linked(links, path.virtual):
            return False
        # A hit and a searchable glob are keyed below the mount, as its
        # backend answers them.
        home = served
        searchable = covered
        unsearchable = left_out
        if crossing and view is not None:
            root = view.root_of(path.virtual)
            if root not in asked:
                return False
            home = root.rstrip("/")
            searchable = (
                view.searchable(path.virtual)
                if view.searchable is not None
                else None
            )
            unsearchable = (
                view.unsearchable(path.virtual)
                if view.unsearchable is not None
                else ()
            )
        key = mount_key(path.virtual, home)
        if key.lower() in found or not _index_covers(
            path, key, named, searchable, unsearchable
        ):
            return False
        if reader is None:
            return not await files.is_warm(path)
        # Git reads the rendering, which a stored-byte index cannot rule out.
        owner = reader.owner(path.virtual)
        if (
            owner
            and owner.renders
            and owner.renders(get_extension(path.virtual))
        ):
            return False
        held = await dispatched_call(
            dispatch, "read", path, filetype=None, warm=True
        )
        return held is not True

    def reads(virtual: str) -> bool:
        if _linked(links, virtual):
            return True
        key = mount_key(virtual, served)
        return key.lower() in found or not _index_covers(
            PathSpec.from_str_path(virtual), key, named, covered, left_out
        )

    if read_ahead and reader is None:
        files.reads_every(reads, left)
    return misses


def search_lookup(files: CommandFiles, ctx: Context) -> SearchLookup:
    if files.answers("search_files"):
        return "grouped"
    if (
        files.answers("files_containing")
        or files.answers("lines_containing")
        or crosses_mounts(ctx)
    ):
        return "containing"
    return "none"


class SearchWalk:
    """Own a search's optional listing stream, the listings it reads ahead
    and its index's pages, until its output closes."""

    def __init__(self) -> None:
        self.cursor: TreeCursor | None = None
        self.reads: SiblingReads | None = None
        self.batches: Callable[[], Awaitable[None]] | None = None
        self.enabled = False
        self.capped: CappedReads | None = None
        self.charged = ChargedReads()
        self._answers: dict[str, FileBatch | SearchCursor] = {}
        self._asking: asyncio.Task[SearchInputs | None] | None = None

    def follow(self, batches: Callable[[], Awaitable[None]]) -> None:
        """Read files ahead until the output closes.

        Args:
            batches (Callable): ends the batches still being read.
        """
        self.enabled = True
        self.batches = batches

    def hold(self, folder: str, answer: FileBatch | SearchCursor) -> None:
        """Hold a folder's answer until the walk leaves it or the search's
        output closes.

        Args:
            folder (str): the folder's virtual path.
            answer (FileBatch | SearchCursor): its answer.
        """
        if isinstance(answer, SearchCursor):
            self.enabled = True
            self.charged.in_walk_order(folder)
        self._answers[folder] = answer

    async def passed(self, folder: str) -> None:
        """Close the index of a folder the walk is past. A whole answer is
        still held for the files the command has yet to read, until
        ``release``.

        Args:
            folder (str): the folder's virtual path.
        """
        if isinstance(self._answers.get(folder), SearchCursor):
            await self.leave(folder)

    def release(self, folder: str) -> None:
        """Let go of a whole answer whose files the command is past.

        Args:
            folder (str): the folder's virtual path.
        """
        answer = self._answers.get(folder)
        if isinstance(answer, FileBatch):
            del self._answers[folder]
            answer.let_go()

    async def leave(self, folder: str) -> None:
        """Close a folder's answer.

        Args:
            folder (str): the folder's virtual path.
        """
        answer = self._answers.pop(folder, None)
        if answer is not None:
            await answer.aclose()

    def ask_after(
        self, folder: str, ask: Callable[[], Awaitable[SearchInputs | None]]
    ) -> "asyncio.Task[SearchInputs | None] | None":
        """Run ``ask`` for the next folder once the index has sent all it
        has for ``folder``, so no two of its streams are open at once.
        ``close`` stops it. Left to the walk, with None, after a folder the
        index did not answer for, whose reads ahead ``ask`` would end
        (``reads_every``).

        Args:
            folder (str): the folder the walk is in.
            ask (Callable): asks for the next folder, or answers None once
                the walk has left ``folder``.
        """
        answer = self._answers.get(folder)
        if answer is None:
            return None

        async def run() -> SearchInputs | None:
            if isinstance(answer, SearchCursor):
                await answer.answered.wait()
            try:
                return await ask()
            except Exception as exc:
                logger.debug("Asking for the folder after %s: %s", folder, exc)
                raise

        self._asking = asyncio.create_task(run())
        return self._asking

    async def close(self) -> None:
        if self._asking is not None:
            self._asking.cancel()
            await asyncio.gather(self._asking, return_exceptions=True)
        if self.batches is not None:
            await self.batches()
        for folder in list(self._answers):
            await self.leave(folder)
        if self.reads is not None:
            await self.reads.aclose()
        if self.cursor is not None:
            await self.cursor.close()

    def siblings(
        self,
        paths: list[PathSpec],
        f: GrepFlags | RgFlags,
        mounts: MountView | None,
    ) -> SiblingReads | None:
        """The listings a search that opens a folder at a time reads
        ahead; None where the mount lists from its own store, or the walk
        may stop, follow a link or leave folders out by name.

        Args:
            paths (list[PathSpec]): the operands.
            f (GrepFlags | RgFlags): the flags.
            mounts (MountView | None): the mount boundaries.
        """
        if self.reads is not None:
            return self.reads
        if mounts is None or any(lists_locally(mounts, p) for p in paths):
            return None
        if isinstance(f, GrepFlags):
            if not f.recursive or f.dereference or f.filters.exclude_dir:
                return None
            maxdepth, hidden = None, True
        else:
            if f.follow or f.globs or f.iglobs:
                return None
            maxdepth, hidden = f.max_depth, f.hidden
        if maxdepth is not None and len(paths) != 1:
            return None
        self.enabled = True
        self.reads = SiblingReads(
            mounts.concurrent_reads,
            maxdepth=maxdepth,
            enters=None
            if hidden
            else lambda virtual, row: (
                not virtual.rpartition("/")[2].startswith(".")
            ),
            by_name=isinstance(f, RgFlags)
            and f.sort == "path"
            and not f.sort_reverse,
        )
        return self.reads

    def first_listing(
        self,
        operand: PathSpec,
        read_tree: ReadTree,
        mounts: MountView | None,
    ) -> SiblingReads | None:
        """What a listing of every file below one folder reads, asked for
        beside the folder's own stat; None where the mount lists from its
        own store.

        Args:
            operand (PathSpec): the folder.
            read_tree (ReadTree): what the walk reads with.
            mounts (MountView | None): the mount boundaries.
        """
        if self.reads is not None:
            return self.reads
        if mounts is None or lists_locally(mounts, operand):
            return None
        self.enabled = True
        self.reads = SiblingReads(
            mounts.concurrent_reads,
            whole=True,
            first=first_read(read_tree, mounts),
        )
        return self.reads

    def readers(
        self,
        files: CommandFiles,
        root: str,
        limit: int | None,
        readdir: ReaddirFn,
        stat: StatFn,
    ) -> tuple[ReaddirFn, StatFn]:
        self.enabled = True
        listed = readdir
        stated = stat

        async def below(
            path: PathSpec,
            limit: int | None = None,
            level: bool = False,
            *,
            remaining_depth: int = 1,
        ) -> dict[str, FileStat] | None:
            # A folder the stream has begun is listed on its own, and what
            # is below it still comes from the stream.
            if not level and (
                path.virtual == root
                or self.cursor is None
                or not self.cursor.unreached
            ):
                return None
            return await files.read_tree(
                path, limit, level, remaining_depth=remaining_depth
            )

        async def listing(path: PathSpec) -> list[str]:
            nonlocal listed, stated
            if path.virtual == root:
                if self.cursor is not None:
                    return await readdir(path)
                try:
                    batches = await files.walk_tree(path, limit)
                except (
                    PermissionError,
                    FileNotFoundError,
                    NotADirectoryError,
                ) as exc:
                    logger.debug("no streamed search of %s: %s", root, exc)
                    batches = None
                if batches is not None:
                    level, level_stat = tree_walk(
                        below, files.readdir, files.stat
                    )
                    self.cursor = TreeCursor(root, batches)
                    listed = self.cursor.levels(
                        level, WALK_ROWS, mark_dirs=False
                    )
                    stated = self.cursor.stat(level_stat)
            return await listed(path)

        async def entry(path: PathSpec) -> FileStat:
            return await stated(path)

        return listing, entry


async def search_binding(
    files: CommandFiles,
    paths: list[PathSpec],
    ctx: Context,
    run: Callable[
        [SearchBinding | None], Awaitable[tuple[ByteSource | None, IOResult]]
    ],
) -> tuple[ByteSource | None, IOResult]:
    """Keep a deferred listing alive across sorting and streamed output."""
    if not paths:
        return await run(None)
    lookup = search_lookup(files, ctx)
    walk = SearchWalk()
    binding = SearchBinding(
        lookup, partial(search_inputs, files, paths, ctx, lookup, walk)
    )
    try:
        output, io = await run(binding)
    except BaseException:
        await walk.close()
        raise
    if walk.enabled:
        if output is not None and not isinstance(output, bytes):
            return OutputStream(aiter(output), walk.close), io
        await walk.close()
    return output, io


def _walk_starts_on(ctx: Context, root: str) -> bool:
    """Whether the walk a run over the mount at ``root`` belongs to began
    on that mount, so no mount above it holds ignore files for the run.

    Args:
        ctx (Context): the run.
        root (str): the directory the run searches.
    """
    if ctx.walk_root is None or ctx.vfs is None:
        return True
    return ctx.vfs.mount_of(ctx.walk_root) in (None, root)


def _rule_files(f: GrepFlags | RgFlags) -> frozenset[str]:
    """The names of the files whose lines rg's walk leaves folders out by.

    Args:
        f (GrepFlags | RgFlags): the flags.
    """
    if isinstance(f, GrepFlags):
        return frozenset()
    sources = f.ignore_sources
    names = {".gitignore"} if sources.vcs else set()
    if sources.dot:
        names.add(".ignore")
        if sources.custom is not None:
            names.add(sources.custom)
    return frozenset(names)


def _admitted(
    f: GrepFlags | RgFlags,
    paths: list[PathSpec],
    cwd: str,
    ignores: IgnoreRules,
) -> Callable[[str, bool], bool] | None:
    """Whether the walk takes an entry below its operands, by its virtual
    path and whether it is a folder, as the line's own rules on names tell
    (a rule file the walk meets may still say otherwise); None where they
    take every one.

    Args:
        f (GrepFlags | RgFlags): the flags.
        paths (list[PathSpec]): the operands.
        cwd (str): the session's working directory.
        ignores (IgnoreRules): --ignore-file's rules.
    """
    if isinstance(f, GrepFlags):
        filters = f.filters
        if not (filters.file_globs or filters.exclude_dir):
            return None
        return lambda path, is_dir: (
            dir_admitted(path, filters)
            if is_dir
            else file_admitted(path, filters)
        )
    if (
        f.hidden
        and ignores.empty
        and not (f.globs or f.iglobs or selects_types(f))
    ):
        return None
    walk = walk_filter(f, ignores=ignores)
    return lambda entry, is_dir: any(
        walk.admits(
            walk_candidate(
                respell_one(entry, path.virtual, path.raw_path), cwd
            ),
            entry.rsplit("/", 1)[-1],
            is_dir,
        )
        for path in paths
        if entry.startswith(path.virtual.rstrip("/") + "/")
    )


def _reads_listed(
    admits: Callable[[str, bool], bool], paths: list[PathSpec]
) -> Callable[[str], bool]:
    """Whether the walk reads a file it lists: one ``admits`` takes, in
    folders it takes.

    Args:
        admits (Callable[[str, bool], bool]): the line's rules on names.
        paths (list[PathSpec]): the operands.
    """
    entered = {"/": True} | {p.virtual.rstrip("/"): True for p in paths}

    def enters(folder: str) -> bool:
        above: list[str] = []
        while folder not in entered:
            above.append(folder)
            folder = parent(folder)
        taken = entered[folder]
        for name in reversed(above):
            taken = entered[name] = taken and admits(name, True)
        return taken

    return lambda path: enters(parent(path)) and admits(path, False)


def _passes_over(
    f: GrepFlags | RgFlags,
    paths: list[PathSpec],
    cwd: str,
    ignores: IgnoreRules,
) -> Callable[[str], bool] | None:
    """Whether the walk passes over a folder it meets, by the folder's
    virtual path; None for a walk that opens every one.

    Args:
        f (GrepFlags | RgFlags): the flags.
        paths (list[PathSpec]): the operands.
        cwd (str): the session's working directory.
        ignores (IgnoreRules): --ignore-file's rules.
    """
    if isinstance(f, GrepFlags):
        if not f.filters.exclude_dir:
            return None
    elif f.sort not in (None, "none", "path") or (
        f.hidden
        and ignores.empty
        and not (f.globs or f.iglobs or _rule_files(f))
    ):
        # A time sort reads what the namespace sets on a file.
        return None
    admits = _admitted(f, paths, cwd, ignores)
    return lambda folder: admits is not None and not admits(folder, True)


@dataclass(frozen=True, slots=True)
class _EarlyAsk:
    """A folder asked about before the walk reaches it.

    Args:
        folder (str): the folder's virtual path.
        answer (asyncio.Task[SearchInputs | None]): its inputs, None once
            the walk has left the folder before it.
    """

    folder: str
    answer: asyncio.Task[SearchInputs | None]


def _folder_by_folder(
    around: SearchInputs,
    folders: list[PathSpec],
    walk: SearchWalk,
    waiting: WaitingFiles,
    ask: Callable[[PathSpec], Awaitable[SearchInputs]],
) -> SearchInputs:
    """The inputs of a search of several folders, each asked for as the walk
    reaches it.

    The walk can be a folder ahead of the file the command reads, so a
    folder's answer is kept until the command is past its files. The next is
    asked for while the last page of the one before is read, and no earlier
    folder is kept, so the command holds two answers and one stream at a
    time.

    Args:
        around (SearchInputs): answers for every other operand.
        folders (list[PathSpec]): the folders, in the order named.
        walk (SearchWalk): owns their pages.
        waiting (WaitingFiles): the files the command is not past.
        ask (Callable): asks a folder's mount.
    """
    operands = {folder.virtual: folder for folder in folders}
    at = -1
    within: str | None = None
    early: _EarlyAsk | None = None
    entered: dict[str, SearchInputs] = {}
    ask_next: Callable[[], None] | None = None
    # What answers for the file the walk named last.
    latest = around

    def inputs_for(path: PathSpec) -> SearchInputs:
        if within is not None and under_path(path.virtual, within):
            return entered[within]
        return around

    def let_go() -> None:
        """Let go of the folders before the walk's whose files the command is
        past, then ask for the next one."""
        nonlocal ask_next
        for folder in list(entered):
            if folder != within and not waiting.below(folder):
                del entered[folder]
                walk.release(folder)
        if within is not None and len(entered) == 1 and ask_next is not None:
            ask_next()
            ask_next = None

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        found = waiting.current(path.virtual)
        chunks = ((found and found.inputs) or inputs_for(path)).read(path)
        try:
            async for chunk in chunks:
                yield chunk
        finally:
            await close_quietly(chunks)

    async def readdir(path: PathSpec) -> list[str]:
        return await inputs_for(path).readdir(path)

    async def stat(path: PathSpec) -> FileStat:
        return await inputs_for(path).stat(path)

    async def retained_read(path: PathSpec) -> bytes | None:
        retained = inputs_for(path).retained_read
        return None if retained is None else await retained(path)

    async def asked_early(operand: str) -> SearchInputs | None:
        nonlocal early
        ahead, early = early, None
        if ahead is None:
            return None
        if ahead.folder == operand:
            return await ahead.answer
        # The walk passed over the folder asked for early, one deleted since.
        # `ask_after` logs a failure to ask.
        with suppress(Exception):
            await ahead.answer
        await walk.leave(ahead.folder)
        return None

    def ask_early(operand: str, following: PathSpec) -> None:
        nonlocal early

        async def ask_following() -> SearchInputs | None:
            return await ask(following) if within == operand else None

        asking = walk.ask_after(operand, ask_following)
        if asking is not None:
            early = _EarlyAsk(following.virtual, asking)

    async def enter(operand: str) -> FolderSearch:
        nonlocal at, within, ask_next
        left, within, ask_next = within, None, None
        if left is not None:
            await walk.passed(left)
        let_go()
        folder = operands.get(operand)
        if folder is None:
            return await around.enter(operand)
        ahead = await asked_early(operand)
        if ahead is None:
            # The line may name the folder again before its files are read.
            await walk.leave(operand)
            ahead = await ask(folder)
        entered[operand] = ahead
        within = operand
        at = next(
            place
            for place in range(at + 1, len(folders))
            if folders[place].virtual == operand
        )
        following = folders[at + 1] if at + 1 < len(folders) else None
        if following is not None and following.virtual != operand:
            ask_next = partial(ask_early, operand, following)
        let_go()
        return await ahead.enter(operand)

    upcoming = around.next

    def next_reads(named: NextReads) -> NextReads:
        def name(path: PathSpec, stat: FileStat | None) -> bool:
            nonlocal latest
            latest = inputs_for(path)
            is_named = (latest.next or named).name(path, stat)
            waiting.read_through(path.virtual, latest)
            return is_named

        def reached() -> None:
            named.reached()
            if len(entered) > 1:
                let_go()

        def room() -> bool:
            # A folder the index does not answer for is walked no sooner than
            # read.
            return named.room() and latest.next is not None

        return NextReads(named.open, name, reached, room)

    return SearchInputs(
        read,
        readdir,
        stat,
        around.settled,
        retained_read,
        around.unpruned,
        enter,
        None if upcoming is None else next_reads(upcoming),
    )


async def search_inputs(
    files: CommandFiles,
    paths: list[PathSpec],
    ctx: Context,
    lookup: SearchLookup,
    walk: SearchWalk,
    f: GrepFlags | RgFlags,
    hints: CompiledHints | None,
    fixed_pattern: str | None,
    originals: SearchOriginals | None = None,
    stream: OpenStream | None = None,
    ignores: IgnoreRules | None = None,
    beside: BesideSearch | None = None,
) -> SearchInputs:
    """Bind grep's or rg's walker and matcher to one search of each scope.

    A grouped answer can supply contents and stat rows through the dispatcher.
    A complete tree answer can also replace listings within its scope.
    Otherwise the normal walk still visits directories and applies its filters.
    A declined grouped query leaves the scope to the existing search hooks.
    """
    grep = f if isinstance(f, GrepFlags) else None
    rules = ignores if ignores is not None else IgnoreRules()
    whole = (
        not isinstance(f, RgFlags) or f.max_depth is None
    ) and files.answers("read_tree")
    # -q can finish in the first directory. Stats, JSON and a global
    # sort still need the rest of the walk. -m limits each file alone.
    early = f.quiet and not (
        isinstance(f, RgFlags)
        and (f.stats or f.json or f.sort not in (None, "none"))
    )
    # A search no hint narrows reads every file its walk lists and takes by
    # name, unless it stops at the first match or a size leaves files out.
    reads_ahead = not early and (
        isinstance(f, GrepFlags) or f.max_filesize is None
    )
    reads_all = reads_ahead and not (
        f.filters.file_globs or f.filters.exclude_dir
        if isinstance(f, GrepFlags)
        else f.globs or f.iglobs or selects_types(f) or not rules.empty
    )
    admits = (
        _admitted(f, paths, ctx.cwd.virtual, rules) if reads_ahead else None
    )
    reads = None if admits is None else _reads_listed(admits, paths)
    room = memory_room() if grep else None
    subtree_limit = (
        max(1, min(1024, room // 4096))
        if room is not None and room <= 32 * 1024 * 1024
        else None
    )

    # A names-only walk can skip entire hidden folders. Keep those and
    # explicit directory exclusions out of the cursor's lookahead.
    paged = files.answers("walk_tree")
    if isinstance(f, RgFlags) and f.list_files:
        paged = paged and f.hidden
    if grep is not None and grep.filters.exclude_dir:
        paged = False
    skips = (
        _passes_over(f, paths, ctx.cwd.virtual, rules)
        if files.answers("walk_tree")
        and not any(lists_locally(mounts_of(ctx), path) for path in paths)
        else None
    )
    missing: dict[str, OSError] = {}
    # The folder operands not to be walked, and why.
    settled: dict[str, FolderSearch] = {}

    def inputs(
        reader: ReadStreamFn,
        retained_stat: Callable[[PathSpec], Awaitable[FileStat | None]]
        | None = None,
        listing: Callable[[PathSpec], list[str] | None] | None = None,
        retained_read: Callable[[PathSpec], Awaitable[bytes | None]]
        | None = None,
        pages: FolderListing | None = None,
        upcoming: NextReads | None = None,
    ) -> SearchInputs:
        read_tree = files.read_tree
        if early and whole and subtree_limit is None:
            read_tree = defer_subtrees(
                read_tree, streamed=files.walk_tree if paged else None
            )
        elif whole and skips is not None:
            read_tree = paged_subtrees(
                read_tree,
                files.walk_tree,
                skips,
                links_of(ctx),
                _rule_files(f),
            )
        lists = (
            whole
            and not early
            and not paged
            and isinstance(f, RgFlags)
            and f.list_files
            and len(paths) == 1
        )
        if lists:
            ahead = walk.first_listing(paths[0], read_tree, mounts_of(ctx))
        elif whole or early or listing is not None:
            ahead = None
        else:
            ahead = walk.siblings(paths, f, mounts_of(ctx))
        readdir, stat = tree_walk(
            read_tree,
            files.readdir,
            files.stat,
            whole,
            subtree_limit=subtree_limit,
            listing_for=listing,
            reads=ahead,
        )
        if lists and ahead is not None:
            stat = ahead.stats(stat, paths)

        if (
            whole
            and not early
            and listing is None
            and len(paths) == 1
            and subtree_limit is None
            and paged
            and paths[0].dotted is None
            and _refusable(paths[0], links_of(ctx))
        ):
            root = paths[0].virtual
            table = links_of(ctx)
            view = mounts_of(ctx)
            limit = view.walk_limit(root) if view and view.walk_limit else -1
            if table is None or not table.subtree(root):
                # The pages stop with the walk. A small limit counts files,
                # which more entries than it may stand between.
                readdir, stat = walk.readers(
                    files,
                    root,
                    limit + 1 if limit > WALK_ROWS else None,
                    readdir,
                    stat,
                )

        async def stated(path: PathSpec) -> FileStat:
            absent = missing.get(path.virtual)
            if absent is not None and is_confirmed_missing(absent, path):
                raise absent
            row = None if retained_stat is None else await retained_stat(path)
            return await stat(path) if row is None else row

        async def enter(operand: str) -> FolderSearch:
            return settled.get(operand) or FolderWalk(pages)

        return SearchInputs(
            reader,
            readdir,
            stat if retained_stat is None and not missing else stated,
            settled.get,
            retained_read,
            None
            if listing is None and pages is None
            else tree_walk(
                read_tree,
                files.readdir,
                files.stat,
                whole,
                subtree_limit=subtree_limit,
            ),
            enter,
            upcoming,
        )

    if isinstance(f, RgFlags) and f.list_files:
        return inputs(files.read)
    walked = grep is None or grep.recursive
    mounts = mounts_of(ctx)
    links = links_of(ctx)

    def read_stored(path: PathSpec) -> AsyncIterator[bytes]:
        found = waiting.current(path.virtual)
        if found is None:
            return files.read(path)
        return files.read_found(path, found.alone)

    if walk.capped is None:
        walk.capped = capped_reads(
            read_stored,
            paths if walked else [],
            mounts,
            links if grep is not None and grep.dereference else None,
            ctx.charge_walk_read,
            walk.charged,
        )
    capped = walk.capped
    read, charge = capped.walked, capped.charge
    waiting = capped.waiting
    grouped = lookup == "grouped"
    containing = files.answers("files_containing")
    narrows = containing or crosses_mounts(ctx)
    lines = files.answers("lines_containing")
    if (
        isinstance(f, RgFlags)
        and (f.count_only or f.count_matches)
        and 1 < len(paths) <= READ_AHEAD_HELD
        and reads_all
        and not lines
        and files.answers("bounded_read_many")
        and _batch_counts(f, paths, ctx.cwd.virtual, mounts, links)
    ):
        await files.read_many(paths, once=True)
    if hints is None:
        terms = fallback = None
    elif isinstance(f, RgFlags):
        terms, fallback = rg_terms(f, hints, grouped)
    else:
        terms, fallback = grep_terms(f, hints, grouped)
    grep_tree = grep is not None and _prune_grep(grep)
    # Only expand dispatch for positive searches. Complementary listings
    # and zero counts need coverage of nonmatching files too.
    positive = (
        not f.files_without_match
        and not (f.include_zero and (f.count_only or f.count_matches))
        if isinstance(f, RgFlags)
        else grep_tree
    )
    can_group = grouped and (
        terms is not None or (positive and originals is not None)
    )
    fixed_tree = containing and grep_tree and fixed_pattern is not None
    index_only = (
        _index_only_operands(paths, mounts) if grouped and walked else set()
    )
    # When -m0 still needs all names (e.g. grep -L), an index cannot
    # replace the walk. Skip the redundant content query in that case.
    if (
        grouped
        and not index_only
        and f.max_count == 0
        and (
            terms is None
            or terms.reads_binary
            or (grep is not None and not grep_tree)
        )
    ):
        return inputs(read)
    blind = terms is None and not can_group and not fixed_tree
    asked_dirs: list[PathSpec] | None = None
    if blind and grouped and walked:
        asked_dirs = await _directories(
            files,
            paths,
            missing,
            mounts.concurrent_reads if mounts else None,
        )
        await _blind_refusals(
            files,
            asked_dirs,
            links,
            settled,
            partial(
                _query_for,
                f,
                paths,
                ctx.cwd.virtual,
                excluded_by(mounts),
                None,
                None,
            ),
            mounts.concurrent_reads if mounts else None,
        )
    if blind and not index_only:
        if reads_ahead:
            files.reads_every(reads)
        return inputs(read)
    # Without a query the operand walk can classify directories itself.
    probe_dirs = (
        can_group or terms is not None or fixed_tree or len(paths) == 1
    )
    dirs: list[PathSpec] = []
    if probe_dirs and walked and (grouped or narrows):
        dirs = (
            asked_dirs
            if asked_dirs is not None
            else await _directories(
                files,
                paths,
                missing,
                mounts.concurrent_reads if mounts else None,
            )
        )
    redirected = current_caller().output_file is not None
    # Grouped answers check for redirected output at the dispatcher. A
    # path-only answer can only replace a walk with no redirected output.
    prune_scopes = (
        _independent_scopes(dirs, links)
        if grep is None or (grep_tree and not redirected)
        else set()
    )
    dir_names = {d.virtual for d in dirs}
    named = {p.virtual for p in paths} - dir_names
    # A named file can also be visited under a directory operand.
    independent = _independent_scopes(paths, links) if index_only else set()
    writes = own_output(ctx)
    needs_size = isinstance(f, RgFlags) and f.max_filesize is not None
    # An index that answers in walk order is read a page at a time.
    pages = (
        can_group
        and positive
        and (
            not isinstance(f, RgFlags)
            or (f.sort in (None, "none", "path") and not f.sort_reverse)
        )
        and files.answers("search_in_walk_order")
    )

    unsized = files.answers("bounded_read_ahead")
    line_output = not _prints_names(f)

    def next_reads(
        hit_in: Callable[[PathSpec], FileBatch | None],
        answers: Callable[[PathSpec], bool],
        held: Callable[[PathSpec], FileBatch | None],
        *,
        paged: bool = False,
    ) -> NextReads | None:
        """The walk names the files it reads next, so the ones left to their
        own read are read together. The search answered for the rest.

        Args:
            hit_in (Callable): the batch or page that names a file, None for
                one the search did not name.
            answers (Callable): whether the search says a file it did not
                name needs no read.
            held (Callable): what stays held until the command is past a
                file.
            paged (bool): whether the files come from an index's pages.
        """
        if ctx.charge_walk_read is not None:
            return None

        def name(path: PathSpec, stat: FileStat | None) -> bool:
            hit = hit_in(path)
            found = capped.awaits(
                path,
                hit,
                indexed=paged and hit is not None,
                page=held(path),
            )
            found.alone = files.searched()
            # The batch may fetch the ignore file of a later folder with this
            # one.
            if grep is None and hit is not None and hit.fetches(path):
                waiting.hold()
            if path.virtual in named:
                return False
            # What the command has written by then is not known here.
            if (
                not waiting.room()
                or not files.reads_on(line_output)
                or _linked(links, path.virtual)
                or writes(path)
            ):
                return False
            if hit is not None and not hit.leaves(path):
                return False
            if hit is None and answers(path):
                return False
            # A batch drops a file it finds empty or too large, which is then
            # read again.
            if not unsized and (stat is None or stat.size is None):
                return False
            files.reads_next(path, stat)
            found.alone = False
            return True

        walk.follow(files.reads_end)
        return NextReads(
            partial(files.reads_on, line_output),
            name,
            waiting.reached,
            waiting.room,
        )

    def paged_inputs(cursor: SearchCursor) -> SearchInputs:
        """The inputs of a walk that follows a search index's pages.

        Args:
            cursor (SearchCursor): the pages.
        """

        async def narrowed(path: PathSpec) -> ByteSource | None:
            if _linked(links, path.virtual) or writes(path):
                return None
            # The walk can be pages on by the time the command reads a file.
            found = waiting.current(path.virtual)
            page = cursor.batch_for(path) if found is None else found.page
            if page is None:
                return None
            ahead = charge(path, page, indexed=True)
            return await page.read(path, ahead, take=early)

        async def retained_read(path: PathSpec) -> bytes | None:
            page = cursor.batch_for(path)
            return None if page is None else await page.retained_read(path)

        return inputs(
            candidate_reads(read, narrowed),
            partial(_page_stat, cursor, needs_size),
            retained_read=retained_read if grep is None else None,
            pages=cursor,
            upcoming=next_reads(
                cursor.batch_for,
                lambda path: False,
                cursor.batch_for,
                paged=True,
            ),
        )

    async def answered(
        scopes: list[PathSpec], root: PathSpec | None
    ) -> SearchInputs:
        """The inputs once the mounts have answered for ``scopes``.

        Args:
            scopes (list[PathSpec]): the folders to ask about.
            root (PathSpec | None): the folder a search of one, or of
                several in turn, is in.
        """
        # An ancestor mount can contribute ignore rules outside this cursor.
        local_rules = grep is not None or (
            root is not None and _walk_starts_on(ctx, root.virtual)
        )
        answers = (
            await _search_batches(
                files,
                scopes,
                links,
                f.binary_mode == "text"
                if isinstance(f, GrepFlags)
                else f.text or f.null_data or f.binary,
                settled,
                prune_scopes=prune_scopes,
                redirected=redirected,
                page_files=(
                    _page_limit(root, mounts)
                    if pages and root is not None
                    else None
                ),
                ends_at=(
                    _page_ends(f, root) if early and root is not None else None
                ),
                # Folder by folder, the walk's answer and the one before or
                # after it are held at once.
                sharing=min(len(dirs), 2),
                query_for=partial(
                    _query_for,
                    f,
                    paths,
                    ctx.cwd.virtual,
                    excluded_by(mounts),
                    terms,
                    originals,
                ),
                concurrent_reads=mounts.concurrent_reads if mounts else None,
                inline_bytes=mounts.search_inline_bytes if mounts else None,
            )
            if can_group
            else {}
        )

        batches: dict[str, FileBatch] = {}
        for scope, found in answers.items():
            walk.hold(scope, found)
            if isinstance(found, SearchCursor):
                return paged_inputs(found)
            batches[scope] = found

        tree_batch = None if root is None else batches.get(root.virtual)
        # A refused folder is reported and left unread, so no other search
        # of it runs, and no walk limit stands in for the mount's message.
        if (
            root is not None
            and root.virtual not in settled
            and tree_batch is None
            and root.virtual in prune_scopes
            and containing
            and positive
            and not redirected
            and (grep is not None or not lines)
        ):
            containing_tree = await _containing_tree(
                files,
                root,
                f,
                fixed_pattern,
                fallback,
                links,
                settled,
                read_ahead=(
                    reads_all
                    and local_rules
                    and not feeds_pipe()
                    and ctx.charge_walk_read is None
                    # rg withholds its matcher when --ignore-file can skip hits.
                    and stream is not None
                    and (
                        isinstance(f, GrepFlags)
                        or (f.max_depth is None and not f.sort_reverse)
                    )
                ),
            )
            if containing_tree is not None:
                if not (
                    files.answers("search_in_walk_order")
                    or files.answers("bounded_read_ahead")
                ):
                    # Such an index may include backend-native symlinks.
                    return inputs(
                        capped.indexed,
                        listing=lambda p: containing_tree.get(p.virtual, []),
                    )
                budget = YieldBudget()

                async def candidate_stat(path: PathSpec) -> FileStat | None:
                    if path.virtual == root.virtual:
                        return None
                    directory = path.virtual in containing_tree
                    # grep -T sizes the number columns to each file's length.
                    if not directory and grep is not None and grep.initial_tab:
                        return None
                    await budget.run()
                    # files_containing names files. Every intermediate path
                    # in a complete answer is therefore a directory.
                    return FileStat(
                        name=path.virtual.rsplit("/", 1)[-1],
                        type=FileType.DIRECTORY
                        if directory
                        else FileType.FILE,
                    )

                return inputs(
                    capped.indexed,
                    candidate_stat,
                    lambda p: containing_tree.get(p.virtual, []),
                )

        if (
            root is not None
            and len(paths) == 1
            and root.virtual not in settled
            and root.virtual in index_only
            and tree_batch is None
        ):
            name = "grep" if grep is not None else "rg"
            raise UsageError(f"{name}: {WalkLimitError(root, 0)}")

        missed_scopes = [
            d
            for d in scopes
            if d.virtual not in batches and d.virtual not in settled
        ]
        hits: set[str] = set()
        misses = (
            await ruled_out(
                files,
                ctx,
                missed_scopes,
                named,
                fallback,
                read_ahead=reads_all,
                left=capped.left,
                settled=settled,
                hits=hits,
            )
            if narrows and fallback is not None
            else None
        )

        if (
            index_only
            and misses is None
            and f.max_count != 0
            and (not isinstance(f, RgFlags) or f.max_depth != 0)
        ):
            for scope in index_only if root is None else {root.virtual}:
                if (
                    scope in index_only
                    and scope in independent
                    and scope not in batches
                    and scope not in settled
                ):
                    settled[scope] = FolderOverLimit()

        budget = YieldBudget()
        tree_batches = {
            scope: batch
            for scope, batch in batches.items()
            if scope in prune_scopes and batch.covers_tree
        }
        cached_scope = None
        cached_tree = None

        def candidates(path: PathSpec) -> dict[str, list[str]] | None:
            nonlocal cached_scope, cached_tree
            scope = path.virtual
            while scope != "/" and scope not in tree_batches:
                scope = parent(scope)
            batch = tree_batches.get(scope)
            if batch is None or path.virtual in named or not batch.covers_tree:
                cached_scope = None
                cached_tree = None
                return None
            if cached_scope != scope:
                # Release the previous listings before building the next tree.
                cached_tree = None
                cached_scope = scope
                cached_tree = _candidate_tree(scope, batch.paths, links)
            return cached_tree

        def listing(path: PathSpec) -> list[str] | None:
            tree = candidates(path)
            return None if tree is None else tree.get(path.virtual, [])

        # A quiet walk of one covering scope visits each file once. Release
        # its inline bytes as soon as the matcher takes them.
        take_once = early and root is not None and root.virtual in tree_batches
        pruned = listing if tree_batches else None
        if terms is None and not batches:
            if reads_ahead:
                files.reads_every(reads)
            return inputs(read, listing=pruned)

        drops_mark = isinstance(f, RgFlags) and f.encoding != "none"
        if not batches and misses is None and not lines:
            if reads_ahead:
                files.reads_every(reads)
            return inputs(read)

        asked = bool(batches) or misses is not None
        covered = (
            mounts.searchable(scopes[0].virtual)
            if asked and mounts is not None and mounts.searchable is not None
            else None
        )
        left_out = (
            mounts.unsearchable(scopes[0].virtual)
            if asked and mounts is not None and mounts.unsearchable is not None
            else ()
        )
        home = mount_root(ctx)
        scopes_by_depth = [
            (scope.rstrip("/") + "/", batches[scope])
            for scope in sorted(batches, key=len, reverse=True)
        ]

        def batch_for(path: PathSpec) -> FileBatch | None:
            return next(
                (
                    batch
                    for prefix, batch in scopes_by_depth
                    if path.virtual.startswith(prefix)
                ),
                None,
            )

        def hit_in(path: PathSpec) -> FileBatch | None:
            batch = batch_for(path)
            if batch is None or path.virtual not in batch.paths:
                return None
            return batch

        def covers(path: PathSpec) -> bool:
            key = mount_key(path.virtual, home)
            return _index_covers(path, key, named, covered, left_out)

        def rules_out(path: PathSpec) -> bool:
            batch = batch_for(path)
            return (
                batch is not None
                and covers(path)
                and batch.candidates_current(path)
            )

        upcoming = (
            next_reads(
                hit_in,
                rules_out,
                batch_for if root is not None else lambda path: None,
            )
            if batches and misses is None and not lines
            else None
        )

        async def retained_read(path: PathSpec) -> bytes | None:
            batch = batch_for(path)
            return None if batch is None else await batch.retained_read(path)

        async def retained_stat(path: PathSpec) -> FileStat | None:
            batch = batch_for(path)
            if batch is None:
                return None
            if path.virtual not in batch.paths:
                # The answer names files, so a folder between its scope and one
                # of them is a directory. The operands were asked already.
                tree = None if path.virtual in batches else candidates(path)
                if tree is None or path.virtual not in tree:
                    return None
                return FileStat(
                    name=path.virtual.rsplit("/", 1)[-1],
                    type=FileType.DIRECTORY,
                )
            await budget.run()
            row = await batch.stat(path)
            if (
                needs_size
                and row is not None
                and row.type is FileType.FILE
                and row.size is None
            ):
                return None
            return row

        async def narrowed(path: PathSpec) -> ByteSource | None:
            if _linked(links, path.virtual):
                return None
            batch = batch_for(path)
            if batch is not None:
                if writes(path):
                    return None
                if path.virtual in batch.paths:
                    # The ordinary fallback uses the same idempotent read charge.
                    ahead = charge(path, batch)
                    return await batch.read(path, ahead, take=take_once)
                if (
                    covers(path)
                    and batch.candidates_current(path)
                    and not await files.is_warm(path)
                    and batch.candidates_current(path)
                ):
                    return b""
                return None
            if misses is not None and await misses(path):
                return b""
            # A cached file the index does not name is the walk's to count.
            indexed = covers(path) and (
                mount_key(path.virtual, home).lower() in hits
            )
            if not lines or fallback is None or await files.is_warm(path):
                return capped.indexed(path) if indexed else None
            charge(path, None, indexed=indexed)
            return await _candidate_lines(files, path, fallback, drops_mark)

        return inputs(
            candidate_reads(read, narrowed),
            retained_stat if batches else None,
            pruned,
            retained_read if batches and grep is None else None,
            upcoming=upcoming,
        )

    if (
        pages
        and len(paths) > 1
        and dirs
        and all(d.virtual in prune_scopes for d in dirs)
        # A file named beside the folders still asks the mount for its lines.
        and (not lines or len(dirs) == len(paths))
    ):
        # The walk follows pages only once it has begun, so say now that it
        # may.
        walk.enabled = True

        async def ask(folder: PathSpec) -> SearchInputs:
            return await answered([folder], folder)

        # Not one listing here is an index's, so ``unpruned`` stands for them
        # all.
        around = inputs(
            read,
            listing=lambda path: None,
            upcoming=next_reads(
                lambda path: None, lambda path: True, lambda path: None
            ),
        )
        return _folder_by_folder(around, dirs, walk, waiting, ask)
    # A folder only its index may search is not listed before that answers.
    walkable = [d for d in dirs if d.virtual not in index_only]
    only = dirs[0] if len(paths) == 1 and dirs else None
    if beside is None or not walkable:
        return await answered(dirs, only)
    also = asyncio.ensure_future(beside(walkable))
    try:
        found = await answered(dirs, only)
    except BaseException:
        also.cancel()
        await asyncio.gather(also, return_exceptions=True)
        raise
    await also
    return found
