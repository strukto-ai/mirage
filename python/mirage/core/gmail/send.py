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
import re
from dataclasses import dataclass, replace
from email.mime.base import MIMEBase
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.policy import SMTP
from typing import Any

from mirage.core.gmail.messages import (
    GmailPayload,
    _base64_url_decode_to_bytes,
    _extract_header,
    _parse_address,
    get_attachment,
    get_message_raw,
    process_message,
)
from mirage.core.google.client import (
    TokenManager,
    gmail_base,
    google_get,
    google_post,
)
from mirage.shell.bytes import lossy_text
from mirage.utils.filetype import mime_type_for


@dataclass(frozen=True)
class Attachment:
    """One file a message carries."""

    filename: str
    mime_type: str
    data: bytes


@dataclass(frozen=True)
class Extras:
    """What a message carries beyond its body: more recipients, as
    comma-separated addresses, and files."""

    to: str = ""
    cc: str = ""
    bcc: str = ""
    attachments: tuple[Attachment, ...] = ()


NO_EXTRAS = Extras()

# One address of a header's list, whose quoted name may hold a comma.
MAILBOX = re.compile(r'(?:"(?:\\.|[^"\\])*"|[^,"])+')


def _attachment_part(attachment: Attachment) -> MIMEBase:
    name = lossy_text(attachment.filename)
    mime_type = attachment.mime_type or mime_type_for(name)
    maintype, _, subtype = mime_type.partition("/")
    part = MIMEBase(maintype, subtype)
    part.set_payload(base64.encodebytes(attachment.data).decode("ascii"))
    part["Content-Transfer-Encoding"] = "base64"
    part.add_header(
        "Content-Disposition",
        "attachment",
        filename=name if name.isascii() else ("utf-8", "", name),
    )
    return part


def _joined(*values: str) -> str:
    return ", ".join(value for value in values if value)


def _build_mime(
    headers: dict[str, str], body: str, extras: Extras = NO_EXTRAS
) -> bytes:
    mime: MIMEBase = MIMEText(body, policy=SMTP)
    if extras.attachments:
        text = mime
        mime = MIMEMultipart(policy=SMTP)
        mime.attach(text)
        for attachment in extras.attachments:
            mime.attach(_attachment_part(attachment))
    recipients = {
        "To": _joined(headers.get("To", ""), extras.to),
        "Cc": _joined(headers.get("Cc", ""), extras.cc),
        "Bcc": extras.bcc,
    }
    for name, value in {**headers, **recipients}.items():
        if value:
            mime[name] = value
    return mime.as_bytes()


def _base64_url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


async def send_message(
    token_manager: TokenManager,
    to: str,
    subject: str,
    body: str,
    extras: Extras = NO_EXTRAS,
) -> dict[str, Any]:
    """Send a new email.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        to (str): recipient email address.
        subject (str): email subject.
        body (str): plain-text email body.
        extras (Extras): more recipients and files.

    Returns:
        dict: API response with sent message metadata.
    """
    raw = _base64_url_encode(
        _build_mime({"To": to, "Subject": subject}, body, extras)
    )
    url = f"{gmail_base(token_manager)}/users/me/messages/send"
    return await google_post(token_manager, url, {"raw": raw})


def _mailboxes(value: str) -> list[str]:
    found = (mailbox.strip() for mailbox in MAILBOX.findall(value))
    return [mailbox for mailbox in found if mailbox]


def _email(mailbox: str) -> str:
    return _parse_address(mailbox)["email"].lower()


def _reply_recipients(
    headers: list[dict[str, str]], extras: Extras, own: str | None
) -> dict[str, str]:
    """The To, Cc and Bcc of a reply, each address in the first that has it.

    Args:
        headers (list[dict]): the headers of the message answered.
        extras (Extras): the recipients the caller adds.
        own (str | None): the account's address when everyone is answered,
            who it is left out of; None to answer the sender alone.
    """
    sender = _extract_header(headers, "From")
    to = _extract_header(headers, "Reply-To") or sender
    cc = ""
    if own is not None:
        received = _extract_header(headers, "To")
        copied = _extract_header(headers, "Cc")
        answers_itself = _email(sender) == own
        to = received if answers_itself else to
        cc = copied if answers_itself else _joined(received, copied)
    fields = {
        "To": [m for m in _mailboxes(to) if _email(m) != own]
        + _mailboxes(extras.to),
        "Cc": [
            m for m in _mailboxes(_joined(cc, extras.cc)) if _email(m) != own
        ],
        "Bcc": _mailboxes(extras.bcc),
    }
    seen: set[str] = set()
    kept: dict[str, str] = {}
    for name, found in fields.items():
        new: list[str] = []
        for mailbox in found:
            if _email(mailbox) not in seen:
                seen.add(_email(mailbox))
                new.append(mailbox)
        kept[name] = ", ".join(new)
    if not kept["To"]:
        raise ValueError(
            "No To recipient remains after exclusions and --to additions"
        )
    return kept


