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
import gzip
import json
from collections.abc import AsyncGenerator, Iterable
from unittest.mock import AsyncMock, MagicMock

import aiohttp
import pytest
import pytest_asyncio
from aiohttp import web
from aiohttp.test_utils import TestServer
from aioresponses import aioresponses
from multidict import CIMultiDict, CIMultiDictProxy
from yarl import URL

from mirage.core.api.client import (
    NO_RETRY,
    SessionPool,
    _body_delay,
    api_request,
    api_stream,
    floored_delay,
    header_delay,
    resolve_session,
    stall_timeout,
    status_error,
)
from mirage.core.api.constants import ERROR_BODY_BYTES
from mirage.core.api.errors import ApiError, ResponseTooLargeError
from mirage.core.api.types import RetryPolicy
from mirage.io.constants import MAX_BODY_BYTES
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.utils.ranges import ByteWindow

TARGET = "https://api.test/v1/thing"


class _Boom(RuntimeError):
    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"boom {status}")
        self.status = status
        self.body = body


def _error_of(resp: aiohttp.ClientResponse, body: str) -> Exception:
    return _Boom(resp.status, body)


@pytest.mark.asyncio
async def test_json_read_returns_the_parsed_body():
    with aioresponses() as m:
        m.get(TARGET, payload={"ok": True})
        result = await api_request("GET", TARGET, error_of=_error_of)
    assert result == {"ok": True}


@pytest.mark.asyncio
async def test_read_none_ignores_the_body():
    with aioresponses() as m:
        m.put(TARGET, status=204)
        result = await api_request(
            "PUT", TARGET, error_of=_error_of, read="none"
        )
    assert result is None


@pytest.mark.asyncio
async def test_an_error_status_maps_through_the_hook():
    with aioresponses() as m:
        m.get(TARGET, status=404, body='{"message": "nope"}')
        with pytest.raises(_Boom) as exc:
            await api_request("GET", TARGET, error_of=_error_of)
    assert exc.value.status == 404
    assert exc.value.body == '{"message": "nope"}'


@pytest.mark.asyncio
async def test_status_error_carries_the_response_status():
    with aioresponses() as m:
        m.get(TARGET, status=500, body="broken")
        with pytest.raises(ApiError) as exc:
            await api_request("GET", TARGET, error_of=status_error)
    assert exc.value.status == 500


@pytest.mark.asyncio
async def test_body_delay_retries_then_succeeds():
    retry = RetryPolicy(
        statuses=frozenset({429}), max_retries=2, delay_source="body"
    )
    with aioresponses() as m:
        m.get(TARGET, status=429, payload={"retry_after": 0.001})
        m.get(TARGET, payload={"ok": 1})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, retry=retry
        )
    assert result == {"ok": 1}


@pytest.mark.asyncio
async def test_exhausted_retries_map_through_the_hook():
    retry = RetryPolicy(
        statuses=frozenset({429}), max_retries=2, delay_source="body"
    )
    with aioresponses() as m:
        for _ in range(3):
            m.get(TARGET, status=429, payload={"retry_after": 0.001})
        with pytest.raises(_Boom) as exc:
            await api_request("GET", TARGET, error_of=_error_of, retry=retry)
    assert exc.value.status == 429


@pytest.mark.asyncio
async def test_header_delay_retries_on_retry_after():
    retry = RetryPolicy(statuses=frozenset({503}), max_retries=1)
    with aioresponses() as m:
        m.get(TARGET, status=503, headers={"Retry-After": "0.001"})
        m.get(TARGET, payload={"ok": 2})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, retry=retry
        )
    assert result == {"ok": 2}


@pytest.mark.asyncio
async def test_an_injected_sleep_takes_every_wait():
    waits: list[float] = []

    async def _record(seconds: float) -> None:
        waits.append(seconds)

    retry = RetryPolicy(statuses=frozenset({503}), max_retries=2)
    with aioresponses() as m:
        m.get(TARGET, status=503, headers={"Retry-After": "30"})
        m.get(TARGET, status=503)
        m.get(TARGET, payload={"ok": 5})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, retry=retry, sleep=_record
        )
    assert result == {"ok": 5}
    assert waits == [30.0, 2.0]


@pytest.mark.asyncio
async def test_no_retry_by_default():
    with aioresponses() as m:
        m.get(TARGET, status=429, payload={"retry_after": 30})
        with pytest.raises(_Boom):
            await api_request(
                "GET", TARGET, error_of=_error_of, retry=NO_RETRY
            )
    # a second registered response would have been consumed by a retry
    assert len(m.requests[("GET", URL(TARGET))]) == 1


@pytest.mark.asyncio
async def test_params_reach_the_query_string():
    with aioresponses() as m:
        m.get(f"{TARGET}?a=1&b=x", payload={"ok": 3})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, params={"a": 1, "b": "x"}
        )
    assert result == {"ok": 3}


def test_header_delay_prefers_the_header_and_caps_every_wait():
    retry = RetryPolicy(
        statuses=frozenset({429}), max_retries=8, max_backoff=4.0
    )

    class _Resp:
        headers = {"Retry-After": "2.5"}

    assert header_delay(_Resp(), 0, retry) == 2.5

    class _Above:
        headers = {"Retry-After": "7.5"}

    # max_backoff is the ceiling on server-asked waits too, so a Retry-After
    # above it cannot stall a command past the configured limit
    assert header_delay(_Above(), 0, retry) == 4.0

    class _Bare:
        headers = {}

    assert header_delay(_Bare(), 1, retry) == 2.0
    assert header_delay(_Bare(), 6, retry) == 4.0

    class _Malformed:
        headers = {"Retry-After": "soon"}

    # malformed header falls back to exponential backoff
    assert header_delay(_Malformed(), 0, retry) == 1.0


