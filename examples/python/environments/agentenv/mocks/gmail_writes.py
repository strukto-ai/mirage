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
import logging
import re
from collections.abc import Awaitable, Callable
from email.errors import MessageError
from email.header import decode_header, make_header
from email.message import EmailMessage
from email.policy import default
from email.utils import mktime_tz, parseaddr, parsedate_tz
from functools import partial
from typing import Any
from urllib.parse import quote

import httpx
from mocks.errors import Refused
from mocks.gateway import CallTool
from mocks.gmail_wire import (
    RESERVED,
    GmailError,
    answering,
    body_of,
    box_key,
    decoded,
    files_of,
    forwarding,
    header,
    line,
    named,
    reply_to,
)
from mocks.google_writes import GoogleWrites, Handler, Row, Write, bad, known

logger = logging.getLogger(__name__)

BOX = r"/gmail/v1/users/(?P<user>[^/]+)"
ID = r"(?P<id>[^/]+)"
# One address of a header's list, whose quoted name may hold a comma.
MAILBOX = re.compile(r'(?:"(?:\\.|[^"\\])*"|[^,"])+')
# What the CLI writes above a message it forwards.
HEADING = re.compile(r"-{10} Forwarded message -{10}\nFrom: .*\nDate: (.*)\n")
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
# Each email being sent as a reply or a forward, as ``letter`` gives it, by
# its sender's ``box_key``, the message it is of, the text of its own and the
# reply's ``reply_all``, None for a forward: two of one key go to the same
# people and say the same.
Typed = dict[tuple[str, str, str, bool | None], Row]


