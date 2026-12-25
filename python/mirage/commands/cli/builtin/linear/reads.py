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

import functools
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from datetime import datetime, timezone
from typing import Any

from mirage.accessor.linear import LinearAccessor
from mirage.commands.cli.builtin.linear.issue.filters import issue_filters
from mirage.commands.cli.builtin.linear.issue.relation import prepare_reference
from mirage.commands.cli.builtin.linear.util import all_users
from mirage.commands.cli.operand import first_text
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import (
    check_issue_scope,
    filtered_teams,
    issue_details,
    list_filtered_issues,
    list_team_cycles,
    list_team_documents,
    list_team_labels,
    list_team_members,
    resolve_team,
    search_issues,
)
from mirage.core.linear.client import (
    comment_list as issue_comments,
)
from mirage.core.linear.projects import project_summaries
from mirage.core.render.json import compact_json_text, json_bytes
from mirage.errors.fs import enoent
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec


def _project(
    project: dict[str, Any], document: dict[str, Any]
) -> dict[str, Any]:
    issues = [
        {
            "id": item["issue_id"],
            "identifier": item["issue_key"],
            "title": item["title"],
            "url": item["url"],
            "state": {"id": item["state_id"], "name": item["state_name"]},
        }
        for item in document["issues"]
    ]
    return {**project, "issues": issues, "issue_count": len(issues)}


def _local_date(value: str) -> str:
    return str(datetime.fromisoformat(value).astimezone().date())


def _field(row: dict[str, Any], key: str) -> str:
    value = row.get(key)
    if isinstance(value, dict):
        value = value.get("name") or value.get("type")
    if not value and value != 0:
        return "-"
    if key == "updatedAt":
        return _local_date(value)
    if key in ("startsAt", "endsAt"):
        return str(value)[:10]
    return str(value)


def _list(
    fl: FlagView,
    rows: list[dict[str, Any]],
    header: str,
    keys: tuple[str, ...],
) -> bytes:
    if fl.as_bool("json"):
        return json_bytes(rows) + b"\n"
    table = [header.split()] + [
        [_field(row, key) for key in keys] for row in rows
    ]
    widths = [max(map(len, column)) for column in zip(*table, strict=True)]
    return "".join(
        "  ".join(
            cell.ljust(width) for cell, width in zip(row, widths, strict=True)
        ).rstrip()
        + "\n"
        for row in table
    ).encode()


def _detail(
    fl: FlagView, row: dict[str, Any], heading: str, body: str
) -> bytes:
    if fl.as_bool("json"):
        return json_bytes(row) + b"\n"
    return f"# {row.get(heading) or ''}\n\n{row.get(body) or ''}\n".encode()


def _require_team(fl: FlagView) -> str:
    team = fl.as_str("team")
    if not team:
        raise ValueError("--team is required")
    return team


async def _team_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    teams = await filtered_teams(accessor)
    return _list(
        fl, teams, "KEY NAME UPDATED ID", ("key", "name", "updatedAt", "id")
    )


async def _team_states(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, first_text(texts, "team key"))
    return _list(fl, team["states"]["nodes"], "NAME TYPE", ("name", "type"))


async def _team_members(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, first_text(texts, "team key"))
    users = await list_team_members(accessor, team["id"])
    return _list(
        fl, users, "NAME USERNAME EMAIL", ("name", "displayName", "email")
    )


async def _scope_links(
    accessor: LinearAccessor, issues: list[dict[str, Any]]
) -> None:
    if not accessor.config.team_ids:
        return
    keys = {team["key"] for team in await filtered_teams(accessor)}
    for issue in issues:
        parent = issue.get("parent")
        if parent and parent["identifier"].partition("-")[0] not in keys:
            issue["parent"] = None
        if issue.get("children"):
            issue["children"] = [
                row
                for row in issue["children"]
                if row["identifier"].partition("-")[0] in keys
            ]


def _issue_limit(fl: FlagView) -> int | None:
    value = fl.as_str("limit", "50")
    if value == "all":
        return None
    digits = value.lstrip("0")
    if len(digits) <= 10 and digits.isascii() and digits.isdigit():
        limit = int(digits)
        if limit < 2**32:
            return limit
    raise UsageError(
        f"error: invalid value '{value}' for '--limit <LIMIT>': "
        f"expected a positive number or `all`, got {compact_json_text(value)}"
        "\n\nFor more information, try '--help'."
    )


async def _issue_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    limit = _issue_limit(fl)
    team_id, filters, priority = await issue_filters(
        accessor, _require_team(fl), fl
    )
    issues = await list_filtered_issues(
        accessor, team_id, filters, priority, limit
    )
    await _scope_links(accessor, issues)
    for issue in issues:
        issue["labels"] = issue["labels"]["nodes"]
    return _list(
        fl,
        issues,
        "ID TITLE STATE UPDATED",
        ("identifier", "title", "state", "updatedAt"),
    )