def test_body_delay_reads_retry_after_and_falls_back():
    retry = RetryPolicy(
        statuses=frozenset({429}), max_retries=8, max_backoff=4.0
    )
    assert _body_delay('{"retry_after": 2.5}', retry) == 2.5
    assert _body_delay('{"retry_after": 7.5}', retry) == 4.0
    assert _body_delay('{"retry_after": "soon"}', retry) == 1.0
    assert _body_delay("not json", retry) == 1.0
    assert _body_delay("[1, 2]", retry) == 1.0
    # the 1s fallback bows to a ceiling below it
    tight = RetryPolicy(
        statuses=frozenset({429}), max_retries=8, max_backoff=0.5
    )
    assert _body_delay("not json", tight) == 0.5


def test_header_delay_refuses_a_delay_it_could_never_wake_from():
    retry = RetryPolicy(
        statuses=frozenset({429}), max_retries=8, max_backoff=4.0
    )

    class _Resp:
        headers: dict[str, str] = {}

    # asyncio.sleep() never wakes from NaN or inf, and a negative delay
    # retries instantly: all fall back to backoff, as "soon" does.
    for value in ("NaN", "Infinity", "-Infinity", "-5"):
        _Resp.headers = {"Retry-After": value}
        assert header_delay(_Resp(), 0, retry) == 1.0


def test_body_delay_refuses_a_delay_it_could_never_wake_from():
    retry = RetryPolicy(
        statuses=frozenset({429}), max_retries=8, max_backoff=4.0
    )
    # json.loads accepts these literals, and 1e999 overflows to inf.
    assert _body_delay('{"retry_after": NaN}', retry) == 1.0
    assert _body_delay('{"retry_after": Infinity}', retry) == 1.0
    assert _body_delay('{"retry_after": 1e999}', retry) == 1.0
    assert _body_delay('{"retry_after": -5}', retry) == 1.0


@pytest.mark.asyncio
async def test_json_read_of_an_empty_body_is_none():
    with aioresponses() as m:
        m.get(TARGET, status=200, body="")
        result = await api_request("GET", TARGET, error_of=_error_of)
    assert result is None


@pytest.mark.asyncio
async def test_bytes_read_sends_the_range_and_trims_an_ignored_one():
    # a server may legally answer 200 with the whole body to a Range
    # request; the window trims it client-side
    with aioresponses() as m:
        m.get(TARGET, status=200, body=b"0123456789")
        result = await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            window=ByteWindow(2, 3),
        )
        sent = m.requests[("GET", URL(TARGET))][0].kwargs
    assert result == b"234"
    assert sent["headers"]["Range"] == "bytes=2-4"


@pytest.mark.asyncio
async def test_bytes_read_trusts_a_206_window():
    with aioresponses() as m:
        m.get(TARGET, status=206, body=b"234")
        result = await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            window=ByteWindow(2, 3),
        )
    assert result == b"234"


@pytest.mark.asyncio
async def test_text_read_returns_the_raw_body():
    with aioresponses() as m:
        m.get(TARGET, status=200, body="not json at all")
        result = await api_request(
            "GET", TARGET, error_of=_error_of, read="text"
        )
    assert result == "not json at all"


@pytest.mark.asyncio
async def test_location_read_returns_the_header():
    with aioresponses() as m:
        m.post(
            TARGET,
            status=202,
            headers={"Location": "https://api.test/monitor/1"},
        )
        result = await api_request(
            "POST", TARGET, error_of=_error_of, json_body={}, read="location"
        )
    assert result == "https://api.test/monitor/1"


@pytest.mark.asyncio
async def test_data_sends_a_raw_body():
    with aioresponses() as m:
        m.put(TARGET, payload={"ok": 4})
        result = await api_request(
            "PUT", TARGET, error_of=_error_of, data=b"\x00\x01"
        )
        sent = m.requests[("PUT", URL(TARGET))][0].kwargs
    assert result == {"ok": 4}
    assert sent["data"] == b"\x00\x01"


@pytest.mark.asyncio
async def test_a_supplied_session_is_reused_and_left_open():
    async with aiohttp.ClientSession() as session:
        with aioresponses() as m:
            m.get(TARGET, payload={"n": 1})
            m.get(TARGET, payload={"n": 2})
            first = await api_request(
                "GET", TARGET, error_of=_error_of, session=session
            )
            second = await api_request(
                "GET", TARGET, error_of=_error_of, session=session
            )
        assert not session.closed
    assert first == {"n": 1}
    assert second == {"n": 2}


@pytest.mark.asyncio
async def test_transport_errors_retry_only_when_the_policy_says_so():
    retry = RetryPolicy(
        statuses=frozenset(),
        max_retries=2,
        max_backoff=0.001,
        retry_transport=True,
    )
    with aioresponses() as m:
        m.get(TARGET, exception=aiohttp.ClientConnectionError("refused"))
        m.get(TARGET, payload={"ok": 5})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, retry=retry
        )
    assert result == {"ok": 5}
    with aioresponses() as m:
        m.get(TARGET, exception=aiohttp.ClientConnectionError("refused"))
        with pytest.raises(aiohttp.ClientConnectionError):
            await api_request("GET", TARGET, error_of=_error_of)


