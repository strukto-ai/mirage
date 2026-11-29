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

from mirage.core.outlook.folders import (
    folder_name,
    folder_row,
    folder_rows,
    list_folders,
)
from mirage.types import FileType
from tests.fixtures.outlook_mailbox import (
    CHILD_FOLDERS,
    FOLDERS,
    INBOX,
    OutlookMailbox,
)


def test_a_folder_is_named_by_its_display_name():
    assert folder_name({"id": "f1", "displayName": "Sent Items"}, False) == (
        "Sent Items"
    )


def test_a_slash_in_a_name_is_made_safe():
    assert folder_name({"id": "f1", "displayName": "a/b"}, True) == "a∕b"


def test_a_sibling_whose_safe_name_is_taken_takes_its_id():
    rows = folder_rows(
        [
            {"id": "f1", "displayName": "a/b"},
            {"id": "f2", "displayName": "a∕b"},
            {"id": "f3", "displayName": "c"},
        ],
        False,
    )
    assert [(r.name, r.extra["folder_id"]) for r in rows] == [
        ("a∕b", "f1"),
        ("a∕b__f2", "f2"),
        ("c", "f3"),
    ]


def test_a_taken_long_folder_name_stays_within_name_max():
    longest = "b" * 255
    rows = folder_rows(
        [
            {"id": "f1", "displayName": longest},
            {"id": "f2", "displayName": longest},
        ],
        False,
    )
    assert [r.name for r in rows] == [longest, "b" * 251 + "__f2"]


def test_only_a_child_folder_named_like_a_date_takes_its_id():
    dated = {"id": "f1", "displayName": "2026-01-05"}
    assert folder_name(dated, False) == "2026-01-05"
    assert folder_name(dated, True) == "2026-01-05__f1"


def test_a_row_carries_the_id_and_child_count():
    row = folder_row(
        {"id": "f1", "displayName": "X", "childFolderCount": 3}, False
    )
    assert row.type is FileType.DIRECTORY
    assert row.extra == {"folder_id": "f1", "child_folders": 3}


@pytest.mark.asyncio
async def test_the_top_level_and_a_folder_children(mailbox: OutlookMailbox):
    accessor = mailbox.accessor()
    await mailbox.run.record_requests()
    top = await list_folders(accessor)
    children = await list_folders(accessor, INBOX)
    assert [f["displayName"] for f in top] == [
        "Inbox",
        "Sent Items",
        "Drafts",
        "Archive",
    ]
    assert [f["displayName"] for f in children] == ["Projects", "2026-01-05"]
    assert await mailbox.routes() == [f"GET {FOLDERS}", f"GET {CHILD_FOLDERS}"]
