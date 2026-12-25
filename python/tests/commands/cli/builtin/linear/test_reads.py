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
        out, _io = await reads.team_list(
            accessor, [], [], Context(flags={"json": True})
        )
    finally:
        await accessor.close()
    assert [team["id"] for team in await _json(out)] == ["TEAM2"]


@pytest.mark.asyncio
async def test_issue_view_loads_comments_with_the_issue(
    linear_account, accessor
):
    out, _io = await reads.issue_view(
        accessor,
        [],
        ["https://linear.app/demo/issue/eng-1/title"],
        Context(flags={"json": True}),
    )
    data = await _json(out)
    assert data["identifier"] == "ENG-1"
    assert data["comments"][0]["body"] == "résumé attached"
    assert data["labels"][0]["name"] == "bug"
    assert await linear_account.asked() == [
        ("GetIssueDetailsWithComments", {"id": "ENG-1"})
    ]


@pytest.mark.asyncio
async def test_issue_view_markdown_omits_comments(linear_account, accessor):
    out, _io = await reads.issue_view(
        accessor, [], ["ENG-1"], Context(flags={"no_comments": True})
    )
    text = (await materialize(out)).decode()
    assert text.startswith("# ENG-1: ")
    assert "**State:** Todo" in text and "## Comments" not in text
    assert await linear_account.asked() == [
        ("GetIssueDetails", {"id": "ENG-1"})
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("texts", "code"), [([], 2), (["invalid"], 2), (["ENG-999"], 3)]
)
async def test_issue_view_errors(accessor, texts, code):
    out, io = await reads.issue_view(
        accessor, [], texts, Context(flags={"json": True})
    )
    assert out is None and io.exit_code == code
    assert io.stderr.startswith("✗ Failed to view issue: ".encode())


@pytest.mark.asyncio
async def test_issue_list_requires_team(accessor):
    with pytest.raises(ValueError, match="--team is required"):
        await reads.issue_list(accessor, [], [], Context(flags={"json": True}))


@pytest.mark.asyncio
async def test_issue_query_scopes_search(linear_account, accessor):
    await reads.issue_query(
        accessor,
        [],
        [],
        Context(
            flags={
                "search": "login bug",
                "all_teams": True,
                "search_comments": True,
            }
        ),
    )
    await reads.issue_query(
        accessor, [], [], Context(flags={"search": "crash", "team": "ENG"})
    )
    searched = [
        v for name, v in await linear_account.asked() if name == "IssueSearch"
    ]
    assert searched == [
        {"term": "login bug", "first": 50, "includeComments": True},
        {
            "term": "crash",
            "first": 50,
            "filter": {"team": {"id": {"eq": "TEAM1"}}},
        },
    ]
    with pytest.raises(ValueError, match="--team or --all-teams"):
        await reads.issue_query(
            accessor, [], [], Context(flags={"search": "crash"})
        )


def team(key: str = "ENG") -> Context:
    return Context(flags={"team": key, "json": True})


@pytest.mark.asyncio
async def test_team_states_lists_workflows(accessor):
    out, _io = await reads.team_states(
        accessor, [], ["ENG"], Context(flags={"json": True})
    )
    assert [state["name"] for state in await _json(out)] == [
        "Todo",
        "In Review",
    ]


@pytest.mark.asyncio
async def test_team_members_lists_the_teams_users(accessor):
    out, _io = await reads.team_members(
        accessor, [], ["FIN"], Context(flags={"json": True})
    )
    assert [user["email"] for user in await _json(out)] == ["eve@example.com"]


@pytest.mark.asyncio
@pytest.mark.parametrize("limit, first, length", [("1", 1, 1), ("all", 50, 2)])
async def test_issue_list_caps_unfiltered_requests(
    linear_account, accessor, limit, first, length
):
    flags = {
        "team": "ENG",
        "all_states": True,
        "all_assignees": True,
        "json": True,
        "limit": limit,
    }
    out, _io = await reads.issue_list(accessor, [], [], Context(flags=flags))
    assert len(await _json(out)) == length
    assert [
        args["first"]
        for op, args in await linear_account.asked()
        if op == "GetIssuesForState"
    ] == [first]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options, expected",
    [
        ({"state": ["started", "Todo"], "assignee": "@me"}, ["ENG-1"]),
        ({"state": ["ST1"], "unassigned": True}, ["ENG-2"]),
        ({"assignee": "alice@example.com", "project": "Mount"}, ["ENG-1"]),
        (
            {"all_assignees": True, "label": ["BUG", "chore"], "limit": "1"},
            ["ENG-2"],
        ),
        ({"all_assignees": True, "cycle": "1", "sort": "manual"}, ["ENG-1"]),
        ({"all_assignees": True, "cycle": "Cycle 1"}, ["ENG-1"]),
        ({"all_assignees": True, "updated_after": "2026-04-04"}, ["ENG-2"]),
        (
            {
                "all_assignees": True,
                "created_after": "2026-04-02T03:00:01+03:00",
            },
            [],
        ),
        ({"all_assignees": True, "state": ["completed"]}, []),
    ],
)
async def test_filtered_issue_list(accessor, options, expected):
    ctx = Context(flags={"team": "ENG", "json": True, **options})
    out, _io = await reads.issue_list(accessor, [], [], ctx)
    assert [row["identifier"] for row in await _json(out)] == expected


