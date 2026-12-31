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
import json
import re
import uuid
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import getaddresses
from html.parser import HTMLParser
from pathlib import PurePosixPath
from typing import Any

from mocks.errors import ToolRefusal

FORMATS = ("minimal", "metadata", "full")
ENVELOPE = (
    "from",
    "to",
    "cc",
    "bcc",
    "reply-to",
    "date",
    "subject",
    "list-id",
)
# The headers a message sets itself, which a caller's own cannot.
RESERVED = frozenset(
    {
        "from",
        "to",
        "cc",
        "bcc",
        "subject",
        "date",
        "message-id",
        "in-reply-to",
        "references",
        "delivered-to",
    }
)
SENT, DRAFT, INBOX, UNREAD = "SENT", "DRAFT", "INBOX", "UNREAD"
# The system labels the benchmark's server lists, as it names them.
SYSTEM = {
    "DRAFT": "Draft",
    "CATEGORY_FORUMS": "Forums",
    "IMPORTANT": "Important",
    "INBOX": "Inbox",
    "CATEGORY_PERSONAL": "Personal",
    "CATEGORY_PROMOTIONS": "Promotions",
    "SENT": "Sent",
    "CATEGORY_SOCIAL": "Social",
    "SPAM": "Spam",
    "STARRED": "Starred",
    "TRASH": "Trash",
    "UNREAD": "Unread",
    "CATEGORY_UPDATES": "Updates",
}
HIDDEN = frozenset({"DRAFT", "SPAM", "TRASH"})
SNIPPET = 200
FORWARDED = "---------- Forwarded message ---------"
SKIPPED = frozenset({"script", "style", "head", "title"})
BREAKS = frozenset(
    "p div br li tr h1 h2 h3 h4 h5 h6 blockquote table ul ol hr".split()
)

Row = Mapping[str, Any]


# An address with a name before its ``+tag``.
ADDRESS = re.compile(r"[^\s@+][^\s@]*@[^\s@]+")


class GmailError(ToolRefusal):
    """What Gmail refuses a call with, as the benchmark's server answers it.

    Args:
        code (int): the HTTP status Gmail's API gives it.
        message (str): why.
    """

    def __init__(self, code: int, message: str) -> None:
        super().__init__(
            json.dumps({"error": {"code": code, "message": message}})
        )
        self.code = code


@dataclass(frozen=True)
class File:
    """One file a message carries.

    Args:
        name (str): its name.
        kind (str): its MIME type.
        data (bytes): its bytes.
    """

    name: str
    kind: str
    data: bytes


def decoded(data: str) -> bytes:
    """The bytes of a Base64 text of either alphabet, padded or not.

    Args:
        data (str): the text.
    """
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def encoded(data: bytes) -> str:
    """Bytes as Gmail's API writes them.

    Args:
        data (bytes): the bytes.
    """
    return base64.urlsafe_b64encode(data).decode()


def header(mail: Row, name: str) -> str:
    """A message's header, empty for one it lacks.

    Args:
        mail (Row): the message, as Gmail's API answers it in full.
        name (str): the header, in any case.
    """
    return next(
        (
            h["value"]
            for h in mail["payload"]["headers"]
            if h["name"].lower() == name.lower()
        ),
        "",
    )


def addresses(*values: str) -> list[tuple[str, str]]:
    """The name and address of everyone some headers list.

    Args:
        *values (str): the headers' values.
    """
    # getaddresses drops the whole list when one of its values is empty.
    return [
        (name.strip(), email.strip())
        for value in values
        for name, email in getaddresses([value])
        if email
    ]


def reachable(*given: Iterable[str] | None) -> None:
    """Refuse a recipient that names no address, or something else beside
    one.

    Args:
        *given (Iterable[str] | None): the recipients a caller lists.
    """
    for one in (one for people in given for one in people or ()):
        found = addresses(one)
        if one.strip() and not (
            found and all(ADDRESS.fullmatch(e) for _, e in found)
        ):
            raise GmailError(400, f"Invalid recipient: {one!r}")


def untagged(address: str) -> str:
    """An address without its ``+tag``.

    Args:
        address (str): the address.
    """
    local, at, domain = address.rpartition("@")
    return f"{local.partition('+')[0]}{at}{domain}"


