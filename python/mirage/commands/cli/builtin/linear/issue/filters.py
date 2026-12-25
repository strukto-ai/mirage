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
from datetime import datetime, timezone
from typing import Any

from mirage.accessor.linear import LinearAccessor
from mirage.commands.cli.builtin.linear.util import (
    find_user,
    resolve_project_id,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import (
    list_team_cycles,
    list_team_labels,
    resolve_team,
)
from mirage.core.render.json import compact_json_text
from mirage.errors.fs import enoent

DATE = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[Tt ][0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9]))?"
)
TYPES = ("triage", "backlog", "unstarted", "started", "completed", "canceled")
FOOTER = "\n\nFor more information, try '--help'."


def _date_filter(name: str, value: str) -> str:
    try:
        if not DATE.fullmatch(value):
            raise ValueError(value)
        instant = datetime.fromisoformat(value.upper())
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=timezone.utc)
        utc = instant.astimezone(timezone.utc)
        return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (ValueError, OverflowError) as exc:
        raise UsageError(
            f"error: invalid value '{value}' for '--{name} <DATE>': "
            "expected a YYYY-MM-DD date or an RFC 3339 date-time, got "
            f"{compact_json_text(value)}" + FOOTER
        ) from exc


def _exclusive(fl: FlagView, options: dict[str, str]) -> None:
    selected = fl.typed_order(*options)
    if len(selected) > 1:
        first, second = (options[key] for key in selected[:2])
        raise UsageError(
            f"error: the argument '{first}' cannot be used with '{second}'"
            + FOOTER
        )


def _state_ids(team: dict[str, Any], values: list[str]) -> list[str]:
    states = team["states"]["nodes"]
    ids = set()
    for value in values or ["unstarted"]:
        word = value.lower()
        matches = [
            row["id"]
            for row in states
            if (
                word == row["type"]
                if word in TYPES
                else word in (row["id"].lower(), row["name"].lower())
            )
        ]
        if not matches and word not in TYPES:
            raise enoent(value)
        ids.update(matches)
    return sorted(ids)


async def _cycle_id(accessor: LinearAccessor, team_id: str, value: str) -> str:
    cycles = await list_team_cycles(accessor, team_id)
    offsets = {"active": 0, "next": 1, "previous": -1}
    offset = offsets.get(value)
    if re.fullmatch(r"[+-][0-9]{1,9}", value):
        offset = int(value)
    if offset is not None:
        active = next((c for c in cycles if c.get("isActive")), None)
        if active is None:
            raise enoent(value)
        value = str(active["number"] + offset)
    for cycle in cycles:
        if (
            value == str(cycle["number"])
            or value.lower() == (cycle.get("name") or "").lower()
        ):
            return str(cycle["id"])
    raise enoent(value)


async def issue_filters(
    accessor: LinearAccessor, team_key: str, fl: FlagView
) -> tuple[str, dict[str, Any], bool]:
    _exclusive(fl, {"state": "--state <STATE>", "all_states": "--all-states"})
    _exclusive(
        fl,
        {
            "assignee": "--assignee <USER>",
            "all_assignees": "--all-assignees",
            "unassigned": "--unassigned",
        },
    )
    sort = fl.as_str("sort", "priority")
    if sort not in ("priority", "manual"):
        raise UsageError(
            f"error: invalid value '{sort}' for '--sort <SORT>'\n"
            "  [possible values: manual, priority]" + FOOTER
        )
    filters: dict[str, Any] = {}
    for name, field in (
        ("created_after", "createdAt"),
        ("updated_after", "updatedAt"),
    ):
        value = fl.as_str(name)
        if value is not None:
            filters[field] = {
                "gte": _date_filter(name.replace("_", "-"), value)
            }
    team = await resolve_team(accessor, team_key)
    team_id = team["id"]
    if not fl.as_bool("all_states"):
        filters["state"] = {
            "id": {"in": _state_ids(team, fl.as_list("state"))}
        }
    if fl.as_bool("unassigned"):
        filters["assignee"] = {"null": True}
    elif not fl.as_bool("all_assignees"):
        who = fl.as_str("assignee", "@me")
        user = await find_user(
            accessor, who if who == "@me" else who.removeprefix("@")
        )
        filters["assignee"] = {"id": {"eq": user["id"]}}
    project = fl.as_str("project")
    if project is not None:
        filters["project"] = {
            "id": {"eq": await resolve_project_id(accessor, team_id, project)}
        }
    cycle = fl.as_str("cycle")
    if cycle is not None:
        filters["cycle"] = {
            "id": {"eq": await _cycle_id(accessor, team_id, cycle)}
        }
    labels = fl.as_list("label")
    if labels:
        known = {
            row["name"].lower()
            for row in await list_team_labels(accessor, team_id)
        }
        for label in labels:
            if label.lower() not in known:
                raise enoent(label)
        filters["labels"] = {
            "and": [
                {"some": {"name": {"eqIgnoreCase": label}}} for label in labels
            ]
        }
    return team_id, filters, sort == "priority"
