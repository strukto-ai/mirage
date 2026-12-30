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
from unittest.mock import AsyncMock

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.cli.builtin.gws import GWS, google_api_client
from mirage.commands.cli.builtin.gws.gmail.forward import forward
from mirage.commands.cli.builtin.gws.gmail.read import read
from mirage.commands.cli.builtin.gws.gmail.reply import reply
from mirage.commands.cli.builtin.gws.gmail.reply_all import reply_all
from mirage.commands.cli.builtin.gws.gmail.send import send
from mirage.commands.cli.builtin.gws.gmail.triage import triage
from mirage.commands.types import Context
from mirage.core.gmail.types import GmailAttachment, GmailExtras
from mirage.core.google.config import GoogleConfig
from mirage.io.types import materialize

CONFIG = GoogleConfig(client_id="cid", refresh_token="rt")
GMAIL = google_api_client(CONFIG)


@pytest.mark.asyncio
async def test_send_builds_a_token_manager_from_the_config(monkeypatch):
    calls = []

    async def fake_send(tm, to, subject, body, extras):
        calls.append((tm.config, to, subject, body, extras))
        return {"id": "sent1"}

    monkeypatch.setitem(send.__globals__, "send_message", fake_send)
    out, io = await send(
        GMAIL,
        [],
        [],
        Context(
            flags={
                "to": "bob@example.com",
                "subject": "Hello",
                "body": "Hi Bob!",
                "cc": "ann@example.com",
            }
        ),
    )
    assert io.exit_code == 0
    assert json.loads(await materialize(out)) == {"id": "sent1"}
    extras = GmailExtras(cc="ann@example.com")
    assert calls == [(CONFIG, "bob@example.com", "Hello", "Hi Bob!", extras)]


@pytest.mark.asyncio
async def test_send_reads_an_attachment_from_the_workspace(monkeypatch):
    request = AsyncMock(return_value={"id": "sent"})
    monkeypatch.setitem(send.__globals__, "send_message", request)
    ws = Workspace({"/files": RAMVFS()}, mode=MountMode.WRITE)
    ws.register_cli("gws", GWS, config={"access_token": "fixture"})
    try:
        result = await ws.shell(
            "printf note > /files/report.txt && gws gmail +send "
            "--to bob@example.com --subject Report --body Hi --attach /files/report.txt"
        )
        assert result.exit_code == 0
        assert request.await_args.args[-1].attachments == (
            GmailAttachment("report.txt", "text/plain", b"note"),
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "leaf,client",
    [
        (send, "send_message"),
        (reply, "reply_message"),
        (reply_all, "reply_all_message"),
        (forward, "forward_message"),
    ],
)
async def test_dry_run_previews_upload_without_sending(
    monkeypatch, leaf, client
):
    request = AsyncMock()
    monkeypatch.setitem(leaf.__globals__, client, request)
    flags = {"dry_run": True, "body": "Hi"}
    if leaf is not send:
        flags["message_id"] = "m1"
    out, io = await leaf(GMAIL, [], [], Context(flags=flags))
    request.assert_not_called()
    assert io.exit_code == 0
    assert json.loads(await materialize(out)) == {
        "method": "POST",
        "dry_run": True,
        "is_multipart_upload": True,
        "query_params": [],
        "url": "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send",
        "body": None if leaf is send else {"threadId": "thread-m1"},
    }
    assert await io.materialize_stderr() == (
        b"Note: original attachments not included in dry-run preview\n"
        if leaf is forward
        else b""
    )


@pytest.mark.asyncio
async def test_read_preview_renders_headers_html_and_json(monkeypatch):
    raw, processed = AsyncMock(), AsyncMock()
    monkeypatch.setitem(read.__globals__, "get_message_raw", raw)
    monkeypatch.setitem(read.__globals__, "get_message_processed", processed)
    flags = {"id": "demo", "dry_run": True}
    for html, body in (
        (False, "Original message body"),
        (True, "<p>Original message body</p>"),
    ):
        out, io = await read(
            GMAIL,
            [],
            [],
            Context(flags={**flags, "headers": True, "html": html}),
        )
        assert io.exit_code == 0
        assert (await materialize(out)).decode() == (
            "From: sender@example.com\nTo: you@example.com\nSubject: Original subject\n"
            "Date: Thu, 1 Jan 2026 00:00:00 +0000\n---\n"
            f"{body}\n"
        )
    out, io = await read(
        GMAIL, [], [], Context(flags={**flags, "format": "json"})
    )
    preview = json.loads(await materialize(out))
    assert preview["thread_id"] == "thread-demo"
    assert preview["message_id"] == "demo@example.com"
    assert await io.materialize_stderr() == b""
    raw.assert_not_called()
    processed.assert_not_called()


@pytest.mark.asyncio
async def test_read_fetches_processed_message(monkeypatch):
    async def fake_get(tm, message_id):
        return {"id": message_id, "subject": "S"}

    monkeypatch.setitem(read.__globals__, "get_message_processed", fake_get)
    out, io = await read(
        GMAIL, [], [], Context(flags={"id": "m1", "format": "json"})
    )
    assert io.exit_code == 0
    assert json.loads(await materialize(out)) == {"id": "m1", "subject": "S"}


