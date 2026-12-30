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
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterable
from contextlib import aclosing
from dataclasses import replace
from typing import cast

from mirage.commands.builtin.generic.crossmount.types import OwnedScope
from mirage.commands.builtin.utils.links import (
    LinkResolver,
    link_view,
    mount_view,
)
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.errors.constants import FS_ERRORS
from mirage.runtime.types import DispatchFn
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.errors import CycleError
from mirage.utils.key_prefix import sorted_prefix
from mirage.utils.path import parent, respell_one
from mirage.view.types import LinkView
from mirage.workspace.files import Files
from mirage.workspace.planner.walk import WalkBudget

logger = logging.getLogger(__name__)

LinkNames = Callable[[str], Iterable[str]]


def indexed_link_names(links: LinkView) -> LinkNames:
    """Reuse visible link names across prefix lookups in a search walk.

    Args:
        links (LinkView): Filtered namespace links. Only names are indexed;
            the walker still resolves each candidate against the live view.
    """
    probed = False
    names: list[str] | None = None

    def below(virtual: str) -> Iterable[str]:
        nonlocal names, probed
        if not probed:
            probed = True
            return (path for path, _ in links.subtree(virtual))
        if names is None:
            names = sorted(path for path, _ in links.subtree("/"))
        return sorted_prefix(names, virtual.rstrip("/") + "/")

    return below


def links_cross_mount(
    virtual: str,
    vfs: Files | None,
    budget: WalkBudget | None = None,
    link_names: LinkNames | None = None,
    visible: bool = False,
) -> bool:
    """Whether following namespace links below the operand can enter another mount.

    Args:
        virtual (str): Absolute path of the search operand.
        vfs (Files | None): Filtered namespace for the current invocation.
        budget (WalkBudget | None): Ignore destinations the walk already stopped on.
        link_names (LinkNames | None): The invocation's link prefix lookup.
        visible (bool): Leave out hidden mounts, for a caller whose output
            would tell of one. They still split a walk otherwise.
    """
    links = link_view(vfs)
    mounts = mount_view(vfs)
    if links is None or mounts is None:
        return False
    inside = mounts.visible_descendants if visible else mounts.descendants
    if link_names is None:
        link_names = indexed_link_names(links)
    owner = mounts.root_of(virtual)
    below = virtual.rstrip("/") + "/"
    pending = [virtual]
    seen = {virtual}
    processed_links: set[str] = set()
    while pending:
        directory = pending.pop()
        for link in link_names(directory):
            if link in processed_links:
                continue
            processed_links.add(link)
            try:
                target = links.resolve(link)
            except CycleError as exc:
                logger.debug(
                    "cannot determine search owner for %s: %s", link, exc
                )
                continue
            if (
                mounts.root_of(target) != owner
                and (budget is None or not budget.stopped_at(target))
            ) or any(
                budget is None or not budget.stopped_at(root)
                for root in inside(target)
            ):
                return True
            if target not in seen and not target.startswith(below):
                pending.append(target)
                seen.add(target)
    return False


def crosses_owners(
    virtual: str,
    vfs: Files | None,
    follow_links: bool,
    budget: WalkBudget | None = None,
    link_names: LinkNames | None = None,
) -> bool:
    """Whether walking this path can reach another owner.

    Args:
        virtual (str): Effective path being walked.
        vfs (Files | None): Filtered namespace of the invocation.
        follow_links (bool): Whether to follow encountered links.
        budget (WalkBudget | None): Ignore destinations the walk already stopped on.
        link_names (LinkNames | None): The invocation's link prefix lookup.
    """
    mounts = mount_view(vfs)
    return bool(
        mounts
        and any(
            budget is None or not budget.stopped_at(root)
            for root in mounts.descendants(virtual)
        )
    ) or (follow_links and links_cross_mount(virtual, vfs, budget, link_names))


Admit = Callable[[PathSpec, FileStat], bool | Awaitable[bool]]


async def _way_admitted(admit: Admit, top: str, start: PathSpec) -> bool:
    """Check parents in walk order, so a pruned directory is never listed.

    Args:
        admit (Admit): the command's filter, including any ignore files.
        top (str): the directory searched.
        start (PathSpec): a mount or link below it.
    """
    trail: list[str] = []
    name = parent(start.virtual)
    while name != top:
        trail.append(name)
        name = parent(name)
    for name in reversed(trail):
        folder = FileStat(name=name, type=FileType.DIRECTORY)
        keep = admit(PathSpec.from_str_path(name), folder)
        if not (keep if isinstance(keep, bool) else await keep):
            return False
    return True


