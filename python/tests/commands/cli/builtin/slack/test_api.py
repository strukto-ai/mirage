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

import aiohttp
import pytest
import pytest_asyncio

from mirage import Workspace
from mirage.commands.cli.builtin.slack import SLACK
from mirage.policy.base import Policy
from mirage.policy.types import CommandContext, Deny
from tests.fixtures.slack_workspace import (
    AUTH,
    COMPLETE,
    HISTORY,
    POST,
    SEARCH_MESSAGES,
    SEARCHER,
    TOKEN,
    UPLOAD_URL,
)


class _ReadOnly(Policy):
    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        return Deny("read only") if ctx.write else None


@pytest_asyncio.fixture
async def workspace(slack_workspace):
    ws = Workspace({})
    ws.register_cli(
        "slack",
        SLACK,
        slack_workspace.fields(token=TOKEN, search_token=SEARCHER),
    )
    try:
        yield ws
    finally:
        await ws.close()


def test_methods_have_individual_write_policy():
    assert [c.name for c in SLACK.spec.subcommands] == ["api"]
    assert {k for k, handler in SLACK.handlers.items() if handler.write} == {
        "api chat.delete",
        "api chat.deleteScheduledMessage",
        "api chat.postMessage",
        "api chat.scheduleMessage",
        "api chat.update",
        "api conversations.open",
        "api files.getUploadURLExternal",
        "api files.completeUploadExternal",
        "api pins.add",
        "api pins.remove",
        "api reactions.add",
        "api reactions.remove",
    }


@pytest.mark.asyncio
async def test_policy_checks_the_method_before_io(slack_workspace):
    ws = Workspace({}, policies=[_ReadOnly()])
    try:
        ws.register_cli("work", SLACK, slack_workspace.fields())
        for line in [
            "work api chat.postMessage channel=C1 text=hi",
            """work api chat.postMessage --json '{"channel":"C1","text":"hi"}'""",
            """work api --json '{"channel":"C1","text":"hi"}' chat.postMessage""",
            "work api -XGET files.getUploadURLExternal filename=a length=1",
            "work api files.getUploadURLExternal filename=a length=1",
            "work api files.getUploadURLExternal -X GET filename=a length=1",
        ]:
            assert (await ws.shell(line)).exit_code == 126
        assert await slack_workspace.count(POST) == 0
        assert await slack_workspace.count(UPLOAD_URL) == 0
        assert (
            await ws.shell("work api chat.scheduledMessages.list")
        ).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_profile_denies_one_dotted_method(workspace, slack_workspace):
    tree = {"slack": {"api": {"chat.postMessage": "deny"}}}
    workspace.create_session("s", profile={"commands": tree})
    result = await workspace.shell(
        "slack api chat.postMessage channel=C1 text=hi", session_id="s"
    )
    assert result.exit_code == 126
    assert await slack_workspace.count(POST) == 0
    result = await workspace.shell("slack api auth.test", session_id="s")
    assert result.exit_code == 0


@pytest.mark.asyncio
async def test_leading_api_flags(workspace):
    result = await workspace.shell(
        "slack --skip-update api -X GET --data 'text=hello+there' api.test --no-color"
    )
    assert result.exit_code == 0
    assert json.loads(await result.stdout_str())["args"] == {
        "text": "hello there"
    }
    result = await workspace.shell("""slack api --json '{"n":3}' api.test""")
    assert json.loads(await result.stdout_str())["args"] == {"n": 3}
    result = await workspace.shell("slack api --data token=other api.test")
    assert result.exit_code == 1
    assert result.stderr == b"token is managed by the workspace\n"
    result = await workspace.shell("slack api --data a=b api.test --json '{}'")
    assert result.exit_code == 1
    assert b"[data json]" in result.stderr


@pytest.mark.asyncio
async def test_api_method_help(workspace):
    direct = await workspace.shell("slack api --help")
    topic = await workspace.shell("slack help api")
    assert direct.exit_code == topic.exit_code == 0
    text = await direct.stdout_str()
    assert await topic.stdout_str() == text
    for name in ("--json", "--data", "--method", "conversations.history"):
        assert name in text
    result = await workspace.shell("slack api -X GET")
    assert result.exit_code == 1
    assert result.stderr == b"requires at least 1 arg(s), only received 0\n"


