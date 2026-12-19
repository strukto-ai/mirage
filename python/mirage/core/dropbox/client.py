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
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import aclosing
from functools import partial
from typing import Any

import aiohttp

from mirage.core.api.client import (
    ApiResponse,
    ReadMode,
    api_request,
    lowered_headers,
)
from mirage.core.api.errors import ApiError
from mirage.core.api.oauth import TokenManager as OAuthTokenManager
from mirage.core.dropbox.constants import (
    DROPBOX_API_BASE,
    DROPBOX_CONTENT_BASE,
    DROPBOX_TOKEN_URL,
    RESULT_HEADER,
    TOKEN_BUFFER_SECONDS,
    UPLOAD_CHUNK,
)
from mirage.io.cooperative import chunks
from mirage.io.types import ByteSource
from mirage.types import JsonValue
from mirage.utils.ranges import ByteWindow
from mirage.vfs.dropbox.config import DropboxConfig
from mirage.vfs.secrets import reveal_secret


class DropboxApiError(ApiError):
    """A Dropbox call that failed; ``summary`` is its ``error_summary``,
    such as ``path/not_found/..`` or ``path/conflict/folder/..``."""

    def __init__(
        self, message: str, status: int | None = None, summary: str = ""
    ) -> None:
        super().__init__(message, status)
        self.summary = summary


def summary_of(text: str) -> str:
    """An error body's ``error_summary``, or "" when it carries no string.

    Args:
        text (str): the response body.
    """
    try:
        body = json.loads(text)
    except ValueError:
        return ""
    summary = body.get("error_summary") if isinstance(body, dict) else None
    return summary if isinstance(summary, str) else ""


def _token_url_of(config: DropboxConfig) -> str:
    if not config.endpoint:
        return DROPBOX_TOKEN_URL
    return f"{config.endpoint.rstrip('/')}/oauth2/token"


async def refresh_access_token(config: DropboxConfig) -> tuple[str, int]:
    body = {
        "grant_type": "refresh_token",
        "refresh_token": reveal_secret(config.refresh_token),
        "client_id": config.client_id,
    }
    secret = reveal_secret(config.client_secret)
    if secret:
        body["client_secret"] = secret
    data = await api_request(
        "POST",
        _token_url_of(config),
        error_of=lambda resp, text: DropboxApiError(
            f"Dropbox token refresh → {resp.status} {text}", resp.status
        ),
        data=body,
    )
    return data["access_token"], int(data["expires_in"])


class DropboxTokenManager(OAuthTokenManager):
    """Caches the short-lived access token, refreshing before expiry."""

    def __init__(self, config: DropboxConfig) -> None:
        super().__init__(TOKEN_BUFFER_SECONDS, timeout=config.timeout)
        self._config = config
        if config.endpoint:
            base = f"{config.endpoint.rstrip('/')}/2"
            self.api_base = base
            self.content_base = base
        else:
            self.api_base = DROPBOX_API_BASE
            self.content_base = DROPBOX_CONTENT_BASE
        if config.access_token:
            self.seed(reveal_secret(config.access_token), float("inf"))

    async def refresh_pair(self) -> tuple[str, int]:
        return await refresh_access_token(self._config)


async def dropbox_auth_headers(tm: DropboxTokenManager) -> dict[str, str]:
    token = await tm.get_token()
    return {"Authorization": f"Bearer {token}"}


def _error_of(
    resp: aiohttp.ClientResponse, text: str, *, label: str
) -> Exception:
    return DropboxApiError(
        f"Dropbox {label} → {resp.status} {text}",
        resp.status,
        summary_of(text),
    )


async def dropbox_rpc(
    tm: DropboxTokenManager,
    endpoint: str,
    body: dict[str, Any] | None,
) -> dict[str, Any]:
    data: dict[str, Any] = await api_request(
        "POST",
        f"{tm.api_base}{endpoint}",
        error_of=partial(_error_of, label=f"POST {endpoint}"),
        headers=await dropbox_auth_headers(tm),
        json_body=body,
        session=tm.pool,
    )
    return data


