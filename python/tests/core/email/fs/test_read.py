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

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from mirage.core.email.fs.read import batch_read, read
from mirage.core.email.render import message_json_bytes
from mirage.types import FileStat, FileType, JsonValue, PathSpec

DAY = "/INBOX/2024-01-15"


def _message(uid: str) -> dict[str, JsonValue]:
    return {
        "from": {"name": "Alice", "email": "alice@example.com"},
        "to": [],
        "subject": f"Note {uid}",
        "date": "Mon, 15 Jan 2024 10:00:00 +0000",
        "body_text": "hi",
        "attachments": [],
        "uid": uid,
        "flags": [],
        "internal_date": "15-Jan-2024 10:00:00 +0000",
    }


@pytest.mark.asyncio
async def test_a_batch_fetches_a_folders_messages_at_once():
    # A message the listing sizes past the limit is not fetched.
    names = {f"{DAY}/note__{uid}.email.json": uid for uid in ("101", "102")}
    gone = f"{DAY}/gone__103.email.json"
    big = f"{DAY}/big__104.email.json"

    def row(uid: str, size: int) -> FileStat:
        return FileStat(
            name=f"m__{uid}", type=FileType.FILE, size=size, extra={"uid": uid}
        )

    rows = [row(uid, 300) for uid in names.values()]
    fetch = AsyncMock(return_value=[_message("102"), _message("101")])
    with patch("mirage.core.email.fs.read.fetch_headers", fetch):
        answers = await batch_read(
            SimpleNamespace(),
            [PathSpec.from_str_path(p) for p in [*names, gone, big]],
            1 << 20,
            [*rows, None, row("104", 1 << 30)],
        )
    assert answers == {
        path: message_json_bytes(_message(uid)) for path, uid in names.items()
    }
    fetch.assert_awaited_once()
    assert fetch.await_args.args[1:] == ("INBOX", ["101", "102"])


MULTIPART = (
    b"Subject: Receipt\r\n"
    b"MIME-Version: 1.0\r\n"
    b'Content-Type: multipart/mixed; boundary="parts"\r\n'
    b"\r\n--parts\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n"
    b"--parts\r\nContent-Type: application/octet-stream\r\n"
    b'Content-Disposition: attachment; filename="proof.bin"\r\n'
    b"Content-Transfer-Encoding: base64\r\n\r\nAP+A\r\n--parts--\r\n"
)


def _mailbox():
    imap = AsyncMock()
    imap.select.return_value = SimpleNamespace(result="OK")
    imap.uid.return_value = SimpleNamespace(lines=[bytearray(MULTIPART)])
    accessor = SimpleNamespace(
        get_imap=AsyncMock(return_value=imap), mailbox_lock=asyncio.Lock()
    )
    return accessor, imap


@pytest.mark.asyncio
async def test_a_message_describes_the_bytes_its_attachment_serves():
    accessor, imap = _mailbox()
    message = FileStat(
        name="Receipt__101.email.json",
        type=FileType.FILE,
        extra={"uid": "101"},
    )
    path = PathSpec.from_str_path(f"{DAY}/{message.name}")
    document = json.loads(await read(accessor, path, message))
    assert document["uid"] == "101"
    assert document["body_text"].strip() == "See attached."
    assert document["attachments"] == [
        {
            "filename": "proof.bin",
            "content_type": "application/octet-stream",
            "size": 3,
        }
    ]

    entry = FileStat(name="proof.bin", type=FileType.FILE)
    attachment = PathSpec.from_str_path(f"{DAY}/Receipt__101/{entry.name}")
    assert await read(accessor, attachment, entry) == b"\x00\xff\x80"
    imap.select.assert_awaited_with('"INBOX"')
    imap.uid.assert_awaited_with("fetch", "101", "(BODY.PEEK[])")


@pytest.mark.asyncio
async def test_an_attachment_removed_since_listing_is_absent():
    accessor, _ = _mailbox()
    entry = FileStat(name="gone.bin", type=FileType.FILE)
    path = PathSpec.from_str_path(f"{DAY}/Receipt__101/{entry.name}")
    with pytest.raises(FileNotFoundError) as raised:
        await read(accessor, path, entry)
    assert raised.value.filename == path.virtual


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name", ["Receipt__101.email.json", "Receipt__101/proof.bin"]
)
async def test_an_unlisted_file_never_opens_the_mailbox(name):
    accessor, _ = _mailbox()
    with pytest.raises(FileNotFoundError):
        await read(accessor, PathSpec.from_str_path(f"{DAY}/{name}"))
    accessor.get_imap.assert_not_awaited()
