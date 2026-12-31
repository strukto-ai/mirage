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

import asyncio
import json
import logging
import math
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from contextlib import aclosing
from typing import Any

import aiohttp
from aiohttp.payload import JsonPayload
from multidict import CIMultiDictProxy
from yarl import URL

from mirage.core.api.constants import DEFAULT_TIMEOUT, ERROR_BODY_BYTES
from mirage.core.api.errors import (
    ApiError,
    ResponseTooLargeError,
    error_body,
)
from mirage.core.api.session import SessionArg, resolve_session
from mirage.core.api.types import ApiResponse, ErrorOf, ReadMode, RetryPolicy
from mirage.io.constants import CHUNK_SIZE
from mirage.io.constants import MAX_BODY_BYTES as MAX_BODY_BYTES
from mirage.io.cooperative import chunks
from mirage.io.memory import body_limit, check_memory
from mirage.shell.bytes import lossy_text
from mirage.types import JsonValue
from mirage.utils.ranges import ByteWindow, range_header

logger = logging.getLogger(__name__)


def lowered_headers(headers: CIMultiDictProxy[str]) -> dict[str, str]:
    """A response's headers as a plain map, names lower-cased.

    A repeated header is joined the way fetch joins it, so a response
    carrying two ETags reads as neither on both hosts.

    Args:
        headers (CIMultiDictProxy[str]): the aiohttp response headers.
    """
    return {key.lower(): ", ".join(headers.getall(key)) for key in headers}


NO_RETRY = RetryPolicy()


async def api_stream(
    url: str,
    *,
    error_of: ErrorOf,
    method: str = "GET",
    json_body: JsonValue = None,
    headers: Mapping[str, str] | None = None,
    session: SessionArg = None,
    retry: RetryPolicy = NO_RETRY,
    sleep: Callable[[float], Awaitable[None]] | None = None,
    chunk_size: int = CHUNK_SIZE,
    on_response: Callable[[Mapping[str, str]], None] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
) -> AsyncGenerator[bytes, None]:
    """Pull a response in bounded chunks, closing it on early exit.

    Args:
        url (str): full download URL.
        error_of (ErrorOf): maps an HTTP failure to the backend's error.
        method (str): the HTTP method; a streamed answer to a POST, such
            as server-sent events, reads the same way as a download.
        json_body (JsonValue): the JSON request body; None sends none.
        headers (Mapping[str, str] | None): request headers.
        session (SessionArg): pool or live session to borrow, else owned here.
        retry (RetryPolicy): applied to opening the response only. Once a
            chunk has reached the caller a failure propagates, since a
            second attempt would hand it the same bytes twice.
        sleep (Callable[[float], Awaitable[None]] | None): the wait
            between attempts; None is ``asyncio.sleep``.
        chunk_size (int): the most bytes a yielded chunk carries.
        on_response (Callable[[Mapping[str, str]], None] | None): told the
            answering response's headers, lower-cased, once and before the
            first chunk, so an empty body reports them too.
        timeout (float): seconds an owned session's request may go without
            progress; a pooled or borrowed one already carries its own.
    """
    wait = asyncio.sleep if sleep is None else sleep
    yielded = False
    url = lossy_text(url)
    if headers is not None:
        headers = wire_headers(headers)
    sess, own = resolve_session(session, timeout)
    try:
        for attempt in range(retry.max_retries + 1):
            last = attempt == retry.max_retries
            try:
                opened = (
                    sess.get(url, headers=headers)
                    if method == "GET"
                    else sess.request(
                        method, url, headers=headers, json=json_body
                    )
                )
                async with opened as response:
                    if response.status >= 400:
                        text = await _read_prefix(response, ERROR_BODY_BYTES)
                        if last or not _worth_retrying(
                            response.status, text, retry
                        ):
                            raise error_of(response, text)
                        delay = _retry_delay(response, text, attempt, retry)
                        why = f"HTTP {response.status}"
                    else:
                        async with aclosing(
                            chunks(response.content.iter_chunked(chunk_size))
                        ) as source:
                            async for chunk in source:
                                if not yielded and on_response is not None:
                                    on_response(
                                        lowered_headers(response.headers)
                                    )
                                yielded = True
                                yield chunk
                        if not yielded and on_response is not None:
                            on_response(lowered_headers(response.headers))
                        return
            except _TRANSPORT as exc:
                if yielded or last or not retry.retry_transport:
                    raise
                delay = min(2.0**attempt, retry.max_backoff)
                why = type(exc).__name__
            _log_retry(method, url, why, delay)
            await wait(delay)
    finally:
        if own:
            await sess.close()