async def dropbox_upload(
    tm: DropboxTokenManager,
    path: str,
    data: ByteSource,
    rev: str | None = None,
    add: bool = False,
) -> JsonValue:
    """Upload one file as its bytes are read, overwriting, and return the
    reply as decoded.

    Given a ``rev``, the upload goes in ``update`` mode: Dropbox stores it
    only while the file is still that revision, and answers a 409
    ``path/conflict`` otherwise. With ``add`` it goes in ``add`` mode,
    strictly: Dropbox stores it only while nothing is at the path, the
    same bytes included, and answers that 409 otherwise.

    One ``UPLOAD_CHUNK`` is held at a time. A payload that ends within it
    goes in one files/upload; a longer one through an upload session,
    whose first chunk opens it, each later one appends to it and the last
    finishes it on those terms, so a source that fails midway leaves the
    session unfinished and nothing lands.

    The reply is the stored FileMetadata; it is not checked here, since
    the upload has landed once the call returns and the writer's
    :func:`upload_token` reads it without raising.

    Args:
        tm (DropboxTokenManager): token manager.
        path (str): the Dropbox path to write.
        data (ByteSource): file content, consumed.
        rev (str | None): the revision the file must still be, or None.
        add (bool): store it only while nothing is at the path.
    """
    commit: dict[str, Any] = {"path": path, "mode": "overwrite", "mute": True}
    if rev is not None:
        commit.update(mode={".tag": "update", "update": rev}, autorename=False)
    elif add:
        commit.update(mode="add", autorename=False, strict_conflict=True)
    held = bytearray()
    session: str | None = None
    offset = 0
    async with aclosing(chunks(data)) as source:
        async for piece in source:
            held += piece
            while len(held) > UPLOAD_CHUNK:
                body = bytes(held[:UPLOAD_CHUNK])
                del held[:UPLOAD_CHUNK]
                if session is None:
                    opened = await _session_request(
                        tm, path, "start", {"close": False}, body
                    )
                    session = opened["session_id"]
                else:
                    cursor = {"session_id": session, "offset": offset}
                    await _session_request(
                        tm,
                        path,
                        "append_v2",
                        {"cursor": cursor, "close": False},
                        body,
                    )
                offset += len(body)
    if session is not None:
        cursor = {"session_id": session, "offset": offset}
        finished = await _session_request(
            tm,
            path,
            "finish",
            {"cursor": cursor, "commit": commit},
            bytes(held),
            read="response",
        )
        result: JsonValue = finished.data
        return result
    headers = await dropbox_auth_headers(tm)
    headers["Dropbox-API-Arg"] = json.dumps(commit)
    headers["Content-Type"] = "application/octet-stream"
    resp = await api_request(
        "POST",
        f"{tm.content_base}/files/upload",
        error_of=partial(_error_of, label=f"upload {path}"),
        headers=headers,
        data=bytes(held),
        read="response",
        session=tm.pool,
    )
    reply: JsonValue = resp.data
    return reply


async def dropbox_download(
    tm: DropboxTokenManager, path: str, window: ByteWindow | None = None
) -> tuple[bytes, str | None]:
    """Download a file, or a byte range of it, with its result header.

    The second value is the raw ``Dropbox-API-Result`` header, or None when
    the response carries none; ``fingerprint.result_of`` reads it.

    Args:
        tm (DropboxTokenManager): token manager.
        path (str): Dropbox path of the file.
        window (ByteWindow | None): the byte window, or None for the
            whole file.
    """
    headers = await dropbox_auth_headers(tm)
    headers["Dropbox-API-Arg"] = json.dumps({"path": path})
    resp: ApiResponse = await api_request(
        "POST",
        f"{tm.content_base}/files/download",
        error_of=partial(_error_of, label=f"download {path}"),
        headers=headers,
        read="bytes_response",
        window=window,
        session=tm.pool,
    )
    return resp.data, resp.headers.get(RESULT_HEADER.lower())


async def dropbox_download_stream(
    tm: DropboxTokenManager,
    path: str,
    chunk_size: int = 65536,
    on_response: Callable[[Mapping[str, str]], None] | None = None,
) -> AsyncIterator[bytes]:
    """Stream a file's bytes.

    Args:
        tm (DropboxTokenManager): token manager.
        path (str): Dropbox path of the file.
        chunk_size (int): bytes per yielded chunk.
        on_response (Callable[[Mapping[str, str]], None] | None): handed
            the response's headers, lower-cased as ``bytes_response`` hands
            them, before the first chunk.
    """
    headers = await dropbox_auth_headers(tm)
    headers["Dropbox-API-Arg"] = json.dumps({"path": path})
    url = f"{tm.content_base}/files/download"
    # The manager's shared pool, for the reason box_get_stream states.
    async with tm.session().post(url, headers=headers) as resp:
        if resp.status >= 400:
            text = await resp.text()
            raise DropboxApiError(
                f"Dropbox download {path} → {resp.status} {text}",
                resp.status,
                summary_of(text),
            )
        if on_response is not None:
            on_response(lowered_headers(resp.headers))
        async for chunk in resp.content.iter_chunked(chunk_size):
            yield chunk


async def _session_request(
    tm: DropboxTokenManager,
    path: str,
    action: str,
    arg: dict[str, Any],
    data: bytes,
    read: ReadMode = "json",
) -> Any:
    return await api_request(
        "POST",
        f"{tm.content_base}/files/upload_session/{action}",
        error_of=partial(_error_of, label=f"upload {path}"),
        headers={
            **await dropbox_auth_headers(tm),
            "Content-Type": "application/octet-stream",
            "Dropbox-API-Arg": json.dumps(arg),
        },
        data=data,
        read=read,
        session=tm.pool,
    )
