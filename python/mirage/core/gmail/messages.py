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
import quopri
import re
from typing import Any, NotRequired, TypedDict, cast

from mirage.core.api.client import AskFn
from mirage.core.google.client import (
    TokenManager,
    gmail_base,
    google_get,
    google_request,
)
from mirage.core.render.json import compact_json_bytes

QUOTED = re.compile(r'"(?:\\.|[^"\\])*"')


class GmailBody(TypedDict, total=False):
    data: str
    size: int
    attachmentId: str


class GmailPayload(TypedDict, total=False):
    mimeType: str
    body: GmailBody
    headers: list[dict[str, str]]
    filename: str
    parts: list["GmailPayload"]


class GmailMessageRaw(TypedDict, total=False):
    id: str
    threadId: str
    internalDate: str
    labelIds: list[str]
    snippet: str
    sizeEstimate: int
    payload: GmailPayload


class GmailMessageStub(TypedDict):
    id: str
    threadId: NotRequired[str]


async def list_message_page(
    token_manager: TokenManager,
    label_id: str | None = None,
    query: str | None = None,
    max_results: int = 50,
    ask: AskFn | None = None,
) -> tuple[list[GmailMessageStub], str | None]:
    """One page of message stubs for a label or query, and the next page's token.

    Gmail may return fewer than ``max_results`` stubs and still name a
    next page.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        label_id (str | None): Gmail label ID to filter by.
        query (str | None): Gmail search query.
        max_results (int): maximum number of results.
        ask (AskFn | None): asks for a mount's running command, once a
            question; None sends every time.

    Returns:
        tuple[list[dict], str | None]: stubs with "id" and "threadId", and
            the next page's token, or None on the last page.
    """
    params: dict[str, Any] = {"maxResults": max_results}
    if label_id:
        params["labelIds"] = label_id
    if query:
        params["q"] = query
    url = f"{gmail_base(token_manager)}/users/me/messages"
    data = await google_get(token_manager, url, params, ask)
    return data.get("messages", []), data.get("nextPageToken")


async def list_messages(
    token_manager: TokenManager,
    label_id: str | None = None,
    query: str | None = None,
    max_results: int = 50,
    ask: AskFn | None = None,
) -> list[GmailMessageStub]:
    """List message IDs for a label or query.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        label_id (str | None): Gmail label ID to filter by.
        query (str | None): Gmail search query.
        max_results (int): maximum number of results.
        ask (AskFn | None): asks for a mount's running command, once a
            question; None sends every time.

    Returns:
        list[dict]: list of message stubs with "id" and "threadId".
    """
    stubs, _ = await list_message_page(
        token_manager, label_id, query, max_results, ask
    )
    return stubs[:max_results]


async def get_message_raw(
    token_manager: TokenManager,
    message_id: str,
    ask: AskFn | None = None,
) -> GmailMessageRaw:
    """Get raw message JSON from API.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        message_id (str): Gmail message ID.
        ask (AskFn | None): asks for a mount's running command, once a
            question; None sends every time.

    Returns:
        dict: full message resource.
    """
    url = (
        f"{gmail_base(token_manager)}/users/me/messages"
        f"/{message_id}?format=full"
    )
    return cast(GmailMessageRaw, await google_get(token_manager, url, ask=ask))


