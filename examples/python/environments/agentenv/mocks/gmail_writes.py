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
import binascii
import email
import re
from collections.abc import Callable
from email.errors import MessageError
from email.header import decode_header, make_header
from email.message import EmailMessage
from email.policy import default
from email.utils import parseaddr
from functools import partial
from typing import Any

from mocks.errors import Refused
from mocks.gmail_wire import RESERVED, line, named
from mocks.google_writes import GoogleWrites, Handler, Row, Write, bad, known

BOX = r"/gmail/v1/users/(?P<user>[^/]+)"
ID = r"(?P<id>[^/]+)"
# One address of a header's list, whose quoted name may hold a comma.
MAILBOX = re.compile(r'(?:"(?:\\.|[^"\\])*"|[^,"])+')
MESSAGE = ("id", "threadId", "labelIds")
LABEL = (
    "id",
    "name",
    "type",
    "messageListVisibility",
    "labelListVisibility",
    "color",
)
CHANGES = {
    "addLabelIds": "add_label_ids",
    "removeLabelIds": "remove_label_ids",
}
Shape = Callable[[Row], Row | None]


class GmailWrites(GoogleWrites):
    """The ``gws`` CLI's writes to Gmail (``GoogleWrites``). Each email is
    taken apart into the arguments ``gmail_send_message`` builds it from."""

    def routes(self) -> list[tuple[str, str, Handler]]:
        """Each write there is a tool for: its method, its path and what
        makes it."""
        fields = {
            "name": "name",
            "messageListVisibility": "message_list_visibility",
            "labelListVisibility": "label_list_visibility",
        }
        message, thread, draft, label = (
            f"{BOX}/{kind}"
            for kind in ("messages", "threads", "drafts", "labels")
        )
        change = partial(self.changed, "gmail_modify_message_labels")
        many = partial(self.changed, "gmail_batch_modify_message_labels")
        return [
            ("POST", f"{message}/send", self.sent),
            ("POST", draft, self.drafted),
            ("PUT", f"{draft}/{ID}", self.redrafted),
            (
                "POST",
                f"{draft}/send",
                partial(
                    self.changed,
                    "gmail_send_draft",
                    "",
                    {"id": "draft_id"},
                    message_row,
                ),
            ),
            (
                "DELETE",
                f"{draft}/{ID}",
                partial(
                    self.changed, "gmail_delete_draft", "draft_id", {}, nothing
                ),
            ),
            (
                "POST",
                f"{message}/batchModify",
                partial(many, "", {"ids": "message_ids", **CHANGES}, nothing),
            ),
            (
                "POST",
                f"{message}/{ID}/modify",
                partial(change, "message_id", CHANGES, message_row),
            ),
            *(
                (
                    "POST",
                    f"{message}/{ID}/{verb}",
                    partial(
                        self.changed,
                        f"gmail_{verb}_message",
                        "message_id",
                        {},
                        message_row,
                    ),
                )
                for verb in ("trash", "untrash")
            ),
            *(
                (
                    "POST",
                    f"{thread}/{ID}/{verb}",
                    partial(self.thread, tool, fields_of),
                )
                for verb, tool, fields_of in (
                    ("modify", "gmail_modify_thread_labels", CHANGES),
                    ("trash", "gmail_trash_thread", {}),
                    ("untrash", "gmail_untrash_thread", {}),
                )
            ),
            (
                "POST",
                label,
                partial(
                    self.changed, "gmail_create_label", "", fields, label_row
                ),
            ),
            (
                "PATCH",
                f"{label}/{ID}",
                partial(
                    self.changed,
                    "gmail_update_label",
                    "label_id",
                    fields,
                    label_row,
                ),
            ),
            (
                "DELETE",
                f"{label}/{ID}",
                partial(
                    self.changed, "gmail_delete_label", "label_id", {}, nothing
                ),
            ),
        ]

    async def made(self, write: Write, tool: str, args: Row) -> Row:
        """What a tool answers, asked for the mailbox the path names.

        Args:
            write (Write): the write.
            tool (str): the tool.
            args (Row): its arguments.
        """
        known(write.query)
        box = write.parts["user"]
        mine = {} if box == "me" else {"user_email": box}
        return await self.call(write.user, tool, {**args, **mine})

    async def changed(
        self,
        tool: str,
        named: str,
        fields: dict[str, str],
        shape: Shape,
        write: Write,
    ) -> Row | None:
        """Make a write whose body is its tool's arguments by other names.

        Args:
            tool (str): the tool.
            named (str): the argument the ID in the path is, empty for none.
            fields (dict[str, str]): the argument each field of the body is.
            shape (Shape): the tool's answer as the API gives it.
            write (Write): the write.
        """
        body = write.sent()
        # A label's colour is two arguments.
        colours = {
            "textColor": "text_color",
            "backgroundColor": "background_color",
        }
        colour = body.pop("color", {}) if "name" in fields else {}
        args = {
            **{fields[k]: v for k, v in known(body, *fields).items()},
            **{colours[k]: v for k, v in known(colour, *colours).items()},
        }
        if named:
            args[named] = write.parts["id"]
        return shape(await self.made(write, tool, args))

    async def thread(
        self, tool: str, fields: dict[str, str], write: Write
    ) -> Row:
        """Change a conversation.

        Args:
            tool (str): the tool.
            fields (dict[str, str]): the argument each field of the body is.
            write (Write): the write.
        """
        made = await self.changed(tool, "thread_id", fields, dict, write)
        at = write.path.rpartition("/")[0]
        return await self.shown(write.user, f"{at}?format=minimal", made)

    async def sent(self, write: Write) -> Row:
        """Send an email.

        Args:
            write (Write): the write.
        """
        args = letter(write.sent())
        return message_row(await self.made(write, "gmail_send_message", args))

    async def drafted(self, write: Write) -> Row:
        """Save an email as a draft.

        Args:
            write (Write): the write.
        """
        args = letter(known(write.sent(), "message").get("message", {}))
        return draft_row(await self.made(write, "gmail_create_draft", args))

    async def redrafted(self, write: Write) -> Row:
        """Put another email in a draft's place. It stays in the draft's
        conversation, which is all the tool can do.

        Args:
            write (Write): the write.

        Raises:
            Refused: it names another conversation, or there is no such
                draft.
        """
        body = known(write.sent(), "id", "message")
        args = letter(body.get("message", {}))
        asked = args.pop("thread_id", None)
        if asked:
            held = await self.read(write.user, f"{write.path}?format=minimal")
            if held.status_code == 404:
                raise Refused(404, held.text)
            held.raise_for_status()
            if held.json()["message"]["threadId"] != asked:
                raise bad("a draft can't move to another conversation")
        args["draft_id"] = write.parts["id"]
        return draft_row(await self.made(write, "gmail_update_draft", args))


