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

# Relation behavior adapted from schpet/linear-cli v3.1.0,
# 02571d34be662e5487204841fb80bf23ed79b4f0, ISC.
# Copyright (c) Peter Schilling and contributors.
# See licenses/third_party/schpet-linear-cli.txt for the permission notice.

from collections.abc import AsyncGenerator
from contextlib import aclosing
from enum import Enum
from typing import Any, Literal, NotRequired, Required, TypedDict

from mirage.accessor.linear import LinearAccessor
from mirage.core.linear.errors import LinearAPIError
from mirage.core.linear.graphql import graphql_request
from mirage.core.linear.paginate import (
    connection_pages,
    next_cursor,
    paginate_connection,
)
from mirage.core.linear.queries import (
    COMMENT_CREATE_MUTATION,
    COMMENT_LIST_QUERY,
    COMMENT_TEAM_QUERY,
    COMMENT_UPDATE_MUTATION,
    FILTERED_ISSUES_QUERY,
    INCOMING_RELATIONS_QUERY,
    ISSUE_COMMENTS_QUERY,
    ISSUE_CONNECTIONS,
    ISSUE_CREATE_MUTATION,
    ISSUE_DETAIL_FIELDS,
    ISSUE_LOOKUP_QUERY,
    ISSUE_QUERY,
    ISSUE_SEARCH_QUERY,
    ISSUE_TEAM_QUERY,
    ISSUE_UPDATE_MUTATION,
    OUTGOING_RELATIONS_QUERY,
    PROJECT_ISSUES_QUERY,
    RELATION_CREATE_MUTATION,
    RELATION_DELETE_MUTATION,
    RELATION_ISSUE_QUERY,
    TEAM_CYCLES_QUERY,
    TEAM_DOCUMENTS_QUERY,
    TEAM_ISSUES_QUERY,
    TEAM_LABELS_QUERY,
    TEAM_LIST_QUERY,
    TEAM_MEMBERS_QUERY,
    TEAM_PROJECTS_QUERY,
    USER_LOOKUP_QUERY,
    VIEWER_QUERY,
)
from mirage.errors.fs import enoent, is_aborting


async def list_teams(
    accessor: LinearAccessor,
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor, TEAM_LIST_QUERY, None, ("teams",)
    )


async def filtered_teams(accessor: LinearAccessor) -> list[dict[str, Any]]:
    """The teams the account shows: all of them, or those in ``team_ids``.

    Args:
        accessor (LinearAccessor): linear accessor.
    """
    teams = await list_teams(accessor)
    if not accessor.config.team_ids:
        return teams
    return [
        team for team in teams if team.get("id") in accessor.config.team_ids
    ]


async def list_team_members(
    accessor: LinearAccessor,
    team_id: str,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor,
        TEAM_MEMBERS_QUERY,
        {"teamId": team_id},
        ("team", "members"),
        limit,
    )


async def list_filtered_issues(
    accessor: LinearAccessor,
    team_id: str,
    filters: dict[str, Any],
    priority: bool,
    limit: int | None,
) -> list[dict[str, Any]]:
    sort = [{"workflowState": {"order": "Ascending"}}]
    if priority:
        sort.append({"priority": {"order": "Descending", "nulls": "last"}})
    sort.append({"manual": {"order": "Ascending", "nulls": "last"}})
    scoped = {**filters, "team": {"id": {"eq": team_id}}}
    return await paginate_connection(
        accessor,
        FILTERED_ISSUES_QUERY,
        {"filter": scoped, "sort": sort},
        ("issues",),
        limit,
    )