@pytest.mark.asyncio
async def test_echo_query(workspace):
    r = await workspace.shell(
        "slack api api.test --data 'a=b&a=c&empty=&space=a+b&percent=%2B'"
    )
    assert r.exit_code == 0
    assert json.loads(await r.stdout_str())["args"] == {
        "a": "c",
        "empty": "",
        "space": "a b",
        "percent": "+",
    }
    r = await workspace.shell(
        """slack api api.test --json '{"nested":[1,true],"value":null}'"""
    )
    assert r.exit_code == 0
    assert json.loads(await r.stdout_str())["args"] == {
        "nested": [1, True],
        "value": None,
    }


@pytest.mark.asyncio
async def test_history_is_a_single_unmodified_page(workspace, slack_workspace):
    r = await workspace.shell(
        "slack api conversations.history -X GET channel=C1 limit=1"
    )
    assert r.exit_code == 0
    body = json.loads(await r.stdout_str())
    assert body["ok"] and len(body["messages"]) == 1
    assert body["response_metadata"]["next_cursor"]
    assert await slack_workspace.run.params("GET", HISTORY) == [
        {"channel": "C1", "limit": "1"}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "arg",
    [
        """channel=C2 channel=C1 text="x = y" """,
        """'{"channel":"C1","text":"x = y"}'""",
        """--json '{"channel":"C1","text":"x = y"}'""",
        """--data 'channel=C1&text=x+%3D+y'""",
    ],
)
async def test_request_formats(workspace, slack_workspace, arg):
    await slack_workspace.run.record_requests("content-type")
    r = await workspace.shell(f"slack api chat.postMessage {arg}")
    assert r.exit_code == 0
    assert json.loads(await r.stdout_str())["message"]["text"] == "x = y"
    [headers] = await slack_workspace.run.headers("POST", POST)
    if "{" in arg:
        assert headers["content-type"].startswith("application/json")
        assert await slack_workspace.run.bodies("POST", POST) == [
            {"channel": "C1", "text": "x = y"}
        ]
    else:
        assert headers["content-type"].startswith(
            "application/x-www-form-urlencoded"
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("flag", ["--data", "--json"])
async def test_empty_body_flag_uses_positional_fields(
    workspace, slack_workspace, flag
):
    result = await workspace.shell(
        f"slack api {flag} '' api.test -X GET text=hello"
    )
    assert result.exit_code == 0
    assert await slack_workspace.run.params("GET", "/api/api.test") == [
        {"text": "hello"}
    ]
    result = await workspace.shell(
        f"""slack api api.test {flag}= '{{"n":3}}'"""
    )
    assert result.exit_code == 0
    assert await slack_workspace.run.bodies("POST", "/api/api.test") == [
        {"n": 3}
    ]


@pytest.mark.asyncio
async def test_typed_body_and_search_token(workspace, slack_workspace):
    data = '{"channel":"C1","text":"ok","blocks":[],"unfurl_links":false}'
    r = await workspace.shell(f"slack api chat.postMessage --json '{data}'")
    assert r.exit_code == 0
    [body] = await slack_workspace.run.bodies("POST", POST)
    assert body["unfurl_links"] is False and body["blocks"] == []
    r = await workspace.shell(
        """slack api search.messages --json '{"query":"from:@ana","count":2}'"""
    )
    assert r.exit_code == 0
    assert await slack_workspace.count(POST, TOKEN) == 1
    assert await slack_workspace.count(SEARCH_MESSAGES, SEARCHER) == 1
    assert await slack_workspace.run.bodies("POST", SEARCH_MESSAGES) == [
        {"query": "from:@ana", "count": 2}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["", "-X GET "])
async def test_link_to_a_message_and_find_a_user_by_email(workspace, verb):
    linked = await workspace.shell(
        f"slack api chat.getPermalink {verb}"
        "channel=C1 message_ts=1762214460.000001"
    )
    assert linked.exit_code == 0
    answer = json.loads(await linked.stdout_str())
    assert answer["channel"] == "C1"
    assert "/archives/C1/p1762214460000001" in answer["permalink"]
    found = await workspace.shell(
        f"slack api users.lookupByEmail {verb}email=ana@example.com"
    )
    assert found.exit_code == 0
    user = json.loads(await found.stdout_str())["user"]
    assert (user["id"], user["name"]) == ("U1", "ana")


@pytest.mark.asyncio
async def test_reserve_upload_and_complete(workspace, slack_workspace):
    reserve = await workspace.shell(
        "slack api files.getUploadURLExternal filename=reply.wav length=4"
    )
    assert reserve.exit_code == 0
    ticket = json.loads(await reserve.stdout_str())
    async with aiohttp.request(
        "POST", ticket["upload_url"], data=b"RIFF"
    ) as upload:
        upload.raise_for_status()
    finish = {
        "files": [{"id": ticket["file_id"], "title": "reply.wav"}],
        "channel_id": "C1",
        "initial_comment": "here",
        "thread_ts": "1762214460.000001",
    }
    result = await workspace.shell(
        f"slack api files.completeUploadExternal --json '{json.dumps(finish)}'"
    )
    assert result.exit_code == 0
    assert json.loads(await result.stdout_str())["files"] == finish["files"]
    assert await slack_workspace.run.bodies("POST", COMPLETE) == [finish]
    assert (
        await slack_workspace.run.read(f"/files/download/{ticket['file_id']}")
        == b"RIFF"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("args", "message"),
    [
        ("invalid", "must be in key=value format"),
        ("--json x", "expected a JSON object"),
        ("""--json '{"n":NaN}'""", "expected a JSON object"),
        ("'[]'", "expected a JSON object"),
        ("--json '{}' --data a=b", "none of the others"),
        ("--json= --data=", "none of the others"),
        ("--data= token=other", "token is managed"),
        ("--json '' token=other", "token is managed"),
        ("token=other", "token is managed"),
        ("--data %74oken=other", "token is managed"),
        ("""--json '{"token":"other"}'""", "token is managed"),
        ("--token other", "unknown flag"),
        ("-X DELETE", "expected GET or POST"),
        ("--method get --json '{}'", "GET does not accept a JSON body"),
    ],
)
async def test_invalid_arguments_do_not_send(
    workspace, slack_workspace, args, message
):
    r = await workspace.shell(f"slack api chat.postMessage {args}")
    assert r.exit_code == 1
    assert await r.stdout_str() == ""
    assert message in await r.stderr_str()
    assert await slack_workspace.count(POST) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 403])
