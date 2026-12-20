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

from contextlib import aclosing

import pytest

from mirage.core.linear.projects import project_summaries


async def _seed_pages(linear_account):
    projects = [
        {
            "id": f"PROJ{n}",
            "teamId": "TEAM1",
            "name": f"Project {n}",
            "updatedAt": "2026-04-05T00:00:00Z",
            "seq": n,
        }
        for n in range(2, 102)
    ]
    await linear_account.run.add_rows({"projects": projects})
    await linear_account.run.record_requests()


@pytest.mark.asyncio
async def test_close_after_one_summary_leaves_later_pages_unread(
    linear_account, accessor
):
    await _seed_pages(linear_account)
    async with aclosing(project_summaries(accessor, {"id": "TEAM1"})) as rows:
        assert await linear_account.asked() == []
        project, summary = await anext(rows)
        assert project["id"] == summary["project_id"] == "PROJ1"
        assert [issue["issue_id"] for issue in summary["issues"]] == ["ISSUE1"]
    asked = await linear_account.asked()
    assert [op for op, _ in asked] == ["TeamProjects", "TeamIssues"]
    assert asked[1][1]["filter"]["project"]["id"]["in"] == [
        f"PROJ{n}" for n in range(1, 51)
    ]


@pytest.mark.asyncio
async def test_lookup_on_second_page_skips_unrelated_issues_and_third_page(
    linear_account, accessor
):
    await _seed_pages(linear_account)
    rows = project_summaries(accessor, {"id": "TEAM1"}, project_id="PROJ51")
    assert [
        (project["id"], summary["issues"]) async for project, summary in rows
    ] == [("PROJ51", [])]
    asked = await linear_account.asked()
    assert [op for op, _ in asked] == [
        "TeamProjects",
        "TeamProjects",
        "TeamIssues",
    ]
    assert asked[1][1]["after"] == "PROJ50"
    assert asked[2][1]["filter"]["project"]["id"]["in"] == ["PROJ51"]