def team_issue_pages(
    accessor: LinearAccessor,
    team_id: str,
    limit: int | None = None,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    return connection_pages(
        accessor,
        TEAM_ISSUES_QUERY,
        {"teamId": team_id},
        ("team", "issues"),
        limit,
    )


async def list_team_issues(
    accessor: LinearAccessor,
    team_id: str,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    async with aclosing(team_issue_pages(accessor, team_id, limit)) as pages:
        return [row async for page in pages for row in page]


def project_issue_pages(
    accessor: LinearAccessor, team_id: str, projects: list[str]
) -> AsyncGenerator[list[dict[str, Any]], None]:
    return connection_pages(
        accessor,
        PROJECT_ISSUES_QUERY,
        {"teamId": team_id, "filter": {"project": {"id": {"in": projects}}}},
        ("team", "issues"),
        None if projects else 0,
    )


def team_project_pages(
    accessor: LinearAccessor,
    team_id: str,
    limit: int | None = None,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    return connection_pages(
        accessor,
        TEAM_PROJECTS_QUERY,
        {"teamId": team_id},
        ("team", "projects"),
        limit,
    )


async def list_team_cycles(
    accessor: LinearAccessor,
    team_id: str,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor,
        TEAM_CYCLES_QUERY,
        {"teamId": team_id},
        ("team", "cycles"),
        limit,
    )


async def list_team_labels(
    accessor: LinearAccessor, team_id: str
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor, TEAM_LABELS_QUERY, {"teamId": team_id}, ("team", "labels")
    )


async def list_team_documents(
    accessor: LinearAccessor,
    team_id: str,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor,
        TEAM_DOCUMENTS_QUERY,
        {"teamId": team_id},
        ("documents",),
        limit,
    )


async def resolve_team(
    accessor: LinearAccessor, key_or_id: str
) -> dict[str, Any]:
    teams = await filtered_teams(accessor)
    for team in teams:
        if key_or_id.casefold() in (
            str(team.get(key, "")).casefold() for key in ("id", "key", "name")
        ):
            return team
    raise enoent(key_or_id)


async def get_issue(accessor: LinearAccessor, issue_id: str) -> dict[str, Any]:
    data = await graphql_request(accessor, ISSUE_QUERY, {"issueId": issue_id})
    issue: dict[str, Any] = data["issue"]
    return issue


async def list_issue_comments(
    accessor: LinearAccessor, issue_id: str
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor,
        ISSUE_COMMENTS_QUERY,
        {"issueId": issue_id},
        ("issue", "comments"),
    )


async def check_issue_scope(
    accessor: LinearAccessor, reference: str, *, comment: bool = False
) -> None:
    ids = accessor.config.team_ids
    if not ids:
        return
    query = COMMENT_TEAM_QUERY if comment else ISSUE_TEAM_QUERY
    data = await graphql_request(accessor, query, {"id": reference})
    issue = (
        (data.get("comment") or {}).get("issue")
        if comment
        else data.get("issue")
    )
    if ((issue or {}).get("team") or {}).get("id") not in ids:
        raise enoent(reference)


async def resolve_issue_id(
    accessor: LinearAccessor,
    issue_id: str | None = None,
    issue_key: str | None = None,
) -> str:
    if issue_id:
        return issue_id
    if not issue_key:
        raise ValueError("issue id or issue key is required")
    team_key, _, number_str = issue_key.partition("-")
    if not team_key or not number_str.isdigit():
        raise ValueError(f"invalid issue key: {issue_key}")
    data = await graphql_request(
        accessor,
        ISSUE_LOOKUP_QUERY,
        {
            "teamKey": team_key,
            "number": float(number_str),
        },
    )
    nodes: list[dict[str, Any]] = data["issues"]["nodes"]
    if not nodes:
        raise enoent(issue_key)
    found: str = nodes[0]["id"]
    return found


async def get_viewer(accessor: LinearAccessor) -> dict[str, Any]:
    """The user the installed key acts as.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
    """
    data = await graphql_request(accessor, VIEWER_QUERY, {})
    viewer: dict[str, Any] = data["viewer"]
    return viewer


async def resolve_user_id(
    accessor: LinearAccessor,
    assignee_id: str | None = None,
    assignee_email: str | None = None,
) -> str:
    if assignee_id:
        return assignee_id
    if not assignee_email:
        raise ValueError("assignee id or assignee email is required")
    data = await graphql_request(
        accessor, USER_LOOKUP_QUERY, {"email": assignee_email}
    )
    nodes: list[dict[str, Any]] = data["users"]["nodes"]
    if not nodes:
        raise enoent(assignee_email)
    found: str = nodes[0]["id"]
    return found


class IssueFields(TypedDict, total=False):
    """The fields a create and an update both set, as Linear names them."""

    stateId: str
    assigneeId: str | None
    projectId: str | None
    priority: int
    labelIds: list[str]
    dueDate: str | None
    parentId: str | None


class IssueCreateInput(IssueFields):
    teamId: Required[str]
    title: Required[str]
    description: NotRequired[str]


class IssueUpdateInput(IssueFields, total=False):
    title: str
    description: str


async def issue_create(
    accessor: LinearAccessor,
    *,
    team_id: str,
    title: str,
    description: str | None,
    fields: IssueFields | None = None,
) -> dict[str, Any]:
    if not team_id:
        raise ValueError("teamId is required")
    input_payload: IssueCreateInput = {
        **(fields or {}),
        "title": title,
        "teamId": team_id,
    }
    if description:
        input_payload["description"] = description
    data = await graphql_request(
        accessor, ISSUE_CREATE_MUTATION, {"input": input_payload}
    )
    created = data.get("issueCreate")
    issue = created.get("issue") if isinstance(created, dict) else None
    issue_id = issue.get("id") if isinstance(issue, dict) else None
    if not isinstance(issue_id, str) or not issue_id:
        raise LinearAPIError("issueCreate returned no id")
    return await get_issue(accessor, issue_id)


async def issue_update(
    accessor: LinearAccessor,
    *,
    issue_id: str,
    title: str | None,
    description: str | None,
    state_id: str | None = None,
    assignee_id: str | None = None,
    priority: int | None = None,
    project_id: str | None = None,
    label_ids: list[str] | None = None,
    fields: IssueFields | None = None,
) -> dict[str, Any]:
    payload: IssueUpdateInput = {**(fields or {})}
    if title is not None:
        payload["title"] = title
    if description is not None:
        payload["description"] = description
    if state_id is not None:
        payload["stateId"] = state_id
    if assignee_id is not None:
        payload["assigneeId"] = assignee_id
    if priority is not None:
        payload["priority"] = priority
    if project_id is not None:
        payload["projectId"] = project_id
    if label_ids is not None:
        payload["labelIds"] = list(label_ids)
    if not payload:
        raise ValueError("no updates provided")
    await graphql_request(
        accessor,
        ISSUE_UPDATE_MUTATION,
        {
            "id": issue_id,
            "input": payload,
        },
    )
    return await get_issue(accessor, issue_id)


async def comment_create(
    accessor: LinearAccessor, *, issue_id: str, body: str
) -> dict[str, Any]:
    data = await graphql_request(
        accessor,
        COMMENT_CREATE_MUTATION,
        {"input": {"issueId": issue_id, "body": body}},
    )
    comment: dict[str, Any] = data["commentCreate"]["comment"]
    issue = comment.get("issue") or {"id": issue_id}
    for item in await list_issue_comments(accessor, issue_id):
        if item.get("id") == comment.get("id"):
            return {**item, "issue": issue}
    raise RuntimeError("comment was created but is not among the issue's")


async def comment_update(
    accessor: LinearAccessor, *, comment_id: str, body: str
) -> dict[str, Any]:
    data = await graphql_request(
        accessor,
        COMMENT_UPDATE_MUTATION,
        {"id": comment_id, "input": {"body": body}},
    )
    comment: dict[str, Any] = data["commentUpdate"]["comment"]
    issue = comment.get("issue") or {}
    issue_id = issue.get("id")
    if issue_id:
        comments = await list_issue_comments(accessor, issue_id)
        for item in comments:
            if item.get("id") == comment_id:
                return {**item, "issue": issue}
    return comment


async def search_issues(
    accessor: LinearAccessor,
    query: str,
    limit: int = 50,
    *,
    comments: bool = False,
    team_id: str | None = None,
) -> list[dict[str, Any]]:
    variables: dict[str, Any] = {"term": query, "first": limit}
    if comments:
        variables["includeComments"] = True
    if team_id:
        variables["filter"] = {"team": {"id": {"eq": team_id}}}
    elif accessor.config.team_ids:
        variables["filter"] = {
            "team": {"id": {"in": accessor.config.team_ids}}
        }
    data = await graphql_request(accessor, ISSUE_SEARCH_QUERY, variables)
    search = data.get("searchIssues")
    nodes = search.get("nodes") if isinstance(search, dict) else None
    if not isinstance(nodes, list) or not all(
        isinstance(node, dict) and isinstance(node.get("id"), str)
        for node in nodes
    ):
        raise LinearAPIError("unexpected response from searchIssues")
    return nodes


class RelationType(str, Enum):
    BLOCKS = "blocks"
    BLOCKED_BY = "blocked-by"
    RELATED = "related"
    DUPLICATE = "duplicate"


RELATION_DIRECTIONS = {
    RelationType.BLOCKS: ("blocks", False),
    RelationType.BLOCKED_BY: ("blocks", True),
    RelationType.RELATED: ("related", False),
    RelationType.DUPLICATE: ("duplicate", False),
}


def relation_input(
    kind: RelationType, issue_id: str, related_issue_id: str
) -> dict[str, str]:
    stored, reverse = RELATION_DIRECTIONS[kind]
    source, target = (
        (related_issue_id, issue_id)
        if reverse
        else (issue_id, related_issue_id)
    )
    return {"issueId": source, "relatedIssueId": target, "type": stored}


def _relation_issue(value: Any) -> dict[str, Any]:
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("id"), str)
        or not value["id"]
    ):
        raise LinearAPIError("unexpected issue in relation response")
    if not isinstance(value.get("identifier"), str) or not isinstance(
        value.get("title"), str
    ):
        raise LinearAPIError("unexpected issue in relation response")
    return value


def _relation(value: Any) -> dict[str, Any]:
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("id"), str)
        or not value["id"]
    ):
        raise LinearAPIError("unexpected relation response")
    if not isinstance(value.get("type"), str) or not value["type"]:
        raise LinearAPIError("unexpected relation response")
    _relation_issue(value.get("issue"))
    _relation_issue(value.get("relatedIssue"))
    return value


