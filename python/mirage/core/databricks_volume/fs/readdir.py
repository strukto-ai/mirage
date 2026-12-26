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

from collections.abc import Awaitable, Callable
from functools import partial

from mirage.core.databricks_volume.client import DatabricksVolumeClient
from mirage.core.databricks_volume.errors import is_not_found
from mirage.core.databricks_volume.fs.stat import modified_to_iso
from mirage.core.databricks_volume.path import backend_path
from mirage.core.databricks_volume.transport import (
    get_directory_metadata,
    get_metadata,
    list_directory_contents,
)
from mirage.core.databricks_volume.types import FileMetadata
from mirage.errors.fs import listing_error
from mirage.types import DirListing, FileStat, FileType, PathSpec
from mirage.utils.filetype import content_type_for_path


async def _exists(
    client: DatabricksVolumeClient,
    probe: Callable[
        [DatabricksVolumeClient, str], Awaitable[FileMetadata | None]
    ],
    key: str,
) -> bool:
    try:
        await probe(client, backend_path(client.config, key))
    except Exception as exc:
        if is_not_found(exc):
            return False
        raise
    return True


async def readdir(
    client: DatabricksVolumeClient,
    path: PathSpec,
    limit: int | None = None,
) -> list[FileStat] | DirListing:
    """A folder's rows, as the Files API lists them; past a walk's
    ``limit`` the API is paged no further, and the listing is partial.

    Args:
        client (DatabricksVolumeClient): Databricks client.
        path (PathSpec): the folder, or a glob word in it.
        limit (int | None): the most entries a walk can still keep.

    Raises:
        FileNotFoundError: nothing is at the path.
        NotADirectoryError: the path, or a folder above it, is a file.
    """
    list_path = path.dir if path.pattern else path
    remote_path = backend_path(client.config, list_path)
    try:
        entries = await (
            list_directory_contents(client, remote_path)
            if limit is None
            else list_directory_contents(client, remote_path, limit)
        )
    except Exception as exc:
        # The Files API answers 404 for a missing path and for a path under
        # a file alike, so the errno comes from walking the ancestors: one
        # metadata request per component, on this failure path only.
        if is_not_found(exc):
            raise await listing_error(
                list_path,
                list_path.mount_path,
                partial(_exists, client, get_metadata),
                partial(_exists, client, get_directory_metadata),
            ) from exc
        raise
    rows: list[FileStat] = []
    for entry in sorted(entries, key=lambda item: item.path):
        name = entry.path.rstrip("/").rsplit("/", 1)[-1]
        if entry.is_directory:
            rows.append(FileStat(name=name, type=FileType.DIRECTORY))
            continue
        size = entry.file_size
        if size is None:
            # DirectoryEntry normally carries file_size; when the lister
            # omits it, one HEAD per affected file fills the gap so no row
            # carries an unknown size.
            metadata = await get_metadata(client, entry.path)
            size = metadata.content_length
        rows.append(
            FileStat(
                name=name,
                size=size,
                modified=modified_to_iso(entry.last_modified),
                type=FileType.FILE,
                content=content_type_for_path(name),
            )
        )
    if limit is not None and len(entries) >= limit:
        return DirListing(rows, partial=True)
    return rows
