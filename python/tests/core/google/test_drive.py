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

from collections.abc import AsyncIterator
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

from mirage.core.google.client import TokenManager
from mirage.core.google.config import GoogleConfig
from mirage.core.google.constants import ITEM_FIELDS
from mirage.core.google.drive import (
    DEFAULT_UPLOAD_MIME,
    _multipart_related,
    delete_file,
    download_file,
    download_revision,
    get_file,
    list_changes,
    list_files,
    list_shared_drives,
    search_files,
    start_page_token,
    storage_quota,
    update_file_content,
    upload_file,
)
from mirage.io.types import materialize


@pytest.fixture
def config():
    return GoogleConfig(
        client_id="test-id",
        client_secret="test-secret",
        refresh_token="test-refresh",
    )


@pytest.fixture
def token_manager(config):
    mgr = TokenManager(config)
    mgr._access_token = "fake-token"
    mgr._expires_at = 9999999999
    return mgr


@pytest.mark.asyncio
async def test_list_files(token_manager):
    mock_response = {
        "files": [
            {"id": "f1", "name": "doc.txt", "mimeType": "text/plain"},
            {
                "id": "f2",
                "name": "sheet",
                "mimeType": "application/vnd.google-apps.spreadsheet",
            },
        ],
    }
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        return_value=mock_response,
    ) as mock_get:
        result = await list_files(token_manager, folder_id="folder123")
        assert len(result) == 2
        assert result[0]["id"] == "f1"
        call_kwargs = mock_get.call_args
        params = call_kwargs.kwargs["params"]
        assert "'folder123' in parents" in params["q"]
        assert "trashed=false" in params["q"]
        assert params["pageSize"] == 1000


@pytest.mark.asyncio
async def test_list_files_shared_drive_sets_corpus_params(token_manager):
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        return_value={"files": []},
    ) as mock_get:
        await list_files(
            token_manager, folder_id="folder123", drive_id="drive123"
        )

    params = mock_get.call_args.kwargs["params"]
    assert params["corpora"] == "drive"
    assert params["driveId"] == "drive123"
    assert params["includeItemsFromAllDrives"] == "true"
    assert params["supportsAllDrives"] == "true"


@pytest.mark.asyncio
async def test_list_files_stops_at_an_empty_token_on_my_drive(token_manager):
    pages = [{"files": None, "nextPageToken": ""}]
    with patch(
        "mirage.core.google.drive.google_get", side_effect=pages
    ) as get:
        assert await list_files(token_manager, "root", drive_id="") == []
    get.assert_awaited_once()
    params = get.await_args.kwargs["params"]
    assert "driveId" not in params
    assert "corpora" not in params


@pytest.mark.asyncio
async def test_list_shared_drives_paginates(token_manager):
    responses = [
        {
            "drives": [{"id": "drive1", "name": "Team"}],
            "nextPageToken": "next",
        },
        {
            "drives": [{"id": "drive2", "name": "Projects"}],
            "nextPageToken": "",
        },
    ]
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        side_effect=responses,
    ) as mock_get:
        result = await list_shared_drives(token_manager)

    assert result == [
        {"id": "drive1", "name": "Team"},
        {"id": "drive2", "name": "Projects"},
    ]
    assert mock_get.call_count == 2
    assert mock_get.call_args_list[0].kwargs["params"]["pageSize"] == 100
    assert "pageToken" not in mock_get.call_args_list[0].kwargs["params"]
    assert mock_get.call_args_list[1].kwargs["params"]["pageToken"] == "next"


@pytest.mark.asyncio
async def test_download_file(token_manager):
    content = b"file content bytes"
    with patch(
        "mirage.core.google.drive.google_get_bytes",
        new_callable=AsyncMock,
        return_value=content,
    ) as mock_get:
        result = await download_file(token_manager, "file123")
        assert result == content
        assert "supportsAllDrives=true" in mock_get.call_args.args[1]


@pytest.mark.asyncio
async def test_delete_file_supports_shared_drives(token_manager):
    with patch(
        "mirage.core.google.drive.google_delete",
        new_callable=AsyncMock,
    ) as mock_delete:
        await delete_file(token_manager, "file123")

    assert "supportsAllDrives=true" in mock_delete.call_args.args[1]


