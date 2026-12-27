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

import pytest
import pytest_asyncio
from aioresponses import aioresponses
from yarl import URL

from mirage.core.discord.client import DiscordClient
from mirage.core.discord.config import DiscordConfig
from mirage.core.discord.transport import DiscordApiError

BASE = "https://discord.com/api/v10"


@pytest_asyncio.fixture
async def client():
    async with DiscordClient(DiscordConfig(token="test-bot-token")) as acc:
        yield acc


@pytest.mark.asyncio
async def test_a_get_success(client):
    url = f"{BASE}/guilds/123/channels"
    with aioresponses() as m:
        m.get(url, payload=[{"id": "123", "name": "general"}])
        result = await client.transport.call("GET", "/guilds/123/channels")
        sent = m.requests[("GET", URL(url))]
    assert result == [{"id": "123", "name": "general"}]
    assert len(sent) == 1
    assert sent[0].kwargs["headers"]["Authorization"] == "Bot test-bot-token"


@pytest.mark.asyncio
async def test_a_get_rate_limited(client):
    url = f"{BASE}/users/@me/guilds"
    with aioresponses() as m:
        for _ in range(3):
            m.get(url, status=429, payload={"retry_after": 0.001})
        with pytest.raises(
            DiscordApiError, match="Rate limited after 3"
        ) as raised:
            await client.transport.call("GET", "/users/@me/guilds")
        assert raised.value.status == 429
        assert raised.value.discord_error == "rate_limited"
        # two waits, three requests, then the error surfaces
        assert len(m.requests[("GET", URL(url))]) == 3


@pytest.mark.asyncio
async def test_a_post_success(client):
    url = f"{BASE}/channels/C001/messages"
    with aioresponses() as m:
        m.post(url, payload={"id": "msg1", "content": "hello"})
        result = await client.transport.call(
            "POST", "/channels/C001/messages", body={"content": "hello"}
        )
        sent = m.requests[("POST", URL(url))]
    assert result["id"] == "msg1"
    assert sent[0].kwargs["json"] == {"content": "hello"}


@pytest.mark.asyncio
async def test_a_post_rate_limited_raises_without_retrying(client):
    url = f"{BASE}/channels/C001/messages"
    with aioresponses() as m:
        m.post(url, status=429, payload={"retry_after": 2.5})
        with pytest.raises(
            DiscordApiError, match="retry after 2.5s"
        ) as raised:
            await client.transport.call(
                "POST", "/channels/C001/messages", body={}
            )
        assert raised.value.status == 429
        assert raised.value.discord_error == "rate_limited"
        assert len(m.requests[("POST", URL(url))]) == 1


@pytest.mark.asyncio
async def test_a_get_error_carries_the_status(client):
    # readdir classifies on the error's status.
    url = f"{BASE}/guilds/999"
    with aioresponses() as m:
        m.get(url, status=404, payload={"message": "Unknown Guild"})
        with pytest.raises(DiscordApiError) as exc:
            await client.transport.call("GET", "/guilds/999")
    assert exc.value.status == 404


@pytest.mark.asyncio
async def test_a_put_and_a_delete_return_nothing(client):
    put_url = f"{BASE}/channels/C001/messages/m1/reactions/%F0%9F%91%8D/@me"
    delete_url = f"{BASE}/channels/C001/messages/m1"
    with aioresponses() as m:
        m.put(put_url, status=204)
        m.delete(delete_url, status=200, payload={"id": "m1"})
        assert (
            await client.transport.call(
                "PUT", "/channels/C001/messages/m1/reactions/%F0%9F%91%8D/@me"
            )
            is None
        )
        assert (
            await client.transport.call("DELETE", "/channels/C001/messages/m1")
            is None
        )


@pytest.mark.asyncio
async def test_discord_error_preserves_endpoint_and_masks_the_token(client):
    path = "/channels/c/messages"
    with aioresponses() as http:
        http.post(
            f"{BASE}{path}",
            status=403,
            payload={
                "message": "Denied Bot test-bot-token",
                "details": ["test-bot-token"],
            },
        )
        with pytest.raises(DiscordApiError) as refused:
            await client.transport.call("POST", path, body={"content": "test"})
    failure = refused.value
    assert str(failure) == f"Discord API error ({path}): Denied ***"
    assert failure.endpoint == path
    assert failure.status == 403
    assert failure.payload == {"message": "Denied ***", "details": ["***"]}
