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

from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any, Literal, Required, TypedDict, TypeVar, cast

from mirage.cache.context import condition_basis, condition_version, stale
from mirage.cache.types import AbsentWrite, WriteCondition
from mirage.core.box.constants import (
    CONFLICT_STATUS,
    GONE_STATUS,
    LOST_STATUS,
    UPLOAD_SESSION_MIN,
)
from mirage.core.box.transport import (
    BoxApiError,
    BoxTokenManager,
    box_delete,
    box_get,
    box_get_bytes,
    box_get_stream,
    box_options,
    box_post_json,
    box_put_json,
    box_upload_multipart,
    box_upload_session,
)
from mirage.errors.fs import enoent
from mirage.errors.types import StaleWriteError
from mirage.io.spool import ByteSpool, size_of
from mirage.types import JsonValue, PathSpec
from mirage.utils.ranges import ByteWindow

T = TypeVar("T")


async def absent_on_404(virtual: str, call: Callable[[], Awaitable[T]]) -> T:
    """Read Box's 404 as absence, leaving every other status a failure.

    Box answers a folder id that has been deleted, or was never
    reachable, with 404, and ``BoxApiError`` carries only an HTTP
    status. Stamping that one status as ENOENT here keeps a single
    definition of absence: stat, readdir and du's walk all read the
    POSIX error instead of sniffing a status, so a 401/429/5xx stays a
    failure rather than reading back as a missing path.

    Args:
        virtual (str): virtual path to name in the ENOENT.
        call (Callable[[], Awaitable[T]]): the Box call to run.

    Returns:
        T: whatever the call returned.
    """
    try:
        return await call()
    except BoxApiError as exc:
        if exc.status == 404:
            raise enoent(virtual) from exc
        raise


async def refused(
    path: PathSpec,
    exc: BoxApiError,
    cond: WriteCondition | None,
    etag: str | None,
) -> StaleWriteError | None:
    """The refusal an ``If-Match`` request met (412 changed, 404 gone),
    or a create (409, a file by that name is there).

    Args:
        path (PathSpec): the path the request wrote.
        exc (BoxApiError): Box's answer.
        cond (WriteCondition | None): the write's condition.
        etag (str | None): the etag sent, None if the request went plain.
    """
    if isinstance(cond, AbsentWrite):
        if exc.status != CONFLICT_STATUS:
            return None
        return await stale(path, version=condition_basis(cond))
    if not etag or exc.status not in (LOST_STATUS, GONE_STATUS):
        return None
    return await stale(path, version=condition_version(cond))


def if_match(etag: str | None) -> dict[str, str] | None:
    """The ``If-Match`` header for ``etag``, None to go plain.

    Args:
        etag (str | None): the file's etag, or None.
    """
    return {"If-Match": etag} if etag else None


LIST_FIELDS = "id,name,type,size,modified_at,etag,sha1,parent"
SEARCH_FIELDS = "id,name,type,path_collection"
ITEM_FIELDS = (
    "type,id,name,size,modified_at,etag,sha1,path_collection,item_status"
)
SEARCH_PAGE = 200
# Box search serves at most 10,000 matches across all pages; a result set
# that reaches the ceiling may be incomplete and must not narrow a scan.
MAX_SEARCH_MATCHES = 10_000
EVENTS_PAGE = 500


class BoxItem(TypedDict, total=False):
    id: Required[str]
    name: Required[str]
    type: Required[Literal["file", "folder", "web_link"]]
    size: int
    modified_at: str
    etag: str
    sha1: str
    parent: dict[str, str] | None


class BoxSearchItem(BoxItem, total=False):
    path_collection: dict[str, Any]


class BoxFileInfo(BoxSearchItem, total=False):
    item_status: str


class BoxEvent(TypedDict, total=False):
    type: str
    event_id: str
    event_type: str
    created_at: str
    source: JsonValue


class EventsResponse(TypedDict, total=False):
    chunk_size: int
    next_stream_position: str | int | None
    entries: list[BoxEvent]


class BoxRealtimeServer(TypedDict, total=False):
    type: Required[Literal["realtime_server"]]
    url: Required[str]
    ttl: str | int
    max_retries: str | int
    retry_timeout: int


async def list_folder_items(
    tm: BoxTokenManager,
    folder_id: str,
    page_size: int = 1000,
    limit: int | None = None,
) -> list[BoxItem]:
    """List every item in a Box folder, following offset pagination.

    Args:
        tm (BoxTokenManager): token manager.
        folder_id (str): Box folder id ("0" is All Files, the account root).
        page_size (int): items per request.
        limit (int | None): stop once this many items other than web
            links (bookmarks no listing names) are in hand and do not
            request another page.
    """
    out: list[BoxItem] = []
    offset = 0
    named = 0
    while True:
        data = await box_get(
            tm,
            f"{tm.api_base}/folders/{folder_id}/items",
            params={
                "fields": LIST_FIELDS,
                "limit": page_size,
                "offset": offset,
            },
        )
        entries = data.get("entries", [])
        out.extend(entries)
        offset += len(entries)
        named += sum(1 for item in entries if item.get("type") != "web_link")
        if offset >= data.get("total_count", 0) or not entries:
            break
        if limit is not None and named >= limit:
            break
    return out