@pytest.mark.asyncio
async def test_list_files_stops_at_the_first_matching_name(token_manager):
    page = {"files": [{"id": "f1", "name": "it's"}], "nextPageToken": "p2"}
    with patch(
        "mirage.core.google.drive.google_get", side_effect=[page]
    ) as get:
        files = await list_files(
            token_manager, "root", names=["it's", "other"], limit=1
        )
    assert files == page["files"]
    get.assert_awaited_once()
    params = get.await_args.kwargs["params"]
    assert params["pageSize"] == 1
    assert params["q"] == (
        "'root' in parents and (name='it\\'s' or name='other') and trashed=false"
    )


@pytest.mark.asyncio
async def test_list_files_asks_for_both_content_tokens(token_manager):
    """The listing is where the freshness probe gets its token.

    `_probe` stats with an empty index, so stat misses and warms through the
    parent readdir, which is this call. Without these two fields the probe's
    stat falls to modifiedTime while the read stamps an md5, and a `fresh`
    gdrive mount evicts and refetches on every read.

    Asserted against the literal `files(...)` segment rather than the
    constant, because a constant-identity assertion moves with the constant
    and none of this repo's four gdrive fakes honours a `fields` mask -- so
    this is the only thing that catches a reverted FIELDS.
    """
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"files": []}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await list_files(token_manager=token_manager, folder_id="root")

    fields = captured["params"]["fields"]
    inner = fields[fields.index("files(") + len("files(") :]
    assert "md5Checksum" in inner
    assert "headRevisionId" in inner


@pytest.mark.asyncio
async def test_get_file_asks_for_both_content_tokens_unwrapped(token_manager):
    """`stat_from_api`'s input needs the same two fields, shaped differently.

    A files.get response is a bare File resource, so its mask is top-level:
    wrapping these in `files(...)` here would ask for a field the response
    has no room for and Drive would return neither, silently.
    """
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"id": "f1"}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await get_file(token_manager, "f1")

    fields = captured["params"]["fields"]
    assert "md5Checksum" in fields
    assert "headRevisionId" in fields
    assert "files(" not in fields
    assert "trashed" in fields


@pytest.mark.asyncio
async def test_search_files_asks_full_text_under_the_parents(token_manager):
    pages = [
        {"files": [{"id": "f1"}], "nextPageToken": "p2"},
        {
            "files": [{"id": "f2"}],
            "incompleteSearch": True,
            "nextPageToken": "",
        },
    ]
    seen: list[dict] = []

    async def fake_get(tm, url, params=None):
        seen.append(dict(params or {}))
        return pages[len(seen) - 1]

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        ids, complete = await search_files(
            token_manager, "it's", ["root", "f9"]
        )
    assert ids == ["f1", "f2"]
    assert complete is False
    assert seen[0]["q"] == (
        "fullText contains 'it\\'s' and trashed=false"
        " and ('root' in parents or 'f9' in parents)"
    )
    assert seen[0]["corpora"] == "allDrives"
    assert seen[0]["pageSize"] == 1000
    assert "orderBy" not in seen[0]
    assert seen[1]["pageToken"] == "p2"


@pytest.mark.asyncio
async def test_changes_need_a_start_token(token_manager):
    with patch("mirage.core.google.drive.google_get", return_value={}):
        with pytest.raises(RuntimeError, match="missing startPageToken"):
            await start_page_token(token_manager)


