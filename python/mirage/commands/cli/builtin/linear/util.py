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

import re
from contextlib import aclosing
from typing import Any, cast

from mirage.commands.cli.builtin.linear.issue.relation import prepare_reference
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.linear.client import LinearClient
from mirage.core.linear.transport import (
    check_issue_scope,
    filtered_teams,
    get_viewer,
    list_team_labels,
    list_team_members,
    resolve_issue_id,
    resolve_user_id,
    team_project_pages,
)
from mirage.core.linear.types import IssueFields
from mirage.errors.fs import enoent
from mirage.io.types import ByteSource, materialize
from mirage.utils.records import as_object, records, require_id, string_of

ISSUE_KEY_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*-[0-9]+$")
UUID_RE = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")


async def resolve_issue(client: LinearClient, token: str) -> str:
    """Resolve an issue operand: an ENG-42 key or a raw ID.

    Args:
        client (LinearClient): the install's Linear handle.
        token (str): issue key or ID as typed.

    Returns:
        str: the issue's ID.
    """
    if "/" in token:
        token = prepare_reference(token)
    await check_issue_scope(client, token)
    if ISSUE_KEY_RE.match(token):
        return await resolve_issue_id(client, issue_key=token.upper())
    return token


async def _resolve_state_id(
    client: LinearClient,
    team_id: str,
    state_name: str,
) -> str:
    """Resolve a workflow state from its name, its ID or its type.

    Args:
        client (LinearClient): the install's Linear handle.
        team_id (str): the issue's team, whose states it is among.
        state_name (str): what names it, in any case; a type such as
            ``started`` is the first state of that type.

    Returns:
        str: the state's ID.
    """
    wanted = state_name.lower()
    for team in await filtered_teams(client):
        if team.get("id") != team_id:
            continue
        states = records(as_object(team.get("states")).get("nodes"))
        for key in ("name", "id", "type"):
            for state in states:
                if string_of(state, key).lower() == wanted:
                    return require_id(state)
    raise enoent(state_name)


def resolve_label_id(labels: list[dict[str, Any]], name: str) -> str:
    for label in labels:
        if name in (label.get("id"), label.get("name")):
            return require_id(label)
    raise enoent(name)


async def all_users(client: LinearClient) -> list[dict[str, Any]]:
    """Every member of every team, once.

    Args:
        client (LinearClient): the install's Linear handle.
    """
    users: dict[str, dict[str, Any]] = {}
    for team in await filtered_teams(client):
        for user in await list_team_members(client, team["id"]):
            users.setdefault(require_id(user), user)
    return list(users.values())


async def find_user(client: LinearClient, who: str) -> dict[str, Any]:
    """The user an email, name or ID names, or ``me``.

    Args:
        client (LinearClient): the install's Linear handle.
        who (str): what names the user, in any case.
    """
    if who in ("me", "@me"):
        return await get_viewer(client)
    if not who:
        raise enoent(who)
    wanted = who.lower()
    for user in await all_users(client):
        if any(
            string_of(user, key).lower() == wanted
            for key in ("email", "name", "displayName", "id")
        ):
            return user
    raise enoent(who)


async def _assignee_id(client: LinearClient, who: str) -> str:
    if UUID_RE.match(who):
        return who
    if "@" in who and who != "@me":
        return await resolve_user_id(client, assignee_email=who)
    return require_id(await find_user(client, who))


async def issue_fields(
    client: LinearClient, fl: FlagView, team_id: str
) -> IssueFields:
    """Read the fields `issue create` and `issue update` share.

    Args:
        client (LinearClient): the install's Linear handle.
        fl (FlagView): the leaf's flags.
        team_id (str): the issue's team, scoping the state and labels.
    """
    fields: IssueFields = {}
    assignee = fl.as_str("assignee")
    if assignee:
        fields["assigneeId"] = await _assignee_id(client, assignee)
    priority = fl.as_str("priority")
    if priority is not None:
        names = ("none", "urgent", "high", "medium", "low")
        if priority in ("0", "1", "2", "3", "4"):
            fields["priority"] = int(priority)
        elif priority.lower() in names:
            fields["priority"] = names.index(priority.lower())
        else:
            raise ValueError(
                "priority must be none, urgent, high, medium, low or 0-4"
            )
    project = fl.as_str("project")
    if project:
        fields["projectId"] = await resolve_project_id(
            client, team_id, project
        )
    state = fl.as_str("state")
    if state:
        fields["stateId"] = await _resolve_state_id(client, team_id, state)
    labels = fl.as_list("label")
    if labels:
        available = await list_team_labels(client, team_id)
        fields["labelIds"] = [
            resolve_label_id(available, name) for name in labels
        ]
    due_date = fl.as_str("due_date")
    if due_date:
        fields["dueDate"] = due_date
    parent = fl.as_str("parent")
    if parent:
        fields["parentId"] = await resolve_issue(client, parent)
    return fields


async def resolve_project_id(
    client: LinearClient, team_id: str, name: str
) -> str:
    async with aclosing(team_project_pages(client, team_id)) as pages:
        async for projects in pages:
            for project in projects:
                if name in (project.get("id"), project.get("name")):
                    return cast(str, project["id"])
    raise enoent(name)


async def markdown_input(fl: FlagView, ctx: Context, field: str) -> str | None:
    text = fl.as_str(field)
    file = fl.as_path(field + "_file")
    if file is not None:
        if text is not None:
            raise ValueError(f"choose either --{field} or --{field}-file")
        if file.raw_path != "-":
            if ctx.vfs is None:
                raise RuntimeError("no workspace files")
            return (await ctx.vfs.read(file)).decode().rstrip("\n")
    return text if text is not None else await piped_text(ctx.stdin)


async def piped_text(stdin: ByteSource | None) -> str | None:
    """Free text piped to the line, or None when nothing was piped.

    Empty input counts as nothing piped: a line whose stdin is
    ``/dev/null``, as every command an agent runs without a terminal
    has, must not set a description or a comment body to "". The
    pipe's trailing newline (``echo body | ...``) is not part of the
    text.

    Args:
        stdin (ByteSource | None): the line's stdin.
    """
    if stdin is None:
        return None
    text = (await materialize(stdin)).decode(errors="replace").rstrip("\n")
    return text or None


def confirmation(message: str, record: dict[str, Any]) -> bytes:
    url = record.get("url")
    link = f"{url}\n" if url else ""
    return f"✓ {message}\n{link}".encode()
