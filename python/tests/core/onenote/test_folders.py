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

from mirage.accessor.onenote import OneNoteAccessor, OneNoteConfig
from mirage.core.onenote.folders import (
    NOTEBOOK,
    SECTION,
    SECTION_GROUP,
    children_rows,
    folder_name,
    folder_rows,
    get_folder,
    list_notebooks,
    onenote_root,
)
from mirage.types import FileType
from tests.fixtures.onenote_notebooks import (
    ARCHIVE,
    GROUP_ROUTE,
    NOTEBOOK_ROUTE,
    NOTEBOOKS,
    RESEARCH,
    USER_NOTEBOOKS,
    OneNoteNotebooks,
)


def test_the_root_is_the_signed_in_account_or_the_named_user():
    me = OneNoteAccessor(OneNoteConfig(access_token="t"))
    assert onenote_root(me) == "https://graph.microsoft.com/v1.0/me/onenote"
    guest = OneNoteAccessor(
        OneNoteConfig(access_token="t", user_id="ann#EXT#@contoso.com")
    )
    assert onenote_root(guest) == (
        "https://graph.microsoft.com/v1.0/users/ann%23EXT%23%40contoso.com"
        "/onenote"
    )


def test_a_folder_is_named_by_its_display_name_made_safe():
    assert folder_name({"id": "1-a", "displayName": "Q1 / Q2"}) == "Q1 ∕ Q2"


def test_a_folder_with_no_display_name_is_named_unknown():
    assert folder_name({"id": "1-x"}) == "unknown"


def test_a_folder_named_like_a_page_takes_its_id():
    item = {"id": "1-d", "displayName": "Drafts__v2.html"}
    assert folder_name(item) == "Drafts__v2.html__1-d"
    assert folder_name({"id": "1-e", "displayName": "notes.html"}) == (
        "notes.html"
    )


def test_a_long_name_is_cut_to_name_max_and_leaves_its_id_room():
    # A notebook name may hold 128 characters, 384 bytes of CJK.
    assert folder_name({"id": "1-l", "displayName": "界" * 128}) == "界" * 85
    folder_id = "1-" + "x" * 36
    shaped = {"id": folder_id, "displayName": "界" * 74 + "__x.html"}
    assert folder_name(shaped) == "界" * 71 + f"__{folder_id}"


def test_a_sibling_whose_name_is_taken_takes_its_id():
    rows = folder_rows(
        [
            (SECTION, {"id": "1-s", "displayName": "Meetings"}),
            (SECTION_GROUP, {"id": "1-g", "displayName": "Meetings"}),
            (SECTION, {"id": "1-t", "displayName": "a/b"}),
            (SECTION, {"id": "1-u", "displayName": "a∕b"}),
        ]
    )
    assert [(r.name, r.extra["folder_kind"]) for r in rows] == [
        ("Meetings", SECTION),
        ("Meetings__1-g", SECTION_GROUP),
        ("a∕b", SECTION),
        ("a∕b__1-u", SECTION),
    ]


def test_a_taken_long_name_stays_within_name_max():
    longest = "b" * 255
    rows = folder_rows(
        [
            (SECTION, {"id": "1-a", "displayName": longest}),
            (SECTION, {"id": "1-b", "displayName": longest}),
        ]
    )
    assert [r.name for r in rows] == [longest, "b" * 250 + "__1-b"]


def test_a_row_carries_its_kind_id_and_modified_time():
    (row,) = folder_rows(
        [
            (
                NOTEBOOK,
                {
                    "id": "1-n",
                    "displayName": "Desk",
                    "lastModifiedDateTime": "2026-01-02T03:04:05Z",
                },
            )
        ]
    )
    assert row.type is FileType.DIRECTORY
    assert row.modified == "2026-01-02T03:04:05Z"
    assert row.extra == {"folder_id": "1-n", "folder_kind": NOTEBOOK}


def test_a_folder_lists_its_sections_before_its_groups():
    rows = children_rows(
        {
            "sectionGroups": [{"id": "1-g", "displayName": "Archive"}],
            "sections": [{"id": "1-s", "displayName": "Standards"}],
        }
    )
    assert [(r.name, r.extra["folder_kind"]) for r in rows] == [
        ("Standards", SECTION),
        ("Archive", SECTION_GROUP),
    ]
    assert children_rows({"id": "1-n"}) == []


@pytest.mark.asyncio
async def test_notebooks_come_with_what_they_hold(notebooks: OneNoteNotebooks):
    accessor = notebooks.accessor()
    await notebooks.run.record_requests()
    listed = await list_notebooks(accessor)
    assert [n["displayName"] for n in listed] == [
        "Research Desk",
        "Project Falcon",
        "Personal",
    ]
    research = listed[0]
    assert [s["displayName"] for s in research["sections"]] == [
        "Standards",
        "Meetings",
    ]
    assert [g["displayName"] for g in research["sectionGroups"]] == [
        "Archive",
        "Meetings",
    ]
    assert listed[2]["sections"] == []
    assert await notebooks.routes() == [f"GET {NOTEBOOKS}"]


@pytest.mark.asyncio
async def test_a_notebook_and_a_group_come_expanded(
    notebooks: OneNoteNotebooks,
):
    accessor = notebooks.accessor()
    await notebooks.run.record_requests()
    research = await get_folder(accessor, NOTEBOOK, RESEARCH)
    archive = await get_folder(accessor, SECTION_GROUP, ARCHIVE)
    assert [s["displayName"] for s in research["sections"]] == [
        "Standards",
        "Meetings",
    ]
    assert [s["displayName"] for s in archive["sections"]] == ["2025"]
    assert [g["displayName"] for g in archive["sectionGroups"]] == ["Q4"]
    assert await notebooks.routes() == [
        f"GET {NOTEBOOK_ROUTE}",
        f"GET {GROUP_ROUTE}",
    ]


@pytest.mark.asyncio
async def test_a_named_user_is_read_under_users(notebooks: OneNoteNotebooks):
    accessor = notebooks.accessor(user_id="onenote@contoso.com")
    await notebooks.run.record_requests()
    listed = await list_notebooks(accessor)
    assert len(listed) == 3
    assert listed[0]["self"].endswith(
        f"/users/onenote@contoso.com/onenote/notebooks/{RESEARCH}"
    )
    assert await notebooks.routes() == [f"GET {USER_NOTEBOOKS}"]
