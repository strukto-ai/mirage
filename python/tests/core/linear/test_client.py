import pytest

from mirage.core.linear.client import list_team_issues, project_issue_pages
from mirage.core.linear.errors import LinearAPIError
from tests.fixtures.linear_account import GRAPHQL


def test_linear_api_error_preserves_explicit_empty_error_list():
    errors: list[dict] = []
    exc = LinearAPIError("failed", errors=errors)

    assert exc.errors is errors


async def _add_issues(linear_account, count: int) -> None:
    """Store ``count`` more Engineering issues, as other clients made them.
    The run reloads, which restarts the recording."""
    issues = [
        {
            "id": f"MORE{n}",
            "teamId": "TEAM1",
            "identifier": f"ENG-{100 + n}",
            "number": 100 + n,
            "title": "More",
            "description": "",
            "createdAt": "2026-04-02T00:00:00Z",
            "updatedAt": "2026-04-02T00:00:00Z",
            "seq": 100 + n,
        }
        for n in range(count)
    ]
    await linear_account.run.add_rows({"issues": issues})
    await linear_account.run.record_requests()


# Each request asks for at most the number of entries the walk can still use.
@pytest.mark.asyncio
async def test_a_team_listing_pages_no_further_than_a_walks_limit(
    linear_account, accessor
):
    await _add_issues(linear_account, 60)
    assert await list_team_issues(accessor, "TEAM1", 0) == []
    assert len(await list_team_issues(accessor, "TEAM1", 1)) == 1
    assert len(await list_team_issues(accessor, "TEAM1", 51)) == 51
    assert len(await list_team_issues(accessor, "TEAM1")) == 62
    sizes = [
        v["first"]
        for op, v in await linear_account.asked()
        if op == "TeamIssues"
    ]
    assert sizes == [1, 50, 1, 50, 50]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cursor", "calls"), [(None, 1), ("", 1), ("same", 2)]
)
async def test_a_team_listing_stops_on_a_stalled_cursor(
    linear_account, accessor, cursor, calls
):
    info = {"hasNextPage": True, "endCursor": cursor}
    issues = {"nodes": [{"id": "1"}], "pageInfo": info}
    body = {"data": {"team": {"issues": issues}}}
    await linear_account.run.answer_next(
        "POST", GRAPHQL, 200, body, times=calls
    )
    with pytest.raises(LinearAPIError, match="pagination did not advance"):
        await list_team_issues(accessor, "TEAM1")
    assert await linear_account.count("TeamIssues") == calls


@pytest.mark.asyncio
@pytest.mark.parametrize("team", [None, {}, {"issues": {"nodes": {}}}])
async def test_a_team_listing_rejects_a_malformed_connection(
    linear_account, accessor, team
):
    await linear_account.run.answer_next(
        "POST", GRAPHQL, 200, {"data": {"team": team}}
    )
    with pytest.raises(
        LinearAPIError, match=r"unexpected GraphQL shape at team\.issues"
    ):
        await list_team_issues(accessor, "TEAM1")


@pytest.mark.asyncio
async def test_a_team_listing_ignores_an_unused_cursor(
    linear_account, accessor
):
    nodes = [{"id": "1"}, {"id": "2"}]
    issues = {"nodes": nodes, "pageInfo": {"hasNextPage": True}}
    body = {"data": {"team": {"issues": issues}}}
    await linear_account.run.answer_next("POST", GRAPHQL, 200, body)
    assert await list_team_issues(accessor, "TEAM1", 1) == nodes[:1]
    assert await linear_account.count("TeamIssues") == 1


# Linear filters a team's issues to the projects named, so a project
# listing reads no issue outside them; no project asks nothing.
@pytest.mark.asyncio
async def test_a_project_scoped_listing_asks_only_for_those_projects(
    linear_account, accessor
):
    pages = project_issue_pages(accessor, "TEAM1", ["PROJ1", "P2"])
    assert [issue["id"] async for page in pages for issue in page] == [
        "ISSUE1"
    ]
    empty = project_issue_pages(accessor, "TEAM1", [])
    assert [page async for page in empty] == []
    asked = [
        v for name, v in await linear_account.asked() if name == "TeamIssues"
    ]
    assert [v["filter"] for v in asked] == [
        {"project": {"id": {"in": ["PROJ1", "P2"]}}}
    ]
