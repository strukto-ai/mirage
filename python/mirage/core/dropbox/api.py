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

from typing import Any, Literal, Required, TypedDict, cast

from mirage.cache.context import condition_basis, condition_version, stale
from mirage.cache.types import AbsentWrite, WriteCondition
from mirage.core.dropbox.constants import (
    GONE_SUMMARIES,
    LOST_SUMMARIES,
    MISS_SUMMARIES,
)
from mirage.core.dropbox.errors import DropboxApiError
from mirage.core.dropbox.transport import DropboxTokenManager, dropbox_rpc
from mirage.errors.types import StaleWriteError
from mirage.types import PathSpec

SEARCH_PAGE = 1000
# search_v2 + search/continue_v2 serve at most 10,000 matches total; a
# result set that hits the ceiling may be incomplete and must not be used
# to narrow a scan.
MAX_SEARCH_MATCHES = 10_000


DropboxEntry = TypedDict(
    "DropboxEntry",
    {
        ".tag": Required[Literal["file", "folder", "deleted"]],
        "name": Required[str],
        "id": str,
        "path_lower": str,
        "path_display": str,
        "size": int,
        "client_modified": str,
        "server_modified": str,
        "rev": str,
        "content_hash": str,
    },
    total=False,
)


class ListFolderResponse(TypedDict):
    entries: list[DropboxEntry]
    cursor: str
    has_more: bool


class SearchResponseV2(TypedDict, total=False):
    matches: list[dict[str, Any]]
    cursor: str
    has_more: bool


async def get_metadata(tm: DropboxTokenManager, path: str) -> dict[str, Any]:
    return await dropbox_rpc(tm, "/files/get_metadata", {"path": path})


async def lookup(tm: DropboxTokenManager, path: str) -> dict[str, Any] | None:
    """An entry's metadata, None when Dropbox has nothing at the path.

    Only a not_found or not_folder 409 is a miss; any other refusal
    (restricted_content, a relay's 5xx naming not_found) names a path that
    may exist, and raises.

    Args:
        tm (DropboxTokenManager): the account's token manager.
        path (str): the Dropbox path.
    """
    try:
        return await get_metadata(tm, path)
    except DropboxApiError as exc:
        if exc.status == 409 and exc.summary.startswith(MISS_SUMMARIES):
            return None
        raise


async def refused(
    path: PathSpec,
    exc: DropboxApiError,
    cond: WriteCondition | None,
    rev: str | None,
) -> StaleWriteError | None:
    """The refusal a write sent with a rev, or as a create, met; None for
    any other failure.

    Args:
        path (PathSpec): the path the write named.
        exc (DropboxApiError): Dropbox's answer.
        cond (WriteCondition | None): the write's condition.
        rev (str | None): the rev sent, None if the write went plain.
    """
    if isinstance(cond, AbsentWrite):
        if not exc.summary.startswith(LOST_SUMMARIES):
            return None
        return await stale(path, version=condition_basis(cond))
    if not rev or not exc.summary.startswith(LOST_SUMMARIES + GONE_SUMMARIES):
        return None
    return await stale(path, version=condition_version(cond))


async def create_folder(tm: DropboxTokenManager, path: str) -> None:
    await dropbox_rpc(
        tm,
        "/files/create_folder_v2",
        {
            "path": path,
            "autorename": False,
        },
    )


async def delete_path(
    tm: DropboxTokenManager, path: str, parent_rev: str | None = None
) -> None:
    body: dict[str, Any] = {"path": path}
    if parent_rev is not None:
        body["parent_rev"] = parent_rev
    await dropbox_rpc(tm, "/files/delete_v2", body)


async def move_path(
    tm: DropboxTokenManager, from_path: str, to_path: str
) -> dict[str, Any]:
    """Move one entry with ``/files/move_v2``.

    Args:
        tm (DropboxTokenManager): the account's token manager.
        from_path (str): the entry to move.
        to_path (str): where it lands; must not exist.

    Returns:
        dict[str, Any]: the moved entry's metadata (``.tag`` names its
        kind), or an empty dict when the reply carries none.
    """
    reply = await dropbox_rpc(
        tm,
        "/files/move_v2",
        {
            "from_path": from_path,
            "to_path": to_path,
            "autorename": False,
        },
    )
    metadata = reply.get("metadata") if isinstance(reply, dict) else None
    return metadata if isinstance(metadata, dict) else {}


async def copy_path(
    tm: DropboxTokenManager, from_path: str, to_path: str
) -> dict[str, Any]:
    """Copy one entry with ``/files/copy_v2``.

    Args:
        tm (DropboxTokenManager): the account's token manager.
        from_path (str): the entry to copy.
        to_path (str): where the copy lands; must not exist.

    Returns:
        dict[str, Any]: the copy's metadata (``.tag`` names its kind), or
        an empty dict when the reply carries none.
    """
    reply = await dropbox_rpc(
        tm,
        "/files/copy_v2",
        {
            "from_path": from_path,
            "to_path": to_path,
            "autorename": False,
        },
    )
    metadata = reply.get("metadata") if isinstance(reply, dict) else None
    return metadata if isinstance(metadata, dict) else {}