def _next_position(data: EventsResponse) -> str | None:
    value = data.get("next_stream_position")
    return None if value is None or value == "" else str(value)


async def _events_page(
    tm: BoxTokenManager, params: dict[str, str | int]
) -> EventsResponse:
    """One page of the user's event stream.

    Box spells a stream position as a JSON number near 1.15e18; Python's
    json reads it as a whole int, where TypeScript keeps the digits it was
    sent because a JavaScript number would round it.

    Args:
        tm (BoxTokenManager): token manager.
        params (dict[str, str | int]): the events query.
    """
    return cast(
        EventsResponse,
        await box_get(tm, f"{tm.api_base}/events", params=params),
    )


async def events_now(tm: BoxTokenManager, stream_type: str) -> str:
    """The current head of the user's event stream.

    Args:
        tm (BoxTokenManager): token manager.
        stream_type (str): ``all``, ``changes`` or ``sync``.
    """
    data = await _events_page(
        tm, {"stream_type": stream_type, "stream_position": "now"}
    )
    position = _next_position(data)
    if position is None:
        raise RuntimeError("Box GET /events returned no next_stream_position")
    return position


async def events_since(
    tm: BoxTokenManager,
    stream_position: str,
    stream_type: str,
    limit: int = EVENTS_PAGE,
) -> tuple[list[BoxEvent], str]:
    """Every user event after ``stream_position``, and the new position.

    Box may answer with fewer events than ``limit`` while more remain,
    so only an empty page ends the read. A page of events that does not
    move the position on is refused: reading it again would return the
    same page for as long as the server keeps answering that way.

    Args:
        tm (BoxTokenManager): token manager.
        stream_position (str): position from a previous read.
        stream_type (str): ``all``, ``changes`` or ``sync``.
        limit (int): events per request (Box caps it at 500).
    """
    out: list[BoxEvent] = []
    position = stream_position
    while True:
        data = await _events_page(
            tm,
            {
                "stream_type": stream_type,
                "stream_position": position,
                "limit": limit,
            },
        )
        entries = data.get("entries") or []
        advanced = _next_position(data)
        if not entries:
            return out, advanced or position
        if advanced is None or advanced == position:
            raise RuntimeError(
                "Box GET /events returned events but did not "
                "advance next_stream_position"
            )
        out.extend(entries)
        position = advanced


async def realtime_server(tm: BoxTokenManager) -> BoxRealtimeServer:
    """The long-poll server for the user's event stream.

    ``OPTIONS /events`` hands back a ``realtime_server`` entry; a GET on
    its ``url`` with ``&stream_position=<position>`` blocks until Box
    answers ``new_change`` (read the events) or ``reconnect`` (ask for a
    new server). The loop is the caller's.

    Args:
        tm (BoxTokenManager): token manager.
    """
    data = await box_options(tm, f"{tm.api_base}/events")
    entries = data.get("entries") or []
    if not entries:
        raise RuntimeError("Box OPTIONS /events returned no realtime server")
    server: BoxRealtimeServer = entries[0]
    return server


async def get_folder_info(tm: BoxTokenManager, folder_id: str) -> BoxItem:
    return cast(
        BoxItem, await box_get(tm, f"{tm.api_base}/folders/{folder_id}")
    )


async def get_file_info(tm: BoxTokenManager, file_id: str) -> BoxFileInfo:
    """One file's live metadata: its sha1, name, ancestry and status.

    Args:
        tm (BoxTokenManager): token manager.
        file_id (str): Box file id.
    """
    return cast(
        BoxFileInfo,
        await box_get(
            tm,
            f"{tm.api_base}/files/{file_id}",
            params={"fields": ITEM_FIELDS},
        ),
    )


async def download_file(
    tm: BoxTokenManager, file_id: str, window: ByteWindow | None = None
) -> bytes:
    """Download a file's content, optionally only a byte range of it.

    Args:
        tm (BoxTokenManager): token manager.
        file_id (str): Box file id.
        window (ByteWindow | None): the byte window, or None for the
            whole file.
    """
    return await box_get_bytes(
        tm, f"{tm.api_base}/files/{file_id}/content", window=window
    )


def download_file_stream(
    tm: BoxTokenManager, file_id: str
) -> AsyncIterator[bytes]:
    return box_get_stream(tm, f"{tm.api_base}/files/{file_id}/content")


