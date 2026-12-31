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

import asyncio
import base64
import io
import json
import logging
import uuid
import zipfile
from collections.abc import Awaitable, Callable, Iterable
from contextlib import AbstractContextManager
from datetime import UTC, datetime
from email.utils import format_datetime
from typing import Any, Literal
from urllib.parse import quote

import httpx
from agentenv_protocol import environment_card
from mcp.types import (
    BlobResourceContents,
    CallToolResult,
    EmbeddedResource,
    TextContent,
)
from mocks import gmail_wire as wire
from mocks import roster
from mocks.gateway import ToolGateway
from mocks.gmail_wire import DRAFT, INBOX, SENT, UNREAD, File, GmailError
from mocks.gmail_writes import GmailWrites, Typed
from mocks.jobs import Jobs
from mocks.landing import Landing
from mocks.mock import Mock
from mocks.personal import OwnReads
from mocks.proxy import Proxied, Proxy
from mocks.service import Service
from mocks.tools import tool
from services import PROXIED_PORT, key

LISTED = 500
BATCH = 100
FULL_BATCH = 10
CHANGED = 1000
# The largest attachment an answer carries.
INLINE = 5 * 1024 * 1024
# What the mock has no place for.
UNKEPT = ("labels", "sent_log")
PEOPLE = "users/me"

logger = logging.getLogger(__name__)

# A trashed message that loses either no longer goes back to the inbox.
LEFT = frozenset({INBOX, "TRASH"})
Row = dict[str, Any]
Shown = Literal["show", "hide"]
Listed = Literal["labelShow", "labelShowIfUnread", "labelHide"]


