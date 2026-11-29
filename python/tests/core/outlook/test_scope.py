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

from mirage.core.outlook.scope import SEARCHABLE, detect_scope
from mirage.utils.path import glob_prefix_match


def test_a_top_level_folder():
    match = detect_scope("/Inbox")
    assert (match.kind, match.slots) == ("folder", {"folder": "Inbox"})


def test_a_child_folder_stores_the_deepest_name():
    match = detect_scope("/Inbox/Projects/Q3 Close")
    assert (match.kind, match.slots) == ("folder", {"folder": "Q3 Close"})


def test_a_date_below_a_folder_is_a_day():
    match = detect_scope("/Inbox/Projects/2026-01-06")
    assert (match.kind, match.slots["day"]) == ("day", "2026-01-06")


def test_a_child_folder_named_like_a_date_with_its_id_is_a_folder():
    # The listing appends the id to such a folder, so it never reads as a
    # day.
    assert detect_scope("/Inbox/2026-01-05__AAMk-1").kind == "folder"
    assert detect_scope("/Inbox/2026-01-05__AAMk-1/2026-01-02").kind == "day"


def test_a_message_keeps_an_id_that_holds_two_underscores():
    match = detect_scope(
        "/Inbox/2026-01-07/Invoice_4471__AAkALg__msg-0004=.outlook.json"
    )
    assert match.kind == "message"
    assert match.slots["message"] == "Invoice_4471"
    assert match.slots["message_id"] == "AAkALg__msg-0004="


def test_a_message_below_nested_folders():
    match = detect_scope("/Inbox/Projects/2026-01-06/K__id-1.outlook.json")
    assert (match.kind, match.slots["message_id"]) == ("message", "id-1")


def test_an_attachment_dir_and_its_file():
    assert (
        detect_scope("/Inbox/2026-01-05/Q2__AAkALg-1=").kind
        == "attachment_dir"
    )
    match = detect_scope("/Inbox/2026-01-05/Q2__AAkALg-1=/budget.csv")
    assert (match.kind, match.slots["message_id"]) == (
        "attachment",
        "AAkALg-1=",
    )


def test_a_dot_segment_is_invalid():
    assert detect_scope("/Inbox/.hidden").kind == "invalid"


def test_the_search_covers_messages_at_every_folder_depth():
    assert glob_prefix_match(
        "/Inbox/2026-01-05/a__1.outlook.json", SEARCHABLE[0]
    )
    deep = "/A/B/C/2026-01-05/a__1.outlook.json"
    assert any(glob_prefix_match(deep, g) for g in SEARCHABLE)
    attachment = "/Inbox/2026-01-05/a__1/budget.csv"
    assert not any(glob_prefix_match(attachment, g) for g in SEARCHABLE)
