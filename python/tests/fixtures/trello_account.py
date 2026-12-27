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

from collections.abc import AsyncIterator
from typing import Any

import pytest_asyncio

from mirage.core.trello.client import TrelloClient
from mirage.core.trello.config import TrelloConfig
from tests.fixtures.simworld_server import FIXTURES, Run

KEY = "unit-key"
TOKEN = "unit-token"
FIXTURE = "unit"
BOARDS = "/organizations/:workspace/boards"
LIST = "/lists/:list"
CARD = "/cards/:card"


class TrelloAccount:
    """One Trello account on the integ Trello fake, in the world a fixture
    seeds, and the reads a test checks it by.

    The unit world (integ/fixtures/trello/unit/): workspace Acme (w1)
    with board Roadmap (b1: members alice m1 and bob m2, label bug lb1)
    and Secret (b2: list Todo l9, card Payroll c9); Roadmap's list Doing
    (l1) holds fix bug (c1, alice's, labelled bug, with two comments, the
    newer first), Write notes (c2) and Docs (c3), each with a link in its
    description, and Done (l2) is empty. Workspace
    Beta (w2) holds board Ideas (b3, list Next l3, card Plan c5).

    Args:
        origin (str): the Trello fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.run = Run(origin, {})
        self._clients: list[TrelloClient] = []

    async def reset(self, fixture: str = FIXTURE) -> None:
        """Seed the run afresh with a fixture's world and record its
        requests.

        Args:
            fixture (str): the fixture under integ/fixtures/trello/.
        """
        await self.run.reset(world=FIXTURES / "trello" / fixture)
        await self.run.record_requests()

    def fields(self, **overrides: Any) -> dict[str, Any]:
        """A CLI config's fields on the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return {
            "api_key": KEY,
            "api_token": TOKEN,
            "base_url": self.run.url,
        } | overrides

    def config(self, **overrides: Any) -> TrelloConfig:
        """A CLI config on the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return TrelloConfig(**self.fields(**overrides))

    def client(self, **overrides: Any) -> TrelloClient:
        """A Mirage client on the account, closed with the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        client = TrelloClient(self.config(**overrides))
        self._clients.append(client)
        return client

    async def card(self, card_id: str) -> dict[str, Any]:
        """A card, as Trello answers it.

        Args:
            card_id (str): the card's id.
        """
        return await self.run.call("GET", f"/cards/{card_id}")

    async def paths(self, route: str, method: str = "GET") -> list[str]:
        """The path of each request to ``route`` since recording started.

        Args:
            route (str): the route as the fake declares it.
            method (str): the HTTP method.
        """
        listed = await self.run.call("GET", "/_world/requests")
        return [
            r["path"]
            for r in listed["requests"]
            if r["method"] == method and r["route"] == route
        ]

    async def writes(self) -> list[str]:
        """Each request since recording started that was not a read, as
        ``METHOD path``."""
        return [
            r for r in await self.run.requests() if not r.startswith("GET ")
        ]

    async def count(self, route: str, method: str = "GET") -> int:
        """How many requests went to ``route`` since recording started.

        Args:
            route (str): the route as the fake declares it.
            method (str): the HTTP method.
        """
        return len(await self.run.params(method, route))

    async def close(self) -> None:
        """Close every client it handed out and drop the run."""
        for client in self._clients:
            await client.close()
        await self.run.close()


@pytest_asyncio.fixture
async def trello_account(trello_origin: str) -> AsyncIterator[TrelloAccount]:
    """A Trello account of the test's own, seeded with the unit world."""
    account = TrelloAccount(trello_origin)
    await account.reset()
    yield account
    await account.close()
