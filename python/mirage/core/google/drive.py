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
import json
from collections.abc import AsyncGenerator, Sequence
from contextlib import aclosing
from typing import Any, Required, TypedDict, cast

from mirage.core.google.client import (
    TokenManager,
    drive_base,
    drive_upload_base,
    google_delete,
    google_get,
    google_get_bytes,
    google_get_stream,
    google_patch,
    google_post,
    google_resumable,
    google_send_bytes,
)
from mirage.core.google.constants import SIMPLE_UPLOAD_MAX
from mirage.io.cooperative import chunks
from mirage.io.stream import async_chain
from mirage.io.types import ByteSource
from mirage.types import JsonValue
from mirage.utils.ranges import ByteWindow
from mirage.utils.records import string_of


class DriveFile(TypedDict, total=False):
    id: Required[str]
    name: str
    mimeType: str
    driveId: str
    size: str
    quotaBytesUsed: str
    createdTime: str
    modifiedTime: str
    md5Checksum: str
    sha1Checksum: str
    sha256Checksum: str
    headRevisionId: str
    trashed: bool
    capabilities: dict[str, bool]
    parents: list[str]


class ListResponse(TypedDict, total=False):
    files: list[DriveFile]
    nextPageToken: str
    incompleteSearch: bool


class SharedDrive(TypedDict):
    id: str
    name: str


class DriveChange(TypedDict, total=False):
    changeType: str
    fileId: str
    removed: bool
    file: DriveFile


# md5Checksum and headRevisionId are a file's token (`drive_fingerprint`).
FIELDS = (
    "nextPageToken,"
    "files(id,name,mimeType,driveId,size,quotaBytesUsed,"
    "createdTime,modifiedTime,md5Checksum,headRevisionId,"
    "capabilities/canEdit,parents)"
)

DRIVE_FIELDS = "nextPageToken,drives(id,name)"
FILE_PAGE_SIZE = 1000

MIME_TO_EXT = {
    "application/vnd.google-apps.document": ".gdoc.json",
    "application/vnd.google-apps.spreadsheet": ".gsheet.json",
    "application/vnd.google-apps.presentation": ".gslide.json",
}


def escape_query_value(value: str) -> str:
    """Escape a value for a Drive API query string literal.

    Args:
        value (str): raw name or literal.
    """
    return value.replace("\\", "\\\\").replace("'", "\\'")


async def list_files(
    token_manager: TokenManager,
    folder_id: str,
    drive_id: str | None = None,
    limit: int | None = None,
    names: Sequence[str] = (),
) -> list[DriveFile]:
    """List a folder's untrashed children.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        folder_id (str): parent folder ID or "root".
        drive_id (str | None): shared drive ID when listing inside a shared
            drive.
        limit (int | None): stop paging once this many files are in hand.
        names (Sequence[str]): keep only the items holding one of these
            exact names; empty keeps every name.

    Returns:
        list[dict]: file metadata dicts.
    """
    parts = [f"'{folder_id}' in parents"]
    if names:
        either = " or ".join(f"name='{escape_query_value(n)}'" for n in names)
        parts.append(f"({either})")
    parts.append("trashed=false")
    return await _query_files(
        token_manager, " and ".join(parts), drive_id, limit
    )


async def list_children(
    token_manager: TokenManager,
    folder_ids: list[str],
    drive_id: str | None,
    limit: int | None = None,
) -> list[DriveFile]:
    """The untrashed children of several folders of one corpus, from one
    query (``'a' in parents or 'b' in parents``), in the order a listing
    of each folder returns them.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        folder_ids (list[str]): the folders.
        drive_id (str | None): their shared drive, None for My Drive.
        limit (int | None): stop once this many files are in hand.
    """
    parents = " or ".join(
        f"'{escape_query_value(folder_id)}' in parents"
        for folder_id in folder_ids
    )
    return await _query_files(
        token_manager,
        f"({parents}) and trashed=false",
        drive_id,
        limit,
    )


async def _query_files(
    token_manager: TokenManager,
    q: str,
    drive_id: str | None,
    limit: int | None,
) -> list[DriveFile]:
    """The files a query names, newest first, a page at a time.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        q (str): the Drive query.
        drive_id (str | None): the shared drive searched, None for My
            Drive.
        limit (int | None): stop once this many files are in hand.
    """
    files: list[DriveFile] = []
    page_size = FILE_PAGE_SIZE if limit is None else min(FILE_PAGE_SIZE, limit)
    page_token: str | None = None
    while True:
        params: dict[str, str | int] = {
            "q": q,
            "fields": FIELDS,
            "pageSize": page_size,
            "orderBy": "modifiedTime desc",
        }
        if drive_id:
            params["corpora"] = "drive"
            params["driveId"] = drive_id
            params["includeItemsFromAllDrives"] = "true"
            params["supportsAllDrives"] = "true"
        if page_token:
            params["pageToken"] = page_token
        url = f"{drive_base(token_manager)}/files"
        data = cast(
            ListResponse, await google_get(token_manager, url, params=params)
        )
        files.extend(data.get("files") or [])
        if limit is not None and len(files) >= limit:
            break
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    return files


