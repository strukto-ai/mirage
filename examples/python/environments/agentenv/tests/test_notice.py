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

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from mocks.notice import (
    SENDER,
    Notices,
    Share,
    body,
    sender_name,
    shared_link,
    snippet,
    subject,
)
from sqlalchemy import (
    Column,
    MetaData,
    String,
    Table,
    Text,
    create_engine,
    select,
    text,
)
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.orm import Session

SHEET = "application/vnd.google-apps.spreadsheet"
DOC = "application/vnd.google-apps.document"
FOLDER = "application/vnd.google-apps.folder"
# When a real share email in May 2025 was sent: its link's ts, in hex.
SENT = datetime(2025, 5, 17, 23, 55, 57, tzinfo=UTC)
TRACKER = Share(
    actor="brooke.phillips@starpm.com",
    grantee="alicia.vega@starpm.com",
    role="writer",
    title="Availability tracker",
    mime_type=SHEET,
    link="https://docs.google.com/spreadsheets/d/S1/edit",
)


@dataclass
class Notification:
    kind: str
    subject: str
    body: str
    from_email: str
    from_name: str
    label_ids: tuple
    reply_to: tuple


@dataclass
class Clock:
    provider: Callable[[], datetime] | None = None
    tokens: list = field(default_factory=list)

    def set_now_provider(self, provider):
        self.provider = provider
        self.tokens.append("set")
        return "token"

    def reset_now_provider(self, token):
        self.provider = None
        self.tokens.append(token)


class WorkspaceUnavailable(RuntimeError):
    pass


# The two tables of the benchmark's Gmail a delivery writes a preview to.
TABLES = MetaData()
MESSAGES = Table(
    "gmail_messages",
    TABLES,
    Column("id", String, primary_key=True),
    Column("thread_id", String),
    Column("snippet", Text),
)
THREADS = Table(
    "gmail_threads",
    TABLES,
    Column("id", String, primary_key=True),
    Column("snippet", Text),
)


def stand_in_mail(clock: Clock, delivered: list) -> SimpleNamespace:
    class Mailbox:
        messages = MESSAGES
        threads = THREADS

        def __init__(self, engine, *, component):
            assert component == "gdrive"

        def display_name(self, session, email):
            return {"brooke.phillips@starpm.com": "Brooke Anne Phillips"}.get(
                email
            )

        def deliver(self, session, notification, recipients):
            delivered.append((notification, recipients, clock.provider()))
            ids = [f"m{n}" for n, _ in enumerate(recipients)]
            for message_id in ids:
                thread = f"t-{message_id}"
                session.execute(
                    THREADS.insert().values(
                        id=thread, snippet=notification.body
                    )
                )
                session.execute(
                    MESSAGES.insert().values(
                        id=message_id,
                        thread_id=thread,
                        snippet=notification.body,
                    )
                )
            return SimpleNamespace(delivered=list(recipients), message_ids=ids)

    return SimpleNamespace(
        Mailbox=Mailbox,
        Notification=Notification,
        WorkspaceUnavailable=WorkspaceUnavailable,
    )


@pytest.mark.parametrize(
    "mime_type, noun, product",
    [
        ("application/vnd.google-apps.document", "Document", "Google Docs"),
        (SHEET, "Spreadsheet", "Google Sheets"),
        (
            "application/vnd.google-apps.presentation",
            "Presentation",
            "Google Slides",
        ),
        ("application/vnd.google-apps.folder", "Folder", "Google Drive"),
        (
            "application/vnd.openxmlformats-officedocument"
            ".wordprocessingml.document",
            "Document",
            "Google Docs",
        ),
        ("application/vnd.ms-excel", "Spreadsheet", "Google Sheets"),
        ("application/pdf", "File", "Google Drive"),
    ],
)
def test_a_share_email_is_named_as_drive_names_the_files_kind(
    mime_type, noun, product
):
    share = Share("a@x", "b@x", "writer", "Lease", mime_type, "https://x")

    assert subject(share) == f'{noun} shared with you: "Lease"'
    assert sender_name("Ana Ruiz", share) == f"Ana Ruiz (via {product})"


def test_a_share_emails_text_is_drives_with_the_link_stamped_when_sent():
    assert body(TRACKER, SENT) == (
        "I've shared an item with you:\n\n"
        "Availability tracker\n"
        "https://docs.google.com/spreadsheets/d/S1/edit?usp=sharing&ts=6829220d"
        "\n\nIt's not an attachment -- it's stored online. To open this item,"
        " just click\nthe link above."
    )
    noted = Share(**{**TRACKER.__dict__, "note": "For Thursday"})
    assert body(noted, SENT).startswith(
        "For Thursday\n\nAvailability tracker\n"
    )


