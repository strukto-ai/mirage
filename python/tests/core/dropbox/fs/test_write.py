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
from collections.abc import AsyncIterator
from unittest.mock import AsyncMock

import pytest

from mirage.cache.context import write_condition
from mirage.cache.types import (
    ABSENT_WRITE,
    ANY_WRITE,
    MatchWrite,
    ReplaceRequest,
    WriteContext,
)
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.core.dropbox.fs.create import create
from mirage.core.dropbox.fs.write import replace, write
from mirage.errors.types import StaleWriteError
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec

UPLOAD_ROUTE = "/2/files/upload"
METADATA_ROUTE = "/2/files/get_metadata"


@pytest.mark.asyncio
async def test_a_create_uploads_in_add_mode(account):
    # A create stores the file only while nothing is at the path: add mode
    # with no renaming, strictly, so the same bytes there clash too
    # (Dropbox's files/upload reference).
    path = PathSpec.from_str_path("/new.txt")
    await account.run.record_requests("dropbox-api-arg")
    await replace(
        account.accessor(), ReplaceRequest(path, b"ours", ABSENT_WRITE)
    )
    (sent,) = await account.run.headers("POST", UPLOAD_ROUTE)
    arg = json.loads(sent["dropbox-api-arg"])
    assert (arg["mode"], arg["autorename"], arg["strict_conflict"]) == (
        "add",
        False,
        True,
    )
    assert await account.read("/new.txt") == b"ours"


@pytest.mark.asyncio
async def test_a_create_another_writer_beat_is_refused(account):
    # Dropbox answers add mode's clash with a 409 path/conflict: the file
    # another writer made first stays, and the write is stale.
    path = PathSpec.from_str_path("/new.txt")
    await account.run.answer_next(
        "POST",
        UPLOAD_ROUTE,
        409,
        {"error_summary": "path/conflict/file/..", "error": {}},
    )
    with pytest.raises(StaleWriteError):
        await replace(
            account.accessor(), ReplaceRequest(path, b"ours", ABSENT_WRITE)
        )
    assert await account.names() == []


@pytest.mark.asyncio
async def test_explicit_replacement_uses_its_condition_after_preparing_stream(
    account,
):
    listed = await account.put("/note.txt", b"hello")
    path = PathSpec.from_str_path("/note.txt")
    context = WriteContext(
        vfs="dropbox",
        conditions=frozenset({"put"}),
        read_version=AsyncMock(return_value="cached"),
        read_versions=AsyncMock(return_value=["cached"]),
        drop=AsyncMock(),
        keep=AsyncMock(),
    )

    async def body():
        assert await write_condition(path, "put") == MatchWrite("cached")
        yield b"ours"

    token = bind_caller(current_caller().changed({"write_context": context}))
    try:
        await replace(
            account.accessor(),
            ReplaceRequest(path, body(), MatchWrite(listed["content_hash"])),
        )
        assert await write_condition(path, "put") == MatchWrite("cached")
    finally:
        reset_caller(token)
    assert await account.read("/note.txt") == b"ours"


@pytest.mark.asyncio
async def test_a_replacement_names_the_rev_it_checked(account):
    # The path's spelling and the check both read the metadata Dropbox gave
    # just before another client's upload landed. The upload names the rev
    # that answer gave, so Dropbox refuses it and keeps the newer bytes.
    before = await account.put("/note.txt", b"hello")
    await account.put("/note.txt", b"later")
    await account.run.answer_next("POST", METADATA_ROUTE, 200, before, times=2)
    path = PathSpec.from_str_path("/note.txt")
    await account.run.record_requests("dropbox-api-arg")
    with pytest.raises(StaleWriteError):
        await replace(
            account.accessor(),
            ReplaceRequest(path, b"ours", MatchWrite(before["content_hash"])),
        )
    (sent,) = await account.run.headers("POST", UPLOAD_ROUTE)
    assert json.loads(sent["dropbox-api-arg"])["mode"] == {
        ".tag": "update",
        "update": before["rev"],
    }
    assert await account.read("/note.txt") == b"later"


