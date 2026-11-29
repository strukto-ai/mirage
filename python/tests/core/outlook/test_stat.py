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

from mirage.types import FileType
from mirage.vfs.outlook import OutlookVFS
from tests.fixtures.mounted import mounted
from tests.fixtures.outlook_mailbox import INBOX, OutlookMailbox


@pytest.mark.asyncio
async def test_a_day_the_window_never_listed_is_a_directory(
    mailbox: OutlookMailbox,
):
    # A date filter answers for any day, so a well-formed day under a real
    # folder exists whether or not the recent window named it.
    at = mounted(OutlookVFS, mailbox.accessor())
    row = await at.stat("/Inbox/2026-01-06")
    assert row.type is FileType.DIRECTORY
    assert row.extra["folder_id"] == INBOX
    assert await at.readdir("/Inbox/2026-01-06") == []


@pytest.mark.asyncio
async def test_a_day_under_no_folder_is_absent(mailbox: OutlookMailbox):
    at = mounted(OutlookVFS, mailbox.accessor())
    with pytest.raises(FileNotFoundError):
        await at.stat("/Outbox/2026-01-06")


@pytest.mark.asyncio
async def test_a_message_stats_with_its_rendered_size(mailbox: OutlookMailbox):
    at = mounted(OutlookVFS, mailbox.accessor())
    path = "/Archive/2025-12-30"
    [name] = await at.readdir(path)
    row = await at.stat(name)
    assert row.type is FileType.FILE
    assert row.size == len(await at.read(name))