# What a dropped connection, a body cut short and a timeout raise. A
# policy with retry_transport resends on any of them, before or after the
# server answered, so a write that must never repeat rides a policy
# without it.
_TRANSPORT = (
    aiohttp.ClientConnectionError,
    aiohttp.ClientPayloadError,
    TimeoutError,
)


def _log_retry(method: str, url: str | URL, why: str, delay: float) -> None:
    """Log that a request is about to be sent again. Its address, and an
    error that quotes it, can carry a token, so only the host is named.

    Args:
        method (str): the request's method.
        url (str | URL): the address it went to.
        why (str): the status or the kind of error that ended the attempt.
        delay (float): the wait before the next one, in seconds.
    """
    logger.debug(
        "%s to %s ended in %s, sent again in %gs",
        method,
        URL(url).host,
        why,
        delay,
    )


def status_error(resp: aiohttp.ClientResponse, text: str) -> Exception:
    """The plain service error for a failed response: its status and
    reason, for an API whose body says nothing the caller words.

    Shaped as an ``ErrorOf`` so it can be passed to ``api_request``
    directly.

    Args:
        resp (aiohttp.ClientResponse): a response with status >= 400.
        text (str): the response body, ignored.
    """
    del text
    return ApiError(
        f"HTTP {resp.status} {resp.reason or ''}".rstrip(), resp.status
    )


def _usable_delay(value: float) -> bool:
    """Whether a server-supplied delay is one we can actually wait out.

    NaN and infinity both park the retry forever (``asyncio.sleep`` never
    wakes from either), and a negative delay is malformed per RFC 9110, so
    all three are as unusable as a header that does not parse at all.

    Args:
        value (float): the delay the server asked for, in seconds.
    """
    return math.isfinite(value) and value >= 0.0


def header_delay(
    resp: aiohttp.ClientResponse, attempt: int, retry: RetryPolicy
) -> float:
    """The wait a response's Retry-After asks for, or exponential backoff.

    Args:
        resp (aiohttp.ClientResponse): the retryable response.
        attempt (int): zero-based attempt number, exponent of the backoff.
        retry (RetryPolicy): supplies the backoff cap.
    """
    retry_after = resp.headers.get("Retry-After")
    if retry_after:
        try:
            delay = float(retry_after)
        except ValueError:
            # malformed Retry-After header: fall back to exponential backoff
            delay = math.nan
        if _usable_delay(delay):
            # max_backoff is the policy's ceiling on every inter-attempt
            # wait, so a server asking for more gets the ceiling
            return min(delay, retry.max_backoff)
    return min(2.0**attempt, retry.max_backoff)


def _body_delay(text: str, retry: RetryPolicy) -> float:
    value = error_body(text).get("retry_after")
    # json.loads accepts NaN/Infinity literals, and 1e999 overflows to
    # inf, so a body delay needs the same guard as a header one.
    if isinstance(value, (int, float)) and _usable_delay(float(value)):
        return min(float(value), retry.max_backoff)
    return min(1.0, retry.max_backoff)


def _retry_delay(
    resp: aiohttp.ClientResponse, text: str, attempt: int, retry: RetryPolicy
) -> float:
    """The wait before retrying a retryable response.

    Args:
        resp (aiohttp.ClientResponse): the retryable response.
        text (str): its body, for a policy that reads the delay there.
        attempt (int): zero-based attempt number.
        retry (RetryPolicy): supplies the delay source, floor and cap.
    """
    if retry.delay_source == "body":
        delay = _body_delay(text, retry)
    else:
        delay = header_delay(resp, attempt, retry)
    return floored_delay(delay, resp.status, retry)


