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

import re
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, replace
from functools import partial
from typing import Any
from urllib.parse import urlsplit

import httpx

from mirage.commands.builtin.errors import HttpConnectError, HttpTimeoutError
from mirage.commands.builtin.utils.constants import HTTP_TIMEOUT_SECONDS
from mirage.commands.builtin.utils.cookie import (
    CookieJar,
    cookie_value,
    same_origin,
)
from mirage.io.stream import (
    OutputStream,
    close_quietly,
    counted,
    ensure_stream,
    prime_stream,
)
from mirage.io.types import ByteSource
from mirage.shell.bytes import SURROGATE_BASE, encode_text
from mirage.utils.encoding import percent_encoded

DEFAULT_PORTS = {"http": 80, "https": 443}


@dataclass(frozen=True, slots=True)
class HttpResponse:
    status: int
    reason: str
    # Empty for every redirect hop, which is let go unread; the final
    # hop's arrives as it is read when the request asked for a stream.
    body: ByteSource
    # The URL this hop was asked for and the method the client sent for
    # it: a redirect can move both (a POST becomes a GET on 301, 302 and
    # 303, in httpx as in curl).
    url: str
    # Wire order, names as the server spelled them, repeats kept.
    headers: tuple[tuple[str, str], ...] = ()
    method: str = "GET"
    # The redirect responses followed on the way here, in order; empty
    # when none was followed. curl -i and -v show every hop.
    history: tuple["HttpResponse", ...] = ()

    @property
    def is_error(self) -> bool:
        return self.status >= 400


def _percent_bytes(url: str) -> str:
    """A typed URL with each byte that is not UTF-8 as ``%XX``, as curl and
    wget send one in a path.

    Args:
        url (str): the URL, a raw byte riding as its surrogate escape.
    """
    return re.sub(
        "[\udc80-\udcff]",
        lambda raw: f"%{ord(raw[0]) - SURROGATE_BASE:02X}",
        url,
    )


def _form_text(text: str) -> str:
    """A form's name or value as it goes in the body.

    Args:
        text (str): the text typed.
    """
    return percent_encoded(text).replace("%20", "+")


def _endpoint(url: str) -> tuple[str, int]:
    parts = urlsplit(url)
    host = parts.hostname or ""
    port = parts.port or DEFAULT_PORTS.get(parts.scheme, 80)
    return host, port


def _hop(resp: Any, body: ByteSource) -> HttpResponse:
    return HttpResponse(
        status=resp.status_code,
        reason=resp.reason_phrase,
        body=body,
        url=str(resp.url),
        headers=tuple(resp.headers.multi_items()),
        method=resp.request.method,
    )


def _timeout(url: str, started: float) -> HttpTimeoutError:
    host, port = _endpoint(url)
    return HttpTimeoutError(
        host, port, int((time.monotonic() - started) * 1000)
    )


async def _streamed(
    client: Any, resp: Any, url: str, started: float
) -> AsyncIterator[bytes]:
    # The body as it arrives, under the same deadline and with the same
    # failures as the request; the client closes once it ends or is let go.
    try:
        async for chunk in resp.aiter_bytes():
            yield chunk
    except httpx.TimeoutException as exc:
        raise _timeout(url, started) from exc
    except httpx.TransportError as exc:
        host, port = _endpoint(url)
        raise HttpConnectError(host, port) from exc
    finally:
        await resp.aclose()
        await client.aclose()


