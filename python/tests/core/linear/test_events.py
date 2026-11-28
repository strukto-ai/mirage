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

from mirage.core.linear.events import LinearEventHook
from mirage.types import FileChangeKind, PathSpec
from tests.fixtures.linear_account import LinearAccount

C, U, D, X = (
    FileChangeKind.CREATE,
    FileChangeKind.UPDATE,
    FileChangeKind.DELETE,
    FileChangeKind.UNKNOWN,
)
ENG = {"id": "t1", "key": "ENG", "name": "Engineering"}
OPS = {"id": "t2", "key": "OPS", "name": "Operations"}
ENG_DIR = "/l/teams/ENG__Engineering__t1"
ISSUE_DIR = f"{ENG_DIR}/issues/ENG-7__i1"

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def linear(linear_origin: str) -> AsyncIterator[LinearAccount]:
    """A Linear workspace seeded with the events world: Engineering (t1)
    with ENG-9 (i9), and Operations (t2), where i1 now sits as OPS-3."""
    account = LinearAccount(linear_origin)
    await account.reset("events")
    yield account
    await account.close()


def _root() -> PathSpec:
    return PathSpec(virtual="/l", directory="/l", vfs_path="")


def _hook(linear: LinearAccount, team_ids=None) -> LinearEventHook:
    return LinearEventHook(linear.accessor(team_ids=team_ids))


async def _lookups(linear: LinearAccount) -> list[str]:
    """Each teams listing and issue lookup the hook made."""
    return [
        "teams" if name == "Teams" else f"issue {variables['issueId']}"
        for name, variables in await linear.asked()
        if name in ("Teams", "Issue")
    ]


def _issue(**fields) -> dict:
    return {"id": "i1", "identifier": "ENG-7", "team": dict(ENG), **fields}


async def _map(hook, event_type, payload) -> list[tuple[FileChangeKind, str]]:
    events = await hook.to_events(_root(), event_type, payload)
    return [(e.kind, e.path.virtual) for e in events]


async def test_an_issue_made_creates_both_files_and_needs_no_call(linear):
    hook = _hook(linear)
    found = await _map(hook, "Issue", {"action": "create", "data": _issue()})
    assert found == [
        (C, f"{ISSUE_DIR}/issue.json"),
        (C, f"{ISSUE_DIR}/comments.jsonl"),
    ]
    assert await _lookups(linear) == []


async def test_an_issue_edit_updates_issue_json(linear):
    hook = _hook(linear)
    found = await _map(
        hook,
        "Issue",
        {
            "action": "update",
            "data": _issue(priority=2),
            "updatedFrom": {"priority": 1},
        },
    )
    assert found == [(U, f"{ISSUE_DIR}/issue.json")]


async def test_a_removed_or_archived_issue_leaves_and_a_restored_one_returns(
    linear,
):
    hook = _hook(linear)
    removed = {"action": "remove", "data": _issue()}
    assert await _map(hook, "Issue", removed) == [(D, ISSUE_DIR)]
    archived = {
        "action": "update",
        "data": _issue(archivedAt="2026-10-01T00:00:00.000Z"),
        "updatedFrom": {"archivedAt": None},
    }
    assert await _map(hook, "Issue", archived) == [(D, ISSUE_DIR)]
    restored = {
        "action": "update",
        "data": _issue(archivedAt=None),
        "updatedFrom": {"archivedAt": "2026-10-01T00:00:00.000Z"},
    }
    assert [kind for kind, _ in await _map(hook, "Issue", restored)] == [C, C]


async def test_an_issue_moved_team_leaves_its_old_teams_listing(linear):
    hook = _hook(linear)
    moved = {
        "action": "update",
        "data": {
            "id": "i1",
            "teamId": "t2",
            "number": 3,
            "team": dict(OPS),
            "projectId": "p1",
        },
        "updatedFrom": {"teamId": "t1", "number": 7},
    }
    ops = "/l/teams/OPS__Operations__t2"
    assert await _map(hook, "Issue", moved) == [
        (X, f"{ENG_DIR}/issues"),
        (C, f"{ops}/issues/OPS-3__i1/issue.json"),
        (C, f"{ops}/issues/OPS-3__i1/comments.jsonl"),
        (X, f"{ENG_DIR}/projects"),
        (X, f"{ops}/projects"),
    ]
    assert await _lookups(linear) == ["teams"]


async def test_a_project_hears_only_of_the_fields_its_file_lists(linear):
    hook = _hook(linear)
    quiet = {
        "action": "update",
        "data": _issue(projectId="p1"),
        "updatedFrom": {"priority": 1},
    }
    assert await _map(hook, "Issue", quiet) == [(U, f"{ISSUE_DIR}/issue.json")]
    titled = {**quiet, "updatedFrom": {"title": "old"}}
    assert await _map(hook, "Issue", titled) == [
        (U, f"{ISSUE_DIR}/issue.json"),
        (X, f"{ENG_DIR}/projects"),
    ]


async def test_a_comment_reads_its_issue_once(linear):
    hook = _hook(linear)
    comment = {"action": "create", "data": {"id": "c1", "issueId": "i9"}}
    path = f"{ENG_DIR}/issues/ENG-9__i9/comments.jsonl"
    assert await _map(hook, "Comment", comment) == [(U, path)]
    assert await _map(hook, "Comment", {**comment, "action": "remove"}) == [
        (U, path)
    ]
    assert await _lookups(linear) == ["issue i9"]


async def test_a_team_the_mount_leaves_out_maps_to_nothing(linear):
    hook = _hook(linear, team_ids=["t2"])
    assert (
        await _map(hook, "Issue", {"action": "create", "data": _issue()}) == []
    )
    assert await _map(hook, "Project", {"action": "create", "data": {}}) == []


async def test_an_issue_moved_to_a_team_left_out_is_forgotten(linear):
    hook = _hook(linear, team_ids=["t1"])
    await _map(hook, "Issue", {"action": "create", "data": _issue()})
    moved = {
        "action": "update",
        "data": {"id": "i1", "teamId": "t2", "team": dict(OPS)},
        "updatedFrom": {"teamId": "t1"},
    }
    assert await _map(hook, "Issue", moved) == [(X, f"{ENG_DIR}/issues")]
    comment = {"action": "create", "data": {"id": "c1", "issueId": "i1"}}
    assert await _map(hook, "Comment", comment) == []
    assert await _lookups(linear) == ["issue i1"]