@pytest.mark.asyncio
async def test_transport_retry_exhaustion_raises_the_transport_error():
    retry = RetryPolicy(
        statuses=frozenset(),
        max_retries=1,
        max_backoff=0.001,
        retry_transport=True,
    )
    with aioresponses() as m:
        m.get(TARGET, exception=aiohttp.ClientConnectionError("refused"))
        m.get(TARGET, exception=aiohttp.ClientConnectionError("refused"))
        with pytest.raises(aiohttp.ClientConnectionError):
            await api_request("GET", TARGET, error_of=_error_of, retry=retry)


@pytest.mark.asyncio
async def test_transport_retry_covers_timeouts():
    # a total timeout raises asyncio.TimeoutError, not ClientConnectionError
    retry = RetryPolicy(
        statuses=frozenset(),
        max_retries=2,
        max_backoff=0.001,
        retry_transport=True,
    )
    with aioresponses() as m:
        m.get(TARGET, exception=asyncio.TimeoutError())
        m.get(TARGET, payload={"ok": 6})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, retry=retry
        )
    assert result == {"ok": 6}
    with aioresponses() as m:
        m.get(TARGET, exception=asyncio.TimeoutError())
        with pytest.raises(asyncio.TimeoutError):
            await api_request("GET", TARGET, error_of=_error_of)


@pytest.mark.asyncio
@pytest.mark.parametrize("retry_connection", [None, False])
@pytest.mark.parametrize("recreate", ["close", "loop"])
async def test_pool_connection_replay_policy_survives_recreation(
    retry_connection, recreate
):
    requests = []

    async def disconnect(request):
        requests.append(await request.read())
        assert request.transport is not None
        request.transport.close()
        return web.Response(status=204)

    app = web.Application()
    app.router.add_put("/file", disconnect)
    pool = (
        SessionPool()
        if retry_connection is None
        else SessionPool(retry_connection=retry_connection)
    )
    try:
        async with TestServer(app) as server:
            for generation in (1, 2):
                with pytest.raises(aiohttp.ClientConnectionError):
                    await api_request(
                        "PUT",
                        str(server.make_url("/file")),
                        error_of=_error_of,
                        data=b"committed",
                        session=pool,
                        retry=NO_RETRY,
                    )
                assert requests == [b"committed"] * (
                    generation * (1 if retry_connection is False else 2)
                )
                if recreate == "close":
                    await pool.close()
                else:
                    stale = pool.get()
                    dead = asyncio.new_event_loop()
                    dead.close()
                    pool._loop = dead
                    assert pool.get() is not stale
                    await stale.close()
    finally:
        await pool.close()


@pytest.mark.asyncio
async def test_a_pool_is_one_session_reused_and_recreated_after_close():
    pool = SessionPool()
    first = pool.get()
    assert pool.get() is first
    await pool.close()
    assert first.closed
    second = pool.get()
    assert second is not first
    await pool.close()


@pytest.mark.asyncio
async def test_the_pool_replaces_a_session_from_a_dead_loop():
    pool = SessionPool()
    first = pool.get()
    dead = asyncio.new_event_loop()
    dead.close()
    pool._loop = dead
    second = pool.get()
    assert second is not first
    assert pool.get() is second
    await first.close()
    await pool.close()


@pytest.mark.asyncio
async def test_resolve_session_materializes_a_pool_without_owning_it():
    pool = SessionPool()
    sess, own = resolve_session(pool)
    assert sess is pool.get()
    assert own is False
    await pool.close()


@pytest.mark.asyncio
async def test_resolve_session_borrows_a_live_session():
    async with aiohttp.ClientSession() as session:
        sess, own = resolve_session(session)
        assert sess is session
        assert own is False


@pytest.mark.asyncio
async def test_resolve_session_owns_one_when_absent():
    sess, own = resolve_session(None)
    assert own is True
    assert not sess.closed
    await sess.close()


@pytest.mark.asyncio
async def test_a_pool_rides_api_request_and_stays_open():
    pool = SessionPool()
    with aioresponses() as m:
        m.get(TARGET, payload={"n": 1})
        m.get(TARGET, payload={"n": 2})
        first = await api_request(
            "GET", TARGET, error_of=_error_of, session=pool
        )
        second = await api_request(
            "GET", TARGET, error_of=_error_of, session=pool
        )
    assert first == {"n": 1}
    assert second == {"n": 2}
    assert not pool.get().closed
    await pool.close()


@pytest.mark.asyncio
async def test_a_vetoed_retryable_status_maps_through_the_hook_at_once():
    retry = RetryPolicy(
        statuses=frozenset({429}),
        max_retries=2,
        retryable=lambda status, body: "QUOTA" not in body,
    )
    with aioresponses() as m:
        m.get(TARGET, status=429, body='{"error": {"type": "QUOTA"}}')
        with pytest.raises(_Boom) as exc:
            await api_request("GET", TARGET, error_of=_error_of, retry=retry)
    assert exc.value.status == 429
    assert '"QUOTA"' in exc.value.body


