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

from types import SimpleNamespace

import httpx
import pytest
from mocks.mock import Mock
from mocks.proxy import Proxy
from mocks.slack import Reads, channel_row, slack_rows
from mocks.slack_tools import SlackTools

BROOKE = "brooke@starpm.com"


class Upstream:
    """A stand-in mock that keeps what reached it."""

    def __init__(self) -> None:
        self.seen: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        return httpx.Response(200, json={"ok": True})


def slack(upstream: Upstream) -> httpx.AsyncClient:
    known = SimpleNamespace(people={BROOKE: "U_BROOKE"})
    mock = httpx.AsyncClient(
        base_url="http://127.0.0.1:8091",
        transport=httpx.MockTransport(upstream),
    )
    app = Proxy(mock, gate=Reads(known))
    return httpx.AsyncClient(
        base_url="http://slack:8090",
        transport=httpx.ASGITransport(app=app),
        headers={"Authorization": f"Bearer xoxp-{BROOKE}"},
    )


async def test_a_slack_read_goes_on_as_the_persons_id():
    upstream = Upstream()

    answer = await slack(upstream).get(
        "/api/conversations.history", params={"channel": "C1"}
    )

    assert answer.json() == {"ok": True}
    sent = upstream.seen[0]
    assert sent.headers["authorization"] == "Bearer xoxp-default.U_BROOKE"
    assert sent.url.params["channel"] == "C1"


async def test_a_files_link_names_the_address_it_was_asked_at():
    upstream = Upstream()

    await slack(upstream).get("/api/files.list")

    assert upstream.seen[0].headers["host"] == "slack:8090"


async def test_the_env_puts_the_gate_before_its_mock():
    upstream = Upstream()
    env = SlackTools(Mock("http://slack"))
    mock = httpx.AsyncClient(
        base_url="http://127.0.0.1:8091",
        transport=httpx.MockTransport(upstream),
    )
    cli = httpx.AsyncClient(
        base_url="http://slack:8090",
        transport=httpx.ASGITransport(app=env.proxy(mock)),
    )

    answer = await cli.get("/_world/rows/messages")

    assert answer.json() == {"ok": False, "error": "missing_scope"}
    assert upstream.seen == []


@pytest.mark.parametrize(
    "path",
    [
        "/api/chat.postMessage",
        "/api/conversations.open",
        "/api/reactions.add",
        "/_world/rows",
        "/reset",
        "/files/download/F1",
    ],
)
async def test_nothing_but_a_read_reaches_the_slack_mock(path):
    upstream = Upstream()

    answer = await slack(upstream).post(path, json={})

    assert answer.json() == {"ok": False, "error": "missing_scope"}
    assert upstream.seen == []


async def test_a_download_path_leads_nowhere_else():
    upstream = Upstream()
    client = slack(upstream)

    await client.get("/files/download/F1")
    await client.get("/files/download/%2e%2e/%2e%2e/_world/rows")

    assert [r.url.path for r in upstream.seen] == ["/files/download/F1"]


async def test_someone_slack_does_not_know_is_refused():
    upstream = Upstream()

    answer = await slack(upstream).get(
        "/api/users.list", headers={"Authorization": "Bearer xoxp-no@x.com"}
    )

    assert answer.json() == {"ok": False, "error": "invalid_auth"}
    assert upstream.seen == []


def room(**kind: bool) -> dict:
    """A conversation as the benchmark publishes it.

    Args:
        kind (bool): what it says it is.
    """
    return {
        "id": "G1",
        "name": "ana-ben-cy",
        "is_im": False,
        "is_mpim": False,
        "is_private": True,
        "is_archived": False,
        "topic": "",
        "purpose": "",
        "created": "1777611600.000000",
        "members": ["U1", "U2", "U3"],
        **kind,
    }


def test_slacks_rows_keep_who_is_in_what_and_each_thread():
    user = {
        "id": "U1",
        "name": "ana",
        "real_name": "",
        "display_name": "Ana",
        "email": "ana@x.com",
        "is_bot": False,
        "is_admin": True,
        "deleted": False,
        "timezone": "America/Chicago",
    }
    said = {
        "channel": "G1",
        "ts": "1782921930.000100",
        "user": "U1",
        "text": "hi",
        "subtype": None,
        "thread_ts": "1782921900.000100",
        "reactions": [{"name": "eyes", "count": 1}],
    }
    bots = {**said, "ts": "982921930.000100", "user": None, "bot_id": "B1"}

    rows = slack_rows([user], [room(is_im=True)], [said, bots])

    [ana] = rows["users"]
    assert (ana["realName"], ana["displayName"]) == ("ana", "Ana")
    assert (ana["isAdmin"], ana["tz"]) == (True, "America/Chicago")
    [dm] = rows["channels"]
    assert (dm["kind"], dm["name"], dm["dmUserId"]) == ("im", "", "U3")
    assert dm["membersJson"] == ["U1", "U2", "U3"]
    assert (dm["isMember"], dm["created"]) == (False, 1777611600)
    first, last = rows["messages"]
    assert (first["userId"], last["userId"]) == ("B1", "U1")
    assert last["threadTs"] == "1782921900.000100"
    assert last["reactionsJson"] == [{"name": "eyes", "count": 1}]


@pytest.mark.parametrize(
    ("kind", "folder"),
    [({"is_mpim": True}, ("mpim", "U3")), ({}, ("channel", None))],
)
def test_a_group_dm_names_a_member_for_its_folder(kind, folder):
    row = channel_row(room(**kind))

    assert (row["kind"], row.get("dmUserId")) == folder
