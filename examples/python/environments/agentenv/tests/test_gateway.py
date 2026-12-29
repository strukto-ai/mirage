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

import json
from contextlib import asynccontextmanager
from datetime import timedelta
from types import SimpleNamespace

import httpx
import pytest
from clock import GatewayClock
from mcp.types import CallToolResult, TextContent
from mocks import gateway
from mocks.errors import ToolRefusal
from mocks.gateway import ToolGateway
from mocks.gcal_tools import CalendarTools
from mocks.gmail_tools import GmailTools
from mocks.mock import Mock
from mocks.slack_tools import SlackTools
from standins import client

ANA = "ana@starpm.com"


class Session:
    """A gateway's session that keeps its calls and gives one answer.

    Args:
        answer (dict | str): the answer, a refusal's words when text.
    """

    def __init__(self, answer: dict | str) -> None:
        self.answer = answer
        self.at: list[tuple[str, str, timedelta]] = []
        self.calls: list[tuple[str, dict]] = []

    @asynccontextmanager
    async def connected(self, url: str, user: str, answer: timedelta):
        self.at.append((url, user, answer))
        yield self

    async def call_tool(self, tool: str, args: dict) -> CallToolResult:
        self.calls.append((tool, args))
        failed = isinstance(self.answer, str)
        text = self.answer if failed else json.dumps(self.answer)
        said = TextContent(type="text", text=text)
        return CallToolResult(content=[said], isError=failed)


@pytest.fixture
async def clock():
    clock = GatewayClock()
    yield clock
    await clock.http.aclose()


async def test_a_call_waits_out_the_triggers_it_sets_off(monkeypatch, clock):
    session = Session({"ok": True})
    monkeypatch.setattr(gateway, "connected", session.connected)
    clock.sync("http://gateway:18765/clock/time", None)

    said = await ToolGateway(clock)(ANA, "slack_send_message", {"a": 1})

    assert said == {"ok": True}
    [(url, user, wait)] = session.at
    assert (url, user) == ("http://gateway:18765/mcp", ANA)
    assert wait > timedelta(seconds=30)
    assert session.calls == [("slack_send_message", {"a": 1})]


async def test_a_refusal_is_raised_in_its_own_words(monkeypatch, clock):
    monkeypatch.setattr(gateway, "connected", Session("locked").connected)
    clock.sync("http://gateway:18765/clock/time", None)
    with pytest.raises(ToolRefusal, match="^locked$"):
        await ToolGateway(clock)(ANA, "gmail_send_message", {})


async def test_a_gateway_not_heard_of_yet_takes_no_call(clock):
    with pytest.raises(ConnectionError):
        await ToolGateway(clock)(ANA, "gmail_send_message", {})


@pytest.mark.parametrize(
    ("served", "key", "verb", "path", "body", "tool"),
    [
        (
            SlackTools,
            f"Bearer xoxp-{ANA}",
            "POST",
            "/api/reactions.add",
            {"channel": "C1", "timestamp": "1.5", "name": "eyes"},
            "slack_add_reaction",
        ),
        (
            GmailTools,
            f"Bearer default:{ANA}",
            "POST",
            "/gmail/v1/users/me/messages/m1/trash",
            None,
            "gmail_trash_message",
        ),
        (
            CalendarTools,
            f"Bearer default:{ANA}",
            "DELETE",
            "/calendar/v3/calendars/primary/events/e1",
            None,
            "gcal_delete_event",
        ),
    ],
)
async def test_each_services_own_address_writes_at_the_gateway(
    monkeypatch, served, key, verb, path, body, tool
):
    session = Session({"id": "m1", "ok": True})
    monkeypatch.setattr(gateway, "connected", session.connected)

    async def admit(self, address: str) -> None:
        assert address == ANA

    monkeypatch.setattr(served, "admit", admit, raising=False)
    env = served(Mock("http://mock"))
    env.people = {ANA: "U_ANA"}
    env.clock = SimpleNamespace(url="http://gateway:18765/clock/time")
    seen: list[httpx.Request] = []

    def upstream(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={})

    mock = httpx.AsyncClient(
        base_url="http://up", transport=httpx.MockTransport(upstream)
    )
    async with client("http://proxy", env.proxy(mock)) as agent:
        answer = await agent.request(
            verb, path, json=body, headers={"Authorization": key}
        )

    assert answer.is_success
    assert [name for name, _ in session.calls] == [tool]
    assert seen == []
