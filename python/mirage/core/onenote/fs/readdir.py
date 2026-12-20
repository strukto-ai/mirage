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

from mirage.accessor.onenote import OneNoteAccessor
from mirage.core.hierarchy.fs.readdir import Listed, make_readdir
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.onenote.folders import (
    NOTEBOOK,
    SECTION,
    children_rows,
    folder_rows,
    get_folder,
    list_notebooks,
)
from mirage.core.onenote.pages import list_pages, page_rows
from mirage.core.onenote.scope import detect_scope
from mirage.types import DirListing, FileStat


async def _list_root(accessor: OneNoteAccessor, match: ScopeMatch) -> Listed:
    # The notebooks come expanded, so each notebook's own listing is
    # seeded and entering one costs no request.
    notebooks = await list_notebooks(accessor)
    rows = folder_rows([(NOTEBOOK, notebook) for notebook in notebooks])
    return DirListing(
        entries=rows,
        seeds={
            row.name: children_rows(notebook)
            for row, notebook in zip(rows, notebooks)
        },
    )


async def _list_folder(
    accessor: OneNoteAccessor, match: ScopeMatch, own: FileStat
) -> Listed:
    kind = str(own.extra["folder_kind"])
    folder_id = str(own.extra["folder_id"])
    if kind == SECTION:
        return page_rows(await list_pages(accessor, folder_id))
    return children_rows(await get_folder(accessor, kind, folder_id))


readdir = make_readdir(
    detect_scope,
    listers={"root": _list_root},
    entry_listers={"folder": _list_folder},
)
