import asyncio
from collections.abc import AsyncIterator

import pytest_asyncio
from aiohttp import web
from aiohttp.test_utils import TestServer

from tests.fixtures.aioresponses_patch import patch_aioresponses
from tests.fixtures.google_account import google_account
from tests.fixtures.graph_drive import onedrive, sharepoint

__all__ = ["google_account", "onedrive", "sharepoint"]

patch_aioresponses()


@pytest_asyncio.fixture
async def endless_download() -> AsyncIterator[tuple[str, asyncio.Event]]:
    """A server whose every answer never ends: its address, and what is set
    once the reader of one has hung up."""
    left = asyncio.Event()

    async def endless(request: web.Request) -> web.StreamResponse:
        response = web.StreamResponse()
        await response.prepare(request)
        try:
            while True:
                await response.write(b"x" * 65536)
        finally:
            left.set()

    app = web.Application()
    app.router.add_route("*", "/{path:.*}", endless)
    async with TestServer(app) as server:
        yield str(server.make_url("")).rstrip("/"), left