@pytest.mark.asyncio
async def test_an_unvetoed_status_still_retries(monkeypatch):
    waits: list[float] = []

    async def _no_sleep(seconds: float) -> None:
        waits.append(seconds)

    monkeypatch.setattr(asyncio, "sleep", _no_sleep)
    retry = RetryPolicy(
        statuses=frozenset({429}),
        max_retries=1,
        retryable=lambda status, body: "QUOTA" not in body,
        min_delays={429: 30.0},
    )
    with aioresponses() as m:
        m.get(TARGET, status=429, body='{"error": {"type": "SLOW_DOWN"}}')
        m.get(TARGET, payload={"ok": 4})
        result = await api_request(
            "GET", TARGET, error_of=_error_of, retry=retry
        )
    assert result == {"ok": 4}
    # the penalty window, not the 1s exponential first step
    assert waits == [30.0]


def test_floored_delay_raises_to_the_status_floor_under_the_cap():
    retry = RetryPolicy(
        statuses=frozenset({429, 503}),
        max_backoff=20.0,
        min_delays={429: 30.0},
    )
    assert floored_delay(1.0, 429, retry) == 20.0
    assert floored_delay(1.0, 503, retry) == 1.0
    wide = RetryPolicy(statuses=frozenset({429}), min_delays={429: 5.0})
    assert floored_delay(1.0, 429, wide) == 5.0
    assert floored_delay(8.0, 429, wide) == 8.0


async def _first_hop(_request: web.Request) -> web.Response:
    raise web.HTTPFound("/final", headers={"ETag": '"first-hop"'})


async def _final_hop(request: web.Request) -> web.Response:
    # Ignores Range and answers 200 with the whole body, which a server may
    # legally do; the window has to trim it client side.
    return web.Response(
        body=b"0123456789",
        headers={"ETag": '"final-hop"', "X-Mixed-Case": "kept"},
    )


async def _two_etags(_request: web.Request) -> web.Response:
    response = web.json_response({"ok": True})
    response.headers.add("ETag", '"one"')
    response.headers.add("ETag", '"two"')
    return response


@pytest_asyncio.fixture()
async def redirecting_url():
    app = web.Application()
    app.router.add_get("/start", _first_hop)
    app.router.add_get("/final", _final_hop)
    app.router.add_get("/two-etags", _two_etags)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    yield f"http://127.0.0.1:{port}"
    await runner.cleanup()


@pytest.mark.asyncio
async def test_bytes_response_returns_the_window_and_the_final_headers(
    redirecting_url,
):
    response = await api_request(
        "GET",
        redirecting_url + "/start",
        error_of=_error_of,
        read="bytes_response",
        window=ByteWindow(2, 3),
    )
    assert response.data == b"234"
    assert response.status == 200
    # The redirect's first hop carries a different ETag; a caller reading
    # a content token needs the one that came with the bytes.
    assert response.headers["etag"] == '"final-hop"'
    assert response.headers["x-mixed-case"] == "kept"


@pytest.mark.asyncio
@pytest.mark.parametrize("read", ["bytes_response", "response"])
async def test_a_repeated_header_reads_joined_the_way_fetch_joins_it(
    redirecting_url,
    read,
):
    # Two ETags name no single version; joined, the value matches no
    # token, which is what TypeScript's fetch hands its caller too.
    response = await api_request(
        "GET",
        redirecting_url + "/two-etags",
        error_of=_error_of,
        read=read,
    )
    assert response.headers["etag"] == '"one", "two"'


@pytest.mark.asyncio
@pytest.mark.parametrize("owned", [False, True])
@pytest.mark.parametrize("finish", ["close", "cancel", "error"])
async def test_stream_pulls_on_demand_and_releases_response(
    monkeypatch, owned, finish
):
    pulled = []
    stalled = asyncio.Event()

    async def body(size):
        pulled.append(size)
        yield b"first"
        stalled.set()
        if finish == "error":
            raise OSError("broken body")
        await asyncio.Event().wait()

    response = MagicMock(status=200)
    response.content.iter_chunked = body
    response.__aenter__ = AsyncMock(return_value=response)
    response.__aexit__ = AsyncMock(return_value=False)
    session = MagicMock()
    session.get.return_value = response
    session.close = AsyncMock()
    monkeypatch.setattr(
        "mirage.core.api.client.resolve_session",
        lambda value, timeout: (session, owned),
    )
    source = api_stream(TARGET, error_of=_error_of)
    assert await anext(source) == b"first"
    assert pulled == [16384]
    assert not stalled.is_set()
    response.read.assert_not_called()
    if finish == "cancel":
        pending = asyncio.create_task(anext(source))
        await asyncio.wait_for(stalled.wait(), 1)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
    elif finish == "error":
        with pytest.raises(OSError, match="broken body"):
            await anext(source)
    else:
        await source.aclose()
    response.__aexit__.assert_awaited_once()
    assert session.close.await_count == int(owned)


@pytest.mark.asyncio
async def test_stream_splits_a_large_response_and_preserves_all_bytes():
    data = ("a" * 16383 + "é\n").encode() * 4
    with aioresponses() as mocked:
        mocked.get(TARGET, body=data)
        parts = [part async for part in api_stream(TARGET, error_of=_error_of)]
    assert b"".join(parts) == data
    assert max(map(len, parts)) <= 16384


@pytest.mark.asyncio
async def test_stream_maps_http_errors_before_yielding():
    with aioresponses() as mocked:
        mocked.get(TARGET, status=403, body="denied")
        with pytest.raises(_Boom) as exc:
            await anext(api_stream(TARGET, error_of=_error_of))
    assert exc.value.status == 403
    assert exc.value.body == "denied"


