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

import pytest

from mirage.core.msgraph.client import GraphError
from mirage.core.onenote.pages import (
    list_pages,
    page_content,
    page_filename,
    page_rows,
)
from mirage.types import FileType
from tests.fixtures.onenote_notebooks import (
    CONTENT,
    CONVENTIONS,
    PAGES,
    SCRATCH,
    STANDARDS,
    OneNoteNotebooks,
)


def test_a_page_file_names_its_title_and_id():
    assert page_filename("Build Conventions", "0-a!1-01") == (
        "Build_Conventions__0-a!1-01.html"
    )


def test_an_untitled_page_and_a_slash_in_a_title():
    assert page_filename("", "0-a!1-02") == "Untitled_Page__0-a!1-02.html"
    assert page_filename("Naming / Files", "0-a!1-03") == (
        "Naming_Files__0-a!1-03.html"
    )


def test_a_long_title_leaves_room_for_the_id():
    name = page_filename("年" * 200, "0-" + "a" * 150)
    assert len(name.encode()) <= 255
    assert name.endswith("__0-" + "a" * 150 + ".html")


def test_a_row_is_dated_when_last_modified_and_has_no_size():
    (row,) = page_rows(
        [
            {
                "id": "0-a!1-01",
                "title": "Naming",
                "lastModifiedDateTime": "2026-01-02T03:04:05Z",
            }
        ]
    )
    assert row.name == "Naming__0-a!1-01.html"
    assert row.type is FileType.FILE
    assert row.size is None
    assert row.modified == "2026-01-02T03:04:05Z"
    assert row.extra == {"page_id": "0-a!1-01"}


def test_a_page_with_no_title_or_time_is_untitled_and_undated():
    (row,) = page_rows([{"id": "0-b!1-02"}])
    assert row.name == "Untitled_Page__0-b!1-02.html"
    assert row.modified is None


@pytest.mark.asyncio
async def test_a_section_lists_every_page(notebooks: OneNoteNotebooks):
    accessor = notebooks.accessor()
    await notebooks.run.record_requests()
    pages = await list_pages(accessor, STANDARDS)
    assert sorted(p["title"] for p in pages) == [
        "Build Conventions",
        "Naming",
        "Naming / Files",
    ]
    assert set(pages[0]) == {
        "id",
        "title",
        "createdDateTime",
        "lastModifiedDateTime",
    }
    assert await list_pages(accessor, SCRATCH) == []
    assert await notebooks.routes() == [f"GET {PAGES}", f"GET {PAGES}"]


@pytest.mark.asyncio
async def test_a_section_past_one_answer_is_walked_by_skip(
    notebooks: OneNoteNotebooks,
):
    # 130 pages, each made before the last and edited after it, so the
    # oldest-first walk answers them in the reverse of Graph's default.
    await notebooks.run.execute(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n"
        " WHERE i < 130) INSERT INTO OneNotePage (tenant, id, sectionId,"
        " title, createdDateTime, lastModifiedDateTime, seq)"
        " SELECT s.tenant, printf('0-bulk!1-%03d', i), s.id,"
        " printf('Bulk %03d', i),"
        " printf('2025-01-01T00:%02d:%02dZ', (200 - i) / 60, (200 - i) % 60),"
        " printf('2026-01-01T00:%02d:%02dZ', i / 60, i % 60), 1000 + i"
        " FROM n, OneNoteSection s WHERE s.id = ?",
        SCRATCH,
    )
    await notebooks.run.record_requests()
    pages = await list_pages(notebooks.accessor(), SCRATCH)
    assert [p["title"] for p in pages] == [
        f"Bulk {i:03d}" for i in range(130, 0, -1)
    ]
    asked = await notebooks.run.params("GET", PAGES)
    assert [(p["$skip"], p["$top"], p["$orderby"]) for p in asked] == [
        ("0", "100", "createdDateTime"),
        ("100", "100", "createdDateTime"),
    ]


@pytest.mark.asyncio
async def test_a_page_reads_as_onenote_html(notebooks: OneNoteNotebooks):
    accessor = notebooks.accessor()
    await notebooks.run.record_requests()
    html = (await page_content(accessor, CONVENTIONS)).decode()
    assert "<title>Build Conventions</title>" in html
    assert '<meta name="created" content="2025-09-02T09:00:00.0000000" />' in (
        html
    )
    assert '<p data-tag="to-do">Review the scenario switch' in html
    assert await notebooks.routes() == [f"GET {CONTENT}"]


@pytest.mark.asyncio
async def test_a_page_graph_does_not_hold_is_an_error(
    notebooks: OneNoteNotebooks,
):
    with pytest.raises(GraphError) as caught:
        await page_content(notebooks.accessor(), "0-missing!1-99")
    assert caught.value.status == 404
    assert caught.value.code == "20102"
