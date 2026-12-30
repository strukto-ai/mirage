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

import httpx
import pytest

from mirage import RAMVFS, Workspace
from mirage.commands.builtin.errors import HttpConnectError, HttpTimeoutError
from mirage.commands.builtin.utils import http as http_mod
from mirage.commands.builtin.utils.cookie import CookieJar
from mirage.commands.builtin.utils.http import (
    _endpoint,
    delivered,
    http_form_request,
    http_request,
)
from mirage.commands.builtin.utils.types import HttpResponse
from mirage.io.stream import close_quietly
from mirage.io.types import materialize
from mirage.utils.errors import MirageAbortError


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "curl http://x.test/",
        "curl -F x=y http://x.test/",
        "wget -q -O - http://x.test/",
    ],
)
async def test_shell_http_yields_and_cancellation_closes_request(
    httpx_mock, command
):
    entered, cleaned = asyncio.Event(), asyncio.Event()

    async def response(request):
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned.set()
        return httpx.Response(200)

    httpx_mock.add_callback(response)
    ws = Workspace({})
    cancel = asyncio.Event()
    task = asyncio.create_task(ws.shell(command, cancel=cancel))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        cancel.set()
        with pytest.raises(MirageAbortError):
            await asyncio.wait_for(task, 2)
        assert cleaned.is_set()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await ws.close()


class _FakeHeaders:
    def __init__(self, items: list[tuple[str, str]]) -> None:
        self._items = items

    def multi_items(self) -> list[tuple[str, str]]:
        return list(self._items)


class _FakeRequest:
    def __init__(self, method: str) -> None:
        self.method = method


class _FakeResponse:
    def __init__(
        self,
        status: int,
        reason: str,
        content: bytes,
        headers: list[tuple[str, str]] | None = None,
        url: str = "http://x.test/f",
        method: str = "GET",
    ) -> None:
        self.status_code = status
        self.reason_phrase = reason
        self.content = content
        self.headers = _FakeHeaders(headers or [])
        self.url = url
        self.request = _FakeRequest(method)
        self.next_request = None

    async def aread(self) -> bytes:
        return self.content


class _FakeClient:
    def __init__(self, resp=None, exc=None, **kwargs) -> None:
        self.resp = resp
        self.exc = exc
        self.kwargs = kwargs
        self.headers: dict[str, str] = {}
        self.calls: list[dict] = []

    def build_request(
        self, method, url, headers=None, content=None, data=None
    ):
        return {
            "method": method,
            "url": url,
            "headers": headers,
            "content": content,
        }

    async def send(self, request, stream=False):
        self.calls.append(request)
        if self.exc is not None:
            raise self.exc
        return self.resp

    async def aclose(self) -> None:
        self.closed = True


class _FakeTransportError(Exception):
    pass


class _FakeTimeoutException(_FakeTransportError):
    pass


class _FakeHttpx:
    TransportError = _FakeTransportError
    TimeoutException = _FakeTimeoutException

    def __init__(self, resp=None, exc=None) -> None:
        self.resp = resp
        self.exc = exc
        self.client: _FakeClient | None = None
        self.client_kwargs: dict = {}

    def AsyncClient(self, **kwargs):
        self.client_kwargs = kwargs
        self.client = _FakeClient(resp=self.resp, exc=self.exc, **kwargs)
        return self.client


@pytest.mark.asyncio
async def test_a_request_carries_only_its_callers_headers(httpx_mock):
    # curl and wget send only the headers they name, so none of httpx's
    # own (Accept, Accept-Encoding, Connection, User-Agent) rides along.
    httpx_mock.add_response(url="http://x.test/h", text="ok")
    httpx_mock.add_response(url="http://x.test/h", text="ok")
    await http_request(
        "http://x.test/h",
        headers={"User-Agent": "curl/8.14.1", "Accept": "*/*"},
    )
    await http_request("http://x.test/h")
    named, bare = (
        {name.lower(): value for name, value in request.headers.items()}
        for request in httpx_mock.get_requests()
    )
    assert named == {
        "host": "x.test",
        "user-agent": "curl/8.14.1",
        "accept": "*/*",
    }
    assert bare == {"host": "x.test"}


