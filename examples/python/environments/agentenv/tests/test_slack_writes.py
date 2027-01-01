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

import httpx
import pytest
from mcp import McpError
from mcp.types import ErrorData
from mocks.proxy import Proxy
from mocks.slack import Reads
from mocks.slack_tools import NAME, SlackTools
from mocks.slack_writes import SlackWrites
from standins import Gateway, Upstream, client, mock_at, refusal

ANA, BEN, CAM = "U_ANA", "U_BEN", "U_CAM"
KEY = {"Authorization": "Bearer xoxp-Ana@starpm.com"}
SENT = {
    "ok": True,
    "ts": "1783346400.000001",
    "channel": "D_1",
    "message_link": "https://x",
    "message": {"text": "hi", "user": ANA},
}


class People:
    """The workspace's people."""

    people = {"ana@starpm.com": ANA, "ben@starpm.com": BEN}


def slack(gateway: Gateway, upstream: Upstream) -> httpx.AsyncClient:
    mock = mock_at(upstream)
    writes = SlackWrites(People(), gateway, mock)
    return client(
        "http://slack:8090", Proxy(mock, gate=Reads(People()), writes=writes)
    )


async def test_a_message_goes_to_the_gateway_as_its_sender_wrote_it():
    gateway = Gateway(SlackTools, slack_send_message=SENT)
    upstream = Upstream()

    answer = await slack(gateway, upstream).post(
        "/api/chat.postMessage",
        json={"channel": BEN, "text": "hi, *Ben*"},
        headers=KEY,
    )

    assert gateway.calls == [
        (
            "Ana@starpm.com",
            "slack_send_message",
            {"channel_id": BEN, "message": "hi, *Ben*"},
        )
    ]
    assert answer.json() == {
        "ok": True,
        "channel": "D_1",
        "ts": "1783346400.000001",
        "message": {"text": "hi", "user": ANA},
    }
    assert upstream.seen == []


@pytest.mark.parametrize(
    ("method", "body", "tool", "args", "said", "answered"),
    [
        (
            "chat.postMessage",
            {
                "channel": "C1",
                "text": "ok",
                "thread_ts": "1.5",
                "reply_broadcast": True,
            },
            "slack_send_message",
            {
                "channel_id": "C1",
                "message": "ok",
                "thread_ts": "1.5",
                "reply_broadcast": True,
            },
            SENT,
            {k: SENT[k] for k in ("ok", "channel", "ts", "message")},
        ),
        (
            "chat.scheduleMessage",
            {"channel": BEN, "text": "later", "post_at": 1783346400},
            "slack_schedule_message",
            {"channel_id": BEN, "message": "later", "post_at": 1783346400},
            {
                "ok": True,
                "scheduled_message_id": "Q1",
                "post_at": 1783346400,
                "channel": "D_1",
                "user": ANA,
            },
            {
                "ok": True,
                "channel": "D_1",
                "scheduled_message_id": "Q1",
                "post_at": 1783346400,
            },
        ),
        (
            "reactions.add",
            {"channel": "C1", "timestamp": "1.5", "name": "eyes"},
            "slack_add_reaction",
            {"channel_id": "C1", "message_ts": "1.5", "emoji": "eyes"},
            {"ok": True},
            {"ok": True},
        ),
        (
            "reactions.remove",
            {"channel": "C1", "timestamp": "1.5", "name": "eyes"},
            "slack_remove_reaction",
            {"channel": "C1", "ts": "1.5", "name": "eyes"},
            {"ok": True},
            {"ok": True},
        ),
        (
            "conversations.open",
            {"users": BEN},
            "slack_create_conversation",
            {"name": "", "is_im": True, "user_ids": [BEN]},
            {"ok": True, "channel": {"id": "D_1", "name": "ben"}},
            {"ok": True, "channel": {"id": "D_1"}},
        ),
        (
            "conversations.open",
            {"users": f"{CAM}, {BEN}"},
            "slack_create_conversation",
            {
                "name": "mpdm-u_ana--u_ben--u_cam",
                "user_ids": [ANA, BEN, CAM],
            },
            {"ok": True, "channel": {"id": "G_1"}},
            {"ok": True, "channel": {"id": "G_1"}},
        ),
    ],
)
async def test_each_slack_write_is_its_tools_call(
    method, body, tool, args, said, answered
):
    gateway = Gateway(SlackTools, **{tool: said})

    answer = await slack(gateway, Upstream()).post(
        f"/api/{method}", json=body, headers=KEY
    )

    assert gateway.calls == [("Ana@starpm.com", tool, args)]
    assert answer.json() == answered


@pytest.mark.parametrize(
    ("method", "form", "tool", "args"),
    [
        (
            "chat.postMessage",
            {
                "channel": "C1",
                "text": "50% & up =)",
                "thread_ts": "1.50",
                "reply_broadcast": "true",
            },
            "slack_send_message",
            {
                "channel_id": "C1",
                "message": "50% & up =)",
                "thread_ts": "1.50",
                "reply_broadcast": True,
            },
        ),
        (
            "chat.scheduleMessage",
            {"channel": "C1", "text": "", "post_at": "1783346400"},
            "slack_schedule_message",
            {"channel_id": "C1", "message": "", "post_at": 1783346400},
        ),
        # What a message's previews are, and the mock shows none.
        (
            "chat.postMessage",
            {
                "channel": "C1",
                "text": "a",
                "unfurl_links": "false",
                "unfurl_media": "false",
            },
            "slack_send_message",
            {"channel_id": "C1", "message": "a"},
        ),
        (
            "chat.scheduleMessage",
            {
                "channel": "C1",
                "text": "a",
                "post_at": "1783346400",
                "unfurl_links": "false",
                "unfurl_media": "false",
            },
            "slack_schedule_message",
            {"channel_id": "C1", "message": "a", "post_at": 1783346400},
        ),
    ],
)
async def test_a_form_is_the_same_call_as_json(method, form, tool, args):
    gateway = Gateway(SlackTools, **{tool: SENT})

    await slack(gateway, Upstream()).post(
        f"/api/{method}", data=form, headers=KEY
    )

    assert gateway.calls == [("Ana@starpm.com", tool, args)]


