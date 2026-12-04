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

import hashlib
import json
from collections.abc import Sequence
from typing import Any

from mirage.accessor.hubspot import HubSpotAccessor
from mirage.commands.cli.builtin.hubspot.reads import (
    operand,
    record_ref,
    stdin_lines,
)
from mirage.commands.cli.builtin.hubspot.render import shown
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.hubspot.client import (
    Row,
    associate,
    batch_objects,
    hubspot_call,
)
from mirage.core.hubspot.constants import MAX_BATCH
from mirage.core.hubspot.errors import HubSpotApiError
from mirage.core.render.json import compact_json_text
from mirage.io.types import CommandOutput, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec
from mirage.utils.clock import system_now

# How long a preview's digest can be confirmed, in seconds, and the step
# its age is counted in: a digest lasts no longer than the first, and less
# by no more than the second.
DIGEST_TTL = 300
DIGEST_STEP = 60


def _properties(fl: FlagView) -> dict[str, str]:
    found: dict[str, str] = {}
    for text in fl.as_list("property"):
        name, sep, value = text.partition("=")
        if not (name and sep):
            raise UsageError(f"--property must look like name=value: {text}")
        found[name] = value
    return found


def _held(row: dict[str, Any]) -> dict[str, Any]:
    held = row.get("properties", {})
    if not isinstance(held, dict):
        raise UsageError("a stdin line's properties must be a JSON object")
    return held


def _row_of(line: str) -> dict[str, Any]:
    try:
        row = json.loads(line)
    except ValueError as exc:
        raise UsageError(f"stdin line is not valid JSON: {line}") from exc
    if not isinstance(row, dict):
        raise UsageError(f"stdin line is not a JSON object: {line}")
    return row


def _end(row: dict[str, Any], name: str) -> str:
    end = row.get(name)
    if not isinstance(end, str):
        raise UsageError(f"every stdin line needs a {name}")
    return end


def _refused(code: str, message: str, next_step: str) -> CommandOutput:
    said = {"code": code, "message": message, "next_step": next_step}
    line = compact_json_text({"ok": False, "error": said})
    return None, IOResult(exit_code=1, stderr=encode_text(f"{line}\n"))


async def _portal(accessor: HubSpotAccessor) -> str:
    account = await hubspot_call(accessor, "GET", "/account-info/v3/details")
    return str(account["portalId"])


def digest_of(
    portal: str, command: str, inputs: list[Row], window: int
) -> str:
    """What a preview hands out for the write it shows.

    It is made from the write itself, so any process can check it and a
    changed input or another account no longer matches.

    Args:
        portal (str): the account's id.
        command (str): the command and its object type.
        inputs (list[Row]): the records it writes.
        window (int): the five-minute window it was handed out in.
    """
    seed = compact_json_text([portal, command, inputs, window])
    return f"blast-{hashlib.sha256(seed.encode()).hexdigest()[:12]}"


def _current_window() -> int:
    return int(system_now()) // DIGEST_STEP


def _stopped(
    fl: FlagView,
    rows: list[Row],
    failure: Exception,
    unanswered: Sequence[str | None],
    unsent: Sequence[str | None],
) -> CommandOutput:
    """What became of each record when a request got no answer of HubSpot's.

    Records are written one request at a time, so a failure part way
    leaves the earlier ones written, the request it struck unknown and
    the later ones unsent. Every record still gets its row, with the
    failure on stderr and exit 1, so the line shows what reached the
    account. A failure of the first request raises.

    Args:
        fl (FlagView): the line's flags.
        rows (list[Row]): the rows of the requests HubSpot answered.
        failure (Exception): what stopped the rest.
        unanswered (Sequence[str | None]): the ids of the request it
            struck.
        unsent (Sequence[str | None]): the ids of the requests after it.
    """
    if not rows:
        raise failure
    lost = f"no answer, so this may have been written: {failure}"
    for message, ids in ((lost, unanswered), ("not sent", unsent)):
        error = {"status": None, "message": message}
        rows += [{"id": held, "ok": False, "error": error} for held in ids]
    said = encode_text(f"{failure}\n")
    return shown(fl, rows), IOResult(exit_code=1, stderr=said)


async def _preview(
    accessor: HubSpotAccessor,
    fl: FlagView,
    command: str,
    inputs: list[Row],
    confirm: str | None,
) -> CommandOutput:
    verb = command.split()[1].capitalize()
    kind = fl.as_str("type", "")
    portal = await _portal(accessor)
    count = len(inputs)
    row: Row = {
        "ok": True,
        "dry_run": True,
        "executed": False,
        "mutation_kind": "BulkData" if count > MAX_BATCH else "RecordMutation",
        "command": command,
        "target": {"kind": f"{kind}_record"},
        "impact": {
            "records_affected": count,
            "note": f"{verb} {count} {kind} record(s)",
            "reversible": confirm is None,
        },
        "portal": portal,
    }
    if confirm is not None:
        digest = digest_of(portal, command, inputs, _current_window())
        row["target"] |= {"id": confirm, "name": confirm}
        row["digest"] = digest
        row["expires_in_seconds"] = DIGEST_TTL
        row["apply_command_hint"] = (
            f"hubspot {command} --digest {digest} --confirm '{confirm}'"
        )
    return shown(fl, [row]), IOResult()


