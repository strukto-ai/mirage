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

from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Any

from mirage.core.linear.client import LinearClient
from mirage.core.linear.normalize import normalize_project_issue
from mirage.core.linear.transport import (
    project_issue_pages,
    team_project_pages,
)
from mirage.utils.records import as_object, pick_string, require_id


async def _group_issues(
    client: LinearClient, team_id: str, projects: list[dict[str, Any]]
) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = {
        require_id(p): [] for p in projects
    }
    pages = project_issue_pages(client, team_id, list(grouped))
    async with aclosing(pages):
        async for page in pages:
            for issue in page:
                key = pick_string(as_object(issue.get("project")), "id")
                if key is not None and key in grouped:
                    grouped[key].append(normalize_project_issue(issue))
    return grouped


async def project_summaries(
    client: LinearClient,
    team: dict[str, Any],
    project_id: str | None = None,
) -> AsyncGenerator[dict[str, Any], None]:
    """Attach issues to projects one page at a time.

    Args:
        client (LinearClient): the team's account.
        team (dict[str, Any]): the team that owns the projects.
        project_id (str | None): select one project by ID or name.
    """
    team_id = require_id(team)
    pages = team_project_pages(client, team_id)
    async with aclosing(pages):
        async for projects in pages:
            if project_id is not None:
                projects = [
                    p
                    for p in projects
                    if project_id in (p.get("id"), p.get("name"))
                ]
            if not projects:
                continue
            grouped = await _group_issues(client, team_id, projects)
            for project in projects:
                issues = grouped[project["id"]]
                yield {**project, "issues": issues, "issue_count": len(issues)}
            if project_id is not None:
                return
