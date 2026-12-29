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

import logging
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from mocks.company import Company
from sqlalchemy.exc import OperationalError

AT = datetime(2026, 7, 1, 14, tzinfo=UTC)


def company(kept: list, *, mailbox: type) -> Company:
    """A company whose modules keep what they are told.

    Args:
        kept (list): where they keep it.
        mailbox (type): the ``Mailbox`` of its mail.
    """

    class Roster:
        """The contacts a server adds to."""

        def __init__(self, engine: Any, component: str) -> None:
            self.component = component

        def ensure_if_available(self, session: Any, met: list) -> None:
            """Keep who was met.

            Args:
                session (Any): the transaction.
                met (list): who.
            """
            kept.append((self.component, met))

    clock = SimpleNamespace(
        set_now_provider=lambda now: kept.append(("clock", now())) or "token",
        reset_now_provider=lambda token: kept.append(("reset", token)),
    )
    return Company(
        SimpleNamespace(sync_engine=None),
        SimpleNamespace(Mailbox=mailbox),
        None,
        SimpleNamespace(ContactsRoster=Roster),
        clock,
    )


def test_an_events_guests_are_met_and_mailed_at_the_companys_time():
    kept = []

    class Mailbox:
        """Everyone's mail."""

        def __init__(self, engine: Any, component: str) -> None:
            self.component = component

        def notify_if_available(self, session: Any, **mail: str) -> None:
            """Keep a mail.

            Args:
                session (Any): the transaction.
                **mail (str): the mail.
            """
            kept.append((self.component, mail))

    company(kept, mailbox=Mailbox).note(
        None, ["a@y.com"], [{"kind": "calendar_invite"}], AT
    )
    assert kept == [
        ("clock", AT),
        ("gcal", ["a@y.com"]),
        ("gcal", {"kind": "calendar_invite"}),
        ("reset", "token"),
    ]


def test_the_clock_is_put_back_when_a_mail_fails():
    kept = []

    class Mailbox:
        """No one's mail."""

        def __init__(self, engine: Any, component: str) -> None:
            raise RuntimeError(component)

    with pytest.raises(RuntimeError):
        company(kept, mailbox=Mailbox).note(None, [], [], AT)
    assert kept[-1] == ("reset", "token")


async def test_an_event_stands_when_its_mail_cannot_be_written(caplog):
    told = company([], mailbox=object)

    async def down(*args: Any) -> None:
        raise OperationalError("SELECT secret", {}, OSError("secret"))

    told.run = down
    await told.tell(["a@y.com"], [], AT)
    [line] = caplog.records
    assert line.levelno == logging.WARNING
    assert "secret" not in line.getMessage()
