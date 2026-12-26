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
from mirage.core.tidb_filesystem.fs.dest import kinds_of, lookup_error
from mirage.core.tidb_filesystem.path import backend_path
from mirage.core.tidb_filesystem.transport import remove_tree
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.path import ancestors, norm


async def rm_recursive(client: TiDBFilesystemClient, path: PathSpec) -> None:
    """Remove a subtree with one recursive delete, which drive9 resumes
    when it answers 503 partway.

    Args:
        client (TiDBFilesystemClient): the file system's client.
        path (PathSpec): the subtree's root, or a file.
    """
    timer = start_op()
    try:
        await remove_tree(client, backend_path(client.config, path))
    except Exception as exc:
        if not has_status(exc, 404):
            raise
        key = norm(path.mount_path)
        kinds = await kinds_of(client, ancestors(key))
        raise lookup_error(kinds, path, key) from exc
    record("rm_r", path.virtual, "tidb_filesystem", 0, timer)
