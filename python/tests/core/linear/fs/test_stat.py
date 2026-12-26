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

import pytest

from mirage.core.hierarchy.scope import Slot
from mirage.core.linear.client import LinearClient
from mirage.core.linear.fs.stat import stat
from mirage.core.linear.normalize import normalize_issue, normalize_team
from mirage.core.linear.queries import TEAM_ISSUES_QUERY, TEAM_LIST_QUERY
from mirage.core.linear.scope import detect_scope
from mirage.core.render.json import json_bytes
from mirage.types import ContentType, FileStat, FileType, PathSpec
from mirage.vfs.linear import LinearVFS
from mirage.workspace import Workspace
from tests.fixtures.linear_account import ENG, ISSUE_DIR, LinearAccount
from tests.fixtures.vfs_io import vfs_over


def _mounted(client: LinearClient) -> Workspace:
    return Workspace({"/linear/": vfs_over(LinearVFS, client)})


async def _stat_at(client: LinearClient, path: str) -> FileStat:
    row, _ = await _mounted(client).dispatch(
        "stat", PathSpec.from_str_path("/linear/" + path)
    )
    return row


async def _listed_issue(account: LinearAccount) -> dict:
    listed = await account.ask(TEAM_ISSUES_QUERY, teamId="TEAM1", first=50)
    return listed["team"]["issues"]["nodes"][0]


@pytest.mark.asyncio
async def test_stat_root(client):
    result = await stat(client, PathSpec.from_str_path("/"))
    assert result.type == FileType.DIRECTORY


@pytest.mark.asyncio
async def test_stat_teams(client):
    result = await stat(client, PathSpec.from_str_path("/teams"))
    assert result.type == FileType.DIRECTORY


@pytest.mark.asyncio
async def test_stat_team_entry(client):
    result = await _stat_at(client, ENG)
    assert result.type == FileType.DIRECTORY
    assert result.extra["team_id"] == "TEAM1"
    assert result.modified == "2026-04-05T00:00:00Z"


@pytest.mark.asyncio
async def test_stat_issue_directory(client):
    result = await _stat_at(client, ISSUE_DIR)
    assert result.type == FileType.DIRECTORY
    assert result.extra["issue_id"] == "ISSUE1"
    assert result.modified == "2026-04-03T00:00:00Z"


@pytest.mark.asyncio
async def test_stat_issue_json(linear_account, client):
    result = await _stat_at(client, ISSUE_DIR + "/issue.json")
    assert result.content == ContentType.JSON
    issue = await _listed_issue(linear_account)
    assert result.size == len(json_bytes(normalize_issue(issue)))
    assert result.modified == "2026-04-03T00:00:00Z"
    assert result.extra["issue_id"] == "ISSUE1"


@pytest.mark.asyncio
async def test_stat_comments_jsonl(client):
    result = await _stat_at(client, ISSUE_DIR + "/comments.jsonl")
    assert result.content == ContentType.TEXT
    assert result.modified == "2026-04-03T12:00:00Z"


@pytest.mark.asyncio
async def test_stat_team_json_reports_rendered_size(linear_account, client):
    # The team-dir listing computes team.json's size from the team object
    # the find already fetched, so stat answers the rendered byte length.
    result = await _stat_at(client, ENG + "/team.json")
    assert result.content == ContentType.JSON
    team = (await linear_account.ask(TEAM_LIST_QUERY, first=50))["teams"][
        "nodes"
    ][0]
    assert result.size == len(json_bytes(normalize_team(team)))
    assert result.modified == "2026-04-05T00:00:00Z"
    assert result.extra["team_id"] == "TEAM1"


@pytest.mark.asyncio
async def test_stat_missing_path(client):
    with pytest.raises(FileNotFoundError):
        await stat(client, PathSpec.from_str_path("/nonexistent/path"))


async def _walk_nodes(ws: Workspace) -> list[tuple[str, FileStat]]:
    """Every node below the mount, keyed by its path below it."""
    stack = ["/linear"]
    nodes = []
    while stack:
        current = stack.pop()
        listing, _ = await ws.dispatch(
            "readdir", PathSpec.from_str_path(current)
        )
        for path in listing:
            row, _ = await ws.dispatch("stat", PathSpec.from_str_path(path))
            if row.type == FileType.DIRECTORY:
                stack.append(path)
            nodes.append((path.removeprefix("/linear"), row))
    return nodes


@pytest.mark.asyncio
async def test_stat_size_matches_read_for_every_file(linear_account, client):
    # The fskit invariant: whatever size stat reports at lookup must equal
    # the byte length a read delivers, for every file in the tree.
    ws = _mounted(client)
    files = [
        (path, row)
        for path, row in await _walk_nodes(ws)
        if row.type != FileType.DIRECTORY
    ]
    # Engineering's team.json, member, two issues' two files each, project,
    # cycle and document; Finance's team.json, member and one issue's two.
    assert len(files) == 13
    # Sizing never refetches an issue: the issues listing already carries the
    # payloads, so walking the whole tree costs no per-file issue fetch.
    assert await linear_account.count("Issue") == 0
    for path, row in files:
        body, _ = await ws.dispatch(
            "read", PathSpec.from_str_path("/linear" + path)
        )
        assert row.size == len(body), path


def _deepest_id_key(path: str) -> str:
    match = detect_scope(PathSpec.from_str_path(path))
    assert match.scope is not None, path
    keys: list[str] = [
        segment.id_key
        for segment in match.scope.segments
        if isinstance(segment, Slot) and segment.id_key is not None
    ]
    return keys[-1]


@pytest.mark.asyncio
async def test_stat_extra_names_the_id_the_path_carries(client):
    """Every id-addressed node's stat carries its id under the key its
    path slot names (team_id, member_id, issue_id, ...), the value the
    path encodes. The member kind wrote ``user_id`` while its slot and
    trello's member say ``member_id``."""
    nodes = await _walk_nodes(_mounted(client))
    assert any("/members/" in path for path, _ in nodes)
    for path, entry_stat in nodes:
        match = detect_scope(PathSpec.from_str_path(path))
        assert match.scope is not None, path
        if (
            isinstance(match.scope.segments[-1], str)
            and entry_stat.type == FileType.DIRECTORY
        ):
            continue
        id_key = _deepest_id_key(path)
        assert entry_stat.extra[id_key] == match.slots[id_key], path