@pytest.mark.asyncio
async def test_rejected_replacement_closes_started_source(account):
    closed = []
    pulled = []
    path = PathSpec.from_str_path("/note.txt")

    async def body():
        try:
            yield b"head"
            pulled.append(b"tail")
            yield b"tail"
        finally:
            closed.append(True)

    source = body()
    assert await anext(source) == b"head"
    # The name is spelled otherwise there, which refuses the write before
    # its body is read.
    await account.run.answer_next(
        "POST", METADATA_ROUTE, 200, {".tag": "file", "name": "Note.txt"}
    )
    with pytest.raises(FileNotFoundError):
        await replace(
            account.accessor(), ReplaceRequest(path, source, ANY_WRITE)
        )
    assert (closed, pulled) == ([True], [])


# Dropbox's files/upload reference: add mode, the default, never overwrites.
# A file at the path is a conflict (409 path/conflict), the same bytes too
# under strict_conflict; the same bytes without it answer the file as it is.
@pytest.mark.asyncio
async def test_an_add_upload_onto_a_file_is_a_conflict(account):
    await account.put("/a.txt", b"hello")

    async def upload(data, **arg):
        return await account.run.call(
            "POST",
            UPLOAD_ROUTE,
            data=data,
            headers={
                "Dropbox-API-Arg": json.dumps({"path": "/a.txt", **arg}),
                "Content-Type": "application/octet-stream",
            },
        )

    with pytest.raises(AssertionError, match="path/conflict"):
        await upload(b"other", mode="add")
    with pytest.raises(AssertionError, match="path/conflict"):
        await upload(b"other")
    with pytest.raises(AssertionError, match="path/conflict"):
        await upload(b"hello", mode="add", strict_conflict=True)
    assert (await upload(b"hello", mode="add"))["name"] == "a.txt"
    assert await account.read("/a.txt") == b"hello"


MIB = 1024 * 1024
SESSION_ROUTES = [
    "POST /2/files/upload_session/start",
    "POST /2/files/upload_session/finish",
]


# Past 8 MiB a write goes through an upload session. The fake keeps its
# bytes between the calls and commits them at finish on the terms
# files/upload takes, so a create onto a file another writer made is
# refused there and the file stays.
@pytest.mark.asyncio
async def test_a_write_past_8_mib_lands_through_a_session(account):
    path = PathSpec.from_str_path("/big.bin")
    ours = b"x" * (8 * MIB) + b"abcdefg"
    await account.run.record_requests()
    await write(account.accessor(), path, ours)
    sent = await account.run.requests()
    assert [
        line for line in sent if "upload_session" in line
    ] == SESSION_ROUTES
    assert await account.read("/big.bin") == ours
    with pytest.raises(StaleWriteError):
        await replace(
            account.accessor(),
            ReplaceRequest(path, b"y" * (8 * MIB + 1), ABSENT_WRITE),
        )
    assert await account.read("/big.bin") == ours


# A stream goes out as it is read: once more than a chunk has come, the
# session is open while the rest is still to come.
@pytest.mark.asyncio
async def test_a_streamed_write_opens_its_session_before_the_stream_ends(
    account,
):
    seen: list[list[str]] = []

    async def source() -> AsyncIterator[bytes]:
        for _ in range(3):
            yield b"x" * (4 * MIB)
        sent = await account.run.requests()
        seen.append([line for line in sent if "upload_session" in line])
        yield b"tail"

    await account.run.record_requests()
    await write(account.accessor(), PathSpec.from_str_path("/a"), source())
    assert seen == [["POST /2/files/upload_session/start"]]
    assert await account.read("/a") == b"x" * (12 * MIB) + b"tail"


# A stream that fails midway leaves its session unfinished, so nothing
# lands at the path.
@pytest.mark.asyncio
async def test_a_stream_that_fails_midway_leaves_nothing(account):
    async def source() -> AsyncIterator[bytes]:
        yield b"x" * (12 * MIB)
        raise OSError("the source failed")

    with pytest.raises(OSError, match="the source failed"):
        await write(account.accessor(), PathSpec.from_str_path("/a"), source())
    assert await account.names() == []