def _whole_starts(
    held: PathSpec, vfs: Files | None, link_names: LinkNames | None
) -> Iterable[PathSpec]:
    """The boundaries left for the dispatcher after one owner searches.

    Args:
        held (PathSpec): the searched directory with the operand's spelling.
        vfs (Files | None): the visible mounts and namespace links.
        link_names (LinkNames | None): the links to follow for grep -R.
    """
    mounts = mount_view(vfs)
    if mounts is None:
        return
    owner = mounts.root_of(held.virtual)
    for start in mount_starts(held, vfs)[1:]:
        if mounts.root_of(parent(start.virtual)) == owner:
            yield start
    links = link_view(vfs)
    if links is None or link_names is None:
        return
    below = held.virtual.rstrip("/") + "/"
    for link in link_names(held.virtual):
        if mounts.root_of(parent(link)) != owner:
            continue
        try:
            target = links.resolve(link)
        except CycleError as exc:
            logger.debug("cannot determine search owner for %s: %s", link, exc)
            continue
        if mounts.root_of(target) == owner:
            # Starts inside the operand are already covered above.
            if target == held.virtual or target.startswith(below):
                continue
            if not mounts.visible_descendants(
                target
            ) and not links_cross_mount(
                target, vfs, link_names=link_names, visible=True
            ):
                continue
        yield replace(
            PathSpec.from_str_path(link),
            raw_path=respell_one(link, held.virtual, held.raw_path),
        )


async def owned_scopes(
    path: PathSpec,
    dispatch: DispatchFn,
    vfs: Files | None,
    admit: Admit,
    walked: bool = False,
    follow_links: bool = False,
    ancestors: tuple[str, ...] = (),
    *,
    split_directory: Callable[[str], bool] | None = None,
    budget: WalkBudget | None = None,
    link_names: LinkNames | None = None,
    followed_root: str | None = None,
    stat: FileStat | OSError | None = None,
    descend: Callable[[PathSpec], AsyncGenerator[OwnedScope, None]]
    | None = None,
    searches_whole: Callable[[str], bool] | None = None,
) -> AsyncGenerator[OwnedScope, None]:
    """Yield maximal scopes with one owner, without reading file contents.

    Expand directories that reach a mount boundary or need per-file
    routing. Dispatcher listings supply visible children. Iteration is
    lazy so a reducer can stop before another subtree is listed.

    Args:
        path (PathSpec): One operand, retaining its typed spelling.
        dispatch (DispatchFn): Policy-checked metadata operations.
        vfs (Files | None): Mount ownership facts.
        admit (Callable): The command's traversal filter for walked entries.
        walked (bool): Whether this entry was discovered below an operand.
        follow_links (bool): Follow links encountered below an operand.
        ancestors (tuple[str, ...]): Resolved directories on the active walk.
        split_directory (Callable | None): Whether this directory needs
            its files dispatched separately.
        budget (WalkBudget | None): Budget for grep files dispatched separately.
        link_names (LinkNames | None): The invocation's link prefix lookup.
        followed_root (str | None): Effective path under an explicit operand alias.
        stat (FileStat | OSError | None): what a stat of ``path`` itself,
            not following a link, already answered, so it is not asked
            again; None to ask.
        descend (Callable | None): the command's own walk of an operand
            that has to be split, in place of listing it here.
        searches_whole (Callable | None): whether the mount serving a
            directory searches it with a command of its own. That one takes
            the directory whole, as it does on a line of its own, and the
            mounts below follow it.
    """
    if path.walk_error is not None or is_stdin(path):
        yield OwnedScope(path, walked)
        return
    try:
        links = link_view(vfs) if follow_links else None
        if links is not None and link_names is None:
            link_names = indexed_link_names(links)
        resolver = (
            LinkResolver(links, dispatch, "/") if links is not None else None
        )
        target = followed_root or path.virtual
        if resolver is not None:
            target = resolver.target(target)
        stopped = budget is not None and budget.stopped_at(target)
        if stopped and not crosses_owners(
            target, vfs, follow_links, budget, link_names
        ):
            return
        if isinstance(stat, OSError):
            raise stat
        if stat is not None and not walked and followed_root is None:
            info = stat
        else:
            info, _ = await dispatch(
                "stat", path, nofollow=walked or followed_root is None
            )
            info = cast(FileStat, info)
        if resolver is not None and info.type == FileType.SYMLINK:
            info = await resolver.stat(target)
        if walked:
            keep = admit(path, info)
            if not (keep if isinstance(keep, bool) else await keep):
                return
        hint = None
        if target != path.virtual:
            # Registered handlers can read directly by backend key.
            await dispatch("stat", path, admit_only=True)
            hint = PathSpec.from_str_path(target)
        if (
            follow_links
            and info.type == FileType.DIRECTORY
            and target in ancestors
        ):
            yield OwnedScope(
                path,
                walked,
                warning=f"grep: {path.raw_path}: warning: recursive directory loop\n",
            )
            return
        if info.type != FileType.DIRECTORY or not (
            stopped
            or followed_root is not None
            or crosses_owners(target, vfs, follow_links, link_names=link_names)
            or split_directory is not None
            and split_directory(target)
        ):
            charge_file = (
                budget.file_charge(target)
                if budget is not None and walked and info.type == FileType.FILE
                else None
            )
            yield OwnedScope(
                path,
                walked,
                info,
                resolve_hint=hint,
                charge_walk_file=charge_file,
            )
            return
        if searches_whole is not None and searches_whole(target):
            yield OwnedScope(path, walked, info, resolve_hint=hint)
            held = replace(
                PathSpec.from_str_path(target), raw_path=path.raw_path
            )
            if follow_links:
                ancestors = (*ancestors, target)
            for start in _whole_starts(
                held, vfs, link_names if follow_links else None
            ):
                if not await _way_admitted(admit, held.virtual, start):
                    continue
                async with aclosing(
                    owned_scopes(
                        start,
                        dispatch,
                        vfs,
                        admit,
                        True,
                        follow_links,
                        ancestors,
                        split_directory=split_directory,
                        budget=budget,
                        link_names=link_names,
                        descend=descend,
                        searches_whole=searches_whole,
                    )
                ) as mounted:
                    async for scope in mounted:
                        yield scope
            return
        if descend is not None:
            async with aclosing(descend(path)) as below:
                async for scope in below:
                    yield scope
            return
        entries, _ = await dispatch("readdir", path)
    except FS_ERRORS as exc:
        yield OwnedScope(path, walked, error=exc)
        return
    if follow_links:
        ancestors = (*ancestors, target)
    for entry in cast(list[str], entries):
        name = entry.rstrip("/").rsplit("/", 1)[-1]
        virtual = path.child(name)
        child = PathSpec(
            virtual=virtual,
            directory=virtual,
            vfs_path=virtual.strip("/"),
            raw_path=respell_one(virtual, path.virtual, path.raw_path),
            dotted=path.dotted.rstrip("/") + "/" + name
            if followed_root is not None and path.dotted is not None
            else None,
        )
        async with aclosing(
            owned_scopes(
                child,
                dispatch,
                vfs,
                admit,
                True,
                follow_links,
                ancestors,
                split_directory=split_directory,
                budget=budget,
                link_names=link_names,
                followed_root=target.rstrip("/") + "/" + name
                if followed_root is not None
                else None,
                searches_whole=searches_whole,
            )
        ) as subtree:
            async for scope in subtree:
                yield scope


