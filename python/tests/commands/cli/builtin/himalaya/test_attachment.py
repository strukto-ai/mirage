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

from mirage.accessor.email import EmailAccessor
from mirage.commands.cli.builtin.himalaya.attachment import (
    attachment_download,
    attachment_list,
)
from mirage.commands.config import Context
from mirage.core.email.config import EmailConfig
from mirage.core.email.mime import parse_attachments
from mirage.io.types import materialize
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files

EMAIL = EmailAccessor(
    EmailConfig(imap_host="h", smtp_host="h", username="u", password="p")
)

INNER = b"Subject: inner\r\n\r\ninner body"
RAW = (
    b"Subject: outer\r\n"
    b'Content-Type: multipart/mixed; boundary="b"\r\n\r\n'
    b"--b\r\nContent-Type: text/plain\r\n\r\nthe body\r\n"
    b"--b\r\nContent-Type: application/pdf\r\n"
    b'Content-Disposition: attachment; filename="a.pdf"\r\n'
    b"Content-Transfer-Encoding: base64\r\n\r\nJVBERg==\r\n"
    b"--b\r\nContent-Type: message/rfc822\r\n\r\n" + INNER + b"\r\n"
    b"--b--\r\n"
)


def _rows():
    return parse_attachments(RAW, payloads=True)


def test_a_binary_part_decodes():
    row = _rows()[0]
    assert (row.id, row.filename, row.mime) == (
        "3",
        "a.pdf",
        "application/pdf",
    )
    assert row.payload == b"%PDF"
    assert not row.inline


def test_an_attached_message_is_its_own_bytes():
    assert _rows()[1].payload == INNER


def test_listing_an_attachment_keeps_its_size():
    row = parse_attachments(RAW, payloads=False)[0]
    assert row.size == len(b"%PDF")
    assert row.payload == b""


def part(head: str, body: str) -> bytes:
    return f"--b\r\n{head}\r\n\r\n{body}\r\n".encode()


# One message with every kind of name a sender can hand the downloader:
# plain, repeated, without an extension, climbing out of the directory,
# missing, and an inline image the listing hides unless asked.
MESSAGE = (
    b'Subject: files\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n'
    + part("Content-Type: text/plain", "the body")
    + part(
        "Content-Type: text/plain\r\nContent-Disposition: attachment; "
        'filename="notes.txt"',
        "first notes",
    )
    + part(
        "Content-Type: text/plain\r\nContent-Disposition: attachment; "
        'filename="notes.txt"',
        "second notes",
    )
    + part(
        "Content-Type: text/plain\r\nContent-Disposition: attachment; "
        'filename="README"',
        "read me",
    )
    + part(
        "Content-Type: text/plain\r\nContent-Disposition: attachment; "
        'filename="../../etc/passwd"',
        "root",
    )
    + part(
        "Content-Type: application/octet-stream\r\n"
        "Content-Disposition: attachment",
        "nameless",
    )
    + part(
        "Content-Type: image/png\r\nContent-Disposition: inline; "
        'filename="logo.png"',
        "png",
    )
    + b"--b--\r\n"
)


@pytest.fixture
def fetched(monkeypatch):
    seen: dict = {}

    async def fake_fetch(accessor, folder, uid):
        seen["args"] = (folder, uid)
        return MESSAGE

    util = attachment_list.__globals__["_rows_of"].__globals__
    monkeypatch.setitem(
        util["fetch_source"].__globals__, "fetch_raw_message", fake_fetch
    )
    return seen


