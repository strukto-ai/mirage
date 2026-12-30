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

from unittest.mock import patch

import pytest
from aioresponses import aioresponses
from yarl import URL

from mirage.cache.index.scope import command_scope
from mirage.core.notion.client import NotionClient
from mirage.core.notion.config import NotionConfig
from mirage.core.notion.errors import NotionAPIError
from mirage.core.notion.pages import paginate_tool
from mirage.core.notion.transport import HttpNotionTransport
from mirage.types import DEFAULT_READ_SPEC

BASE = "https://api.notion.com/v1"
CONFIG = NotionConfig(api_key="ntn_test123")
CLIENT = NotionClient(CONFIG)


def test_notion_api_error():
    err = NotionAPIError("bad request", status=400, code="invalid_json")
    assert str(err) == "bad request"
    assert err.status == 400
    assert err.code == "invalid_json"


@pytest.mark.asyncio
async def test_paginate_tool_post_stops_at_max_results():
    calls = []

    async def fake_request(client, method, path, body):
        calls.append(dict(body))
        return {
            "results": [{"n": len(calls) * 2 - 1}, {"n": len(calls) * 2}],
            "has_more": True,
            "next_cursor": f"c{len(calls)}",
        }

    with patch(
        "mirage.core.notion.transport.HttpNotionTransport.request",
        new=fake_request,
    ):
        results = await paginate_tool(
            CLIENT.transport,
            "POST",
            "/search",
            {},
            page_size=250,
            max_results=3,
        )
    assert [r["n"] for r in results] == [1, 2, 3]
    assert len(calls) == 2
    assert calls[0]["page_size"] == 100


@pytest.mark.asyncio
async def test_paginate_tool_get_rides_one_session_across_pages():
    """The partial dropped the session, so every page of a cursor walk
    opened and closed its own ClientSession."""
    seen: list[HttpNotionTransport] = []

    async def fake_request(client, method, path, params=None):
        seen.append(client)
        more = len(seen) == 1
        return {
            "results": [{"n": len(seen)}],
            "has_more": more,
            "next_cursor": "c1" if more else None,
        }

    with patch(
        "mirage.core.notion.transport.HttpNotionTransport.request",
        new=fake_request,
    ):
        rows = await paginate_tool(
            CLIENT.transport, "GET", "/blocks/b1/children"
        )
    assert [r["n"] for r in rows] == [1, 2]
    assert len(seen) == 2
    assert all(s is CLIENT.transport for s in seen)


@pytest.mark.asyncio
async def test_a_get_returns_the_body_and_sends_the_headers():
    async with NotionClient(CONFIG) as client:
        with aioresponses() as m:
            m.get(f"{BASE}/users/me", payload={"object": "user", "id": "u1"})
            result = await client.transport.request("GET", "/users/me")
            sent = m.requests[("GET", URL(f"{BASE}/users/me"))]
    assert result == {"object": "user", "id": "u1"}
    headers = sent[0].kwargs["headers"]
    assert headers["Authorization"] == "Bearer ntn_test123"
    assert headers["Notion-Version"] == "2025-09-03"
    assert headers["Content-Type"] == "application/json"


@pytest.mark.asyncio
async def test_a_get_maps_an_error_body():
    async with NotionClient(CONFIG) as client:
        with aioresponses() as m:
            m.get(
                f"{BASE}/pages/p1",
                status=404,
                payload={
                    "object": "error",
                    "message": "Could not find page",
                    "code": "object_not_found",
                },
            )
            with pytest.raises(NotionAPIError) as exc:
                await client.transport.request("GET", "/pages/p1")
    assert str(exc.value) == "Could not find page"
    assert exc.value.status == 404
    assert exc.value.code == "object_not_found"


@pytest.mark.asyncio
async def test_notion_error_without_a_message_reports_the_status():
    async with NotionClient(CONFIG) as client:
        with aioresponses() as m:
            m.get(f"{BASE}/pages/p1", status=502, body="bad gateway")
            with pytest.raises(NotionAPIError) as exc:
                await client.transport.request("GET", "/pages/p1")
    assert str(exc.value) == "Notion API error: HTTP 502"
    assert exc.value.code is None