def box_key(address: str) -> str:
    """What every way to write one mailbox's address has in common, as
    Gmail compares two.

    Args:
        address (str): the address.
    """
    local, at, domain = untagged(address.lower()).rpartition("@")
    if domain == "gmail.com":
        local = local.replace(".", "")
    return f"{local}{at}{domain}"


def named(name: str, email: str) -> str:
    """An address with its name, as the benchmark's server writes a header.

    Args:
        name (str): the name, empty for none.
        email (str): the address.
    """
    quoted = name.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{quoted}" <{email}>' if name else email


def distinct(emails: Iterable[str]) -> list[str]:
    """Each address once, whatever its case, as it is first spelled.

    Args:
        emails (Iterable[str]): the addresses.
    """
    found: dict[str, str] = {}
    for email in emails:
        found.setdefault(email.lower(), email)
    return list(found.values())


def recipients(mail: Row) -> list[str]:
    """Everyone a message went to, once each.

    Args:
        mail (Row): the message.
    """
    lines = (header(mail, name) for name in ("To", "Cc", "Bcc"))
    return distinct(email for _, email in addresses(*lines))


def body_of(mail: Row) -> str:
    """A message's plain text.

    Args:
        mail (Row): the message.
    """
    part = mail["payload"]
    while part.get("parts"):
        part = part["parts"][0]
    return decoded(part["body"].get("data", "")).decode(errors="replace")


def files_of(mail: Row) -> list[dict]:
    """What a message says of its attachments.

    Args:
        mail (Row): the message.
    """
    return [
        {
            "attachmentId": part["body"]["attachmentId"],
            "filename": part["filename"],
            "mimeType": part["mimeType"],
            "size": part["body"]["size"],
        }
        for part in mail["payload"].get("parts", [])
        if part["body"].get("attachmentId")
    ]


def snippet(mail: Row) -> str:
    """The start of a message's text.

    Args:
        mail (Row): the message.
    """
    return " ".join(body_of(mail).split())[:SNIPPET]


