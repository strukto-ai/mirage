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

from mirage.accessor.dify import DifyAccessor
from mirage.vfs.dify.config import DifyConfig
from tests.fixtures.kit_fake import KitRun

KEY = "unit-key"
DATASET = "dataset-1"
FIXTURE = "unit"
DOCUMENTS = "/datasets/:datasetId/documents"
SEGMENTS = "/datasets/:datasetId/documents/:docId/segments"
RETRIEVE = "/datasets/:datasetId/retrieve"
# The listing time every unit document carries, as Mirage spells it.
CREATED = "2024-05-21T09:00:00Z"
COLUMNS = (
    "tenant, id, name, slug, metadataName, size, createdAt, enabled, "
    "archived, indexingStatus, seq"
)


def document(
    document_id: str,
    name: str,
    slug: str | None = None,
    *,
    metadata_name: str = "slug",
    size: int | None = 123,
) -> tuple[Any, ...]:
    """One live document's row, for :meth:`DifyDataset.documents`.

    Args:
        document_id (str): its id.
        name (str): its name.
        slug (str | None): its slug metadata; None for none.
        metadata_name (str): the metadata field the slug is stored under.
        size (int | None): its uploaded source size; None for none.
    """
    return (document_id, name, slug, metadata_name, size)


class DifyDataset:
    """One Dify knowledge base on the integ Dify fake, in the world the unit
    fixture seeds, and the reads a test checks it by.

    The world (integ/fixtures/dify/unit.json): Quickstart (doc-1, slug
    guides/quickstart, 333 bytes, segments first and second), Auth (doc-7,
    guides/auth), README.md (doc-6, no slug, no upload size), and four
    documents Dify lists but Mirage hides: an archived API (doc-2), Draft
    still indexing (doc-3), Disabled (doc-4) and Archived (doc-5). A query
    containing ``login`` retrieves Quickstart's first segment at 0.92 and
    Auth's at 0.81; one containing ``anything`` retrieves README.md at 0.77;
    any other retrieves nothing.

    Args:
        origin (str): the Dify fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.run = KitRun(origin, {"Authorization": f"Bearer {KEY}"})
        self._accessors: list[DifyAccessor] = []

    async def reset(self, fixture: str = FIXTURE) -> None:
        """Seed the run afresh with a fixture's world and record its
        requests.

        Args:
            fixture (str): the fixture under integ/fixtures/dify/.
        """
        await self.run.call("POST", "/reset", json={"fixture": fixture})
        await self.run.record_requests()

    def fields(self, **overrides: Any) -> dict[str, Any]:
        """A mount config's fields on the dataset.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return {
            "api_key": KEY,
            "base_url": self.run.url,
            "dataset_id": DATASET,
        } | overrides

    def config(self, **overrides: Any) -> DifyConfig:
        """A mount config on the dataset.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        return DifyConfig(**self.fields(**overrides))

    def accessor(self, **overrides: Any) -> DifyAccessor:
        """A Mirage accessor on the dataset, closed with the dataset.

        Args:
            **overrides (Any): config fields to set or replace.
        """
        accessor = DifyAccessor(self.config(**overrides))
        self._accessors.append(accessor)
        return accessor

    async def documents(self, *rows: tuple[Any, ...]) -> None:
        """Make the dataset hold only ``rows``, each from :func:`document`,
        in that order. The run reloads, which restarts the recording.

        Args:
            *rows (tuple[Any, ...]): the documents.
        """
        await self.run.execute("DELETE FROM DifyDocument")
        if rows:
            values = ", ".join(
                "('default', ?, ?, ?, ?, ?, 1716282000, 1, 0, 'completed', ?)"
                for _ in rows
            )
            params = [
                value for seq, row in enumerate(rows) for value in (*row, seq)
            ]
            await self.run.execute(
                f"INSERT INTO DifyDocument ({COLUMNS}) VALUES {values}",
                *params,
            )
        await self.run.record_requests()

    async def segments(self, document_id: str, contents: list[str]) -> None:
        """Make a document's segments ``contents``, in that order. The run
        reloads, which restarts the recording.

        Args:
            document_id (str): the document's id.
            contents (list[str]): each segment's text.
        """
        await self.run.execute(
            "DELETE FROM DifySegment WHERE documentId = ?", document_id
        )
        if contents:
            values = ", ".join("('default', ?, ?, ?)" for _ in contents)
            params = [
                value
                for seq, content in enumerate(contents)
                for value in (document_id, content, seq)
            ]
            await self.run.execute(
                "INSERT INTO DifySegment (tenant, documentId, content, seq) "
                f"VALUES {values}",
                *params,
            )
        await self.run.record_requests()

    async def retrievals(self) -> list[dict[str, Any]]:
        """The body of each retrieval asked since recording started."""
        return await self.run.bodies("POST", RETRIEVE)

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
async def dify_dataset(dify_origin: str) -> AsyncIterator[DifyDataset]:
    """A Dify knowledge base of the test's own, seeded with the unit
    world."""
    dataset = DifyDataset(dify_origin)
    await dataset.reset()
    yield dataset
    await dataset.close()