async def get_relation_issue(
    accessor: LinearAccessor, reference: str
) -> dict[str, Any]:
    data = await graphql_request(
        accessor, RELATION_ISSUE_QUERY, {"issueId": reference}
    )
    issue = data.get("issue")
    if issue is None:
        raise enoent(reference)
    return _relation_issue(issue)


async def list_issue_relations(
    accessor: LinearAccessor,
    issue_id: str,
    *,
    incoming: bool = False,
) -> list[dict[str, Any]]:
    field = "inverseRelations" if incoming else "relations"
    query = INCOMING_RELATIONS_QUERY if incoming else OUTGOING_RELATIONS_QUERY
    after: str | None = None
    seen: set[str] = set()
    nodes: list[dict[str, Any]] = []
    while True:
        data = await graphql_request(
            accessor,
            query,
            {"issueId": issue_id, "first": 100, "after": after},
        )
        issue = data.get("issue")
        if issue is None:
            raise enoent(issue_id)
        page = issue.get(field) if isinstance(issue, dict) else None
        if not isinstance(page, dict) or not isinstance(
            page.get("nodes"), list
        ):
            raise LinearAPIError("unexpected relation page")
        nodes.extend(_relation(row) for row in page["nodes"])
        after = next_cursor(page.get("pageInfo"), seen, "relation")
        if after is None:
            return nodes


