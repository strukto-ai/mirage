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

import importlib
import logging
import os
from dataclasses import dataclass
from datetime import datetime
from types import ModuleType
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from mocks.roster import database
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    create_async_engine,
)
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

# Who Drive's share emails come from; the sharer is in the display name
# and in Reply-To.
SENDER = "drive-shares-dm-noreply@google.com"
LABELS = ("INBOX", "UNREAD", "CATEGORY_UPDATES")
# The plain-text part's opening when the sharer wrote no note.
NOTE = "I've shared an item with you:"
STORED_ONLINE = (
    "It's not an attachment -- it's stored online. To open this item, "
    "just click\nthe link above."
)
DOCUMENT = ("Document", "Google Docs")
SPREADSHEET = ("Spreadsheet", "Google Sheets")
PRESENTATION = ("Presentation", "Google Slides")
# What Drive calls a file of each type in the subject, and the product the
# email says it came through; an Office file is named for the editor that
# opens it.
KINDS = {
    "application/vnd.google-apps.document": DOCUMENT,
    "application/msword": DOCUMENT,
    "application/vnd.openxmlformats-officedocument.wordprocessingml"
    ".document": DOCUMENT,
    "application/vnd.google-apps.spreadsheet": SPREADSHEET,
    "application/vnd.ms-excel": SPREADSHEET,
    "application/vnd.openxmlformats-officedocument.spreadsheetml"
    ".sheet": SPREADSHEET,
    "application/vnd.google-apps.presentation": PRESENTATION,
    "application/vnd.ms-powerpoint": PRESENTATION,
    "application/vnd.openxmlformats-officedocument.presentationml"
    ".presentation": PRESENTATION,
    "application/vnd.google-apps.folder": ("Folder", "Google Drive"),
}
OTHER_KIND = ("File", "Google Drive")
# The link's own parameters the email drops for its own ``usp``.
DROPPED_PARAMS = ("usp", "ouid")
# The benchmark's own delivery into Gmail, which bundle.py copies from its
# Drive server into this env (``MAIL_MODULES`` there).
MAIL = "mocks.benchmark.gsuite.mail"
CLOCK = "mocks.benchmark.BaseService.base_time"


@dataclass(frozen=True)
class Share:
    """One share Drive emails its grantee about.

    Args:
        actor (str): who shared, by address.
        grantee (str): who it was shared with, by address.
        title (str): the file's name.
        mime_type (str): the file's type.
        link (str): the file's ``webViewLink``.
        note (str | None): the sharer's message, None for none.
    """

    actor: str
    grantee: str
    title: str
    mime_type: str
    link: str
    note: str | None = None


def subject(share: Share) -> str:
    """The email's subject, such as ``Spreadsheet shared with you: "X"``.

    Args:
        share (Share): the share.
    """
    noun = KINDS.get(share.mime_type, OTHER_KIND)[0]
    return f'{noun} shared with you: "{share.title}"'


def shared_link(link: str, at: datetime) -> str:
    """The link the email gives, such as ``.../edit?usp=sharing&rtpof=true
    &sd=true&ts=6924f542``: the file's own ``usp`` and ``ouid`` replaced by
    ``usp=sharing`` and the moment it was sent in hex seconds last.

    Args:
        link (str): the file's ``webViewLink``.
        at (datetime): when it is sent.
    """
    url = urlsplit(link)
    kept = [
        (key, value)
        for key, value in parse_qsl(url.query, keep_blank_values=True)
        if key not in DROPPED_PARAMS
    ]
    params = [("usp", "sharing"), *kept, ("ts", f"{int(at.timestamp()):x}")]
    return urlunsplit(url._replace(query=urlencode(params)))


def body(share: Share, at: datetime) -> str:
    """The email's plain-text part: the note, the file and its link.

    Args:
        share (Share): the share.
        at (datetime): when it is sent.
    """
    link = shared_link(share.link, at)
    note = share.note or NOTE
    return f"{note}\n\n{share.title}\n{link}\n\n{STORED_ONLINE}"


def sender_name(name: str, share: Share) -> str:
    """The From header's display name, such as ``Ana Ruiz (via Google
    Sheets)``.

    Args:
        name (str): the sharer's name.
        share (Share): the share.
    """
    return f"{name} (via {KINDS.get(share.mime_type, OTHER_KIND)[1]})"


class Notices:
    """Drive's share emails, landed in the benchmark's Gmail by its own
    delivery, as its Drive server lands its own, but worded as Google's.

    Args:
        engine (AsyncEngine): the database the benchmark's servers share.
        mail (ModuleType): the benchmark's ``gsuite.mail``.
        clock (ModuleType): the benchmark's ``BaseService.base_time``.
    """

    def __init__(
        self, engine: AsyncEngine, mail: ModuleType, clock: ModuleType
    ) -> None:
        self.engine = engine
        self.mail = mail
        self.clock = clock

    @classmethod
    def opened(cls) -> "Notices | None":
        """The env's notices, or None outside an env, where no Gmail
        shares a database with this mock."""
        url = os.environ.get("DATABASE_URL")
        if not url:
            logger.debug("no DATABASE_URL: no Gmail to email a share to")
            return None
        dsn, schema = database(url)
        path = f'"{schema.replace(chr(34), chr(34) * 2)}",public'
        engine = create_async_engine(
            dsn.replace("postgresql://", "postgresql+asyncpg://", 1),
            connect_args={"server_settings": {"search_path": path}},
        )
        return cls(
            engine,
            importlib.import_module(MAIL),
            importlib.import_module(CLOCK),
        )

    async def deliver(self, share: Share, at: datetime) -> list[str]:
        """Email ``share``'s grantee, in one transaction; the mailboxes
        it landed in are returned, none for an address with no mailbox.
        A Gmail that can't take it (not up yet, mid-load, or a database
        that fails) costs a log line, not the share, as it does on the
        benchmark's Drive.

        Args:
            share (Share): the share.
            at (datetime): when it is sent, on the gateway's clock.
        """
        try:
            async with AsyncSession(self.engine) as session, session.begin():
                return await session.run_sync(self.write, share, at)
        except (
            SQLAlchemyError,
            OSError,
            self.mail.WorkspaceUnavailable,
        ) as exc:
            logger.debug("no email to %s for a share (%r)", share.grantee, exc)
            return []

    def write(self, session: Session, share: Share, at: datetime) -> list[str]:
        """``deliver``'s rows, written by the benchmark's ``Mailbox``
        with its clock read as ``at``.

        Args:
            session (Session): the transaction.
            share (Share): the share.
            at (datetime): when it is sent.
        """
        mailbox = self.mail.Mailbox(
            self.engine.sync_engine, component="gdrive"
        )
        name = mailbox.display_name(session, share.actor) or share.actor
        notification = self.mail.Notification(
            kind="drive_share",
            subject=subject(share),
            body=body(share, at),
            from_email=SENDER,
            from_name=sender_name(name, share),
            label_ids=LABELS,
            reply_to=((share.actor, name),),
        )
        token = self.clock.set_now_provider(lambda: at)
        try:
            return mailbox.deliver(
                session, notification, [share.grantee]
            ).delivered
        finally:
            self.clock.reset_now_provider(token)
