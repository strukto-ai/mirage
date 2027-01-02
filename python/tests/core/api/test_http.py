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
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager

import pytest
from aiohttp import web
from yarl import URL

from mirage.core.api.config import HTTPConfig
from mirage.core.api.http import HTTPClient


class _Said(Exception):
    """An error reply, in the service's own words."""


class _Client(HTTPClient[HTTPConfig]):
    async def get(
        self, path: str, headers: Mapping[str, str] | None = None
    ) -> None:
        url = URL(f"{self.config.base_url}{path}")
        await self._request("GET", url, (), headers or {}, None)

    def _http_error(
        self,
        status: int,
        body: str,
        retry_after: str | None = None,
        sent: tuple[str, ...] = (),
    ) -> Exception:
        return _Said(body)


class _Service:
    """Grants ``token-1``, ``token-2`` and so on, answers 401 for one it let
    expire, and quotes a credential back at ``/quote``, after ``release`` at
    ``/held``."""

    def __init__(self) -> None:
        self.issued = 0
        self.expired: set[str] = set()
        self.reached = asyncio.Event()
        self.release = asyncio.Event()

    async def grant(self, request: web.Request) -> web.Response:
        self.issued += 1
        return web.json_response({"access_token": f"token-{self.issued}"})

    async def call(self, request: web.Request) -> web.Response:
        bearer = request.headers.get("Authorization", "")
        if request.path == "/held":
            self.reached.set()
            await self.release.wait()
        elif bearer in self.expired:
            return web.Response(status=401)
        if request.path == "/fine":
            return web.Response()
        said = request.headers.get("Cookie") or bearer
        return web.Response(status=400, text=f"no {said}")


@asynccontextmanager
async def _served(service: _Service) -> AsyncIterator[str]:
    app = web.Application()
    app.router.add_post("/token", service.grant)
    app.router.add_get("/{name}", service.call)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    try:
        yield f"http://127.0.0.1:{runner.addresses[0][1]}"
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_an_error_hides_the_token_its_own_request_sent():
    service = _Service()
    async with _served(service) as url:
        oauth = {
            "client_id": "c",
            "client_secret": "s",
            "token_url": f"{url}/token",
        }
        async with _Client(HTTPConfig(base_url=url, oauth=oauth)) as client:
            held = asyncio.create_task(client.get("/held"))
            await service.reached.wait()
            for old in ("token-1", "token-2"):
                service.expired.add(f"Bearer {old}")
                await client.get("/fine")
            assert service.issued == 3
            service.release.set()
            with pytest.raises(_Said, match=r"^no \*\*\*$"):
                await held


@pytest.mark.asyncio
async def test_an_error_hides_a_cookie_a_call_was_given():
    service = _Service()
    async with _served(service) as url:
        async with _Client(HTTPConfig(base_url=url)) as client:
            with pytest.raises(_Said, match=r"^no \*\*\*$"):
                await client.get("/quote", {"Cookie": "session=abc"})
