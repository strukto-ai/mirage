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

import hashlib
from collections.abc import AsyncIterator

import pytest

from mirage.core.gdrive.fs.readdir import readdir
from mirage.core.gdrive.fs.write import write
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec
from tests.fixtures.google_account import UPLOAD, UPLOAD_FILE
from tests.fixtures.handed import call, entry_at

DOC_MIME = "application/vnd.google-apps.document"
HELLO_MD5 = hashlib.md5(b"hello").hexdigest()


def spec(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


@pytest.mark.asyncio
async def test_write_creates_in_existing_parent(google_account):
    await google_account.folder("a")
    await call(
        write,
        readdir,
        google_account.drive_client(),
        spec("/a/new.txt"),
        b"hello",
    )
    item = await google_account.find("new.txt")
    assert item is not None
    assert await google_account.content(item["id"]) == b"hello"


@pytest.mark.asyncio
async def test_a_write_keeps_the_slash_in_a_drive_name(google_account):
    held = await google_account.upload("a/b.txt", b"old")
    client = google_account.drive_client()
    await call(write, readdir, client, spec("/a∕b.txt"), b"new")
    made = await call(write, readdir, client, spec("/c∕d.txt"), b"made")
    assert (await google_account.item(held))["name"] == "a/b.txt"
    assert await google_account.content(held) == b"new"
    assert made.name == "c∕d.txt"
    item = await google_account.item(made.extra["file_id"])
    assert item["name"] == "c/d.txt"


@pytest.mark.asyncio
async def test_write_overwrites_same_id(google_account):
    file_id = await google_account.upload("f.txt", b"old")
    await call(
        write, readdir, google_account.drive_client(), spec("/f.txt"), b"new"
    )
    assert await google_account.content(file_id) == b"new"
    assert len(await google_account.items()) == 1


@pytest.mark.asyncio
async def test_a_write_lands_on_the_file_at_the_path_now(google_account):
    # The listing named a.txt; another client then renamed that file to
    # b.txt and made a new a.txt. The write goes to the new a.txt.
    moved = await google_account.upload("a.txt", b"old")
    client = google_account.drive_client()
    listed = await entry_at(readdir, client, spec("/a.txt"))
    await google_account.patch(moved, name="b.txt")
    made = await google_account.upload("a.txt", b"other")
    await write(client, spec("/a.txt"), b"new", entry=listed)
    assert await google_account.content(made) == b"new"
    assert await google_account.content(moved) == b"old"


@pytest.mark.asyncio
async def test_write_missing_parent_raises(google_account):
    with pytest.raises(FileNotFoundError):
        await call(
            write,
            readdir,
            google_account.drive_client(),
            spec("/no/f.txt"),
            b"x",
        )


MIB = 1024 * 1024


# Past 4 MiB a Drive upload is resumable. The fake keeps the session's
# bytes between its PUTs and answers 308 until they reach the total; the
# last PUT makes the file, or changes it when the session was opened on
# one.
@pytest.mark.asyncio
async def test_a_write_past_4_mib_lands_through_a_resumable_session(
    google_account,
):
    client = google_account.drive_client()
    made = b"x" * (8 * MIB) + b"abcdefg"
    await google_account.run.record_requests()
    await call(write, readdir, client, spec("/big.bin"), made)
    item = await google_account.find("big.bin")
    assert await google_account.content(item["id"]) == made
    changed = b"y" * (5 * MIB)
    await call(write, readdir, client, spec("/big.bin"), changed)
    assert await google_account.content(item["id"]) == changed
    assert len(await google_account.items()) == 1
    puts = [
        len(await google_account.asked("PUT", route))
        for route in (UPLOAD, UPLOAD_FILE)
    ]
    assert puts == [2, 1]


# A loaded world may hold resumable sessions of its own; a new session
# takes an id none of them has and leaves theirs as they were.
@pytest.mark.asyncio
async def test_a_resumable_upload_skips_the_ids_a_loaded_world_holds(
    google_account,
):
    held = [f"upload{n:04d}" for n in range(1, 10)]
    await google_account.run.add_rows(
        {"driveUploads": [{"id": upload} for upload in held]}
    )
    data = b"x" * (5 * MIB)
    client = google_account.drive_client()
    await call(write, readdir, client, spec("/a"), data)
    item = await google_account.find("a")
    assert await google_account.content(item["id"]) == data
    rows = await google_account.run.rows("driveUploads")
    assert sorted(row["id"] for row in rows) == held


# A stream goes out as it is read: once more than a chunk has come, the
# first chunk is sent while the rest is still to come.
@pytest.mark.asyncio
async def test_a_streamed_write_sends_a_chunk_before_the_stream_ends(
    google_account,
):
    seen: list[int] = []

    async def source() -> AsyncIterator[bytes]:
        for _ in range(3):
            yield b"x" * (4 * MIB)
        seen.append(len(await google_account.asked("PUT", UPLOAD)))
        yield b"tail"

    await google_account.run.record_requests()
    client = google_account.drive_client()
    await call(write, readdir, client, spec("/a"), source())
    item = await google_account.find("a")
    assert await google_account.content(item["id"]) == (
        b"x" * (12 * MIB) + b"tail"
    )
    assert seen == [1]


# A stream that fails midway leaves its session unfinished, so no file is
# made.
@pytest.mark.asyncio
async def test_a_stream_that_fails_midway_makes_no_file(google_account):
    async def source() -> AsyncIterator[bytes]:
        yield b"x" * (12 * MIB)
        raise OSError("the source failed")

    client = google_account.drive_client()
    with pytest.raises(OSError, match="the source failed"):
        await call(write, readdir, client, spec("/a"), source())
    assert await google_account.items() == []


@pytest.mark.asyncio
async def test_write_to_folder_raises(google_account):
    await google_account.folder("d")
    client = google_account.drive_client()
    with pytest.raises(IsADirectoryError):
        await call(write, readdir, client, spec("/d"), b"x")
    with pytest.raises(IsADirectoryError):
        await call(write, readdir, client, spec("/"), b"x")


@pytest.mark.asyncio
async def test_write_to_native_raises(google_account):
    await google_account.create("Report", DOC_MIME)
    with pytest.raises(PermissionError):
        await call(
            write,
            readdir,
            google_account.drive_client(),
            spec("/Report.gdoc.json"),
            b"x",
        )


@pytest.mark.asyncio
async def test_write_records_the_virtual_path(google_account):
    # A folder named like its mount: neither m/k.txt nor /m/k.txt is virtual.
    await google_account.folder("m")
    path = PathSpec(
        virtual="/m/m/k.txt", directory="/m/m/", vfs_path="m/k.txt"
    )
    scope = RecordingScope()
    try:
        await call(
            write, readdir, google_account.drive_client(), path, b"hello"
        )
    finally:
        scope.close()
    made = await google_account.find("k.txt")
    assert await google_account.content(made["id"]) == b"hello"
    assert [r.path for r in scope.records] == ["/m/m/k.txt"]


async def _write_recorded(google_account, virtual: str, data: bytes):
    scope = RecordingScope()
    try:
        await call(
            write,
            readdir,
            google_account.drive_client(),
            spec(virtual),
            data,
        )
    finally:
        scope.close()
    return [
        (r.op, r.path, r.bytes, r.fingerprint, r.revision)
        for r in scope.records
    ]


# The fields Drive's answer to the write leaves out, and the token it is
# recorded under, for 5 written bytes.
_REPLY_ROWS = [
    ((), "md5"),
    (("md5Checksum",), "revision"),
    (("mimeType",), "md5"),
]
_REPLY_IDS = ["agrees", "no-md5-takes-head-revision", "no-mimetype"]


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True], ids=["create", "update"])
@pytest.mark.parametrize(("dropped", "token"), _REPLY_ROWS, ids=_REPLY_IDS)
async def test_write_records_the_reply_token(
    google_account, existing, dropped, token
):
    if existing:
        await google_account.upload("f.txt", b"old")
    # Drive's answer for a file holding these five bytes, kept elsewhere,
    # answered for the write with the fields the row drops left out.
    model = await google_account.item(
        await google_account.upload(
            "f.txt", b"hello", await google_account.folder("elsewhere")
        )
    )
    if dropped:
        reply = {k: v for k, v in model.items() if k not in dropped}
        await google_account.run.answer_next(
            "PATCH" if existing else "POST",
            UPLOAD_FILE if existing else UPLOAD,
            200,
            reply,
        )
    rows = await _write_recorded(google_account, "/f.txt", b"hello")
    expected = HELLO_MD5 if token == "md5" else model["headRevisionId"]
    assert rows == [("write", "/f.txt", 5, expected, None)]


