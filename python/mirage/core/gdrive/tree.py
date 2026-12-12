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
from collections.abc import AsyncIterator

import aiohttp

from mirage.accessor.gdrive import GDriveAccessor
from mirage.core.gdrive.readdir import (
    add_views,
    listed_names,
    listed_rows,
    readdir,
    tab_rows,
)
from mirage.core.google.client import GoogleApiError
from mirage.core.google.drive import FOLDER_MIME, DriveFile
from mirage.types import DirListing, FileStat, FileType, PathSpec

logger = logging.getLogger(__name__)

PARENTS_PER_QUERY = 40


async def iter_tree(
    accessor: GDriveAccessor,
    path: PathSpec,
    folder_id: str,
    drive_id: str | None,
) -> AsyncIterator[tuple[str, DriveFile, bool]]:
    """Walk a folder subtree, yielding (mount-relative path, item, is_dir).

    The walk goes a level at a time, the level's folders listed together
    (``list_level``). Children are visited in vfs-name order so every
    traversal-based command (find, du) is deterministic, mirroring the
    msgraph iter_tree contract, each under the name its folder's listing
    gives it (``listed_names``).

    Args:
        accessor (GDriveAccessor): backend accessor.
        path (PathSpec): directory to walk (mount-relative root allowed).
        folder_id (str): the directory's folder id.
        drive_id (str | None): its shared drive, if any.
    """
    level: list[tuple[str, str, str | None]] = [
        (path.vfs_path, folder_id, drive_id)
    ]
    while level:
        children = await list_level(
            accessor, [(fid, did) for _, fid, did in level]
        )
        below: list[tuple[str, str, str | None]] = []
        for rel, fid, did in level:
            items = children[fid]
            for name, item in sorted(
                zip(listed_names(items), items, strict=True),
                key=lambda pair: pair[0],
            ):
                child_rel = f"{rel}/{name}" if rel else name
                is_dir = item.get("mimeType") == FOLDER_MIME
                yield child_rel, item, is_dir
                if is_dir:
                    below.append(
                        (
                            child_rel,
                            str(item["id"]),
                            item.get("driveId") or did,
                        )
                    )
        level = below


async def list_level(
    accessor: GDriveAccessor,
    folders: list[tuple[str, str | None]],
    limit: int | None = None,
) -> dict[str, list[DriveFile]]:
    """The children of each folder of one level of a walk, by folder id.

    One query asks for the children of up to ``PARENTS_PER_QUERY``
    folders of one corpus, where a walk lists each folder on its own, and
    each child is filed under every folder asked about that its
    ``parents`` name. A folder asked about alone takes every child, so
    ``root``, the alias Drive names My Drive by, lists too. Once
    ``limit`` items are in hand no page or query more is asked, so the
    level is then short.

    Args:
        accessor (GDriveAccessor): backend accessor.
        folders (list[tuple[str, str | None]]): each folder's id and its
            shared drive.
        limit (int | None): the most items worth fetching.
    """
    corpora: dict[str | None, list[str]] = {}
    children: dict[str, list[DriveFile]] = {}
    for folder_id, drive_id in folders:
        corpora.setdefault(drive_id, []).append(folder_id)
        children[folder_id] = []
    drive = accessor.drive
    got = 0
    for drive_id, ids in corpora.items():
        for start in range(0, len(ids), PARENTS_PER_QUERY):
            if limit is not None and got >= limit:
                return children
            asked = ids[start : start + PARENTS_PER_QUERY]
            items = await (
                drive.list_children(asked, drive_id)
                if limit is None
                else drive.list_children(asked, drive_id, limit - got)
            )
            got += len(items)
            for item in items:
                filed = (
                    asked
                    if len(asked) == 1
                    else [p for p in item.get("parents") or [] if p in asked]
                )
                for parent in filed:
                    children[parent].append(item)
    return children


async def tree(
    accessor: GDriveAccessor,
    path: PathSpec,
    entry: FileStat | None = None,
    limit: int | None = None,
    readable_views: bool = False,
) -> dict[str, FileStat] | None:
    """Every item under a folder, each as its folder's listing renders it,
    read a level at a time (``list_level``): a query per level and corpus
    where a walk sends a listing per folder.

    The folder's own children are its listing, so the mount root keeps
    its Shared Drives and a folder that is not there raises what a
    listing raises. Each item sits under the name its folder's listing
    gives it, so of two items with one name the newest keeps it and the
    other takes its id (``listed_rows``). None when that listing is short
    (Shared Drives it could not list), or when a level below it fails, so
    the walk lists what is there and reports, or skips, each folder on
    its own.
    None too once it holds more than ``limit`` items, which no level
    is paged past.

    Args:
        accessor (GDriveAccessor): backend accessor.
        path (PathSpec): the directory.
        entry (FileStat | None): what is at the directory.
        limit (int | None): the most entries a walk can still keep.
        readable_views (bool): include the same text and tab paths as readdir.
    """
    listed = await readdir(accessor, path, entry, readable_views)
    if isinstance(listed, DirListing):
        return None
    found: dict[str, FileStat] = {}
    level = _placed(found, "", listed, None)
    while level:
        if limit is not None and len(found) > limit:
            return None
        left = None if limit is None else limit - len(found) + 1
        try:
            children = await list_level(accessor, list(level.values()), left)
        except (OSError, aiohttp.ClientError, GoogleApiError) as exc:
            logger.debug(
                "drive tree of %s left to the walk: %s", path.virtual, exc
            )
            return None
        if left is not None and sum(map(len, children.values())) >= left:
            return None
        below: dict[str, tuple[str, str | None]] = {}
        for rel, (folder_id, drive_id) in level.items():
            rows = listed_rows(children[folder_id])
            if readable_views:
                add_views(rows)
            rows.sort(key=lambda row: row.name)
            below.update(_placed(found, rel, rows, drive_id))
        level = below
    if limit is not None and len(found) > limit:
        return None
    if readable_views:
        tabs = [
            (key, row)
            for key, row in found.items()
            if row.extra.get("drive_view") == "tabs"
        ]
        for key, row in tabs:
            try:
                children_rows = await tab_rows(accessor, row)
            except (OSError, aiohttp.ClientError, GoogleApiError) as exc:
                logger.debug("drive tabs of %s left to the walk: %s", key, exc)
                return None
            if limit is not None and len(found) + len(children_rows) > limit:
                return None
            _placed(found, key, children_rows, None)
    return found


def _placed(
    found: dict[str, FileStat],
    rel: str,
    rows: list[FileStat],
    drive_id: str | None,
) -> dict[str, tuple[str, str | None]]:
    """Put a folder's rows into a tree read, and answer the folders among
    them by path, each with its id and shared drive.

    Args:
        found (dict[str, FileStat]): the tree read so far.
        rel (str): the folder's path below the read's top, "" for the top.
        rows (list[FileStat]): the folder's rows, in listing order.
        drive_id (str | None): the folder's shared drive.
    """
    folders: dict[str, tuple[str, str | None]] = {}
    for row in rows:
        key = f"{rel}/{row.name}" if rel else row.name
        found[key] = row
        folders.pop(key, None)
        if (
            row.type is FileType.DIRECTORY
            and row.extra.get("drive_view") != "tabs"
        ):
            folders[key] = (
                str(row.extra["file_id"]),
                row.extra.get("drive_id") or drive_id,
            )
    return folders
