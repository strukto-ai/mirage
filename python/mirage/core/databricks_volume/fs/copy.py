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

from mirage.core.databricks_volume.client import DatabricksVolumeClient
from mirage.core.databricks_volume.fs.read import read
from mirage.core.databricks_volume.fs.stat import stat
from mirage.core.databricks_volume.fs.write import write
from mirage.core.databricks_volume.path import backend_path
from mirage.core.databricks_volume.transport import (
    create_directory,
    download,
    list_directory_contents,
    upload,
)
from mirage.core.databricks_volume.types import DirectoryEntry
from mirage.errors.fs import eisdir
from mirage.types import FileType, PathSpec


async def copy_tree(
    client: DatabricksVolumeClient,
    remote_src: str,
    remote_dst: str,
    copied: dict[str, DirectoryEntry] | None = None,
) -> None:
    """Copy a directory tree file by file.

    Args:
        client (DatabricksVolumeClient): the volume's client.
        remote_src (str): the source directory's backend path.
        remote_dst (str): the destination directory's backend path.
        copied (dict[str, DirectoryEntry] | None): filled with each source
            entry copied, by backend path, as its listing showed it, for a
            move to delete only an entry still as it was.
    """
    await create_directory(client, remote_dst)
    for entry in await list_directory_contents(client, remote_src):
        name = entry.path.rstrip("/").rsplit("/", 1)[-1]
        child_dst = remote_dst.rstrip("/") + "/" + name
        if entry.is_directory:
            await copy_tree(client, entry.path, child_dst, copied)
        else:
            await upload(
                client,
                child_dst,
                await download(client, entry.path),
                overwrite=True,
            )
        if copied is not None:
            copied[entry.path] = entry


async def copy(
    client: DatabricksVolumeClient,
    src: PathSpec,
    dst: PathSpec,
    recursive: bool = False,
) -> None:
    src_stat = await stat(client, src)
    # Same-path guard runs after stat (and the non-recursive directory check)
    # so a missing source or `cp` of a directory still raises.
    same_path = backend_path(client.config, src) == backend_path(
        client.config, dst
    )
    if src_stat.type == FileType.DIRECTORY:
        if not recursive:
            raise eisdir(src.virtual)
        if same_path:
            return
        remote_src = backend_path(client.config, src)
        remote_dst = backend_path(client.config, dst)
        if remote_dst.startswith(remote_src + "/"):
            # Copying a directory into its own subtree creates the destination
            # inside the source, so the walk would descend into the fresh copy
            # forever. Refuse before any create_directory/upload.
            raise ValueError(
                f"cannot copy a directory, '{src.virtual}', "
                f"into itself, '{dst.virtual}'"
            )
        await copy_tree(client, remote_src, remote_dst)
        return
    if same_path:
        # Copying a file onto itself would re-upload it; skip.
        return
    data = await read(client, src)
    await write(client, dst, data)