async def _relation_mutation(
    accessor: LinearAccessor,
    query: str,
    variables: dict[str, Any],
    operation: Literal["create", "delete"],
) -> dict[str, Any]:
    try:
        return await graphql_request(accessor, query, variables)
    except Exception as exc:
        if is_aborting(exc) or (
            isinstance(exc, LinearAPIError)
            and (exc.status is None or exc.status < 500)
        ):
            raise
        raise LinearAPIError(
            f"could not confirm {operation} relation; the outcome is unknown, "
            "check relations before retrying"
        ) from exc


async def issue_relation_create(
    accessor: LinearAccessor, payload: dict[str, str]
) -> dict[str, Any]:
    data = await _relation_mutation(
        accessor, RELATION_CREATE_MUTATION, {"input": payload}, "create"
    )
    result = data.get("issueRelationCreate")
    if not isinstance(result, dict) or type(result.get("success")) is not bool:
        raise LinearAPIError(
            "unexpected create relation response; the outcome is unknown, "
            "check relations before retrying"
        )
    if not result["success"]:
        raise LinearAPIError("Linear did not create the relation")
    try:
        created = _relation(result.get("issueRelation"))
        if (
            created["type"] != payload.get("type")
            or created["issue"]["id"] != payload.get("issueId")
            or created["relatedIssue"]["id"] != payload.get("relatedIssueId")
        ):
            raise LinearAPIError(
                "created relation did not match the requested issues and type"
            )
        return created
    except LinearAPIError as exc:
        raise LinearAPIError(
            "unexpected create relation response; the outcome is unknown, "
            "check relations before retrying"
        ) from exc


