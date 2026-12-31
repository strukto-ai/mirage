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

import aiohttp
import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from aioresponses import aioresponses

from mirage.core.api.client import NO_RETRY, api_request
from mirage.core.api.session import SessionPool, resolve_session

TARGET = "https://api.test/v1/thing"


class _Boom(RuntimeError):
    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"boom {status}")
        self.status = status
        self.body = body


def _error_of(resp: aiohttp.ClientResponse, body: str) -> Exception:
    return _Boom(resp.status, body)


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
