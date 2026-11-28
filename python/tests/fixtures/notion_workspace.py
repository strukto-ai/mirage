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

from mirage.accessor.notion import NotionAccessor
from mirage.core.notion.config import NotionConfig
from tests.fixtures.kit_fake import KitRun

TOKEN = "ntn_unit"
FIXTURE = "unit"
PAGE = "/v1/pages/:id"
DATABASE = "/v1/databases/:id"
DATA_SOURCE = "/v1/data_sources/:id"
CHILDREN = "/v1/blocks/:id/children"
QUERY = "/v1/data_sources/:id/query"
SEARCH = "/v1/search"
# The unit world's ids (integ/fixtures/notion/unit.json).
TOP = "aaaa1111-2222-3333-4444-555566667777"
LONG = "bbbb2222-3333-4444-5555-666677778888"
LONG_TITLE = "会議" * 100
DB = "db000000-0000-4000-8000-000000000123"
SOURCE = "d5000000-0000-4000-8000-000000000123"
OTHER_DB = "db000000-0000-4000-8000-000000000999"
ROW = "a0000000-0000-4000-8000-000000000456"
OTHER_ROW = "a0000000-0000-4000-8000-000000000999"
CHILD = "c0000000-0000-4000-8000-000000000789"
DB_DIR = f"/databases/Tasks__{DB}"
SOURCE_DIR = f"{DB_DIR}/Tasks__{SOURCE}"
ROW_DIR = f"{SOURCE_DIR}/Row-A__{ROW}"


class NotionWorkspace:
    """One Notion workspace on the integ Notion fake, in the world a
    fixture seeds, and the reads a test checks it by.

    The unit world (integ/fixtures/notion/unit.json): top pages Top1 (with
    a paragraph and a child page whose title runs 200 characters), Demo
    page and Roadmap; database Tasks (its one data source holding row
    Row-A, Priority 2, with child page Child) and database Other (holding
    another Row-A). The events world (events.json): page Plans with child
    page Q4 and, inside a toggle, Aside; database Tasks with row Fix bug.

    Args:
        origin (str): the Notion fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.run = KitRun(origin, {"Authorization": f"Bearer {TOKEN}"})
        self._accessors: list[NotionAccessor] = []

    async def reset(self, fixture: str = FIXTURE) -> None:
        """Seed the run afresh with a fixture's world, under the token, and
        record its requests.

        Args:
            fixture (str): the fixture under integ/fixtures/notion/.
        """
        await self.run.call(
            "POST", "/reset", json={"fixture": fixture, "tenants": [TOKEN]}
        )
        await self.run.record_requests()

    def config(self, **overrides: Any) -> NotionConfig:
        """A mount config on the workspace.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        fields: dict[str, Any] = {
            "api_key": TOKEN,
            "base_url": f"{self.run.url}/v1",
        }
        return NotionConfig(**(fields | overrides))

    def accessor(self, **overrides: Any) -> NotionAccessor:
        """A Mirage accessor on the workspace, closed with the workspace.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        accessor = NotionAccessor(self.config(**overrides))
        self._accessors.append(accessor)
        return accessor

    async def get(self, kind: str, object_id: str) -> dict[str, Any]:
        """An object as Notion answers it.

        Args:
            kind (str): ``pages``, ``databases`` or ``data_sources``.
            object_id (str): its id.
        """
        return await self.run.call("GET", f"/v1/{kind}/{object_id}")

    async def trash(self, page_id: str) -> None:
        """Move a page to the trash, as another client does. The run
        reloads, which restarts the recording.

        Args:
            page_id (str): the page's id.
        """
        await self.run.execute(
            "UPDATE NotionPage SET inTrash = 1 WHERE id = ?", page_id
        )
        await self.run.record_requests()

    async def paths(self, route: str, method: str = "GET") -> list[str]:
        """The path of each request to ``route`` since recording started.

        Args:
            route (str): the route as the fake declares it.
            method (str): the HTTP method.
        """
        listed = await self.run.call("GET", "/_kit/requests")
        return [
            r["path"]
            for r in listed["requests"]
            if r["method"] == method and r["route"] == route
        ]

    async def count(self, route: str, method: str = "GET") -> int:
        """How many requests went to ``route`` since recording started.

        Args:
            route (str): the route as the fake declares it.
            method (str): the HTTP method.
        """
        return len(await self.paths(route, method))

    async def close(self) -> None:
        """Close every accessor it handed out and drop the run."""
        for accessor in self._accessors:
            await accessor.close()
        await self.run.close()


@pytest_asyncio.fixture
async def notion_workspace(
    notion_origin: str,
) -> AsyncIterator[NotionWorkspace]:
    """A Notion workspace of the test's own, seeded with the unit world."""
    workspace = NotionWorkspace(notion_origin)
    await workspace.reset()
    yield workspace
    await workspace.close()


@pytest_asyncio.fixture
async def notion_accessor(
    notion_workspace: NotionWorkspace,
) -> AsyncIterator[NotionAccessor]:
    """A Mirage accessor on the test's Notion workspace."""
    accessor = notion_workspace.accessor()
    yield accessor
    await accessor.close()
