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
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from itertools import takewhile
from typing import Any

from mirage.commands.builtin.generic.cp.operands import source_kind
from mirage.commands.builtin.utils.paths import descendant_path
from mirage.concurrency.limiter import ConcurrencyLimiter
from mirage.errors.fs import fs_strerror
from mirage.errors.types import FsCondition
from mirage.types import FileType, PathSpec, ReaddirFn, StatFn
from mirage.utils.errors import CycleError
from mirage.view.types import LinkView, MountRoot
from mirage.workspace.planner.constants import WALK_ROWS

logger = logging.getLogger(__name__)


def within(path: str, root: str) -> bool:
    """Whether ``path`` is ``root`` or below it.

    Args:
        path (str): the path to place.
        root (str): the subtree's root.
    """
    base = root.rstrip("/")
    return path.rstrip("/") == base or path.startswith(f"{base}/")


def apart_sources(
    pairs: Sequence[tuple[PathSpec, PathSpec]],
    links: LinkView | None,
    key_of: Callable[[PathSpec], str],
) -> tuple[list[PathSpec], list[PathSpec]]:
    """The sources no copy on the line can change: none is, or is inside, a
    path a copy makes, by its name, by what links lead to or by the store
    that holds it, nor spelled through one (``dotted``). Then those among
    them whose tree no copy can change either: none holds such a path, and
    no link below one leads a copy elsewhere. One named twice counts once.

    Args:
        pairs (Sequence[tuple[PathSpec, PathSpec]]): each source and its
            target.
        links (LinkView | None): the namespace's links.
        key_of (Callable[[PathSpec], str]): an operand's storage identity.
    """

    def named(path: PathSpec) -> set[str]:
        virtual = path.virtual
        try:
            real = virtual if links is None else links.resolve(virtual)
        except CycleError:
            real = virtual
        return {name.rstrip("/") for name in (virtual, real, key_of(path))}

    made = {name for _, target in pairs for name in named(target)}
    holding = set(made)
    for name in made:
        while name:
            name = name.rpartition("/")[0]
            holding.add(name)
    elsewhere = links is not None and any(
        links.subtree(target.virtual) for _, target in pairs
    )

    def apart(path: PathSpec) -> bool:
        for name in named(path):
            # The root, which every path is inside, is the empty name.
            while name not in made:
                if not name:
                    break
                name = name.rpartition("/")[0]
            else:
                return False
        return True

    kept = [
        src
        for src, _ in pairs
        if src.walk_error is None and src.dotted is None and apart(src)
    ]
    whole = {
        src.virtual: src
        for src in reversed(kept)
        if not elsewhere and not named(src) & holding
    }
    return kept, [src for src in kept if whole.get(src.virtual) is src]


