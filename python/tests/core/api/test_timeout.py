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

from mirage.core.api.client import api_stream
from mirage.core.api.timeout import stall_timeout


class _Boom(RuntimeError):
    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"boom {status}")
        self.status = status
        self.body = body


def _error_of(resp: aiohttp.ClientResponse, body: str) -> Exception:
    return _Boom(resp.status, body)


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
