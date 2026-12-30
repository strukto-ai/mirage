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

import re
from collections.abc import Awaitable
from typing import Any
from urllib.parse import unquote, urlsplit

from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.linear.client import LinearClient
from mirage.core.linear.errors import LinearAPIError
from mirage.core.linear.normalize import normalize_relation
from mirage.core.linear.transport import (
    check_issue_scope,
    filtered_teams,
    get_relation_issue,
    issue_relation_create,
    issue_relation_delete,
    list_issue_relations,
    relation_input,
)
from mirage.core.linear.types import RelationType
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec

ISSUE_KEY_RE = re.compile(r"^[A-Za-z0-9]+-[1-9][0-9]*$")
RAW_ID_RE = re.compile(
    r"^(?:[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_-]+)$"
)


def prepare_reference(token: str) -> str:
    if ISSUE_KEY_RE.fullmatch(token):
        return token.upper()
    if RAW_ID_RE.fullmatch(token):
        return token
    candidate = token.strip()
    if candidate.lower().startswith(("linear.app/", "www.linear.app/")):
        candidate = "https://" + candidate
    try:
        url = urlsplit(candidate)
        parts: list[str] = []
        for encoded in url.path.split("/"):
            part = unquote(encoded, errors="strict")
            if part == ".":
                continue
            if part == "..":
                if parts:
                    parts.pop()
            else:
                parts.append(part)
        parts = [part for part in parts if part]
        host = (url.hostname or "").removesuffix(".").lower()
        default_port = 443 if url.scheme == "https" else 80
        if (
            url.scheme in ("http", "https")
            and host in ("linear.app", "www.linear.app")
            and url.port in (None, default_port)
            and not url.username
            and not url.password
        ):
            anchor_ok = not url.fragment or re.fullmatch(
                r"comment-[0-9a-f]{8}", url.fragment
            )
            if (
                len(parts) >= 3
                and parts[1] == "issue"
                and ISSUE_KEY_RE.fullmatch(parts[2])
                and anchor_ok
            ):
                return parts[2].upper()
    except ValueError as exc:
        raise ValueError(f"invalid issue reference: {token}") from exc
    raise ValueError(f"invalid issue reference: {token}")


def _unexpected(verb: str, extra: str) -> UsageError:
    args = "[ISSUE]" if verb == "list" else "<ISSUE> <RELATION> <RELATED>"
    return UsageError(
        f"error: unexpected argument '{extra}' found\n\n"
        f"Usage: linear issue relation {verb} [OPTIONS] {args}\n\n"
        "For more information, try '--help'."
    )


async def _request[T](
    operation: str, key: str, pending: Awaitable[T], shape: str | None = None
) -> T:
    try:
        return await pending
    except FileNotFoundError as exc:
        if shape is None or exc.filename != key:
            raise
        raise UsageError(
            f"✗ Failed to {operation}: response JSON did not match the "
            f"expected operation shape: invalid type: null, expected struct {shape}",
            1,
        ) from exc
    except LinearAPIError as exc:
        status = (
            exc.__cause__.status
            if isinstance(exc.__cause__, LinearAPIError)
            else exc.status
        )
        if status in (401, 403):
            code = 4
        elif status is not None and status >= 500:
            code = 5
        elif str(exc) == "Entity not found: Issue":
            if shape in ("IssueId", "ListedIssue"):
                raise UsageError(
                    f"✗ Failed to {operation}: Issue not found: {key}", 3
                ) from exc
            code = 3
        else:
            raise
        raise UsageError(f"✗ Failed to {operation}: {exc}", code) from exc


def _reference(token: str, operation: str) -> str:
    try:
        return prepare_reference(token)
    except ValueError as exc:
        if operation == "list relations":
            raise UsageError(
                "✗ Failed to list relations: Could not determine issue ID\n"
                "  Pass an issue ID like ENG-123, or run from "
                "a git branch whose name contains one."
            ) from exc
        raise UsageError(
            f"✗ Failed to {operation}: Could not resolve issue identifier: {token}",
            1,
        ) from exc