@pytest.mark.asyncio
async def test_stream_retries_opening_the_response():
    waits: list[float] = []

    async def _record(seconds: float) -> None:
        waits.append(seconds)

    retry = RetryPolicy(
        statuses=frozenset({503}), max_retries=2, retry_transport=True
    )
    with aioresponses() as mocked:
        mocked.get(TARGET, status=503, headers={"Retry-After": "3"})
        mocked.get(TARGET, exception=aiohttp.ServerDisconnectedError())
        mocked.get(TARGET, body=b"done")
        parts = [
            part
            async for part in api_stream(
                TARGET, error_of=_error_of, retry=retry, sleep=_record
            )
        ]
    assert parts == [b"done"]
    assert waits == [3.0, 2.0]


async def _first_then_drop(size: int) -> AsyncGenerator[bytes, None]:
    yield b"first"
    raise aiohttp.ServerDisconnectedError()


@pytest.mark.asyncio
async def test_stream_never_retries_once_a_chunk_reached_the_caller(
    monkeypatch,
):
    response = MagicMock(status=200)
    response.content.iter_chunked = _first_then_drop
    response.__aenter__ = AsyncMock(return_value=response)
    response.__aexit__ = AsyncMock(return_value=False)
    session = MagicMock()
    session.get.return_value = response
    monkeypatch.setattr(
        "mirage.core.api.client.resolve_session",
        lambda value, timeout: (session, False),
    )
    retry = RetryPolicy(max_retries=2, retry_transport=True)
    source = api_stream(TARGET, error_of=_error_of, retry=retry)
    assert await anext(source) == b"first"
    with pytest.raises(aiohttp.ServerDisconnectedError):
        await anext(source)
    assert session.get.call_count == 1


async def _no_wait(seconds: float) -> None:
    return None


async def _answer_then_cut(request: web.Request) -> web.StreamResponse:
    response = web.StreamResponse(headers={"Content-Length": "100"})
    await response.prepare(request)
    await response.write(b"{")
    assert request.transport is not None
    request.transport.close()
    return response


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "retry_transport", "sent"),
    [
        ("GET", True, 3),
        ("POST", True, 3),
        ("GET", False, 1),
        ("POST", False, 1),
    ],
)
async def test_a_body_cut_short_is_a_transport_failure(
    method, retry_transport, sent
):
    app = web.Application()
    app.router.add_route("*", "/answer", _answer_then_cut)
    hits: list[str] = []

    @web.middleware
    async def count(request: web.Request, handler):
        hits.append(request.method)
        return await handler(request)

    app.middlewares.append(count)
    retry = RetryPolicy(max_retries=2, retry_transport=retry_transport)
    async with TestServer(app) as server:
        with pytest.raises(aiohttp.ClientPayloadError):
            await api_request(
                method,
                str(server.make_url("/answer")),
                error_of=_error_of,
                retry=retry,
                sleep=_no_wait,
            )
    assert len(hits) == sent


def _binary_session(body: Iterable[bytes], status: int = 200):
    pulled: list[bytes] = []

    async def stream(size: int):
        for chunk in body:
            pulled.append(chunk)
            yield chunk

    response = MagicMock(spec=aiohttp.ClientResponse)
    response.status = status
    response.headers = CIMultiDictProxy(CIMultiDict({"ETag": "version-1"}))
    response.read = AsyncMock(side_effect=AssertionError("unbounded read"))
    response.content.iter_chunked.side_effect = stream
    session = MagicMock(spec=aiohttp.ClientSession)
    context = session.request.return_value
    context.__aenter__.return_value = response
    return session, response, pulled


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["bytes", "bytes_response"])
async def test_binary_limit_refuses_chunked_body_and_does_not_retry(mode):
    session, _, pulled = _binary_session([b"ab", b"cd", b"ef", b"tail"])
    retry = RetryPolicy(max_retries=2, retry_transport=True)
    with pytest.raises(ResponseTooLargeError, match="exceeds 4 bytes") as exc:
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read=mode,
            max_body_bytes=4,
            session=session,
            retry=retry,
        )
    assert exc.value.limit == 4
    assert pulled == [b"ab", b"cd", b"ef"]
    session.request.assert_called_once()
    session.request.return_value.__aexit__.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 206])
@pytest.mark.parametrize("mode", ["bytes", "bytes_response"])
async def test_binary_limit_allows_exact_limit_and_preserves_metadata(
    status, mode
):
    session, response, _ = _binary_session([b"ab", b"cd"], status)
    result = await api_request(
        "GET",
        TARGET,
        error_of=_error_of,
        read=mode,
        max_body_bytes=4,
        session=session,
    )
    if mode == "bytes_response":
        assert result.status == status
        assert result.headers == {"etag": "version-1"}
        result = result.data
    assert result == b"abcd"
    response.read.assert_not_awaited()


@pytest.mark.asyncio
async def test_ignored_range_skips_prefix_without_counting_it_against_limit():
    session, _, pulled = _binary_session([b"0000"] * 16 + [b"abcd", b"tail"])
    result = await api_request(
        "GET",
        TARGET,
        error_of=_error_of,
        read="bytes",
        window=ByteWindow(64, 4),
        max_body_bytes=4,
        session=session,
    )
    assert result == b"abcd"
    assert len(pulled) == 17
    session.request.return_value.__aexit__.assert_awaited_once()


