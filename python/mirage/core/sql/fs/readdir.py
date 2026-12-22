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
from collections import deque

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import (
    LISTING_SEED_ROWS,
    MAX_PARAMS,
    SQL,
    TREE_ENTRY_BYTES,
    child_count_of,
    children_of,
    folders_of,
)
from mirage.core.sql.inode import (
    Inode,
    SyncAttr,
    inode_of,
    inode_stat,
    is_dir,
    is_link,
    subdir_counts,
    sync_attrs,
)
from mirage.core.sql.path import not_listable, target, walk
from mirage.io.memory import memory_room
from mirage.types import DirListing, FileStat, MetadataFields, PathSpec
from mirage.utils.abort import MirageAbortError
from mirage.vfs.types import ReadDirOptions

logger = logging.getLogger(__name__)


def _under(p: str) -> str:
    return "/" if p == "/" else f"{p}/"


async def readdir(
    accessor: SqlAccessor,
    path: PathSpec,
    options: ReadDirOptions | None = None,
) -> list[FileStat] | DirListing:
    # A pattern spec addresses the directory whose entries the glob filters.
    w = await walk(accessor, path.dir if path.pattern is not None else path)
    node = target(w)
    if node is None or not is_dir(node):
        raise await not_listable(w, path)
    entries: list[tuple[str, Inode]] = []
    for row in await accessor.query(SQL["children"], (node.ino,)):
        child = inode_of(row)
        if child is not None:
            entries.append((str(row["name"]), child))
    prefix = _under(w.p)
    links = options is None or bool(
        options.metadata_fields & MetadataFields.NLINK
    )
    if (
        options is not None
        and options.remaining_depth > 1
        and path.pattern is None
    ):
        seeds = await _seed_listings(accessor, entries, options)
        if seeds:
            try:
                return await _listing_stats(
                    accessor, prefix, entries, seeds, links
                )
            except MirageAbortError:
                raise
            except Exception as exc:
                logger.debug(
                    "SQL seeded metadata left to separate listings: %s",
                    type(exc).__name__,
                )
    return await _listing_stats(accessor, prefix, entries, {}, links)


async def _listing_stats(
    accessor: SqlAccessor,
    prefix: str,
    entries: list[tuple[str, Inode]],
    seeds: dict[str, list[tuple[str, Inode]]],
    links: bool,
) -> list[FileStat] | DirListing:
    nodes = [child for _, child in entries]
    nodes.extend(child for children in seeds.values() for _, child in children)
    counts = await subdir_counts(accessor, nodes) if links else None
    attrs = await sync_attrs(accessor, nodes)

    def stats(folder: str, listing: list[tuple[str, Inode]]) -> list[FileStat]:
        return [
            inode_stat(
                folder + name,
                child,
                None if counts is None else counts.get(child.ino, 0),
                attrs.get(child.ino),
            )
            for name, child in sorted(listing, key=lambda row: row[0])
        ]

    root = stats(prefix, entries)
    if not seeds:
        return root
    return DirListing(
        root,
        {
            rel: stats(f"{prefix}{rel}/", listing)
            for rel, listing in seeds.items()
        },
    )


