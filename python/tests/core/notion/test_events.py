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

import pytest
import pytest_asyncio

from mirage.core.notion.events import NotionEventHook
from mirage.types import FileChangeKind, PathSpec
from tests.fixtures.notion_workspace import (
    DATA_SOURCE,
    DATABASE,
    PAGE,
    NotionWorkspace,
)

C, U, D, X = (
    FileChangeKind.CREATE,
    FileChangeKind.UPDATE,
    FileChangeKind.DELETE,
    FileChangeKind.UNKNOWN,
)
# The events world's ids (integ/fixtures/notion/events.json).
P1 = "e1000000-0000-4000-8000-000000000001"
P2 = "e2000000-0000-4000-8000-000000000002"
P3 = "e3000000-0000-4000-8000-000000000003"
R1 = "e5000000-0000-4000-8000-000000000005"
DB1 = "db100000-0000-4000-8000-000000000001"
DS1 = "d5000000-0000-4000-8000-000000000001"
GONE = "e9000000-0000-4000-8000-000000000009"
PLANS = f"/n/pages/Plans__{P1}"
Q4 = f"{PLANS}/Q4__{P2}"
DB_DIR = f"/n/databases/Tasks__{DB1}"
TASKS = f"{DB_DIR}/Tasks__{DS1}"
ROW = f"{TASKS}/Fix_bug__{R1}"

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def notion(notion_origin: str) -> AsyncIterator[NotionWorkspace]:
    """A Notion workspace seeded with the events world: page Plans with
    child page Q4 and, inside a toggle, Aside; database Tasks with row
    Fix bug."""
    workspace = NotionWorkspace(notion_origin)
    await workspace.reset("events")
    yield workspace
    await workspace.close()


def _root() -> PathSpec:
    return PathSpec(virtual="/n", directory="/n", vfs_path="")


def _hook(notion: NotionWorkspace) -> NotionEventHook:
    return NotionEventHook(notion.accessor())


async def _lookups(notion: NotionWorkspace) -> list[str]:
    """The id of each page, database and data source the hook looked up."""
    listed = await notion.run.call("GET", "/_kit/requests")
    return [
        r["path"].rsplit("/", 1)[-1]
        for r in listed["requests"]
        if r["method"] == "GET" and r["route"] in (PAGE, DATABASE, DATA_SOURCE)
    ]


async def _retitle(notion: NotionWorkspace, page_id: str, title: str) -> None:
    await notion.run.call(
        "PATCH",
        f"/v1/pages/{page_id}",
        json={
            "properties": {"title": {"title": [{"text": {"content": title}}]}}
        },
    )


def _event(event_type: str, entity_id: str, **data) -> dict:
    kind = event_type.split(".")[0]
    return {
        "type": event_type,
        "entity": {"id": entity_id, "type": kind},
        "data": data,
    }


async def _map(hook, body) -> list[tuple[FileChangeKind, str]]:
    events = await hook.to_events(_root(), body["type"], body)
    return [(e.kind, e.path.virtual) for e in events]


async def test_a_page_edit_updates_page_json_through_its_parents(notion):
    hook = _hook(notion)
    found = await _map(hook, _event("page.content_updated", P2))
    assert found == [(U, f"{Q4}/page.json")]
    await _map(hook, _event("page.content_updated", P2))
    assert await _lookups(notion) == [P2, P1]


async def test_a_row_also_updates_its_data_sources_rows(notion):
    hook = _hook(notion)
    found = await _map(
        hook,
        _event("page.properties_updated", R1, updated_properties=["a"]),
    )
    assert found == [
        (U, f"{ROW}/page.json"),
        (U, f"{TASKS}/rows.jsonl"),
    ]
    assert await _map(hook, _event("page.created", R1)) == [
        (C, f"{ROW}/page.json"),
        (U, f"{TASKS}/rows.jsonl"),
    ]


async def test_a_retitle_moves_the_directory(notion):
    hook = _hook(notion)
    await _map(hook, _event("page.content_updated", P2))
    await _retitle(notion, P1, "Ideas")
    found = await _map(
        hook,
        _event("page.properties_updated", P1, updated_properties=["title"]),
    )
    assert found == [(X, PLANS), (X, f"/n/pages/Ideas__{P1}")]
    assert await _map(hook, _event("page.content_updated", P2)) == [
        (U, f"/n/pages/Ideas__{P1}/Q4__{P2}/page.json")
    ]


async def test_a_retitle_of_an_unseen_page_is_unknown_on_its_parent(notion):
    hook = _hook(notion)
    found = await _map(
        hook,
        _event("page.properties_updated", P2, updated_properties=["title"]),
    )
    assert found == [(X, PLANS)]


async def test_a_move_is_unknown_where_it_was_and_where_it_is(notion):
    hook = _hook(notion)
    await _map(hook, _event("page.content_updated", P2))
    # A user moved it to the top of the workspace, which an integration
    # cannot ask Notion to do.
    await notion.run.execute(
        "UPDATE NotionPage SET parentType = 'workspace', parentId = NULL "
        "WHERE id = ?",
        P2,
    )
    assert await _map(hook, _event("page.moved", P2)) == [
        (X, Q4),
        (X, f"/n/pages/Q4__{P2}"),
    ]


async def test_a_deleted_page_leaves_and_an_unlisted_one_maps_to_nothing(
    notion,
):
    hook = _hook(notion)
    assert await _map(hook, _event("page.deleted", P2)) == [(D, Q4)]
    assert await _map(hook, _event("page.content_updated", P3)) == []
    assert await _map(hook, _event("page.content_updated", GONE)) == []
    assert await _map(hook, _event("comment.created", P1)) == []


async def test_data_sources_and_databases(notion):
    hook = _hook(notion)
    assert await _map(hook, _event("data_source.content_updated", DS1)) == [
        (U, f"{TASKS}/rows.jsonl")
    ]
    assert await _map(hook, _event("data_source.created", DS1)) == [
        (C, f"{TASKS}/data_source.json"),
        (C, f"{TASKS}/rows.jsonl"),
        (U, f"{DB_DIR}/database.json"),
    ]
    assert await _map(hook, _event("data_source.schema_updated", DS1)) == [
        (X, TASKS),
        (U, f"{DB_DIR}/database.json"),
    ]
    assert await _map(hook, _event("database.moved", DB1)) == [
        (U, f"{DB_DIR}/database.json")
    ]
    assert await _map(hook, _event("database.deleted", DB1)) == [(D, DB_DIR)]


async def test_a_move_of_an_unseen_page_is_unknown_on_the_mount(notion):
    hook = _hook(notion)
    assert await _map(hook, _event("page.moved", P2)) == [(X, "/n"), (X, Q4)]
    assert await _map(hook, _event("page.moved", R1)) == [
        (X, "/n"),
        (X, ROW),
        (U, f"{TASKS}/rows.jsonl"),
    ]
