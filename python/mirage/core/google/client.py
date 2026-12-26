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

from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from contextlib import aclosing
from dataclasses import replace
from typing import Any, cast

import aiohttp

from mirage.auth.oauth.refresh import TokenManager as OAuthTokenManager
from mirage.core.api.client import (
    ApiResponse,
    AskFn,
    ErrorOf,
    ReadMode,
    RetryPolicy,
    SessionPool,
    api_request,
    api_stream,
)
from mirage.core.api.errors import ApiError, error_body
from mirage.core.google.config import GoogleConfig
from mirage.core.google.constants import (
    CALENDAR_API_BASE,
    DOCS_API_BASE,
    DRIVE_API_BASE,
    DRIVE_UPLOAD_BASE,
    FORMS_API_BASE,
    GMAIL_API_BASE,
    MAX_BACKOFF,
    MAX_RETRIES,
    PEOPLE_API_BASE,
    RATE_LIMIT_REASONS,
    RETRY_STATUSES,
    SHEETS_API_BASE,
    SLIDES_API_BASE,
    TOKEN_BUFFER_SECONDS,
    TOKEN_URL,
    UPLOAD_CHUNK,
    WRITE_RETRY_STATUSES,
)
from mirage.io.cooperative import chunks
from mirage.io.types import ByteSource
from mirage.types import JsonValue
from mirage.utils.clock import Clock
from mirage.utils.ranges import ByteWindow
from mirage.utils.records import as_object, pick_string, records, string_of
from mirage.vfs.secrets import reveal_secret


def google_error_message(body: str, status: int, reason: str | None) -> str:
    """Pull Google's own error text out of an error response body.

    Google reports why a call failed in the body, in one of two shapes: the
    APIs use ``{"error": {"message": ...}}`` and the OAuth token endpoint
    uses a flat ``{"error": ..., "error_description": ...}``. Falls back to
    the raw body, then to the HTTP reason phrase.

    Args:
        body (str): the raw response body.
        status (int): HTTP status code.
        reason (str | None): HTTP reason phrase, the last resort.
    """
    said = error_body(body)
    error = said.get("error")
    if isinstance(error, str):
        description = string_of(said, "error_description")
        return f"{error}: {description}" if description else error
    message = pick_string(as_object(error), "message")
    if message is not None:
        return message
    return body.strip() or reason or f"HTTP {status}"


def transient(status: int, text: str) -> bool:
    """Whether a retryable status is worth waiting out.

    Google answers both "slow down" and "you may not" with a 403, and
    only its error reason tells them apart: the APIs list the reasons in
    ``error.errors``. Every other listed status is transient as it is.

    Args:
        status (int): HTTP status code.
        text (str): the raw response body.
    """
    return status != 403 or any(
        reason in RATE_LIMIT_REASONS for reason in _error_reasons(text)
    )


def _error_reasons(text: str) -> list[str]:
    error = as_object(error_body(text).get("error"))
    return [
        reason
        for item in records(error.get("errors"))
        if (reason := pick_string(item, "reason")) is not None
    ]


# A read, the token exchange and the start of a resumable upload retry
# every transient status and a dropped connection: none of them changes
# anything a second attempt could repeat, since an upload session creates
# no file until its last chunk commits.
READ_RETRY = RetryPolicy(
    statuses=RETRY_STATUSES,
    max_retries=MAX_RETRIES,
    max_backoff=MAX_BACKOFF,
    retry_transport=True,
    retryable=transient,
)

# Every other write retries only a rate-limit refusal. A 5xx or a dropped
# connection may come after the change landed, and a retried create,
# append or upload chunk would apply it twice.
WRITE_RETRY = replace(
    READ_RETRY,
    statuses=WRITE_RETRY_STATUSES,
    retry_transport=False,
)