def _handle(user: dict[str, Any] | None) -> str:
    if not user:
        return "Unassigned"
    return "@" + (user.get("displayName") or user.get("name") or "unknown")


def _markdown(issue: dict[str, Any], show_resolved: bool) -> str:
    priorities = ("---", "⚠⚠⚠", "▄▆█", "▄▆ ", "▄  ")
    fields = [
        ("State", (issue.get("state") or {}).get("name") or ""),
        ("Priority", priorities[issue.get("priority") or 0]),
        ("Assignee", _handle(issue.get("assignee"))),
    ]
    if issue.get("delegate"):
        fields.append(("Delegate", _handle(issue["delegate"])))
    for key, label in (
        ("project", "Project"),
        ("projectMilestone", "Milestone"),
    ):
        if issue.get(key):
            fields.append((label, issue[key]["name"]))
    cycle = issue.get("cycle")
    if cycle:
        period = (
            " (now)"
            if cycle["isActive"]
            else " (next)"
            if cycle["isNext"]
            else " (previous)"
            if cycle["isPrevious"]
            else ""
        )
        title = f"#{cycle['number']} {cycle.get('name') or ''}".rstrip()
        fields.append(("Cycle", title + period))
    text = f"# {issue['identifier']}: {issue['title']}\n\n"
    text += " | ".join(f"**{key}:** {value}" for key, value in fields)
    if issue.get("description"):
        text += "\n\n" + issue["description"]
    parent = issue.get("parent")
    for name, rows in (
        ("Parent", [parent] if parent else []),
        ("Sub-issues", issue["children"]),
    ):
        if rows:
            text += f"\n\n## {name}\n\n"
            for row in rows:
                state = (row.get("state") or {}).get("name") or ""
                text += (
                    f"- **{row['identifier']}**: {row['title']} _[{state}]_\n"
                )
    for key, title in (
        ("attachments", "Attachments"),
        ("documents", "Documents"),
    ):
        if issue[key]:
            text += f"\n\n## {title}\n\n"
            for item in issue[key]:
                text += f"- [{item['title']}]({item['url']})\n"
    comments = issue.get("comments", [])
    hidden = {
        row["id"]
        for row in comments
        if row.get("resolvedAt") and not show_resolved
    }
    shown = [
        row
        for row in comments
        if row["id"] not in hidden
        and (row.get("parent") or {}).get("id") not in hidden
    ]
    if shown:
        text += "\n\n## Comments\n\n"
        for row in sorted(shown, key=lambda row: row["createdAt"]):
            user = _handle(row.get("user") or row.get("externalUser"))
            date = _local_date(row["createdAt"])
            resolved = " [resolved]" if row.get("resolvedAt") else ""
            text += (
                f"- **{user}** commented *{date}* [{row['id']}]{resolved}\n\n"
            )
            text += (
                "\n".join("  " + line for line in row["body"].splitlines())
                + "\n\n"
            )
    if hidden:
        suffix = "s" if len(hidden) > 1 else ""
        text += f"\n\nResolved thread{suffix} hidden: {len(hidden)}. "
        text += "Use --show-resolved-threads to show them."
    return text + "\n"


def _dates(rows: list[dict[str, Any]]) -> None:
    for row in rows:
        for key in ("createdAt", "updatedAt", "resolvedAt", "editedAt"):
            if row.get(key):
                stamp = datetime.fromisoformat(row[key]).astimezone(
                    timezone.utc
                )
                row[key] = stamp.isoformat(timespec="milliseconds").replace(
                    "+00:00", "Z"
                )


def _view_error(message: str, code: int = 2) -> tuple[None, IOResult]:
    return None, IOResult(
        stderr=encode_text(f"✗ Failed to view issue: {message}\n"),
        exit_code=code,
    )


async def issue_view(
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    if not texts:
        return _view_error(
            "Not in a git repository\n"
            "  Pass an issue ID like ENG-123, or run from inside the repository."
        )
    try:
        key = prepare_reference(texts[0])
    except ValueError:
        return _view_error(
            "Could not determine issue ID\n"
            "  Pass an issue ID like ENG-123, or run from "
            "a git branch whose name contains one."
        )
    try:
        await check_issue_scope(accessor, key)
    except FileNotFoundError:
        return _view_error(f"Issue not found: {key}", 3)
    issue = await issue_details(
        accessor, key, comments=not fl.as_bool("no_comments")
    )
    if issue is None:
        return _view_error(f"Issue not found: {key}", 3)
    await _scope_links(accessor, [issue])
    if fl.as_bool("json"):
        for name in ("comments", "attachments", "documents"):
            _dates(issue.get(name, []))
        return json_bytes(issue) + b"\n", IOResult()
    return _markdown(
        issue, fl.as_bool("show_resolved_threads")
    ).encode(), IOResult()


async def _project_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, _require_team(fl))
    async with aclosing(project_summaries(accessor, team)) as summaries:
        projects = [_project(project, doc) async for project, doc in summaries]
        return _list(
            fl,
            projects,
            "NAME STATUS UPDATED",
            ("name", "status", "updatedAt"),
        )