@environment_card(name="gmail")
class GmailTools(Proxied, Service, Jobs):
    """The company's Gmail. Its tools answer in the shapes of the
    benchmark's Gmail server, from Mirage's mock of Gmail's API, and an
    agent's CLI and mount read the same mock."""

    name = "gmail"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.landing = Landing.opened()
        self.landed = asyncio.Lock()
        self.opening = asyncio.Lock()
        self.typed: Typed = {}
        self.forget()

    def forget(self) -> None:
        """Drop what this env keeps beside the mock's rows."""
        # By ``wire.box_key``, each mailbox, and those the benchmark has too.
        self.boxes: dict[str, str] = {}
        self.held: set[str] = set()
        # Each trashed message that was in the inbox, by its mailbox.
        self.binned: set[tuple[str, str]] = set()
        self.names: dict[str, str] = {}
        self.signed_in: set[str] = set()
        self.looks: dict[str, Row] = {}
        self.sent: dict[str, list[Row]] = {}
        self.jobs: dict[str, tuple[str, Row]] = {}

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock, which this env alone reaches past the proxy."""
        return Mock.spawn("gws", {}, port=PROXIED_PORT, host="127.0.0.1")

    def proxy(self, upstream: httpx.AsyncClient) -> Proxy:
        """The mock's address for every caller.

        Args:
            upstream (httpx.AsyncClient): the mock, at its own address.
        """
        writes = GmailWrites(
            self.admit, ToolGateway(self.clock), upstream, self.typed
        )
        gate = OwnReads("/gmail/", self.admit)
        return Proxy(upstream, gate=gate, writes=writes)

    @staticmethod
    def parse(file: bytes) -> Row:
        """The company's mail in the archive it is published as.

        Args:
            file (bytes): the archive.
        """
        with zipfile.ZipFile(io.BytesIO(file)) as archive:
            names = [n for n in archive.namelist() if not n.endswith("/")]
            read = {n: archive.read(n) for n in names}
        threads = sorted(n for n in names if n.startswith("threads/"))
        return {
            **{
                name: json.loads(read.get(f"{name}.json", b"[]"))
                for name in ("users", *UNKEPT)
            },
            "threads": [json.loads(read[n]) for n in threads],
            "files": {
                n.removeprefix("root/"): read[n]
                for n in names
                if n.startswith("root/")
            },
        }

    @staticmethod
    def fixture(data: Row) -> Row:
        """Everyone's mailbox.

        Args:
            data (Row): the data as ``parse`` reads it.
        """
        unkept = [name for name in UNKEPT if data.get(name)]
        if unkept:
            raise ValueError(f"no place for the company's {unkept}")
        return wire.mail_rows(data)

    async def load(self, data: Row) -> None:
        """Replace everyone's mail.

        Args:
            data (Row): the data as ``parse`` reads it.
        """
        rows = self.fixture(data)
        users = data.get("users", [])
        async with self.landed:
            await self.mock.load(rows)
            self.forget()
            for user in users:
                address = user["emailAddress"]
                self.boxes[wire.box_key(address)] = address
                self.held.add(wire.box_key(address))
                self.names[wire.box_key(address)] = user.get("name") or ""
            await roster.record(self.name, self.boxes.values())
            if self.landing is not None:
                await self.landing.fill(users)

    async def refresh(self) -> None:
        """Bring in what the benchmark's other servers mailed, to the end
        even when the call that asked is given up on."""
        if self.landing is not None:
            await asyncio.shield(self.bring())

    async def bring(self) -> None:
        """``refresh``'s work: each mail put in the mock and noted as
        seen."""
        async with self.landed:
            for row in await self.landing.arrived():
                try:
                    await self.receive(row)
                except GmailError as exc:
                    # Tried again, it would hold up all the mail after it.
                    logger.warning(
                        "mail %s was not taken (%s)", row["id"], exc
                    )
                self.landing.seen.add(row["id"])

    async def receive(self, row: Row) -> None:
        """Put one mail of another server's in its reader's mailbox.

        Args:
            row (Row): the mail, as the benchmark's Gmail keeps it.
        """
        owner = await self.open(row["user_email"])
        self.held.add(wire.box_key(owner))
        headers = [
            (h["name"], h["value"]) for h in json.loads(row["headers_json"])
        ]
        await self.api(
            owner,
            "POST",
            "messages",
            {
                "raw": wire.composed(headers, row["body_text"]),
                "labelIds": json.loads(row["label_ids_json"]),
            },
            {"internalDateSource": "dateHeader"},
        )

    async def open(self, address: str) -> str:
        """The mailbox of an address, made when the mock has none.

        Args:
            address (str): the address.

        Raises:
            GmailError: it is no address.
        """
        named = wire.box_key(address)
        async with self.opening:
            if named not in self.boxes:
                box = wire.untagged(address)
                if not wire.ADDRESS.fullmatch(box):
                    raise GmailError(400, f"Invalid address: {address!r}")
                await self.mock.add({"gmailUsers": [{"email": box}]})
                self.boxes[named] = box
        return self.boxes[named]

    async def box(self, address: str) -> str:
        """The mailbox someone acts as. An account of another Google server
        has an empty one.

        Args:
            address (str): their address.
        """
        named = wire.box_key(address)
        if (
            address
            and named not in self.boxes
            and self.landing is not None
            and await self.landing.rostered(address)
        ):
            await self.open(address.lower())
        if named not in self.boxes:
            raise GmailError(404, f"Mailbox {address!r} not found")
        return self.boxes[named]

    async def admit(self, address: str) -> None:
        """Let someone read their mailbox past the proxy.

        Args:
            address (str): their address.
        """
        await self.refresh()
        await self.sign_in(await self.box(address))

    async def owner(self, asked: str | None = None) -> str:
        """The caller's mailbox, up to date.

        Args:
            asked (str | None): the mailbox they name, which can only be
                theirs.
        """
        acting = self.user()
        if asked and asked.strip().lower() not in ("me", acting.lower()):
            raise GmailError(
                403,
                f"user_email {asked!r} is not the acting mailbox ({acting}); "
                "omit the argument",
            )
        await self.refresh()
        return await self.box(acting)

    async def sign_in(self, owner: str) -> None:
        """Sign someone in at the mock, once.

        Args:
            owner (str): their mailbox.
        """
        if owner not in self.signed_in:
            await self.mock.sign_in(key(self.name, owner))
            self.signed_in.add(owner)

    async def api(
        self,
        owner: str,
        method: str,
        path: str,
        body: Row | None = None,
        params: Row | None = None,
    ) -> Row:
        """What Gmail's API answers one call.

        Args:
            owner (str): whose mailbox it is of, and who makes it.
            method (str): the HTTP method.
            path (str): the path in the mailbox.
            body (Row | None): the JSON body.
            params (Row | None): query parameters; one that is None is left
                out.
        """
        await self.sign_in(owner)
        answer = await self.mock.http.request(
            method,
            f"/gmail/v1/{PEOPLE}/{path}",
            json=body,
            params={k: v for k, v in (params or {}).items() if v is not None},
            headers={"Authorization": self.scheme + key(self.name, owner)},
        )
        if answer.is_client_error:
            raise GmailError(
                answer.status_code, answer.json()["error"]["message"]
            )
        answer.raise_for_status()
        return answer.json() if answer.content else {}

    async def named(
        self,
        owner: str,
        what: str,
        given: str,
        verb: str = "",
        body: Row | None = None,
        method: str | None = None,
    ) -> Row:
        """What the API answers of one message, conversation, draft or
        label, by the ID a caller gives.

        Args:
            owner (str): whose it is.
            what (str): the kind, such as ``Message``.
            given (str): the ID.
            verb (str): what to do to it, such as ``/trash``; empty to
                read it.
            body (Row | None): the JSON body.
            method (str | None): the HTTP method; ``POST`` with a verb and
                ``GET`` without when None.
        """
        held = quote(given.removeprefix(f"{owner}/"), safe="")
        try:
            return await self.api(
                owner,
                method or ("POST" if verb else "GET"),
                f"{what.lower()}s/{held}{verb}",
                body,
            )
        except GmailError as exc:
            if exc.code != 404:
                raise
            where = f" in {owner}" if what in ("Message", "Thread") else ""
            raise GmailError(
                404, f"{what} {given!r} not found{where}"
            ) from exc

    async def message(self, owner: str, message_id: str) -> Row:
        """A message in full.

        Args:
            owner (str): whose mailbox it is in.
            message_id (str): its ID.
        """
        return await self.named(owner, "Message", message_id)

    async def written(self, read: Awaitable[Row]) -> Row | None:
        """What a write left, None when it can't be read: the write stands,
        and an error would have the caller make it again.

        Args:
            read (Awaitable[Row]): reads it.
        """
        try:
            return await read
        except (GmailError, httpx.HTTPError) as exc:
            logger.debug("a write was made and not read back (%s)", exc)
            return None

    async def thread(self, owner: str, thread_id: str) -> Row:
        """A conversation, its messages in full and oldest first.

        Args:
            owner (str): whose mailbox it is in.
            thread_id (str): its ID.
        """
        return await self.named(owner, "Thread", thread_id)

    async def now(self) -> datetime:
        """The gateway's time, in UTC."""
        return (await super().now()).astimezone(UTC)

    async def write(
        self,
        owner: str,
        to: Iterable[str],
        subject: str,
        text: str,
        *,
        cc: Iterable[str] | None = None,
        bcc: Iterable[str] | None = None,
        html: str | None = None,
        files: Iterable[File] = (),
        headers: Iterable[tuple[str, str]] = (),
    ) -> str:
        """A message of the caller's, as Gmail's API takes one.

        Args:
            owner (str): who writes it.
            to (Iterable[str]): who it is to.
            subject (str): its subject.
            text (str): its plain text, read from ``html`` when blank.
            cc (Iterable[str] | None): who gets a copy.
            bcc (Iterable[str] | None): who gets a blind copy.
            html (str | None): its HTML, of which the mock keeps the text
                when ``text`` is blank, and nothing when it is not.
            files (Iterable[File]): what it carries.
            headers (Iterable[tuple[str, str]]): its other headers.
        """
        listed = [
            (field, ", ".join(wire.named(*a) for a in wire.addresses(*people)))
            for field, people in (
                ("To", to),
                ("Cc", cc or ()),
                ("Bcc", bcc or ()),
            )
        ]
        return wire.composed(
            [
                (
                    "From",
                    wire.named(self.names.get(wire.box_key(owner), ""), owner),
                ),
                *listed,
                ("Subject", subject),
                *headers,
            ],
            text if text.strip() or not html else wire.html_text(html),
            files,
        )

    async def post(
        self,
        owner: str,
        people: Iterable[str],
        send: Callable[[], Awaitable[Row]],
    ) -> Row:
        """Send a message, and answer it with who it went to.

        Args:
            owner (str): who sends it.
            people (Iterable[str]): who it goes to.
            send (Callable[[], Awaitable[Row]]): sends it, answering the
                IDs of the sender's copy.
        """
        to = wire.distinct(email for _, email in wire.addresses(*people))
        if not to:
            raise GmailError(
                400,
                "send_message requires at least one recipient in to, cc or bcc",
            )
        if self.landing is not None:
            for box in await self.landing.reached(owner, to, await self.now()):
                self.held.add(wire.box_key(await self.open(box)))
        # Gmail bounces a mail to no one at a company it hosts; the
        # benchmark's server never does, so the address gets a mailbox.
        company = {box.rpartition("@")[2] for box in self.held}
        for email in to:
            if email.lower().rpartition("@")[2] in company:
                await self.open(email)
        made = await send()
        row = {"id": made["id"], "threadId": made["threadId"]}
        self.sent.setdefault(owner, []).append(row)
        mail = await self.written(self.message(owner, made["id"]))
        if mail is not None:
            row.update(wire.sent_row(mail))
        return {
            **(made if mail is None else wire.message_row(mail)),
            "senderEmail": owner,
            "recipientEmails": to if mail is None else wire.recipients(mail),
        }

    async def send(
        self,
        owner: str,
        raw: str,
        people: Iterable[str],
        thread_id: str | None = None,
    ) -> Row:
        """Send a new message.

        Args:
            owner (str): who sends it.
            raw (str): the message, as Gmail's API takes one.
            people (Iterable[str]): who it goes to.
            thread_id (str | None): the conversation it joins.
        """
        joined = wire.joined(owner, thread_id)
        return await self.post(
            owner,
            people,
            lambda: self.api(
                owner, "POST", "messages/send", {"raw": raw, **joined}
            ),
        )

    async def joining(
        self, owner: str, thread_id: str | None
    ) -> list[tuple[str, str]]:
        """The headers of a message that joins a conversation: it answers
        the newest message there.

        Args:
            owner (str): who writes it.
            thread_id (str | None): the conversation, None for a new one.
        """
        if thread_id is None:
            return []
        try:
            thread = await self.thread(owner, thread_id)
        except GmailError as exc:
            raise GmailError(400, f"thread_not_found: {thread_id!r}") from exc
        sent = [
            m for m in thread["messages"] if DRAFT not in m.get("labelIds", [])
        ]
        return wire.follows(sent[-1]) if sent else []

    async def carried(self, owner: str, mail: Row) -> list[File]:
        """The files a message carries, with their bytes.

        Args:
            owner (str): whose mailbox it is in.
            mail (Row): the message.
        """
        return [
            File(
                f["filename"],
                f["mimeType"],
                await self.bytes_of(owner, mail["id"], f["attachmentId"]),
            )
            for f in wire.files_of(mail)
        ]

    async def bytes_of(
        self, owner: str, message_id: str, attachment_id: str
    ) -> bytes:
        """An attachment's bytes.

        Args:
            owner (str): whose mailbox it is in.
            message_id (str): the message that carries it.
            attachment_id (str): its ID.
        """
        at = f"/attachments/{quote(attachment_id, safe='')}"
        held = await self.named(owner, "Message", message_id, at, method="GET")
        return wire.decoded(held["data"])

    async def labels(self, owner: str) -> dict[str, Row]:
        """A mailbox's labels, by ID.

        Args:
            owner (str): whose mailbox it is.
        """
        found = await self.api(owner, "GET", "labels")
        return {
            label["id"]: label
            for label in found["labels"]
            if label["type"] == "user" or label["id"] in wire.SYSTEM
        }

    async def known(
        self, owner: str, *given: list[str] | None, changing: bool = False
    ) -> None:
        """Refuse a label the mailbox does not have.

        Args:
            owner (str): whose mailbox it is.
            *given (list[str] | None): the labels' IDs.
            changing (bool): whether messages gain or lose them, as they
                cannot SENT and DRAFT.
        """
        asked = [label for ids in given for label in ids or ()]
        if changing and not asked:
            raise GmailError(400, "addLabelIds or removeLabelIds is required")
        held = await self.labels(owner) if asked else {}
        for label in asked:
            if label not in held:
                raise GmailError(400, f"Invalid label: {label}")
            if changing and label in (SENT, DRAFT):
                raise GmailError(
                    400,
                    f"Invalid label: {label} (SENT and DRAFT are set by "
                    "sending and drafting, not by a label change)",
                )

    async def label_row(self, owner: str, label: Row) -> Row:
        """A label, with how many messages and conversations have it.

        Args:
            owner (str): whose mailbox it is in.
            label (Row): the label, as Gmail's API answers it.
        """
        asked = [
            (kind, ids)
            for kind in ("messages", "threads")
            for ids in ([label["id"]], [label["id"], UNREAD])
        ]
        totals = await asyncio.gather(
            *(
                self.api(
                    owner,
                    "GET",
                    kind,
                    params={
                        "labelIds": ids,
                        "maxResults": 1,
                        "includeSpamTrash": "true",
                    },
                )
                for kind, ids in asked
            )
        )
        named = (
            "messagesTotal",
            "messagesUnread",
            "threadsTotal",
            "threadsUnread",
        )
        counts = {
            name: found["resultSizeEstimate"]
            for name, found in zip(named, totals, strict=True)
        }
        return wire.label_row(label, counts, self.looks.get(label["id"], {}))

    async def listed(
        self,
        kind: str,
        user_email: str | None,
        query: str | None,
        max_results: int,
        page_token: str | None,
        label_ids: list[str] | None = None,
        include_spam_trash: bool = False,
    ) -> tuple[str, list[Row], Row]:
        """A page of the caller's messages, conversations or drafts: whose
        they are, the rows, and what the answer says beside them.

        Args:
            kind (str): ``messages``, ``threads`` or ``drafts``.
            user_email (str | None): the mailbox the caller names.
            query (str | None): a search, as Gmail's box takes one.
            max_results (int): the most rows, at most 500.
            page_token (str | None): the page, as the one before names it.
            label_ids (list[str] | None): labels each must have.
            include_spam_trash (bool): whether spam and trash count.
        """
        owner = await self.owner(user_email)
        wire.token_at(page_token)
        await self.known(owner, label_ids)
        found = await self.api(
            owner,
            "GET",
            kind,
            params={
                "q": query or None,
                "labelIds": label_ids,
                "maxResults": max(1, min(max_results, LISTED)),
                "pageToken": page_token or None,
                "includeSpamTrash": "true" if include_spam_trash else None,
            },
        )
        beside = {
            "nextPageToken": found.get("nextPageToken"),
            "resultSizeEstimate": found["resultSizeEstimate"],
        }
        return owner, found.get(kind, []), beside

    async def messages(self, *asked: Any) -> Row:
        """A page of the caller's messages.

        Args:
            *asked (Any): what ``listed`` takes after the kind.
        """
        _, rows, beside = await self.listed("messages", *asked)
        return {"messages": rows, **beside}

    @tool()
    async def gmail_list_messages(
        self,
        user_email: str | None = None,
        label_ids: list[str] | None = None,
        max_results: int = 100,
        page_token: str | None = None,
        include_spam_trash: bool = False,
        query: str | None = None,
    ) -> dict:
        """List messages in your mailbox, newest first, as message and
        thread IDs; gmail_read_message reads one.

        Args:
            user_email (str | None): your mailbox; "me" or omitted for it.
            label_ids (list[str] | None): only messages with ALL these label
                IDs, as gmail_list_labels gives them (INBOX, UNREAD, ...).
            max_results (int): 1-500.
            page_token (str | None): nextPageToken of the page before.
            include_spam_trash (bool): include SPAM and TRASH.
            query (str | None): only messages that match, in Gmail's search
                syntax, such as "from:alice@example.com is:unread".
        """
        return await self.messages(
            user_email,
            query,
            max_results,
            page_token,
            label_ids,
            include_spam_trash,
        )

    @tool()
    async def gmail_search_messages(
        self,
        query: str,
        user_email: str | None = None,
        max_results: int = 100,
        page_token: str | None = None,
    ) -> dict:
        """Search your mailbox, newest first, for message and thread IDs;
        gmail_read_message reads one.

        Args:
            query (str): Gmail's search syntax: words, "exact phrase",
                from:, to:, cc:, subject:, label:, in:, is:, has:attachment,
                filename:, after:/before:YYYY/MM/DD, newer_than:7d, OR,
                -excluded, (grouping).
            user_email (str | None): your mailbox; "me" or omitted for it.
            max_results (int): 1-500.
            page_token (str | None): nextPageToken of the page before.
        """
        return await self.messages(user_email, query, max_results, page_token)

    @tool()
    async def gmail_submit_list_messages(
        self,
        user_email: str | None = None,
        label_ids: list[str] | None = None,
        max_results: int = 100,
        page_token: str | None = None,
        include_spam_trash: bool = False,
        query: str | None = None,
    ) -> dict:
        """Start a gmail_list_messages and return its job_id;
        gmail_get_job_result has the answer."""
        return self.job(
            await self.messages(
                user_email,
                query,
                max_results,
                page_token,
                label_ids,
                include_spam_trash,
            )
        )

    @tool()
    async def gmail_submit_search_messages(
        self,
        query: str,
        user_email: str | None = None,
        max_results: int = 100,
        page_token: str | None = None,
    ) -> dict:
        """Start a gmail_search_messages and return its job_id;
        gmail_get_job_result has the answer."""
        return self.job(
            await self.messages(user_email, query, max_results, page_token)
        )

    @tool()
    async def gmail_get_job_status(self, job_id: str) -> dict:
        """Ask whether a job is ready."""
        self.answer_of(job_id)
        return {"job_id": job_id, "status": "ready"}

    @tool()
    async def gmail_get_job_result(self, job_id: str) -> dict:
        """Fetch a job's answer."""
        return self.answer_of(job_id)

    @tool()
    async def gmail_get_message(
        self,
        message_id: str,
        user_email: str | None = None,
        format: str = "full",
        metadata_headers: list[str] | None = None,
    ) -> dict:
        """Get one message with its MIME payload.

        Args:
            message_id (str): its ID.
            user_email (str | None): your mailbox; "me" or omitted for it.
            format (str): "minimal" (IDs, labels, snippet), "metadata"
                (headers, no body) or "full".
            metadata_headers (list[str] | None): the headers "metadata"
                keeps; ["*"] for all, omitted for the envelope's.
        """
        owner, asked = await self.owner(user_email), wire.form(format)
        mail = await self.message(owner, message_id)
        return wire.message_row(mail, asked, metadata_headers)

    @tool()
    async def gmail_read_message(
        self,
        message_id: str | None = None,
        thread_id: str | None = None,
        user_email: str | None = None,
    ) -> dict:
        """Read a message, or a whole conversation oldest first: who, when,
        subject, plain-text body and what is attached.

        Args:
            message_id (str | None): a message. Give this or thread_id.
            thread_id (str | None): a conversation. Give this or
                message_id.
            user_email (str | None): your mailbox; "me" or omitted for it.
        """
        owner = await self.owner(user_email)
        if bool(message_id) == bool(thread_id):
            raise GmailError(
                400, "give exactly one of message_id or thread_id"
            )
        if message_id:
            return wire.view(await self.message(owner, message_id))
        thread = await self.thread(owner, thread_id)
        return {
            "id": thread["id"],
            "messages": [wire.view(m) for m in thread["messages"]],
        }

    @tool()
    async def gmail_get_messages_batch(
        self,
        message_ids: list[str],
        user_email: str | None = None,
        format: str = "metadata",
        metadata_headers: list[str] | None = None,
    ) -> dict:
        """Get several messages in one call, in the order asked; IDs not in
        your mailbox are listed in not_found.

        Args:
            message_ids (list[str]): up to 100, the rest dropped; at most 10
                with "full".
            user_email (str | None): your mailbox; "me" or omitted for it.
            format (str): "minimal", "metadata" or "full", as in
                gmail_get_message.
            metadata_headers (list[str] | None): as in gmail_get_message.
        """
        owner, asked = await self.owner(user_email), wire.form(format)
        ids = message_ids[:BATCH]
        if asked == "full" and len(ids) > FULL_BATCH:
            raise GmailError(
                400,
                f"format='full' is limited to {FULL_BATCH} ids per batch; got "
                f"{len(ids)}. Use format='metadata' or 'minimal', or smaller "
                "batches",
            )
        found = await self.each(ids, lambda i: self.message(owner, i))
        return {
            "messages": [
                wire.message_row(m, asked, metadata_headers)
                for m in found
                if m
            ],
            "not_found": [
                i for i, m in zip(ids, found, strict=True) if m is None
            ],
        }

    async def each(
        self, ids: list[str], do: Callable[[str], Awaitable[Row]]
    ) -> list[Row | None]:
        """What a call answers for each ID, None for one there is not. Each
        is made to its end before one's failure is raised.

        Args:
            ids (list[str]): the IDs.
            do (Callable[[str], Awaitable[Row]]): the call.
        """

        async def found(one: str) -> Row | None:
            try:
                return await do(one)
            except GmailError as exc:
                if exc.code != 404:
                    raise
                logger.debug("%s is not there (%s)", one, exc)
                return None

        rows = await asyncio.gather(*map(found, ids), return_exceptions=True)
        for row in rows:
            if isinstance(row, BaseException):
                raise row
        return rows

    @tool()
    async def gmail_get_thread(
        self,
        thread_id: str,
        user_email: str | None = None,
        format: str = "full",
        metadata_headers: list[str] | None = None,
    ) -> dict:
        """Get a conversation and its messages, oldest first.

        Args:
            thread_id (str): its ID.
            user_email (str | None): your mailbox; "me" or omitted for it.
            format (str): "minimal", "metadata" or "full", as in
                gmail_get_message.
            metadata_headers (list[str] | None): as in gmail_get_message.
        """
        owner, asked = await self.owner(user_email), wire.form(format)
        thread = await self.thread(owner, thread_id)
        row = wire.thread_row(thread)
        del row["messageCount"]
        return {
            **row,
            "messages": [
                wire.message_row(m, asked, metadata_headers)
                for m in thread["messages"]
            ],
        }

    @tool()
    async def gmail_list_threads(
        self,
        user_email: str | None = None,
        label_ids: list[str] | None = None,
        max_results: int = 100,
        page_token: str | None = None,
        include_spam_trash: bool = False,
        query: str | None = None,
    ) -> dict:
        """List conversations in your mailbox, the last active first.

        Args:
            user_email (str | None): your mailbox; "me" or omitted for it.
            label_ids (list[str] | None): only those holding a message with
                ALL these label IDs.
            max_results (int): 1-500.
            page_token (str | None): nextPageToken of the page before.
            include_spam_trash (bool): include SPAM and TRASH.
            query (str | None): only those holding a message that matches,
                in Gmail's search syntax.
        """
        owner, rows, beside = await self.listed(
            "threads",
            user_email,
            query,
            max_results,
            page_token,
            label_ids,
            include_spam_trash,
        )
        threads = await asyncio.gather(
            *(self.thread(owner, row["id"]) for row in rows)
        )
        return {"threads": [wire.thread_row(t) for t in threads], **beside}

    async def relabel(
        self,
        what: str,
        given: str,
        user_email: str | None,
        verb: str,
        body: Row | None = None,
    ) -> Row:
        """Change the labels of a message or a conversation, and answer
        where that leaves it.

        Args:
            what (str): ``Message`` or ``Thread``.
            given (str): its ID.
            user_email (str | None): the mailbox the caller names.
            verb (str): the change, such as ``/trash``.
            body (Row | None): the labels ``/modify`` adds and removes.
        """
        owner = await self.owner(user_email)
        if body is not None:
            await self.known(owner, *body.values(), changing=True)
        done = await self.named(owner, what, given, verb, body)
        if LEFT & {*(body or {}).get("removeLabelIds", ())}:
            self.binned -= {
                (owner, m["id"]) for m in done.get("messages", [done])
            }
        held = await self.named(owner, what, given)
        shown = wire.status if what == "Message" else wire.thread_status
        return shown(held)

    async def trash(
        self, what: str, given: str, user_email: str | None
    ) -> Row:
        """Move a message or conversation to the trash, and note what of it
        was in the inbox, which the mock forgets.

        Args:
            what (str): ``Message`` or ``Thread``.
            given (str): its ID.
            user_email (str | None): the mailbox the caller names.
        """
        owner = await self.owner(user_email)
        held = await self.named(owner, what, given)
        for m in held.get("messages", [held]):
            labels = m.get("labelIds", ())
            if INBOX in labels:
                self.binned.add((owner, m["id"]))
            elif "TRASH" not in labels:
                self.binned.discard((owner, m["id"]))
        return await self.relabel(what, given, user_email, "/trash")

    async def untrash(
        self, what: str, given: str, user_email: str | None
    ) -> Row:
        """Take a message or conversation out of the trash, what was in the
        inbox back into it.

        Args:
            what (str): ``Message`` or ``Thread``.
            given (str): its ID.
            user_email (str | None): the mailbox the caller names.
        """
        owner = await self.owner(user_email)
        held = await self.named(owner, what, given)
        for m in held.get("messages", [held]):
            if "TRASH" not in m.get("labelIds", ()):
                self.binned.discard((owner, m["id"]))
            elif (owner, m["id"]) in self.binned:
                await self.named(
                    owner,
                    "Message",
                    m["id"],
                    "/modify",
                    {"addLabelIds": [INBOX]},
                )
        return await self.relabel(what, given, user_email, "/untrash")

    @tool()
    async def gmail_modify_message_labels(
        self,
        message_id: str,
        user_email: str | None = None,
        add_label_ids: list[str] | None = None,
        remove_label_ids: list[str] | None = None,
    ) -> dict:
        """Add or remove a message's labels: removing UNREAD marks it read,
        removing INBOX archives it.

        Args:
            message_id (str): its ID.
            user_email (str | None): your mailbox; "me" or omitted for it.
            add_label_ids (list[str] | None): label IDs to add.
            remove_label_ids (list[str] | None): label IDs to remove.
        """
        return await self.relabel(
            "Message",
            message_id,
            user_email,
            "/modify",
            edit(add_label_ids, remove_label_ids),
        )

    @tool()
    async def gmail_batch_modify_message_labels(
        self,
        message_ids: list[str],
        user_email: str | None = None,
        add_label_ids: list[str] | None = None,
        remove_label_ids: list[str] | None = None,
    ) -> dict:
        """Add or remove labels on up to 1000 messages.

        Args:
            message_ids (list[str]): their IDs.
            user_email (str | None): your mailbox; "me" or omitted for it.
            add_label_ids (list[str] | None): label IDs to add.
            remove_label_ids (list[str] | None): label IDs to remove.
        """
        owner = await self.owner(user_email)
        few_enough("batchModify", message_ids)
        if not message_ids:
            return {"modified_count": 0}
        body = edit(add_label_ids, remove_label_ids)
        await self.known(owner, *body.values(), changing=True)

        async def change(one: str) -> Row:
            mail = await self.named(owner, "Message", one, "/modify", body)
            if LEFT & {*body.get("removeLabelIds", ())}:
                self.binned.discard((owner, mail["id"]))
            return mail

        found = await self.each(list(dict.fromkeys(message_ids)), change)
        return {"modified_count": sum(m is not None for m in found)}

    @tool()
    async def gmail_trash_message(
        self, message_id: str, user_email: str | None = None
    ) -> dict:
        """Move a message to the trash."""
        return await self.trash("Message", message_id, user_email)

    @tool()
    async def gmail_untrash_message(
        self, message_id: str, user_email: str | None = None
    ) -> dict:
        """Take a message out of the trash, back to where it was."""
        return await self.untrash("Message", message_id, user_email)

    @tool()
    async def gmail_archive_message(
        self, message_id: str, user_email: str | None = None
    ) -> dict:
        """Take a message out of the inbox and keep it."""
        return await self.relabel(
            "Message", message_id, user_email, "/modify", edit(None, [INBOX])
        )

    @tool()
    async def gmail_modify_thread_labels(
        self,
        thread_id: str,
        user_email: str | None = None,
        add_label_ids: list[str] | None = None,
        remove_label_ids: list[str] | None = None,
    ) -> dict:
        """Add or remove labels on every message of a conversation.

        Args:
            thread_id (str): its ID.
            user_email (str | None): your mailbox; "me" or omitted for it.
            add_label_ids (list[str] | None): label IDs to add.
            remove_label_ids (list[str] | None): label IDs to remove.
        """
        return await self.relabel(
            "Thread",
            thread_id,
            user_email,
            "/modify",
            edit(add_label_ids, remove_label_ids),
        )

    @tool()
    async def gmail_trash_thread(
        self, thread_id: str, user_email: str | None = None
    ) -> dict:
        """Move a conversation to the trash."""
        return await self.trash("Thread", thread_id, user_email)

    @tool()
    async def gmail_untrash_thread(
        self, thread_id: str, user_email: str | None = None
    ) -> dict:
        """Take a conversation out of the trash, back to where it was."""
        return await self.untrash("Thread", thread_id, user_email)

    @tool()
    async def gmail_archive_thread(
        self, thread_id: str, user_email: str | None = None
    ) -> dict:
        """Take a conversation out of the inbox and keep it."""
        return await self.relabel(
            "Thread", thread_id, user_email, "/modify", edit(None, [INBOX])
        )

    async def drop(self, owner: str, message_id: str) -> Row:
        """Delete a message for good.

        Args:
            owner (str): whose mailbox it is in.
            message_id (str): its ID.
        """
        return await self.named(owner, "Message", message_id, method="DELETE")

    @tool(hidden_by_default=True)
    async def gmail_delete_message(
        self, message_id: str, user_email: str | None = None
    ) -> dict:
        """Delete a message for good, past the trash."""
        await self.drop(await self.owner(user_email), message_id)
        return {"deleted": True, "id": message_id}

    @tool(hidden_by_default=True)
    async def gmail_batch_delete_messages(
        self, message_ids: list[str], user_email: str | None = None
    ) -> dict:
        """Delete up to 1000 messages for good, past the trash."""
        owner = await self.owner(user_email)
        few_enough("batchDelete", message_ids)
        message_ids = list(dict.fromkeys(message_ids))
        found = await self.each(message_ids, lambda i: self.drop(owner, i))
        return {
            "deleted_count": sum(m is not None for m in found),
            "not_found": [
                i for i, m in zip(message_ids, found, strict=True) if m is None
            ],
        }

    @tool(hidden_by_default=True)
    async def gmail_delete_thread(
        self, thread_id: str, user_email: str | None = None
    ) -> dict:
        """Delete a conversation for good, past the trash."""
        owner = await self.owner(user_email)
        for mail in (await self.thread(owner, thread_id))["messages"]:
            await self.drop(owner, mail["id"])
        return {"deleted": True, "id": thread_id}

    @tool()
    async def gmail_send_message(
        self,
        to: list[str] | None = None,
        subject: str = "",
        body: str = "",
        cc: list[str] | None = None,
        bcc: list[str] | None = None,
        thread_id: str | None = None,
        user_email: str | None = None,
        html_body: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        headers: list[dict[str, Any]] | None = None,
    ) -> dict:
        """Send an email from your mailbox.

        Args:
            to (list[str] | None): recipients' addresses.
            subject (str): the subject.
            body (str): the plain-text body.
            cc (list[str] | None): addresses that get a copy.
            bcc (list[str] | None): addresses that get a hidden copy.
            thread_id (str | None): the conversation to send it in; omit to
                start one. To answer a message, use gmail_reply_to_message.
            user_email (str | None): your mailbox; "me" or omitted for it.
            html_body (str | None): an HTML body, kept as its text and only
                when body is empty.
            attachments (list[dict[str, Any]] | None): files, each
                {filename, mime_type, data_b64}.
            headers (list[dict[str, Any]] | None): other headers, each
                {name, value}, such as Reply-To.
        """
        wire.reachable(to, cc, bcc)
        owner = await self.owner(user_email)
        added, files = wire.extra(headers), wire.attached(attachments)
        raw = await self.write(
            owner,
            to or (),
            subject,
            body,
            cc=cc,
            bcc=bcc,
            html=html_body,
            files=files,
            headers=[*await self.joining(owner, thread_id), *added],
        )
        people = [*(to or ()), *(cc or ()), *(bcc or ())]
        return await self.send(owner, raw, people, thread_id)

    @tool()
    async def gmail_reply_to_message(
        self,
        message_id: str,
        body: str = "",
        reply_all: bool = False,
        user_email: str | None = None,
        html_body: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> dict:
        """Reply to a message, in its conversation.

        Args:
            message_id (str): the message you answer.
            body (str): the plain-text reply.
            reply_all (bool): also reply to everyone on its To and Cc.
            user_email (str | None): your mailbox; "me" or omitted for it.
            html_body (str | None): an HTML body, kept as its text and only
                when body is empty.
            attachments (list[dict[str, Any]] | None): files, each
                {filename, mime_type, data_b64}.
        """
        owner = await self.owner(user_email)
        mail = await self.message(owner, message_id)
        to, cc, bcc = wire.reply_to(mail, owner, reply_all)
        asked = self.typed.get(
            (wire.box_key(owner), message_id, body, reply_all)
        )
        if asked:
            to, cc, bcc = asked["to"], asked["cc"], asked["bcc"]
        raw = await self.write(
            owner,
            to,
            wire.answering(wire.header(mail, "Subject")),
            body,
            cc=cc,
            bcc=bcc,
            html=html_body,
            files=wire.attached(attachments),
            headers=wire.follows(mail),
        )
        return await self.send(owner, raw, [*to, *cc, *bcc], mail["threadId"])

    @tool()
    async def gmail_forward_message(
        self,
        message_id: str,
        to: list[str] | None = None,
        body: str = "",
        cc: list[str] | None = None,
        bcc: list[str] | None = None,
        include_attachments: bool = True,
        user_email: str | None = None,
    ) -> dict:
        """Forward a message, with what is attached to it.

        Args:
            message_id (str): the message.
            to (list[str] | None): recipients' addresses.
            body (str): a note above the forwarded message.
            cc (list[str] | None): addresses that get a copy.
            bcc (list[str] | None): addresses that get a hidden copy.
            include_attachments (bool): carry its attachments.
            user_email (str | None): your mailbox; "me" or omitted for it.
        """
        wire.reachable(to, cc, bcc)
        owner = await self.owner(user_email)
        mail = await self.message(owner, message_id)
        files = await self.carried(owner, mail) if include_attachments else []
        asked = self.typed.get((wire.box_key(owner), message_id, body, None))
        raw = await self.write(
            owner,
            to or (),
            wire.forwarding(wire.header(mail, "Subject")),
            asked["body"] if asked else wire.forwarded(mail, body),
            cc=cc,
            bcc=bcc,
            files=files,
        )
        people = [*(to or ()), *(cc or ()), *(bcc or ())]
        return await self.send(owner, raw, people)

    @tool(hidden_by_default=True)
    async def gmail_insert_email(
        self,
        from_email: str,
        subject: str = "",
        body: str = "",
        from_name: str | None = None,
        reply_to_message_id: str | None = None,
        user_email: str | None = None,
    ) -> dict:
        """Put an email from someone outside the company in your inbox,
        unread, as if it just arrived.

        Args:
            from_email (str): the sender's bare address; one with a mailbox
                here has to send it from there.
            subject (str): the subject; a reply's defaults to "Re: ...".
            body (str): the plain-text body.
            from_name (str | None): the sender's name.
            reply_to_message_id (str | None): the message it answers.
            user_email (str | None): the mailbox that gets it: yours.
        """
        owner = await self.owner(user_email)
        sender = from_email.strip()
        if "@" not in sender or wire.addresses(sender) != [("", sender)]:
            raise GmailError(
                400,
                "insert_email requires from_email to be a bare address; put "
                "the display name in from_name",
            )
        if wire.box_key(sender) in self.held:
            raise GmailError(
                400,
                f"{sender!r} has a mailbox here; send from that mailbox "
                "instead",
            )
        joined, follows = {}, []
        if reply_to_message_id is not None:
            mail = await self.message(owner, reply_to_message_id)
            joined = {"threadId": mail["threadId"]}
            follows = wire.follows(mail)
            subject = subject or wire.answering(wire.header(mail, "Subject"))
        raw = wire.composed(
            [
                ("Message-ID", f"<{uuid.uuid4().hex}@mail.gmail.com>"),
                ("From", wire.named(from_name or "", sender)),
                ("To", owner),
                ("Subject", subject),
                ("Date", format_datetime(await self.now())),
                *follows,
            ],
            body,
        )
        landed = await self.api(
            owner,
            "POST",
            "messages",
            {"raw": raw, "labelIds": [INBOX, UNREAD], **joined},
            {"internalDateSource": "dateHeader"},
        )
        mail = await self.written(self.message(owner, landed["id"]))
        return landed if mail is None else wire.message_row(mail)

    async def draft(self, owner: str, draft_id: str) -> Row:
        """A draft, its message in full.

        Args:
            owner (str): whose it is.
            draft_id (str): its ID.
        """
        return await self.named(owner, "Draft", draft_id)

    @tool()
    async def gmail_create_draft(
        self,
        to: list[str] | None = None,
        subject: str = "",
        body: str = "",
        cc: list[str] | None = None,
        bcc: list[str] | None = None,
        thread_id: str | None = None,
        user_email: str | None = None,
        html_body: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        headers: list[dict[str, Any]] | None = None,
    ) -> dict:
        """Save an email as a draft, unsent. Its arguments are
        gmail_send_message's; recipients may be left out."""
        wire.reachable(to, cc, bcc)
        owner = await self.owner(user_email)
        added, files = wire.extra(headers), wire.attached(attachments)
        raw = await self.write(
            owner,
            to or (),
            subject,
            body,
            cc=cc,
            bcc=bcc,
            html=html_body,
            files=files,
            headers=[*await self.joining(owner, thread_id), *added],
        )
        joined = wire.joined(owner, thread_id)
        made = await self.api(
            owner, "POST", "drafts", {"message": {"raw": raw, **joined}}
        )
        held = await self.written(self.draft(owner, made["id"]))
        if held is None:
            return made
        return {"id": made["id"], "message": wire.message_row(held["message"])}

    @tool()
    async def gmail_list_drafts(
        self,
        user_email: str | None = None,
        max_results: int = 100,
        page_token: str | None = None,
        query: str | None = None,
        include_spam_trash: bool = False,
    ) -> dict:
        """List your drafts, newest first.

        Args:
            user_email (str | None): your mailbox; "me" or omitted for it.
            max_results (int): 1-500.
            page_token (str | None): nextPageToken of the page before.
            query (str | None): only drafts that match, in Gmail's search
                syntax.
            include_spam_trash (bool): include SPAM and TRASH.
        """
        _, rows, beside = await self.listed(
            "drafts",
            user_email,
            query,
            max_results,
            page_token,
            None,
            include_spam_trash,
        )
        return {"drafts": rows, **beside}

    @tool()
    async def gmail_get_draft(
        self,
        draft_id: str,
        user_email: str | None = None,
        format: str = "full",
        metadata_headers: list[str] | None = None,
    ) -> dict:
        """Get a draft. format and metadata_headers are
        gmail_get_message's."""
        owner, asked = await self.owner(user_email), wire.form(format)
        held = await self.draft(owner, draft_id)
        mail = wire.message_row(held["message"], asked, metadata_headers)
        return {"id": held["id"], "message": mail}

    @tool()
    async def gmail_update_draft(
        self,
        draft_id: str,
        user_email: str | None = None,
        to: list[str] | None = None,
        cc: list[str] | None = None,
        bcc: list[str] | None = None,
        subject: str | None = None,
        body: str | None = None,
        html_body: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        headers: list[dict[str, Any]] | None = None,
    ) -> dict:
        """Change a draft. What you leave out stays as it is, but of the
        other headers only Reply-To does, and an empty list or text clears
        it; the arguments are gmail_send_message's without thread_id."""
        wire.reachable(to, cc, bcc)
        owner = await self.owner(user_email)
        mail = (await self.draft(owner, draft_id))["message"]

        def kept(given: list[str] | None, name: str) -> list[str]:
            return [wire.header(mail, name)] if given is None else given

        def also(*names: str) -> list[tuple[str, str]]:
            return [(name, wire.header(mail, name)) for name in names]

        if body is None:
            body = "" if html_body else wire.body_of(mail)
        added = also("Reply-To") if headers is None else wire.extra(headers)
        raw = await self.write(
            owner,
            kept(to, "To"),
            wire.header(mail, "Subject") if subject is None else subject,
            body,
            cc=kept(cc, "Cc"),
            bcc=kept(bcc, "Bcc"),
            html=html_body,
            files=(
                await self.carried(owner, mail)
                if attachments is None
                else wire.attached(attachments)
            ),
            headers=[*also("In-Reply-To", "References"), *added],
        )
        message = {"raw": raw, "threadId": mail["threadId"]}
        await self.named(
            owner, "Draft", draft_id, "", {"message": message}, "PUT"
        )
        held = await self.draft(owner, draft_id)
        return {"id": held["id"], "message": wire.message_row(held["message"])}

    @tool()
    async def gmail_send_draft(
        self, draft_id: str, user_email: str | None = None
    ) -> dict:
        """Send a draft."""
        owner = await self.owner(user_email)
        held = await self.draft(owner, draft_id)
        return await self.post(
            owner,
            wire.recipients(held["message"]),
            lambda: self.api(owner, "POST", "drafts/send", {"id": held["id"]}),
        )

    @tool()
    async def gmail_delete_draft(
        self, draft_id: str, user_email: str | None = None
    ) -> dict:
        """Discard a draft."""
        owner = await self.owner(user_email)
        await self.named(owner, "Draft", draft_id, method="DELETE")
        return {"id": draft_id, "deleted": True}

    @tool(hidden_by_default=True)
    async def gmail_list_sent_mail(
        self,
        user_email: str | None = None,
        max_results: int = 100,
        page_token: str | None = None,
    ) -> dict:
        """List what you sent, oldest first, as it was sent, whatever became
        of your copy since."""
        owner = await self.owner(user_email)
        start, sent = wire.token_at(page_token), self.sent.get(owner, [])
        page = sent[start : start + max(1, min(max_results, LISTED))]
        copies = await self.each(
            [row["id"] for row in page], lambda i: self.message(owner, i)
        )
        for row, copy in zip(page, copies, strict=True):
            # Sent, and not read back at the time.
            if copy and "from" not in row:
                row.update(wire.sent_row(copy))
        end = start + len(page)
        return {
            "messages": [
                {
                    **row,
                    "inMailbox": copy
                    and {"labelIds": sorted(copy.get("labelIds", []))},
                }
                for row, copy in zip(page, copies, strict=True)
            ],
            "nextPageToken": str(end) if end < len(sent) else None,
            "resultSizeEstimate": len(sent),
        }

    @tool()
    async def gmail_list_labels(self, user_email: str | None = None) -> dict:
        """List your labels, with how many messages have each."""
        owner = await self.owner(user_email)
        rows = await asyncio.gather(
            *(
                self.label_row(owner, label)
                for label in (await self.labels(owner)).values()
            )
        )
        return {"labels": sorted(rows, key=lambda r: (r["type"], r["name"]))}

    @tool()
    async def gmail_get_label(
        self, label_id: str, user_email: str | None = None
    ) -> dict:
        """Get one label, with how many messages have it."""
        owner = await self.owner(user_email)
        label = await self.named(owner, "Label", label_id)
        return await self.label_row(owner, label)

    @tool()
    async def gmail_create_label(
        self,
        name: str,
        user_email: str | None = None,
        text_color: str | None = None,
        background_color: str | None = None,
        message_list_visibility: Shown = "show",
        label_list_visibility: Listed = "labelShow",
    ) -> dict:
        """Create a label.

        Args:
            name (str): its name; "/" nests it.
            user_email (str | None): your mailbox; "me" or omitted for it.
            text_color (str | None): a hex colour, with background_color.
            background_color (str | None): a hex colour, with text_color.
            message_list_visibility (str): "show" or "hide".
            label_list_visibility (str): "labelShow", "labelShowIfUnread"
                or "labelHide".
        """
        owner = await self.owner(user_email)
        look = shown(
            text_color,
            background_color,
            message_list_visibility,
            label_list_visibility,
        )
        label = await self.api(owner, "POST", "labels", {"name": name})
        self.looks[label["id"]] = look
        return await self.label_row(owner, label)

    @tool()
    async def gmail_update_label(
        self,
        label_id: str,
        user_email: str | None = None,
        name: str | None = None,
        text_color: str | None = None,
        background_color: str | None = None,
        clear_color: bool = False,
        message_list_visibility: Shown | None = None,
        label_list_visibility: Listed | None = None,
    ) -> dict:
        """Rename a label of yours or change how it shows. The arguments are
        gmail_create_label's; clear_color takes its colour away."""
        owner = await self.owner(user_email)
        look = shown(
            text_color,
            background_color,
            message_list_visibility,
            label_list_visibility,
        )
        if name is None and not look and not clear_color:
            raise GmailError(
                400,
                "nothing to update: give name, text_color and "
                "background_color, clear_color, message_list_visibility or "
                "label_list_visibility",
            )
        changed = {} if name is None else {"name": name}
        label = await self.named(
            owner, "Label", label_id, "", changed, "PATCH"
        )
        held = self.looks.setdefault(label["id"], {})
        if clear_color:
            held.pop("color", None)
        held.update(look)
        return await self.label_row(owner, label)

    @tool()
    async def gmail_delete_label(
        self, label_id: str, user_email: str | None = None
    ) -> dict:
        """Delete a label of yours; the messages that had it stay."""
        owner = await self.owner(user_email)
        await self.named(owner, "Label", label_id, method="DELETE")
        self.looks.pop(label_id, None)
        return {"deleted": True, "id": label_id}

    async def profile(self, owner: str) -> Row:
        """A mailbox: whose it is and how much it holds.

        Args:
            owner (str): whose it is.
        """
        held = await self.api(owner, "GET", "profile")
        name = self.names.get(wire.box_key(owner))
        return {
            **{
                k: held[k]
                for k in ("emailAddress", "messagesTotal", "threadsTotal")
            },
            **({"name": name} if name else {}),
        }

    @tool()
    async def gmail_get_profile(self, user_email: str | None = None) -> dict:
        """Get your address, name and how much your mailbox holds."""
        return await self.profile(await self.owner(user_email))

    @tool()
    async def gmail_list_users(self) -> dict:
        """List the mailboxes you can act as: your own."""
        try:
            owner = await self.owner()
        except GmailError as exc:
            logger.debug("the caller has no mailbox (%s)", exc)
            return {"users": []}
        return {"users": [await self.profile(owner)]}

    @tool()
    async def gmail_get_attachment(
        self,
        message_id: str,
        attachment_id: str,
        user_email: str | None = None,
    ) -> CallToolResult:
        """Fetch a file attached to a message, its bytes as a resource
        beside its name and size, or without them, and truncated, above
        5 MiB.

        Args:
            message_id (str): the message.
            attachment_id (str): the attachment's ID, as gmail_read_message
                gives it.
            user_email (str | None): your mailbox; "me" or omitted for it.
        """
        owner = await self.owner(user_email)
        missing = GmailError(
            404, f"Attachment {attachment_id!r} not found on {message_id!r}"
        )
        found = await self.each([message_id], lambda i: self.message(owner, i))
        files = wire.files_of(found[0]) if found[0] else []
        row = next(
            (f for f in files if f["attachmentId"] == attachment_id), None
        )
        if row is None:
            raise missing
        if row["size"] > INLINE:
            reason = {"truncated": True, "reason": "size_exceeds_inline_cap"}
            text = TextContent(type="text", text=json.dumps({**row, **reason}))
            return CallToolResult(content=[text])
        data = await self.bytes_of(owner, message_id, attachment_id)
        at = "/".join(quote(i, safe="") for i in (message_id, attachment_id))
        blob = BlobResourceContents(
            uri=f"gmail:///attachment/{at}",
            mimeType=row["mimeType"],
            blob=base64.b64encode(data).decode(),
        )
        return CallToolResult(
            content=[
                TextContent(type="text", text=json.dumps(row)),
                EmbeddedResource(type="resource", resource=blob),
            ]
        )


def edit(add: list[str] | None, remove: list[str] | None) -> Row:
    """A change of labels as Gmail's API takes one.

    Args:
        add (list[str] | None): the labels to add.
        remove (list[str] | None): the labels to remove.
    """
    return {"addLabelIds": add or [], "removeLabelIds": remove or []}


def few_enough(call: str, ids: list[str]) -> None:
    """Refuse more messages than one call of Gmail's changes.

    Args:
        call (str): the call.
        ids (list[str]): the messages.
    """
    if len(ids) > CHANGED:
        raise GmailError(
            400,
            f"{call} accepts at most {CHANGED} ids per call; got {len(ids)}. "
            "Split the list",
        )


def shown(
    text: str | None,
    background: str | None,
    listed: str | None,
    held: str | None,
) -> Row:
    """How a label is to show, by what its row calls each part.

    Args:
        text (str | None): the text's colour.
        background (str | None): the background's colour.
        listed (str | None): whether its messages show it.
        held (str | None): whether the label list does.
    """
    if bool(text) != bool(background):
        raise GmailError(
            400, "color requires both text_color and background_color"
        )
    look = {
        "messageListVisibility": listed,
        "labelListVisibility": held,
        "color": text and {"textColor": text, "backgroundColor": background},
    }
    return {k: v for k, v in look.items() if v}