async def search_content(
    tm: BoxTokenManager,
    query: str,
    ancestor_folder_id: str,
) -> tuple[list[BoxSearchItem], bool]:
    """Name+content search scoped to a folder subtree.

    Pages Box `/search` with `ancestor_folder_ids` scoping and
    `content_types=name,file_content` so the query matches file names and the
    server-indexed body text. Each returned item carries `path_collection`
    (its ancestor chain) for mount-relative path reconstruction.

    Args:
        tm (BoxTokenManager): token manager.
        query (str): literal search query.
        ancestor_folder_id (str): folder id scoping the search to a subtree.

    Returns:
        tuple[list[BoxSearchItem], bool]: matched file items and whether the
            result reached the 10,000-match ceiling (a truncated set is not a
            trustworthy superset of a full walk).
    """
    out: list[BoxSearchItem] = []
    offset = 0
    while True:
        data = await box_get(
            tm,
            f"{tm.api_base}/search",
            params={
                "query": query,
                "ancestor_folder_ids": ancestor_folder_id,
                "content_types": "name,file_content",
                "type": "file",
                "fields": SEARCH_FIELDS,
                "limit": SEARCH_PAGE,
                "offset": offset,
            },
        )
        entries = data.get("entries", [])
        out.extend(entries)
        offset += len(entries)
        if len(out) >= MAX_SEARCH_MATCHES:
            return out, True
        if offset >= data.get("total_count", 0) or not entries:
            return out, False


async def upload_new_file(
    tm: BoxTokenManager, parent_id: str, name: str, data: bytes | ByteSpool
) -> JsonValue:
    if size_of(data) >= UPLOAD_SESSION_MIN:
        return await box_upload_session(
            tm,
            f"{tm.upload_base}/files/upload_sessions",
            {"folder_id": parent_id, "file_name": name},
            data,
        )
    if isinstance(data, ByteSpool):
        data = await data.read(0, data.size)
    return await box_upload_multipart(
        tm,
        f"{tm.upload_base}/files/content",
        {"name": name, "parent": {"id": parent_id}},
        name,
        data,
    )


async def upload_file_version(
    tm: BoxTokenManager,
    file_id: str,
    name: str,
    data: bytes | ByteSpool,
    etag: str | None = None,
) -> JsonValue:
    if size_of(data) >= UPLOAD_SESSION_MIN:
        return await box_upload_session(
            tm,
            f"{tm.upload_base}/files/{file_id}/upload_sessions",
            {"file_name": name},
            data,
            etag,
        )
    if isinstance(data, ByteSpool):
        data = await data.read(0, data.size)
    return await box_upload_multipart(
        tm,
        f"{tm.upload_base}/files/{file_id}/content",
        {"name": name},
        name,
        data,
        headers=if_match(etag),
    )


async def create_folder(
    tm: BoxTokenManager, parent_id: str, name: str
) -> dict[str, Any]:
    return await box_post_json(
        tm,
        f"{tm.api_base}/folders",
        {"name": name, "parent": {"id": parent_id}},
    )


async def delete_file(
    tm: BoxTokenManager, file_id: str, etag: str | None = None
) -> None:
    await box_delete(
        tm, f"{tm.api_base}/files/{file_id}", headers=if_match(etag)
    )


async def delete_web_link(tm: BoxTokenManager, link_id: str) -> None:
    await box_delete(tm, f"{tm.api_base}/web_links/{link_id}")


async def delete_folder(
    tm: BoxTokenManager, folder_id: str, recursive: bool = True
) -> None:
    await box_delete(
        tm,
        f"{tm.api_base}/folders/{folder_id}",
        params={"recursive": "true" if recursive else "false"},
    )


async def update_file(
    tm: BoxTokenManager,
    file_id: str,
    name: str | None = None,
    parent_id: str | None = None,
    etag: str | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {}
    if name is not None:
        body["name"] = name
    if parent_id is not None:
        body["parent"] = {"id": parent_id}
    return await box_put_json(
        tm, f"{tm.api_base}/files/{file_id}", body, if_match(etag)
    )


async def update_folder(
    tm: BoxTokenManager,
    folder_id: str,
    name: str | None = None,
    parent_id: str | None = None,
    etag: str | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {}
    if name is not None:
        body["name"] = name
    if parent_id is not None:
        body["parent"] = {"id": parent_id}
    return await box_put_json(
        tm, f"{tm.api_base}/folders/{folder_id}", body, if_match(etag)
    )


async def copy_file(
    tm: BoxTokenManager, file_id: str, parent_id: str, name: str | None = None
) -> dict[str, Any]:
    body: dict[str, Any] = {"parent": {"id": parent_id}}
    if name is not None:
        body["name"] = name
    return await box_post_json(tm, f"{tm.api_base}/files/{file_id}/copy", body)


async def copy_folder(
    tm: BoxTokenManager,
    folder_id: str,
    parent_id: str,
    name: str | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {"parent": {"id": parent_id}}
    if name is not None:
        body["name"] = name
    return await box_post_json(
        tm, f"{tm.api_base}/folders/{folder_id}/copy", body
    )
