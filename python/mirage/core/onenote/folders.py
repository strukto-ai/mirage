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

from mirage.accessor.onenote import OneNoteAccessor
from mirage.core.msgraph.client import graph_get, graph_list, id_segment
from mirage.core.msgraph.config import graph_api
from mirage.core.onenote.scope import detect_scope
from mirage.types import FileStat, FileType
from mirage.utils.sanitize import (
    NAME_MAX_BYTES,
    byte_length,
    path_safe_name,
    truncate_bytes,
)

OneNoteItem = dict[str, Any]

NOTEBOOK = "notebook"
SECTION_GROUP = "sectionGroup"
SECTION = "section"

# A notebook or a section group answered with the sections and section
# groups directly inside it, so listing one costs one request.
EXPAND = "sections,sectionGroups"


def onenote_root(accessor: OneNoteAccessor) -> str:
    """The Graph URL of the OneNote the mount reads.

    Args:
        accessor (OneNoteAccessor): the notebooks' owner.
    """
    root = graph_api(accessor.config)
    user = accessor.config.user_id
    owner = f"{root}/users/{id_segment(user)}" if user else f"{root}/me"
    return f"{owner}/onenote"


async def list_notebooks(accessor: OneNoteAccessor) -> list[OneNoteItem]:
    """Every notebook, each with the sections and section groups directly
    inside it.

    Args:
        accessor (OneNoteAccessor): the notebooks' owner.
    """
    return await graph_list(
        accessor, f"{onenote_root(accessor)}/notebooks", {"$expand": EXPAND}
    )


async def get_folder(
    accessor: OneNoteAccessor, kind: str, folder_id: str
) -> OneNoteItem:
    """A notebook or a section group, with the sections and section groups
    directly inside it.

    Args:
        accessor (OneNoteAccessor): the notebooks' owner.
        kind (str): ``NOTEBOOK`` or ``SECTION_GROUP``.
        folder_id (str): its id.
    """
    collection = "notebooks" if kind == NOTEBOOK else "sectionGroups"
    url = f"{onenote_root(accessor)}/{collection}/{id_segment(folder_id)}"
    return await graph_get(accessor, url, {"$expand": EXPAND})


def folder_name(item: OneNoteItem) -> str:
    """A notebook's, section group's or section's directory name: its
    display name, with ``/`` made safe, cut to NAME_MAX. One named like a
    page file would read as a page, so it takes its id after a ``__``,
    cut further to leave the id room.

    Args:
        item (dict[str, Any]): the item Graph answered.
    """
    safe = path_safe_name(str(item.get("displayName") or ""))
    name = truncate_bytes(safe, NAME_MAX_BYTES)
    if detect_scope(f"/folder/{name}").kind == "page":
        suffix = f"__{item['id']}"
        room = max(NAME_MAX_BYTES - byte_length(suffix), 0)
        return f"{truncate_bytes(name, room)}{suffix}"
    return name


def folder_rows(items: list[tuple[str, OneNoteItem]]) -> list[FileStat]:
    """Sibling folders' listed rows, in Graph's order, each carrying its
    kind and id. Two display names can make one directory name (a section
    and a section group may share one, and ``a/b`` and ``a∕b`` do once
    ``/`` is made safe), so a name already taken takes its item's id after
    a ``__``, again until the name is free, cut to keep it within NAME_MAX.

    Args:
        items (list[tuple[str, dict[str, Any]]]): each folder's kind and
            the item Graph answered.
    """
    rows: list[FileStat] = []
    taken: set[str] = set()
    for kind, item in items:
        modified = item.get("lastModifiedDateTime")
        row = FileStat(
            name=folder_name(item),
            type=FileType.DIRECTORY,
            modified=modified if isinstance(modified, str) else None,
            extra={"folder_id": str(item["id"]), "folder_kind": kind},
        )
        base, times = row.name, 0
        while row.name in taken:
            times += 1
            suffix = f"__{item['id']}" * times
            room = max(NAME_MAX_BYTES - byte_length(suffix), 0)
            row = replace(row, name=f"{truncate_bytes(base, room)}{suffix}")
        taken.add(row.name)
        rows.append(row)
    return rows


def children_rows(folder: OneNoteItem) -> list[FileStat]:
    """The rows of what a notebook or section group holds, as its expanded
    answer names them: its sections, then its section groups.

    Args:
        folder (dict[str, Any]): the notebook or section group Graph
            answered, expanded.
    """
    sections = folder.get("sections") or []
    groups = folder.get("sectionGroups") or []
    return folder_rows(
        [(SECTION, s) for s in sections] + [(SECTION_GROUP, g) for g in groups]
    )
