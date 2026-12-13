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

from mirage.accessor.trello import TrelloAccessor
from mirage.core.trello.config import TrelloConfig
from tests.fixtures.simworld_server import Run

KEY = "unit-key"
TOKEN = "unit-token"
FIXTURE = "unit"
WORKSPACES = "/members/me/organizations"
BOARDS = "/organizations/:workspace/boards"
BOARD = "/boards/:board"
LISTS = "/boards/:board/lists"
LIST = "/lists/:list"
CARDS = "/lists/:list/cards"
CARD = "/cards/:card"
ACTIONS = "/cards/:card/actions"
SEARCH = "/search"
# The unit world's directories, under a mount's root.
ACME = "workspaces/Acme__w1"
ROADMAP = f"{ACME}/boards/Roadmap__b1"
DOING = f"{ROADMAP}/lists/Doing__l1"
FIX_BUG = f"{DOING}/cards/fix_bug__c1"
# What each lookup the event hook makes is called, by its route.
LOOKUPS = {
    WORKSPACES: "workspaces",
    BOARD: "board",
    CARD: "card",
    LIST: "list",
}


class TrelloAccount:
    """One Trello account on the integ Trello fake, in the world a fixture
    seeds, and the reads a test checks it by.

    The unit world (integ/fixtures/trello/unit/): workspace Acme (w1)
    with board Roadmap (b1: members alice m1 and bob m2, label bug lb1)
    and Secret (b2: list Todo l9, card Payroll c9); Roadmap's list Doing
    (l1) holds fix bug (c1, alice's, labelled bug, with two comments, the
    newer first), Write notes (c2) and Docs (c3), each with a link in its
    description, and Done (l2) is empty. Workspace
    Beta (w2) holds board Ideas (b3, list Next l3, card Plan c5). The
    events world
    (events.json): Acme's Roadmap with To Do (l1, card Ship it c1) and
    Done (l2).

    Args:
        origin (str): the Trello fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.run = Run(origin, {})
        self._accessors: list[TrelloAccessor] = []

    async def reset(self, fixture: str = FIXTURE) -> None:
        """Seed the run afresh with a fixture's world and record its
        requests.

        Args:
            fixture (str): the fixture under integ/fixtures/trello/.
        """
        await self.run.call("POST", "/reset", json={"fixture": fixture})
        await self.run.record_requests()

    def fields(self, **overrides: Any) -> dict[str, Any]:
        """A mount config's fields on the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return {
            "api_key": KEY,
            "api_token": TOKEN,
            "base_url": self.run.url,
        } | overrides

    def config(self, **overrides: Any) -> TrelloConfig:
        """A mount config on the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return TrelloConfig(**self.fields(**overrides))

    def accessor(self, **overrides: Any) -> TrelloAccessor:
        """A Mirage accessor on the account, closed with the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        accessor = TrelloAccessor(self.config(**overrides))
        self._accessors.append(accessor)
        return accessor

    async def card(self, card_id: str) -> dict[str, Any]:
        """A card, as Trello answers it.

        Args:
            card_id (str): the card's id.
        """
        return await self.run.call("GET", f"/cards/{card_id}")

    async def workspace(self, workspace_id: str) -> dict[str, Any]:
        """A workspace, as Trello lists it.

        Args:
            workspace_id (str): the workspace's id.
        """
        listed = await self.run.call("GET", "/members/me/organizations")
        return next(w for w in listed if w["id"] == workspace_id)

    async def update_card(self, card_id: str, **fields: str) -> None:
        """Change a card, as another client does.

        Args:
            card_id (str): the card's id.
            **fields (str): what Trello's update takes, by name.
        """
        await self.run.call("PUT", f"/cards/{card_id}", params=fields)

    async def searches(self) -> list[str]:
        """The query of each search asked since recording started."""
        return [p["query"] for p in await self.run.params("GET", SEARCH)]

    async def answer_searches(self, *bodies: Any) -> None:
        """Answer the next searches, in order, with ``bodies``: Trello's
        own JSON, or bytes it sent as written.

        Args:
            *bodies (Any): one answer for each search.
        """
        for body in bodies:
            await self.run.answer_next("GET", SEARCH, 200, body)

    async def lookups(self) -> list[str]:
        """Each workspace, board, card and list lookup since recording
        started: ``workspaces``, or ``board <id>`` and the like."""
        listed = await self.run.call("GET", "/_world/requests")
        named = []
        for r in listed["requests"]:
            name = LOOKUPS.get(r["route"]) if r["method"] == "GET" else None
            if name == "workspaces":
                named.append(name)
            elif name is not None:
                named.append(f"{name} {r['path'].rsplit('/', 1)[-1]}")
        return named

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
        """Close every accessor it handed out and drop the run."""
        for accessor in self._accessors:
            await accessor.close()
        await self.run.close()


@pytest_asyncio.fixture
async def trello_account(trello_origin: str) -> AsyncIterator[TrelloAccount]:
    """A Trello account of the test's own, seeded with the unit world."""
    account = TrelloAccount(trello_origin)
    await account.reset()
    yield account
    await account.close()
