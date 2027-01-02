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
import heapq
import logging
import posixpath
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from itertools import takewhile
from typing import Any, TypeVar, cast

from mirage.cache.index.constants import ROW_BYTES
from mirage.errors.types import (
    OperationNotSupportedError,
    WalkDeclinedError,
    WalkLimitError,
)
from mirage.io.memory import memory_room
from mirage.io.stream import close_quietly
from mirage.io.yield_budget import YieldBudget
from mirage.runtime.types import DispatchFn
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.errors import CycleError
from mirage.view.constants import WALK_REMAINING_DEPTH
from mirage.view.types import (
    LinkView,
    MountRoot,
    MountView,
    WalkRows,
    _DirectoryReadDepth,
)
from mirage.workspace.planner.constants import LISTINGS_HELD, WALK_ROWS
from mirage.workspace.planner.types import (
    ReadTree,
    WalkCall,
    WalkFileCharge,
    WalkTree,
)

logger = logging.getLogger(__name__)

_Stat = TypeVar("_Stat", bound=Callable[..., Awaitable[FileStat | None]])


def listing_options(
    path: PathSpec, limit: int | None = None, remaining_depth: int = 1
) -> dict[str, Any]:
    """Carry a walk's bounds through a directory listing.

    Args:
        path (PathSpec): the directory the depth hint applies to.
        limit (int | None): maximum number of entries to list.
        remaining_depth (int): useful levels, including this directory.
    """
    options: dict[str, Any] = {} if limit is None else {"limit": limit}
    if remaining_depth > 1:
        options[WALK_REMAINING_DEPTH] = _DirectoryReadDepth(
            path, remaining_depth
        )
    return options


def _walk_landing(
    path: PathSpec, landing: Callable[[str], str] | None
) -> str | None:
    try:
        return path.virtual if landing is None else landing(path.virtual)
    except CycleError as exc:
        logger.debug(
            "following the links above %s failed: %s", path.virtual, exc
        )
        return None


def lists_locally(mounts: MountView | None, path: PathSpec) -> bool:
    """Whether the mount serving ``path`` lists from its own store, where
    asking for several folders at once gains nothing.

    Args:
        mounts (MountView | None): the mount boundaries.
        path (PathSpec): the walked operand.
    """
    return (
        mounts is not None
        and mounts.local is not None
        and mounts.local(path.virtual)
    )


def _subtree_rows(mounts: MountView, at: str, limit: int | None) -> int | None:
    """The ``limit`` a subtree read of ``at`` is asked with, None for no
    bound.

    A mount that lists from its own store is read a folder at a time past
    ``WALK_ROWS``, since each folder costs no request. Elsewhere each one
    is a request, so a subtree is read whole up to what the workspace's
    memory holds.

    Args:
        mounts (MountView): the mount boundaries.
        at (str): where the subtree lands.
        limit (int | None): the walk's own bound, -1 for a walk that keeps
            every subtree whole whatever its mount.
    """
    if limit is not None and limit < 0:
        return None
    if mounts.local is not None and mounts.local(at):
        most = WALK_ROWS
    else:
        held = _rows_held()
        if held is None:
            return limit
        most = held
    return most if limit is None else min(limit, most)


