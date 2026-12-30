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

from mirage.cache.index.scope import command_scope
from mirage.core.api.errors import ApiError
from mirage.core.slack.client import SlackClient
from mirage.core.slack.config import SlackConfig
from mirage.core.slack.errors import SlackApiError
from mirage.core.slack.transport import download_file
from mirage.types import DEFAULT_READ_SPEC

BASE = "https://slack.com/api"


@pytest_asyncio.fixture
async def client():
    async with SlackClient(SlackConfig(token="xoxb-test-token")) as acc:
        yield acc


@pytest.mark.asyncio
async def test_slack_get_success(client):
    url = f"{BASE}/conversations.list?limit=10"
    with aioresponses() as m:
        m.get(url, payload={"ok": True, "channels": []})
        result = await client.transport.call(
            "conversations.list", params={"limit": 10}
        )
        sent = m.requests[("GET", URL(url))]
    assert result["ok"] is True
    assert len(sent) == 1
    assert (
        sent[0].kwargs["headers"]["Authorization"] == "Bearer xoxb-test-token"
    )


@pytest.mark.asyncio
async def test_slack_base_url_ignores_trailing_slashes():
    config = SlackConfig(token="xoxb-bot", base_url=f"{BASE}///")
    with aioresponses() as http:
        http.get(f"{BASE}/auth.test", payload={"ok": True})
        async with SlackClient(config) as client:
            assert await client.transport.call("auth.test") == {"ok": True}


@pytest.mark.asyncio
async def test_slack_get_uses_search_token_for_search_methods():
    config = SlackConfig(token="xoxb-bot", search_token="xoxp-user")
    url = f"{BASE}/search.messages?query=hello"
    with aioresponses() as m:
        m.get(url, payload={"ok": True, "messages": {"matches": []}})
        async with SlackClient(config) as client:
            result = await client.transport.call(
                "search.messages", params={"query": "hello"}
            )
        sent = m.requests[("GET", URL(url))]
    assert result["ok"] is True
    assert sent[0].kwargs["headers"]["Authorization"] == "Bearer xoxp-user"


@pytest.mark.asyncio
async def test_slack_get_error(client):
    # Slack reports failures in-band: HTTP 200 with ok:false.
    url = f"{BASE}/conversations.info"
    with aioresponses() as m:
        m.get(url, payload={"ok": False, "error": "channel_not_found"})
        with pytest.raises(
            SlackApiError, match=r"\(conversations\.info\): channel_not_found"
        ):
            await client.transport.call("conversations.info")


@pytest.mark.asyncio
async def test_a_command_keeps_no_failure_and_asks_again_after_a_post(
    client,
):
    # Slack's failure is a 200, so only its body tells it from an answer.
    client.govern(DEFAULT_READ_SPEC)
    url = f"{BASE}/conversations.info"
    with aioresponses() as m:
        m.get(url, payload={"ok": False, "error": "internal_error"})
        m.get(url, payload={"ok": True, "topic": "old"})
        m.post(f"{BASE}/conversations.setTopic", payload={"ok": True})
        m.get(url, payload={"ok": True, "topic": "new"})
        async with command_scope():
            with pytest.raises(SlackApiError):
                await client.transport.call("conversations.info")
            for _ in range(2):
                info = await client.transport.call("conversations.info")
                assert info["topic"] == "old"
            await client.transport.call("conversations.setTopic", body={})
            info = await client.transport.call("conversations.info")
    assert info["topic"] == "new"


@pytest.mark.asyncio
async def test_slack_get_http_error_keeps_slack_wording(client):
    # A non-2xx that still carries Slack's envelope keeps Slack's own
    # error string rather than a bare status line.
    url = f"{BASE}/conversations.info"
    with aioresponses() as m:
        m.get(
            url,
            status=429,
            payload={
                "ok": False,
                "error": "ratelimited",
            },
        )
        with pytest.raises(
            SlackApiError, match=r"\(conversations\.info\): ratelimited"
        ):
            await client.transport.call("conversations.info")