@pytest.mark.parametrize(
    "url,expected",
    [
        ("http://example.com/x", ("example.com", 80)),
        ("https://example.com/x", ("example.com", 443)),
        ("http://127.0.0.1:1/x", ("127.0.0.1", 1)),
        ("https://host:8443/x", ("host", 8443)),
    ],
)
def test_endpoint_defaults_the_port_by_scheme(url, expected):
    assert _endpoint(url) == expected


def test_is_error_is_status_driven():
    assert not HttpResponse(200, "OK", b"", "u").is_error
    assert not HttpResponse(302, "Found", b"", "u").is_error
    assert HttpResponse(404, "Not Found", b"", "u").is_error
    assert HttpResponse(500, "Server Error", b"", "u").is_error


# The load-bearing behavior: a non-2xx is reported as a status, never raised.
# curl exits 0 and prints the body for a 404 while wget exits 8, so only the
# caller can decide, and an earlier raise_for_status() here made both fail.
@pytest.mark.asyncio
async def test_error_status_is_returned_not_raised(monkeypatch):
    fake = _FakeHttpx(resp=_FakeResponse(404, "Not Found", b"nope"))
    monkeypatch.setattr(http_mod, "httpx", fake)
    resp = await http_request("http://x.test/missing")
    assert (resp.status, resp.reason, resp.body) == (404, "Not Found", b"nope")
    assert resp.is_error


@pytest.mark.asyncio
async def test_transport_error_becomes_http_connect_error(monkeypatch):
    fake = _FakeHttpx(exc=_FakeTransportError("refused"))
    monkeypatch.setattr(http_mod, "httpx", fake)
    with pytest.raises(HttpConnectError) as excinfo:
        await http_request("http://127.0.0.1:1/x")
    assert (excinfo.value.host, excinfo.value.port) == ("127.0.0.1", 1)


@pytest.mark.asyncio
async def test_redirects_are_not_followed_by_default(httpx_mock):
    httpx_mock.add_response(
        url="http://x.test/r", status_code=302, headers=[("Location", "/f")]
    )
    resp = await http_request("http://x.test/r")
    assert (resp.status, resp.history) == (302, ())


@pytest.mark.asyncio
async def test_followed_redirects_are_kept_as_history_in_order(httpx_mock):
    httpx_mock.add_response(
        url="http://x.test/r",
        status_code=302,
        headers=[("Location", "/f")],
        content=b"302: Found",
    )
    httpx_mock.add_response(url="http://x.test/f", content=b"ok")
    resp = await http_request("http://x.test/r", follow_redirects=True)
    assert [(h.status, h.url) for h in resp.history] == [
        (302, "http://x.test/r")
    ]
    assert ("location", "/f") in resp.history[0].headers
    assert resp.history[0].body == b""
    assert (resp.status, resp.url, resp.body) == (
        200,
        "http://x.test/f",
        b"ok",
    )


@pytest.mark.asyncio
async def test_each_hop_reports_the_method_the_client_sent(httpx_mock):
    # A 302 turns a POST into a GET, in httpx as in curl.
    httpx_mock.add_response(
        url="http://x.test/r", status_code=302, headers=[("Location", "/f")]
    )
    httpx_mock.add_response(url="http://x.test/f")
    resp = await http_request(
        "http://x.test/r", method="POST", data=b"a=1", follow_redirects=True
    )
    assert resp.history[0].method == "POST"
    assert resp.method == "GET"


class _CountedBody(httpx.AsyncByteStream):
    def __init__(self, chunks: int) -> None:
        self.chunks = chunks
        self.pulled = 0

    async def __aiter__(self):
        for _ in range(self.chunks):
            self.pulled += 1
            yield b"x" * 1048576