class GoogleApiError(ApiError):
    """A Google API call that failed, worded with Google's message."""

    def __init__(
        self, message: str, status: int, reason: str = "unknown"
    ) -> None:
        super().__init__(message, status)
        self.reason = reason


def _error_of(resp: aiohttp.ClientResponse, text: str) -> Exception:
    """The error a failed call raises, worded with Google's message.

    A bare ``raise_for_status()`` would discard the reason Google gave in
    the body and report only "Bad Request"; an agent cannot correct an
    error it cannot read. Callers classify on its status (a 403 during a
    mutation becomes EACCES in ``gdrive/resolve.py``).
    """
    reasons = _error_reasons(text)
    return GoogleApiError(
        google_error_message(text, resp.status, resp.reason),
        resp.status,
        reasons[0] if reasons else "unknown",
    )


def token_url(config: GoogleConfig) -> str:
    return f"{config.api_base}/token" if config.api_base else TOKEN_URL


def drive_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/drive/v3" if base else DRIVE_API_BASE


def drive_upload_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/upload/drive/v3" if base else DRIVE_UPLOAD_BASE


def docs_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/v1" if base else DOCS_API_BASE


def slides_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/v1" if base else SLIDES_API_BASE


def sheets_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/v4" if base else SHEETS_API_BASE


def gmail_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/gmail/v1" if base else GMAIL_API_BASE


def calendar_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/calendar/v3" if base else CALENDAR_API_BASE


def forms_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/v1" if base else FORMS_API_BASE


def people_base(token_manager: "TokenManager") -> str:
    base = token_manager.config.api_base
    return f"{base}/v1" if base else PEOPLE_API_BASE


async def refresh_access_token(
    config: GoogleConfig,
    sleep: Callable[[float], Awaitable[None]] | None = None,
) -> tuple[str, int]:
    """Exchange refresh token for a new access token.

    Args:
        config (GoogleConfig): OAuth2 credentials.
        sleep (Callable[[float], Awaitable[None]] | None): the wait
            between retries; None is ``asyncio.sleep``.

    Returns:
        tuple[str, int]: (access_token, expires_in_seconds)
    """
    if config.client_id is None or config.refresh_token is None:
        raise ValueError(
            "refresh_access_token needs client_id and refresh_token; this "
            "config authenticates with a pre-minted access_token"
        )
    data = {
        "client_id": config.client_id,
        "refresh_token": reveal_secret(config.refresh_token),
        "grant_type": "refresh_token",
    }
    client_secret = reveal_secret(config.client_secret)
    if client_secret:
        data["client_secret"] = client_secret
    body = await api_request(
        "POST",
        token_url(config),
        error_of=_error_of,
        data=data,
        retry=READ_RETRY,
        sleep=sleep,
    )
    return body["access_token"], body["expires_in"]


class TokenManager(OAuthTokenManager):
    """Manages OAuth2 access token lifecycle.

    Args:
        config (GoogleConfig): OAuth2 credentials and API base.
        clock (Clock | None): the clock token expiry and the waits
            between retries of every call made with this manager are
            read on; None is the system clock.
    """

    def __init__(
        self, config: GoogleConfig, clock: Clock | None = None
    ) -> None:
        super().__init__(TOKEN_BUFFER_SECONDS, clock)
        # aiohttp replays an idempotent request whose connection dropped,
        # PUT and DELETE included, beneath any policy; READ_RETRY and
        # WRITE_RETRY decide alone, so an upload chunk or a values update
        # is never sent twice.
        self.pool = SessionPool(config.timeout, retry_connection=False)
        self.config = config

    async def refresh_pair(self) -> tuple[str, int]:
        return await refresh_access_token(self.config, self.clock.sleep)

    async def get_token(self) -> str:
        # A supplied token short-circuits the grant entirely, and is read
        # every call rather than cached: a provider callable is the
        # caller's own cache, and caching its answer here would outlive
        # the refresh it just performed. Mirrors _resolve_token in
        # core/msgraph/client.py.
        supplied = self.config.access_token
        if supplied is not None:
            token: str = reveal_secret(
                supplied() if callable(supplied) else supplied
            )
            return token
        return await super().get_token()