@pytest.mark.asyncio
async def test_ignored_range_stops_inside_chunk_without_reading_tail():
    session, _, pulled = _binary_session([b"0123456789", b"tail"])
    result = await api_request(
        "GET",
        TARGET,
        error_of=_error_of,
        read="bytes",
        window=ByteWindow(2, 3),
        max_body_bytes=3,
        session=session,
    )
    assert result == b"234"
    assert pulled == [b"0123456789"]


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 206])
async def test_range_larger_than_limit_fails_loud(status):
    session, _, _ = _binary_session([b"ab", b"cd"], status)
    with pytest.raises(ResponseTooLargeError, match="exceeds 3 bytes"):
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            window=ByteWindow(0, 4),
            max_body_bytes=3,
            session=session,
        )


@pytest.mark.asyncio
async def test_206_window_refuses_excess_body_instead_of_truncating():
    session, _, pulled = _binary_session([b"abc", b"d", b"tail"], 206)
    with pytest.raises(ResponseTooLargeError, match="exceeds 3 bytes"):
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            window=ByteWindow(50, 3),
            max_body_bytes=8,
            session=session,
        )
    assert pulled == [b"abc", b"d"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body, expected", [([b"ab"], b""), ([b"abcd"], b"cd")]
)
async def test_ignored_range_allows_eof_before_requested_end(body, expected):
    session, _, _ = _binary_session(body)
    assert (
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            window=ByteWindow(2, 10),
            max_body_bytes=8,
            session=session,
        )
        == expected
    )


@pytest.mark.asyncio
async def test_open_ended_range_is_still_bounded():
    session, _, _ = _binary_session([b"skip", b"abcd", b"e"])
    with pytest.raises(ResponseTooLargeError, match="exceeds 4 bytes"):
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            window=ByteWindow(4, None),
            max_body_bytes=4,
            session=session,
        )


@pytest.mark.asyncio
async def test_binary_default_limit_is_enforced_without_an_override():
    chunk = b"x" * (16 * 1024)
    session, _, pulled = _binary_session(
        chunk for _ in range(MAX_BODY_BYTES // len(chunk) + 2)
    )
    with pytest.raises(ResponseTooLargeError) as exc:
        await api_request(
            "GET", TARGET, error_of=_error_of, read="bytes", session=session
        )
    assert exc.value.limit == 64 * 1024 * 1024
    assert len(pulled) == MAX_BODY_BYTES // len(chunk) + 1


@pytest.mark.asyncio
async def test_zero_binary_limit_accepts_empty_but_rejects_nonempty():
    session, _, _ = _binary_session([])
    assert (
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            max_body_bytes=0,
            session=session,
        )
        == b""
    )
    session, _, _ = _binary_session([b"x"])
    with pytest.raises(ResponseTooLargeError):
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            max_body_bytes=0,
            session=session,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "limit", [-1, 0.5, float("inf"), float("nan"), True, 2**53]
)
async def test_binary_limit_validation_precedes_network(limit):
    session, _, _ = _binary_session([])
    with pytest.raises(ValueError, match="non-negative safe integer"):
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            max_body_bytes=limit,
            session=session,
        )
    session.request.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["none", "location"])
async def test_ignored_body_is_never_materialized(mode):
    session, response, pulled = _binary_session([b"unused"])
    response.headers = {"Location": "/monitor"}
    result = await api_request(
        "GET", TARGET, error_of=_error_of, read=mode, session=session
    )
    assert result == (None if mode == "none" else "/monitor")
    assert pulled == []
    response.read.assert_not_awaited()
    session.request.return_value.__aexit__.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["bytes", "json", "text", "response"])
async def test_binary_limit_counts_decompressed_bytes(mode):
    compressed = gzip.compress(b"x" * 8192)

    async def answer(request):
        return web.Response(
            body=compressed, headers={"Content-Encoding": "gzip"}
        )

    app = web.Application()
    app.router.add_get("/compressed", answer)
    async with TestServer(app) as server:
        with pytest.raises(ResponseTooLargeError, match="exceeds 1024 bytes"):
            await api_request(
                "GET",
                str(server.make_url("/compressed")),
                error_of=_error_of,
                read=mode,
                max_body_bytes=1024,
            )
    assert len(compressed) < 1024


@pytest.mark.asyncio
async def test_binary_limit_keeps_http_errors_and_status_retries():
    with aioresponses() as mocked:
        mocked.get(TARGET, status=401, body="credentials expired")
        with pytest.raises(_Boom) as exc:
            await api_request(
                "GET",
                TARGET,
                error_of=_error_of,
                read="bytes",
                max_body_bytes=2,
            )
        assert exc.value.status == 401
        assert exc.value.body == "credentials expired"
    retry = RetryPolicy(statuses=frozenset({429}), max_retries=1)
    with aioresponses() as mocked:
        mocked.get(
            TARGET,
            status=429,
            body="a long error body",
            headers={"Retry-After": "0"},
        )
        mocked.get(TARGET, status=200, body=b"ok")
        result = await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read="bytes",
            max_body_bytes=2,
            retry=retry,
        )
        assert result == b"ok"
        assert len(mocked.requests[("GET", URL(TARGET))]) == 2