def _worth_retrying(status: int, text: str, retry: RetryPolicy) -> bool:
    return status in retry.statuses and (
        retry.retryable is None or retry.retryable(status, text)
    )


def floored_delay(delay: float, status: int, retry: RetryPolicy) -> float:
    """Raise a wait to the policy's floor for this status, then cap it.

    Args:
        delay (float): the wait the delay source chose.
        status (int): the retryable response's status.
        retry (RetryPolicy): supplies the floor and the cap.
    """
    floor = retry.min_delays.get(status)
    if floor is None:
        return delay
    return min(max(delay, floor), retry.max_backoff)


async def _read_buffer(
    resp: aiohttp.ClientResponse,
    window: ByteWindow | None,
    max_body_bytes: int,
) -> bytearray:
    """Retain a bounded binary body, skipping an ignored range incrementally.

    A finite window on a full response stops at its requested end. A 206
    already claims to be the window, so excess bytes are a failure rather
    than an object silently truncated to fit. The response context closes
    unread data on early return or refusal.

    Args:
        resp (aiohttp.ClientResponse): the successful response to read.
        window (ByteWindow | None): the requested byte range, if any.
        max_body_bytes (int): maximum retained bytes, counted after decoding.
    """
    max_body_bytes = min(max_body_bytes, body_limit())
    skip = 0 if window is None or resp.status == 206 else window.offset
    size = None if window is None else window.size
    limit = max_body_bytes if size is None else min(size, max_body_bytes)
    data = bytearray()
    try:
        async with aclosing(
            chunks(resp.content.iter_chunked(CHUNK_SIZE))
        ) as source:
            async for chunk in source:
                skipped = min(skip, len(chunk))
                skip -= skipped
                chunk = chunk[skipped:]
                if resp.status != 206 and size is not None:
                    chunk = chunk[: size - len(data)]
                if len(data) + len(chunk) > limit:
                    raise ResponseTooLargeError(limit)
                check_memory(len(data) + len(chunk))
                data.extend(chunk)
                if (
                    resp.status != 206
                    and size is not None
                    and len(data) == size
                ):
                    break
    except BaseException:
        resp.close()
        raise
    return data


async def _read_bytes(
    resp: aiohttp.ClientResponse,
    window: ByteWindow | None,
    max_body_bytes: int,
) -> bytes:
    """Return exact-sized binary bytes.

    Args:
        resp (aiohttp.ClientResponse): the response to read.
        window (ByteWindow | None): requested byte range.
        max_body_bytes (int): maximum retained bytes.
    """
    return bytes(await _read_buffer(resp, window, max_body_bytes))


async def _read_prefix(resp: aiohttp.ClientResponse, limit: int) -> str:
    """Keep a lossy UTF-8 prefix and close the unread error body.

    Args:
        resp (aiohttp.ClientResponse): the failed response.
        limit (int): maximum bytes to retain.
    """
    data = bytearray()
    try:
        async for chunk in resp.content.iter_chunked(CHUNK_SIZE):
            data.extend(chunk[: limit - len(data)])
            if len(data) == limit:
                break
    finally:
        resp.close()
    return data.decode("utf-8-sig", errors="replace")


async def _read_answer(
    resp: aiohttp.ClientResponse,
    read: ReadMode,
    window: ByteWindow | None,
    max_body_bytes: int,
    method: str,
) -> Any:
    """A successful response as ``read`` asks for it (see ``api_request``).

    Args:
        resp (aiohttp.ClientResponse): the response to read.
        read (ReadMode): what of it the caller wants.
        window (ByteWindow | None): the byte range requested.
        max_body_bytes (int): maximum retained bytes.
        method (str): request method; HEAD lengths describe metadata.
    """
    if read == "none":
        return None
    if read == "location":
        return resp.headers.get("Location")
    if read in ("bytes", "bytes_response"):
        data = await _read_bytes(resp, window, max_body_bytes)
        if read == "bytes":
            return data
        return ApiResponse(data, resp.status, lowered_headers(resp.headers))
    text = await _read_text(resp, max_body_bytes, method)
    if read == "text":
        return text
    if read == "json":
        # 204 and an empty 2xx have nothing to decode; the caller gets None
        # rather than a parse error on a call that worked.
        return json.loads(text) if text else None
    decoded: Any = None
    if text:
        try:
            decoded = json.loads(text)
        except ValueError:
            decoded = text
    return ApiResponse(decoded, resp.status, lowered_headers(resp.headers))