async def _written(
    accessor: HubSpotAccessor, fl: FlagView, verb: str, inputs: list[Row]
) -> CommandOutput:
    """Write the records, with one result line per record, in order.

    Args:
        accessor (HubSpotAccessor): the account.
        fl (FlagView): the line's flags.
        verb (str): ``create`` or ``update``.
        inputs (list[Row]): the records.
    """
    kind = fl.as_str("type", "")
    rows: list[Row] = []
    for start in range(0, len(inputs), MAX_BATCH):
        chunk = [
            {**record, "objectWriteTraceId": str(number)}
            for number, record in enumerate(inputs[start : start + MAX_BATCH])
        ]
        try:
            answer = await batch_objects(accessor, kind, verb, chunk)
        except HubSpotApiError as refused:
            error = {"status": refused.status, "message": str(refused)}
            rows += [
                {"id": record.get("id"), "ok": False, "error": error}
                for record in chunk
            ]
            continue
        except Exception as failure:
            later = inputs[start + MAX_BATCH :]
            return _stopped(
                fl,
                rows,
                failure,
                [record.get("id") for record in chunk],
                [record.get("id") for record in later],
            )
        made = {
            row.pop("objectWriteTraceId"): row for row in answer["results"]
        }
        # An error that names no record is every unanswered record's.
        said: dict[str, str | None] = {}
        loose: list[str] = []
        for refusal in answer["errors"]:
            traces = refusal.get("context", {}).get("objectWriteTraceId", [])
            said |= dict.fromkeys(traces, refusal.get("message"))
            if not traces:
                loose.append(str(refusal.get("message")))
        for record in chunk:
            trace = record["objectWriteTraceId"]
            if trace in made:
                row = made[trace]
                rows.append({"id": row["id"], "ok": True, "data": row})
            else:
                message = said.get(trace, "; ".join(loose) or None)
                error = {"status": 207, "message": message}
                rows.append(
                    {"id": record.get("id"), "ok": False, "error": error}
                )
    failed = any(not row["ok"] for row in rows)
    return shown(fl, rows), IOResult(exit_code=1 if failed else 0)


async def objects_create(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    given = _properties(fl)
    if given:
        inputs: list[Row] = [{"properties": given}]
    else:
        rows = [_row_of(line) for line in await stdin_lines(ctx.stdin)]
        inputs = [{"properties": _held(row)} for row in rows]
    if not inputs:
        raise UsageError("--property or records on stdin are required")
    if fl.as_bool("dry_run"):
        command = f"objects create --type {fl.as_str('type', '')}"
        return await _preview(accessor, fl, command, inputs, None)
    return await _written(accessor, fl, "create", inputs)


async def objects_update(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    given = _properties(fl)
    if texts:
        inputs: list[Row] = [
            {"id": operand(texts, "record ID"), "properties": given}
        ]
    else:
        rows = [_row_of(line) for line in await stdin_lines(ctx.stdin)]
        if any("id" not in row for row in rows):
            raise UsageError("every stdin line needs an id")
        inputs = [
            {"id": str(row["id"]), "properties": {**_held(row), **given}}
            for row in rows
        ]
    if not inputs:
        raise UsageError("a record ID or records on stdin are required")
    if any(not record["properties"] for record in inputs):
        raise UsageError("--property or properties on stdin are required")
    command = f"objects update --type {fl.as_str('type', '')}"
    confirm = inputs[0]["id"] if len(inputs) == 1 else str(len(inputs))
    if fl.as_bool("dry_run"):
        return await _preview(accessor, fl, command, inputs, confirm)
    again = f"hubspot {command} --dry-run"
    digest = fl.as_str("digest")
    if digest is None:
        return _refused("digest_required", "Preview this update first.", again)
    portal, window = await _portal(accessor), _current_window()
    live = (
        digest_of(portal, command, inputs, window - age)
        for age in range(DIGEST_TTL // DIGEST_STEP)
    )
    if digest not in live:
        return _refused(
            "digest_expired",
            "The digest is older than five minutes or is for another update.",
            again,
        )
    if fl.as_str("confirm") != confirm:
        return _refused(
            "confirm_mismatch", f"--confirm must be '{confirm}'.", again
        )
    return await _written(accessor, fl, "update", inputs)


async def associations_create(
    accessor: HubSpotAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    fl = FlagView(ctx.flags, ctx.spec)
    source, to = fl.as_str("from"), fl.as_str("to")
    if source is not None and to is not None:
        links = [(source, to)]
    else:
        rows = [_row_of(line) for line in await stdin_lines(ctx.stdin)]
        links = [(_end(row, "from"), _end(row, "to")) for row in rows]
    if not links:
        raise UsageError("--from and --to, or links on stdin, are required")
    pairs = [
        (record_ref("--from", a), record_ref("--to", b)) for a, b in links
    ]
    results: list[Row] = []
    for at, (left, right) in enumerate(pairs):
        try:
            data = await associate(accessor, left, right)
        except HubSpotApiError as refused:
            error = {"status": refused.status, "message": str(refused)}
            results.append({"id": right[1], "ok": False, "error": error})
        except Exception as failure:
            later = [to[1] for _, to in pairs[at + 1 :]]
            return _stopped(fl, results, failure, [right[1]], later)
        else:
            results.append({"id": right[1], "ok": True, "data": data})
    failed = any(not row["ok"] for row in results)
    return shown(fl, results), IOResult(exit_code=1 if failed else 0)