def nothing(row: Row) -> None:
    """The answer of a write Gmail answers with nothing.

    Args:
        row (Row): the tool's answer.
    """


def message_row(row: Row) -> Row:
    """A message as Gmail answers a write of it.

    Args:
        row (Row): the tool's answer.
    """
    return {k: row[k] for k in MESSAGE if k in row}


def draft_row(row: Row) -> Row:
    """A draft as Gmail answers a write of it.

    Args:
        row (Row): the tool's answer.
    """
    return {"id": row["id"], "message": message_row(row["message"])}


def label_row(row: Row) -> Row:
    """A label as Gmail answers a write of it.

    Args:
        row (Row): the tool's answer.
    """
    return {k: row[k] for k in LABEL if k in row}


def letter(message: Row) -> Row:
    """An email as ``gmail_send_message``'s arguments. What the sent message
    sets itself (who it is from, when, what it answers) is left to it.

    Args:
        message (Row): the message, as Gmail's API takes one.

    Raises:
        Refused: it holds no email, or what no argument is for.
    """
    raw = known(message, "raw", "threadId").get("raw")
    if not isinstance(raw, str) or not raw:
        raise bad("'raw' is required")
    try:
        data = base64.b64decode(
            raw + "=" * (-len(raw) % 4), altchars=b"-_", validate=True
        )
    except (binascii.Error, ValueError) as exc:
        raise bad(f"'raw' is no base64url: {exc}") from exc
    mail = email.message_from_bytes(data, policy=default)
    try:
        # Split as written: Python's own reading of a list drops what it can't
        # read, where the tool refuses it.
        args: dict[str, Any] = {
            name: [
                recipient(one.strip())
                for header, value in mail.raw_items()
                if header.lower() == name
                for one in MAILBOX.findall(line(value))
                if one.strip()
            ]
            for name in ("to", "cc", "bcc")
        }
        args["body"] = text(mail, "plain")
        args["html_body"] = text(mail, "html")
    except (LookupError, ValueError, MessageError) as exc:
        raise bad(f"'raw' can't be read: {exc}") from exc
    args["subject"] = str(mail.get("subject", ""))
    read = [mail.get_body((kind,)) for kind in ("plain", "html")]
    args["attachments"] = [
        attachment(part, n) for n, part in enumerate(files(mail, read), 1)
    ]
    args["headers"] = [
        {"name": name, "value": str(value)}
        for name, value in mail.items()
        if name.lower() not in {*RESERVED, "mime-version"}
        and not name.lower().startswith("content-")
    ]
    if message.get("threadId"):
        args["thread_id"] = message["threadId"]
    return args


def files(part: EmailMessage, read: list[EmailMessage | None]) -> list:
    """Every part of an email that is not its text, in order.

    Args:
        part (EmailMessage): the email, or a part that holds others.
        read (list[EmailMessage | None]): the parts kept as its text.
    """
    if part.get_content_maintype() == "multipart":
        return [f for held in part.iter_parts() for f in files(held, read)]
    return [] if any(part is one for one in read) else [part]


def recipient(written: str) -> str:
    """One address of a header, its name decoded: the tool quotes names, and
    no reader decodes a quoted one.

    Args:
        written (str): the address as the header has it.
    """
    if "=?" not in written:
        return written
    name, address = parseaddr(written)
    if not address:
        return written
    return named(str(make_header(decode_header(name))), address)


def text(mail: EmailMessage, kind: str) -> str:
    """An email's body of one kind, empty for none.

    Args:
        mail (EmailMessage): the email.
        kind (str): "plain" or "html".
    """
    part = mail.get_body((kind,))
    return part.get_content().replace("\r\n", "\n") if part else ""


def attachment(part: EmailMessage, number: int) -> Row:
    """A file of an email as the tool takes one.

    Args:
        part (EmailMessage): its part.
        number (int): which of the email's files it is, for one with no name.
    """
    # A delivery report is several messages in one part.
    data = (
        part.as_bytes().partition(b"\n\n")[2]
        if part.get_content_maintype() == "message"
        else part.get_payload(decode=True)
    )
    return {
        "filename": part.get_filename() or f"attachment-{number}",
        "mime_type": part.get_content_type(),
        "data_b64": base64.b64encode(data or b"").decode(),
    }