async def _read_text(
    resp: aiohttp.ClientResponse, max_body_bytes: int, method: str
) -> str:
    """Decode a bounded success body without copying its retained bytes.

    Args:
        resp (aiohttp.ClientResponse): the successful response.
        max_body_bytes (int): per-call ceiling, bounded by the workspace's
            max_body_bytes and memory budget.
        method (str): request method; HEAD lengths describe metadata.
    """
    limit = min(max_body_bytes, body_limit())
    length = resp.headers.get("Content-Length")
    if (
        method.upper() != "HEAD"
        and "Content-Encoding" not in resp.headers
        and length is not None
        and int(length) > limit
    ):
        resp.close()
        raise ResponseTooLargeError(limit)
    data = await _read_buffer(resp, None, limit)
    return data.decode("utf-8-sig", errors="replace")


def merge_headers(
    defaults: dict[str, str], overrides: Mapping[str, str] | None
) -> dict[str, str]:
    """Apply per-request headers once per case-insensitive name.

    Args:
        defaults (dict[str, str]): the client's usual headers.
        overrides (Mapping[str, str] | None): values supplied by the caller.
    """
    if not overrides:
        return defaults
    fields = {k.lower(): (k, v) for k, v in defaults.items()}
    for name, value in overrides.items():
        fields[name.lower()] = (name, value)
    return dict(fields.values())