@pytest.mark.asyncio
async def test_a_post_sends_an_empty_object_for_no_body():
    async with NotionClient(CONFIG) as client:
        with aioresponses() as m:
            m.post(f"{BASE}/search", payload={"results": []})
            await client.transport.request("POST", "/search")
            sent = m.requests[("POST", URL(f"{BASE}/search"))]
    assert sent[0].kwargs["json"] == {}


@pytest.mark.asyncio
async def test_truncated_query_is_not_successful_partial_listing():
    pages = iter(
        [
            {
                "results": [{"id": "first"}],
                "has_more": True,
                "next_cursor": "next",
            },
            {
                "results": [{"id": "last"}],
                "has_more": False,
                "request_status": {
                    "type": "incomplete",
                    "incomplete_reason": "query_result_limit_reached",
                },
            },
        ]
    )

    async def post(*args, **kwargs):
        return next(pages)

    with patch(
        "mirage.core.notion.transport.HttpNotionTransport.request", new=post
    ):
        with pytest.raises(NotionAPIError, match="query_result_limit_reached"):
            await paginate_tool(
                CLIENT.transport, "POST", "/data_sources/ds/query"
            )


@pytest.mark.asyncio
async def test_rate_limit_honors_retry_after_and_stops_after_three_retries():
    from unittest.mock import AsyncMock

    sleep = AsyncMock()
    url = BASE + "/pages/p"
    async with NotionClient(CONFIG) as client:
        with (
            aioresponses() as http,
            patch("mirage.core.api.client.asyncio.sleep", sleep),
        ):
            http.get(
                url,
                status=429,
                headers={"Retry-After": "2"},
                payload={"message": "slow"},
            )
            http.get(url, payload={"id": "p"})
            assert await client.transport.request("GET", "/pages/p") == {
                "id": "p"
            }
            sleep.assert_awaited_once_with(2.0)
        sleep.reset_mock()
        with (
            aioresponses() as http,
            patch("mirage.core.api.client.asyncio.sleep", sleep),
        ):
            http.get(url, status=429, repeat=True, payload={"message": "slow"})
            with pytest.raises(NotionAPIError, match="slow"):
                await client.transport.request("GET", "/pages/p")
            assert sleep.await_count == 3
            assert len(http.requests[("GET", URL(url))]) == 4


@pytest.mark.asyncio
async def test_notion_masks_credentials_in_the_error_message_and_code():
    async with NotionClient(CONFIG) as client:
        with aioresponses() as http:
            http.get(
                f"{BASE}/users/me",
                status=401,
                payload={
                    "message": "invalid ntn_test123 and other-secret",
                    "code": "ntn_test123",
                },
            )
            with pytest.raises(NotionAPIError) as exc:
                await client.transport.request(
                    "GET",
                    "/users/me",
                    extra_headers={"Authorization": "Bearer other-secret"},
                )
    assert str(exc.value) == "invalid *** and ***"
    assert exc.value.code == "***"


@pytest.mark.asyncio
async def test_custom_headers_never_reuse_or_replace_default_answers():
    async with NotionClient(CONFIG) as client:
        client.govern(DEFAULT_READ_SPEC)
        with aioresponses() as http:
            url = f"{BASE}/users/me"
            http.get(url, payload={"id": "default"})
            http.get(url, payload={"id": "other"})
            async with command_scope():
                request = client.transport.request
                assert await request("GET", "/users/me") == {"id": "default"}
                override = {"authorization": "Bearer alternate"}
                assert await request(
                    "GET", "/users/me", extra_headers=override
                ) == {"id": "other"}
                assert await request("GET", "/users/me") == {"id": "default"}
            sent = next(iter(http.requests.values()))
            assert len(sent) == 2
            headers = sent[1].kwargs["headers"]
            assert [
                value
                for name, value in headers.items()
                if name.lower() == "authorization"
            ] == ["Bearer alternate"]