@pytest.fixture
def workspace():
    with Workspace({"/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        yield ws


def files_of(ws: Workspace) -> Files:
    return Files(ws.dispatch, ws._namespace.readers(lambda _session: None))


@pytest.mark.asyncio
async def test_list_hides_inline_parts_unless_asked(fetched):
    out, _ = await attachment_list(
        EMAIL, [], ["1"], Context(flags={"json": True, "mailbox": "Archive"})
    )
    rows = json.loads(await materialize(out))["attachments"]
    assert fetched["args"] == ("Archive", "1")
    assert [row["filename"] for row in rows] == [
        "notes.txt",
        "notes.txt",
        "README",
        "../../etc/passwd",
        None,
    ]
    assert rows[0] == {
        "id": "3",
        "filename": "notes.txt",
        "mime": "text/plain",
        "size": 11,
        "inline": False,
    }
    out, _ = await attachment_list(
        EMAIL, [], ["1"], Context(flags={"json": True, "inline": True})
    )
    rows = json.loads(await materialize(out))["attachments"]
    assert rows[-1]["filename"] == "logo.png"
    assert rows[-1]["inline"] is True


@pytest.mark.asyncio
async def test_list_prints_a_table_with_an_inline_column_when_asked(fetched):
    out, _ = await attachment_list(
        EMAIL, [], ["1"], Context(flags={"inline": True})
    )
    lines = (await materialize(out)).decode().splitlines()
    assert lines[2] == (
        "│ ID ┆ FILENAME         ┆ TYPE                     ┆ SIZE ┆ INLINE │"
    )
    assert lines[4] == (
        "│ 3  ┆ notes.txt        ┆ text/plain               ┆ 11 B ┆ no     │"
    )
    assert lines[-2] == (
        "│ 8  ┆ logo.png         ┆ image/png                ┆ 3 B  ┆ yes    │"
    )


@pytest.mark.asyncio
async def test_download_keeps_every_name_inside_the_directory(
    fetched, workspace
):
    files = files_of(workspace)
    out, _ = await attachment_download(
        EMAIL,
        [],
        ["1"],
        Context(
            flags={"json": True, "dir": PathSpec.from_str_path("/out/att")},
            vfs=files,
        ),
    )
    paths = [
        row["path"]
        for row in json.loads(await materialize(out))["attachments"]
    ]
    assert paths == [
        "/out/att/notes.txt",
        "/out/att/notes (1).txt",
        "/out/att/README",
        "/out/att/_.._etc_passwd",
        "/out/att/attachment-7",
        "/out/att/logo.png",
    ]
    assert await files.read(PathSpec.from_str_path("/out/att/notes (1).txt"))
    assert bytes(
        await files.read(PathSpec.from_str_path("/out/att/notes (1).txt"))
    ) == (b"second notes")


@pytest.mark.asyncio
async def test_download_numbers_a_name_without_an_extension(
    fetched, workspace
):
    files = files_of(workspace)
    flags = {"json": True, "dir": PathSpec.from_str_path("/odd")}
    await attachment_download(
        EMAIL, [], ["1", "5"], Context(flags=flags, vfs=files)
    )
    out, _ = await attachment_download(
        EMAIL, [], ["1", "5"], Context(flags=flags, vfs=files)
    )
    rows = json.loads(await materialize(out))["attachments"]
    assert [row["path"] for row in rows] == ["/odd/README (1)"]


@pytest.mark.asyncio
async def test_download_into_the_working_directory_by_default(
    fetched, workspace
):
    files = files_of(workspace)
    out, _ = await attachment_download(
        EMAIL,
        [],
        ["1", "8"],
        Context(cwd=PathSpec.from_str_path("/here"), vfs=files),
    )
    lines = (await materialize(out)).decode().splitlines()
    assert lines[2].endswith("┆ INLINE ┆ PATH           │")
    assert lines[4].endswith("┆ yes    ┆ /here/logo.png │")
    assert bytes(
        await files.read(PathSpec.from_str_path("/here/logo.png"))
    ) == (b"png")


@pytest.mark.asyncio
async def test_download_refuses_an_id_the_message_lacks(fetched, workspace):
    with pytest.raises(
        ValueError, match="No attachment with id 12, 99 on message `1`"
    ):
        await attachment_download(
            EMAIL,
            [],
            ["1", "3", "99", "12"],
            Context(vfs=files_of(workspace)),
        )


@pytest.mark.asyncio
async def test_download_needs_a_workspace(fetched):
    with pytest.raises(
        ValueError, match="attachment download needs a workspace"
    ):
        await attachment_download(EMAIL, [], ["1"], Context())