def _rows_held() -> int | None:
    """The most rows of one subtree the workspace's memory holds, None for
    no bound."""
    room = memory_room()
    return None if room is None else max(WALK_ROWS, room // ROW_BYTES)


def dispatched_read_tree(
    dispatch: DispatchFn,
    mounts: MountView | None,
    landing: Callable[[str], str] | None,
    crossing: bool,
) -> ReadTree:
    """The ``read_tree`` a walk through the dispatcher takes, asked only
    where the mount a subtree lands on answers one; elsewhere None, and
    the walk lists instead.

    The serving mount's answer is no guide: a walk through the
    dispatcher also reaches the mounts below it and those a link above
    the subtree leads to, so a subtree on one that answers no read_tree
    (a disk mount under the root RAM) is walked rather than refused with
    ENOTSUP. A walk across mounts asks only where no mount sits below
    the subtree either: the serving backend's answer holds keys a mount
    there shadows, and lacks the mount's own. A subtree read stops at a
    link at the final name (ENOTDIR), so a walk that follows links
    lists them directory by directory instead. One level (``level=True``)
    is the listing a ``readdir`` answers with each child's stat, which
    every mount that keeps listings answers, asked only where no mount
    sits below, whose root the listing would name.

    Args:
        dispatch (DispatchFn): the walk's dispatcher.
        mounts (MountView | None): the mount boundaries, as a walk that
            does not cross them sees them (``mount_view(files)``); None
            takes no shortcut.
        landing (Callable[[str], str] | None): where a path lands, every
            link above its final name followed (``link_location``,
            ``NamespaceLinks.follow_parent``); None for a walk whose
            paths name their own place.
        crossing (bool): the walk crosses mounts (``crosses_mounts``).
    """

    async def read_tree(
        path: PathSpec,
        limit: int | None = None,
        level: bool = False,
        *,
        remaining_depth: int = 1,
    ) -> dict[str, FileStat] | None:
        at = _walk_landing(path, landing)
        if (
            at is None
            or mounts is None
            or (
                not level
                and mounts.answers is not None
                and not mounts.answers(at, "read_tree")
            )
            or ((crossing or level) and bool(mounts.descendants(at)))
        ):
            return None
        if level:
            options = listing_options(path, limit, remaining_depth)
            options["level"] = True
        else:
            options = listing_options(path, _subtree_rows(mounts, at, limit))
        result, _ = await dispatch("read_tree", path, nofollow=True, **options)
        return cast(dict[str, FileStat] | None, result)

    return read_tree


def dispatched_walk_tree(
    dispatch: DispatchFn,
    mounts: MountView | None,
    landing: Callable[[str], str] | None,
) -> WalkTree:
    """The ``walk_tree`` a walk through the dispatcher takes, asked only
    where the mount a subtree lands on answers one and no mount sits
    below it, whose root the listing would not name; elsewhere, and
    where the dispatcher declines it (a path rule or a hide below, a
    unit holding files there), None, and the walk lists instead.

    Args:
        dispatch (DispatchFn): the walk's dispatcher.
        mounts (MountView | None): the mount boundaries; None takes no
            shortcut.
        landing (Callable[[str], str] | None): where a path lands,
            every link above its final name followed; None for a walk
            whose paths name their own place.
    """

    async def walk_tree(
        path: PathSpec, limit: int | None = None
    ) -> AsyncIterator[list[tuple[str, FileStat]]] | None:
        at = _walk_landing(path, landing)
        if (
            at is None
            or mounts is None
            or mounts.answers is None
            or not mounts.answers(at, "walk_tree")
            or bool(mounts.descendants(at))
        ):
            return None
        try:
            result, _ = await dispatch(
                "walk_tree",
                path,
                nofollow=True,
                **listing_options(path, limit),
            )
            return cast(
                AsyncIterator[list[tuple[str, FileStat]]] | None, result
            )
        except (
            WalkDeclinedError,
            OperationNotSupportedError,
            NotADirectoryError,
        ) as exc:
            logger.debug("no streamed walk of %s: %s", path.virtual, exc)
            return None

    return walk_tree


@dataclass(slots=True)
class WalkBudget:
    """The entries one walk of an operand may still list.

    A walk lists at most ``walk_limit`` entries of each mount it
    crosses: an entry is charged to the mount serving the directory that
    lists it, wherever the links on its path lead, counted under the
    operand, or under the mount's root where that mount starts below the
    operand. Once a count runs out the walk lists nothing more there, and
    ``stopped`` holds what the command says about it, one line per folder.

    Args:
        operand (PathSpec): the walked operand.
        mounts (MountView | None): the mount table; None counts nothing.
        spent (dict[str, int]): entries charged per mount root.
        stopped (list[str]): the stop lines, without the command's name,
            in the order the walk met them.
    """

    operand: PathSpec
    mounts: MountView | None
    spent: dict[str, int] = field(default_factory=dict)
    stopped: list[str] = field(default_factory=list)
    _indexed_spent: dict[str, int] = field(
        default_factory=dict, init=False, repr=False
    )
    _stopped_owners: set[str] = field(
        default_factory=set, init=False, repr=False
    )
    _reported_limits: set[tuple[str, int, bool]] = field(
        default_factory=set, init=False, repr=False
    )
    _last: tuple[str, int, str] | None = field(default=None, repr=False)

    def _counted(
        self, directory: str, count_unlimited: bool = False
    ) -> tuple[int, str]:
        """The ``walk_limit`` of ``directory`` and the mount its entries
        count under. The last directory asked is kept: a listing charges
        each of its entries to the same one.

        Args:
            directory (str): virtual path of the directory.
            count_unlimited (bool): also count reads where a later handler
                may declare a finite limit.
        """
        last = self._last
        if (
            last is not None
            and last[0] == directory
            and (last[2] or not count_unlimited)
        ):
            return last[1], last[2]
        at = directory
        if self.mounts is not None and self.mounts.landing is not None:
            at = self.mounts.landing(directory)
        if self.mounts is None or self.mounts.walk_limit is None:
            limit = -1
        else:
            limit = self.mounts.walk_limit(at)
        owner = ""
        if limit >= 0 or count_unlimited:
            owner = (
                self.mounts.root_of(at).rstrip("/") or "/"
                if self.mounts is not None
                else "/"
            )
        self._last = (directory, limit, owner)
        return limit, owner

    def _limit_scope(self, owner: str) -> PathSpec:
        below = self.operand.virtual.rstrip("/") + "/"
        return (
            PathSpec.from_str_path(owner)
            if owner != "/" and owner.startswith(below)
            else self.operand
        )

    def _stop(
        self,
        owner: str,
        limit: int,
        stops_owner: bool = True,
        *,
        indexed: bool = False,
    ) -> WalkLimitError | None:
        if stops_owner and not indexed:
            self._stopped_owners.add(owner)
        scope = self._limit_scope(owner)
        key = (scope.raw_path or ".", limit, indexed)
        if key in self._reported_limits:
            return None
        self._reported_limits.add(key)
        error = WalkLimitError(scope, limit, indexed=indexed)
        self.stopped.append(str(error))
        return error

    def spend(self, directory: str) -> bool:
        """Charge one entry ``directory`` lists, or the one file a search
        reads when ``directory`` is that file.

        Args:
            directory (str): virtual path of the listed directory, or of
                the file read.

        Returns:
            bool: True if the walk may keep the entry, False once its
            folder's count is out, which records the stop.
        """
        limit, owner = self._counted(directory)
        if limit < 0:
            return True
        used = self.spent.get(owner, 0)
        if used < limit:
            self.spent[owner] = used + 1
            return True
        self._stop(owner, limit)
        return False

    def stopped_at(self, directory: str) -> bool:
        """Whether this walk has already reported a stop on the owner.

        Args:
            directory (str): effective virtual path reached by the walk.
        """
        return (
            bool(self._stopped_owners)
            and self._counted(directory, count_unlimited=True)[1]
            in self._stopped_owners
        )

    def charge_read(
        self,
        directory: str,
        scope: PathSpec,
        local_limit: int,
        read: int,
        stops_owner: bool = False,
        separate: bool = False,
    ) -> None:
        """Charge a native directory read against this walk and its own cap.

        Args:
            directory (str): effective path of the directory.
            scope (PathSpec): the native scope's logical operand.
            local_limit (int): the native handler's resolved limit.
            read (int): files charged within this native run so far.
            stops_owner (bool): the configured bound applies to every handler.
            separate (bool): this candidate has a distinct search limit.
        """
        _, owner = self._counted(directory, count_unlimited=True)
        counts = self._indexed_spent if separate else self.spent
        used = counts.get(owner, 0)
        if 0 <= local_limit <= used:
            if not separate and not stops_owner and used == read:
                raise WalkLimitError(scope, local_limit)
            error = self._stop(
                owner, local_limit, stops_owner, indexed=separate
            )
            if error is not None:
                raise error
            raise WalkLimitError(
                self._limit_scope(owner),
                local_limit,
                indexed=separate,
                already_reported=True,
            )
        counts[owner] = used + 1

    def file_charge(self, virtual: str) -> WalkFileCharge:
        """Charge a walked file before its handler runs. A fallback uses the
        same position but still obeys its own resolved limit.

        Args:
            virtual (str): the walked file's effective virtual path.
        """
        _, owner = self._counted(virtual, count_unlimited=True)
        position = self.spent.get(owner, 0)

        def within_limit(limit: int, *, stops_owner: bool) -> bool:
            if 0 <= limit <= position:
                failure = self._stop(owner, limit, stops_owner)
                if failure is not None:
                    raise failure
                return False
            return True

        def check_owner(limit: int) -> bool:
            return within_limit(limit, stops_owner=True)

        def charge_handler(limit: int) -> bool:
            if not within_limit(limit, stops_owner=False):
                return False
            self.spent[owner] = position + 1
            return True

        return WalkFileCharge(check_owner, charge_handler)

    def opens(self, directory: str) -> bool:
        """Whether the walk may still list ``directory``; a folder whose
        count is out records the stop and is not listed at all.

        Args:
            directory (str): virtual path of the directory.
        """
        limit, owner = self._counted(directory)
        if limit < 0:
            return True
        if self.spent.get(owner, 0) < limit:
            return True
        self._stop(owner, limit)
        return False

    def listing_limit(self, directory: str) -> int | None:
        """The ``limit`` a listing of ``directory`` hands its backend: one
        entry past what the walk may still keep there, so a backend that
        stops at it still leaves the walk the entry that records its
        stop; None when nothing caps the walk.

        Args:
            directory (str): virtual path of the directory.
        """
        limit, owner = self._counted(directory)
        if limit < 0:
            return None
        used = self.spent.get(owner, 0)
        return max(limit - used, 0) + 1

    async def listing(
        self,
        readdir: Callable[..., Awaitable[list[str]]],
        directory: PathSpec,
        *,
        remaining_depth: int = 1,
    ) -> list[str]:
        """``readdir`` of ``directory``, cut to what the walk may still
        list; the backend is handed the ``limit`` past which it may stop.

        Args:
            readdir (Callable): the walk's readdir.
            directory (PathSpec): the directory to list.
            remaining_depth (int): useful descendant levels for this walk.
        """
        if not self.opens(directory.virtual):
            return []
        limit = self.listing_limit(directory.virtual)
        options = {} if limit is None else {"limit": limit}
        if remaining_depth > 1:
            options["remaining_depth"] = remaining_depth
        names = await readdir(directory, **options)
        return [name for name in names if self.spend(directory.virtual)]


def _listings(found: dict[str, FileStat]) -> dict[str, list[str]]:
    """Each directory's children in name order, keyed by its path below
    the walk's root (``""`` for the root itself).

    Args:
        found (dict[str, FileStat]): the ``read_tree`` answer.
    """
    children: dict[str, list[str]] = {"": []}
    for key, st in found.items():
        if key in children:
            continue
        if st.type is FileType.DIRECTORY:
            children[key] = []
        rel = key
        while True:
            parent = rel.rpartition("/")[0]
            if parent in children:
                children[parent].append(rel)
                break
            children[parent] = [rel]
            rel = parent
    for rel, names in children.items():
        names.sort()
        if rel and rel not in found:
            found[rel] = FileStat(
                name=rel.rpartition("/")[2], type=FileType.DIRECTORY
            )
    return children


def _answerable(path: PathSpec) -> bool:
    """Whether an earlier answer may stand for ``path``. A spelling with
    dots or a trailing slash (``dotted``) or one the walk refused
    (``walk_error``) goes to the call, so the dispatcher checks it.

    Args:
        path (PathSpec): the path the walk asks about.
    """
    return path.dotted is None and path.walk_error is None


def _cutoff(rows: dict[str, FileStat], limit: int | None) -> int | None:
    """Only a listing that reached its limit may omit rows."""
    count = (
        len(rows.names)
        if isinstance(rows, WalkRows) and rows.names is not None
        else len(rows)
    )
    return limit if limit is not None and count >= limit else None


def _needs_more(cutoff: int | None, limit: int | None) -> bool:
    return cutoff is not None and (limit is None or limit > cutoff)


DirectoryLevel = (
    tuple[dict[str, FileStat], list[str] | None, int | None] | None
)
LevelOutcome = asyncio.Task[DirectoryLevel]
# Where a walk is: which operand it is in, and the path's components, or the
# positions of the folders on it in their listings.
_Place = tuple[int, list[str] | list[int]]


class FirstRead:
    """What a walk reads first below its one operand, asked for together with
    the operand's own stat (``beside``). The walk reads through ``read_tree``,
    which answers that first read with the one under way.

    Args:
        read_tree (ReadTree): what the walk reads with.
        mounts (MountView | None): the mount boundaries.
        whole (bool): the walk reads the operand as one subtree, not its
            own level alone.
        depth (int | None): how many levels down the walk goes; None for a
            walk that gives no number.
        limit (int | None): the most entries the walk reads there; None for
            no bound.
        budgeted (bool): the walk counts what it reads (``WalkBudget``), so
            the operand's own limit bounds the read instead.
        asks_mount (bool): the walk lets a mount refuse it before it reads
            anything (``before_full_walk``).
    """

    def __init__(
        self,
        read_tree: ReadTree,
        mounts: MountView | None,
        *,
        whole: bool,
        depth: int | None = None,
        limit: int | None = None,
        budgeted: bool = False,
        asks_mount: bool = False,
    ) -> None:
        self._read = read_tree
        self._mounts = mounts
        self._whole = whole
        self._depth = depth
        self._limit = limit
        self._budgeted = budgeted
        self._asks_mount = asks_mount
        self._begun = False
        # The read under way, and the call of the walk's that it answers.
        self._task: asyncio.Future[dict[str, FileStat] | None] | None = None
        self._call: tuple[str, dict[str, Any]] | None = None

    def beside(
        self,
        stat: _Stat,
        operand: PathSpec,
        opens: Callable[[str, FileStat], bool] | None = None,
    ) -> _Stat:
        """``stat``, which asks for the walk's first read along with the
        operand's row, and drops the read where the walk does not open the
        operand.

        Args:
            stat (Callable): the command's stat of an operand.
            operand (PathSpec): the operand.
            opens (Callable[[str, FileStat], bool] | None): whether the walk
                opens the directory, by its virtual path and its row; None
                for any.
        """

        async def answered(path: PathSpec) -> FileStat | None:
            if (
                self._begun
                or path.virtual != operand.virtual
                or path.pattern
                or not (_answerable(path) and _answerable(operand))
            ):
                return await stat(path)
            self._begun = True
            if await self._waits_for_stat(operand):
                return await stat(path)
            options = self._options(path)
            self._call = _call_key(path, options)
            self._task = asyncio.ensure_future(self._read(path, **options))
            opened = False
            try:
                row = await stat(path)
                opened = (
                    row is not None
                    and row.type is FileType.DIRECTORY
                    and (opens is None or opens(path.virtual, row))
                )
            finally:
                if not opened:
                    self._call = None
                    self._task.cancel()
                    self._task.add_done_callback(_log_failure)
            return row

        return cast(_Stat, answered)

    async def read_tree(
        self, path: PathSpec, **options: Any
    ) -> dict[str, FileStat] | None:
        """The walk's ``read_tree``.

        Args:
            path (PathSpec): the directory to read.
            options (Any): how it is read, which for another call than the
                one under way asks the mount.
        """
        task = self._task
        if task is None or self._call != _call_key(path, options):
            return await self._read(path, **options)
        # The rows are the walk's from here on.
        self._task = self._call = None
        return await task

    async def aclose(self) -> None:
        """End a read still under way."""
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)

    def _options(self, path: PathSpec) -> dict[str, Any]:
        """How the walk reads its operand.

        Args:
            path (PathSpec): the operand.
        """
        limit = (
            WalkBudget(path, self._mounts).listing_limit(path.virtual)
            if self._budgeted
            else self._limit
        )
        options: dict[str, Any] = {} if limit is None else {"limit": limit}
        if not self._whole:
            options["level"] = True
            if self._depth is not None and self._depth > 1:
                options["remaining_depth"] = self._depth
        return options

    async def _waits_for_stat(self, path: PathSpec) -> bool:
        """Whether nothing may be read before the operand's stat is in: the
        stat costs no call, so it tells for free, the mount may refuse the
        walk, or the word has an extension, so it most likely names a file,
        which has nothing to read below it.

        Args:
            path (PathSpec): the operand.
        """
        if posixpath.splitext(path.raw_path)[1]:
            return True
        mounts = self._mounts
        if self._asks_mount and (
            mounts is None
            or mounts.answers is None
            or mounts.answers(path.virtual, "before_full_walk")
        ):
            return True
        return (
            mounts is not None
            and mounts.keeps_stat is not None
            and await mounts.keeps_stat(path.virtual)
        )


