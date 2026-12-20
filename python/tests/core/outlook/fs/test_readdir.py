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

from mirage.core.outlook import messages as outlook_messages
from mirage.core.outlook.fs.readdir import (
    attachment_rows,
    message_filename,
    readdir,
)
from mirage.types import DirListing, FileStat, FileType, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.outlook import OutlookVFS
from tests.fixtures.mounted import mounted
from tests.fixtures.outlook_mailbox import (
    ARCHIVE,
    CHILD_FOLDERS,
    FOLDERS,
    INBOX,
    MESSAGES,
    OutlookMailbox,
)


def spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, "/outlook"), virtual=path, directory=path
    )


def folder(folder_id: str, children: int = 0) -> FileStat:
    return FileStat(
        name="x",
        type=FileType.DIRECTORY,
        extra={"folder_id": folder_id, "child_folders": children},
    )


def test_a_message_file_names_its_subject_and_id():
    assert message_filename("Q2 Budget Review", "AAk-1=") == (
        "Q2_Budget_Review__AAk-1=.outlook.json"
    )


def test_a_long_subject_leaves_room_for_the_id():
    name = message_filename("年" * 200, "A" * 150)
    assert len(name.encode()) <= 255
    assert name.endswith("__" + "A" * 150 + ".outlook.json")


def test_a_numbered_attachment_name_never_takes_a_listed_one():
    rows = attachment_rows(
        [
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "id": i,
                "name": n,
            }
            for i, n in (
                ("a1", "report.txt"),
                ("a2", "report__3.txt"),
                ("a3", "report.txt"),
            )
        ]
    )
    assert [r.name for r in rows] == [
        "report.txt",
        "report__3.txt",
        "report__3__3.txt",
    ]


def test_a_numbered_attachment_name_stays_within_name_max():
    longest = "a" * 251 + ".txt"
    rows = attachment_rows(
        [
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "id": i,
                "name": longest,
            }
            for i in ("a1", "a2")
        ]
    )
    assert [r.name for r in rows] == [longest, "a" * 248 + "__2.txt"]
    assert len(rows[1].name.encode()) == 255


def test_attachment_rows_take_file_attachments_and_no_size():
    rows = attachment_rows(
        [
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "id": "a1",
                "name": "scan.txt",
                "size": 400,
            },
            {
                "@odata.type": "#microsoft.graph.itemAttachment",
                "id": "a2",
                "name": "Forwarded",
            },
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "id": "a3",
                "name": "scan.txt",
            },
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "id": "a4",
                "name": "README",
            },
            {
                "@odata.type": "#microsoft.graph.fileAttachment",
                "id": "a5",
                "name": "README",
            },
        ]
    )
    assert [(r.name, r.extra["attachment_id"], r.size) for r in rows] == [
        ("scan.txt", "a1", None),
        ("scan__3.txt", "a3", None),
        ("README", "a4", None),
        ("README__5", "a5", None),
    ]


@pytest.mark.asyncio
async def test_the_root_lists_the_top_level_folders(mailbox: OutlookMailbox):
    # In Graph's order; ls sorts them.
    assert await mounted(OutlookVFS, mailbox.accessor()).readdir("/") == [
        "/Inbox",
        "/Sent Items",
        "/Drafts",
        "/Archive",
    ]


@pytest.mark.asyncio
async def test_a_folder_without_child_folders_asks_for_none(
    mailbox: OutlookMailbox,
):
    accessor = mailbox.accessor()
    await mailbox.run.record_requests()
    listed = await readdir(accessor, spec("/outlook/Archive"), folder(ARCHIVE))
    assert [r.name for r in listed.entries] == ["2025-12-30"]
    assert await mailbox.routes() == [f"GET {MESSAGES}"]


