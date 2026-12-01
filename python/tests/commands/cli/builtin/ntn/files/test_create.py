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

from mirage.commands.cli.builtin.ntn import NTN
from mirage.commands.cli.builtin.ntn.files.create import (
    PART_SIZE,
    files_create,
)
from mirage.commands.config import Context
from mirage.io.types import materialize

SEND = "/v1/file_uploads/:id/send"
COMPLETE = "/v1/file_uploads/:id/complete"


def _ctx(stdin: bytes | None = None, **flags) -> Context:
    group = next(s for s in NTN.spec.subcommands if s.name == "files")
    spec = next(s for s in group.subcommands if s.name == "create")
    return Context(flags=flags, spec=spec, stdin=stdin)


@pytest.mark.asyncio
async def test_stdin_bytes_upload_in_one_part(
    notion_workspace, notion_accessor
):
    out, _ = await files_create(
        notion_accessor,
        [],
        [],
        _ctx(b"hello", filename="a.txt", content_type="text/plain", json=True),
    )
    upload = json.loads(await materialize(out))
    assert (
        upload["status"],
        upload["filename"],
        upload["content_type"],
        upload["content_length"],
    ) == ("uploaded", "a.txt", "text/plain", 5)
    assert await notion_workspace.count(SEND, "POST") == 1
    assert await notion_workspace.count(COMPLETE, "POST") == 1


@pytest.mark.asyncio
async def test_a_row_is_the_text_output(notion_accessor):
    out, _ = await files_create(notion_accessor, [], [], _ctx(b"hello"))
    columns = (await materialize(out)).decode().rstrip("\n").split("\t")
    # Without a name the upload is `upload.bin`, typed from that name.
    assert columns[1:5] == [
        "upload.bin",
        "uploaded",
        "application/octet-stream",
        "5",
    ]


@pytest.mark.asyncio
async def test_bytes_past_a_part_are_sent_in_numbered_parts(
    notion_workspace, notion_accessor
):
    data = b"x" * (PART_SIZE + 5)
    out, _ = await files_create(
        notion_accessor, [], [], _ctx(data, filename="big.bin", json=True)
    )
    assert json.loads(await materialize(out))["content_length"] == len(data)
    assert await notion_workspace.count(SEND, "POST") == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url,named,expected",
    [
        ("https://example.com/a/photo.png", None, "photo.png"),
        ("https://example.com/a/photo.png?x=1#top", None, "photo.png"),
        ("https://example.com", None, "upload.bin"),
        ("https://example.com/a/photo.png", "renamed.jpg", "renamed.jpg"),
    ],
    ids=["path", "query-and-fragment", "no-path", "named"],
)
async def test_an_external_url_names_the_file_from_its_path(
    notion_workspace, notion_accessor, url, named, expected
):
    flags = {"external_url": url, "json": True}
    if named is not None:
        flags["filename"] = named
    out, _ = await files_create(notion_accessor, [], [], _ctx(**flags))
    assert json.loads(await materialize(out))["filename"] == expected
    assert await notion_workspace.count(SEND, "POST") == 0


@pytest.mark.asyncio
async def test_no_bytes_on_stdin_is_refused_with_exit_5(
    notion_workspace, notion_accessor
):
    out, io = await files_create(notion_accessor, [], [], _ctx(b""))
    assert io.exit_code == 5
    assert await materialize(io.stderr) == (
        b"error: No file bytes were received on stdin.\n"
        b"  hint: Redirect a file, for example: "
        b"`ntn files create < file.png`.\n"
    )
    assert await notion_workspace.count("/v1/file_uploads", "POST") == 0