def _call_key(
    path: PathSpec, options: dict[str, Any]
) -> tuple[str, dict[str, Any]]:
    """One call of a ``read_tree``, to tell it from another.

    Args:
        path (PathSpec): the directory read.
        options (dict[str, Any]): how it is read.
    """
    return path.virtual.rstrip("/"), options


@dataclass
class SiblingReads:
    """The listings a walk reads ahead of itself: the directories it has
    met and not opened yet, asked in the order it opens them, as many at a
    time as their mount reads at once. A listing read
    ahead names more of them, so the window runs on into the levels below,
    and past an operand's last one into the operands after it.
    A directory the walk passes over after all (an ignore file named it)
    costs a listing it does not use, and the window moves past it: the
    listing the walk opens next goes out beside those, so a slow one it
    does not need never holds it up, and the mount reads one more at once
    until it ends.
    One walk owns every outstanding read, including on early exit.

    Args:
        width (Callable[[str], int] | None): how many listings the mount
            serving a path reads at once; None reads none ahead.
        operands (list[PathSpec]): the directories the line names, in the
            order the walk takes them. One inside an earlier one is left
            to the walk, and one missing here is added as it is opened.
        maxdepth (int | None): the last level the walk shows, whose
            directories it does not open; None for every level.
        enters (Callable[[str, FileStat], bool] | None): whether the walk
            opens a directory it meets, by the directory's virtual path
            and its row; None for every one.
        whole (bool): the walk reads each operand as one subtree
            (``subtree``), so it is those that are read ahead.
        by_name (bool): the walk opens a folder's directories in name
            order; False in the order the folder's listing names them.
        levels (SiblingReads | None): where ``whole``, what reads ahead
            below an operand whose subtree declines, a level at a time;
            None reads none ahead there.
        first (FirstRead | None): what the walk reads below the one operand
            of its line, asked for beside that operand's stat (``stats``).
    """

    width: Callable[[str], int] | None
    operands: list[PathSpec] = field(default_factory=list)
    maxdepth: int | None = None
    enters: Callable[[str, FileStat], bool] | None = None
    whole: bool = False
    by_name: bool = True
    levels: "SiblingReads | None" = None
    first: FirstRead | None = None
    pending: dict[tuple[int, str], LevelOutcome] = field(default_factory=dict)
    # By operand, then by path component, which sort as the walk opens them:
    # a directory after the one holding it, before that one's next sibling.
    # An operand has no depth of its own and takes the last one's.
    _met: list[tuple[_Place, str, int | None]] = field(
        default_factory=list, init=False, repr=False
    )
    _runs: dict[str, int] = field(default_factory=dict, init=False, repr=False)
    # The positions of the directories met and those holding them, where the
    # walk goes by listing, and the ones it is in.
    _stands: dict[str, list[int]] = field(
        default_factory=dict, init=False, repr=False
    )
    _inside: list[str] = field(default_factory=list, init=False, repr=False)
    _at: _Place = field(default=(0, []), init=False, repr=False)
    _running: set[LevelOutcome] = field(
        default_factory=set, init=False, repr=False
    )
    _limit: int | None = field(default=None, init=False, repr=False)
    _depth: int = field(default=1, init=False, repr=False)
    # How many subtrees to hold: one until it answers, then twice as many.
    _room: int = field(default=1, init=False, repr=False)

    def __post_init__(self) -> None:
        named, self.operands = self.operands, []
        for operand in named:
            self._add(operand)

    def stats(
        self,
        stat: _Stat,
        paths: list[PathSpec],
        opens: Callable[[str, FileStat], bool] | None = None,
        root_of: MountRoot | None = None,
    ) -> _Stat:
        """``stat`` for a line's operands, asked a window at a time: each is
        answered, or its failure raised, when the command comes to it. The
        directories among them are the operands read ahead. A window ends
        where another mount serves the next operand, since that one has its
        own limit and may be slower to answer. A lone operand's stat goes out
        with what the walk reads below it (``first``).

        Args:
            stat (Callable): the command's stat of an operand.
            paths (list[PathSpec]): the operands, in the order it asks.
            opens (Callable[[str, FileStat], bool] | None): whether the
                walk opens a directory the line names, by its virtual path
                and its row; None for every one.
            root_of (MountRoot | None): the mount serving a path; None where
                one serves every operand.
        """
        if self.width is None:
            return stat
        if len(paths) < 2:
            if self.first is None or self.maxdepth == 0 or not paths:
                return stat
            return self.first.beside(stat, paths[0], opens)
        width = self.width
        # By identity: `a` and `a/` name one path and stat apart.
        places = {id(path): place for place, path in enumerate(paths)}
        held: dict[int, FileStat | None | BaseException] = {}
        asked = 0

        async def answered(path: PathSpec) -> FileStat | None:
            nonlocal asked
            place = places.get(id(path), -1)
            if place >= asked:
                batch = paths[place : place + width(path.virtual)]
                if root_of is not None:
                    root = root_of(path.virtual)
                    batch = list(
                        takewhile(
                            lambda each: root_of(each.virtual) == root, batch
                        )
                    )
                asked = place + len(batch)
                rows = await asyncio.gather(
                    *(stat(each) for each in batch), return_exceptions=True
                )
                for each, row in zip(batch, rows):
                    held[id(each)] = row
                    if (
                        isinstance(row, FileStat)
                        and row.type is FileType.DIRECTORY
                        and _answerable(each)
                        and (opens is None or opens(each.virtual, row))
                    ):
                        self._add(each)
                        if self.levels is not None:
                            self.levels._add(each)
            if id(path) not in held:
                return await stat(path)
            row = held.pop(id(path))
            if isinstance(row, BaseException):
                raise row
            return row

        return cast(_Stat, answered)

    async def level(
        self,
        read_tree: ReadTree,
        path: PathSpec,
        limit: int | None,
        remaining_depth: int,
    ) -> DirectoryLevel:
        """One level of ``path``, read ahead or read now, with the
        directories after it asked for beside it.

        Args:
            read_tree (ReadTree): the walk's ``read_tree``.
            path (PathSpec): the directory the walk opens.
            limit (int | None): the listing's limit.
            remaining_depth (int): useful descendant levels for this walk.
        """
        if self.whole and self.levels is not None:
            return await self.levels.level(
                read_tree, path, limit, remaining_depth
            )
        if self.width is None or self.whole:
            return await _level(read_tree, path, limit, remaining_depth)
        key = self._enter(path)
        self._limit = limit
        if key[1] in self._runs:
            self._depth = remaining_depth
        task = self.pending.pop(key, None)
        if task is None:
            task = self._ask(read_tree, key, path, remaining_depth)
        self._fill(read_tree)
        return await task

    async def subtree(
        self, read_tree: ReadTree, path: PathSpec, limit: int | None
    ) -> dict[str, FileStat] | None:
        """Everything below ``path``, read ahead or read now, with the
        operands after it asked for beside it.

        Args:
            read_tree (ReadTree): the walk's ``read_tree``.
            path (PathSpec): the directory the walk opens.
            limit (int | None): the most entries to read whole.
        """
        ahead = await self.ahead(read_tree, path, limit)
        if ahead is not None:
            del self.pending[self._enter(path)]
            self._fill(read_tree)
            return ahead
        return await (
            read_tree(path) if limit is None else read_tree(path, limit=limit)
        )

    async def ahead(
        self, read_tree: ReadTree, path: PathSpec, limit: int | None
    ) -> dict[str, FileStat] | None:
        """What was read ahead below ``path``, kept for ``subtree``, with
        the operands after it asked for; None where nothing was, or the
        read declined.

        Args:
            read_tree (ReadTree): the walk's ``read_tree``.
            path (PathSpec): the directory the walk opens.
            limit (int | None): the most entries to read whole.
        """
        if self.width is None or not self.whole:
            return None
        key = self._enter(path)
        self._limit = limit
        self._fill(read_tree)
        task = self.pending.get(key)
        level = None
        if task is not None:
            try:
                level = await task
            finally:
                if level is None:
                    del self.pending[key]
        return None if level is None else level[0]

    def _add(self, operand: PathSpec) -> int:
        """An operand's place among those walked, its own or that of the
        one holding it.

        Args:
            operand (PathSpec): the directory.
        """
        virtual = operand.virtual.rstrip("/") or "/"
        folder = virtual
        while folder not in self._runs and folder != "/":
            folder = folder.rpartition("/")[0] or "/"
        if folder in self._runs:
            return self._runs[folder]
        run = self._runs[virtual] = len(self.operands)
        self.operands.append(operand)
        self._stands[virtual] = []
        heapq.heappush(self._met, (self._place(run, virtual), virtual, None))
        return run

    def _place(self, run: int, virtual: str) -> _Place:
        """Where a directory stands in the order the walk opens them.

        Args:
            run (int): its operand's place.
            virtual (str): its path.
        """
        if self.by_name:
            return run, virtual.rstrip("/").split("/")
        at, inside = self._at
        return run, self._stands.get(virtual, inside if at == run else [])

    def _enter(self, path: PathSpec) -> tuple[int, str]:
        """Move on to ``path``, in this operand, or in the one it is or is
        in where the walk has left this one.

        Args:
            path (PathSpec): the directory the walk opens.
        """
        virtual = path.virtual.rstrip("/") or "/"
        run = self._at[0]
        if self._runs.get(virtual, -1) > run or not (
            self.operands and _within(virtual, self.operands[run].virtual)
        ):
            run = self._add(path)
        self._at = self._place(run, virtual)
        if not self.by_name:
            while self._inside and not _within(virtual, self._inside[-1]):
                self._stands.pop(self._inside.pop(), None)
            self._inside.append(virtual)
        return run, virtual

    def _ask(
        self,
        read_tree: ReadTree,
        key: tuple[int, str],
        path: PathSpec,
        remaining_depth: int,
    ) -> LevelOutcome:
        limit = self._limit

        async def asked() -> DirectoryLevel:
            if self.whole:
                found = await _bounded(read_tree, path, limit)
                # One of more entries than that has to be read again, so
                # none is read ahead after it.
                self._room = 0 if found is None else 2 * self._room
                return None if found is None else (found, None, None)
            level = await _level(read_tree, path, limit, remaining_depth)
            if level is not None:
                self._meet(key, level[0], level[1], remaining_depth)
            return level

        def ended(task: LevelOutcome) -> None:
            self._running.discard(task)
            if key in self.pending:
                # Ahead of the walk, which asks for more itself once it has
                # charged a listing it waits for.
                self._fill(read_tree)

        task = asyncio.create_task(asked())
        self._running.add(task)
        task.add_done_callback(ended)
        return task

    def _meet(
        self,
        key: tuple[int, str],
        rows: dict[str, FileStat],
        names: list[str] | None,
        remaining_depth: int,
    ) -> None:
        run, virtual = key
        above = self._stands.get(virtual)
        base = virtual.rstrip("/") + "/"
        depth = base.count("/", len(self.operands[run].virtual.rstrip("/")))
        if self.maxdepth is not None and depth >= self.maxdepth:
            return
        if not self.by_name and above is None:
            return
        for position, name in enumerate(rows if names is None else names):
            row = rows.get(name)
            child = base + name
            if (
                row is not None
                and row.type is FileType.DIRECTORY
                and (self.enters is None or self.enters(child, row))
            ):
                if not self.by_name and above is not None:
                    self._stands[child] = [*above, position]
                heapq.heappush(
                    self._met,
                    (
                        self._place(run, child),
                        child,
                        max(1, remaining_depth - 1),
                    ),
                )

    def _fill(self, read_tree: ReadTree) -> None:
        """Ask for the next directories while the mount reads more at once,
        holding no more listings than the walk soon opens, nor than it may
        still list, and no more subtrees than the mount reads at once."""
        if self.width is None:
            return
        passed = [key for key in self.pending if self._place(*key) < self._at]
        waiting = len(self.pending) - len(passed)
        # A walk goes on past listings that ended together before any of
        # them is taken out.
        running = sum(not task.done() for task in self._running)
        while self._met:
            place, virtual, remaining_depth = self._met[0]
            if place <= self._at:
                heapq.heappop(self._met)
                if virtual not in self._inside:
                    self._stands.pop(virtual, None)
                continue
            width = self.width(virtual)
            held = (
                min(width, self._room) if self.whole else width * LISTINGS_HELD
            )
            if self._limit is not None and self._limit >= 0:
                held = min(held, self._limit - 2)
            if passed and waiting + len(passed) >= held:
                self._drop(passed)
                passed = []
            if running >= width or waiting >= held:
                return
            waiting += 1
            running += 1
            heapq.heappop(self._met)
            key = place[0], virtual
            self.pending[key] = self._ask(
                read_tree,
                key,
                self.operands[place[0]]
                if remaining_depth is None
                else PathSpec(
                    virtual=virtual,
                    directory=virtual,
                    resolved=False,
                    vfs_path=virtual.strip("/"),
                ),
                remaining_depth or self._depth,
            )

    def _drop(self, passed: Iterable[tuple[int, str]]) -> None:
        """Let go of listings the walk went past, ending those still
        read; ``aclose`` waits for them.

        Args:
            passed (Iterable[tuple[int, str]]): their operands' places and
                directories.
        """
        for key in passed:
            self._stands.pop(key[1], None)
            task = self.pending.pop(key)
            task.cancel()
            task.add_done_callback(_log_failure)

    async def aclose(self) -> None:
        if self.first is not None:
            await self.first.aclose()
        if self.levels is not None:
            await self.levels.aclose()
        self._met.clear()
        while self.pending or self._running:
            tasks = {*self.pending.values(), *self._running}
            self.pending.clear()
            self._running.clear()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self._met.clear()