@pytest.mark.asyncio
async def test_a_folder_lists_its_child_folders_then_its_days(
    mailbox: OutlookMailbox,
):
    listed = await readdir(
        mailbox.accessor(), spec("/outlook/Inbox"), folder(INBOX, 2)
    )
    assert isinstance(listed, DirListing)
    assert (listed.window, listed.partial) == (True, False)
    assert [r.name for r in listed.entries] == [
        "Projects",
        "2026-01-05__AAMkFolder-Dated==",
        "2026-01-07",
        "2026-01-05",
    ]
    assert sorted(listed.seeds) == [
        "2026-01-05",
        "2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=",
        "2026-01-07",
        "2026-01-07/Invoice_4471__AAkALg__msg-0004=",
    ]


@pytest.mark.asyncio
async def test_a_full_window_leaves_its_oldest_day_unseeded(
    mailbox: OutlookMailbox,
):
    # Three messages fill the window: both of 2026-01-07 and the later
    # one of 2026-01-05, whose earlier one the window did not reach.
    listed = await readdir(
        mailbox.accessor(max_messages=3), spec("/outlook/Inbox"), folder(INBOX)
    )
    assert [r.name for r in listed.entries] == ["2026-01-07", "2026-01-05"]
    assert "2026-01-05" not in listed.seeds
    assert "2026-01-07" in listed.seeds


@pytest.mark.asyncio
async def test_a_glob_moves_the_window_to_its_span(mailbox: OutlookMailbox):
    accessor = mailbox.accessor()
    await mailbox.run.record_requests()
    at = mounted(OutlookVFS, accessor)
    assert await at.readdir("/") != []
    await mailbox.run.record_requests()
    pattern = PathSpec(
        virtual="/m/Archive/2025-12-*",
        directory="/m/Archive",
        vfs_path="Archive/2025-12-*",
        pattern="2025-12-*",
        resolved=False,
    )
    assert await at.readdir(pattern) == ["/Archive/2025-12-30"]
    filters = [
        asked["$filter"]
        for asked in await mailbox.run.params("GET", MESSAGES)
        if "$filter" in asked
    ]
    assert filters == [
        "receivedDateTime ge 2025-12-01T00:00:00Z"
        " and receivedDateTime lt 2026-01-01T00:00:00Z"
    ]


@pytest.mark.asyncio
async def test_a_day_asks_only_for_that_day(mailbox: OutlookMailbox):
    accessor = mailbox.accessor()
    await mailbox.run.record_requests()
    row = FileStat(
        name="2026-01-07",
        type=FileType.DIRECTORY,
        extra={"folder_id": INBOX},
    )
    listed = await readdir(accessor, spec("/outlook/Inbox/2026-01-07"), row)
    assert [r.name for r in listed.entries] == [
        "Invoice_4471__AAkALg__msg-0004=.outlook.json",
        "Invoice_4471__AAkALg__msg-0004=",
        "Server_alert_worker-3__AAkALg-msg-0003=.outlook.json",
    ]
    [asked] = await mailbox.run.params("GET", MESSAGES)
    assert asked["$filter"] == (
        "receivedDateTime ge 2026-01-07T00:00:00Z"
        " and receivedDateTime lt 2026-01-08T00:00:00Z"
    )


@pytest.mark.asyncio
async def test_a_day_dates_each_message_and_attachment_by_its_receipt(
    mailbox: OutlookMailbox,
):
    row = FileStat(
        name="2026-01-07",
        type=FileType.DIRECTORY,
        extra={"folder_id": INBOX},
    )
    listed = await readdir(
        mailbox.accessor(), spec("/outlook/Inbox/2026-01-07"), row
    )
    assert [(r.name, r.modified) for r in listed.entries] == [
        (
            "Invoice_4471__AAkALg__msg-0004=.outlook.json",
            "2026-01-07T08:45:00Z",
        ),
        ("Invoice_4471__AAkALg__msg-0004=", "2026-01-07T08:45:00Z"),
        (
            "Server_alert_worker-3__AAkALg-msg-0003=.outlook.json",
            "2026-01-07T03:15:00Z",
        ),
    ]
    attachments = listed.seeds["Invoice_4471__AAkALg__msg-0004="]
    assert {r.modified for r in attachments} == {"2026-01-07T08:45:00Z"}


