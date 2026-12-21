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

from collections.abc import AsyncIterator
from contextlib import aclosing

from mirage.accessor.airtable import AirtableAccessor
from mirage.core.airtable.client import (
    collect_records,
    record_pages,
)
from mirage.core.airtable.errors import AirtableAPIError
from mirage.core.airtable.fs.readdir import base_row, base_schema, schema_table
from mirage.core.airtable.normalize import (
    normalize_base,
    normalize_table,
    records_jsonl,
)
from mirage.core.airtable.scope import detect_scope
from mirage.core.hierarchy.fs.read import make_read, per_kind
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.render.json import json_bytes
from mirage.errors.fs import efbig, enoent
from mirage.types import FileStat, PathSpec


def _listed_view(
    match: ScopeMatch, path: PathSpec, entry: FileStat | None
) -> str | None:
    """Return a listed view's id, or None for the table's records file.

    A real ``views`` directory can still be followed by a wrong name or
    another table's view id. Reject either before the id reaches Airtable.

    Args:
        match (ScopeMatch): the records or view file's match.
        path (PathSpec): the path, for the error.
        entry (FileStat | None): the row the parent's listing holds.
    """
    if match.kind != "view":
        return None
    if entry is None:
        raise enoent(path.virtual)
    return match.slots["view_id"]


async def _read_base_json(
    accessor: AirtableAccessor,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    base_id = match.slots["base_id"]
    ids = accessor.config.base_ids
    if (
        parent is None
        or parent.extra.get("base_id") != base_id
        or (ids is not None and base_id not in ids)
    ):
        raise enoent(path.virtual)
    tables = await base_schema(accessor, base_id)
    if tables is None:
        raise enoent(path.virtual)
    return json_bytes(normalize_base(base_row(parent), tables))


async def _read_table_json(
    accessor: AirtableAccessor,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    try:
        table = await schema_table(accessor, match)
    except FileNotFoundError:
        raise enoent(path.virtual) from None
    return json_bytes(normalize_table(table, match.slots["base_id"]))


async def _read_record_window(
    accessor: AirtableAccessor,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
    limit: int | None,
    offset: int | None,
) -> bytes:
    view = _listed_view(match, path, entry)
    cap = accessor.config.max_read_records
    skip = offset or 0
    # A window is a record count pushed into maxRecords. One record past
    # the cap proves the full answer would exceed it, without paging
    # through the rest of a large table first.
    wanted = cap + 1 if limit is None else min(skip + limit, cap + 1)
    try:
        records = await collect_records(
            accessor,
            match.slots["base_id"],
            match.slots["table_id"],
            view=view,
            max_records=wanted,
        )
    except AirtableAPIError as exc:
        if exc.not_found:
            raise enoent(path.virtual) from None
        raise
    if len(records) > cap:
        # EFBIG, reported per operand as `<cmd>: <path>: File too large`:
        # the whole file would render more than this mount allows.
        raise efbig(path)
    return records_jsonl(records[skip:])


read = make_read(
    detect_scope,
    readers={
        "base_json": _read_base_json,
        "table_json": _read_table_json,
    },
    windowed={
        "records": _read_record_window,
        "view": _read_record_window,
    },
    parented=True,
)


async def read_stream(
    accessor: AirtableAccessor,
    path: PathSpec,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> AsyncIterator[bytes]:
    """Stream a records or view file a page of records at a time, the
    next page fetched only when the caller pulls it; any other file
    comes whole, as :func:`read` gives it.

    A table or view past ``max_read_records`` raises EFBIG once that
    many records are out, rather than refusing them whole: a stream
    cannot know a table's size before it has paged through it, and a
    reader that stops first (``head -c``, ``grep -l``) never reaches it.

    Args:
        accessor (AirtableAccessor): the account and its scope.
        path (PathSpec): the file.
        entry (FileStat | None): the row the parent's listing holds.
        parent (FileStat | None): the row of the folder holding it.
    """
    match = detect_scope(path)
    if match.kind not in ("records", "view"):
        yield await read(accessor, path, entry, parent)
        return
    if parent is None:
        raise enoent(path.virtual)
    view = _listed_view(match, path, entry)
    cap = accessor.config.max_read_records
    sent = 0
    pages = record_pages(
        accessor,
        match.slots["base_id"],
        match.slots["table_id"],
        view=view,
        max_records=cap + 1,
    )
    try:
        async with aclosing(pages):
            async for page in pages:
                kept = page[: cap - sent]
                sent += len(kept)
                if kept:
                    yield records_jsonl(kept)
                if len(kept) < len(page):
                    raise efbig(path)
    except AirtableAPIError as exc:
        if exc.not_found:
            raise enoent(path.virtual) from None
        raise


async def _first_records(
    accessor: AirtableAccessor,
    match: ScopeMatch,
    path: PathSpec,
    n: int,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> bytes:
    """The first ``n`` records of a records or view file, by
    ``maxRecords``, each on its own line.

    A count past ``max_read_records`` that the table fills raises EFBIG,
    as a whole read of that table does.

    Args:
        accessor (AirtableAccessor): the account and its scope.
        match (ScopeMatch): the file's match.
        path (PathSpec): the file.
        n (int): how many records, at least 1.
        entry (FileStat | None): the row the parent's listing holds.
        parent (FileStat | None): the row of the folder holding it.
    """
    return await read(accessor, path, entry, parent, limit=n)


first_lines = per_kind(
    detect_scope, {"records": _first_records, "view": _first_records}
)