async def _seed_listings(
    accessor: SqlAccessor,
    entries: list[tuple[str, Inode]],
    options: ReadDirOptions,
) -> dict[str, list[tuple[str, Inode]]]:
    """Seed only whole listings out of each bounded batch of parents."""
    budget = LISTING_SEED_ROWS
    if options.limit is not None:
        budget = min(budget, options.limit - len(entries))
    room = memory_room()
    if room is not None:
        budget = min(budget, room // TREE_ENTRY_BYTES)
    frontier = [(name, child.ino) for name, child in entries if is_dir(child)]
    seeds: dict[str, list[tuple[str, Inode]]] = {}
    step = MAX_PARAMS - 1
    for _ in range(1, options.remaining_depth):
        if not frontier or len(frontier) > budget:
            break
        next_level: list[tuple[str, int]] = []
        for start in range(0, len(frontier), step):
            batch = frontier[start : start + step]
            parents = {ino: rel for rel, ino in batch}
            # A shared inode cannot identify which path to seed.
            if len(parents) != len(batch):
                return seeds
            budget -= len(parents)
            if budget < 0:
                return seeds
            try:
                rows = await accessor.query(
                    children_of(len(parents)), (*parents, budget + 1)
                )
            except MirageAbortError:
                raise
            except Exception as exc:
                logger.debug(
                    "SQL seeds left to separate listings: %s",
                    type(exc).__name__,
                )
                return seeds
            if len(rows) > budget:
                return seeds
            budget -= len(rows)
            by_folder: dict[str, list[tuple[str, Inode]]] = {
                rel: [] for rel in parents.values()
            }
            used = 0
            for row in rows:
                child = inode_of(row)
                if child is None:
                    continue
                parent = parents[int(row["parent_ino"] or 0)]
                name = str(row["name"])
                rel = f"{parent}/{name}"
                used += (
                    TREE_ENTRY_BYTES
                    + len(rel.encode())
                    + (child.size if is_link(child) else 0)
                )
                by_folder[parent].append((name, child))
                if is_dir(child):
                    next_level.append((rel, child.ino))
            if room is not None:
                room -= used
                if room < 0:
                    return seeds
                budget = min(budget, room // TREE_ENTRY_BYTES)
            seeds.update(by_folder)
        frontier = next_level
    return seeds


def _tree_stats(
    prefix: str, entries: list[tuple[str, Inode]], attrs: dict[int, SyncAttr]
) -> dict[str, FileStat]:
    """A whole subtree's rows by relative path, each folder's link count
    read off the folders the rows hold under it.

    Args:
        prefix (str): the subtree's mount path, ending in a slash.
        entries (list[tuple[str, Inode]]): every entry under it, by
            relative path.
        attrs (dict[int, SyncAttr]): a synced database's attributes.
    """
    subdirs: dict[str, int] = {}
    for rel, child in entries:
        if is_dir(child):
            up = rel.rpartition("/")[0]
            subdirs[up] = subdirs.get(up, 0) + 1
    return {
        rel: inode_stat(
            prefix + rel, child, subdirs.get(rel, 0), attrs.get(child.ino)
        )
        for rel, child in sorted(entries, key=lambda entry: entry[0])
    }


async def read_tree(
    accessor: SqlAccessor,
    path: PathSpec,
    limit: int | None = None,
) -> dict[str, FileStat] | None:
    """Every entry under a directory, each as ``stat``
    answers it, keyed by its relative path. Decline an oversized snapshot
    so the walk can list directories. Mirrors TypeScript's ``readTree``."""
    w = await walk(accessor, path)
    node = target(w)
    if node is None or not is_dir(node):
        return None
    ceiling = limit if limit is not None and limit >= 0 else None
    room = memory_room()
    if room is not None:
        fits = room // TREE_ENTRY_BYTES
        ceiling = fits if ceiling is None else min(ceiling, fits)
    if ceiling is not None:
        return await _bounded_tree(accessor, node, _under(w.p), ceiling)
    rows = await accessor.query(SQL["subtree"], (node.ino,))
    entries: list[tuple[str, Inode]] = []
    for row in rows:
        child = inode_of(row)
        if child is not None:
            entries.append((str(row["rel"]), child))
    attrs = await sync_attrs(accessor, [child for _, child in entries])
    return _tree_stats(_under(w.p), entries, attrs)


async def _exceeds(accessor: SqlAccessor, root: Inode, limit: int) -> bool:
    """Whether a folder holds more than ``limit`` entries below it. Each
    batch of folders is counted, and only its folders are read, so a
    subtree the walk goes on to list a level at a time is not read whole
    first. A batch holding more folders than the entries just counted grew
    since: that answers yes, so no more rows are read than were counted."""
    pending = deque([root.ino])
    seen = 0
    while pending:
        batch = [pending.popleft() for _ in range(min(len(pending), 64))]
        counted = await accessor.query(
            child_count_of(len(batch)), (*batch, limit - seen + 1)
        )
        children = int(counted[0]["n"] or 0) if counted else 0
        seen += children
        if seen > limit:
            return True
        rows = await accessor.query(
            folders_of(len(batch)), (*batch, children + 1)
        )
        if len(rows) > children:
            return True
        pending.extend(int(row["ino"] or 0) for row in rows)
    return False


async def _bounded_tree(
    accessor: SqlAccessor, root: Inode, prefix: str, limit: int
) -> dict[str, FileStat] | None:
    """Fetch only direct names in indexed batches. A wide directory never
    fills a recursive SQL queue, and deep relative paths count against room
    before they enter the snapshot. A subtree past ``limit`` is declined
    before any of its rows are read."""
    if await _exceeds(accessor, root, limit):
        return None
    pending = deque([(root.ino, "")])
    entries: list[tuple[str, Inode]] = []
    used = 0
    while pending:
        parents = dict(pending.popleft() for _ in range(min(len(pending), 64)))
        remaining = limit - len(entries)
        rows = await accessor.query(
            children_of(len(parents)), (*parents, remaining + 1)
        )
        if len(rows) > remaining:
            return None
        room = memory_room()
        if room is not None and used > room:
            return None
        for row in rows:
            child = inode_of(row)
            if child is None:
                continue
            parent = parents[int(row["parent_ino"] or 0)]
            name = str(row["name"])
            rel = f"{parent}/{name}" if parent else name
            used += TREE_ENTRY_BYTES + len(rel.encode())
            if is_link(child):
                used += child.size
            if room is not None and used > room:
                return None
            entries.append((rel, child))
            if is_dir(child):
                pending.append((child.ino, rel))
    attrs = await sync_attrs(accessor, [child for _, child in entries])
    return _tree_stats(prefix, entries, attrs)
