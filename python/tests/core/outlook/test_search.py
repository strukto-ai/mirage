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

from mirage.core.outlook.search import files_containing
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from tests.fixtures.outlook_mailbox import (
    MESSAGE,
    MESSAGES,
    OutlookMailbox,
)


def spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, "/outlook"), virtual=path, directory=path
    )


@pytest.mark.asyncio
async def test_the_search_answers_from_the_listing(mailbox: OutlookMailbox):
    await mailbox.run.record_requests()
    found = await files_containing(
        mailbox.accessor(), "BUDGET", [spec("/outlook")]
    )
    assert found is not None
    assert sorted(p.virtual for p in found) == [
        "/outlook/Inbox/2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=.outlook.json",
        "/outlook/Inbox/2026-01-05/Standup_notes__AAkALg-msg-0002=.outlook.json",
        "/outlook/Inbox/Projects/2026-01-06/Kickoff_agenda__AAkALg-msg-0005=.outlook.json",
    ]
    routes = await mailbox.routes()
    assert f"GET {MESSAGE}" not in routes
    assert f"GET {MESSAGES}" in routes


@pytest.mark.asyncio
async def test_the_search_walks_below_a_nested_folder(mailbox: OutlookMailbox):
    found = await files_containing(
        mailbox.accessor(), "accruals", [spec("/outlook/Inbox/Projects")]
    )
    assert found is not None
    assert [p.virtual for p in found] == [
        "/outlook/Inbox/Projects/Q3 Close/2026-01-08/"
        "Close_checklist__AAkALg-msg-0006=.outlook.json"
    ]


@pytest.mark.asyncio
async def test_the_search_walks_a_day_the_window_does_not_list(
    mailbox: OutlookMailbox,
):
    # Two messages fill the window with 2026-01-07; 2026-01-05 is still a
    # day, as stat answers, and its messages are searched.
    found = await files_containing(
        mailbox.accessor(max_messages=2),
        "budget",
        [spec("/outlook/Inbox/2026-01-05")],
    )
    assert found is not None
    assert sorted(p.virtual for p in found) == [
        "/outlook/Inbox/2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=.outlook.json",
        "/outlook/Inbox/2026-01-05/Standup_notes__AAkALg-msg-0002=.outlook.json",
    ]


@pytest.mark.asyncio
async def test_a_folder_that_is_not_there_reads_every_file(
    mailbox: OutlookMailbox,
):
    found = await files_containing(
        mailbox.accessor(), "budget", [spec("/outlook/Nowhere")]
    )
    assert found is None


@pytest.mark.asyncio
async def test_a_day_under_a_folder_that_is_not_there_reads_every_file(
    mailbox: OutlookMailbox,
):
    found = await files_containing(
        mailbox.accessor(),
        "budget",
        [spec("/outlook/Inbox/Nowhere/2026-01-05")],
    )
    assert found is None


@pytest.mark.asyncio
async def test_the_search_asks_no_day_its_folder_listing_seeded(
    mailbox: OutlookMailbox,
):
    await mailbox.run.record_requests()
    found = await files_containing(
        mailbox.accessor(), "budget", [spec("/outlook/Inbox")]
    )
    assert found is not None
    asked = await mailbox.run.params("GET", MESSAGES)
    assert asked != []
    assert not any("$filter" in a for a in asked)


@pytest.mark.asyncio
async def test_a_text_that_is_not_ascii_reads_every_file(
    mailbox: OutlookMailbox,
):
    assert (
        await files_containing(mailbox.accessor(), "年度", [spec("/outlook")])
        is None
    )


@pytest.mark.asyncio
async def test_a_listing_that_kept_no_text_reads_every_file(
    mailbox: OutlookMailbox,
):
    found = await files_containing(
        mailbox.accessor(False), "budget", [spec("/outlook/Archive")]
    )
    assert found is None
