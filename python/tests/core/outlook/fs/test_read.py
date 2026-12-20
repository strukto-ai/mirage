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

import json

import pytest

from mirage.core.outlook.fs.read import read
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.outlook import OutlookVFS
from tests.fixtures.mounted import mounted
from tests.fixtures.outlook_mailbox import (
    ATTACHMENT_VALUE,
    MESSAGE,
    OutlookMailbox,
)

DAY = "/Inbox/2026-01-05"
Q2 = f"{DAY}/Q2_Budget_Review__AAkALg-msg-0001=.outlook.json"
INVOICE_DIR = "/Inbox/2026-01-07/Invoice_4471__AAkALg__msg-0004="


@pytest.mark.asyncio
async def test_a_message_reads_as_its_listed_size(mailbox: OutlookMailbox):
    at = mounted(OutlookVFS, mailbox.accessor())
    await at.readdir(DAY)
    listed = await at.stat(Q2)
    await mailbox.run.record_requests()
    data = await at.read(Q2)
    assert len(data) == listed.size
    message = json.loads(data)
    assert message["subject"] == "Q2 Budget Review"
    assert message["body"] == {
        "contentType": "text",
        "content": "please find the budget attached\nfinal numbers due friday",
    }
    assert await mailbox.routes() == [f"GET {MESSAGE}"]


@pytest.mark.asyncio
async def test_an_attachment_reads_its_bytes(mailbox: OutlookMailbox):
    at = mounted(OutlookVFS, mailbox.accessor())
    await at.readdir(INVOICE_DIR)
    await mailbox.run.record_requests()
    assert await at.read(f"{INVOICE_DIR}/scan__2.txt") == (
        b"page 2: total 240 usd\n"
    )
    assert await mailbox.routes() == [f"GET {ATTACHMENT_VALUE}"]


@pytest.mark.asyncio
async def test_a_file_no_listing_names_is_absent(mailbox: OutlookMailbox):
    path = PathSpec(
        virtual=f"/outlook{Q2}",
        directory=f"/outlook{DAY}",
        vfs_path=mount_key(f"/outlook{Q2}", "/outlook"),
    )
    with pytest.raises(FileNotFoundError):
        await read(mailbox.accessor(), path, None)