@pytest.mark.parametrize(
    "link, shared",
    [
        (
            "https://docs.google.com/document/d/D1/edit?usp=drivesdk",
            "https://docs.google.com/document/d/D1/edit?usp=sharing"
            "&ts=6829220d",
        ),
        (
            "https://docs.google.com/document/d/D1/edit?usp=drivesdk"
            "&ouid=105&rtpof=true&sd=true",
            "https://docs.google.com/document/d/D1/edit?usp=sharing"
            "&rtpof=true&sd=true&ts=6829220d",
        ),
        (
            "https://drive.google.com/drive/folders/F1",
            "https://drive.google.com/drive/folders/F1?usp=sharing"
            "&ts=6829220d",
        ),
    ],
)
def test_a_share_emails_link_trades_the_files_usp_for_sharing(link, shared):
    assert shared_link(link, SENT) == shared


@pytest.mark.parametrize(
    "share, name, preview",
    [
        (
            Share(
                "ruth.okonkwo@starpm.com",
                "b@x",
                "writer",
                "Agent Memory Panelist",
                DOC,
                "https://x",
            ),
            "Ruth Okonkwo",
            "Ruth Okonkwo shared a document Ruth Okonkwo"
            " (ruth.okonkwo@starpm.com) has invited you to edit the following"
            " document: Agent Memory Panelist Open Does this item look"
            " suspicious? Block sender Google LLC,",
        ),
        (
            Share(
                "m.delgado@starpm.com",
                "b@x",
                "writer",
                "Kumo Letterhead",
                DOC,
                "https://x",
            ),
            "Maria Delgado",
            "Maria Delgado shared a document Maria Delgado"
            " (m.delgado@starpm.com) has invited you to edit the following"
            " document: Kumo Letterhead Open Does this item look suspicious?"
            " Block sender Google LLC, 1600",
        ),
    ],
)
def test_a_share_emails_preview_is_its_html_parts_text_cut_at_a_word(
    share, name, preview
):
    assert snippet(share, name) == preview


@pytest.mark.parametrize(
    "role, mime_type, invited",
    [
        ("commenter", DOC, "to comment on the following document:"),
        ("reader", DOC, "to view the following document:"),
        ("reader", FOLDER, "to view the following shared folder:"),
        ("writer", FOLDER, "to contribute to the following shared folder:"),
    ],
)
def test_a_share_emails_preview_says_what_the_role_lets_one_do(
    role, mime_type, invited
):
    share = Share("a@x", "b@x", role, "Lease", mime_type, "https://x")

    assert invited in snippet(share, "Ana")


def test_a_share_lands_from_drive_with_reply_to_the_sharer_on_the_worlds_clock():
    clock, delivered = Clock(), []
    engine = create_engine("sqlite://")
    TABLES.create_all(engine)
    notices = Notices(
        SimpleNamespace(sync_engine=engine),
        stand_in_mail(clock, delivered),
        clock,
    )

    with Session(engine) as session:
        landed = notices.write(session, TRACKER, SENT)
        previews = session.execute(
            select(MESSAGES.c.snippet).union_all(select(THREADS.c.snippet))
        ).scalars()
        assert set(previews) == {snippet(TRACKER, "Brooke Anne Phillips")}

    notification, recipients, now = delivered[0]
    assert landed == ["alicia.vega@starpm.com"]
    assert recipients == ["alicia.vega@starpm.com"]
    assert now == SENT
    assert clock.tokens == ["set", "token"]
    assert notification.from_email == SENDER
    assert notification.from_name == "Brooke Anne Phillips (via Google Sheets)"
    assert notification.reply_to == (
        ("brooke.phillips@starpm.com", "Brooke Anne Phillips"),
    )
    assert (
        notification.subject
        == 'Spreadsheet shared with you: "Availability tracker"'
    )
    assert notification.label_ids == ("INBOX", "UNREAD", "CATEGORY_UPDATES")


class Unreachable:
    """A stand-in ``Mailbox`` that reads the directory first, as the
    benchmark's does, from a database that isn't there."""

    def __init__(self, engine, *, component):
        pass

    def display_name(self, session, email):
        return session.execute(text("SELECT 1")).scalar()


class Withdrawn(Unreachable):
    """A stand-in ``Mailbox`` whose Gmail is mid-load."""

    def display_name(self, session, email):
        raise WorkspaceUnavailable("the mailbox contract is withdrawn")


@pytest.mark.parametrize("mailbox", [Unreachable, Withdrawn])
async def test_a_gmail_that_cannot_take_a_share_costs_the_email_not_the_share(
    mailbox,
):
    engine = create_async_engine("postgresql+asyncpg://u:p@127.0.0.1:1/none")
    mail = SimpleNamespace(
        Mailbox=mailbox,
        Notification=Notification,
        WorkspaceUnavailable=WorkspaceUnavailable,
    )

    assert await Notices(engine, mail, Clock()).deliver(TRACKER, SENT) == []
    await engine.dispose()


def test_outside_an_env_no_gmail_is_written_to(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)

    assert Notices.opened() is None


def test_an_env_laid_without_the_benchmarks_mail_writes_no_email(
    monkeypatch,
):
    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@db:5432/agentenv")

    assert Notices.opened() is None