@pytest.mark.asyncio
async def test_changes_stop_before_requesting_a_missing_token(token_manager):
    with patch("mirage.core.google.drive.google_get", side_effect=[{}]) as get:
        with pytest.raises(
            RuntimeError, match="missing newStartPageToken or nextPageToken"
        ):
            await list_changes(token_manager, "p1")
    get.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "page",
    [
        None,
        {"changes": None, "newStartPageToken": "p2"},
        {"changes": {"fileId": "f1"}, "newStartPageToken": "p2"},
    ],
)
async def test_changes_reject_malformed_pages(token_manager, page):
    with patch("mirage.core.google.drive.google_get", return_value=page):
        with pytest.raises(RuntimeError, match="malformed changes page"):
            await list_changes(token_manager, "p1")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad",
    [
        None,
        [],
        {},
        {"fileId": 1},
        {"fileId": "f2", "removed": "false"},
        {"fileId": "f2", "file": []},
    ],
)
async def test_changes_stop_at_a_bad_row_before_following_the_cursor(
    token_manager, bad
):
    page = {"changes": [{"fileId": "f1"}, bad], "nextPageToken": "p2"}
    with patch(
        "mirage.core.google.drive.google_get", side_effect=[page]
    ) as get:
        with pytest.raises(RuntimeError, match="malformed change row"):
            await list_changes(token_manager, "p1")
    get.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fields",
    [
        {"parents": {}},
        {"parents": "root"},
        {"parents": None},
        {"parents": ["root", None]},
        {"parents": [""]},
        {"name": None},
        {"id": "other"},
        {"trashed": "false"},
        {"mimeType": []},
        {"driveId": 1},
        {"modifiedTime": False},
    ],
)
async def test_changes_reject_bad_file_metadata_on_the_last_page(
    token_manager, fields
):
    item = {"id": "f2", "name": "x", "parents": ["root"], **fields}
    page = {
        "changes": [{"fileId": "f1"}, {"fileId": "f2", "file": item}],
        "newStartPageToken": "p2",
    }
    with patch("mirage.core.google.drive.google_get", return_value=page):
        with pytest.raises(RuntimeError, match="malformed change row"):
            await list_changes(token_manager, "p1")


@pytest.mark.asyncio
async def test_changes_reject_a_checkpoint_after_a_partial_walk(token_manager):
    pages = [
        {"changes": [{"fileId": "f1"}], "nextPageToken": "p2"},
        {"changes": [None, {"fileId": "f2"}], "newStartPageToken": "p3"},
    ]
    with patch(
        "mirage.core.google.drive.google_get", side_effect=pages
    ) as get:
        with pytest.raises(RuntimeError, match="malformed change row"):
            await list_changes(token_manager, "p1")
    assert get.await_count == 2


@pytest.mark.asyncio
async def test_changes_follow_the_cursor_to_the_next_start(token_manager):
    drive = {"changeType": "drive"}
    root = {"fileId": "root", "file": {"id": "root", "name": "My Drive"}}
    orphan = {"fileId": "f0", "file": {"id": "f0", "name": "x", "parents": []}}
    added = {
        "fileId": "f1",
        "file": {"id": "f1", "name": "y", "parents": ["root"]},
    }
    removed = {"fileId": "f2", "removed": True}
    pages = [
        {"changes": [drive, root, orphan, added], "nextPageToken": "p2"},
        {"changes": [removed], "nextPageToken": "p3"},
        {"newStartPageToken": "p4"},
    ]
    with patch(
        "mirage.core.google.drive.google_get", side_effect=pages
    ) as get:
        found, start = await list_changes(token_manager, "p1")
    assert found == [drive, root, orphan, added, removed]
    assert start == "p4"
    assert [
        call.kwargs["params"]["pageToken"] for call in get.await_args_list
    ] == ["p1", "p2", "p3"]


@pytest.mark.asyncio
async def test_download_revision_hits_revision_url(token_manager):
    with patch(
        "mirage.core.google.drive.google_get_bytes",
        new_callable=AsyncMock,
        return_value=b"old",
    ) as get_bytes:
        data = await download_revision(token_manager, "f1", "r1")
    assert data == b"old"
    assert "/files/f1/revisions/r1?alt=media" in get_bytes.await_args.args[1]


