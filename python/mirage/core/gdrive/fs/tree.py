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

from mirage.core.gdrive.client import GDriveClient
from mirage.core.gdrive.constants import PARENTS_PER_QUERY
from mirage.core.google.types import DriveFile


async def list_level(
    client: GDriveClient,
    folders: list[tuple[str, str | None]],
    limit: int | None = None,
) -> dict[str, list[DriveFile]]:
    """The children of each folder of one level of a walk, by folder id.

    One query asks for the children of up to ``PARENTS_PER_QUERY``
    folders of one corpus, where a walk lists each folder on its own, and
    each child is filed under every folder asked about that its
    ``parents`` name. A folder asked about alone takes every child, so
    ``root``, the alias Drive names My Drive by, lists too. Once
    ``limit`` items are in hand no page or query more is asked, so the
    level is then short.

    Args:
        client (GDriveClient): backend client.
        folders (list[tuple[str, str | None]]): each folder's id and its
            shared drive.
        limit (int | None): the most items worth fetching.
    """
    corpora: dict[str | None, list[str]] = {}
    children: dict[str, list[DriveFile]] = {}
    for folder_id, drive_id in folders:
        corpora.setdefault(drive_id, []).append(folder_id)
        children[folder_id] = []
    drive = client.drive
    got = 0
    for drive_id, ids in corpora.items():
        for start in range(0, len(ids), PARENTS_PER_QUERY):
            if limit is not None and got >= limit:
                return children
            asked = ids[start : start + PARENTS_PER_QUERY]
            items = await (
                drive.list_children(asked, drive_id)
                if limit is None
                else drive.list_children(asked, drive_id, limit - got)
            )
            got += len(items)
            for item in items:
                filed = (
                    asked
                    if len(asked) == 1
                    else [p for p in item.get("parents") or [] if p in asked]
                )
                for parent in filed:
                    children[parent].append(item)
    return children
