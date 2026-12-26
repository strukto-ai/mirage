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

import json

import pytest

from mirage.cache.index.scope import command_scope
from mirage.core.linear.fs.read import read
from mirage.core.linear.fs.readdir import readdir
from mirage.types import FileStat, FileType, PathSpec
from mirage.vfs.linear import LinearVFS
from mirage.workspace import Workspace
from tests.fixtures.linear_account import ENG, ISSUE_DIR, LinearAccount
from tests.fixtures.vfs_io import vfs_over

# The directory a read is under, as the mount hands its row: a read
# proves the file's directory exists through it before fetching by the
# ids in the path.
DIR = FileStat(name="dir", type=FileType.DIRECTORY)


@pytest.mark.asyncio
async def test_read_team_json(client):
    result = await read(
        client, PathSpec.from_str_path(f"/{ENG}/team.json"), parent=DIR
    )
    payload = json.loads(result)
    assert payload["team_id"] == "TEAM1"
    assert payload["team_name"] == "Engineering"
    assert payload["states"][0]["state_id"] == "ST1"


@pytest.mark.asyncio
async def test_read_issue_json(client):
    result = await read(
        client,
        PathSpec.from_str_path(f"/{ISSUE_DIR}/issue.json"),
        parent=DIR,
    )
    payload = json.loads(result)
    assert payload["issue_id"] == "ISSUE1"
    assert payload["assignee_id"] == "USER1"


@pytest.mark.asyncio
async def test_read_comments_jsonl(client):
    result = await read(
        client,
        PathSpec.from_str_path(f"/{ISSUE_DIR}/comments.jsonl"),
        parent=DIR,
    )
    line = json.loads(result.decode().strip())
    assert line["comment_id"] == "CMT1"
    assert line["issue_id"] == "ISSUE1"


@pytest.mark.asyncio
async def test_comments_do_not_inherit_an_older_listings_issue_key(client):
    parent = FileStat(
        name="ENG-1__ISSUE1",
        type=FileType.DIRECTORY,
        extra={"issue_key": "OLD-1"},
    )
    async with command_scope():
        await readdir(client, PathSpec.from_str_path(f"/{ISSUE_DIR}/"), parent)
        body = await read(
            client,
            PathSpec.from_str_path(f"/{ISSUE_DIR}/comments.jsonl"),
            parent=parent,
        )
        assert json.loads(body)["issue_key"] == "ENG-1"


@pytest.mark.asyncio
async def test_read_project_json_includes_issue_refs(client):
    result = await read(
        client,
        PathSpec.from_str_path(f"/{ENG}/projects/Mount__PROJ1.json"),
        parent=DIR,
    )
    payload = json.loads(result)
    assert payload["team_key"] == "ENG"
    assert payload["team_name"] == "Engineering"
    assert payload["issue_count"] == 1
    assert payload["issues"][0]["issue_key"] == "ENG-1"


@pytest.mark.asyncio
async def test_a_team_outside_team_ids_is_absent_on_every_surface(
    linear_account: LinearAccount,
):
    """The teams listing drops a team ``team_ids`` leaves out, and the
    issue read used to fetch straight by the id in the path: ``cat``
    served an issue of a team ``ls`` and ``stat`` reported absent."""
    client = linear_account.client(team_ids=["TEAM1"])
    ws = Workspace({"/linear/": vfs_over(LinearVFS, client)})
    secret = "/linear/teams/FIN__Finance__TEAM2"
    try:
        issue_json = PathSpec.from_str_path(
            secret + "/issues/FIN-9__ISSUE9/issue.json"
        )
        for op in ("read", "stat"):
            with pytest.raises(FileNotFoundError):
                await ws.dispatch(op, issue_json)
        with pytest.raises(FileNotFoundError):
            await ws.dispatch("readdir", PathSpec.from_str_path(secret))
        with pytest.raises(FileNotFoundError):
            await ws.dispatch(
                "read",
                PathSpec.from_str_path(secret + "/members/Eve__U9.json"),
            )
    finally:
        await ws.close()
    assert await linear_account.count("Issue") == 0
    assert await linear_account.count("TeamMembers") == 0