async def _operands(
    client: LinearClient, texts: list[str], verb: str
) -> tuple[dict[str, Any], RelationType, dict[str, Any]]:
    if len(texts) > 3:
        raise _unexpected(verb, texts[3])
    if len(texts) < 3:
        raise UsageError("expected ISSUE RELATION RELATED")
    try:
        kind = RelationType(texts[1].lower())
    except ValueError:
        raise UsageError(
            f"error: invalid value '{texts[1]}' for '<RELATION>'\n"
            "  [possible values: blocks, blocked-by, related, duplicate]\n\n"
            "For more information, try '--help'."
        ) from None
    operation = "create relation" if verb == "add" else "delete relation"
    source = _reference(texts[0], operation)
    target = _reference(texts[2], operation)
    await _request(operation, source, check_issue_scope(client, source))
    await _request(operation, target, check_issue_scope(client, target))
    issue = await _request(
        operation, source, get_relation_issue(client, source), "IssueId"
    )
    related = await _request(
        operation, target, get_relation_issue(client, target), "IssueId"
    )
    return issue, kind, related


async def add(
    client: LinearClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    issue, kind, related = await _operands(client, texts, "add")
    payload = relation_input(kind, issue["id"], related["id"])
    await _request(
        "create relation",
        issue["identifier"],
        issue_relation_create(client, payload),
    )
    label = f"{issue['identifier']} {kind.value} {related['identifier']}"
    return f"✓ Created relation {label}\n".encode(), IOResult()


async def list_relations(
    client: LinearClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    if len(texts) > 1:
        raise _unexpected("list", texts[1])
    if not texts:
        raise UsageError(
            "✗ Failed to list relations: Not in a git repository\n"
            "  Pass an issue ID like ENG-123, or run from inside the repository."
        )
    key = _reference(texts[0], "list relations")
    await _request("list relations", key, check_issue_scope(client, key))
    issue = await _request(
        "list relations", key, get_relation_issue(client, key), "ListedIssue"
    )
    keys = None
    if client.config.team_ids:
        teams = await _request("list relations", key, filtered_teams(client))
        keys = {team["key"] for team in teams}
    sections = [f"Relations for {issue['identifier']}: {issue['title']}"]
    for heading, incoming in (("Outgoing", False), ("Incoming", True)):
        rows = await _request(
            "list relations",
            issue["id"],
            list_issue_relations(client, issue["id"], incoming=incoming),
            f"{heading}RelationsPage",
        )
        lines: list[str] = []
        for row in rows:
            if keys is not None and any(
                row[field]["identifier"].partition("-")[0] not in keys
                for field in ("issue", "relatedIssue")
            ):
                continue
            item = normalize_relation(row, issue["id"])
            lines.append(
                f"  {item['issue_key']} {item['type']} "
                f"{item['related_issue_key']}: {item['related_issue_title']}"
            )
        if lines:
            sections.append(f"{heading}:\n" + "\n".join(lines))
    if len(sections) == 1:
        sections.append("  No relations")
    return ("\n\n".join(sections) + "\n").encode(), IOResult()


async def delete_relation(
    client: LinearClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    issue, kind, related = await _operands(client, texts, "delete")
    payload = relation_input(kind, issue["id"], related["id"])
    relations = await _request(
        "delete relation",
        payload["issueId"],
        list_issue_relations(client, payload["issueId"]),
        "FindIssue",
    )
    relation = next(
        (
            row
            for row in relations
            if row["type"] == payload["type"]
            and row["relatedIssue"]["id"] == payload["relatedIssueId"]
        ),
        None,
    )
    label = f"{issue['identifier']} {kind.value} {related['identifier']}"
    if relation is None:
        raise UsageError(
            f"✗ Failed to delete relation: Relation not found: {label}", 3
        )
    if not FlagView(ctx.flags, ctx.spec).as_bool("yes"):
        raise UsageError(
            "✗ Failed to delete relation: This command needs to ask for "
            "confirmation, but it is not running in a terminal\n"
            "  Pass --yes to proceed without a prompt."
        )
    await _request(
        "delete relation",
        issue["identifier"],
        issue_relation_delete(client, relation["id"]),
    )
    return f"✓ Deleted relation {label}\n".encode(), IOResult()