async def google_headers(
    token_manager: TokenManager,
) -> dict[str, str]:
    token = await token_manager.get_token()
    return {"Authorization": f"Bearer {token}"}


async def google_request(
    token_manager: TokenManager,
    method: str,
    url: str,
    *,
    params: Mapping[str, Any] | None = None,
    json_body: JsonValue = None,
    data: bytes | None = None,
    headers: Mapping[str, str] | None = None,
    read: ReadMode = "json",
    window: ByteWindow | None = None,
    retry: RetryPolicy | None = None,
    error_of: ErrorOf = _error_of,
    max_body_bytes: int | None = None,
) -> Any:
    """One Google API call: the door every request but a stream takes.

    It signs the call, rides the manager's pool and clock, and picks the
    retry policy from the method, so a new call site cannot forget any of
    them: GET and HEAD read, everything else writes. A write that is safe
    to repeat (the start of a resumable upload) passes READ_RETRY.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        method (str): HTTP method.
        url (str): API URL.
        params (Mapping[str, Any] | None): query parameters.
        json_body (JsonValue): JSON body; None sends none.
        data (bytes | None): raw body, for the upload endpoints.
        headers (Mapping[str, str] | None): headers beside the bearer.
        read (ReadMode): how to read the reply, as for api_request.
        window (ByteWindow | None): the byte range to request.
        retry (RetryPolicy | None): None picks by method.
        error_of (ErrorOf): maps a failed response to the raised error.
        max_body_bytes (int | None): per-call decoded body ceiling, bounded
            by the workspace max_body_bytes and memory budget.
    """
    if retry is None:
        retry = (
            READ_RETRY if method.upper() in ("GET", "HEAD") else WRITE_RETRY
        )
    return await api_request(
        method,
        url,
        error_of=error_of,
        max_body_bytes=max_body_bytes,
        headers={**await google_headers(token_manager), **(headers or {})},
        params=params,
        json_body=json_body,
        data=data,
        read=read,
        window=window,
        retry=retry,
        session=token_manager.pool,
        sleep=token_manager.clock.sleep,
    )


async def google_get(
    token_manager: TokenManager,
    url: str,
    params: dict[str, Any] | None = None,
    ask: AskFn | None = None,
) -> dict[str, Any]:
    """GET a JSON resource.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        url (str): API URL.
        params (dict[str, Any] | None): query parameters.
        ask (AskFn | None): asks for a mount's running command, once a
            question; None sends every time.
    """

    async def send(read: ReadMode) -> Any:
        return await google_request(
            token_manager, "GET", url, params=params, read=read
        )

    data: dict[str, Any] = (
        await send("json") if ask is None else await ask([url, params], send)
    )
    return data


async def google_post(
    token_manager: TokenManager,
    url: str,
    json: dict[str, Any],
) -> dict[str, Any]:
    data: dict[str, Any] = await google_request(
        token_manager, "POST", url, json_body=json
    )
    return data