async def _project_view(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    project_id = first_text(texts, "project id")
    for team in await filtered_teams(accessor):
        summaries = project_summaries(
            accessor, team, project_id=project_id, match_name=True
        )
        async with aclosing(summaries):
            async for project, document in summaries:
                return _detail(
                    fl, _project(project, document), "name", "description"
                )
    raise enoent(project_id)


async def _cycle_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, _require_team(fl))
    cycles = await list_team_cycles(accessor, team["id"])
    return _list(
        fl,
        cycles,
        "# NAME START END",
        ("number", "name", "startsAt", "endsAt"),
    )


async def _cycle_view(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, _require_team(fl))
    cycle_id = first_text(texts, "cycle id")
    cycles = await list_team_cycles(accessor, team["id"])
    for cycle in cycles:
        if cycle_id in (cycle.get("name"), str(cycle.get("number"))) or (
            cycle_id == "active" and cycle.get("isActive")
        ):
            return _detail(fl, cycle, "name", "startsAt")
    raise enoent(cycle_id)


async def _label_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, _require_team(fl))
    labels = await list_team_labels(accessor, team["id"])
    return _list(fl, labels, "ID NAME COLOR", ("id", "name", "color"))


async def _comment_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    key = prepare_reference(first_text(texts, "issue key"))
    await check_issue_scope(accessor, key)
    comments = await issue_comments(accessor, key)
    _dates(comments)
    if fl.as_bool("json"):
        return json_bytes(comments) + b"\n"
    lines = []
    for row in comments:
        user = _handle(row.get("user") or row.get("externalUser"))
        date = _local_date(row["createdAt"])
        resolved = " [resolved]" if row.get("resolvedAt") else ""
        lines.append(
            f"{user} commented {date} [{row['id']}]{resolved}\n{row['body']}\n\n"
        )
    return "".join(lines).encode()


async def _user_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    users = await all_users(accessor)
    return _list(
        fl, users, "NAME USERNAME EMAIL", ("name", "displayName", "email")
    )


async def _document_list(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    team = await resolve_team(accessor, _require_team(fl))
    documents = await list_team_documents(accessor, team["id"])
    return _list(fl, documents, "TITLE UPDATED", ("title", "updatedAt"))


async def _document_view(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    document_id = first_text(texts, "document id")
    for team in await filtered_teams(accessor):
        for document in await list_team_documents(accessor, team["id"]):
            if document.get("id") == document_id:
                return _detail(fl, document, "title", "content")
    raise enoent(document_id)


async def _issue_query(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> bytes:
    query = fl.as_str("search")
    if not query:
        raise ValueError("a search query is required")
    team = fl.as_str("team")
    if bool(team) == fl.as_bool("all_teams"):
        raise ValueError("specify either --team or --all-teams")
    team_id = (await resolve_team(accessor, team))["id"] if team else None
    results = await search_issues(
        accessor,
        query,
        comments=fl.as_bool("search_comments"),
        team_id=team_id,
    )
    return _list(
        fl, results, "ID TITLE STATE", ("identifier", "title", "state")
    )


async def _dispatch(
    runner: Callable[[LinearAccessor, list[str], FlagView], Awaitable[bytes]],
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    data = await runner(accessor, texts, fl)
    return data, IOResult()


team_list = functools.partial(_dispatch, _team_list)
team_states = functools.partial(_dispatch, _team_states)
team_members = functools.partial(_dispatch, _team_members)
issue_list = functools.partial(_dispatch, _issue_list)
project_list = functools.partial(_dispatch, _project_list)
project_view = functools.partial(_dispatch, _project_view)
cycle_list = functools.partial(_dispatch, _cycle_list)
cycle_view = functools.partial(_dispatch, _cycle_view)
label_list = functools.partial(_dispatch, _label_list)
comment_list = functools.partial(_dispatch, _comment_list)
user_list = functools.partial(_dispatch, _user_list)
document_list = functools.partial(_dispatch, _document_list)
document_view = functools.partial(_dispatch, _document_view)
issue_query = functools.partial(_dispatch, _issue_query)