def _base64_url_decode_to_bytes(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def _decode_body(payload: GmailPayload, mime_type: str = "text/plain") -> str:
    """Find the first body of this type outside any attached MIME subtree."""
    body = payload.get("body", {})
    if payload.get("filename") or body.get("attachmentId"):
        return ""
    disposition = _extract_header(
        payload.get("headers", []), "Content-Disposition"
    )
    if disposition.partition(";")[0].strip().lower() == "attachment":
        return ""
    data = body.get("data")
    if payload.get("mimeType") == mime_type and data:
        return _base64_url_decode_to_bytes(data).decode(
            "utf-8", errors="replace"
        )
    for part in payload.get("parts", []):
        text = _decode_body(part, mime_type)
        if text:
            return text
    return ""


def _decoded_subject(value: str) -> str:
    """Decode RFC 2047 words for display, preserving unrecognized text."""
    end = -1

    def word(match: re.Match[str]) -> str:
        nonlocal end
        space, charset, encoding, payload = match.groups()
        if not payload.isascii() or (
            encoding.lower() == "q"
            and re.search(r"=(?![0-9a-fA-F]{2})", payload)
        ):
            return match[0]
        try:
            data = (
                base64.b64decode(payload, validate=True)
                if encoding.lower() == "b"
                else quopri.decodestring(payload.replace("_", " "))
            )
            decoded = data.decode(charset)
            # Some Python codecs can return text the UTF-8 listing cannot store.
            decoded.encode("utf-8")
        except (ValueError, LookupError):
            return match[0]
        if any(ch in decoded for ch in "\r\n\0"):
            return match[0]
        prefix = "" if end == match.start() else space
        end = match.end()
        return prefix + decoded

    return re.sub(
        r"([ \t\r\n]*)=\?([^?\s]+)\?([bq])\?([^?\s]+)\?=",
        word,
        value,
        flags=re.I,
    )


def _extract_header(headers: list[dict[str, str]], name: str) -> str:
    for h in headers:
        if h.get("name", "").lower() == name.lower():
            value = h.get("value", "")
            return (
                _decoded_subject(value)
                if name.lower() == "subject" and "=?" in value
                else value
            )
    return ""


def _parse_address(raw: str) -> dict[str, str]:
    bare = QUOTED.sub(lambda quoted: " " * len(quoted[0]), raw)
    start, end = bare.find("<"), bare.find(">")
    if -1 < start < end:
        name = raw[:start].strip().strip('"')
        return {"name": name, "email": raw[start + 1 : end].strip()}
    return {"name": "", "email": raw.strip()}


def _parse_address_list(raw: str) -> list[dict[str, str]]:
    if not raw:
        return []
    return [_parse_address(a.strip()) for a in raw.split(",")]


async def get_attachment(
    token_manager: TokenManager,
    message_id: str,
    attachment_id: str,
    size: int,
) -> bytes:
    """Fetch and decode an attachment.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        message_id (str): Gmail message ID.
        attachment_id (str): Gmail attachment ID.
        size (int): decoded attachment size, used to bound its base64 JSON.

    Returns:
        bytes: decoded attachment content.
    """
    url = (
        f"{gmail_base(token_manager)}/users/me/messages"
        f"/{message_id}/attachments/{attachment_id}"
    )
    data = await google_request(
        token_manager, "GET", url, max_body_bytes=(size * 4 + 2) // 3 + 1024
    )
    raw = data.get("data", "")
    return _base64_url_decode_to_bytes(raw)


def _extract_attachments(payload: GmailPayload) -> list[dict[str, Any]]:
    """Extract attachment metadata from message payload.

    Args:
        payload (dict): message payload from Gmail API.

    Returns:
        list[dict]: attachment info dicts.
    """
    attachments = []
    for part in payload.get("parts", []):
        filename = part.get("filename", "")
        body = part.get("body", {})
        attachment_id = body.get("attachmentId", "")
        if filename and attachment_id:
            attachments.append(
                {
                    "filename": filename,
                    "attachment_id": attachment_id,
                    "size": body.get("size", 0),
                    "mime_type": part.get("mimeType", ""),
                }
            )
        attachments += _extract_attachments(part)
    return attachments


async def get_message_processed(
    token_manager: TokenManager,
    message_id: str,
) -> dict[str, Any]:
    """Get message as processed dict with decoded body.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        message_id (str): Gmail message ID.

    Returns:
        dict: processed message with decoded body text.
    """
    raw = await get_message_raw(token_manager, message_id)
    return process_message(raw)


def message_json_bytes(raw: GmailMessageRaw) -> bytes:
    """Render a raw message as its .gmail.json byte content.

    The single renderer behind both read and the readdir-time size, so
    stat().size == len(read()) by construction.

    Args:
        raw (dict): full message from messages.get format=full.

    Returns:
        bytes: compact JSON encoding of the processed message.
    """
    return compact_json_bytes(process_message(raw))


def process_message(raw: GmailMessageRaw) -> dict[str, Any]:
    """Shape a raw messages.get payload into the rendered message dict.

    Args:
        raw (dict): full message from messages.get format=full.

    Returns:
        dict: processed message with decoded body text.
    """
    headers = raw.get("payload", {}).get("headers", [])
    body_text = _decode_body(raw.get("payload", {}))
    raw_atts = _extract_attachments(raw.get("payload", {}))
    attachments = [
        {
            "id": a["attachment_id"],
            "filename": a["filename"],
            "path": f"attachments/{a['attachment_id']}_{a['filename']}",
            "mime_type": a.get("mime_type", ""),
            "size": a["size"],
        }
        for a in raw_atts
    ]
    return {
        "id": raw.get("id", ""),
        "thread_id": raw.get("threadId", ""),
        "from": _parse_address(_extract_header(headers, "From")),
        "to": _parse_address_list(_extract_header(headers, "To")),
        "cc": _parse_address_list(_extract_header(headers, "Cc")),
        "subject": _extract_header(headers, "Subject"),
        "date": _extract_header(headers, "Date"),
        "body_text": body_text,
        "snippet": raw.get("snippet", ""),
        "labels": raw.get("labelIds", []),
        "attachments": attachments,
    }