def test_stall_timeout_bounds_progress_not_the_whole_request():
    bound = stall_timeout(5)
    assert (bound.total, bound.sock_connect, bound.sock_read) == (None, 5, 5)


async def _serve_chunks(gaps: list[float]) -> asyncio.Server:
    async def answer(
        reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            await reader.readuntil(b"\r\n\r\n")
            writer.write(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
            )
            for gap in gaps:
                await writer.drain()
                if gap:
                    try:
                        async with asyncio.timeout(gap):
                            await reader.read()
                    except TimeoutError:
                        pass
                    else:
                        return
                writer.write(b"1\r\nx\r\n")
            writer.write(b"0\r\n\r\n")
            await writer.drain()
        finally:
            writer.close()

    return await asyncio.start_server(answer, "127.0.0.1", 0)


@pytest.mark.asyncio
async def test_a_stream_that_keeps_flowing_outlives_the_stall_bound():
    async with await _serve_chunks([0.1] * 6) as server:
        port = server.sockets[0].getsockname()[1]
        body = b"".join(
            [
                c
                async for c in api_stream(
                    f"http://127.0.0.1:{port}/",
                    error_of=_error_of,
                    timeout=0.3,
                )
            ]
        )
    assert body == b"x" * 6


@pytest.mark.asyncio
async def test_a_stream_that_stops_flowing_fails_at_the_stall_bound():
    async with await _serve_chunks([0, 5]) as server:
        port = server.sockets[0].getsockname()[1]
        chunks = []
        with pytest.raises(asyncio.TimeoutError):
            async for chunk in api_stream(
                f"http://127.0.0.1:{port}/", error_of=_error_of, timeout=0.3
            ):
                chunks.append(chunk)
        assert b"".join(chunks) == b"x"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["json", "text", "response"])
async def test_text_modes_bound_decoded_bytes_and_cancel(mode):
    raw = b'{"ok":true}'
    session, _, pulled = _binary_session([raw[:4], raw[4:]])
    result = await api_request(
        "GET",
        TARGET,
        error_of=_error_of,
        read=mode,
        max_body_bytes=len(raw),
        session=session,
    )
    assert (result.data if mode == "response" else result) == (
        raw.decode() if mode == "text" else {"ok": True}
    )
    session, _, pulled = _binary_session([raw, b" ", b"never"])
    with pytest.raises(ResponseTooLargeError):
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            read=mode,
            max_body_bytes=len(raw),
            session=session,
            retry=RetryPolicy(max_retries=2, retry_transport=True),
        )
    assert pulled == [raw, b" "]
    session.request.assert_called_once()
    session.request.return_value.__aexit__.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["json", "text", "response"])
async def test_text_modes_strip_bom_and_decode_split_utf8(mode):
    raw = b'\xef\xbb\xbf"\xe2\x82\xac"'
    session, _, _ = _binary_session([raw[:5], raw[5:]])
    result = await api_request(
        "GET",
        TARGET,
        error_of=_error_of,
        read=mode,
        max_body_bytes=len(raw),
        session=session,
    )
    assert (result.data if mode == "response" else result) == (
        '"€"' if mode == "text" else "€"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["json", "text", "response"])
async def test_text_modes_replace_invalid_utf8_and_strip_bom(mode):
    raw = b'\xef\xbb\xbf"\xff"'
    session, _, _ = _binary_session([raw[:4], raw[4:]])
    result = await api_request(
        "GET",
        TARGET,
        error_of=_error_of,
        read=mode,
        max_body_bytes=len(raw),
        session=session,
    )
    assert (result.data if mode == "response" else result) == (
        '"\ufffd"' if mode == "text" else "\ufffd"
    )


@pytest.mark.asyncio
async def test_invalid_utf8_json_fails_like_replaced_text():
    replaced = '{"value":\ufffd}'
    with pytest.raises(json.JSONDecodeError) as expected:
        json.loads(replaced)
    raw = b'\xef\xbb\xbf{"value":\xff}'
    session, _, _ = _binary_session([raw])
    with pytest.raises(json.JSONDecodeError) as exc:
        await api_request(
            "GET",
            TARGET,
            error_of=_error_of,
            session=session,
            retry=RetryPolicy(max_retries=2, retry_transport=True),
        )
    assert exc.value.doc == replaced
    assert exc.value.pos == expected.value.pos
    assert str(exc.value) == str(expected.value)
    session.request.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("encoded", [False, True])
async def test_text_length_header_fails_before_read_unless_encoded(encoded):
    session, response, pulled = _binary_session([b'"ok"'])
    response.headers = CIMultiDictProxy(
        CIMultiDict(
            {
                "Content-Length": "999",
                **({"Content-Encoding": "gzip"} if encoded else {}),
            }
        )
    )
    call = api_request(
        "GET", TARGET, error_of=_error_of, session=session, max_body_bytes=4
    )
    if encoded:
        assert await call == "ok"
    else:
        with pytest.raises(ResponseTooLargeError):
            await call
        assert pulled == []
        response.close.assert_called_once()


