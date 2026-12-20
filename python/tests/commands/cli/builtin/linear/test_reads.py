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

from mirage.commands.cli.builtin.linear import reads
from mirage.commands.config import Context
from mirage.io.types import materialize


async def _json(out):
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_team_list_filters_config_team_ids(linear_account):
    accessor = linear_account.accessor(team_ids=["TEAM2"])
    try:
        out, _io = await reads.team_list(accessor, [], [], Context())
    finally:
        await accessor.close()
    assert [team["team_id"] for team in await _json(out)] == ["TEAM2"]


@pytest.mark.asyncio
async def test_issue_get_resolves_issue_keys(linear_account, accessor):
    out, _io = await reads.issue_get(accessor, [], ["ENG-1"], Context())
    assert (await _json(out))["issue_id"] == "ISSUE1"
    lookups = [
        v for name, v in await linear_account.asked() if name == "IssueLookup"
    ]
    assert lookups == [{"teamKey": "ENG", "number": 1}]


@pytest.mark.asyncio
async def test_issue_list_requires_team(accessor):
    with pytest.raises(ValueError, match="--team is required"):
        await reads.issue_list(accessor, [], [], Context())


@pytest.mark.asyncio
async def test_search_takes_flag_or_operand(linear_account, accessor):
    await reads.search(accessor, [], ["login bug"], Context())
    await reads.search(accessor, [], [], Context(flags={"query": "crash"}))
    searched = [
        v for name, v in await linear_account.asked() if name == "IssueSearch"
    ]
    assert [v["term"] for v in searched] == ["login bug", "crash"]
    with pytest.raises(ValueError, match="query is required"):
        await reads.search(accessor, [], [], Context())


def team(key: str = "ENG") -> Context:
    return Context(flags={"team": key})


@pytest.mark.asyncio
async def test_team_get_names_the_team_and_its_states(accessor):
    out, _io = await reads.team_get(accessor, [], ["ENG"], Context())
    document = await _json(out)
    assert (document["team_id"], document["team_name"]) == (
        "TEAM1",
        "Engineering",
    )
    assert [state["state_name"] for state in document["states"]] == [
        "Todo",
        "In Review",
    ]


@pytest.mark.asyncio
async def test_team_members_lists_the_teams_users(accessor):
    out, _io = await reads.team_members(accessor, [], ["FIN"], Context())
    assert [user["email"] for user in await _json(out)] == ["eve@example.com"]


@pytest.mark.asyncio
async def test_issue_list_names_every_issue_of_the_team(accessor):
    out, _io = await reads.issue_list(accessor, [], [], team())
    assert sorted(issue["issue_key"] for issue in await _json(out)) == [
        "ENG-1",
        "ENG-2",
    ]


