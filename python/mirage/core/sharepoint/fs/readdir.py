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

from mirage.core.msgraph.drive import (
    batch_tree,
    directory_path,
    readdir_items,
    virtual_key,
)
from mirage.core.sharepoint.client import SharePointClient
from mirage.core.sharepoint.resolve import (
    drive_loc,
    list_drives,
    list_sites,
    resolve,
)
from mirage.types import DirListing, FileStat, FileType, PathSpec


def _folders(names: list[str]) -> list[FileStat]:
    """A namespace level (the sites, or one site's libraries) as rows.

    Args:
        names (list[str]): the level's entries.
    """
    return [
        FileStat(name=name, type=FileType.DIRECTORY) for name in sorted(names)
    ]


async def readdir(
    client: SharePointClient, path: PathSpec, limit: int | None = None
) -> list[FileStat] | DirListing:
    target = directory_path(path)
    resolved = await resolve(client, target)
    if resolved.level == "root":
        return _folders(await list_sites(client))
    if resolved.level == "site" and resolved.site_id is not None:
        return _folders(await list_drives(client, resolved.site_id))
    if resolved.drive_id is None:
        return []
    return await readdir_items(
        client,
        drive_loc(client.config, resolved, target.vfs_path),
        virtual_key(path),
        limit,
    )


async def read_tree(
    client: SharePointClient, path: PathSpec, limit: int | None = None
) -> dict[str, FileStat] | None:
    """Every item under a folder of a document library, each as its
    folder's listing renders it, from the folders' listings batched
    (``batch_tree``).

    None above the libraries and for a library that is not there: the
    sites and a site's libraries are walked, and the walk reads each
    library's tree on its own.

    Args:
        client (SharePointClient): backend client.
        path (PathSpec): the directory.
        limit (int | None): the most entries a walk can still keep.
    """
    resolved = await resolve(client, path)
    if resolved.level in ("root", "site") or resolved.drive_id is None:
        return None
    return await batch_tree(
        client,
        drive_loc(client.config, resolved, path.vfs_path),
        virtual_key(path),
        limit,
    )
