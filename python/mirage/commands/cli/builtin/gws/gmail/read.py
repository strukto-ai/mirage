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

from typing import Any

from mirage.accessor.google_api import GoogleApiAccessor
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.gmail.messages import (
    GmailPayload,
    _base64_url_decode_to_bytes,
    _decode_body,
    _extract_header,
    get_message_processed,
    get_message_raw,
)
from mirage.core.render.json import json_text
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec

_TEXT_WARNING = (
    b"warning: unknown output format 'text'; falling back to json "
    b"(valid options: json, table, yaml, csv)\n"
)


def _html_body(payload: GmailPayload) -> str:
    if payload.get("mimeType") == "text/html":
        data = payload.get("body", {}).get("data", "")
        return _base64_url_decode_to_bytes(data).decode(errors="replace")
    for part in payload.get("parts", []):
        if html := _html_body(part):
            return html
    return ""


def _preview_message(message_id: str) -> dict[str, Any]:
    """The example message gws reads locally on a dry run."""
    return {
        "thread_id": f"thread-{message_id}",
        "message_id": f"{message_id}@example.com",
        "references": [],
        "from": {"name": None, "email": "sender@example.com"},
        "reply_to": None,
        "to": [{"name": None, "email": "you@example.com"}],
        "cc": None,
        "subject": "Original subject",
        "date": "Thu, 1 Jan 2026 00:00:00 +0000",
        "body_text": "Original message body",
        "body_html": "<p>Original message body</p>",
    }


async def read(
    accessor: GoogleApiAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    message_id = fl.as_str("id", "")
    preview = _preview_message(message_id) if fl.as_bool("dry_run") else None
    if fl.as_str("format", "text") == "json":
        message = preview or await get_message_processed(
            accessor.token_manager, message_id
        )
        return (json_text(message) + "\n").encode(), IOResult()
    if preview:
        headers = [
            {"name": "From", "value": preview["from"]["email"]},
            {"name": "To", "value": preview["to"][0]["email"]},
            {"name": "Subject", "value": preview["subject"]},
            {"name": "Date", "value": preview["date"]},
        ]
        body = preview["body_html" if fl.as_bool("html") else "body_text"]
    else:
        raw = await get_message_raw(accessor.token_manager, message_id)
        payload = raw.get("payload", {})
        headers = payload.get("headers", [])
        body = (
            _html_body(payload)
            if fl.as_bool("html")
            else _decode_body(payload)
        )
    lines = []
    if fl.as_bool("headers"):
        for name in ("From", "To", "Subject", "Date"):
            lines.append(f"{name}: {_extract_header(headers, name)}")
        lines.append("---")
    lines.append(body)
    return ("\n".join(lines) + "\n").encode(), IOResult(stderr=_TEXT_WARNING)