async def walk(
    readdir: ReaddirFn,
    stat: StatFn,
    root: PathSpec,
    cmd_name: str = "cp",
    errors: list[str] | None = None,
    links: LinkView | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    kind: FileType | None = None,
) -> list[tuple[PathSpec, FileType]]:
    """List a tree as ``(path, kind)`` pairs, parents before children.

    The kind is captured here, while the tree is intact, so a caller that
    deletes as it goes (mv) never re-stats a path whose virtual parent dir
    has since vanished (e.g. on S3), and a copy knows a FIFO from a file
    without opening it. Used only by the primitive (no native
    ``copy``) path; backends that inject ``copy``/``find`` never reach it.

    A folder a backend lists with a trailing slash (box, dropbox,
    gdrive) is walked without it. A directory the session may not open,
    or an entry it may not stat (a rule refused it below the operand), is
    GNU's ``cannot access`` / ``cannot stat`` line when ``errors`` is
    given and the walk goes on without its contents; with no channel the
    refusal propagates rather than leave a silent gap.

    Args:
        readdir (Callable): Lists a directory's full child paths.
        stat (Callable): Stats a path; ``.type`` is the entry's kind.
        root (PathSpec): Root of the tree.
        cmd_name (str): the command the diagnostics name.
        errors (list[str] | None): where a per-entry refusal is reported.
        links (LinkView | None): Namespace links handled separately, which
            this byte traversal skips instead of opening as regular files.
        concurrent_reads (Callable[[str], int] | None): how many folders
            the mount serving a path lists at once; None lists one.
        kind (FileType | None): what the caller found the root to be; None
            stats it here.
    """
    if kind is None:
        kind = (await stat(root)).type
    if kind != FileType.DIRECTORY:
        return [(root, kind)]
    entries = [(root, FileType.DIRECTORY)]
    queue = deque([root])
    width = concurrent_reads or (lambda _: 1)
    listed: deque[asyncio.Future[list[str]]] = deque()
    try:
        while queue:
            if not listed:
                batch: list[PathSpec] = []
                for directory in queue:
                    # Each folder's own mount says how many it may go out with.
                    if len(batch) >= width(directory.virtual):
                        break
                    batch.append(directory)
                listed.extend(map(asyncio.ensure_future, map(readdir, batch)))
            directory = queue.popleft()
            try:
                children = await listed.popleft()
            except PermissionError as exc:
                if errors is None:
                    raise
                errors.append(
                    f"{cmd_name}: cannot access '{directory.raw_path}': "
                    f"{fs_strerror(exc)}"
                )
                continue
            for child_virtual in children:
                child = descendant_path(root, child_virtual.rstrip("/"))
                if (
                    links is not None
                    and links.stat_at(child.virtual) is not None
                ):
                    continue
                try:
                    child_info = await stat(child)
                except PermissionError as exc:
                    if errors is None:
                        raise
                    errors.append(
                        f"{cmd_name}: cannot stat '{child.raw_path}': "
                        f"{fs_strerror(exc)}"
                    )
                    continue
                entries.append((child, child_info.type))
                if child_info.type == FileType.DIRECTORY:
                    queue.append(child)
    finally:
        # A walk that ends on one leaves the later ones unread.
        for unread in listed:
            unread.cancel()
        await asyncio.gather(*listed, return_exceptions=True)
    return entries


