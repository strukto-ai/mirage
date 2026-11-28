from unittest.mock import AsyncMock, patch

import pytest

from mirage.accessor.linear import LinearAccessor
from mirage.core.linear.client import (
    LinearAPIError,
    graphql_request,
    list_team_issues,
)
from mirage.core.linear.config import LinearConfig


def test_linear_api_error_preserves_explicit_empty_error_list():
    errors: list[dict] = []
    exc = LinearAPIError("failed", errors=errors)

    assert exc.errors is errors


async def _add_issues(linear_account, count: int) -> None:
    """Store ``count`` more Engineering issues, as other clients made them.
    The run reloads, which restarts the recording."""
    values = ", ".join(
        "('default', ?, 'TEAM1', ?, ?, 'More', '', ?, ?, ?)"
        for _ in range(count)
    )
    params = [
        value
        for n in range(count)
        for value in (
            f"MORE{n}",
            f"ENG-{100 + n}",
            100 + n,
            "2026-04-02T00:00:00Z",
            "2026-04-02T00:00:00Z",
            100 + n,
        )
    ]
    await linear_account.run.execute(
        "INSERT INTO Issue (tenant, id, teamId, identifier, number, title, "
        f"description, createdAt, updatedAt, seq) VALUES {values}",
        *params,
    )
    await linear_account.run.record_requests()


# A walk's limit stops the paging at the page that brings that many: Linear
# answers 50 issues a page, so a team of 62 is one page under a limit of
# one and two without.
@pytest.mark.asyncio
async def test_a_team_listing_pages_no_further_than_a_walks_limit(
    linear_account, accessor
):
    await _add_issues(linear_account, 60)
    issues = await list_team_issues(accessor, "TEAM1", 1)
    assert len(issues) == 50
    assert await linear_account.count("TeamIssues") == 1
    assert len(await list_team_issues(accessor, "TEAM1")) == 62
    assert await linear_account.count("TeamIssues") == 3


# Linear filters a team's issues to the projects named, so a project
# listing reads no issue outside them; no project asks nothing.
@pytest.mark.asyncio
async def test_a_project_scoped_listing_asks_only_for_those_projects(
    linear_account, accessor
):
    scoped = await list_team_issues(
        accessor, "TEAM1", projects=["PROJ1", "P2"]
    )
    assert [issue["id"] for issue in scoped] == ["ISSUE1"]
    assert await list_team_issues(accessor, "TEAM1", projects=[]) == []
    asked = [
        v for name, v in await linear_account.asked() if name == "TeamIssues"
    ]
    assert [v["filter"] for v in asked] == [
        {"project": {"id": {"in": ["PROJ1", "P2"]}}}
    ]


# A faithful Linear never answers without a data object, so these hand the
# client each malformed body directly.
@pytest.mark.asyncio
@pytest.mark.parametrize("body", [None, {}, {"data": []}, {"data": None}])
async def test_invalid_graphql_response_is_a_service_error(body):
    async with LinearAccessor(LinearConfig(api_key="token")) as accessor:
        with patch(
            "mirage.core.linear.client.api_request",
            AsyncMock(return_value=body),
        ):
            with pytest.raises(LinearAPIError, match="no data object"):
                await graphql_request(accessor, "query { viewer { id } }")