def _within(virtual: str, root: str) -> bool:
    base = root.rstrip("/")
    return virtual == (base or "/") or virtual.startswith(base + "/")


async def _bounded(
    read_tree: ReadTree, path: PathSpec, limit: int | None
) -> dict[str, FileStat] | None:
    """A subtree read ahead of the walk, None past WALK_ROWS entries, or
    the fewer the walk would read whole.

    Args:
        read_tree (ReadTree): the walk's ``read_tree``.
        path (PathSpec): the operand.
        limit (int | None): the walk's own limit.
    """
    most = WALK_ROWS if limit is None or limit < 0 else min(limit, WALK_ROWS)
    try:
        return await read_tree(path, limit=most)
    except (WalkDeclinedError, NotADirectoryError):
        return None


def _log_failure(task: asyncio.Future[Any]) -> None:
    if not task.cancelled() and (failed := task.exception()) is not None:
        logger.debug("a listing the walk went past failed: %s", failed)


async def _level(
    read_tree: ReadTree,
    path: PathSpec,
    limit: int | None,
    remaining_depth: int,
) -> DirectoryLevel:
    """One level of ``path``: each child's stat by its name, and the
    listing, in the order the answer gives it; None where the read gives
    way to the walk's own listing. A name only an entry below implies (a
    link's parent the namespace holds) is listed with no row, so its stat
    asks the dispatcher. A level without implied names lists the keys of
    its direct rows.

    Args:
        read_tree (ReadTree): the walk's ``read_tree``.
        path (PathSpec): the directory.
        limit (int | None): the listing's limit.
        remaining_depth (int): useful descendant levels for this walk.
    """
    try:
        options = {} if limit is None else {"limit": limit}
        if remaining_depth > 1:
            options["remaining_depth"] = remaining_depth
        found = await read_tree(path, level=True, **options)
    except (WalkDeclinedError, NotADirectoryError):
        return None
    except OperationNotSupportedError as exc:
        logger.debug("no level read of %s: %s", path.virtual, exc)
        return None
    if found is None:
        return None
    if isinstance(found, WalkRows) and found.names is not None:
        return found, found.names, _cutoff(found, limit)
    rows: dict[str, FileStat] = (
        WalkRows({}, found.current) if isinstance(found, WalkRows) else {}
    )
    names: dict[str, None] | None = None
    for key, row in found.items():
        slash = key.find("/")
        if slash < 0:
            rows[key] = row
            if names is not None:
                names.setdefault(key)
        else:
            if names is None:
                names = dict.fromkeys(rows)
            names.setdefault(key[:slash])
    return rows, None if names is None else list(names), _cutoff(found, limit)


