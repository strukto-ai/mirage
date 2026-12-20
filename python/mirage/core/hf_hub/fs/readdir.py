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

from mirage.accessor.hf_hub import HfHubAccessor
from mirage.core.hf_hub.fs.stat import row_of
from mirage.core.hf_hub.lookup import refusals_denied
from mirage.core.hf_hub.repo import head_commit, mount_version
from mirage.core.hf_hub.tree import fetch_repo_tree
from mirage.core.hf_hub.tree_entry import TreeEntry
from mirage.core.hierarchy.fs.readdir import tree_listing
from mirage.errors.fs import enoent, enotdir
from mirage.types import DirListing, FileStat, FileType, PathSpec


async def readdir(accessor: HfHubAccessor, path_spec: PathSpec) -> DirListing:
    """A folder's listing, with every folder below it as seeds.

    One paged walk answers the whole repository, at the commit the
    revision's head names: the head first, and the tree walked at that
    commit, so the version the listing carries is the one its rows are
    at, never a later one a commit landing between the two requests
    would give. A Hub that names no head walks the branch and versions
    nothing.

    Args:
        accessor (HfHubAccessor): backend handle.
        path_spec (PathSpec): the folder, or a glob word in it.

    Raises:
        FileNotFoundError: nothing is at the path.
        NotADirectoryError: the path, or a folder above it, is a file.
        PermissionError: the Hub declined to show the repository.
    """
    rel = (path_spec.dir if path_spec.pattern else path_spec).mount_path
    with refusals_denied(path_spec):
        head = await head_commit(accessor) or None
        tree = await fetch_repo_tree(accessor, head)
    key = rel.strip("/")
    listing = tree_listing(
        tree_rows(tree), key, mount_version(head, accessor.key_prefix)
    )
    if listing is not None:
        return listing
    parts = key.split("/")
    for depth in range(len(parts), 0, -1):
        found = tree.get("/".join(parts[:depth]))
        if found is not None and not found.is_dir:
            raise enotdir(path_spec.virtual)
    raise enoent(path_spec.virtual)


def tree_rows(tree: dict[str, TreeEntry]) -> dict[str, list[FileStat]]:
    """Each folder's rows, keyed by its mount-relative path ("" the root).

    The mount root always has a listing, even when the tree is empty, so
    an empty repository lists as empty rather than missing. A tree row
    names its parent folders implicitly, and a page boundary can deliver
    a child before its parent's own row, so every folder above a path
    gets a listing and a row in its parent; the folder's own row, when
    the tree has one, takes that place.

    Args:
        tree (dict[str, TreeEntry]): the recursive tree, keyed by
            mount-relative path.
    """
    folders: dict[str, dict[str, FileStat]] = {"": {}}
    for path, entry in tree.items():
        parent, _, name = path.rpartition("/")
        folders.setdefault(parent, {})[name] = row_of(entry, name)
        if entry.is_dir:
            folders.setdefault(path, {})
        while parent:
            above, _, folder = parent.rpartition("/")
            rows = folders.setdefault(above, {})
            if folder not in rows:
                rows[folder] = FileStat(name=folder, type=FileType.DIRECTORY)
            parent = above
    return {
        folder: sorted(rows.values(), key=lambda row: row.name)
        for folder, rows in folders.items()
    }
