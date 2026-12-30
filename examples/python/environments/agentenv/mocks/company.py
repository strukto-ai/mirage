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
from collections.abc import Callable, Iterable
from datetime import datetime
from types import ModuleType
from typing import Any, Self

from mocks.notice import CLOCK, MAIL
from mocks.roster import database
from sqlalchemy import MetaData
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    create_async_engine,
)
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

ACCOUNTS = "mocks.benchmark.gsuite.accounts"
CONTACTS = "mocks.benchmark.gsuite.contacts"

Row = dict[str, Any]


class Company:
    """What the benchmark's Google servers know of each other: the
    database they share, with who has an account, everyone's mail and
    everyone's contacts, reached by the benchmark's own modules.

    Args:
        engine (AsyncEngine): the database the benchmark's servers share.
        mail (ModuleType): the benchmark's ``gsuite.mail``.
        accounts (ModuleType): its ``gsuite.accounts``.
        contacts (ModuleType): its ``gsuite.contacts``.
        clock (ModuleType): its ``BaseService.base_time``.
    """

    def __init__(
        self,
        engine: AsyncEngine,
        mail: ModuleType,
        accounts: ModuleType,
        contacts: ModuleType,
        clock: ModuleType,
    ) -> None:
        self.engine = engine
        self.mail = mail
        self.accounts = accounts
        self.contacts = contacts
        self.clock = clock

    @classmethod
    def opened(cls) -> Self | None:
        """The shared database, None outside an env, which has none."""
        url = os.environ.get("DATABASE_URL")
        if not url:
            logger.debug("no DATABASE_URL: no other Google server here")
            return None
        dsn, schema = database(url)
        path = f'"{schema.replace(chr(34), chr(34) * 2)}",public'
        engine = create_async_engine(
            dsn.replace("postgresql://", "postgresql+asyncpg://", 1),
            connect_args={"server_settings": {"search_path": path}},
        )
        return cls(
            engine,
            *map(importlib.import_module, (MAIL, ACCOUNTS, CONTACTS, CLOCK)),
        )

    async def run(self, work: Callable[..., Any], *args: Any) -> Any:
        """Do ``work`` in one transaction.

        Args:
            work (Callable[..., Any]): what takes the session.
            *args (Any): what else it takes.
        """
        async with AsyncSession(self.engine) as session, session.begin():
            return await session.run_sync(work, *args)

    async def rostered(self, address: str) -> bool:
        """Whether an address has a Google account in the company, whatever
        server knows it.

        Args:
            address (str): the address.
        """
        return await self.run(self.names, address)

    def names(self, session: Session, address: str) -> bool:
        """``rostered``'s answer.

        Args:
            session (Session): the transaction.
            address (str): the address.
        """
        own = self.accounts.accounts_table(MetaData())
        roster = self.accounts.GoogleRoster(self.engine.sync_engine, own)
        return roster.names(session, address)

    async def tell(
        self, met: Iterable[str], mails: Iterable[Row], at: datetime
    ) -> None:
        """Note who an event invites, and mail them, as the benchmark's
        Calendar does: an address the company never met becomes a contact.
        The event stands when the database fails, and only a log line says
        so.

        Args:
            met (Iterable[str]): who the event invites.
            mails (Iterable[Row]): each mail, as the benchmark's
                ``Mailbox.notify`` takes one.
            at (datetime): when.
        """
        try:
            await self.run(self.note, list(met), list(mails), at)
        except (SQLAlchemyError, OSError) as exc:
            logger.warning("an event's mail was not sent (%s)", type(exc))

    def note(
        self,
        session: Session,
        met: list[str],
        mails: list[Row],
        at: datetime,
    ) -> None:
        """``tell``'s rows.

        Args:
            session (Session): the transaction.
            met (list[str]): who the event invites.
            mails (list[Row]): the mails.
            at (datetime): when.
        """
        token = self.clock.set_now_provider(lambda: at)
        try:
            self.contacts.ContactsRoster(
                self.engine.sync_engine, component="gcal"
            ).ensure_if_available(session, met)
            box = self.mail.Mailbox(self.engine.sync_engine, component="gcal")
            for mail in mails:
                box.notify_if_available(session, **mail)
        finally:
            self.clock.reset_now_provider(token)
