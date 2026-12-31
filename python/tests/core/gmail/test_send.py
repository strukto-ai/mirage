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

import base64
from email import policy
from email.parser import BytesParser
from unittest.mock import AsyncMock, patch

import pytest

from mirage.core.gmail.send import forward_message, reply_message, send_message
from mirage.core.gmail.types import GmailAttachment, GmailExtras
from mirage.core.google.client import TokenManager
from mirage.core.google.config import GoogleConfig


@pytest.fixture
def token_manager():
    config = GoogleConfig(
        client_id="test-id",
        client_secret="test-secret",
        refresh_token="test-refresh",
    )
    mgr = TokenManager(config)
    mgr._access_token = "fake-token"
    mgr._expires_at = 9999999999
    return mgr


@pytest.mark.asyncio
async def test_send_message(token_manager):
    with patch(
        "mirage.core.gmail.send.google_post",
        new_callable=AsyncMock,
        return_value={"id": "sent1", "threadId": "t1"},
    ) as mock_post:
        result = await send_message(
            token_manager, "bob@example.com", "Hello", "Hi Bob!"
        )
        assert result["id"] == "sent1"
        call_args = mock_post.call_args
        payload = call_args[0][2]
        assert "raw" in payload


@pytest.mark.asyncio
async def test_unicode_body_and_single_line_headers(token_manager):
    body = "café ☕" * 40
    with patch(
        "mirage.core.gmail.send.google_post", new_callable=AsyncMock
    ) as post:
        await send_message(token_manager, "reader@example.org", "Hello", body)
        raw = post.await_args.args[2]["raw"]
        message = BytesParser(policy=policy.default).parsebytes(
            base64.urlsafe_b64decode(raw + "===")
        )
        assert message.get_content() == body
        with pytest.raises(ValueError):
            await send_message(
                token_manager, "reader@example.org", "one\r\ntwo", body
            )
        assert post.await_count == 1


@pytest.mark.asyncio
async def test_reply_message(token_manager):
    raw_msg = {
        "id": "msg1",
        "threadId": "t1",
        "payload": {
            "headers": [
                {"name": "From", "value": "alice@example.com"},
                {"name": "Subject", "value": "Hello"},
                {"name": "Message-ID", "value": "<abc@example.com>"},
            ],
        },
    }
    with (
        patch(
            "mirage.core.gmail.send.get_message_raw",
            new_callable=AsyncMock,
            return_value=raw_msg,
        ),
        patch(
            "mirage.core.gmail.send.google_post",
            new_callable=AsyncMock,
            return_value={"id": "reply1", "threadId": "t1"},
        ) as mock_post,
    ):
        result = await reply_message(token_manager, "msg1", "Thanks!")
        assert result["id"] == "reply1"
        payload = mock_post.call_args[0][2]
        assert payload["threadId"] == "t1"


@pytest.mark.asyncio
async def test_forward_message(token_manager):
    body_encoded = base64.urlsafe_b64encode(b"Original body").decode()
    raw_msg = {
        "id": "msg1",
        "threadId": "t1",
        "snippet": "Original body",
        "labelIds": ["INBOX"],
        "payload": {
            "mimeType": "text/plain",
            "body": {"data": body_encoded},
            "headers": [
                {"name": "From", "value": "alice@example.com"},
                {"name": "To", "value": "bob@example.com"},
                {"name": "Subject", "value": "Hello"},
                {"name": "Date", "value": "Mon, 1 Apr 2026"},
            ],
        },
    }
    with (
        patch(
            "mirage.core.gmail.messages.google_get",
            new_callable=AsyncMock,
            return_value=raw_msg,
        ),
        patch(
            "mirage.core.gmail.send.google_post",
            new_callable=AsyncMock,
            return_value={"id": "fwd1"},
        ),
    ):
        result = await forward_message(
            token_manager, "msg1", "charlie@example.com"
        )
        assert result["id"] == "fwd1"


def sent_message(post):
    raw = post.await_args.args[2]["raw"]
    return BytesParser(policy=policy.default).parsebytes(
        base64.urlsafe_b64decode(raw + "===")
    )


@pytest.mark.asyncio
async def test_extras_add_recipients_and_files(token_manager):
    extras = GmailExtras(
        to="dan@example.com",
        cc="ann@example.com",
        bcc="eve@example.com",
        attachments=(
            GmailAttachment("packet.pdf", "application/pdf", b"%PDF-1.4"),
            GmailAttachment("café.txt", "", b"hi"),
        ),
    )
    with patch(
        "mirage.core.gmail.send.google_post", new_callable=AsyncMock
    ) as post:
        await send_message(
            token_manager, "bob@example.com", "Hello", "See attached", extras
        )
    message = sent_message(post)
    assert message["To"] == "bob@example.com, dan@example.com"
    assert (message["Cc"], message["Bcc"]) == (
        "ann@example.com",
        "eve@example.com",
    )
    assert message.get_body().get_content().strip() == "See attached"
    assert [
        (part.get_filename(), part.get_content_type(), part.get_content())
        for part in message.iter_attachments()
    ] == [
        ("packet.pdf", "application/pdf", b"%PDF-1.4"),
        ("café.txt", "text/plain", "hi"),
    ]


@pytest.mark.asyncio
async def test_an_attachment_name_starts_no_header(token_manager):
    named = GmailAttachment("a\r\nX-Added: 1.txt", "text/plain", b"hi")
    with patch(
        "mirage.core.gmail.send.google_post", new_callable=AsyncMock
    ) as post:
        await send_message(
            token_manager,
            "bob@example.com",
            "Hello",
            "See attached",
            GmailExtras(attachments=(named,)),
        )
    [part] = sent_message(post).iter_attachments()
    assert "X-Added" not in part
    assert part.get_filename() == "a\r\nX-Added: 1.txt"


@pytest.mark.asyncio
async def test_forward_carries_the_original_files_under_a_note(token_manager):
    image = {"attachmentId": "a1", "size": 3}
    original = {
        "payload": {
            "headers": [{"name": "Subject", "value": "Photos"}],
            "parts": [
                {"mimeType": "text/plain", "body": {"data": "SGk="}},
                {
                    "parts": [
                        {
                            "filename": "note.txt",
                            "mimeType": "text/plain",
                            "body": {"data": "aGk="},
                        }
                    ]
                },
                {"filename": "walk.png", "body": image},
            ],
        }
    }
    with (
        patch(
            "mirage.core.gmail.send.get_message_raw",
            new_callable=AsyncMock,
            return_value=original,
        ),
        patch(
            "mirage.core.gmail.send.get_attachment",
            new_callable=AsyncMock,
            return_value=b"png",
        ),
        patch(
            "mirage.core.gmail.send.google_post", new_callable=AsyncMock
        ) as post,
    ):
        await forward_message(token_manager, "m1", "bob@example.com", "FYI")
    message = sent_message(post)
    assert message["Subject"] == "Fwd: Photos"
    lines = message.get_body().get_content().splitlines()
    assert lines[:3] == ["FYI", "", "---------- Forwarded message ----------"]
    assert [
        (part.get_filename(), part.get_payload(decode=True))
        for part in message.iter_attachments()
    ] == [("walk.png", b"png"), ("note.txt", b"hi")]