# A loaded world may hold upload sessions of its own; a new session takes
# an id none of them has.
@pytest.mark.asyncio
async def test_a_session_skips_the_ids_a_loaded_world_holds(account):
    held = [{"id": f"pid_upload_session:{n}"} for n in range(1, 100)]
    await account.run.add_rows({"dropboxUploadSessions": held})
    ours = b"x" * (8 * MIB) + b"abcdefg"
    await write(account.accessor(), PathSpec.from_str_path("/big.bin"), ours)
    assert await account.read("/big.bin") == ours


# append_v2 takes bytes only at the offset the session holds, and none once
# a close ended its appends; a refused append changes nothing, and finish
# still commits a closed session.
@pytest.mark.asyncio
async def test_a_session_refuses_an_append_at_another_offset_or_closed(
    account,
):
    async def session(action, arg, data):
        return await account.run.call(
            "POST",
            f"/2/files/upload_session/{action}",
            data=data,
            headers={
                "Dropbox-API-Arg": json.dumps(arg),
                "Content-Type": "application/octet-stream",
            },
        )

    opened = await session("start", {"close": False}, b"ab")
    at = {"session_id": opened["session_id"]}
    with pytest.raises(AssertionError, match="incorrect_offset"):
        await session(
            "append_v2", {"cursor": {**at, "offset": 0}, "close": False}, b"x"
        )
    await session(
        "append_v2", {"cursor": {**at, "offset": 2}, "close": True}, b"cd"
    )
    with pytest.raises(AssertionError, match="closed"):
        await session(
            "append_v2", {"cursor": {**at, "offset": 4}, "close": False}, b"x"
        )
    commit = {"path": "/s.txt", "mode": "add", "strict_conflict": True}
    await session(
        "finish", {"cursor": {**at, "offset": 4}, "commit": commit}, b""
    )
    assert await account.read("/s.txt") == b"abcd"


@pytest.mark.asyncio
async def test_write_uploads_through_subfolder_root(account):
    await account.mkdir("/Team/data")
    await write(
        account.accessor("/Team/data"),
        PathSpec.from_str_path("/note.txt"),
        b"hi",
    )
    assert await account.read("/Team/data/note.txt") == b"hi"


@pytest.mark.asyncio
async def test_write_of_a_path_past_ascii(account):
    # Dropbox-API-Arg is a header, so a name past ASCII travels escaped.
    await write(account.accessor(), PathSpec.from_str_path("/你好.txt"), b"hi")
    assert await account.names() == ["你好.txt"]
    assert await account.read("/你好.txt") == b"hi"


@pytest.mark.asyncio
async def test_create_uploads_empty_bytes(account):
    await create(account.accessor(), PathSpec.from_str_path("/new.txt"))
    assert await account.read("/new.txt") == b""


@pytest.mark.asyncio
@pytest.mark.parametrize("token", ["h5", None], ids=["agrees", "empty-reply"])
async def test_write_records_the_reply_token(account, token):
    # Dropbox's own upload reply with its content_hash replaced by "h5", a
    # token no local hash produces; or a reply with no body.
    reply = await account.put("/other.txt", b"hello")
    body = None if token is None else {**reply, "content_hash": token}
    plan = {
        "method": "POST",
        "route": UPLOAD_ROUTE,
        "status": 200,
        "body": body,
    }
    await account.run.call("POST", "/_world/faults", json={"plans": [plan]})
    scope = RecordingScope()
    try:
        await write(
            account.accessor(), PathSpec.from_str_path("/note.txt"), b"hello"
        )
    finally:
        scope.close()
    rows = [
        (r.op, r.path, r.bytes, r.fingerprint, r.revision)
        for r in scope.records
    ]
    assert rows == [("write", "/note.txt", 5, token, None)]