@dataclass(slots=True)
class SourceTrees:
    """The trees a copy goes through file by file, each walked as the copy
    comes to it, beside the next of those no copy on the line can change. One
    is walked ahead, then twice as many each time, up to how many listings
    their mount reads at once, and one again past a tree of ``WALK_ROWS``
    entries, so few are held at a time.

    A source that fails ahead of its turn is asked again on it, where the
    failure is the copy's to report.

    Args:
        walker (Callable[[], tuple[ReaddirFn, StatFn]]): the listing and the
            stat of one walk, a pair for each.
        look (StatFn): stats a source, following it.
        guard (Callable[[PathSpec, bool], Awaitable[None]]): lets a source's
            mount refuse its tree, told whether its stat found a directory.
        links (LinkView | None): the namespace's links, which a walk skips.
        ahead (list[PathSpec]): the sources that may be walked ahead, in
            line order.
        concurrent_reads (Callable[[str], int] | None): how many listings
            the mount serving a path reads at once; None walks none ahead.
        root_of (MountRoot | None): the mount serving a path; None where
            one serves every source.
    """

    walker: Callable[[], tuple[ReaddirFn, StatFn]]
    look: StatFn
    guard: Callable[[PathSpec, bool], Awaitable[None]]
    links: LinkView | None
    ahead: list[PathSpec]
    concurrent_reads: Callable[[str], int] | None
    root_of: MountRoot | None
    _kinds: dict[int, tuple[FileType | None, FsCondition | None]] = field(
        default_factory=dict, init=False, repr=False
    )
    _walked: dict[int, tuple[list[tuple[PathSpec, FileType]], list[str]]] = (
        field(default_factory=dict, init=False, repr=False)
    )
    _named: set[int] = field(default_factory=set, init=False, repr=False)
    _room: int = field(default=1, init=False, repr=False)
    _at: dict[int, int] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._at = {id(src): at for at, src in enumerate(self.ahead)}

    async def kind(
        self, src: PathSpec
    ) -> tuple[FileType | None, FsCondition | None]:
        """What a source is (``source_kind``), or why it is nothing.

        Args:
            src (PathSpec): the source.
        """
        known = self._kinds.pop(id(src), None)
        return known or await source_kind(self.look, src)

    async def admit(self, src: PathSpec, kind: FileType | None) -> None:
        """Let a source's mount refuse its tree before the copy touches the
        destination. One no copy on the line can change is walked at once,
        beside the next of them, which a refusal stops.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
        """
        if id(src) in self._walked:
            return
        batch = self._after(src)
        if not batch:
            await self.guard(src, kind is FileType.DIRECTORY)
            return
        limiter = ConcurrencyLimiter(
            1
            if self.concurrent_reads is None
            else self.concurrent_reads(src.virtual)
        )
        early = [
            asyncio.ensure_future(self._early(each, limiter)) for each in batch
        ]
        try:
            await self._walk_admitted(src, kind, limiter)
            await asyncio.gather(*early)
        finally:
            for each in early:
                each.cancel()
            await asyncio.gather(*early, return_exceptions=True)
        large = any(
            len(self._walked[id(each)][0]) >= WALK_ROWS
            for each in (src, *batch)
            if id(each) in self._walked
        )
        self._room = 1 if large else 2 * self._room

    async def entries(
        self, src: PathSpec, kind: FileType | None, errors: list[str]
    ) -> tuple[list[tuple[PathSpec, FileType]], list[PathSpec] | None]:
        """An admitted source's tree (``walk``), and the files of the trees
        walked ahead with it, in the order the copy reads them; None for one
        whose own files an earlier source's answer named.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
            errors (list[str]): where a refused entry is reported.
        """
        held = self._walked.pop(id(src), None)
        if held is None:
            tree = await self._walk(src, kind, errors)
        else:
            tree = held[0]
            errors.extend(held[1])
        if id(src) in self._named:
            return tree, None
        after = sorted(
            self._walked.keys() - self._named, key=self._at.__getitem__
        )
        self._named.update(after)
        return tree, [
            path for each in after for path in files_of(self._walked[each][0])
        ]

    def _after(self, src: PathSpec) -> list[PathSpec]:
        """The sources walked ahead with this one, all on its mount.

        Args:
            src (PathSpec): the source.
        """
        at = self._at.get(id(src))
        if at is None or self.concurrent_reads is None:
            return []
        most = min(self._room, self.concurrent_reads(src.virtual) - 1)
        batch = self.ahead[at + 1 : at + 1 + most]
        if self.root_of is None:
            return batch
        root_of, root = self.root_of, self.root_of(src.virtual)
        return list(
            takewhile(lambda each: root_of(each.virtual) == root, batch)
        )

    async def _walk(
        self,
        src: PathSpec,
        kind: FileType | None,
        errors: list[str],
        limiter: ConcurrencyLimiter | None = None,
    ) -> list[tuple[PathSpec, FileType]]:
        """One source's tree.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
            errors (list[str]): where a refused entry is reported.
            limiter (ConcurrencyLimiter | None): what the walks running
                together list under.
        """
        readdir, stat = self.walker()

        async def listed(path: PathSpec, **kwargs: Any) -> list[str]:
            if limiter is None:
                return await readdir(path, **kwargs)
            async with limiter.acquire():
                return await readdir(path, **kwargs)

        return await walk(
            listed,
            stat,
            src,
            "cp",
            errors,
            self.links,
            self.concurrent_reads,
            kind,
        )

    async def _walk_admitted(
        self,
        src: PathSpec,
        kind: FileType | None,
        limiter: ConcurrencyLimiter,
    ) -> None:
        """Hold a source's tree, once its mount has let it be walked.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
            limiter (ConcurrencyLimiter): what the walks list under.
        """
        await self.guard(src, kind is FileType.DIRECTORY)
        errors: list[str] = []
        tree = await self._walk(src, kind, errors, limiter)
        self._walked[id(src)] = tree, errors

    async def _early(self, src: PathSpec, limiter: ConcurrencyLimiter) -> None:
        """Walk a source ahead of its turn, where it is a tree.

        Args:
            src (PathSpec): the source.
            limiter (ConcurrencyLimiter): what the walks list under.
        """
        try:
            found = await self.kind(src)
            self._kinds[id(src)] = found
            if found[0] is FileType.DIRECTORY:
                await self._walk_admitted(src, found[0], limiter)
        except Exception as exc:
            logger.debug("%s is not walked ahead: %s", src.virtual, exc)


def files_of(entries: list[tuple[PathSpec, FileType]]) -> list[PathSpec]:
    """The files among a walked tree's entries, in the order they are copied.

    Args:
        entries (list[tuple[PathSpec, FileType]]): ``walk`` output.
    """
    return [path for path, kind in entries if kind != FileType.DIRECTORY]
