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

from mirage.core.linear.fs.readdir import readdir
from mirage.core.linear.normalize import (
    normalize_comment,
    normalize_issue,
    normalize_team,
    normalize_user,
)
from mirage.core.linear.queries import (
    ISSUE_COMMENTS_QUERY,
    TEAM_ISSUES_QUERY,
    TEAM_LIST_QUERY,
    TEAM_MEMBERS_QUERY,
)
from mirage.core.render.json import json_bytes, jsonl_bytes_by_created_at
from mirage.types import FileStat, FileType, PathSpec
from tests.fixtures.linear_account import ENG, ISSUE_DIR


def _at(vfs_path: str) -> PathSpec:
    return PathSpec(
        vfs_path=vfs_path, virtual=f"/{vfs_path}", directory=f"/{vfs_path}"
    )


@pytest.mark.asyncio
async def test_readdir_root(accessor):
    result = await readdir(
        accessor, PathSpec(vfs_path="", virtual="/", directory="/")
    )
    assert [row.name for row in result] == ["teams"]


@pytest.mark.asyncio
async def test_readdir_teams(linear_account, accessor):
    result = await readdir(accessor, _at("teams"))
    assert [row.name for row in result] == [
        "ENG__Engineering__TEAM1",
        "FIN__Finance__TEAM2",
    ]
    team = result[0]
    assert team.extra["team_id"] == "TEAM1"
    assert team.extra["team_key"] == "ENG"
    assert team.extra["team_name"] == "Engineering"
    listed = (await linear_account.ask(TEAM_LIST_QUERY, first=50))["teams"][
        "nodes"
    ][0]
    assert team.extra["json_size"] == len(json_bytes(normalize_team(listed)))


@pytest.mark.asyncio
async def test_readdir_team_members(linear_account, accessor):
    result = await readdir(
        accessor,
        _at(f"{ENG}/members"),
        FileStat(name="members", type=FileType.DIRECTORY),
    )
    assert [row.name for row in result] == ["Alice__USER1.json"]
    assert result[0].extra["member_id"] == "USER1"
    members = await linear_account.ask(
        TEAM_MEMBERS_QUERY, teamId="TEAM1", first=50
    )
    alice = members["team"]["members"]["nodes"][0]
    assert result[0].size == len(json_bytes(normalize_user(alice)))


# A project's file names its issues, so the listing asks Linear for the
# issues of the projects it lists and no others, in one request.
@pytest.mark.asyncio
async def test_readdir_projects_asks_only_for_their_issues(
    linear_account, accessor
):
    await linear_account.run.add_rows(
        {
            "projects": [
                {
                    "id": "PROJ2",
                    "teamId": "TEAM1",
                    "name": "Docs",
                    "updatedAt": "2026-04-05T00:00:00Z",
                    "seq": 1,
                }
            ]
        }
    )
    await linear_account.run.record_requests()
    limited = await readdir(
        accessor,
        _at(f"{ENG}/projects"),
        FileStat(name="projects", type=FileType.DIRECTORY),
        limit=1,
    )
    assert limited.partial
    assert [row.name for row in limited.entries] == ["Mount__PROJ1.json"]
    result = await readdir(
        accessor,
        _at(f"{ENG}/projects"),
        FileStat(name="projects", type=FileType.DIRECTORY),
    )
    assert len(result) == 2
    assert [
        v["first"]
        for name, v in await linear_account.asked()
        if name == "TeamProjects"
    ] == [1, 50]
    issues = [
        v for name, v in await linear_account.asked() if name == "TeamIssues"
    ]
    assert [v["filter"] for v in issues] == [
        {"project": {"id": {"in": ["PROJ1"]}}},
        {"project": {"id": {"in": ["PROJ1", "PROJ2"]}}},
    ]


@pytest.mark.asyncio
async def test_readdir_issue_folder(linear_account, accessor):
    issues_dir = ISSUE_DIR.rsplit("/", 1)[0]
    rows = await readdir(
        accessor,
        _at(issues_dir),
        FileStat(name="issues", type=FileType.DIRECTORY),
    )
    issue_row = next(row for row in rows if row.name == "ENG-1__ISSUE1")
    issue_file, comments_file = await readdir(
        accessor, _at(ISSUE_DIR), issue_row
    )
    assert issue_file.name == "issue.json"
    assert comments_file.name == "comments.jsonl"
    # issue.json is sized from the issue the team listing already fetched,
    # never from a per-issue refetch.
    listed = await linear_account.ask(
        TEAM_ISSUES_QUERY, teamId="TEAM1", first=50
    )
    issue = listed["team"]["issues"]["nodes"][0]
    assert issue_file.size == len(json_bytes(normalize_issue(issue)))
    assert await linear_account.count("Issue") == 0
    comments = await linear_account.ask(
        ISSUE_COMMENTS_QUERY, issueId="ISSUE1", first=50
    )
    expected = jsonl_bytes_by_created_at(
        [
            normalize_comment(comment, issue_id="ISSUE1", issue_key="ENG-1")
            for comment in comments["issue"]["comments"]["nodes"]
        ]
    )
    assert comments_file.size == len(expected)
    assert comments_file.modified == "2026-04-03T12:00:00Z"


@pytest.mark.asyncio
async def test_readdir_unrecognized_path_raises(accessor):
    # Returning [] for an unknown path made `ls` and `tree` report a bogus path
    # as real-but-empty, and left `rg` without a message.
    with pytest.raises(FileNotFoundError):
        await readdir(accessor, _at("__nf_missing__"))


@pytest.mark.asyncio
async def test_readdir_unrecognized_nested_path_raises(accessor):
    with pytest.raises(FileNotFoundError):
        await readdir(accessor, _at("teams/x/nope/deeper"))
