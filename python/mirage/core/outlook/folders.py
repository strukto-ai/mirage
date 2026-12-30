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

from dataclasses import replace
from typing import Any

from mirage.core.hierarchy.codec import iso_date_shaped
from mirage.core.msgraph.client import graph_list, id_segment
from mirage.core.outlook.client import OutlookClient
from mirage.core.outlook.messages import HEADERS, mailbox
from mirage.types import FileStat, FileType
from mirage.utils.constants import NAME_MAX_BYTES
from mirage.utils.sanitize import byte_length, path_safe_name, truncate_bytes

MailFolder = dict[str, Any]

FOLDER_FIELDS = "id,displayName,childFolderCount"
FOLDER_PAGE = 100


async def list_folders(
    client: OutlookClient, parent_id: str | None = None
) -> list[MailFolder]:
    """The mailbox's top-level folders, or one folder's child folders.

    Args:
        client (OutlookClient): the mailbox.
        parent_id (str | None): the folder whose children are asked for;
            None for the top level.
    """
    base = f"{mailbox(client)}/mailFolders"
    url = (
        base
        if parent_id is None
        else f"{base}/{id_segment(parent_id)}/childFolders"
    )
    return await graph_list(
        client,
        url,
        {"$select": FOLDER_FIELDS, "$top": FOLDER_PAGE},
        headers=HEADERS,
    )


def folder_name(folder: MailFolder, nested: bool) -> str:
    """A folder's directory name: its display name, with ``/`` made safe.

    A child folder shares its directory with the folder's day
    directories, so one whose name reads as a date takes its id after a
    ``__`` and the date always names the day.

    Args:
        folder (dict[str, Any]): the folder Graph answered.
        nested (bool): whether it is a child folder.
    """
    name = path_safe_name(str(folder.get("displayName") or ""))
    if nested and iso_date_shaped(name):
        return f"{name}__{folder['id']}"
    return name


def folder_row(folder: MailFolder, nested: bool) -> FileStat:
    """A folder's listed row, carrying its id and child folder count.

    Args:
        folder (dict[str, Any]): the folder Graph answered.
        nested (bool): whether it is a child folder.
    """
    return FileStat(
        name=folder_name(folder, nested),
        type=FileType.DIRECTORY,
        extra={
            "folder_id": str(folder["id"]),
            "child_folders": int(folder.get("childFolderCount") or 0),
        },
    )


def folder_rows(folders: list[MailFolder], nested: bool) -> list[FileStat]:
    """Sibling folders' listed rows, in Graph's order. Two display names
    can make one directory name (``a/b`` and ``a∕b`` once ``/`` is made
    safe), so a name already taken takes its folder's id after a ``__``,
    as a child folder named like a date does, cut to keep it within
    NAME_MAX.

    Args:
        folders (list[dict[str, Any]]): the folders Graph answered.
        nested (bool): whether they are child folders.
    """
    rows: list[FileStat] = []
    taken: set[str] = set()
    for folder in folders:
        row = folder_row(folder, nested)
        base, times = row.name, 0
        while row.name in taken:
            times += 1
            suffix = f"__{folder['id']}" * times
            room = max(NAME_MAX_BYTES - byte_length(suffix), 0)
            row = replace(row, name=f"{truncate_bytes(base, room)}{suffix}")
        taken.add(row.name)
        rows.append(row)
    return rows