async def _reply(
    token_manager: TokenManager,
    message_id: str,
    body: str,
    extras: Extras,
    own: str | None,
) -> dict[str, Any]:
    raw_msg = await get_message_raw(token_manager, message_id)
    headers = raw_msg.get("payload", {}).get("headers", [])
    recipients = _reply_recipients(headers, extras, own)
    subject = _extract_header(headers, "Subject")
    if not subject.lower().startswith("re:"):
        subject = f"Re: {subject}"
    thread_id = raw_msg.get("threadId", "")
    msg_id_header = _extract_header(headers, "Message-ID")

    mime_headers = {
        "To": recipients["To"],
        "Cc": recipients["Cc"],
        "Subject": subject,
    }
    if msg_id_header:
        mime_headers["In-Reply-To"] = msg_id_header
        mime_headers["References"] = msg_id_header

    rest = replace(extras, to="", cc="", bcc=recipients["Bcc"])
    raw = _base64_url_encode(_build_mime(mime_headers, body, rest))
    payload: dict[str, Any] = {"raw": raw}
    if thread_id:
        payload["threadId"] = thread_id
    url = f"{gmail_base(token_manager)}/users/me/messages/send"
    return await google_post(token_manager, url, payload)


async def reply_message(
    token_manager: TokenManager,
    message_id: str,
    body: str,
    extras: Extras = NO_EXTRAS,
) -> dict[str, Any]:
    """Reply to a message (preserves threading).

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        message_id (str): ID of the message to reply to.
        body (str): plain-text reply body.
        extras (Extras): more recipients and files.

    Returns:
        dict: API response with sent message metadata.
    """
    return await _reply(token_manager, message_id, body, extras, None)


async def reply_all_message(
    token_manager: TokenManager,
    message_id: str,
    body: str,
    extras: Extras = NO_EXTRAS,
) -> dict[str, Any]:
    """Reply to everyone on a message but the account itself.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        message_id (str): ID of the message to reply to.
        body (str): plain-text reply body.
        extras (Extras): more recipients and files.

    Returns:
        dict: API response with sent message metadata.
    """
    url = f"{gmail_base(token_manager)}/users/me/profile"
    profile = await google_get(token_manager, url)
    own = str(profile["emailAddress"]).lower()
    return await _reply(token_manager, message_id, body, extras, own)


def _inline_files(payload: GmailPayload) -> list[Attachment]:
    """The files whose bytes came with the message, so have no ID.

    Args:
        payload (GmailPayload): the message, or one part of it.
    """
    found: list[Attachment] = []
    for part in payload.get("parts", []):
        name, body = part.get("filename"), part.get("body", {})
        if not name:
            found += _inline_files(part)
        elif body.get("data") and not body.get("attachmentId"):
            data = _base64_url_decode_to_bytes(body["data"])
            found.append(Attachment(name, part.get("mimeType", ""), data))
    return found


async def forward_message(
    token_manager: TokenManager,
    message_id: str,
    to: str,
    body: str = "",
    extras: Extras = NO_EXTRAS,
) -> dict[str, Any]:
    """Forward a message with the files it carries.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        message_id (str): ID of the message to forward.
        to (str): recipient email address.
        body (str): a note above the forwarded message.
        extras (Extras): more recipients and files.

    Returns:
        dict: API response with sent message metadata.
    """
    raw = await get_message_raw(token_manager, message_id)
    processed = process_message(raw)
    subject = processed.get("subject", "")
    if not subject.lower().startswith("fwd:"):
        subject = f"Fwd: {subject}"
    note = f"{body}\n\n" if body else ""
    fwd_body = (
        f"{note}---------- Forwarded message ----------\n"
        f"From: {processed['from'].get('email', '')}\n"
        f"Date: {processed.get('date', '')}\n"
        f"Subject: {processed.get('subject', '')}\n\n"
        f"{processed.get('body_text', '')}"
    )
    carried = [
        Attachment(
            found["filename"],
            found["mime_type"],
            await get_attachment(
                token_manager,
                message_id,
                found["id"],
                found["size"],
            ),
        )
        for found in processed["attachments"]
    ]
    carried += _inline_files(raw.get("payload", {}))
    return await send_message(
        token_manager,
        to,
        subject,
        fwd_body,
        replace(extras, attachments=(*carried, *extras.attachments)),
    )
