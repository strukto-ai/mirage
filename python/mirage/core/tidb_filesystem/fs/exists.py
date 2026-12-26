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
from mirage.core.tidb_filesystem.path import backend_path
from mirage.core.tidb_filesystem.transport import stat_entry
from mirage.types import PathSpec
from mirage.utils.path import norm


async def exists(client: TiDBFilesystemClient, path: PathSpec) -> bool:
    if norm(path.mount_path) == "/":
        return True
    try:
        await stat_entry(client, backend_path(client.config, path))
    except Exception as exc:
        if has_status(exc, 404):
            return False
        raise
    return True
