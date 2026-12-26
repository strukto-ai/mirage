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
from collections.abc import AsyncIterator, Callable
from typing import Any

from mirage.accessor.airtable import AirtableAccessor
from mirage.commands.cli.builtin.airtable.util import (
    find_table,
    json_object,
    no_operands,
    one_operand,
    optional_operand,
    parse_json,
    run,
    scoped_base,
    stdin_text,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.airtable.client import (
    create_comment,
    create_records,
    delete_records,
    list_tables,
    update_records,
)
from mirage.core.airtable.constants import COMPUTED_TYPES, LINE_KEYS
from mirage.core.airtable.normalize import (
    as_row,
    as_rows,
    deletions_jsonl,
    normalize_comment,
    records_jsonl,
)
from mirage.core.render.json import compact_json_text, json_bytes
from mirage.io.types import CommandOutput, IOResult
from mirage.shell.bytes import encode_text

Rows = list[dict[str, Any]]


def record_lines(text: str, *, need_id: bool, need_fields: bool) -> Rows:
    """Stdin's JSONL, one normalized record per line, validated whole.

    A line is the shape records.jsonl holds, so a mount read piped
    through jq round-trips. Every line is checked before anything is
    sent: a bad line 15 must not leave ten records already written. A
    blank line is skipped but still counted, so a refusal names the
    line an editor shows.

    Args:
        text (str): stdin as text.
        need_id (bool): each line must carry ``record_id``.
        need_fields (bool): each line must carry ``fields``.
    """
    rows: Rows = []
    for number, line in enumerate(text.split("\n"), start=1):
        if not line.strip(" \t\r"):
            continue
        where = f"stdin line {number}"
        try:
            row = parse_json(line)
        except ValueError as exc:
            raise UsageError(f"{where}: not valid JSON") from exc
        if not isinstance(row, dict):
            raise UsageError(f"{where}: not a JSON object")
        unknown = sorted(set(row) - LINE_KEYS)
        if unknown:
            raise UsageError(
                f"{where}: unknown key {compact_json_text(unknown[0])}"
            )
        if "fields" in row and not isinstance(row["fields"], dict):
            raise UsageError(f'{where}: "fields" must be an object')
        if need_id and "record_id" not in row:
            raise UsageError(f'{where}: "record_id" is required')
        if need_id and not isinstance(row["record_id"], str):
            raise UsageError(f'{where}: "record_id" must be a string')
        if need_fields and "fields" not in row:
            raise UsageError(f'{where}: "fields" is required')
        rows.append(row)
    return rows


async def stdin_records(
    ctx: Context, *, need_id: bool, need_fields: bool, missing: str
) -> Rows:
    """The records piped to the line, refused when there are none.

    Empty input is no records: a line whose stdin is ``/dev/null``, as
    every command an agent runs without a terminal has, is refused as a
    line with no stdin is, never answered as zero records written.

    Args:
        ctx (Context): the leaf's context.
        need_id (bool): each line must carry ``record_id``.
        need_fields (bool): each line must carry ``fields``.
        missing (str): the usage error when no record is given.
    """
    rows: Rows = []
    if ctx.stdin is not None:
        rows = record_lines(
            await stdin_text(ctx.stdin),
            need_id=need_id,
            need_fields=need_fields,
        )
    if not rows:
        raise UsageError(missing)
    return rows


async def writable(
    accessor: AirtableAccessor, base_id: str, table: str, cells: Rows
) -> Rows:
    """The cells with every computed field of the table taken out.

    Args:
        accessor (AirtableAccessor): the account.
        base_id (str): the base.
        table (str): the table, by id or by name.
        cells (Rows): each record's cell map, keyed by field name.
    """
    found = find_table(await list_tables(accessor, base_id), table)
    computed = {
        f.get("name")
        for f in as_rows(as_row(found).get("fields"))
        if f.get("type") in COMPUTED_TYPES
    }
    return [{k: v for k, v in c.items() if k not in computed} for c in cells]


async def landed(
    batches: AsyncIterator[Rows], render: Callable[[Rows], bytes]
) -> CommandOutput:
    """Everything the batches wrote, and the failure that stopped them.

    Batches land one request at a time, so a failure part way leaves
    the earlier ones written. They are printed anyway, with the error on
    stderr and exit 1, so the line shows what reached the base. A
    failure before anything landed raises, for the executor to render
    as ``<prog>: <error>``; a partial one carries no prefix, since only
    the executor knows the head word the CLI was installed under, and
    the error names its call.

    Args:
        batches (AsyncIterator[Rows]): the write, one batch per request.
        render (Callable[[Rows], bytes]): how the written rows print.
    """
    done: Rows = []
    try:
        async for batch in batches:
            done.extend(batch)
    except Exception as exc:
        if not done:
            raise
        return render(done), IOResult(
            exit_code=1, stderr=encode_text(f"{exc}\n")
        )
    return render(done), IOResult()


async def _record_create_body(
    accessor: AirtableAccessor,
    texts: list[str],
    ctx: Context,
    fl: FlagView,
) -> CommandOutput:
    no_operands(texts)
    fields = fl.as_str("fields")
    table = fl.as_str("table", "")
    rows: Rows | None = None
    if fields is not None:
        cells = [json_object("--fields", fields)]
    else:
        rows = await stdin_records(
            ctx,
            need_id=False,
            need_fields=True,
            missing="--fields or records on stdin are required",
        )
        cells = [row["fields"] for row in rows]
    base_id = scoped_base(accessor.config, fl.as_str("base", ""))
    if rows:
        cells = await writable(accessor, base_id, table, cells)
    batches = create_records(
        accessor, base_id, table, cells, typecast=fl.as_bool("typecast")
    )
    return await landed(batches, records_jsonl)


async def _record_update_body(
    accessor: AirtableAccessor,
    texts: list[str],
    ctx: Context,
    fl: FlagView,
) -> CommandOutput:
    record_id = optional_operand(texts)
    fields = fl.as_str("fields")
    table = fl.as_str("table", "")
    if record_id is not None and fields is None:
        raise UsageError("--fields is required with RECORD")
    if record_id is None and fields is not None:
        raise UsageError("RECORD is required with --fields")
    rows: Rows | None = None
    if record_id is not None and fields is not None:
        ids = [record_id]
        cells = [json_object("--fields", fields)]
    else:
        rows = await stdin_records(
            ctx,
            need_id=True,
            need_fields=True,
            missing="RECORD --fields or records on stdin are required",
        )
        ids = [row["record_id"] for row in rows]
        cells = [row["fields"] for row in rows]
    base_id = scoped_base(accessor.config, fl.as_str("base", ""))
    if rows:
        cells = await writable(accessor, base_id, table, cells)
    batches = update_records(
        accessor,
        base_id,
        table,
        list(zip(ids, cells)),
        typecast=fl.as_bool("typecast"),
    )
    return await landed(batches, records_jsonl)


async def _record_delete_body(
    accessor: AirtableAccessor,
    texts: list[str],
    ctx: Context,
    fl: FlagView,
) -> CommandOutput:
    if texts:
        record_ids = list(texts)
    else:
        rows = await stdin_records(
            ctx,
            need_id=True,
            need_fields=False,
            missing="RECORD or records on stdin are required",
        )
        record_ids = [row["record_id"] for row in rows]
    base_id = scoped_base(accessor.config, fl.as_str("base", ""))
    batches = delete_records(
        accessor, base_id, fl.as_str("table", ""), record_ids
    )
    return await landed(batches, deletions_jsonl)


async def _comment_add_body(
    accessor: AirtableAccessor,
    texts: list[str],
    ctx: Context,
    fl: FlagView,
) -> CommandOutput:
    record_id = one_operand(texts, "RECORD")
    text = fl.as_str("text")
    if text is None:
        if ctx.stdin is None:
            raise UsageError("--text or text on stdin is required")
        piped = await stdin_text(ctx.stdin)
        text = piped[:-1] if piped.endswith("\n") else piped
    if not text:
        raise UsageError("the comment text is empty")
    base_id = scoped_base(accessor.config, fl.as_str("base", ""))
    comment = await create_comment(
        accessor,
        base_id,
        fl.as_str("table", ""),
        record_id,
        text,
        fl.as_str("parent"),
    )
    return json_bytes(normalize_comment(comment)), IOResult()


record_create = functools.partial(run, _record_create_body)
record_update = functools.partial(run, _record_update_body)
record_delete = functools.partial(run, _record_delete_body)
comment_add = functools.partial(run, _comment_add_body)