@pytest.mark.asyncio
async def test_a_redirect_body_is_let_go_unread(httpx_mock):
    hop = _CountedBody(64)
    httpx_mock.add_callback(
        lambda request: httpx.Response(
            302, headers=[("Location", "/end")], stream=hop
        ),
        url="http://x.test/big",
    )
    httpx_mock.add_response(url="http://x.test/end", content=b"ok")
    ws = Workspace({"/": RAMVFS()}, max_memory="8MB", max_body_bytes="1MB")
    try:
        io = await ws.shell("curl -sL http://x.test/big")
        assert (io.exit_code, await materialize(io.stdout)) == (0, b"ok")
    finally:
        await ws.close()
    assert hop.pulled <= 1


@pytest.mark.asyncio
async def test_timeout_becomes_http_timeout_error_with_elapsed_ms(monkeypatch):
    fake = _FakeHttpx(exc=_FakeTimeoutException("read timed out"))
    monkeypatch.setattr(http_mod, "httpx", fake)
    with pytest.raises(HttpTimeoutError) as excinfo:
        await http_request("http://127.0.0.1:1/f", timeout=0.5)
    assert isinstance(excinfo.value, HttpConnectError)
    assert (excinfo.value.host, excinfo.value.port) == ("127.0.0.1", 1)
    assert excinfo.value.elapsed_ms >= 0
    assert fake.client_kwargs["timeout"] == 0.5


@pytest.mark.asyncio
async def test_none_timeout_reaches_the_client(monkeypatch):
    # curl's `--max-time 0` disables the deadline; httpx spells that None.
    fake = _FakeHttpx(resp=_FakeResponse(200, "OK", b"x"))
    monkeypatch.setattr(http_mod, "httpx", fake)
    await http_request("http://x.test/f", timeout=None)
    assert fake.client_kwargs["timeout"] is None


@pytest.mark.asyncio
async def test_response_headers_are_captured_in_order(monkeypatch):
    fake = _FakeHttpx(
        resp=_FakeResponse(
            200,
            "OK",
            b"x",
            [
                ("Content-Type", "text/plain"),
                ("Set-Cookie", "a"),
                ("Set-Cookie", "b"),
            ],
        )
    )
    monkeypatch.setattr(http_mod, "httpx", fake)
    resp = await http_request("http://x.test/f")
    assert resp.headers == (
        ("Content-Type", "text/plain"),
        ("Set-Cookie", "a"),
        ("Set-Cookie", "b"),
    )


def _cookies_sent(httpx_mock) -> list[str | None]:
    return [r.headers.get("cookie") for r in httpx_mock.get_requests()]


@pytest.mark.asyncio
async def test_a_cookie_a_redirect_set_goes_on_the_next_hop_and_stays(
    httpx_mock,
):
    httpx_mock.add_response(
        url="http://x.test/hop",
        status_code=302,
        headers=[
            ("Location", "/next"),
            ("Set-Cookie", "h=1; Path=/"),
            ("Set-Cookie", "k=2; Path=/"),
        ],
    )
    httpx_mock.add_response(url="http://x.test/next", text="ok")
    jar = CookieJar(True)
    await http_request("http://x.test/hop", follow_redirects=True, cookies=jar)
    assert _cookies_sent(httpx_mock) == [None, "k=2; h=1"]
    assert jar.sent == [None, "k=2; h=1"]
    assert [c.name for c in jar.cookies] == ["h", "k"]


@pytest.mark.asyncio
async def test_nothing_crosses_a_hop_with_the_engine_off(httpx_mock):
    httpx_mock.add_response(
        url="http://x.test/hop",
        status_code=302,
        headers=[("Location", "/next"), ("Set-Cookie", "h=1; Path=/")],
    )
    httpx_mock.add_response(url="http://x.test/next", text="ok")
    await http_request(
        "http://x.test/hop", follow_redirects=True, cookies=CookieJar(False)
    )
    assert _cookies_sent(httpx_mock) == [None, None]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "location,after",
    [("/next", "y=2; x=1"), ("http://other.test/next", "y=2")],
)
async def test_a_typed_cookie_follows_the_jar_on_the_first_origin_only(
    httpx_mock, location, after
):
    httpx_mock.add_response(
        url="http://x.test/hop",
        status_code=302,
        headers=[("Location", location)],
    )
    httpx_mock.add_response(url=httpx.URL("http://x.test/hop").join(location))
    await http_request(
        "http://x.test/hop",
        headers={"Cookie": "x=1"},
        follow_redirects=True,
        cookies=CookieJar(False, "y=2"),
    )
    assert _cookies_sent(httpx_mock) == ["y=2; x=1", after]