@pytest.mark.parametrize(
    "form", [{"post_at": "tomorrow"}, {"reply_broadcast": "perhaps"}]
)
async def test_a_form_value_of_the_wrong_kind_is_refused(form):
    gateway = Gateway(SlackTools)

    answer = await slack(gateway, Upstream()).post(
        "/api/chat.postMessage", data={"channel": "C1", **form}, headers=KEY
    )

    assert answer.json() == {"ok": False, "error": "invalid_arguments"}
    assert gateway.calls == []


async def test_a_dm_with_oneself_and_a_group_too_long_to_name_still_open():
    made = {"ok": True, "channel": {"id": "G_1"}}
    gateway = Gateway(SlackTools, slack_create_conversation=made)
    cli = slack(gateway, Upstream())
    many = [f"U_{'X' * 12}{n}" for n in range(8)]

    for users in (ANA, f"{ANA},{BEN}", ",".join(many)):
        await cli.post(
            "/api/conversations.open", json={"users": users}, headers=KEY
        )

    own, one, group = (args for _, _, args in gateway.calls)
    assert own == {"name": "", "is_im": True, "user_ids": [ANA]}
    assert one == {"name": "", "is_im": True, "user_ids": [BEN]}
    assert NAME.fullmatch(group["name"])
    assert group["user_ids"] == sorted([ANA, *many])


async def test_a_group_dm_opened_again_is_the_one_there_is():
    gateway = Gateway(
        SlackTools,
        slack_create_conversation=refusal(
            {"ok": False, "error": "name_taken"}
        ),
    )
    held = {"ok": True, "already_open": True, "channel": {"id": "G_1"}}
    upstream = Upstream(**{"conversations.open": held})

    answer = await slack(gateway, upstream).post(
        "/api/conversations.open", json={"users": f"{BEN},{CAM}"}, headers=KEY
    )

    assert answer.json() == {"ok": True, "channel": {"id": "G_1"}}
    [asked] = upstream.seen
    assert asked.headers["authorization"] == f"Bearer xoxp-default.{ANA}"


@pytest.mark.parametrize(
    ("key", "method", "body", "error"),
    [
        ("Bearer xoxp-eve@x.com", "chat.postMessage", {}, "invalid_auth"),
        ("Bearer xoxp-", "chat.postMessage", {}, "invalid_auth"),
        (
            KEY["Authorization"],
            "chat.postMessage",
            {"channel": "C1", "text": "a", "blocks": []},
            "invalid_arguments",
        ),
        (KEY["Authorization"], "chat.update", {}, "missing_scope"),
        (KEY["Authorization"], "chat.delete", {}, "missing_scope"),
        (KEY["Authorization"], "pins.add", {}, "missing_scope"),
        (
            KEY["Authorization"],
            "files.getUploadURLExternal",
            {},
            "missing_scope",
        ),
        (
            KEY["Authorization"],
            "chat.deleteScheduledMessage",
            {},
            "missing_scope",
        ),
    ],
)
async def test_what_no_tool_does_reaches_nothing(key, method, body, error):
    gateway, upstream = Gateway(SlackTools), Upstream()

    answer = await slack(gateway, upstream).post(
        f"/api/{method}", json=body, headers={"Authorization": key}
    )

    assert answer.status_code == 200
    assert answer.json()["error"] == error
    assert gateway.calls == upstream.seen == []


@pytest.mark.parametrize(
    ("failure", "status", "error"),
    [
        (
            refusal({"ok": False, "error": "channel_not_found"}),
            200,
            "channel_not_found",
        ),
        (refusal("tool is disabled for this role"), 200, "restricted_action"),
        (httpx.ConnectError("away"), 503, "fatal_error"),
        (McpError(ErrorData(code=408, message="slow")), 503, "fatal_error"),
    ],
)
async def test_a_failed_message_says_why(failure, status, error):
    gateway = Gateway(SlackTools, slack_send_message=failure)

    answer = await slack(gateway, Upstream()).post(
        "/api/chat.postMessage",
        json={"channel": "C1", "text": "a"},
        headers=KEY,
    )

    assert answer.status_code == status
    assert json.loads(answer.content)["ok"] is False
    assert answer.json()["error"] == error


@pytest.mark.parametrize(
    "method",
    [
        "chat.getPermalink",
        "chat.scheduledMessages.list",
        "emoji.list",
        "users.list",
        "users.lookupByEmail",
    ],
)
async def test_a_read_goes_to_the_mock_whatever_its_verb(method):
    gateway, upstream = Gateway(SlackTools), Upstream()

    answer = await slack(gateway, upstream).post(
        f"/api/{method}", json={}, headers=KEY
    )

    assert answer.json() == {"ok": True}
    assert [r.url.path for r in upstream.seen] == [f"/api/{method}"]
    assert gateway.calls == []
