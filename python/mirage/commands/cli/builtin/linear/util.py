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

from mirage.accessor.linear import LinearAccessor
from mirage.commands.cli.operand import first_text
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import (
    IssueFields,
    get_issue,
    get_viewer,
    list_team_labels,
    list_team_members,
    list_teams,
    resolve_issue_id,
    resolve_user_id,
    team_project_pages,
)
from mirage.errors.fs import enoent
from mirage.io.types import ByteSource, materialize

ISSUE_KEY_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*-[0-9]+$")
UUID_RE = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")


async def resolve_issue(accessor: LinearAccessor, token: str) -> str:
    """Resolve an issue operand: an ENG-42 key or a raw ID.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        token (str): issue key or ID as typed.

    Returns:
        str: the issue's ID.
    """
    if ISSUE_KEY_RE.match(token):
        return await resolve_issue_id(accessor, issue_key=token)
    return token


async def resolve_state_id(
    accessor: LinearAccessor,
    team_id: str,
    state_name: str,
) -> str:
    """Resolve a workflow state from its name, its ID or its type.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        team_id (str): the issue's team, whose states it is among.
        state_name (str): what names it, in any case; a type such as
            ``started`` is the first state of that type.

    Returns:
        str: the state's ID.
    """
    teams = await list_teams(accessor)
    for team in teams:
        if team.get("id") != team_id:
            continue
        states = (team.get("states") or {}).get("nodes", [])
        for key in ("name", "id", "type"):
            for state in states:
                if str(state.get(key)).lower() == state_name.lower():
                    return cast(str, state["id"])
    raise enoent(state_name)


async def team_id_of(accessor: LinearAccessor, issue_id: str) -> str:
    """The team an issue is on.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        issue_id (str): the issue's ID.
    """
    issue = await get_issue(accessor, issue_id)
    return cast(str, (issue.get("team") or {}).get("id") or "")


async def resolve_label_id(
    accessor: LinearAccessor,
    team_id: str,
    label_id: str | None,
    label_name: str | None,
) -> str:
    """Resolve a label from its ID or its display name.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        team_id (str): the issue's team, scoping the name lookup.
        label_id (str | None): label ID, taken verbatim.
        label_name (str | None): label name, looked up on the team.

    Returns:
        str: the label's ID.
    """
    if label_id:
        return label_id
    if not label_name:
        raise ValueError("--label or --label-name is required")
    for label in await list_team_labels(accessor, team_id):
        if label.get("name") == label_name:
            return cast(str, label["id"])
    raise enoent(label_name)


async def all_users(accessor: LinearAccessor) -> list[dict[str, Any]]:
    """Every member of every team, once.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
    """
    users: dict[str, dict[str, Any]] = {}
    for team in await list_teams(accessor):
        for user in await list_team_members(accessor, team["id"]):
            users.setdefault(user["id"], user)
    return list(users.values())


async def find_user(accessor: LinearAccessor, who: str) -> dict[str, Any]:
    """The user an email, name or ID names, or ``me``.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        who (str): what names the user, in any case.
    """
    if who == "me":
        return await get_viewer(accessor)
    for user in await all_users(accessor):
        names = (user.get(k) for k in ("email", "name", "displayName", "id"))
        if who.lower() in (str(name).lower() for name in names):
            return user
    raise enoent(who)


async def _assignee_id(accessor: LinearAccessor, who: str) -> str:
    if UUID_RE.match(who):
        return who
    if "@" in who:
        return await resolve_user_id(accessor, assignee_email=who)
    return cast(str, (await find_user(accessor, who))["id"])


async def issue_fields(
    accessor: LinearAccessor, fl: FlagView, team_id: str
) -> IssueFields:
    """Read the fields `issue create` and `issue update` share.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        fl (FlagView): the leaf's flags.
        team_id (str): the issue's team, scoping the state and labels.
    """
    fields: IssueFields = {}
    assignee = fl.as_str("assignee")
    if assignee:
        fields["assigneeId"] = await _assignee_id(accessor, assignee)
    priority = fl.as_int("priority")
    if priority is not None:
        fields["priority"] = priority
    state = fl.as_str("state")
    if state:
        fields["stateId"] = await resolve_state_id(accessor, team_id, state)
    labels = fl.as_list("label")
    if labels:
        fields["labelIds"] = [
            await resolve_label_id(accessor, team_id, None, name)
            for name in labels
        ]
    due_date = fl.as_str("due_date")
    if due_date:
        fields["dueDate"] = due_date
    parent = fl.as_str("parent")
    if parent:
        fields["parentId"] = await resolve_issue(accessor, parent)
    return fields


async def issue_labels(
    accessor: LinearAccessor, texts: list[str], fl: FlagView
) -> tuple[str, list[str], str]:
    """Resolve what add-label and remove-label act on.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        texts (list[str]): the leaf's operands, the issue first.
        fl (FlagView): the leaf's flags, naming the label.

    Returns:
        tuple[str, list[str], str]: the issue's ID, its label IDs and
        the ID of the label the line names.
    """
    issue_id = await resolve_issue(accessor, first_text(texts, "issue key"))
    issue = await get_issue(accessor, issue_id)
    team_id = (issue.get("team") or {}).get("id") or ""
    label_id = await resolve_label_id(
        accessor, team_id, fl.as_str("label"), fl.as_str("label_name")
    )
    nodes = issue.get("labels", {}).get("nodes", [])
    return issue_id, [n["id"] for n in nodes], label_id


async def resolve_project_id(
    accessor: LinearAccessor,
    team_id: str,
    project_id: str | None,
    project_name: str | None,
) -> str:
    """Resolve a project from its ID or its display name.

    Args:
        accessor (LinearAccessor): the install's Linear handle.
        team_id (str): the issue's team, scoping the name lookup.
        project_id (str | None): project ID, taken verbatim.
        project_name (str | None): project name, looked up on the team.

    Returns:
        str: the project's ID.
    """
    if project_id:
        return project_id
    if not project_name:
        raise ValueError("--project or --project-name is required")
    async with aclosing(team_project_pages(accessor, team_id)) as pages:
        async for projects in pages:
            for project in projects:
                if project.get("name") == project_name:
                    return cast(str, project["id"])
    raise enoent(project_name)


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


async def text_or_stdin(
    inline_text: str | None,
    stdin: ByteSource | None,
    error_message: str,
) -> str:
    """Resolve free text from a flag with a stdin fallback.

    Args:
        inline_text (str | None): text given inline on the command line.
        stdin (ByteSource | None): piped input.
        error_message (str): raised when neither source provides text.

    Returns:
        str: the resolved text.
    """
    if inline_text:
        return inline_text
    text = await piped_text(stdin)
    if text is None:
        raise ValueError(error_message)
    return text


async def description_of(
    inline_text: str | None, stdin: ByteSource | None
) -> str | None:
    """An issue's new description, or None to leave it as it is.

    The flag is the text as given, so ``--description ''`` clears it;
    stdin is read only when the flag is absent.

    Args:
        inline_text (str | None): the ``--description`` flag.
        stdin (ByteSource | None): the line's stdin.
    """
    if inline_text is not None:
        return inline_text
    return await piped_text(stdin)
