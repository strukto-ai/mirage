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
from typing import Any

from mirage.core.hierarchy.fs.read import make_read
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.langfuse.client import LangfuseClient
from mirage.core.langfuse.constants import PAGE_SIZE
from mirage.core.langfuse.errors import LangfuseApiError
from mirage.core.langfuse.scope import detect_scope
from mirage.core.langfuse.transport import (
    dataset_item_pages,
    fetch_dataset_runs,
    fetch_or_enoent,
    fetch_prompt,
    fetch_trace,
)
from mirage.core.render.json import json_bytes, jsonl_bytes
from mirage.errors.fs import enoent
from mirage.io.types import materialize
from mirage.types import FileStat, PathSpec


def _in_session(trace: dict[str, Any], session_id: str) -> bool:
    roots = [trace]
    roots.extend(
        o for o in trace.get("observations", []) if o.get("isRootObservation")
    )
    return any(r.get("sessionId") == session_id for r in roots)


async def fetch_trace_file(
    client: LangfuseClient, match: ScopeMatch, path: PathSpec
) -> dict[str, Any]:
    """The trace a trace path names, or ENOENT.

    A trace is addressed by its id whatever the listing holds: the
    listing stops at ``default_trace_limit`` and
    ``default_from_timestamp``, and an older trace is still the
    project's. Under ``sessions/<id>/`` the trace must have a root
    observation in that session, the rule its listing uses, so a path
    cannot name another session's trace.

    Args:
        client (LangfuseClient): The mount's client.
        match (ScopeMatch): A ``trace`` or ``session_trace`` match.
        path (PathSpec): The trace file's path.
    """
    data = await fetch_or_enoent(
        fetch_trace(client.transport, match.slots["trace_id"]), path.virtual
    )
    session_id = match.slots.get("session_id")
    if session_id is not None and not _in_session(data, session_id):
        raise enoent(path.virtual)
    return data


async def _read_trace(
    client: LangfuseClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    return json_bytes(await fetch_trace_file(client, match, path))


async def _read_prompt_version(
    client: LangfuseClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    # The scope's codec only matches plain ASCII integers, so the int()
    # here cannot raise.
    data = await fetch_or_enoent(
        fetch_prompt(
            client.transport,
            match.slots["prompt_name"],
            int(match.slots["version"]),
        ),
        path.virtual,
    )
    return json_bytes(data)


async def _read_dataset_run(
    client: LangfuseClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    run_name = match.slots["run_name"]
    runs = await fetch_or_enoent(
        fetch_dataset_runs(
            client.transport,
            match.slots["dataset_name"],
            run_name,
            limit=1,
            accept=lambda run: run.get("name") == run_name,
        ),
        path.virtual,
    )
    if not runs:
        raise enoent(path.virtual)
    # A .jsonl path must render as line-delimited JSON, not an indented
    # document: readers that split on newlines (jq) otherwise choke on
    # the first bare brace.
    return jsonl_bytes(runs)


_read_file = make_read(
    detect_scope,
    {
        "trace": _read_trace,
        "session_trace": _read_trace,
        "prompt_version": _read_prompt_version,
        "dataset_run": _read_dataset_run,
    },
)


async def read_stream(
    client: LangfuseClient, path: PathSpec, limit: int | None = None
) -> AsyncIterator[bytes]:
    match = detect_scope(path)
    if match.kind != "dataset_items":
        yield await _read_file(client, path)
        return
    pages = dataset_item_pages(
        client.transport, match.slots["dataset_name"], limit
    )
    try:
        async with aclosing(pages):
            async for page in pages:
                yield jsonl_bytes(page)
    except LangfuseApiError as exc:
        if exc.status == 404:
            raise enoent(path.virtual) from exc
        raise


async def read(
    client: LangfuseClient, path: PathSpec, limit: int | None = None
) -> bytes:
    return await materialize(read_stream(client, path, limit))


async def first_lines(
    client: LangfuseClient, path: PathSpec, n: int
) -> bytes | None:
    if n > PAGE_SIZE or detect_scope(path).kind != "dataset_items":
        return None
    return await read(client, path, n)