def mount_starts(path: PathSpec, vfs: Files | None) -> list[PathSpec]:
    """The operand, then each visible mount root below it, as start points.

    Each start is one mount's own part of the operand's tree: the
    operand's mount answers for everything but the mounts inside it, and
    every mount below answers from its root, spelled as the operand was
    typed. A hidden mount is never a start, though it still shadows the
    parent backend's keys.

    Args:
        path (PathSpec): One operand.
        vfs (Files | None): Mount ownership facts.
    """
    mounts = mount_view(vfs)
    if path.walk_error is not None or vfs is None or mounts is None:
        return [path]
    return [path] + [
        PathSpec(
            virtual=root,
            directory=root,
            vfs_path=root.strip("/"),
            raw_path=respell_one(root, path.virtual, path.raw_path),
        )
        for root in mounts.visible_descendants(path.virtual)
    ]


async def reached(
    paths: list[PathSpec],
    starts: list[tuple[int, PathSpec]],
    failed: list[bool],
    dispatch: DispatchFn,
) -> list[bool]:
    """Which start points a walk from their operand reaches.

    A walk that cannot read a directory never sees what lies inside it,
    mounts included. A start below a part whose run failed therefore
    counts only when every directory from that part down to it lists
    through the dispatcher; every other start counts as it is.

    Args:
        paths (list[PathSpec]): Operands in command-line order.
        starts (list[tuple[int, PathSpec]]): Each start point, with the
            index of its operand.
        failed (list[bool]): Whether each start point's run failed.
        dispatch (DispatchFn): Workspace operations, for the listings.
    """
    broken = {
        (index, start.virtual.rstrip("/") or "/")
        for (index, start), bad in zip(starts, failed)
        if bad
    }
    listed: dict[str, bool] = {}

    async def lists(virtual: str) -> bool:
        if virtual not in listed:
            try:
                await dispatch("readdir", PathSpec.from_str_path(virtual))
            except Exception:
                logger.debug("cannot list %s", virtual, exc_info=True)
                listed[virtual] = False
            else:
                listed[virtual] = True
        return listed[virtual]

    found: list[bool] = []
    for index, start in starts:
        base = paths[index].virtual.rstrip("/")
        parts = start.virtual[len(base) :].strip("/").split("/")[:-1]
        trail = [base or "/"] + [
            base + "/" + "/".join(parts[:end])
            for end in range(1, len(parts) + 1)
        ]
        hit = next(
            (i for i, d in enumerate(trail) if (index, d) in broken), None
        )
        reach = True
        if start is not paths[index] and hit is not None:
            for virtual in trail[hit:]:
                reach = await lists(virtual)
                if not reach:
                    break
        found.append(reach)
    return found