def tree_walk(
    read_tree: ReadTree | None,
    readdir: WalkCall,
    stat: WalkCall,
    whole: bool = True,
    *,
    subtree_limit: int | None = None,
    listing_for: Callable[[PathSpec], list[str] | None] | None = None,
    reads: SiblingReads | None = None,
) -> tuple[WalkCall, WalkCall]:
    """A walk's ``readdir`` and ``stat``, answered from the mount's
    ``read_tree``.

    The first ``readdir`` of a directory no answer covers asks
    ``read_tree`` for everything under it, and every later ``readdir``
    and ``stat`` below it answers from that, so a walk costs one call. An
    answer of None, a mount without ``read_tree``, or a dispatcher that
    declines it (a path rule below the directory) leaves the walk to
    ``readdir`` and ``stat``, each judged on its own, as does a path the
    answer does not hold; under a hide the dispatcher answers without the
    hidden entries. A subtree read stops at a link (ENOTDIR), so a
    directory a walk reached through one is opened by ``readdir``, which
    follows it as opendir(3) does and meets whatever refuses the
    directory it leads to, and each directory below it is asked for as
    one no answer covers. Both take the path first and pass everything
    else through; a listing's ``limit`` reaches ``read_tree`` too, which
    may then answer None for a subtree past it. An answer from the tree
    never suspends, so the walk spends a yield budget, where the line's
    cancel and the command's timeout land.

    A directory no whole answer covers is read one level at a time
    (``read_tree(path, level=True)``): its listing and each child's stat
    in one call, so a walk the mount reads no subtree for, or one a
    depth bounds, stats no child on its own either. A listing a limit
    cuts is read again under the next one, as ``readdir`` would be.

    Args:
        read_tree (ReadTree | None): the mount's ``read_tree``, bound to
            its client and index, called as ``read_tree(path)``.
        readdir (WalkCall): the walk's own readdir.
        stat (WalkCall): the walk's own stat.
        whole (bool): ask for whole subtrees; False reads one level at a
            time, for a walk a depth bounds or a single listing.
        subtree_limit (int | None): the most entries a subtree is read
            whole with, never more than WALK_ROWS; None leaves it to the
            mount (``dispatched_read_tree``). A folder whose read declines
            is read a level at a time, and a depth-first walk keeps only
            the subtrees it is in and their ancestors' levels, so what it
            holds grows with the folders on its path, not with the tree; a
            folder's own level is read whole, as its listing is one list.
            An answer that comes past the bound is kept: its rows are
            here, and each folder below would be asked for again.
            -1 reads every subtree whole, for a command that reads its
            files only after its walk (tar, zip), whose read-ahead follows
            the order of the tree it holds.
        listing_for (Callable | None): supply a listing after completed
            subtrees are released. None requests the ordinary walk.
        reads (SiblingReads | None): listings read ahead, for a walk that
            opens the directories it meets in name order, or the operands'
            subtrees where it reads those whole.
    """
    if read_tree is None and listing_for is None:
        return readdir, stat
    if read_tree is not None and reads is not None and reads.first is not None:
        read_tree = reads.first.read_tree
    most = (
        subtree_limit
        if subtree_limit is None or subtree_limit < 0
        else min(subtree_limit, WALK_ROWS)
    )
    roots: dict[str, tuple[dict[str, FileStat], dict[str, list[str]]]] = {}
    levels: dict[str, DirectoryLevel] = {}
    asked: set[str] = set()
    ancestors: list[str] = []
    budget = YieldBudget()

    def covering(virtual: str) -> tuple[str, str] | None:
        # Deferred reads can produce thousands of sibling roots. Look up
        # ancestors instead of scanning every sibling for each entry.
        if len(roots) > 1:
            ancestor = virtual
            while True:
                if ancestor in roots:
                    return ancestor, virtual[len(ancestor.rstrip("/")) + 1 :]
                if ancestor == "/":
                    return None
                ancestor = ancestor.rpartition("/")[0] or "/"
        for root in roots:
            if virtual == root:
                return root, ""
            base = root.rstrip("/") + "/"
            if virtual.startswith(base):
                return root, virtual[len(base) :]
        return None

    async def tree_readdir(
        path: PathSpec,
        *args: Any,
        limit: int | None = None,
        remaining_depth: int = 1,
        **kwargs: Any,
    ) -> Any:
        await budget.run()
        virtual = path.virtual.rstrip("/") or "/"
        while (
            ancestors
            and virtual != ancestors[-1]
            and not virtual.startswith(ancestors[-1].rstrip("/") + "/")
        ):
            done = ancestors.pop()
            roots.pop(done, None)
            levels.pop(done, None)
            asked.discard(done)
        if not ancestors or ancestors[-1] != virtual:
            ancestors.append(virtual)
        if listing_for is not None:
            names = listing_for(path)
            if names is not None:
                return names
        hit = covering(virtual) if _answerable(path) else None
        if hit is not None and hit[1] not in roots[hit[0]][1]:
            # Below a link, which the answer holds as a leaf.
            hit = None
        if (
            read_tree is not None
            and hit is None
            and whole
            and virtual not in asked
            and not path.pattern
        ):
            asked.add(virtual)
            bound = (
                limit
                if most is None
                else most
                if limit is None
                else limit
                if most < 0
                else min(limit, most)
            )
            try:
                if reads is not None and reads.whole:
                    found = await reads.subtree(read_tree, path, bound)
                else:
                    found = await (
                        read_tree(path)
                        if bound is None
                        else read_tree(path, limit=bound)
                    )
            except (WalkDeclinedError, NotADirectoryError):
                found = None
            if found is not None:
                found = dict(found)
                roots[virtual] = (found, _listings(found))
                hit = virtual, ""
            del found
        if hit is not None:
            root, rel = hit
            listing = roots[root][1].get(rel)
            if listing is not None:
                base = root.rstrip("/") + "/"
                return [base + name for name in listing]
        elif read_tree is not None and _answerable(path) and not path.pattern:
            if limit is not None or virtual not in levels:
                levels[virtual] = await (
                    _level(read_tree, path, limit, remaining_depth)
                    if reads is None
                    else reads.level(read_tree, path, limit, remaining_depth)
                )
            level = levels[virtual]
            if level is not None and _needs_more(level[2], limit):
                level = await _level(read_tree, path, limit, remaining_depth)
                levels[virtual] = level
            if level is not None and (
                not isinstance(level[0], WalkRows) or await level[0].current()
            ):
                rows, names, _ = level
                base = virtual.rstrip("/") + "/"
                children = rows if names is None else names
                return [base + name for name in children]
        if limit is not None:
            kwargs["limit"] = limit
        if remaining_depth > 1:
            kwargs["remaining_depth"] = remaining_depth
        return await readdir(path, *args, **kwargs)

    async def tree_stat(path: PathSpec, *args: Any, **kwargs: Any) -> Any:
        await budget.run()
        virtual = path.virtual.rstrip("/") or "/"
        hit = covering(virtual) if _answerable(path) else None
        if hit is not None and hit[1]:
            found = roots[hit[0]][0].get(hit[1])
            if found is not None:
                return found
        folder, _, name = virtual.rpartition("/")
        level = levels.get(folder or "/") if _answerable(path) else None
        if level is not None and name in level[0]:
            rows = level[0]
            if not isinstance(rows, WalkRows) or await rows.current():
                return rows[name]
        return await stat(path, *args, **kwargs)

    return tree_readdir, tree_stat


