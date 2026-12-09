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
from collections.abc import AsyncGenerator, Callable, Iterable
from contextlib import aclosing
from typing import cast

from mirage.commands.builtin.generic.crossmount.types import OwnedScope
from mirage.commands.builtin.utils.links import (
    LinkResolver,
    link_view,
    mount_view,
)
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.builtin.utils.tree import WalkBudget
from mirage.errors.constants import FS_ERRORS
from mirage.runtime.types import DispatchFn
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.key_prefix import sorted_prefix
from mirage.utils.path import CycleError, respell_one
from mirage.workspace.files import Files

logger = logging.getLogger(__name__)


def links_cross_mount(
    virtual: str, vfs: Files | None, budget: WalkBudget | None = None
) -> bool:
    """Whether following namespace links below the operand can enter another mount.

    Args:
        virtual (str): Absolute path of the search operand.
        vfs (Files | None): Filtered namespace for the current invocation.
        budget (WalkBudget | None): Ignore destinations the walk already stopped on.
    """
    links = link_view(vfs)
    mounts = mount_view(vfs)
    if links is None or mounts is None:
        return False
    owner = mounts.root_of(virtual)
    below = virtual.rstrip("/") + "/"
    pending = [virtual]
    seen = {virtual}
    processed_links: set[str] = set()
    owner_links: dict[str, list[str]] = {}
    while pending:
        directory = pending.pop()
        candidates: Iterable[str]
        if directory == virtual:
            candidates = (link for link, _ in links.subtree(directory))
        else:
            directory_owner = (
                owner if budget is None else mounts.root_of(directory)
            )
            if directory_owner not in owner_links:
                owner_links[directory_owner] = sorted(
                    link for link, _ in links.subtree(directory_owner)
                )
            candidates = sorted_prefix(
                owner_links[directory_owner], directory.rstrip("/") + "/"
            )
        for link in candidates:
            if link in processed_links:
                continue
            processed_links.add(link)
            try:
                target = links.resolve(link)
            except CycleError:
                # A link cycle reaches no other owner.
                continue
            if (
                mounts.root_of(target) != owner
                and (budget is None or not budget.stopped_at(target))
            ) or any(
                budget is None or not budget.stopped_at(root)
                for root in mounts.descendants(target)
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
) -> bool:
    """Whether walking this path can reach another owner.

    Args:
        virtual (str): Effective path being walked.
        vfs (Files | None): Filtered namespace of the invocation.
        follow_links (bool): Whether to follow encountered links.
        budget (WalkBudget | None): Ignore destinations the walk already stopped on.
    """
    mounts = mount_view(vfs)
    return bool(
        mounts
        and any(
            budget is None or not budget.stopped_at(root)
            for root in mounts.descendants(virtual)
        )
    ) or (follow_links and links_cross_mount(virtual, vfs, budget))


async def owned_scopes(
    path: PathSpec,
    dispatch: DispatchFn,
    vfs: Files | None,
    admit: Callable[[PathSpec, FileStat], bool],
    walked: bool = False,
    follow_links: bool = False,
    ancestors: tuple[str, ...] = (),
    *,
    split_directory: Callable[[str], bool] | None = None,
    budget: WalkBudget | None = None,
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
    """
    if path.walk_error is not None or is_stdin(path):
        yield OwnedScope(path, walked)
        return
    try:
        links = link_view(vfs) if follow_links else None
        resolver = (
            LinkResolver(links, dispatch, "/") if links is not None else None
        )
        target = (
            resolver.target(path.virtual)
            if resolver is not None
            else path.virtual
        )
        stopped = budget is not None and budget.stopped_at(target)
        if stopped and not crosses_owners(target, vfs, follow_links, budget):
            return
        info, _ = await dispatch("stat", path, nofollow=True)
        info = cast(FileStat, info)
        if resolver is not None and info.type == FileType.SYMLINK:
            info = await resolver.stat(target)
        if walked and not admit(path, info):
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
            or crosses_owners(target, vfs, follow_links)
            or split_directory is not None
            and split_directory(target)
        ):
            if budget is not None and walked and info.type == FileType.FILE:
                before = len(budget.stopped)
                if not budget.spend(target):
                    for line in budget.stopped[before:]:
                        yield OwnedScope(path, diagnostic=f"grep: {line}\n")
                    return
            yield OwnedScope(path, walked, info, resolve_hint=hint)
            return
        entries, _ = await dispatch("readdir", path)
    except FS_ERRORS as exc:
        yield OwnedScope(path, walked, error=exc)
        return
    if follow_links:
        ancestors = (*ancestors, target)
    for entry in cast(list[str], entries):
        virtual = (
            path.virtual.rstrip("/")
            + "/"
            + entry.rstrip("/").rsplit("/", 1)[-1]
        )
        child = PathSpec(
            virtual=virtual,
            directory=virtual,
            vfs_path=virtual.strip("/"),
            raw_path=respell_one(virtual, path.virtual, path.raw_path),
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
