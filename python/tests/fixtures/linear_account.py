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

import re
from collections.abc import AsyncIterator
from typing import Any

import pytest_asyncio

from mirage.accessor.linear import LinearAccessor
from mirage.core.linear.config import LinearConfig
from tests.fixtures.kit_fake import KitRun

KEY = "lin_api_unit"
FIXTURE = "unit"
GRAPHQL = "/graphql"
# The unit world's directories, under a mount's root.
ENG = "teams/ENG__Engineering__TEAM1"
ISSUE_DIR = f"{ENG}/issues/ENG-1__ISSUE1"
# The operation a GraphQL document names, as the fake routes it.
OPERATION = re.compile(r"(?:query|mutation)\s+(\w+)")


class LinearAccount:
    """One Linear workspace on the integ Linear fake, in the world a
    fixture seeds, and the reads a test checks it by.

    The unit world (integ/fixtures/linear/unit.json): Engineering (TEAM1,
    ENG) with states Todo (ST1) and In Review (ST2), labels bug (L1) and
    chore (L2), member Alice (USER1), project Mount (PROJ1), cycle Cycle 1
    (CYC1), document Spec (DOC1), and issues ENG-1 (ISSUE1: Alice's,
    labelled bug, in Mount and Cycle 1, one comment CMT1) and ENG-2
    (ISSUE2, labelled chore and bug); Finance (TEAM2, FIN) with member Eve (U9)
    and issue FIN-9 (ISSUE9). The search world (search.json): Engineering
    (T1) with ENG-1 "Fix the login page" (Todo), ENG-2 "Write release
    notes" (Blocked), ENG-3 "Docs" (a link in its description) and
    documents Search plan (D1) and Runbook (D2).

    Args:
        origin (str): the Linear fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.run = KitRun(origin, {"Authorization": KEY})
        self._accessors: list[LinearAccessor] = []

    async def reset(self, fixture: str = FIXTURE) -> None:
        """Seed the run afresh with a fixture's world and record its
        requests.

        Args:
            fixture (str): the fixture under integ/fixtures/linear/.
        """
        await self.run.call("POST", "/reset", json={"fixture": fixture})
        await self.run.record_requests()

    def fields(self, **overrides: Any) -> dict[str, Any]:
        """A mount config's fields on the workspace.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return {"api_key": KEY, "base_url": f"{self.run.url}{GRAPHQL}"} | (
            overrides
        )

    def config(self, **overrides: Any) -> LinearConfig:
        """A mount config on the workspace.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return LinearConfig(**self.fields(**overrides))

    def accessor(self, **overrides: Any) -> LinearAccessor:
        """A Mirage accessor on the workspace, closed with the account.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        accessor = LinearAccessor(self.config(**overrides))
        self._accessors.append(accessor)
        return accessor

    async def ask(self, operation: str, **variables: Any) -> dict[str, Any]:
        """The data Linear answers one operation with, asked as another
        client does.

        Args:
            operation (str): the operation's name, ``TeamIssues`` and the
                like.
            **variables (Any): its variables.
        """
        answer = await self.run.call(
            "POST",
            GRAPHQL,
            json={"query": f"query {operation} {{ }}", "variables": variables},
        )
        return answer["data"]

    async def asked(self) -> list[tuple[str, dict[str, Any]]]:
        """Each operation asked since recording started, with its
        variables."""
        found = []
        for body in await self.run.bodies("POST", GRAPHQL):
            match = OPERATION.search(body.get("query") or "")
            name = match.group(1) if match else ""
            found.append((name, body.get("variables") or {}))
        return found

    async def count(self, operation: str) -> int:
        """How many times ``operation`` was asked since recording started.

        Args:
            operation (str): the operation's name.
        """
        return sum(1 for name, _ in await self.asked() if name == operation)

    async def close(self) -> None:
        """Close every accessor it handed out and drop the run."""
        for accessor in self._accessors:
            await accessor.close()
        await self.run.close()


@pytest_asyncio.fixture
async def linear_account(linear_origin: str) -> AsyncIterator[LinearAccount]:
    """A Linear workspace of the test's own, seeded with the unit world."""
    account = LinearAccount(linear_origin)
    await account.reset()
    yield account
    await account.close()