def subtree_walk(
    read_tree: ReadTree,
    readdir: WalkCall,
    stat: WalkCall,
    mounts: MountView | None,
) -> tuple[WalkCall, WalkCall]:
    """A ``readdir`` and a ``stat`` for one walk of one tree, answered from a
    single ``read_tree`` where the mount has one and no other mount sits below
    the tree, and otherwise the walk's own. Each walk takes a pair of its own,
    so several run at once.

    Args:
        read_tree (ReadTree): the walk's subtree read.
        readdir (WalkCall): the walk's own readdir.
        stat (WalkCall): the walk's own stat.
        mounts (MountView | None): the mount boundaries.
    """

    async def whole(
        path: PathSpec,
        limit: int | None = None,
        level: bool = False,
        *,
        remaining_depth: int = 1,
    ) -> dict[str, FileStat] | None:
        if level or (mounts is not None and mounts.descendants(path.virtual)):
            return None
        return await read_tree(path, limit=limit)

    return tree_walk(whole, readdir, stat)


def paged_subtrees(
    read: ReadTree,
    streamed: WalkTree,
    skips: Callable[[str], bool],
    links: LinkView | None = None,
    rules: frozenset[str] = frozenset(),
) -> ReadTree:
    """Read a subtree a page at a time, for a walk that passes over some of
    the folders it meets.

    A whole read lists a folder the walk never opens, however much it
    holds. This one gives up once more than WALK_ROWS of its entries sit in
    such folders, and the walk goes on from the folder's own level, so a
    folder it passes over costs no more than that. Its rows carry what a
    listing does: names, types and sizes, without what the namespace sets on
    them (a mode, an owner). A subtree the mount hands no pages of or does
    not vouch for (its own row, under ``""``), one holding links, or one a
    limit bounds as tightly, is read whole.

    Args:
        read (ReadTree): the ordinary subtree and level reader.
        streamed (WalkTree): the mount's paged walk.
        skips (Callable[[str], bool]): whether the walk passes over a
            folder it meets, by its virtual path.
        links (LinkView | None): the namespace's links.
        rules (frozenset[str]): the names of files whose lines may leave
            folders out (``.gitignore``). Only the walk reads them, so a
            folder beside or below one may be passed over, and the read
            gives up at more than WALK_ROWS entries in it.
    """
    # The folders seen to hold one of `rules`, for the reads below them.
    ruling: set[str] = set()

    def ruled_from(folder: str) -> bool:
        while folder and folder not in ruling:
            folder = folder.rpartition("/")[0]
        return folder in ruling

    async def paged(
        path: PathSpec,
        limit: int | None = None,
        level: bool = False,
        *,
        remaining_depth: int = 1,
    ) -> dict[str, FileStat] | None:
        if level:
            options = {} if limit is None else {"limit": limit}
            if remaining_depth > 1:
                options["remaining_depth"] = remaining_depth
            listed = await read(path, level=True, **options)
            if listed and not rules.isdisjoint(listed):
                ruling.add(path.virtual.rstrip("/"))
            return listed
        held = _rows_held()
        most = min((n for n in (limit, held) if n is not None), default=None)
        batches = (
            None
            if (most is not None and most <= WALK_ROWS)
            or (links is not None and links.subtree(path.virtual))
            else await streamed(path, most)
        )
        if batches is None:
            return await read(path, limit=limit)
        base = path.virtual.rstrip("/") + "/"
        rows: dict[str, FileStat] = {}
        passed = {"": False}
        over = files = unsure = 0
        # The outermost folder known to hold a rule file, while in it.
        scope = "" if ruled_from(base[:-1]) else None
        whole = False
        child = None
        try:
            async for batch in batches:
                for rel, row in batch:
                    if not rel:
                        whole = True
                        continue
                    rows[rel] = row
                    files += row.type is not FileType.DIRECTORY
                    folder, _, name = rel.rpartition("/")
                    if folder not in passed:
                        passed[folder] = passed.get(
                            folder.rpartition("/")[0], False
                        ) or skips(base + folder)
                    over += passed[folder]
                    if scope is not None and not rel.startswith(scope):
                        scope = None
                    if name in rules:
                        ruling.add((base + folder).rstrip("/"))
                        if scope is None:
                            scope, child = folder and folder + "/", None
                    if scope is None:
                        continue
                    top = rel[len(scope) :].partition("/")[0]
                    if top != child:
                        child, unsure = top, 0
                        continue
                    unsure += 1
                    if unsure > WALK_ROWS:
                        return None
                if (
                    over > WALK_ROWS
                    or (limit is not None and files > limit)
                    or (held is not None and len(rows) > held)
                ):
                    return None
        except (
            WalkDeclinedError,
            OperationNotSupportedError,
            NotADirectoryError,
            FileNotFoundError,
            PermissionError,
        ) as exc:
            logger.debug("no paged read of %s: %s", path.virtual, exc)
            return None
        finally:
            await close_quietly(batches)
        if whole or not rows:
            return rows if whole else None
        rows.clear()
        return await read(path, limit=limit)

    return paged