class _StalledBody(httpx.AsyncByteStream):
    def __aiter__(self):
        return self

    async def __anext__(self) -> bytes:
        raise httpx.ReadTimeout("body stalled")


@pytest.mark.asyncio
async def test_the_cookies_of_a_response_whose_body_fails_are_kept(httpx_mock):
    httpx_mock.add_callback(
        lambda request: httpx.Response(
            200,
            headers=[("Set-Cookie", "f=1; Path=/")],
            stream=_StalledBody(),
        ),
        url="http://x.test/x",
    )
    jar = CookieJar(True)
    with pytest.raises(HttpTimeoutError):
        await http_request("http://x.test/x", cookies=jar)
    assert [c.name for c in jar.cookies] == ["f"]


@pytest.mark.asyncio
async def test_a_typed_cookie_reaches_a_unicode_host_it_was_typed_for(
    httpx_mock,
):
    httpx_mock.add_response(
        url="http://xn--bcher-kva.test/hop",
        status_code=302,
        headers=[("Location", "/next")],
    )
    httpx_mock.add_response(url="http://xn--bcher-kva.test/next")
    await http_request(
        "http://bücher.test/hop",
        headers={"Cookie": "x=1"},
        follow_redirects=True,
        cookies=CookieJar(False),
    )
    assert _cookies_sent(httpx_mock) == ["x=1", "x=1"]


@pytest.mark.asyncio
async def test_a_typed_cookie_comes_back_with_the_first_origin(httpx_mock):
    httpx_mock.add_response(
        url="http://x.test/hop",
        status_code=302,
        headers=[("Location", "http://other.test/back")],
    )
    httpx_mock.add_response(
        url="http://other.test/back",
        status_code=302,
        headers=[("Location", "http://x.test/end")],
    )
    httpx_mock.add_response(url="http://x.test/end")
    await http_request(
        "http://x.test/hop",
        headers={"Cookie": "x=1"},
        follow_redirects=True,
        cookies=CookieJar(False),
    )
    assert _cookies_sent(httpx_mock) == ["x=1", None, "x=1"]


@pytest.mark.asyncio
async def test_a_body_that_breaks_off_keeps_what_came():
    lost = HttpConnectError("x.test", 80)

    async def body():
        yield b"abc"
        raise lost

    received, cut = [0], []
    out = delivered(
        HttpResponse(200, "OK", body(), "http://x.test/"), received, cut
    )
    assert await materialize(out) == b"abc"
    assert (received, cut) == ([3], [lost])


@pytest.mark.asyncio
async def test_closing_a_body_nobody_read_lets_the_connection_go():
    closed: list[bool] = []

    class Body:
        def __aiter__(self):
            return self

        async def __anext__(self):
            pytest.fail("read a body nobody asked for")

        async def aclose(self):
            closed.append(True)

    out = delivered(HttpResponse(200, "OK", Body(), "http://x.test/"), [0], [])
    await close_quietly(out)
    assert closed


@pytest.mark.asyncio
async def test_a_raw_byte_goes_out_as_curl_sends_it(httpx_mock):
    # ``%FF`` in the URL, the byte itself in a header, and encoded in a form.
    httpx_mock.add_response(url="http://x.test/n%FF?q=%FF", text="ok")
    httpx_mock.add_response(url="http://x.test/f", method="POST", text="ok")
    await http_request(
        "http://x.test/n\udcff?q=\udcff", headers={"X": "a\udcff"}
    )
    await http_form_request(
        "http://x.test/f", form_data={"k\udcff": "a b\udcff"}
    )
    typed, form = httpx_mock.get_requests()
    assert typed.url.raw_path == b"/n%FF?q=%FF"
    assert (b"X", b"a\xff") in typed.headers.raw
    assert form.content == b"k%FF=a+b%FF"
    assert form.headers["content-type"] == "application/x-www-form-urlencoded"