@pytest.mark.asyncio
async def test_workspace_memory_bounds_body_but_outside_workspace_succeeds():
    raw = b'"' + b"x" * (2 * 1024 * 1024 - 2) + b'"'
    session, _, _ = _binary_session([raw])
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            MemoryBudget(1024 * 1024, lambda: 0),
            api_request(
                "GET",
                TARGET,
                error_of=_error_of,
                session=session,
                retry=RetryPolicy(max_retries=2, retry_transport=True),
            ),
        )
    session.request.assert_called_once()
    session, _, _ = _binary_session([raw])
    assert (
        len(
            await api_request(
                "GET", TARGET, error_of=_error_of, session=session
            )
        )
        == len(raw) - 2
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "per_call, expected", [(None, 1048576), (2097152, 1048576), (16, 16)]
)
async def test_workspace_body_limit_and_lower_call_cap(per_call, expected):
    raw = b'"' + b"x" * (1048576 - 1) + b'"'
    session, _, _ = _binary_session([raw])
    with pytest.raises(ResponseTooLargeError) as exc:
        await run_with_memory(
            MemoryBudget(8 * 1048576, lambda: 0),
            api_request(
                "GET",
                TARGET,
                error_of=_error_of,
                session=session,
                max_body_bytes=per_call,
            ),
            body=1048576,
        )
    assert exc.value.limit == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_large_error_keeps_only_lossy_prefix(stream):
    raw = b"\xff" + b"x" * (1048576 - 1)

    async def answer(request):
        return web.Response(status=404, body=raw)

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        url = str(server.make_url("/"))
        with pytest.raises(_Boom) as exc:
            if stream:
                async for _ in api_stream(url, error_of=_error_of):
                    pytest.fail("error response yielded data")
            else:
                await api_request("GET", url, error_of=_error_of)
    assert exc.value.status == 404
    assert exc.value.body == "\ufffd" + "x" * (ERROR_BODY_BYTES - 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("source, delay", [("header", 3), ("body", 1)])
async def test_large_retry_body_keeps_header_and_falls_back_past_prefix(
    source, delay
):
    raw = '{"pad":"' + "x" * 1048576 + '","retry_after":9}'
    wait = AsyncMock()
    hits = []

    async def answer(request):
        hits.append(1)
        if len(hits) == 1:
            return web.Response(
                status=429, text=raw, headers={"Retry-After": "3"}
            )
        return web.json_response({"ok": True})

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        assert await api_request(
            "GET",
            str(server.make_url("/")),
            error_of=_error_of,
            retry=RetryPolicy(
                statuses=frozenset({429}), max_retries=1, delay_source=source
            ),
            sleep=wait,
        ) == {"ok": True}
    wait.assert_awaited_once_with(delay)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["json", "text", "response"])
async def test_oversized_text_closes_real_server_before_tail(mode):
    stopped = asyncio.Event()
    sent = []

    async def answer(request):
        response = web.StreamResponse()
        await response.prepare(request)
        try:
            for _ in range(100):
                await response.write(b"x" * 8)
                sent.append(8)
                await asyncio.sleep(0.002)
        except (ConnectionResetError, aiohttp.ClientConnectionError):
            assert request.transport is None or request.transport.is_closing()
        finally:
            stopped.set()
        return response

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        with pytest.raises(ResponseTooLargeError):
            await api_request(
                "GET",
                str(server.make_url("/")),
                error_of=_error_of,
                read=mode,
                max_body_bytes=16,
            )
        await asyncio.wait_for(stopped.wait(), 2)
    assert sum(sent) < 800


@pytest.mark.asyncio
async def test_gzip_text_ignores_compressed_length_over_decoded_cap():
    compressed = gzip.compress(b'"ok"')

    async def answer(request):
        return web.Response(
            body=compressed, headers={"Content-Encoding": "gzip"}
        )

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        assert (
            await api_request(
                "GET",
                str(server.make_url("/")),
                error_of=_error_of,
                max_body_bytes=4,
            )
            == "ok"
        )
    assert len(compressed) > 4


@pytest.mark.asyncio
async def test_head_keeps_metadata_when_represented_body_exceeds_cap():
    session, response, _ = _binary_session([])
    response.headers = CIMultiDictProxy(CIMultiDict({"Content-Length": "999"}))
    result = await api_request(
        "HEAD",
        TARGET,
        error_of=_error_of,
        session=session,
        read="response",
        max_body_bytes=4,
    )
    assert result.data is None
    assert result.status == 200
    assert result.headers["content-length"] == "999"


@pytest.mark.asyncio
async def test_a_request_goes_out_as_text():
    # A byte that is not UTF-8, riding as its surrogate escape.
    seen: list[tuple[str, dict[str, list[str]], bytes]] = []

    async def answer(request: web.Request) -> web.Response:
        query = {k: request.query.getall(k) for k in request.query}
        raw = dict(request.raw_headers)
        seen.append((request.path, query, raw[b"X-Name"]))
        return web.json_response({})

    sent = {"X-Name": "h\udcff"}

    app = web.Application()
    app.router.add_get("/{tail:.*}", answer)
    async with TestServer(app) as server:
        url = f"{server.make_url('/')}n\udcff"
        await api_request(
            "GET",
            url,
            error_of=_error_of,
            params={"q": "a\udcff", "many": ["b\udcff", "c"], "n": 1},
            headers=sent,
        )
        body = [
            chunk
            async for chunk in api_stream(
                url, error_of=_error_of, headers=sent
            )
        ]
    assert b"".join(body) == b"{}"
    query = {"q": ["a\ufffd"], "many": ["b\ufffd", "c"], "n": ["1"]}
    name = "h\ufffd".encode()
    assert seen == [("/n\ufffd", query, name), ("/n\ufffd", {}, name)]