async def list_shared_drives(token_manager: TokenManager) -> list[SharedDrive]:
    """List shared drives visible to the authenticated user.

    Args:
        token_manager (TokenManager): OAuth2 token manager.

    Returns:
        list[dict]: shared drive metadata dicts.
    """
    drives: list[SharedDrive] = []
    page_token: str | None = None
    while True:
        params: dict[str, str | int] = {
            "fields": DRIVE_FIELDS,
            "pageSize": 100,
        }
        if page_token:
            params["pageToken"] = page_token
        url = f"{drive_base(token_manager)}/drives"
        data = await google_get(token_manager, url, params=params)
        drives.extend(data.get("drives") or [])
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    return drives


async def search_files(
    token_manager: TokenManager,
    text: str,
    parent_ids: list[str],
) -> tuple[list[str], bool]:
    """Ids of the files in ``parent_ids`` Drive full-text search names.

    Drive sorts no ``fullText`` query, so none is asked for.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        text (str): the text searched for.
        parent_ids (list[str]): the folders whose children are searched,
            or none for every folder.

    Returns:
        tuple[list[str], bool]: the file ids, and whether Drive searched
        every corpus it was asked for.
    """
    parts = [
        f"fullText contains '{escape_query_value(text)}'",
        "trashed=false",
    ]
    if parent_ids:
        parents = " or ".join(
            f"'{escape_query_value(p)}' in parents" for p in parent_ids
        )
        parts.append(f"({parents})")
    q = " and ".join(parts)
    ids: list[str] = []
    complete = True
    page_token: str | None = None
    while True:
        params: dict[str, str | int] = {
            "q": q,
            "fields": "nextPageToken,incompleteSearch,files(id)",
            "pageSize": FILE_PAGE_SIZE,
            "corpora": "allDrives",
            "includeItemsFromAllDrives": "true",
            "supportsAllDrives": "true",
        }
        if page_token:
            params["pageToken"] = page_token
        url = f"{drive_base(token_manager)}/files"
        data = cast(
            ListResponse, await google_get(token_manager, url, params=params)
        )
        ids.extend(f["id"] for f in data.get("files") or [])
        if data.get("incompleteSearch"):
            complete = False
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    return ids, complete


async def delete_file(
    token_manager: TokenManager,
    file_id: str,
) -> None:
    """Permanently delete a Drive file.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
    """
    url = f"{drive_base(token_manager)}/files/{file_id}?supportsAllDrives=true"
    await google_delete(token_manager, url)


async def download_file(
    token_manager: TokenManager,
    file_id: str,
    window: ByteWindow | None = None,
) -> bytes:
    """Download a regular file from Drive.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
        window (ByteWindow | None): the byte window to fetch, or None
            for all of it.

    Returns:
        bytes: file content.
    """
    return await google_get_bytes(
        token_manager, _media_url(token_manager, file_id), window
    )


def download_file_stream(
    token_manager: TokenManager, file_id: str
) -> AsyncGenerator[bytes, None]:
    """Stream a regular file from Drive as it downloads.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
    """
    return google_get_stream(token_manager, _media_url(token_manager, file_id))


def _media_url(token_manager: TokenManager, file_id: str) -> str:
    return (
        f"{drive_base(token_manager)}/files/{file_id}"
        "?alt=media&supportsAllDrives=true"
    )


async def download_revision(
    token_manager: TokenManager,
    file_id: str,
    revision_id: str,
    window: ByteWindow | None = None,
) -> bytes:
    """Download a pinned revision's content (binary files only).

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
        revision_id (str): revision ID to read.
        window (ByteWindow | None): the byte window to fetch, or None
            for all of it.
    """
    return await google_get_bytes(
        token_manager,
        _revision_url(token_manager, file_id, revision_id),
        window,
    )


def download_revision_stream(
    token_manager: TokenManager, file_id: str, revision_id: str
) -> AsyncGenerator[bytes, None]:
    """Stream a pinned revision's content as it downloads.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
        revision_id (str): revision ID to read.
    """
    return google_get_stream(
        token_manager, _revision_url(token_manager, file_id, revision_id)
    )


def _revision_url(
    token_manager: TokenManager, file_id: str, revision_id: str
) -> str:
    return (
        f"{drive_base(token_manager)}/files/{file_id}"
        f"/revisions/{revision_id}?alt=media"
    )


