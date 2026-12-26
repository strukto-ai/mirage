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

from mirage.core.tidb_filesystem.client import TiDBFilesystemClient
from mirage.core.tidb_filesystem.errors import has_status
from mirage.core.tidb_filesystem.fs.dest import check_mkdir_target, kinds_of
from mirage.core.tidb_filesystem.path import backend_path
from mirage.core.tidb_filesystem.transport import make_directory
from mirage.errors.fs import eexist
from mirage.types import PathSpec
from mirage.utils.path import ancestors, norm


async def mkdir(
    client: TiDBFilesystemClient,
    path: PathSpec,
    parents: bool = False,
) -> None:
    """Make a directory; drive9 makes any missing parent with it, which
    plain ``mkdir`` refuses before it asks.

    Args:
        client (TiDBFilesystemClient): the file system's client.
        path (PathSpec): the directory.
        parents (bool): make missing parents too, as ``mkdir -p``.

    Raises:
        FileExistsError: something is at the path.
        FileNotFoundError: a parent is missing and ``parents`` is False.
        NotADirectoryError: a component above the path is a file.
    """
    key = norm(path.mount_path)
    kinds = await kinds_of(client, [*ancestors(key), key])
    if check_mkdir_target(kinds, path, key, parents):
        return
    try:
        await make_directory(client, backend_path(client.config, path))
    except Exception as exc:
        if has_status(exc, 409):
            raise eexist(path) from exc
        raise
