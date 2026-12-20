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


from collections import defaultdict

from mirage.accessor.github import GitHubAccessor
from mirage.core.api.errors import ApiError
from mirage.core.github.constants import DEFER_STATUSES
from mirage.core.github.fs.stat import row_of
from mirage.core.github.repo import ensure_ref
from mirage.core.github.tree import (
    fetch_dir_tree,
    fetch_head,
    refresh_tree,
)
from mirage.core.github.tree_entry import TreeEntry
from mirage.core.hierarchy.fs.readdir import tree_listing
from mirage.errors.fs import enoent, enotdir
from mirage.types import DirListing, FileStat, FileType, PathSpec


async def readdir(
    accessor: GitHubAccessor,
    path: PathSpec,
    entry: FileStat | None = None,
) -> DirListing:
    """A folder's listing, with every folder below it as seeds.

    One recursive tree answers the whole repository at the head it names,
    so the listing carries that head as its version. A tree GitHub
    truncated names only some paths; the folder is then read from its own
    tree, asked by its path at the ref so it is as current as the request
    (a sha from an older parent listing is not), and once a mount has seen
    its tree truncated it asks no recursive tree again. GitHub answers a
    repository the token can no longer read as it answers a missing path,
    so a folder is missing only while the ref itself still resolves.

    Args:
        accessor (GitHubAccessor): backend handle.
        path (PathSpec): the folder, or a glob word in it.
        entry (FileStat | None): the folder's row, as its parent lists it.

    Raises:
        NotADirectoryError: a file is at the path.
        FileNotFoundError: nothing is.
    """
    rel = (path.dir if path.pattern else path).mount_path.strip("/")
    if not (accessor.tree_loaded and accessor.truncated):
        fetched = await refresh_tree(accessor)
        if fetched is not None:
            tree, version = fetched
            listing = tree_listing(tree_rows(tree), rel, version)
            if listing is not None:
                return listing
            if rel in tree:
                raise enotdir(path.virtual)
            raise enoent(path.virtual)
    ref = await ensure_ref(accessor)
    if rel and entry is None:
        raise enoent(path.virtual)
    if entry is not None and entry.type is not FileType.DIRECTORY:
        raise enotdir(path.virtual)
    try:
        rows = await fetch_dir_tree(
            accessor.account,
            accessor.owner,
            accessor.repo,
            f"{ref}:{rel}" if rel else ref,
        )
    except ApiError as exc:
        if not rel or exc.status not in DEFER_STATUSES:
            raise
        await fetch_head(
            accessor.account,
            accessor.owner,
            accessor.repo,
            ref,
        )
        raise enoent(path.virtual) from exc
    return DirListing(entries=[row_of(row, row.path) for row in rows])


async def read_tree(
    accessor: GitHubAccessor, path: PathSpec
) -> dict[str, FileStat] | None:
    """Every entry under a directory of the repository, each as its row,
    from one recursive tree. None when GitHub truncates that tree, which
    then names only some paths, or when ``path`` is no directory in it,
    so the walk's readdir and stat report what is there.

    Args:
        accessor (GitHubAccessor): backend handle.
        path (PathSpec): the directory.
    """
    if accessor.tree_loaded and accessor.truncated:
        return None
    fetched = await refresh_tree(accessor)
    if fetched is None:
        return None
    whole, _ = fetched
    base = path.mount_path.strip("/")
    if base and getattr(whole.get(base), "type", None) != "tree":
        return None
    lead = base + "/" if base else ""
    return {
        key[len(lead) :]: row_of(entry, key.rsplit("/", 1)[-1])
        for key, entry in whole.items()
        if key.startswith(lead) and key != base
    }


def tree_rows(tree: dict[str, TreeEntry]) -> dict[str, list[FileStat]]:
    """Each folder's rows, keyed by its repo-relative path ("" the root).

    The repository root always has a listing, even when the tree is
    empty, so an empty repository lists as empty rather than missing.

    Args:
        tree (dict[str, TreeEntry]): the recursive tree, keyed by
            repo-relative path.
    """
    folders: dict[str, list[FileStat]] = defaultdict(list)
    folders[""] = []
    for path, entry in tree.items():
        if entry.type == "tree":
            folders.setdefault(path, [])
        parent, _, name = path.rpartition("/")
        folders[parent].append(row_of(entry, name))
    for rows in folders.values():
        rows.sort(key=lambda row: row.name)
    return dict(folders)