FOLDER_MIME = "application/vnd.google-apps.folder"
ITEM_FIELDS = (
    "id,name,mimeType,driveId,size,quotaBytesUsed,"
    "createdTime,modifiedTime,md5Checksum,headRevisionId,parents,trashed"
)
DEFAULT_UPLOAD_MIME = "application/octet-stream"


def _multipart_related(
    metadata: dict[str, Any], data: bytes, mime_type: str
) -> tuple[bytes, str]:
    meta = json.dumps(metadata).encode()
    parts = hashlib.sha256(meta).hexdigest() + hashlib.sha256(data).hexdigest()
    boundary = hashlib.sha256(parts.encode()).hexdigest()[:32]
    body = (
        (
            f"--{boundary}\r\n"
            "Content-Type: application/json; charset=UTF-8\r\n\r\n"
        ).encode()
        + meta
        + f"\r\n--{boundary}\r\nContent-Type: {mime_type}\r\n\r\n".encode()
        + data
        + f"\r\n--{boundary}--\r\n".encode()
    )
    return body, f"multipart/related; boundary={boundary}"


# What a change read names of each file: enough to place it on a Drive
# mount and to tell a new file from an edited one.
CHANGE_FIELDS = (
    "nextPageToken,newStartPageToken,changes(changeType,fileId,removed,"
    "file(id,name,mimeType,driveId,createdTime,modifiedTime,parents,"
    "trashed))"
)


async def start_page_token(token_manager: TokenManager) -> str:
    """The changes page token at the present, which lists nothing.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
    """
    url = f"{drive_base(token_manager)}/changes/startPageToken"
    data = await google_get(
        token_manager, url, params={"supportsAllDrives": "true"}
    )
    token = string_of(data, "startPageToken")
    if not token:
        raise RuntimeError("gdrive: response missing startPageToken")
    return token


def _valid_change(row: JsonValue) -> bool:
    """A bad parent can hide a file while the cursor advances. Roots
    and unparented files can legitimately have no parents.
    """
    if not isinstance(row, dict):
        return False
    if "removed" in row and not isinstance(row["removed"], bool):
        return False
    file_id = string_of(row, "fileId")
    if row.get("changeType") != "drive" and not file_id:
        return False
    item = row.get("file")
    if item is None:
        return True
    if not isinstance(item, dict) or item.get("id", file_id) != file_id:
        return False
    if not string_of(item, "name") or not isinstance(
        item.get("trashed", False), bool
    ):
        return False
    for key in ("mimeType", "driveId", "createdTime", "modifiedTime"):
        if key in item and not isinstance(item[key], str):
            return False
    parents = item.get("parents", [])
    return isinstance(parents, list) and all(
        isinstance(parent, str) and parent != "" for parent in parents
    )


async def list_changes(
    token_manager: TokenManager, page_token: str
) -> tuple[list[DriveChange], str]:
    """Every change since ``page_token`` across the account's drives,
    and the token the next read starts from.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        page_token (str): Where the last read ended.
    """
    url = f"{drive_base(token_manager)}/changes"
    found: list[DriveChange] = []
    token = page_token
    while True:
        data = await google_get(
            token_manager,
            url,
            params={
                "pageToken": token,
                "fields": CHANGE_FIELDS,
                "pageSize": 1000,
                "includeItemsFromAllDrives": "true",
                "supportsAllDrives": "true",
            },
        )
        if not isinstance(data, dict):
            raise RuntimeError("gdrive: malformed changes page")
        rows = data.get("changes", [])
        if not isinstance(rows, list):
            raise RuntimeError("gdrive: malformed changes page")
        for row in rows:
            if not _valid_change(row):
                raise RuntimeError("gdrive: malformed change row")
            found.append(cast(DriveChange, row))
        start = string_of(data, "newStartPageToken")
        if start:
            return found, start
        token = string_of(data, "nextPageToken")
        if not token:
            raise RuntimeError(
                "gdrive: response missing newStartPageToken or nextPageToken"
            )


async def get_file(
    token_manager: TokenManager, file_id: str, fields: str = ITEM_FIELDS
) -> dict[str, Any]:
    """Fetch a single file's metadata.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
        fields (str): the fields Drive returns, a listing's by default.

    Returns:
        dict: file metadata.
    """
    url = f"{drive_base(token_manager)}/files/{file_id}"
    return await google_get(
        token_manager,
        url,
        params={
            "fields": fields,
            "supportsAllDrives": "true",
        },
    )


async def storage_quota(token_manager: TokenManager) -> dict[str, Any]:
    """The account's ``storageQuota``, empty when Drive gives none.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
    """
    about = await google_get(
        token_manager,
        f"{drive_base(token_manager)}/about",
        params={"fields": "storageQuota"},
    )
    return about.get("storageQuota") or {}


