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
from mirage.core.google.drive import (
    DEFAULT_UPLOAD_MIME,
    ITEM_FIELDS,
    _multipart_related,
    delete_file,
    download_file,
    download_revision,
    get_file,
    list_all_files,
    list_files,
    list_shared_drives,
    search_files,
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
async def test_list_shared_drives_paginates(token_manager):
    responses = [
        {
            "drives": [{"id": "drive1", "name": "Team"}],
            "nextPageToken": "next",
        },
        {
            "drives": [{"id": "drive2", "name": "Projects"}],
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
    assert "pageToken" not in mock_get.call_args_list[0].kwargs["params"]
    assert mock_get.call_args_list[1].kwargs["params"]["pageToken"] == "next"


@pytest.mark.asyncio
async def test_list_all_files(token_manager):
    page1 = {
        "files": [{"id": "f1", "name": "a.txt", "mimeType": "text/plain"}],
        "nextPageToken": "token2",
    }
    page2 = {
        "files": [{"id": "f2", "name": "b.txt", "mimeType": "text/plain"}],
    }
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        side_effect=[page1, page2],
    ):
        result, complete = await list_all_files(token_manager)
        assert len(result) == 2
        assert result[0]["id"] == "f1"
        assert result[1]["id"] == "f2"
        assert complete is True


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
async def test_list_all_files_with_modified_range(token_manager):
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"files": []}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await list_all_files(
            token_manager=token_manager,
            mime_type="application/vnd.google-apps.document",
            modified_after="2026-05-01T00:00:00Z",
            modified_before="2026-06-01T00:00:00Z",
        )

    q = captured["params"]["q"]
    assert "modifiedTime >= '2026-05-01T00:00:00Z'" in q
    assert "modifiedTime < '2026-06-01T00:00:00Z'" in q
    assert "mimeType='application/vnd.google-apps.document'" in q
    assert "trashed=false" in q


@pytest.mark.asyncio
async def test_list_all_files_searches_every_corpus(token_manager):
    """The g* mounts must see Shared Drive files, like gdrive does.

    Without the all-drives triple Drive answers from the user corpus only,
    so the same account sees a Shared Drive spreadsheet under gdrive and
    not under gsheets, with no error to explain the difference.
    """
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"files": []}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await list_all_files(token_manager=token_manager)

    params = captured["params"]
    assert params["corpora"] == "allDrives"
    assert params["includeItemsFromAllDrives"] == "true"
    assert params["supportsAllDrives"] == "true"
    # allDrives is the union of every corpus, so naming one contradicts it.
    assert "driveId" not in params
    # incompleteSearch is a partial-response field: unasked for, unreturned.
    assert params["fields"].startswith("incompleteSearch,")


@pytest.mark.asyncio
async def test_list_all_files_reports_an_incomplete_search(token_manager):
    """A corpus Drive gave up on makes the whole listing short.

    The flag can arrive on any page, so it must survive pagination: the
    caller uses it to decide whether the listing may be cached as a
    directory.
    """
    page1 = {
        "files": [{"id": "f1", "name": "a.txt"}],
        "incompleteSearch": True,
        "nextPageToken": "token2",
    }
    page2 = {"files": [{"id": "f2", "name": "b.txt"}]}
    with patch(
        "mirage.core.google.drive.google_get",
        new_callable=AsyncMock,
        side_effect=[page1, page2],
    ):
        result, complete = await list_all_files(token_manager)
    assert [f["id"] for f in result] == ["f1", "f2"]
    assert complete is False


@pytest.mark.asyncio
async def test_list_all_files_without_range_omits_clauses(token_manager):
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"files": []}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await list_all_files(token_manager=token_manager)

    q = captured["params"].get("q")
    if q is None:
        return
    assert "modifiedTime" not in q


@pytest.mark.asyncio
async def test_list_files_with_modified_range(token_manager):
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"files": []}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await list_files(
            token_manager=token_manager,
            folder_id="root",
            modified_after="2026-05-01T00:00:00Z",
        )

    q = captured["params"]["q"]
    assert "'root' in parents" in q
    assert "modifiedTime >= '2026-05-01T00:00:00Z'" in q
    assert "modifiedTime <" not in q


@pytest.mark.asyncio
async def test_list_files_with_full_modified_range(token_manager):
    captured = {}

    async def fake_get(token_manager, url, params=None):
        captured["params"] = params
        return {"files": []}

    with patch("mirage.core.google.drive.google_get", new=fake_get):
        await list_files(
            token_manager=token_manager,
            folder_id="root",
            modified_after="2026-05-01T00:00:00Z",
            modified_before="2026-06-01T00:00:00Z",
        )

    q = captured["params"]["q"]
    assert "'root' in parents" in q
    assert "modifiedTime >= '2026-05-01T00:00:00Z'" in q
    assert "modifiedTime < '2026-06-01T00:00:00Z'" in q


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
    assert "owners" in fields
    assert "trashed" in fields


@pytest.mark.asyncio
async def test_search_files_asks_full_text_under_the_parents(token_manager):
    pages = [
        {"files": [{"id": "f1"}], "nextPageToken": "p2"},
        {"files": [{"id": "f2"}], "incompleteSearch": True},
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
    assert "orderBy" not in seen[0]
    assert seen[1]["pageToken"] == "p2"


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