class GmailWrites(GoogleWrites):
    """The ``gws`` CLI's writes to Gmail (``GoogleWrites``). Each email is
    taken apart into the arguments of the tool that builds it again:
    ``gmail_reply_to_message`` for a reply, ``gmail_forward_message`` for a
    forward, and ``gmail_send_message`` for any other and for one the first
    two would change.

    Args:
        admit (Callable[[str], Awaitable[None]]): lets a person in, raising
            ``ToolRefusal`` for someone with no account.
        call (CallTool): the gateway's tools.
        mock (httpx.AsyncClient): the mock.
        typed (Typed): where the tools find a reply or a forward as the
            CLI wrote it.
    """

    def __init__(
        self,
        admit: Callable[[str], Awaitable[None]],
        call: CallTool,
        mock: httpx.AsyncClient,
        typed: Typed,
    ) -> None:
        super().__init__(admit, call, mock)
        self.typed = typed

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
        body = write.sent()
        mail = letter(body)
        answered = opened(body).get("In-Reply-To")
        found = await self.reply(write, mail, answered) or await self.forward(
            write, mail
        )
        if found is None:
            made = await self.made(write, "gmail_send_message", mail)
            return message_row(made)
        tool, args = found
        # The tool has no argument for how the names and the quote are put.
        at = (
            box_key(write.user),
            args["message_id"],
            args["body"],
            args.get("reply_all"),
        )
        self.typed[at] = mail
        try:
            return message_row(await self.made(write, tool, args))
        finally:
            self.typed.pop(at, None)

    async def held(self, write: Write, path: str) -> Row:
        """What the sender's mailbox answers a read, empty for what they
        can't see: the tool is the one to refuse that.

        Args:
            write (Write): the write.
            path (str): what is read, in the mailbox.
        """
        box = write.path.removesuffix("messages/send")
        answer = await self.read(write.user, f"{box}{path}")
        if answer.is_client_error:
            return {}
        answer.raise_for_status()
        return answer.json()

    async def reply(
        self, write: Write, args: Row, answered: str | None
    ) -> tuple[str, Row] | None:
        """The call that makes an email as a reply, None when it is none or
        the tool would write to others or under another subject.

        Args:
            write (Write): the write.
            args (Row): the email, as ``letter`` gives it.
            answered (str | None): the ``Message-ID`` it answers.
        """
        if not answered or "thread_id" not in args or args["headers"]:
            return None
        at = f"threads/{quote(args['thread_id'], safe='')}"
        thread = (await self.held(write, at)).get("messages", [])
        mail = next(
            (m for m in thread if header(m, "Message-ID") == answered), None
        )
        if mail is None or args["subject"].strip() != answering(
            header(mail, "Subject")
        ):
            return None
        sent = emails([*args["to"], *args["cc"]]), emails(args["bcc"])
        for everyone in (False, True):
            try:
                to, cc, bcc = reply_to(mail, write.user, everyone)
            except GmailError as exc:
                # The tool answers no note to oneself, and the CLI does.
                logger.debug("%s is no reply of the tool's (%s)", at, exc)
                return None
            if sent == (emails([*to, *cc]), emails(bcc)):
                return "gmail_reply_to_message", {
                    "message_id": mail["id"],
                    "reply_all": everyone,
                    **{
                        name: args[name]
                        for name in ("body", "html_body", "attachments")
                    },
                }
        return None

    async def forward(self, write: Write, args: Row) -> tuple[str, Row] | None:
        """The call that makes an email as a forward, None when it is none
        or carries anything but a message as it is and a note above it. The
        CLI names no message, so it is found by what the email quotes.

        Args:
            write (Write): the write.
            args (Row): the email, as ``letter`` gives it.
        """
        heading = HEADING.search(args["body"])
        sent_at = parsedate_tz(heading[1]) if heading else None
        if sent_at is None or any(
            args.get(name) for name in ("html_body", "headers", "thread_id")
        ):
            return None
        try:
            second = int(mktime_tz(sent_at))
        except (ValueError, OverflowError) as exc:
            logger.debug("an email quotes a date no message has (%s)", exc)
            return None
        note = args["body"][: heading.start()].removesuffix("\n\n")
        files = [
            (f["filename"], f["mime_type"], decoded(f["data_b64"]))
            for f in args["attachments"]
        ]
        # Mail arrives here at the second its Date says.
        asked = quote(f"in:anywhere after:{second} before:{second + 1}")
        found = await self.held(write, f"messages?q={asked}")
        same = []
        for row in found.get("messages", []):
            at = f"messages/{quote(row['id'], safe='')}"
            mail = await self.held(write, at)
            if (
                mail
                and args["subject"].strip()
                == forwarding(header(mail, "Subject"))
                and args["body"]
                == "\n\n".join(filter(None, (note, quoted(mail))))
                and files == await self.carried(write, at, mail)
            ):
                same.append(mail["id"])
        # The gateway's call names one message, so it must be the one.
        if len(same) != 1 or "nextPageToken" in found:
            return None
        return "gmail_forward_message", {
            "message_id": same[0],
            **{name: args[name] for name in ("to", "cc", "bcc")},
            "body": note,
        }

    async def carried(
        self, write: Write, at: str, mail: Row
    ) -> list[tuple[str, str, bytes]]:
        """The name, type and bytes of each file a message carries.

        Args:
            write (Write): the write.
            at (str): where the message is, in the mailbox.
            mail (Row): the message.
        """
        files = []
        for f in files_of(mail):
            part = quote(f["attachmentId"], safe="")
            held = await self.held(write, f"{at}/attachments/{part}")
            files.append(
                (f["filename"], f["mimeType"], decoded(held.get("data", "")))
            )
        return files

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


def emails(people: list[str]) -> set[str]:
    """The addresses of some recipients, whatever their case and names.

    Args:
        people (list[str]): the recipients.
    """
    return {parseaddr(one)[1].lower() for one in people}


def quoted(mail: Row) -> str:
    """A message as the CLI quotes it in a forward.

    Args:
        mail (Row): the message, as Gmail's API answers it in full.
    """
    return "\n".join(
        [
            "---------- Forwarded message ----------",
            f"From: {parseaddr(header(mail, 'From'))[1]}",
            f"Date: {header(mail, 'Date')}",
            f"Subject: {header(mail, 'Subject')}",
            "",
            body_of(mail).replace("\r\n", "\n"),
        ]
    )


def opened(message: Row) -> EmailMessage:
    """The email a message holds.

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
    return email.message_from_bytes(data, policy=default)


def letter(message: Row) -> Row:
    """An email as ``gmail_send_message``'s arguments. What the sent message
    sets itself (who it is from, when, what it answers) is left to it.

    Args:
        message (Row): the message, as Gmail's API takes one.

    Raises:
        Refused: it holds no email, or what no argument is for.
    """
    mail = opened(message)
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
