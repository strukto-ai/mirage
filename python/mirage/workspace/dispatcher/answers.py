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

from collections.abc import Mapping
from dataclasses import replace
from typing import Any

from mirage.rs.namespace import StatFields
from mirage.types import FileEntry, FileStat, FileType, PathSpec, Visibility
from mirage.utils.dates import epoch_to_iso
from mirage.utils.hidden import path_visible
from mirage.workspace.mount import MountEntry


async def sized(mount: MountEntry, path: PathSpec, row: Any) -> Any:
    """A stat row with the length the file cache holds, when the backend
    named none.

    An API mount cannot size a file without fetching it, so once a read
    kept its bytes, their length is the size, for every caller of the
    dispatcher (a command, ``ws.vfs``, FUSE, a runtime's ``os.stat``). The
    length alone, read without revalidating: it serves no content.

    Args:
        mount (MountEntry): the mount that answered the stat.
        path (PathSpec): the path it answered for.
        row (Any): the stat's answer.
    """
    manager = mount.cache_manager
    if (
        not isinstance(row, FileStat)
        or row.type is not FileType.FILE
        or row.size is not None
        or manager is None
    ):
        return row
    [size] = await manager.cached_sizes([path])
    return row if size is None else replace(row, size=size)


async def sized_tree(
    mount: MountEntry, path: PathSpec, tree: dict[str, FileStat]
) -> dict[str, FileStat]:
    """A subtree read with each row sized as ``sized`` sizes a stat, so
    a walk answered from it reads the sizes its stats would, in one ask of
    the file cache.

    Args:
        mount (MountEntry): the mount that answered the read.
        path (PathSpec): the directory it answered for.
        tree (dict[str, FileStat]): the answer, keyed below ``path``.
    """
    manager = mount.cache_manager
    unsized = [
        rel
        for rel, row in tree.items()
        if row.type is FileType.FILE and row.size is None
    ]
    if manager is None or not unsized:
        return tree
    base = path.virtual.rstrip("/")
    sizes = await manager.cached_sizes(
        [PathSpec.from_str_path(f"{base}/{rel}") for rel in unsized]
    )
    found = {
        rel: replace(tree[rel], size=size)
        for rel, size in zip(unsized, sizes, strict=True)
        if size is not None
    }
    return {rel: found.get(rel, row) for rel, row in tree.items()}


def visible_entries(
    entries: list[str], parent: str, vis: Visibility | None
) -> list[str]:
    """Drop listing entries the bound session hides.

    Entry shapes vary by backend (bare names, trailing-slash names,
    full paths), so each is keyed by its final segment against the
    listed directory, the same normalization ``merge_readdir`` dedups
    by.

    Args:
        entries (list[str]): the merged listing.
        parent (str): the directory that was listed, as a virtual path.
        vis (Visibility | None): the session's view.
    """
    if vis is None or vis.paths is None:
        return entries
    base = parent.rstrip("/")
    return [
        e
        for e in entries
        if path_visible(vis, f"{base}/{e.rstrip('/').rsplit('/', 1)[-1]}")
    ]


def visible_answer(
    name: str, vis: Visibility | None, path: PathSpec, result: Any
) -> Any:
    """A one-call read's answer without the entries the session hides.

    What the walk the read stands in for would see, since every call it
    makes reads a hidden path as absent: a ``read_tree`` answer keeps the
    visible entries keyed below ``path``, and ``files_containing`` keeps
    the visible files.

    Args:
        name (str): the op, one of ``HIDE_FILTERED_OPS``.
        vis (Visibility | None): the session's visibility.
        path (PathSpec): the directory the read answered for.
        result (Any): the backend's answer.
    """
    if name == "read_tree":
        base = path.virtual.rstrip("/")
        return {
            key: st
            for key, st in result.items()
            if path_visible(vis, f"{base}/{key}")
        }
    return [hit for hit in result if path_visible(vis, hit.virtual)]


def answer_paths(result: Any) -> list[str] | None:
    """The virtual path each item of a custom function's answer names,
    None when the answer is not a list of paths or of records with a
    ``path`` (an attribute, or a key of a mapping).

    Args:
        result (Any): the function's answer.
    """
    if not isinstance(result, (list, tuple)):
        return None
    named: list[str] = []
    for item in result:
        path: Any
        if isinstance(item, PathSpec):
            path = item
        elif isinstance(item, Mapping):
            path = item.get("path")
        else:
            path = getattr(item, "path", None)
        if not isinstance(path, PathSpec):
            return None
        named.append(path.virtual)
    return named


def patched(row: FileStat, fields: StatFields) -> FileStat:
    """``row`` with the fields the namespace sets on it, its modified time
    written as the stamp a row carries.

    Args:
        row (FileStat): the row.
        fields (StatFields): the namespace's fields.
    """
    modified = fields.get("modified")
    if modified is not None:
        fields["modified"] = epoch_to_iso(float(modified))
    return replace(row, **fields)


def without_content(entry: FileEntry) -> FileEntry:
    """A search hit's row without its bytes, once they are served or let go.

    Args:
        entry (FileEntry): the hit.
    """
    return FileEntry(entry.path, entry.stat)