async def issue_relation_delete(
    accessor: LinearAccessor, relation_id: str
) -> None:
    data = await _relation_mutation(
        accessor, RELATION_DELETE_MUTATION, {"id": relation_id}, "delete"
    )
    result = data.get("issueRelationDelete")
    if not isinstance(result, dict) or type(result.get("success")) is not bool:
        raise LinearAPIError(
            "unexpected delete relation response; the outcome is unknown, "
            "check relations before retrying"
        )
    if not result["success"]:
        raise LinearAPIError("Linear did not delete the relation")


def _selection(name: str, *, more: bool = False) -> str:
    args = "first: 250" if name == "children" else "first: 50"
    if more:
        args += ", after: $after"
    if name == "comments":
        args += ", orderBy: createdAt"
    return (
        f"{name}({args}) {{ nodes {{ {ISSUE_CONNECTIONS[name]} }} "
        "pageInfo { hasNextPage endCursor } }"
    )


async def issue_details(
    accessor: LinearAccessor, key: str, *, comments: bool
) -> dict[str, Any] | None:
    """Load the issue and the first pages together. Follow only unfinished connections.

    Args:
        accessor (LinearAccessor): account for the request.
        key (str): the issue identifier.
        comments (bool): whether to request comment threads.
    """
    operation = (
        "GetIssueDetailsWithComments" if comments else "GetIssueDetails"
    )
    names = [
        name for name in ISSUE_CONNECTIONS if name != "comments" or comments
    ]
    parts = [_selection(name) for name in names]
    parts.insert(1, "parent { identifier title state { name color } }")
    query = (
        f"query {operation}($id: String!) {{ issue(id: $id) {{ "
        + ISSUE_DETAIL_FIELDS
        + " ".join(parts)
        + " } }"
    )
    data = await graphql_request(accessor, query, {"id": key})
    issue: dict[str, Any] | None = data["issue"]
    if issue is None:
        return None
    for name in names:
        page = issue[name]
        rows = []
        seen: set[str] = set()
        while True:
            rows.extend(page["nodes"])
            cursor = next_cursor(page.get("pageInfo"), seen, name)
            if cursor is None:
                break
            query = (
                "query IssueDetailsPage($id: String!, $after: String!) { "
                "issue(id: $id) { " + _selection(name, more=True) + " } }"
            )
            data = await graphql_request(
                accessor, query, {"id": key, "after": cursor}
            )
            page = data["issue"][name]
        issue[name] = rows
    return issue


async def comment_list(
    accessor: LinearAccessor, key: str
) -> list[dict[str, Any]]:
    return await paginate_connection(
        accessor, COMMENT_LIST_QUERY, {"id": key}, ("issue", "comments")
    )
