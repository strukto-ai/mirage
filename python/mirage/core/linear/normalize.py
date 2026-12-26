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

from typing import Any

from mirage.utils.records import (
    as_object,
    pick_string,
)


def normalize_project(
    project: dict[str, Any],
    *,
    team_id: str,
    team_key: str | None,
    team_name: str | None,
    issues: list[dict[str, Any]],
) -> dict[str, Any]:
    lead = as_object(project.get("lead"))
    return {
        "project_id": pick_string(project, "id"),
        "team_id": team_id,
        "team_key": team_key,
        "team_name": team_name,
        "name": pick_string(project, "name"),
        "description": pick_string(project, "description"),
        "state": pick_string(as_object(project.get("status")), "type"),
        "lead_id": pick_string(lead, "id"),
        "updated_at": pick_string(project, "updatedAt"),
        "url": pick_string(project, "url"),
        "issue_count": len(issues),
        "issues": issues,
    }


def normalize_project_issue(issue: dict[str, Any]) -> dict[str, Any]:
    state = as_object(issue.get("state"))
    return {
        "issue_id": pick_string(issue, "id"),
        "issue_key": pick_string(issue, "identifier"),
        "title": pick_string(issue, "title"),
        "state_id": pick_string(state, "id"),
        "state_name": pick_string(state, "name"),
        "url": pick_string(issue, "url"),
    }


def normalize_relation(
    relation: dict[str, Any], issue_id: str
) -> dict[str, Any]:
    source = relation["issue"]
    target = relation["relatedIssue"]
    incoming = source["id"] != issue_id
    issue, related = (target, source) if incoming else (source, target)
    kind = (
        "blocked-by"
        if incoming and relation["type"] == "blocks"
        else relation["type"]
    )
    return {
        "relation_id": relation["id"],
        "type": kind,
        "direction": "incoming" if incoming else "outgoing",
        "issue_id": issue["id"],
        "issue_key": issue["identifier"],
        "related_issue_id": related["id"],
        "related_issue_key": related["identifier"],
        "related_issue_title": related["title"],
    }
