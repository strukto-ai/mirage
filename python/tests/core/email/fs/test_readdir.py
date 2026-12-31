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

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from mirage.core.email.fs.readdir import _date_bucket, readdir
from mirage.core.email.render import message_json_bytes
from mirage.types import FileStat, FileType, PathSpec

HEADERS = [
    {
        "from": {"name": "Alice", "email": "alice@example.com"},
        "to": [{"name": "", "email": "bob@example.com"}],
        "subject": "Hello",
        "date": "Mon, 15 Jan 2024 10:00:00 +0000",
        "body_text": "hi there",
        "attachments": [],
        "uid": "101",
        "flags": ["\\Seen"],
        "internal_date": "18-Mar-2024 08:00:00 +0000",
    }
]

NO_DATE_HEADERS = [
    {
        "from": {"name": "Alice", "email": "alice@example.com"},
        "to": [{"name": "", "email": "bob@example.com"}],
        "subject": "Hello",
        "date": "",
        "body_text": "hi there",
        "attachments": [],
        "uid": "101",
        "flags": [],
        "internal_date": "07-Aug-2026 20:54:05 +0000",
    }
]


@pytest.fixture
def client():
    return SimpleNamespace(config=SimpleNamespace(max_messages=50))


# The folder's row, as the mount root's listing names it.
FOLDER = FileStat(name="INBOX", type=FileType.DIRECTORY)


@pytest.mark.asyncio
async def test_readdir_folder_sizes_messages(client):
    with (
        patch(
            "mirage.core.email.fs.readdir.list_folders",
            new_callable=AsyncMock,
            return_value=["INBOX"],
        ),
        patch(
            "mirage.core.email.fs.readdir.list_message_uids",
            new_callable=AsyncMock,
            return_value=["101"],
        ),
        patch(
            "mirage.core.email.fs.readdir.fetch_headers",
            new_callable=AsyncMock,
            return_value=HEADERS,
        ),
    ):
        listed = await readdir(
            client,
            PathSpec(vfs_path="INBOX", virtual="/INBOX", directory="/INBOX"),
            FOLDER,
        )

    assert [row.name for row in listed.entries] == ["2024-01-15"]
    (message,) = listed.seeds["2024-01-15"]
    assert message.size == len(message_json_bytes(HEADERS[0]))


@pytest.mark.asyncio
async def test_readdir_buckets_a_dateless_message_by_internaldate(client):
    # Without INTERNALDATE every message a sender left undated lands in
    # one 1970 directory, which is the mount's only organizing axis.
    with (
        patch(
            "mirage.core.email.fs.readdir.list_folders",
            new_callable=AsyncMock,
            return_value=["INBOX"],
        ),
        patch(
            "mirage.core.email.fs.readdir.list_message_uids",
            new_callable=AsyncMock,
            return_value=["101"],
        ),
        patch(
            "mirage.core.email.fs.readdir.fetch_headers",
            new_callable=AsyncMock,
            return_value=NO_DATE_HEADERS,
        ),
    ):
        listed = await readdir(
            client,
            PathSpec(vfs_path="INBOX", virtual="/INBOX", directory="/INBOX"),
            FOLDER,
        )

    assert [row.name for row in listed.entries] == ["2026-08-07"]


def test_date_bucket_prefers_the_header():
    assert (
        _date_bucket(
            {
                "date": "Mon, 15 Jan 2024 10:00:00 +0000",
                "internal_date": "18-Mar-2024 08:00:00 +0000",
            }
        )
        == "2024-01-15"
    )


def test_date_bucket_falls_back_to_internaldate():
    assert (
        _date_bucket(
            {
                "date": "",
                "internal_date": "07-Aug-2026 20:54:05 +0000",
            }
        )
        == "2026-08-07"
    )


def test_date_bucket_falls_back_on_an_unparseable_header():
    assert (
        _date_bucket(
            {
                "date": "yesterday-ish",
                "internal_date": "07-Aug-2026 20:54:05 +0000",
            }
        )
        == "2026-08-07"
    )


def test_date_bucket_reaches_the_epoch_only_with_neither():
    assert _date_bucket({"date": "", "internal_date": ""}) == "1970-01-01"
    assert _date_bucket({}) == "1970-01-01"


def test_date_bucket_keeps_the_calendar_date_as_written():
    # RFC 3501 compares SENTON/SENTBEFORE/SENTSINCE (and ON/BEFORE/SINCE)
    # "disregarding time and timezone", so a message written late on the
    # 5th in -0500 answers a search for the 5th and belongs in the 5th's
    # directory. Converting to UTC would file it under the 6th.
    assert (
        _date_bucket({"date": "Mon, 05 Jan 2026 23:30:00 -0500"})
        == "2026-01-05"
    )
    # The same in the other direction: early on the 5th in +0900 is still
    # the 5th, not the 4th.
    assert (
        _date_bucket({"date": "Mon, 05 Jan 2026 01:30:00 +0900"})
        == "2026-01-05"
    )
    assert (
        _date_bucket(
            {
                "date": "",
                "internal_date": " 7-Aug-2026 02:00:00 +1000",
            }
        )
        == "2026-08-07"
    )


@pytest.mark.parametrize(
    "date",
    [
        "Mon, 5 Jan 2026 23:30:00 -0500 (EST)",
        "Mon, 5 Jan 2026 23:30:00 -0500 (Eastern Standard Time)",
        "Mon, 5 Jan 2026 23:30:00 XYZ",
    ],
)
def test_date_bucket_reads_past_what_follows_the_offset(date):
    # Most mailers name the zone again in a comment after its offset.
    assert _date_bucket({"date": date}) == "2026-01-05"


@pytest.mark.asyncio
async def test_a_folder_and_its_seeded_days_are_windows(client):
    # The folder fetch stops at max_messages, so its days, and the days
    # seeded from it, name only the messages that fit.
    with (
        patch(
            "mirage.core.email.fs.readdir.list_folders",
            new_callable=AsyncMock,
            return_value=["INBOX"],
        ),
        patch(
            "mirage.core.email.fs.readdir.list_message_uids",
            new_callable=AsyncMock,
            return_value=["101"],
        ),
        patch(
            "mirage.core.email.fs.readdir.fetch_headers",
            new_callable=AsyncMock,
            return_value=HEADERS,
        ),
    ):
        listed = await readdir(
            client,
            PathSpec(vfs_path="INBOX", virtual="/INBOX", directory="/INBOX"),
            FOLDER,
        )
    # A listing's seeds are kept with its own window.
    assert listed.window is True
    assert "2024-01-15" in listed.seeds


@pytest.mark.asyncio
async def test_a_day_relisted_after_its_listing_went_is_a_window(client):
    # With the day's own listing dropped, the day lister runs itself rather
    # than the folder's seed answering for it.
    with (
        patch(
            "mirage.core.email.fs.readdir.list_folders",
            new_callable=AsyncMock,
            return_value=["INBOX"],
        ),
        patch(
            "mirage.core.email.fs.readdir.list_message_uids",
            new_callable=AsyncMock,
            return_value=["101"],
        ),
        patch(
            "mirage.core.email.fs.readdir.fetch_headers",
            new_callable=AsyncMock,
            return_value=HEADERS,
        ),
    ):
        listed = await readdir(
            client,
            PathSpec(
                vfs_path="INBOX/2024-01-15",
                virtual="/INBOX/2024-01-15",
                directory="/INBOX/2024-01-15",
            ),
            FileStat(name="2024-01-15", type=FileType.DIRECTORY),
        )
    assert listed.window is True