@pytest.mark.asyncio
async def test_project_list_and_get_carry_their_issues(accessor):
    out, _io = await reads.project_list(accessor, [], [], team())
    projects = await _json(out)
    assert [project["name"] for project in projects] == ["Mount"]
    assert [issue["issue_key"] for issue in projects[0]["issues"]] == ["ENG-1"]
    out, _io = await reads.project_get(accessor, [], ["PROJ1"], team())
    project = await _json(out)
    assert (project["project_id"], project["issue_count"]) == ("PROJ1", 1)
    with pytest.raises(FileNotFoundError, match="PROJ9"):
        await reads.project_get(accessor, [], ["PROJ9"], team())


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [10, 51])
async def test_project_list_batches_issues_by_project_page(
    accessor, linear_account, count
):
    projects = [
        {
            "id": f"PROJ{n}",
            "teamId": "TEAM1",
            "name": f"Project {n}",
            "updatedAt": "2026-04-05T00:00:00Z",
            "seq": n,
        }
        for n in range(2, count + 1)
    ]
    issues = [
        {
            "id": f"MORE{n}",
            "teamId": "TEAM1",
            "projectId": f"PROJ{n}",
            "identifier": f"ENG-{100 + n}",
            "title": "More",
            "createdAt": "2026-04-02T00:00:00Z",
            "updatedAt": "2026-04-02T00:00:00Z",
            "seq": n,
        }
        for n in range(2, count + 1)
    ]
    await linear_account.run.add_rows({"projects": projects, "issues": issues})
    await linear_account.run.record_requests()
    out, _io = await reads.project_list(accessor, [], [], team())
    rows = await _json(out)
    assert [p["project_id"] for p in rows] == ["PROJ1"] + [
        p["id"] for p in projects
    ]
    assert [p["issues"][0]["issue_id"] for p in rows] == ["ISSUE1"] + [
        i["id"] for i in issues
    ]
    assert all(p["issue_count"] == 1 for p in rows)
    asked = [
        len(v["filter"]["project"]["id"]["in"])
        for name, v in await linear_account.asked()
        if name == "TeamIssues"
    ]
    assert asked == ([10] if count == 10 else [50, 1])

    await linear_account.run.record_requests()
    out, _io = await reads.project_get(accessor, [], ["PROJ1"], team())
    assert await _json(out) == rows[0]
    assert await linear_account.count("TeamProjects") == 1
    asked = [
        v["filter"]["project"]["id"]["in"]
        for op, v in await linear_account.asked()
        if op == "TeamIssues"
    ]
    assert asked == [["PROJ1"]]


@pytest.mark.asyncio
async def test_cycles_list_get_and_name_the_current_one(accessor):
    out, _io = await reads.cycle_list(accessor, [], [], team())
    assert [cycle["cycle_id"] for cycle in await _json(out)] == ["CYC1"]
    out, _io = await reads.cycle_current(accessor, [], [], team())
    assert (await _json(out))["cycle_id"] == "CYC1"
    out, _io = await reads.cycle_get(accessor, [], ["CYC1"], team())
    assert (await _json(out))["name"] == "Cycle 1"
    with pytest.raises(FileNotFoundError, match="CYC9"):
        await reads.cycle_get(accessor, [], ["CYC9"], team())


@pytest.mark.asyncio
async def test_a_team_without_cycles_has_no_current_one(accessor):
    with pytest.raises(FileNotFoundError, match="cycles"):
        await reads.cycle_current(accessor, [], [], team("FIN"))


@pytest.mark.asyncio
async def test_label_list_names_the_teams_labels(accessor):
    out, _io = await reads.label_list(accessor, [], [], team())
    assert [label["label_id"] for label in await _json(out)] == ["L1", "L2"]


@pytest.mark.asyncio
async def test_comment_list_names_the_issue_on_each_comment(accessor):
    out, _io = await reads.comment_list(accessor, [], ["ENG-1"], Context())
    comments = await _json(out)
    assert [
        (c["comment_id"], c["issue_key"], c["body"]) for c in comments
    ] == [("CMT1", "ENG-1", "résumé attached")]


@pytest.mark.asyncio
async def test_users_span_every_team_once(accessor):
    out, _io = await reads.user_list(accessor, [], [], Context())
    assert [user["user_id"] for user in await _json(out)] == ["USER1", "U9"]
    out, _io = await reads.user_get(
        accessor, [], ["eve@example.com"], Context()
    )
    assert (await _json(out))["name"] == "Eve"
    out, _io = await reads.user_get(accessor, [], ["me"], Context())
    assert (await _json(out))["name"] == "Alice"
    with pytest.raises(FileNotFoundError, match="nobody@example.com"):
        await reads.user_get(accessor, [], ["nobody@example.com"], Context())


@pytest.mark.asyncio
async def test_documents_list_and_get(accessor):
    out, _io = await reads.document_list(accessor, [], [], team())
    assert [doc["title"] for doc in await _json(out)] == ["Spec"]
    out, _io = await reads.document_get(accessor, [], ["DOC1"], team())
    assert (await _json(out))["content"] == "unicode body ✓"
    with pytest.raises(FileNotFoundError, match="DOC9"):
        await reads.document_get(accessor, [], ["DOC9"], team())