async def create_folder(
    token_manager: TokenManager, name: str, parent_id: str
) -> dict[str, Any]:
    """Create a Drive folder.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        name (str): folder name.
        parent_id (str): parent folder ID.

    Returns:
        dict: created folder metadata.
    """
    url = (
        f"{drive_base(token_manager)}/files"
        f"?supportsAllDrives=true&fields={ITEM_FIELDS}"
    )
    return await google_post(
        token_manager,
        url,
        {
            "name": name,
            "mimeType": FOLDER_MIME,
            "parents": [parent_id],
        },
    )


async def _upload(
    token_manager: TokenManager,
    method: str,
    url: str,
    metadata: dict[str, Any],
    data: ByteSource,
    mime_type: str,
) -> dict[str, Any]:
    """Send a file's bytes as they are read, by the protocol Drive's
    upload guide picks for them: a payload that ends within
    ``SIMPLE_UPLOAD_MAX`` goes in one request, multipart when there is
    metadata to send with it and media otherwise; a longer one resumable.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        method (str): POST to make a file, PATCH to change one.
        url (str): the upload URL.
        metadata (dict[str, Any]): the file's metadata, empty for none.
        data (ByteSource): file content, consumed.
        mime_type (str): content MIME type.
    """
    params = {"supportsAllDrives": "true", "fields": ITEM_FIELDS}
    async with aclosing(chunks(data)) as source:
        head = bytearray()
        while len(head) <= SIMPLE_UPLOAD_MAX:
            piece = await anext(source, None)
            if piece is None:
                break
            head += piece
        if len(head) > SIMPLE_UPLOAD_MAX:
            return await google_resumable(
                token_manager,
                method,
                url,
                metadata,
                async_chain([bytes(head), source]),
                mime_type,
                params,
            )
    if metadata:
        body, content_type = _multipart_related(
            metadata, bytes(head), mime_type
        )
        kind = "multipart"
    else:
        body, content_type, kind = bytes(head), mime_type, "media"
    return await google_send_bytes(
        token_manager,
        method,
        url,
        body,
        content_type,
        params={"uploadType": kind, **params},
    )


async def upload_file(
    token_manager: TokenManager,
    name: str,
    parent_id: str,
    data: ByteSource,
    mime_type: str = DEFAULT_UPLOAD_MIME,
) -> dict[str, Any]:
    """Create a Drive file from bytes as they are read.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        name (str): file name.
        parent_id (str): parent folder ID.
        data (ByteSource): file content, consumed.
        mime_type (str): content MIME type.

    Returns:
        dict: created file metadata.
    """
    return await _upload(
        token_manager,
        "POST",
        f"{drive_upload_base(token_manager)}/files",
        {"name": name, "parents": [parent_id]},
        data,
        mime_type,
    )


async def update_file_content(
    token_manager: TokenManager,
    file_id: str,
    data: ByteSource,
    mime_type: str = DEFAULT_UPLOAD_MIME,
) -> dict[str, Any]:
    """Replace an existing Drive file's content from bytes as they are read.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
        data (ByteSource): new content, consumed.
        mime_type (str): content MIME type.

    Returns:
        dict: updated file metadata.
    """
    return await _upload(
        token_manager,
        "PATCH",
        f"{drive_upload_base(token_manager)}/files/{file_id}",
        {},
        data,
        mime_type,
    )


async def patch_file(
    token_manager: TokenManager,
    file_id: str,
    body: dict[str, Any] | None = None,
    add_parents: str | None = None,
    remove_parents: str | None = None,
) -> dict[str, Any]:
    """Patch file metadata (rename and/or move between parents).

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): file ID.
        body (dict | None): metadata fields to set (e.g. ``{"name": ...}``).
        add_parents (str | None): parent folder ID to add.
        remove_parents (str | None): parent folder ID to remove.

    Returns:
        dict: updated file metadata.
    """
    params: dict[str, str] = {
        "supportsAllDrives": "true",
        "fields": ITEM_FIELDS,
    }
    if add_parents:
        params["addParents"] = add_parents
    if remove_parents:
        params["removeParents"] = remove_parents
    url = f"{drive_base(token_manager)}/files/{file_id}"
    return await google_patch(token_manager, url, body or {}, params=params)


async def copy_file(
    token_manager: TokenManager, file_id: str, name: str, parent_id: str
) -> dict[str, Any]:
    """Copy a Drive file (regular or google-apps) into a parent folder.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        file_id (str): source file ID.
        name (str): destination file name.
        parent_id (str): destination parent folder ID.

    Returns:
        dict: created copy's metadata.
    """
    url = (
        f"{drive_base(token_manager)}/files/{file_id}/copy"
        f"?supportsAllDrives=true&fields={ITEM_FIELDS}"
    )
    return await google_post(
        token_manager,
        url,
        {
            "name": name,
            "parents": [parent_id],
        },
    )
