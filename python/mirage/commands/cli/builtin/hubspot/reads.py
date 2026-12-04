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

import asyncio
import json

from mirage.accessor.hubspot import HubSpotAccessor
from mirage.commands.cli.builtin.hubspot.render import shown
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.hubspot.client import (
    Row,
    batch_objects,
    hubspot_call,
    list_associations,
    list_objects,
    list_owners,
    next_cursor,
    search_objects,
    segment,
)
from mirage.core.hubspot.constants import (
    CREATEDATE_TYPES,
    OBJECT_TYPES,
    PAGE_SIZE,
)
from mirage.core.hubspot.filters import filter_group
from mirage.io.types import ByteSource, CommandOutput, IOResult, materialize
from mirage.shell.bytes import encode_text
from mirage.types import JsonValue, PathSpec

# Each activity's object type, and the properties its row is made of:
# title, body and status. A note has only a body.
ACTIVITIES = {
    "CALL": ("calls", "hs_call_title", "hs_call_body", "hs_call_status"),
    "EMAIL": (
        "emails",
        "hs_email_subject",
        "hs_email_text",
        "hs_email_status",
    ),
    "NOTE": ("notes", "", "hs_note_body", ""),
    "MEETING": (
        "meetings",
        "hs_meeting_title",
        "hs_meeting_body",
        "hs_meeting_outcome",
    ),
    "TASK": ("tasks", "hs_task_subject", "hs_task_body", "hs_task_status"),
}
ACTIVITY_SHARED = ["hs_timestamp", "hs_lastmodifieddate", "hubspot_owner_id"]
RECORD_FLAGS = {
    "contact": "contacts",
    "deal": "deals",
    "company": "companies",
    "ticket": "tickets",
}


def operand(texts: list[str], name: str) -> str:
    """The one operand a verb requires.

    Args:
        texts (list[str]): the line's operands.
        name (str): the operand's name in the verb's usage line.
    """
    if len(texts) != 1:
        raise UsageError(f"expected one {name}, got {len(texts)}")
    return texts[0]


def record_ref(flag: str, text: str) -> tuple[str, str]:
    """A ``contacts:123`` reference as its type and id.

    Args:
        flag (str): the flag it was given to, for the refusal.
        text (str): the reference.
    """
    kind, sep, record = text.partition(":")
    if not (kind and sep and record):
        raise UsageError(f"{flag} must look like contacts:123")
    return kind, record


async def stdin_lines(stdin: ByteSource | None) -> list[str]:
    """Piped input's lines, blank ones dropped.

    Args:
        stdin (ByteSource | None): the line's stdin.
    """
    if stdin is None:
        return []
    text = (await materialize(stdin)).decode("utf-8-sig", errors="replace")
    return [line.strip() for line in text.split("\n") if line.strip()]


def _wanted(fl: FlagView) -> list[str]:
    names = fl.as_str("properties", "").split(",")
    return [name.strip() for name in names if name.strip()]


def _page(fl: FlagView, answer: Row) -> CommandOutput:
    return shown(fl, answer["results"], next_cursor(answer)), IOResult()


