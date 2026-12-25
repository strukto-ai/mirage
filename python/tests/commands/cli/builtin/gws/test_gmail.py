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

import pytest

from mirage.commands.cli.builtin.gws import google_api_accessor
from mirage.commands.cli.builtin.gws.gmail.forward import forward
from mirage.commands.cli.builtin.gws.gmail.read import read
from mirage.commands.cli.builtin.gws.gmail.reply import reply
from mirage.commands.cli.builtin.gws.gmail.reply_all import reply_all
from mirage.commands.cli.builtin.gws.gmail.send import send
from mirage.commands.cli.builtin.gws.gmail.triage import triage
from mirage.commands.config import Context
from mirage.core.gmail.send import Extras
from mirage.core.google.config import GoogleConfig
from mirage.io.types import materialize

CONFIG = GoogleConfig(client_id="cid", refresh_token="rt")
GMAIL = google_api_accessor(CONFIG)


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
    extras = Extras(cc="ann@example.com")
    assert calls == [(CONFIG, "bob@example.com", "Hello", "Hi Bob!", extras)]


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
            ("m1", "ok", Extras(to="d@x")),
        ),
        (
            reply_all,
            "reply_all_message",
            {"message_id": "m1", "body": "all"},
            ("m1", "all", Extras()),
        ),
        (
            forward,
            "forward_message",
            {"message_id": "m1", "to": "c@x", "body": "fyi"},
            ("m1", "c@x", "fyi", Extras()),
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