async def search_files(
    tm: DropboxTokenManager,
    query: str,
    path: str = "",
    filename_only: bool = False,
) -> tuple[list[tuple[str, str]], bool]:
    """Collect (path_lower, path_display) file matches for a search query.

    Pages through ``/files/search_v2`` and ``/files/search/continue_v2``,
    deduplicating across pages (the API may repeat results between pages).

    Args:
        tm (DropboxTokenManager): token manager for the account.
        query (str): literal search query.
        path (str): Dropbox API path scoping the search; ``""`` searches
            the whole account.
        filename_only (bool): restrict matching to file names.

    Returns:
        tuple[list[tuple[str, str]], bool]: matched file paths and whether
            the result hit the API's 10,000-match ceiling (truncated
            results are not a trustworthy superset).
    """
    options: dict[str, Any] = {
        "max_results": SEARCH_PAGE,
        "file_status": "active",
        "filename_only": filename_only,
    }
    if path:
        options["path"] = path
    resp = cast(
        SearchResponseV2,
        await dropbox_rpc(
            tm,
            "/files/search_v2",
            {
                "query": query,
                "options": options,
            },
        ),
    )
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    while True:
        for match in resp.get("matches", []):
            meta = match.get("metadata", {}).get("metadata", {})
            if meta.get(".tag") != "file":
                continue
            lower = meta.get("path_lower") or ""
            display = meta.get("path_display") or lower
            if not lower or lower in seen:
                continue
            seen.add(lower)
            out.append((lower, display))
        if len(out) >= MAX_SEARCH_MATCHES:
            return out, True
        if not resp.get("has_more"):
            return out, False
        resp = cast(
            SearchResponseV2,
            await dropbox_rpc(
                tm, "/files/search/continue_v2", {"cursor": resp["cursor"]}
            ),
        )


async def list_folder(
    tm: DropboxTokenManager,
    path: str,
    recursive: bool = False,
    page_size: int = 2000,
    limit: int | None = None,
) -> list[DropboxEntry]:
    """List a folder's entries, following every continuation cursor.

    Args:
        tm (DropboxTokenManager): Dropbox token manager.
        path (str): folder to list; "/" and "" both mean the account root.
        recursive (bool): list every descendant, not just the children.
        page_size (int): entries per request.
        limit (int | None): stop once this many entries are in hand and do
            not request another page. An emptiness probe wants one entry,
            and ``page_size`` alone cannot express that: it caps the page,
            not the walk, so a small page turned a listing of a large
            folder into many requests instead of fewer.

    Returns:
        list[dict]: entry metadata dicts.
    """
    api_path = "" if path in ("/", "") else path
    out: list[DropboxEntry] = []
    resp = cast(
        ListFolderResponse,
        await dropbox_rpc(
            tm,
            "/files/list_folder",
            {
                "path": api_path,
                "recursive": recursive,
                "limit": page_size if limit is None else min(page_size, limit),
            },
        ),
    )
    out.extend(resp["entries"])
    while resp.get("has_more"):
        if limit is not None and len(out) >= limit:
            break
        resp = cast(
            ListFolderResponse,
            await dropbox_rpc(
                tm, "/files/list_folder/continue", {"cursor": resp["cursor"]}
            ),
        )
        out.extend(resp["entries"])
    return out


async def latest_cursor(
    tm: DropboxTokenManager,
    path: str,
    recursive: bool = False,
) -> str:
    """A cursor at the folder's present state, without listing it.

    Args:
        tm (DropboxTokenManager): Dropbox token manager.
        path (str): folder; "/" and "" both mean the account root.
        recursive (bool): whether the cursor covers every descendant.
    """
    api_path = "" if path in ("/", "") else path
    resp = await dropbox_rpc(
        tm,
        "/files/list_folder/get_latest_cursor",
        {"path": api_path, "recursive": recursive},
    )
    return str(resp["cursor"])


async def continue_folder(
    tm: DropboxTokenManager,
    cursor: str,
) -> tuple[list[DropboxEntry], str]:
    """Replay changes since ``cursor``, following every continuation page.

    Args:
        tm (DropboxTokenManager): Dropbox token manager.
        cursor (str): opaque cursor from a previous list or continue.

    Returns:
        tuple[list[dict], str]: changed entries (including deleted) and
            the next cursor.
    """
    out: list[DropboxEntry] = []
    resp = cast(
        ListFolderResponse,
        await dropbox_rpc(
            tm, "/files/list_folder/continue", {"cursor": cursor}
        ),
    )
    out.extend(resp["entries"])
    while resp.get("has_more"):
        resp = cast(
            ListFolderResponse,
            await dropbox_rpc(
                tm, "/files/list_folder/continue", {"cursor": resp["cursor"]}
            ),
        )
        out.extend(resp["entries"])
    return out, resp["cursor"]