async def google_patch(
    token_manager: TokenManager,
    url: str,
    json: dict[str, Any],
    params: dict[str, str] | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = await google_request(
        token_manager, "PATCH", url, params=params, json_body=json
    )
    return data


async def google_send_bytes(
    token_manager: TokenManager,
    method: str,
    url: str,
    data: bytes,
    content_type: str,
    params: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Send a raw byte payload (upload endpoints) and return the JSON reply.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        method (str): HTTP method ("POST" or "PATCH").
        url (str): API URL.
        data (bytes): request body.
        content_type (str): Content-Type header for the body.
        params (dict | None): query parameters.
    """
    payload: dict[str, Any] = await google_request(
        token_manager,
        method,
        url,
        params=params,
        data=data,
        headers={"Content-Type": content_type},
    )
    return payload


async def google_delete(
    token_manager: TokenManager,
    url: str,
) -> None:
    await google_request(token_manager, "DELETE", url, read="none")


async def google_get_bytes(
    token_manager: TokenManager,
    url: str,
    window: ByteWindow | None = None,
) -> bytes:
    """GET a URL as raw bytes, optionally only a byte range of it.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        url (str): API URL.
        window (ByteWindow | None): the byte window, or None for the
            whole body.
    """
    data: bytes = await google_request(
        token_manager, "GET", url, read="bytes", window=window
    )
    return data


async def google_get_stream(
    token_manager: TokenManager,
    url: str,
    *,
    on_response: Callable[[Mapping[str, str]], None] | None = None,
) -> AsyncGenerator[bytes, None]:
    """GET a URL's raw bytes as they arrive.

    Args:
        token_manager (TokenManager): OAuth2 token manager.
        url (str): API URL.
        on_response (Callable | None): receive headers before the first byte.
    """
    source = api_stream(
        url,
        on_response=on_response,
        error_of=_error_of,
        headers=await google_headers(token_manager),
        session=token_manager.pool,
        retry=READ_RETRY,
        sleep=token_manager.clock.sleep,
    )
    async with aclosing(source):
        async for chunk in source:
            yield chunk


async def google_resumable(
    tm: TokenManager,
    method: str,
    url: str,
    metadata: dict[str, Any],
    data: ByteSource,
    mime_type: str,
    params: dict[str, str],
) -> dict[str, Any]:
    """Send a file's bytes through a resumable upload as they are read.

    The session opens with no length, which a stream has only once it
    ends. One ``UPLOAD_CHUNK`` is held at a time, sent once a later byte
    shows it is not the last, with its range's total left open (``*``);
    the last chunk names the total. A PUT Drive took only part of is
    answered 308 with the bytes it holds, and the rest goes again.

    Args:
        tm (TokenManager): OAuth2 token manager.
        method (str): POST to make a file, PATCH to change one.
        url (str): the upload URL.
        metadata (dict[str, Any]): the file's metadata.
        data (ByteSource): file content, consumed.
        mime_type (str): content MIME type.
        params (dict[str, str]): query parameters of the opening request.
    """
    location = await google_request(
        tm,
        method,
        url,
        headers={"X-Upload-Content-Type": mime_type},
        params={**params, "uploadType": "resumable"},
        json_body=metadata,
        read="location",
        retry=READ_RETRY,
    )
    if not location:
        raise RuntimeError("Drive upload session returned no Location")
    held = bytearray()
    offset = 0

    async def put(size: int, total: str) -> ApiResponse | None:
        nonlocal offset
        sent = (
            f"bytes {offset}-{offset + size - 1}/{total}"
            if size
            else f"bytes */{total}"
        )
        response: ApiResponse = await google_request(
            tm,
            "PUT",
            location,
            headers={"Content-Type": mime_type, "Content-Range": sent},
            data=bytes(held[:size]),
            read="response",
        )
        if response.status in (200, 201):
            return response
        if response.status != 308:
            raise RuntimeError(
                f"Unexpected Drive upload status: {response.status}"
            )
        acknowledged = response.headers.get("range", "")
        next_offset = (
            int(acknowledged.rsplit("-", 1)[-1]) + 1 if acknowledged else 0
        )
        if not offset < next_offset <= offset + size:
            raise RuntimeError("Drive upload session made no progress")
        del held[: next_offset - offset]
        offset = next_offset
        return None

    async with aclosing(chunks(data)) as source:
        async for piece in source:
            held += piece
            while len(held) > UPLOAD_CHUNK:
                await put(UPLOAD_CHUNK, "*")
    total = str(offset + len(held))
    while True:
        done = await put(len(held), total)
        if done is not None:
            return cast(dict[str, Any], done.data)