async def _streamed_level(
    walk: WalkTree, path: PathSpec, limit: int | None, bound: int | None
) -> tuple[dict[str, FileStat], dict[str, dict[str, FileStat]]] | None:
    """Read a full level, keeping at most one batch of descendants.

    Args:
        walk (WalkTree): ordered pages through the dispatcher.
        path (PathSpec): a parent's only child directory.
        limit (int | None): remaining entries in the walk.
        bound (int | None): subtree budget for the descendants.
    """
    direct: dict[str, FileStat] = {}
    descendants: dict[str, dict[str, FileStat]] = {}
    base = path.virtual.rstrip("/") + "/"
    room = WALK_ROWS if bound is None else min(bound, WALK_ROWS)
    try:
        batches = await walk(path, limit)
        if batches is None:
            return None
        try:
            async for batch in batches:
                for rel, row in batch:
                    if not rel:
                        continue
                    if "/" not in rel:
                        direct[rel] = row
                        if row.type is FileType.DIRECTORY:
                            descendants.setdefault(base + rel, {})
                        continue
                    if not room:
                        return None
                    room -= 1
                    name, _, tail = rel.partition("/")
                    descendants.setdefault(base + name, {})[tail] = row
        finally:
            await close_quietly(batches)
    except (
        WalkDeclinedError,
        OperationNotSupportedError,
        NotADirectoryError,
        FileNotFoundError,
        PermissionError,
    ) as exc:
        logger.debug("no streamed level for %s: %s", path.virtual, exc)
        return None
    return direct, descendants


