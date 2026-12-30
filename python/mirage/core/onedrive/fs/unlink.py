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

from mirage.core.msgraph.client import graph_delete
from mirage.core.msgraph.errors import GraphError
from mirage.core.msgraph.paths import check_item
from mirage.core.onedrive.client import OneDriveClient
from mirage.core.onedrive.transport import drive_loc, item_url
from mirage.errors.fs import enoent
from mirage.types import PathSpec


async def unlink(client: OneDriveClient, path: PathSpec) -> None:
    await check_item(
        client, drive_loc(client.config, path.vfs_path), path.virtual
    )
    try:
        await graph_delete(client, item_url(client.config, path.vfs_path))
    except GraphError as exc:
        if exc.status == 404:
            raise enoent(path)
        raise