async def http_request(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    data: bytes | None = None,
    timeout: float | None = HTTP_TIMEOUT_SECONDS,
    follow_redirects: bool = False,
    verify: bool = True,
    *,
    form_data: dict[str, str] | None = None,
    cookies: CookieJar | None = None,
    stream: bool = False,
) -> HttpResponse:
    """Send a request and answer what the server said, never deciding
    whether that is an error: curl treats a 404 as a successful transfer
    (exit 0, body on stdout) while wget treats it as exit 8, so the
    status has to reach the command.

    Args:
        url (str): where to send it.
        method (str): the request's method.
        headers (dict[str, str] | None): the only headers sent.
        data (bytes | None): the request's body.
        timeout (float | None): seconds before it is given up; None is
            no deadline at all (curl's ``--max-time 0``).
        follow_redirects (bool): follow each hop, kept in ``history``.
        verify (bool): False skips the check of the server's
            certificate (curl's -k).
        form_data (dict[str, str] | None): a form sent as the body.
        cookies (CookieJar | None): the jar every hop sends from and
            keeps the Set-Cookie headers in.
        stream (bool): hand the final body over as it arrives instead
            of holding all of it first, so a download costs one chunk
            of memory however large it is.
    """
    url = _percent_bytes(url)
    host, port = _endpoint(url)
    started = time.monotonic()
    # Headers and form fields go out as the bytes typed, whatever they spell.
    sent = [
        (encode_text(name), encode_text(value))
        for name, value in (headers or {}).items()
    ]
    if form_data is not None:
        data = "&".join(
            f"{_form_text(name)}={_form_text(value)}"
            for name, value in form_data.items()
        ).encode()
        if all(name.lower() != b"content-type" for name, _ in sent):
            sent.append(
                (b"Content-Type", b"application/x-www-form-urlencoded")
            )
    event_hooks: dict[str, list[Any]] = {}
    if cookies is not None:
        # The jar every hop sends from and keeps the Set-Cookie headers in.
        # Each hop's Cookie header is set here, over the one httpx would
        # build from its own cookies; httpx drops a Cookie header on every
        # redirect, so the one among `headers` is put back after the jar's
        # on the hops that stay on the first origin.
        # httpx hands each hop's URL over with its host in Punycode, so the
        # first URL goes through httpx too before the two are compared.
        first = str(httpx.URL(url))
        typed = next(
            (v for k, v in (headers or {}).items() if k.lower() == "cookie"),
            None,
        )

        async def send_cookies(request: Any) -> None:
            hop = str(request.url)
            value = cookie_value(
                cookies.header(hop), typed if same_origin(hop, first) else None
            )
            request.headers.pop("Cookie", None)
            if value is not None:
                request.headers = httpx.Headers(
                    [*request.headers.raw, (b"Cookie", encode_text(value))]
                )

        async def keep_cookies(response: Any) -> None:
            cookies.store(
                str(response.request.url),
                response.headers.get_list("set-cookie"),
            )

        event_hooks = {"request": [send_cookies], "response": [keep_cookies]}
    # Redirects are followed by hand: httpx reads every hop's body whole
    # before following it, and no hop's body is ever shown.
    client = httpx.AsyncClient(
        timeout=timeout,
        follow_redirects=False,
        verify=verify,
        event_hooks=event_hooks,
    )
    # httpx adds Accept, Accept-Encoding, Connection and its own
    # User-Agent to every request. curl and wget send only what they name,
    # so a request carries its caller's headers alone.
    client.headers.clear()
    handed = False
    history: list[HttpResponse] = []
    try:
        request = client.build_request(
            method,
            url,
            headers=sent,
            content=data,
        )
        while True:
            try:
                resp = await client.send(request, stream=True)
                redirect = resp.next_request if follow_redirects else None
                if not stream and redirect is None:
                    await resp.aread()
            # A timeout is a transport error too, so it is told apart first:
            # curl answers it with its own code (28), not the connect one.
            except httpx.TimeoutException as exc:
                raise _timeout(url, started) from exc
            except httpx.TransportError as exc:
                raise HttpConnectError(host, port) from exc
            if redirect is None:
                break
            await resp.aclose()
            history.append(_hop(resp, b""))
            if len(history) > client.max_redirects:
                raise httpx.TooManyRedirects(
                    "Exceeded maximum allowed redirects.",
                    request=redirect,
                )
            request = redirect
        if not stream:
            return replace(_hop(resp, resp.content), history=tuple(history))
        body = await prime_stream(_streamed(client, resp, url, started))
        handed = True
        return replace(_hop(resp, body), history=tuple(history))
    finally:
        if not handed:
            await client.aclose()


async def http_form_request(
    url: str,
    method: str = "POST",
    form_data: dict[str, str] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float | None = HTTP_TIMEOUT_SECONDS,
    follow_redirects: bool = False,
    verify: bool = True,
    cookies: CookieJar | None = None,
    stream: bool = False,
) -> HttpResponse:
    return await http_request(
        url,
        method,
        headers,
        timeout=timeout,
        follow_redirects=follow_redirects,
        verify=verify,
        form_data=form_data or {},
        cookies=cookies,
        stream=stream,
    )


async def http_get(
    url: str,
    headers: dict[str, str] | None = None,
    timeout: float | None = HTTP_TIMEOUT_SECONDS,
    follow_redirects: bool = True,
    stream: bool = False,
) -> HttpResponse:
    return await http_request(
        url,
        method="GET",
        headers=headers,
        timeout=timeout,
        follow_redirects=follow_redirects,
        stream=stream,
    )


def delivered(
    resp: HttpResponse, received: list[int], cut: list[HttpConnectError]
) -> OutputStream:
    """A response's body as it arrives, counted. A transfer that breaks off
    keeps what came, as curl's and wget's output does. Closing the body
    lets the connection go, whether or not it was ever read.

    Args:
        resp (HttpResponse): the final response.
        received (list[int]): one slot, the body bytes read so far.
        cut (list[HttpConnectError]): takes the failure that cut the
            transfer short, which the status reports once it ends.
    """

    async def body() -> AsyncIterator[bytes]:
        try:
            async for chunk in counted(ensure_stream(resp.body), received):
                yield chunk
        except HttpConnectError as exc:
            cut.append(exc)

    return OutputStream(body(), partial(close_quietly, resp.body), paced=True)
