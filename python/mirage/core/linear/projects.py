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

from mirage.accessor.linear import LinearAccessor
from mirage.core.linear.client import project_issue_pages, team_project_pages
from mirage.core.linear.normalize import (
    normalize_project,
    normalize_project_issue,
)
from mirage.utils.records import as_object, pick_string, require_id


async def _group_issues(
    accessor: LinearAccessor, team_id: str, projects: list[dict[str, Any]]
) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = {
        require_id(p): [] for p in projects
    }
    pages = project_issue_pages(accessor, team_id, list(grouped))
    async with aclosing(pages):
        async for page in pages:
            for issue in page:
                key = pick_string(as_object(issue.get("project")), "id")
                if key is not None and key in grouped:
                    grouped[key].append(normalize_project_issue(issue))
    return grouped


async def project_summaries(
    accessor: LinearAccessor,
    team: dict[str, Any],
    *,
    limit: int | None = None,
    project_id: str | None = None,
    match_name: bool = False,
) -> AsyncGenerator[tuple[dict[str, Any], dict[str, Any]], None]:
    """Pair each project with its document, one project page at a time.

    Args:
        accessor (LinearAccessor): the team's account.
        team (dict[str, Any]): team id, key and name.
        limit (int | None): remaining projects the listing can use.
        project_id (str | None): select just this project for a single read.
        match_name (bool): also accept a project name for a CLI lookup.
    """
    team_id = require_id(team)
    pages = team_project_pages(accessor, team_id, limit)
    async with aclosing(pages):
        async for projects in pages:
            if project_id is not None:
                projects = [
                    p
                    for p in projects
                    if p.get("id") == project_id
                    or (match_name and p.get("name") == project_id)
                ]
            if not projects:
                continue
            grouped = await _group_issues(accessor, team_id, projects)
            for project in projects:
                yield (
                    project,
                    normalize_project(
                        project,
                        team_id=team_id,
                        team_key=team.get("key"),
                        team_name=team.get("name"),
                        issues=grouped[project["id"]],
                    ),
                )
            if project_id is not None:
                return