@pytest.mark.asyncio
async def test_an_attachment_dir_dates_its_files_by_its_message(
    mailbox: OutlookMailbox,
):
    row = FileStat(
        name="Invoice_4471__AAkALg__msg-0004=",
        type=FileType.DIRECTORY,
        extra={
            "message_id": "AAkALg__msg-0004=",
            "received": "2026-01-07T08:45:00Z",
        },
    )
    listed = await readdir(
        mailbox.accessor(),
        spec("/outlook/Inbox/2026-01-07/Invoice_4471__AAkALg__msg-0004="),
        row,
    )
    assert listed != []
    assert {r.modified for r in listed} == {"2026-01-07T08:45:00Z"}


@pytest.mark.asyncio
async def test_a_listing_asks_for_max_messages_in_one_page(
    mailbox: OutlookMailbox,
):
    await mailbox.run.record_requests()
    await readdir(
        mailbox.accessor(max_messages=4), spec("/outlook/Inbox"), folder(INBOX)
    )
    [asked] = await mailbox.run.params("GET", MESSAGES)
    assert asked["$top"] == "4"


@pytest.mark.asyncio
async def test_a_listing_past_one_page_follows_the_next_page(
    mailbox: OutlookMailbox, monkeypatch: pytest.MonkeyPatch
):
    # Graph answers at most MAX_PAGE a page: a larger max_messages takes
    # the next page until it has that many.
    monkeypatch.setattr(outlook_messages, "MAX_PAGE", 2)
    await mailbox.run.record_requests()
    listed = await readdir(
        mailbox.accessor(max_messages=3), spec("/outlook/Inbox"), folder(INBOX)
    )
    asked = await mailbox.run.params("GET", MESSAGES)
    assert [a.get("$top") for a in asked] == ["2", "2"]
    assert [r.name for r in listed.entries] == ["2026-01-07", "2026-01-05"]


@pytest.mark.asyncio
async def test_a_date_that_names_no_day_lists_nothing(mailbox: OutlookMailbox):
    accessor = mailbox.accessor()
    await mailbox.run.record_requests()
    row = FileStat(
        name="2026-02-30", type=FileType.DIRECTORY, extra={"folder_id": INBOX}
    )
    assert (
        await readdir(accessor, spec("/outlook/Inbox/2026-02-30"), row) == []
    )
    assert await mailbox.routes() == []


@pytest.mark.asyncio
async def test_a_capped_listing_keeps_each_message_text(
    mailbox: OutlookMailbox,
):
    row = FileStat(
        name="2025-12-30",
        type=FileType.DIRECTORY,
        extra={"folder_id": ARCHIVE},
    )
    path = spec("/outlook/Archive/2025-12-30")
    [kept] = (await readdir(mailbox.accessor(True), path, row)).entries
    assert "revenue up 12 percent" in kept.extra["text"]
    assert kept.extra["text"] == kept.extra["text"].lower()
    [bare] = (await readdir(mailbox.accessor(False), path, row)).entries
    assert "text" not in bare.extra
    assert bare.size == kept.size


@pytest.mark.asyncio
async def test_a_listing_lists_folders_and_messages_once(
    mailbox: OutlookMailbox,
):
    accessor = mailbox.accessor()
    await mailbox.run.record_requests()
    at = mounted(OutlookVFS, accessor)
    await at.readdir("/Inbox")
    await at.readdir("/Inbox/2026-01-05")
    await at.readdir("/Inbox/2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=")
    assert await mailbox.routes() == [
        f"GET {FOLDERS}",
        f"GET {CHILD_FOLDERS}",
        f"GET {MESSAGES}",
    ]
