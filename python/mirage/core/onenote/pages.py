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

from typing import Any

from mirage.accessor.onenote import OneNoteAccessor
from mirage.core.msgraph.client import graph_get_bytes, graph_list, id_segment
from mirage.core.onenote.folders import onenote_root
from mirage.types import FileStat, FileType
from mirage.utils.sanitize import NAME_MAX_BYTES, byte_length, sanitize_label

OneNotePage = dict[str, Any]

PAGE_FIELDS = "id,title,createdDateTime,lastModifiedDateTime"
# The most pages Graph answers in one page of a section's listing.
PAGE_TOP = 100

TITLE_MAX = 80
PAGE_SUFFIX = ".html"


async def list_pages(
    accessor: OneNoteAccessor, section_id: str
) -> list[OneNotePage]:
    """Every page of a section, subpages included, as Graph lists them.

    Args:
        accessor (OneNoteAccessor): the notebooks' owner.
        section_id (str): the section's id.
    """
    url = f"{onenote_root(accessor)}/sections/{id_segment(section_id)}/pages"
    return await graph_list(
        accessor, url, {"$select": PAGE_FIELDS, "$top": PAGE_TOP}
    )


async def page_content(accessor: OneNoteAccessor, page_id: str) -> bytes:
    """A page's content, the HTML OneNote answers for it.

    Args:
        accessor (OneNoteAccessor): the notebooks' owner.
        page_id (str): the page's id.
    """
    url = f"{onenote_root(accessor)}/pages/{id_segment(page_id)}/content"
    return await graph_get_bytes(accessor, url)


def page_filename(title: str, page_id: str) -> str:
    """Name a page file, its title cut to what the id and suffix leave of
    NAME_MAX.

    Args:
        title (str): the page's title.
        page_id (str): the Graph page id the name embeds.
    """
    fixed = len("__") + byte_length(page_id) + len(PAGE_SUFFIX)
    trimmed = sanitize_label(
        title,
        fallback="Untitled_Page",
        max_len=TITLE_MAX,
        max_bytes=NAME_MAX_BYTES - fixed,
    )
    return f"{trimmed}__{page_id}{PAGE_SUFFIX}"


def page_rows(pages: list[OneNotePage]) -> list[FileStat]:
    """A section's pages as listed rows, dated when last modified. A
    page's content is fetched only when it is read, so a row carries no
    size.

    Args:
        pages (list[dict[str, Any]]): the pages Graph answered.
    """
    rows: list[FileStat] = []
    for page in pages:
        page_id = str(page["id"])
        modified = page.get("lastModifiedDateTime")
        rows.append(
            FileStat(
                name=page_filename(str(page.get("title") or ""), page_id),
                type=FileType.FILE,
                modified=modified if isinstance(modified, str) else None,
                extra={"page_id": page_id},
            )
        )
    return rows