def defer_subtrees(
    read: ReadTree, *, streamed: WalkTree | None = None
) -> ReadTree:
    """Read one level before a walk that can quit or prune descends.

    Siblings share one subtree read on first descent. An only child can
    stream its own level, keeping its descendants under the same subtree
    budget. A complete batch covers the whole descent into its children.
    Release skipped siblings before starting the next batch, including
    directories pruned by the caller after seeing the listing.

    Args:
        read (ReadTree): the ordinary subtree and level reader.
        streamed (WalkTree | None): the mount's optional paged walk.
    """
    first: dict[str, tuple[dict[str, FileStat], int | None]] = {}
    parents: dict[str, tuple[PathSpec, int | None]] = {}
    single: dict[str, int | None] = {}
    children: set[str] = set()
    ready: dict[str, dict[str, FileStat]] = {}

    def remember(
        path: PathSpec, rows: dict[str, FileStat], bound: int | None
    ) -> None:
        key = path.virtual.rstrip("/") or "/"
        base = key.rstrip("/") + "/"
        direct = [
            base + name
            for name, row in rows.items()
            if "/" not in name and row.type == FileType.DIRECTORY
        ]
        if streamed and len(direct) == 1:
            single[direct[0]] = bound
            return
        children.update(direct)
        if len(direct) > 1:
            parents[key] = (path, bound)

    async def deferred(
        path: PathSpec,
        limit: int | None = None,
        level: bool = False,
        *,
        remaining_depth: int = 1,
    ) -> dict[str, FileStat] | None:
        nonlocal ready
        key = path.virtual.rstrip("/") or "/"
        if streamed is not None and not level:
            # A walk that can stop early pages no further than it must.
            limit = WALK_ROWS if limit is None else min(limit, WALK_ROWS)
        if level:
            if key in first:
                prior, bound = first.pop(key)
                if not _needs_more(bound, limit):
                    return prior
            if remaining_depth > 1:
                single.pop(key, None)
                return await read(
                    path,
                    limit=limit,
                    level=True,
                    remaining_depth=remaining_depth,
                )
            if key not in single or streamed is None:
                return await read(path, limit=limit, level=True)
            child_bound = single.pop(key)
            ready.clear()
            listed = await _streamed_level(streamed, path, limit, child_bound)
            if listed is not None:
                direct, ready = listed
                return direct
            rows = await read(path, limit=limit, level=True)
            if rows is not None:
                remember(path, rows, child_bound)
            return rows
        if not _answerable(path) or path.pattern:
            return await read(path, limit=limit)
        if key in single:
            single[key] = limit
            return None
        if key in ready:
            children.discard(key)
            return ready.pop(key)
        if key in children:
            children.discard(key)
            parent = key.rpartition("/")[0] or "/"
            if parent not in parents:
                return None if streamed else await read(path, limit=limit)
            origin, bound = parents.pop(parent)
            ready.clear()
            rows = await read(origin, limit=bound)
            if rows is None:
                return None
            base = parent.rstrip("/") + "/"
            for rel, row in rows.items():
                name, slash, tail = rel.partition("/")
                child = base + name
                if slash and (child == key or child in children):
                    ready.setdefault(child, {})[tail] = row
            return ready.pop(key, {})
        try:
            rows = await read(path, limit=limit, level=True)
        except (
            WalkDeclinedError,
            OperationNotSupportedError,
            NotADirectoryError,
        ) as exc:
            logger.debug("no first level for %s: %s", key, exc)
            rows = None
        if rows is None:
            return await read(path, limit=limit)
        remember(path, rows, limit)
        first[key] = rows, _cutoff(rows, limit)
        return None

    return deferred
