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
from mirage.core.databricks_volume.errors import is_not_found
from mirage.core.databricks_volume.fs.rm import holds_child
from mirage.core.databricks_volume.fs.stat import stat
from mirage.core.databricks_volume.path import backend_path
from mirage.core.databricks_volume.transport import (
    delete_directory,
    list_directory_contents,
)
from mirage.errors.fs import enoent, enotdir, enotempty
from mirage.types import FileType, PathSpec


async def rmdir(
    client: DatabricksVolumeClient,
    path: PathSpec,
) -> None:
    file_stat = await stat(client, path)
    if file_stat.type != FileType.DIRECTORY:
        raise enotdir(path)
    remote_path = backend_path(client.config, path)
    try:
        entries = await list_directory_contents(client, remote_path)
    except Exception as exc:
        if is_not_found(exc):
            raise enoent(path) from exc
        raise
    if entries:
        raise enotempty(path)
    try:
        await delete_directory(client, remote_path)
    except Exception as exc:
        if is_not_found(exc):
            raise enoent(path) from exc
        # The Files API deletes only an empty directory, so a child written
        # after the listing refuses it.
        if await holds_child(client, remote_path):
            raise enotempty(path) from exc
        raise