@pytest.mark.asyncio
async def test_read_selects_text_or_html_from_message_parts(monkeypatch):
    raw = {
        "payload": {
            "parts": [
                {"mimeType": "text/plain", "body": {"data": "SGk="}},
                {"mimeType": "text/html", "body": {"data": "PHA+SGk8L3A+"}},
            ]
        }
    }

    async def fake_raw(tm, message_id):
        return raw

    monkeypatch.setitem(read.__globals__, "get_message_raw", fake_raw)
    for html, expected in ((False, b"Hi\n"), (True, b"<p>Hi</p>\n")):
        out, io = await read(
            GMAIL, [], [], Context(flags={"id": "m1", "html": html})
        )
        assert io.exit_code == 0
        assert await materialize(out) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("has_html", [False, True])
async def test_read_skips_attachments_before_the_body(monkeypatch, has_html):
    alternatives = [{"mimeType": "text/plain", "body": {"data": "SGk="}}]
    if has_html:
        alternatives.append(
            {"mimeType": "text/html", "body": {"data": "PHA+SGk8L3A+"}}
        )
    file = {"mimeType": "text/html", "body": {"data": "ZmlsZQ=="}}
    payload = {
        "mimeType": "multipart/mixed",
        "parts": [
            {**file, "filename": "report.html"},
            {**file, "mimeType": "text/plain", "filename": "report.txt"},
            {
                "mimeType": "message/rfc822",
                "headers": [
                    {
                        "name": "content-disposition",
                        "value": "Attachment; size=4",
                    }
                ],
                "parts": [file],
            },
            {"mimeType": "multipart/alternative", "parts": alternatives},
        ],
    }

    async def fake_raw(tm, message_id):
        return {"payload": payload}

    monkeypatch.setitem(read.__globals__, "get_message_raw", fake_raw)
    for html, expected in (
        (False, b"Hi\n"),
        (True, b"<p>Hi</p>\n" if has_html else b"\n"),
    ):
        out, io = await read(
            GMAIL, [], [], Context(flags={"id": "m1", "html": html})
        )
        assert io.exit_code == 0
        assert await materialize(out) == expected


@pytest.mark.asyncio
async def test_triage_reads_a_message_without_headers_or_snippet_as_blank(
    monkeypatch,
):
    async def fake_list(tm, query, max_results):
        return [{"id": "m1"}]

    async def fake_raw(tm, message_id):
        return {}

    monkeypatch.setitem(triage.__globals__, "list_messages", fake_list)
    monkeypatch.setitem(triage.__globals__, "get_message_raw", fake_raw)
    out, _ = await triage(GMAIL, [], [], Context())
    assert json.loads(await materialize(out)) == [
        {"id": "m1", "from": "", "subject": "", "date": "", "snippet": ""}
    ]


@pytest.mark.asyncio
async def test_triage_summarizes_each_unread_message(monkeypatch):
    asked = []

    async def fake_list(tm, query, max_results):
        asked.append((query, max_results))
        return [{"id": "m1"}, {"id": "m2"}]

    async def fake_raw(tm, message_id):
        headers = [
            {"name": "From", "value": f"a{message_id}@x"},
            {"name": "Subject", "value": f"s{message_id}"},
        ]
        return {"payload": {"headers": headers}, "snippet": f"hi {message_id}"}

    monkeypatch.setitem(triage.__globals__, "list_messages", fake_list)
    monkeypatch.setitem(triage.__globals__, "get_message_raw", fake_raw)
    out, _ = await triage(GMAIL, [], [], Context(flags={"max": 5}))
    assert asked == [("is:unread", 5)]
    assert json.loads(await materialize(out)) == [
        {
            "id": "m1",
            "from": "am1@x",
            "subject": "sm1",
            "date": "",
            "snippet": "hi m1",
        },
        {
            "id": "m2",
            "from": "am2@x",
            "subject": "sm2",
            "date": "",
            "snippet": "hi m2",
        },
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "leaf,client,flags,sent",
    [
        (
            reply,
            "reply_message",
            {"message_id": "m1", "body": "ok", "to": "d@x"},
            ("m1", "ok", GmailExtras(to="d@x")),
        ),
        (
            reply_all,
            "reply_all_message",
            {"message_id": "m1", "body": "all"},
            ("m1", "all", GmailExtras()),
        ),
        (
            forward,
            "forward_message",
            {"message_id": "m1", "to": "c@x", "body": "fyi"},
            ("m1", "c@x", "fyi", GmailExtras()),
        ),
    ],
    ids=["reply", "reply-all", "forward"],
)
async def test_a_follow_up_names_the_message(
    monkeypatch, leaf, client, flags, sent
):
    calls = []

    async def fake(tm, *args):
        calls.append(args)
        return {"id": "sent"}

    monkeypatch.setitem(leaf.__globals__, client, fake)
    out, _ = await leaf(GMAIL, [], [], Context(flags=flags))
    assert json.loads(await materialize(out)) == {"id": "sent"}
    assert calls == [sent]