async def objects_types(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    rows: list[Row] = [
        {"name": name, "objectTypeId": type_id}
        for name, type_id in OBJECT_TYPES.items()
    ]
    return shown(FlagView(ctx.flags, ctx.spec), rows), IOResult()


async def objects_list(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    answer = await list_objects(
        accessor,
        fl.as_str("type", ""),
        fl.as_int("limit", PAGE_SIZE),
        fl.as_str("after"),
        _wanted(fl),
    )
    return _page(fl, answer)


def _groups(fl: FlagView) -> JsonValue:
    try:
        return [filter_group(text) for text in fl.as_list("filter")]
    except ValueError as exc:
        raise UsageError(str(exc)) from exc


async def objects_search(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind = fl.as_str("type", "")
    newest = "createdate" if kind in CREATEDATE_TYPES else "hs_createdate"
    order = "ASCENDING" if fl.as_str("sort_dir") == "asc" else "DESCENDING"
    query: dict[str, JsonValue] = {
        "filterGroups": _groups(fl),
        "sorts": [
            {"propertyName": fl.as_str("sort", newest), "direction": order}
        ],
        "limit": fl.as_int("limit", PAGE_SIZE),
    }
    wanted = _wanted(fl)
    if wanted:
        query["properties"] = list(wanted)
    after = fl.as_str("after")
    if after is not None:
        query["after"] = after
    return _page(fl, await search_objects(accessor, kind, query))


async def objects_count(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind = fl.as_str("type", "")
    answer = await search_objects(
        accessor, kind, {"filterGroups": _groups(fl), "limit": 1}
    )
    row = {"object_type": kind, "total": answer["total"]}
    return shown(fl, [row]), IOResult()


def _id_of(line: str) -> str:
    if not line.startswith("{"):
        return line
    try:
        return str(json.loads(line)["id"])
    except (ValueError, KeyError) as exc:
        raise UsageError(f"stdin line has no id: {line}") from exc


async def objects_get(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    ids = texts or [_id_of(line) for line in await stdin_lines(ctx.stdin)]
    if not ids:
        raise UsageError("a record ID is required, as an operand or on stdin")
    ids = list(dict.fromkeys(ids))
    answer = await batch_objects(
        accessor,
        fl.as_str("type", ""),
        "read",
        [{"id": record} for record in ids],
        _wanted(fl),
    )
    by_id = {row["id"]: row for row in answer["results"]}
    missing = [record for record in ids if record not in by_id]
    rows = [by_id[record] for record in ids if record in by_id]
    if not missing:
        return shown(fl, rows), IOResult()
    said = "".join(f"record not found: {record}\n" for record in missing)
    return shown(fl, rows), IOResult(exit_code=1, stderr=encode_text(said))


async def properties_list(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind = segment(fl.as_str("type", ""))
    answer = await hubspot_call(accessor, "GET", f"/crm/v3/properties/{kind}")
    return _page(fl, answer)


async def _property(
    accessor: HubSpotAccessor, texts: list[str], fl: FlagView
) -> Row:
    kind = segment(fl.as_str("type", ""))
    name = segment(operand(texts, "property name"))
    return await hubspot_call(
        accessor, "GET", f"/crm/v3/properties/{kind}/{name}"
    )


async def properties_get(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    return shown(fl, [await _property(accessor, texts, fl)]), IOResult()


async def properties_options(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    options = (await _property(accessor, texts, fl)).get("options", [])
    names = ("value", "label", "displayOrder", "hidden")
    rows = [{k: o[k] for k in names if k in o} for o in options]
    return shown(fl, rows), IOResult()


async def pipelines_list(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind = segment(fl.as_str("type", ""))
    answer = await hubspot_call(accessor, "GET", f"/crm/v3/pipelines/{kind}")
    return _page(fl, answer)


async def pipelines_get(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind = segment(fl.as_str("type", ""))
    pipeline = segment(operand(texts, "pipeline ID"))
    row = await hubspot_call(
        accessor, "GET", f"/crm/v3/pipelines/{kind}/{pipeline}"
    )
    return shown(fl, [row]), IOResult()


async def pipelines_stages(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind = segment(fl.as_str("type", ""))
    pipeline = segment(fl.as_str("pipeline", ""))
    answer = await hubspot_call(
        accessor, "GET", f"/crm/v3/pipelines/{kind}/{pipeline}/stages"
    )
    return _page(fl, answer)


async def owners_list(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    rows = await list_owners(accessor)
    return shown(FlagView(ctx.flags, ctx.spec), rows), IOResult()


def _link(row: Row) -> Row:
    types = row["associationTypes"]
    return {
        "id": str(row["toObjectId"]),
        "labels": [t["label"] for t in types if t.get("label")],
        "associationTypes": types,
    }


async def associations_list(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    kind, record = record_ref("--from", fl.as_str("from", ""))
    answer = await list_associations(
        accessor,
        kind,
        record,
        fl.as_str("to", ""),
        fl.as_int("limit", PAGE_SIZE),
        fl.as_str("after"),
    )
    rows = [_link(row) for row in answer["results"]]
    return shown(fl, rows, next_cursor(answer)), IOResult()


async def _activities_of(
    accessor: HubSpotAccessor, kind: str, record: str, activity: str
) -> list[Row]:
    to_kind, title, body, status = ACTIVITIES[activity]
    ids: list[Row] = []
    after: str | None = None
    while True:
        answer = await list_associations(
            accessor, kind, record, to_kind, after=after
        )
        ids += [{"id": str(row["toObjectId"])} for row in answer["results"]]
        after = next_cursor(answer)
        if after is None:
            break
    names = [name for name in (title, body, status) if name]
    found = await batch_objects(
        accessor, to_kind, "read", ids, names + ACTIVITY_SHARED
    )
    return [
        {
            "id": row["id"],
            "type": activity,
            "timestamp": row["properties"].get("hs_timestamp"),
            "lastModified": row["properties"].get("hs_lastmodifieddate"),
            "title": row["properties"].get(title),
            "body": row["properties"].get(body),
            "status": row["properties"].get(status),
            "owner_id": row["properties"].get("hubspot_owner_id"),
        }
        for row in found["results"]
    ]


async def activities_list(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    named = [
        (kind, record)
        for flag, kind in RECORD_FLAGS.items()
        if (record := fl.as_str(flag)) is not None
    ]
    other = fl.as_str("record")
    if other is not None:
        named.append((fl.as_str("type", ""), other))
    if len(named) != 1 or not named[0][0]:
        raise UsageError(
            "pass one of --contact, --deal, --company, --ticket, "
            "or --type with --record"
        )
    [(kind, record)] = named
    only = fl.as_str("activity_type")
    found = await asyncio.gather(
        *(
            _activities_of(accessor, kind, record, activity)
            for activity in ACTIVITIES
            if only in (None, activity)
        )
    )
    rows = sorted(
        (row for part in found for row in part),
        key=lambda row: (row["timestamp"] or "", row["id"]),
        reverse=True,
    )
    return shown(fl, rows[: fl.as_int("limit", PAGE_SIZE)]), IOResult()