@pytest.mark.asyncio
async def test_a_write_whose_reply_is_empty_still_records_it(google_account):
    # The upload landed, so the write counts even without a token: an
    # earlier write's claim on the path must not win.
    await google_account.run.answer_next("POST", UPLOAD, 200, b"")
    rows = await _write_recorded(google_account, "/f.txt", b"hello")
    assert rows == [("write", "/f.txt", 5, None, None)]


@pytest.mark.asyncio
async def test_a_write_to_an_older_file_of_a_shared_name_changes_it(
    google_account,
):
    old = await google_account.upload("a.txt", b"old")
    new = await google_account.upload("a.txt", b"new")
    await google_account.patch(old, modifiedTime="2026-01-05T09:00:00.000Z")
    await google_account.patch(new, modifiedTime="2026-01-06T09:00:00.000Z")
    await call(
        write,
        readdir,
        google_account.drive_client(),
        spec(f"/a__{old}.txt"),
        b"changed",
    )
    assert await google_account.content(old) == b"changed"
    assert await google_account.content(new) == b"new"
    assert len(await google_account.items()) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "mime"),
    [
        (
            "model.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
        ("notes.txt", "text/plain"),
        ("blob.weird", "application/octet-stream"),
    ],
)
async def test_an_upload_is_typed_by_its_extension(google_account, name, mime):
    await call(
        write, readdir, google_account.drive_client(), spec(f"/{name}"), b"x"
    )
    item = await google_account.find(name)
    assert item is not None
    assert item["mimeType"] == mime