def wire_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Headers as text, which the client would drop a byte of that is not
    UTF-8.

    Args:
        headers (Mapping[str, str]): each header's value by its name.
    """
    return {name: lossy_text(value) for name, value in headers.items()}


def _wire_text(value: Any) -> Any:
    """A query value as text, which the URL builder would drop a byte of
    that is not UTF-8.

    Args:
        value (Any): a string, a list of them, or another scalar.
    """
    if isinstance(value, str):
        return lossy_text(value)
    if isinstance(value, (list, tuple)):
        return [_wire_text(one) for one in value]
    return value


async def api_request(
    method: str,
    url: str | URL,
    *,
    error_of: ErrorOf,
    headers: Mapping[str, str] | None = None,
    params: Mapping[str, Any] | None = None,
    json_body: JsonValue = None,
    json_body_present: bool | None = None,
    data: Any = None,
    retry: RetryPolicy = NO_RETRY,
    read: ReadMode = "json",
    window: ByteWindow | None = None,
    max_body_bytes: int | None = None,
    session: SessionArg = None,
    timeout: float = DEFAULT_TIMEOUT,
    sleep: Callable[[float], Awaitable[None]] | None = None,
    allow_redirects: bool = True,
    skip_auto_headers: tuple[str, ...] = (),
) -> Any:
    """One round-trip against an HTTP API, with retry and error mapping.

    Args:
        method (str): HTTP method.
        url (str | URL): full request URL; a URL built with
            ``encoded=True`` is sent as it is.
        error_of (ErrorOf): maps a >= 400 response and its body text to the
            backend's own exception; the kit never invents an error shape.
        headers (Mapping[str, str] | None): request headers, already merged
            by the caller.
        params (Mapping[str, Any] | None): query parameters.
        json_body (JsonValue): JSON request body. None sends no body, so a
            caller that means "send an empty object" passes ``{}``
            explicitly.
        json_body_present (bool | None): override whether ``json_body`` is
            sent. This distinguishes an explicit JSON null from no body;
            absent, None means no body.
        data (Any): raw request body (bytes, or a mapping sent as a form),
            for endpoints that do not speak JSON; exclusive with json_body.
        retry (RetryPolicy): which statuses to retry and how long to wait.
        read (ReadMode): "json" parses the body (an empty one reads as
            None); "none" ignores it; "bytes" returns it raw, trimmed to
            ``window`` when the server ignored the Range; "text" returns it
            as a string; "location" returns the Location header; "response"
            returns decoded data with status and lower-cased headers;
            "bytes_response" returns the "bytes" body with the same status
            and headers, for a caller that needs a content token the
            response carries.
        window (ByteWindow | None): the byte range to request; the Range
            header and the trim-if-unranged guard both come from it.
        max_body_bytes (int | None): maximum decoded bytes retained by any
            successful buffered read, bounded by the workspace max_body_bytes
            (default 64 MiB) and memory budget. A finite non-negative safe
            integer. Excess raises ResponseTooLargeError without retrying.
            Ignored-range prefixes do not count.
        session (SessionArg): a live session to reuse across calls, or
            the SessionPool it should come from -- a pool materializes
            its session only here, when the request actually sends; the
            kit opens and closes its own when absent.
        timeout (float): seconds a kit-owned session's request may go
            without progress; a reused session already carries its own.
        sleep (Callable[[float], Awaitable[None]] | None): the wait
            between attempts, in seconds, injectable so a test or a
            simulated clock spends no real time; None is ``asyncio.sleep``.
        allow_redirects (bool): follow a 3xx answer; when False it comes
            back as the answer.
        skip_auto_headers (tuple[str, ...]): headers aiohttp would add
            on its own and must not, such as the
            ``application/octet-stream`` Content-Type it gives a bodiless
            POST, PUT or PATCH.
    """

    if max_body_bytes is None:
        max_body_bytes = body_limit()
    if (
        isinstance(max_body_bytes, bool)
        or not isinstance(max_body_bytes, int)
        or not 0 <= max_body_bytes <= 2**53 - 1
    ):
        raise ValueError("max_body_bytes must be a non-negative safe integer")

    wait = asyncio.sleep if sleep is None else sleep
    # A service takes text: a byte that is not UTF-8 goes over as U+FFFD.
    if isinstance(url, str):
        url = lossy_text(url)
    if params is not None:
        params = {name: _wire_text(value) for name, value in params.items()}
    if headers is not None:
        headers = wire_headers(headers)
    if window is not None:
        header = range_header(window.offset, window.size)
        if header is not None:
            headers = {**(headers or {}), "Range": header}
    if json_body_present is None:
        json_body_present = json_body is not None
    body: dict[str, Any] = {"data": data}
    if json_body_present:
        # aiohttp reads a json of None as no body at all.
        body = (
            {"data": JsonPayload(None)}
            if json_body is None
            else {"json": json_body, "data": data}
        )
    sess, own = resolve_session(session, timeout=timeout)
    try:
        for attempt in range(retry.max_retries + 1):
            last = attempt == retry.max_retries
            # Raised past the except below, so an error the backend maps a
            # status to never comes back for another attempt.
            failure: Exception | None = None
            try:
                async with sess.request(
                    method,
                    url,
                    headers=headers,
                    params=params,
                    allow_redirects=allow_redirects,
                    skip_auto_headers=skip_auto_headers,
                    **body,
                ) as resp:
                    if resp.status < 400 and resp.status not in retry.statuses:
                        return await _read_answer(
                            resp, read, window, max_body_bytes, method
                        )
                    text = await _read_prefix(resp, ERROR_BODY_BYTES)
                    if last or not _worth_retrying(resp.status, text, retry):
                        failure = error_of(resp, text)
                    else:
                        delay = _retry_delay(resp, text, attempt, retry)
                        why = f"HTTP {resp.status}"
            except _TRANSPORT as exc:
                if last or not retry.retry_transport:
                    raise
                delay = min(2.0**attempt, retry.max_backoff)
                why = type(exc).__name__
            if failure is not None:
                raise failure
            _log_retry(method, url, why, delay)
            await wait(delay)
    finally:
        if own:
            await sess.close()