@pytest.mark.asyncio
async def test_get_file_sends_the_fields_it_is_asked_for(token_manager):
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        return_value={"md5Checksum": "m5"},
    ) as get:
        item = await get_file(token_manager, "f1", "sha1Checksum,md5Checksum")
    assert item == {"md5Checksum": "m5"}
    assert get.await_args.args[1].endswith("/files/f1")
    assert get.await_args.kwargs["params"] == {
        "fields": "sha1Checksum,md5Checksum",
        "supportsAllDrives": "true",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("about", "quota"),
    [
        (
            {"storageQuota": {"limit": "10", "usage": "4"}},
            {"limit": "10", "usage": "4"},
        ),
        ({"storageQuota": None}, {}),
        ({}, {}),
    ],
    ids=["quota", "null", "absent"],
)
async def test_storage_quota_reads_the_about_resource(
    token_manager, about, quota
):
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        return_value=about,
    ) as get:
        assert await storage_quota(token_manager) == quota
    assert get.await_args.args[1].endswith("/about")
    assert get.await_args.kwargs["params"] == {"fields": "storageQuota"}


def test_multipart_boundary_depends_only_on_the_parts():
    metadata = {"name": "a.txt", "parents": ["root"]}
    first, first_type = _multipart_related(metadata, b"payload", "text/plain")
    again, again_type = _multipart_related(metadata, b"payload", "text/plain")
    other, other_type = _multipart_related(metadata, b"other", "text/plain")
    assert (first, first_type) == (again, again_type)
    assert other_type != first_type
    boundary = first_type.removeprefix("multipart/related; boundary=")
    assert len(boundary) == 32
    assert boundary.encode() not in b"payload"
    assert first.count(f"--{boundary}".encode()) == 3


UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
MIB = 1024 * 1024


async def _pieces(data: bytes) -> AsyncIterator[bytes]:
    for at in range(0, len(data), MIB):
        yield data[at : at + MIB]


# Drive takes at most 5 MB in one multipart or media request (its upload
# guide, not probed), so past 4 MiB an upload goes resumable, from bytes or
# a stream alike.
@pytest.mark.asyncio
@pytest.mark.parametrize("updating", [False, True], ids=["create", "update"])
@pytest.mark.parametrize("streamed", [False, True], ids=["bytes", "stream"])
@pytest.mark.parametrize("size", [4 * MIB, 4 * MIB + 1])
async def test_a_drive_upload_past_4_mib_goes_resumable(
    token_manager, updating, streamed, size
):
    payload = b"a" * size
    data = _pieces(payload) if streamed else payload
    resumed: list[bytes] = []

    async def resumable(*args: Any) -> dict[str, Any]:
        resumed.append(await materialize(args[4]))
        return {"id": "resumed"}

    with (
        patch(
            "mirage.core.google.drive.google_resumable",
            new=AsyncMock(side_effect=resumable),
        ) as resume,
        patch(
            "mirage.core.google.drive.google_send_bytes",
            new_callable=AsyncMock,
            return_value={"id": "sent"},
        ) as single,
    ):
        if updating:
            reply = await update_file_content(token_manager, "f1", data)
        else:
            reply = await upload_file(token_manager, "a.txt", "p1", data)
    if size <= 4 * MIB:
        assert reply == {"id": "sent"}
        resume.assert_not_awaited()
        body = single.await_args.args[3]
        assert body == payload if updating else payload in body
        return
    assert reply == {"id": "resumed"}
    single.assert_not_awaited()
    args = resume.await_args.args
    assert args[:4] == (
        (token_manager, "PATCH", f"{UPLOAD}/f1", {})
        if updating
        else (
            token_manager,
            "POST",
            UPLOAD,
            {"name": "a.txt", "parents": ["p1"]},
        )
    )
    # Every byte goes on to the session, the ones read to choose it first.
    assert resumed == [payload]
    assert args[5:] == (
        DEFAULT_UPLOAD_MIME,
        {"supportsAllDrives": "true", "fields": ITEM_FIELDS},
    )


# A session that fails to open leaves no source half read: the rest of it
# is closed.
@pytest.mark.asyncio
async def test_a_session_that_fails_to_open_closes_the_rest(token_manager):
    closed: list[bool] = []

    async def source() -> AsyncIterator[bytes]:
        try:
            yield b"a" * (5 * MIB)
            yield b"b"
        finally:
            closed.append(True)

    failing = AsyncMock(side_effect=RuntimeError("no session"))
    with patch("mirage.core.google.drive.google_resumable", new=failing):
        with pytest.raises(RuntimeError, match="no session"):
            await upload_file(token_manager, "a.txt", "p1", source())
    assert closed == [True]