@pytest.mark.asyncio
async def test_slack_get_http_error_without_envelope_reports_status(client):
    url = f"{BASE}/conversations.info"
    with aioresponses() as m:
        m.get(url, status=502, body="<html>gateway</html>")
        with pytest.raises(
            SlackApiError, match=r"\(conversations\.info\): HTTP 502"
        ):
            await client.transport.call("conversations.info")


@pytest.mark.asyncio
async def test_slack_get_missing_scope_surfaces_scopes(client):
    url = f"{BASE}/conversations.list"
    with aioresponses() as m:
        m.get(
            url,
            payload={
                "ok": False,
                "error": "missing_scope",
                "needed": "im:read,mpim:read",
                "provided": "channels:read,users:read",
            },
        )
        with pytest.raises(
            SlackApiError,
            match=(
                r"\(conversations\.list\): missing_scope "
                r"\(needed: im:read,mpim:read; "
                r"provided: channels:read,users:read\)"
            ),
        ):
            await client.transport.call("conversations.list")


@pytest.mark.asyncio
async def test_slack_get_missing_scope_no_needed_falls_back(client):
    url = f"{BASE}/conversations.list"
    with aioresponses() as m:
        m.get(url, payload={"ok": False, "error": "missing_scope"})
        with pytest.raises(SlackApiError) as ei:
            await client.transport.call("conversations.list")
        assert str(ei.value).endswith(
            "Slack API error (conversations.list): missing_scope"
        )


@pytest.mark.asyncio
async def test_slack_post_success(client):
    url = f"{BASE}/chat.postMessage"
    with aioresponses() as m:
        m.post(url, payload={"ok": True, "ts": "1234567890.123456"})
        result = await client.transport.call(
            "chat.postMessage",
            body={
                "channel": "C123",
                "text": "hello",
            },
        )
        sent = m.requests[("POST", URL(url))]
    assert result["ok"] is True
    assert result["ts"] == "1234567890.123456"
    assert len(sent) == 1
    assert sent[0].kwargs["json"] == {"channel": "C123", "text": "hello"}


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_download_error_omits_the_private_url(client, stream):
    url = "https://cdn.test/report?signature=secret"
    with aioresponses() as http:
        http.get(url, status=403, body=url)
        with pytest.raises(ApiError) as failure:
            if stream:
                await anext(client.transport.download_file_stream(url))
            else:
                await download_file(client.transport, url)
    assert failure.value.status == 403
    assert str(failure.value) == "HTTP 403 Forbidden"


@pytest.mark.asyncio
async def test_download_file_uses_bot_token():
    both = SlackClient(SlackConfig(token="xoxb-bot", search_token="xoxp-u"))
    bot = SlackClient(SlackConfig(token="xoxb-bot"))
    with aioresponses() as m:
        m.get("http://x", body=b"OK")
        m.get("http://x", body=b"OK")
        async with both, bot:
            await download_file(both.transport, "http://x")
            await download_file(bot.transport, "http://x")
        sent = m.requests[("GET", URL("http://x"))]
    assert sent[0].kwargs["headers"] == {"Authorization": "Bearer xoxb-bot"}
    assert sent[1].kwargs["headers"] == {"Authorization": "Bearer xoxb-bot"}


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 403])
async def test_slack_requires_boolean_success_and_masks_errors(client, status):
    response = {
        "ok": "false",
        "error": "invalid_auth",
        "details": ["xoxb-test-token"],
    }
    with aioresponses() as http:
        http.get(f"{BASE}/auth.test", status=status, payload=response)
        with pytest.raises(SlackApiError) as refused:
            await client.transport.call("auth.test")
    assert refused.value.slack_error == "invalid_auth"
    assert refused.value.payload == {**response, "details": ["***"]}