@pytest.mark.asyncio
async def test_filtered_issue_list_denies_another_team(linear_account):
    accessor = linear_account.accessor(team_ids=["TEAM2"])
    try:
        with pytest.raises(FileNotFoundError):
            await reads.issue_list(accessor, [], [], team())
        assert all(
            name != "GetIssuesForState"
            for name, _ in await linear_account.asked()
        )
    finally:
        await accessor.close()


@pytest.mark.asyncio
async def test_issue_list_names_every_issue_of_the_team(accessor):
    out, _io = await reads.issue_list(
        accessor,
        [],
        [],
        Context(
            flags={
                "team": "ENG",
                "all_states": True,
                "all_assignees": True,
                "json": True,
            }
        ),
    )
    assert sorted(issue["identifier"] for issue in await _json(out)) == [
        "ENG-1",
        "ENG-2",
    ]


@pytest.mark.asyncio
async def test_project_list_and_get_carry_their_issues(accessor):
    out, _io = await reads.project_list(accessor, [], [], team())
    projects = await _json(out)
    assert [project["name"] for project in projects] == ["Mount"]
    assert [issue["identifier"] for issue in projects[0]["issues"]] == [
        "ENG-1"
    ]
    out, _io = await reads.project_view(accessor, [], ["PROJ1"], team())
    project = await _json(out)
    assert (project["id"], project["issue_count"]) == ("PROJ1", 1)
    out, _io = await reads.project_view(accessor, [], ["Mount"], team())
    assert await _json(out) == project
    with pytest.raises(FileNotFoundError, match="PROJ9"):
        await reads.project_view(accessor, [], ["PROJ9"], team())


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
    assert [p["id"] for p in rows] == ["PROJ1"] + [p["id"] for p in projects]
    assert [p["issues"][0]["id"] for p in rows] == ["ISSUE1"] + [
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
    out, _io = await reads.project_view(accessor, [], ["PROJ1"], team())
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
    assert [cycle["id"] for cycle in await _json(out)] == ["CYC1"]
    out, _io = await reads.cycle_view(accessor, [], ["1"], team())
    assert (await _json(out))["name"] == "Cycle 1"
    with pytest.raises(FileNotFoundError, match="CYC9"):
        await reads.cycle_view(accessor, [], ["CYC9"], team())


@pytest.mark.asyncio
async def test_a_team_without_cycles_has_no_current_one(accessor):
    with pytest.raises(FileNotFoundError, match="active"):
        await reads.cycle_view(accessor, [], ["active"], team("FIN"))


@pytest.mark.asyncio
async def test_label_list_names_the_teams_labels(accessor):
    out, _io = await reads.label_list(accessor, [], [], team())
    assert [label["id"] for label in await _json(out)] == ["L1", "L2"]


@pytest.mark.asyncio
async def test_comment_list_returns_comment_ids(accessor):
    out, _io = await reads.comment_list(
        accessor, [], ["ENG-1"], Context(flags={"json": True})
    )
    comments = await _json(out)
    assert [(c["id"], c["body"]) for c in comments] == [
        ("CMT1", "résumé attached")
    ]


@pytest.mark.asyncio
async def test_users_span_every_team_once(accessor):
    out, _io = await reads.user_list(
        accessor, [], [], Context(flags={"json": True})
    )
    assert [user["id"] for user in await _json(out)] == ["USER1", "U9"]


@pytest.mark.asyncio
async def test_documents_list_and_get(accessor):
    out, _io = await reads.document_list(accessor, [], [], team())
    assert [doc["title"] for doc in await _json(out)] == ["Spec"]
    out, _io = await reads.document_view(accessor, [], ["DOC1"], team())
    assert (await _json(out))["content"] == "unicode body ✓"
    with pytest.raises(FileNotFoundError, match="DOC9"):
        await reads.document_view(accessor, [], ["DOC9"], team())


@pytest.mark.asyncio
async def test_states_and_comments_are_human_readable_by_default(accessor):
    out, _io = await reads.team_states(accessor, [], ["ENG"], Context())
    assert (await materialize(out)).decode().splitlines() == [
        "NAME       TYPE",
        "Todo       unstarted",
        "In Review  started",
    ]
    out, _io = await reads.comment_list(accessor, [], ["ENG-1"], Context())
    assert " [CMT1]\nrésumé attached\n\n" in (await materialize(out)).decode()


@pytest.mark.asyncio
async def test_account_team_scope_covers_lookups_and_search(linear_account):
    accessor = linear_account.accessor(team_ids=["TEAM2"])
    try:
        for handler, token in [
            (reads.project_view, "PROJ1"),
            (reads.document_view, "DOC1"),
            (reads.team_states, "ENG"),
            (reads.comment_list, "ENG-1"),
        ]:
            with pytest.raises(FileNotFoundError):
                await handler(accessor, [], [token], team())
        out, io = await reads.issue_view(accessor, [], ["ENG-1"], team())
        assert out is None and io.exit_code == 3
        out, _io = await reads.issue_query(
            accessor,
            [],
            [],
            Context(
                flags={"search": "ENG-1", "all_teams": True, "json": True}
            ),
        )
        assert await _json(out) == []
        users, _io = await reads.user_list(accessor, [], [], team())
        assert [user["email"] for user in await _json(users)] == [
            "eve@example.com"
        ]
    finally:
        await accessor.close()