def sent_at(mail: Row) -> datetime:
    """When a message was sent or came, to the second.

    Args:
        mail (Row): the message.
    """
    return datetime.fromtimestamp(int(mail["internalDate"]) // 1000, UTC)


def form(asked: str | None) -> str:
    """The format a caller asks a message in.

    Args:
        asked (str | None): the format, None for the whole message.
    """
    found = "full" if asked is None else asked.lower()
    if found not in FORMATS:
        listed = ", ".join(FORMATS)
        raise GmailError(400, f"format must be one of {listed}, got {asked!r}")
    return found


def message_row(
    mail: Row, asked: str = "full", wanted: list[str] | None = None
) -> dict:
    """A message as the benchmark's server answers it.

    Args:
        mail (Row): the message, as Gmail's API answers it in full.
        asked (str): the format.
        wanted (list[str] | None): the headers ``metadata`` keeps, ``*`` for
            all, None for the envelope's.
    """
    row = {
        "id": mail["id"],
        "threadId": mail["threadId"],
        "labelIds": sorted(mail.get("labelIds", [])),
        "snippet": snippet(mail),
        "internalDate": mail["internalDate"],
        "sizeEstimate": mail["sizeEstimate"],
    }
    if asked == "minimal":
        return row
    payload = mail["payload"]
    headers = [
        {**h, "name": "Message-ID"} if h["name"].lower() == "message-id" else h
        for h in payload["headers"]
    ]
    parts = payload.get("parts")
    top = {
        "partId": "" if parts else "0",
        "mimeType": payload["mimeType"],
        "filename": "",
        "headers": headers,
    }
    if asked == "metadata":
        keep = {name.lower() for name in wanted or ENVELOPE}
        if "*" not in keep:
            top["headers"] = [h for h in headers if h["name"].lower() in keep]
        return {
            **row,
            "payload": {**top, "body": {"size": payload["body"]["size"]}},
        }
    if not parts:
        return {**row, "payload": {**top, "body": padded(payload["body"])}}
    return {
        **row,
        "payload": {
            **top,
            "body": {"size": 0},
            "parts": [part_row(part) for part in parts],
        },
    }


def padded(body: Row) -> dict:
    """A part's body, its Base64 padded as the benchmark's server pads it.

    Args:
        body (Row): the body.
    """
    data = body.get("data")
    return {**body, "data": encoded(decoded(data))} if data else {**body}


def part_row(part: Row) -> dict:
    """One part of a message as the benchmark's server answers it.

    Args:
        part (Row): the part, as Gmail's API answers it.
    """
    held = {
        "name": "Content-Disposition",
        "value": f'attachment; filename="{part["filename"]}"',
    }
    return {
        **part,
        "headers": [held] if part["filename"] else [],
        "body": padded(part["body"]),
    }


def view(mail: Row) -> dict:
    """A message as one reads it: who, when and what, with no MIME tree.

    Args:
        mail (Row): the message.
    """

    def shown(name: str) -> list[str]:
        return [
            f"{n} <{e}>" if n else e for n, e in addresses(header(mail, name))
        ]

    return {
        "id": mail["id"],
        "threadId": mail["threadId"],
        "labelIds": sorted(mail.get("labelIds", [])),
        "date": sent_at(mail).isoformat(),
        "from": next(iter(shown("From")), ""),
        "to": shown("To"),
        "cc": shown("Cc"),
        "subject": header(mail, "Subject"),
        "body": body_of(mail),
        "attachments": files_of(mail),
    }


def status(mail: Row) -> dict:
    """What a change of a message's labels answers.

    Args:
        mail (Row): the message.
    """
    row = message_row(mail, "minimal")
    return {k: row[k] for k in ("id", "threadId", "labelIds", "snippet")}


def thread_row(thread: Row) -> dict:
    """What a list says of a conversation.

    Args:
        thread (Row): the conversation, its messages in full.
    """
    return {
        "id": thread["id"],
        "snippet": snippet(thread["messages"][-1]),
        "messageCount": len(thread["messages"]),
        "historyId": thread["historyId"],
    }


def thread_status(thread: Row) -> dict:
    """What a change of a conversation's labels answers.

    Args:
        thread (Row): the conversation, its messages in full.
    """
    row = thread_row(thread)
    del row["historyId"]
    held = (sorted(m.get("labelIds", [])) for m in thread["messages"])
    return {
        **row,
        "labelIds": list(dict.fromkeys(i for ids in held for i in ids)),
    }


def sent_row(mail: Row) -> dict:
    """What the list of someone's sent mail says of a message.

    Args:
        mail (Row): the message, as it was sent.
    """

    def people(field: str) -> list[dict]:
        return [
            {"email": e, **({"name": n} if n else {})}
            for n, e in addresses(header(mail, field))
        ]

    [(name, email)] = addresses(header(mail, "From"))
    return {
        "id": mail["id"],
        "threadId": mail["threadId"],
        "rfcMessageId": header(mail, "Message-ID"),
        "sentAt": sent_at(mail).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "from": {"email": email, "name": name or None},
        "to": people("To"),
        "cc": people("Cc"),
        "bcc": people("Bcc"),
        "subject": header(mail, "Subject"),
        "body": body_of(mail),
        "attachments": [
            {
                "filename": f["filename"],
                "mime_type": f["mimeType"],
                "size": f["size"],
            }
            for f in files_of(mail)
        ],
    }


class Text(HTMLParser):
    """The text one reads in an HTML body, a line for each block."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.held: list[str] = []
        self.skipping = 0

    def handle_starttag(self, tag: str, attrs: list) -> None:
        """Break the line at a block, and enter what shows no text."""
        if tag in SKIPPED:
            self.skipping += 1
        elif tag in BREAKS:
            self.held.append("\n")

    def handle_endtag(self, tag: str) -> None:
        """Break the line after a block, and leave what shows no text."""
        if tag in SKIPPED:
            self.skipping = max(0, self.skipping - 1)
        elif tag in BREAKS:
            self.held.append("\n")

    def handle_data(self, data: str) -> None:
        """Keep the text."""
        if not self.skipping:
            self.held.append(data)


def html_text(html: str) -> str:
    """The text of an HTML body.

    Args:
        html (str): the HTML.
    """
    parser = Text()
    parser.feed(html)
    parser.close()
    lines = [
        " ".join(line.split()) for line in "".join(parser.held).split("\n")
    ]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def attached(given: Iterable[Row] | None) -> list[File]:
    """The files a caller attaches.

    Args:
        given (Iterable[Row] | None): each one's ``filename``, ``mime_type``
            and ``data_b64``.
    """
    files: dict[str, File] = {}
    for one in given or ():
        name = PurePosixPath(str(one.get("filename") or "")).name
        if name in ("", ".", ".."):
            raise GmailError(400, "each attachment needs a filename")
        if name in files:
            raise GmailError(
                400,
                f"attachment {name!r} is listed twice; filenames must be "
                "unique",
            )
        text = (
            str(one.get("data_b64") or "")
            .strip()
            .translate(str.maketrans("-_", "+/"))
        )
        try:
            data = base64.b64decode(
                text + "=" * (-len(text) % 4), validate=True
            )
        except ValueError as exc:
            raise GmailError(
                400, f"attachment {name!r}: data_b64 is not base64url"
            ) from exc
        if not data:
            raise GmailError(400, f"attachment {name!r}: data_b64 is empty")
        kind = str(one.get("mime_type") or "application/octet-stream")
        files[name] = File(name, kind, data)
    return list(files.values())


def extra(given: Iterable[Row] | None) -> list[tuple[str, str]]:
    """The headers a caller adds to a message.

    Args:
        given (Iterable[Row] | None): each one's ``name`` and ``value``.
    """
    found = []
    for one in given or ():
        name = str(one.get("name") or "").strip()
        if not name:
            raise GmailError(
                400, "each header needs a non-empty name and a value"
            )
        if name.lower() in RESERVED:
            raise GmailError(
                400,
                f"header {name!r} is set by the message itself and cannot be "
                "overridden",
            )
        found.append((name, str(one.get("value") or "")))
    return found


def line(value: str) -> str:
    """A value on the one line a header has, so it starts no other header.

    Args:
        value (str): the value.
    """
    return " ".join(value.splitlines())


def written(data: bytes) -> str:
    """Bytes as a MIME part carries them.

    Args:
        data (bytes): the bytes.
    """
    return base64.encodebytes(data).decode().replace("\n", "\r\n")


def composed(
    headers: Iterable[tuple[str, str]], text: str, files: Iterable[File] = ()
) -> str:
    """A message as Gmail's API takes one to send.

    Args:
        headers (Iterable[tuple[str, str]]): its headers; an empty one is
            left out.
        text (str): its plain text.
        files (Iterable[File]): what it carries.
    """
    head = [f"{line(n)}: {line(v)}" for n, v in headers if v]
    plain = "\r\n".join(
        (
            'Content-Type: text/plain; charset="UTF-8"',
            "Content-Transfer-Encoding: base64",
            "",
            written(text.encode()),
        )
    )
    held = list(files)
    if not held:
        return encoded("\r\n".join((*head, plain)).encode())
    mark = f"part-{uuid.uuid4().hex}"
    parts = [plain]
    for file in held:
        # The mock reads a name up to its first quote or semicolon.
        name = re.sub(r'[";]', "_", line(file.name))
        parts.append(
            "\r\n".join(
                (
                    f"Content-Type: {line(file.kind)}",
                    f'Content-Disposition: attachment; filename="{name}"',
                    "Content-Transfer-Encoding: base64",
                    "",
                    written(file.data),
                )
            )
        )
    body = "".join(f"--{mark}\r\n{part}\r\n" for part in parts)
    top = (*head, f'Content-Type: multipart/mixed; boundary="{mark}"', "", "")
    return encoded(("\r\n".join(top) + f"{body}--{mark}--\r\n").encode())


def answering(subject: str) -> str:
    """The subject of a reply.

    Args:
        subject (str): the subject of what it answers.
    """
    if subject.lower().startswith("re:"):
        return subject
    return f"Re: {subject}".strip()


def forwarding(subject: str) -> str:
    """The subject of a forward.

    Args:
        subject (str): the subject of what it forwards.
    """
    if subject.lower().startswith("fwd:"):
        return subject
    return f"Fwd: {subject}".strip()


def joined(owner: str, thread_id: str | None) -> dict[str, str]:
    """The conversation a message joins, as Gmail's API takes it.

    Args:
        owner (str): whose mailbox it is in.
        thread_id (str | None): its ID, with or without the mailbox before
            it; None for a new one.
    """
    if not thread_id:
        return {}
    return {"threadId": thread_id.removeprefix(f"{owner}/")}


def follows(mail: Row) -> list[tuple[str, str]]:
    """The headers that say a message answers another.

    Args:
        mail (Row): the other message.
    """
    answered = header(mail, "Message-ID")
    before = header(mail, "References")
    return [
        ("In-Reply-To", answered),
        ("References", f"{before} {answered}".strip()),
    ]


def reply_to(mail: Row, owner: str, everyone: bool) -> tuple[list, list, list]:
    """Who a reply goes to, by To, Cc and Bcc: whoever wrote the message, or
    the people it went to when its reader wrote it.

    Args:
        mail (Row): the message.
        owner (str): who replies.
        everyone (bool): whether everyone it went to gets it too.
    """

    def others(*names: str) -> list[str]:
        listed = addresses(*(header(mail, name) for name in names))
        return [e for _, e in listed if e.lower() != owner.lower()]

    sender = others("From")
    to = (others("Reply-To") or sender) if sender else []
    if everyone:
        to = to + others("To")
    copied = distinct(others("Cc")) if everyone else []
    to = distinct(to or others("To") or others("Cc"))
    copied = [e for e in copied if e not in to]
    blind = [] if to else distinct(others("Bcc"))
    if not to and not blind:
        raise GmailError(400, "cannot determine a reply recipient")
    return to, copied, blind


def forwarded(mail: Row, note: str) -> str:
    """The text of a forward: a note, then the message under its headers.

    Args:
        mail (Row): the message.
        note (str): the note.
    """
    read = view(mail)
    quoted = [
        FORWARDED,
        f"From: {read['from']}",
        f"Date: {read['date']}",
        f"Subject: {read['subject']}",
        f"To: {', '.join(read['to'])}",
        *([f"Cc: {', '.join(read['cc'])}"] if read["cc"] else []),
    ]
    return "\n".join(
        [*([note, ""] if note else []), *quoted, "", read["body"]]
    )


def token_at(token: str | None) -> int:
    """How many rows come before the page a token names.

    Args:
        token (str | None): the token, None for the first page.
    """
    if token and not token.isdecimal():
        raise GmailError(
            400, "invalid page_token: not a cursor issued by a prior response"
        )
    return int(token) if token else 0


def label_row(label: Row, counts: Row, look: Row) -> dict:
    """A label as the benchmark's server answers it.

    Args:
        label (Row): the label, as Gmail's API answers it.
        counts (Row): how many messages and threads have it.
        look (Row): how it is shown, which the mock does not keep.
    """
    return {
        "id": label["id"],
        "name": SYSTEM.get(label["id"], label["name"]),
        "type": label["type"],
        "messageListVisibility": "show",
        "labelListVisibility": (
            "labelHide" if label["id"] in HIDDEN else "labelShow"
        ),
        **counts,
        **look,
    }


def mail_rows(data: Row) -> dict[str, list[dict]]:
    """The mock's rows of everyone's mailbox.

    Args:
        data (Row): the ``users`` and ``threads`` the benchmark publishes,
            and its attachments' bytes by path, under ``files``.
    """
    files = data.get("files", {})
    return {
        "gmailUsers": [
            {"email": u["emailAddress"]} for u in data.get("users", [])
        ],
        "messages": [
            {
                "id": m["id"],
                "threadId": m["threadId"],
                "internalDate": int(m["internalDate"]),
                "bodyText": m["body"]["text"] or html_text(m["body"]["html"]),
                "mailbox": m["user_email"],
                "headers": m["headers"],
                "labels": [{"labelId": label} for label in m["labelIds"]],
                "attachments": [
                    {
                        "attachmentId": f["attachment_id"],
                        "filename": f["filename"],
                        "mimeType": f["content_type"],
                        "data": base64.b64encode(
                            files[f["rel_path"]]
                        ).decode(),
                    }
                    for f in m["attachments"]
                ],
            }
            for thread in data.get("threads", [])
            for m in thread["messages"]
        ],
    }
