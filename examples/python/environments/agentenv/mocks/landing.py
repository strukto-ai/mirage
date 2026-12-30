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

from collections.abc import Iterable
from datetime import datetime
from typing import Any

from mocks.company import Company
from sqlalchemy import select
from sqlalchemy.orm import Session

Row = dict[str, Any]


class Landing(Company):
    """The tables the benchmark's other servers know Gmail by. Drive's
    shares and Calendar's invitations write their mail straight into them,
    so this env keeps them, in the benchmark's own shape, and carries what
    lands there to the mock.

    Args:
        *shared (Any): what ``Company`` takes.
    """

    def __init__(self, *shared: Any) -> None:
        super().__init__(*shared)
        self.seen: set[str] = set()

    def mailbox(self) -> Any:
        """The benchmark's mailboxes, reached as Gmail itself does."""
        return self.mail.Mailbox(
            self.engine.sync_engine, component="gmail", owner=True
        )

    async def fill(self, users: Iterable[Row]) -> None:
        """Start over with the mailboxes of ``users``, open to the other
        servers' mail once there are any.

        Args:
            users (Iterable[Row]): each one's ``emailAddress`` and ``name``.
        """
        await self.run(self.write, list(users))
        self.seen.clear()

    def write(self, session: Session, users: list[Row]) -> None:
        """``fill``'s rows, all in one transaction, so no server finds the
        tables half filled.

        Args:
            session (Session): the transaction.
            users (list[Row]): the mailboxes' owners.
        """
        box = self.mailbox()
        tables = box.users.metadata
        tables.create_all(session.connection())
        for table in tables.sorted_tables:
            session.execute(table.delete())
        if not users:
            return
        session.execute(
            box.users.insert(),
            [
                {"email_address": u["emailAddress"], "name": u.get("name")}
                for u in users
            ],
        )
        session.execute(
            box.contract.insert().values(
                name=self.mail.CONTRACT_NAME,
                version=self.mail.CONTRACT_VERSION,
            )
        )

    async def arrived(self) -> list[Row]:
        """The mail that landed and is not ``seen`` yet, oldest first."""
        return await self.run(self.unseen)

    def unseen(self, session: Session) -> list[Row]:
        """``arrived``'s rows.

        Args:
            session (Session): the transaction.
        """
        rows = self.mailbox().messages
        found = session.execute(
            select(rows)
            .where(rows.c.id.not_in(self.seen))
            .order_by(rows.c.internal_date, rows.c.id)
        )
        return [dict(row) for row in found.mappings()]

    async def reached(
        self, sender: str, addresses: list[str], at: datetime
    ) -> list[str]:
        """Note who a mail goes to, as the benchmark's Gmail does: an
        account with no mailbox yet gets one, and an address the company
        never met becomes a contact.

        Args:
            sender (str): whose mail it is.
            addresses (list[str]): who it goes to.
            at (datetime): when it is sent.

        Returns:
            list[str]: the mailboxes it reaches, its sender's among them.
        """
        return await self.run(self.deliver, sender, addresses, at)

    def deliver(
        self,
        session: Session,
        sender: str,
        addresses: list[str],
        at: datetime,
    ) -> list[str]:
        """``reached``'s rows.

        Args:
            session (Session): the transaction.
            sender (str): whose mail it is.
            addresses (list[str]): who it goes to.
            at (datetime): when it is sent.
        """
        box = self.mailbox()
        token = self.clock.set_now_provider(lambda: at)
        try:
            boxes = [box.recipient(session, a) for a in (sender, *addresses)]
            self.contacts.ContactsRoster(
                self.engine.sync_engine, component="gmail"
            ).ensure_if_available(
                session, [a for a in addresses if a.lower() != sender.lower()]
            )
        finally:
            self.clock.reset_now_provider(token)
        return [b for b in boxes if b]