async def test_api_refusals_preserve_the_body(
    workspace, slack_workspace, status
):
    refusal = {
        "ok": False,
        "error": "missing_scope",
        "needed": "channels:history",
        "provided": "channels:read",
    }
    await slack_workspace.run.answer_next("POST", HISTORY, status, refusal)
    r = await workspace.shell("slack api conversations.history channel=C1")
    assert r.exit_code == 1
    assert json.loads(await r.stdout_str()) == refusal
    assert await r.stderr_str() == (
        "The following error was returned by the conversations.history "
        "Slack API method\n\nmissing_scope\n"
    )


@pytest.mark.asyncio
async def test_http_error_without_slack_body(workspace, slack_workspace):
    await slack_workspace.run.answer_next("POST", AUTH, 403, {})
    r = await workspace.shell("slack api auth.test")
    assert r.exit_code == 1
    assert await r.stdout_str() == ""
    assert "HTTP 403" in await r.stderr_str()


@pytest.mark.asyncio
async def test_mask_echoed_tokens(workspace, slack_workspace):
    for ok in [True, False]:
        await slack_workspace.run.answer_next(
            "POST", AUTH, 200, {"ok": ok, "error": f"{TOKEN}/{SEARCHER}"}
        )
        r = await workspace.shell("slack api auth.test")
        assert r.exit_code == (0 if ok else 1)
        assert json.loads(await r.stdout_str())["error"] == "***/***"
        err = await r.stderr_str()
        assert TOKEN not in err and SEARCHER not in err
