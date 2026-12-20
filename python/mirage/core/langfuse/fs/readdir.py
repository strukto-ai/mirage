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

from collections.abc import Iterable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

from mirage.accessor.langfuse import LangfuseAccessor
from mirage.core.hierarchy.fs.readdir import make_readdir
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.langfuse.client import (
    LangfuseApiError,
    fetch_dataset_id,
    fetch_dataset_runs,
    fetch_datasets,
    fetch_prompts,
    fetch_sessions,
    fetch_traces,
)
from mirage.core.langfuse.scope import TOP_LEVEL_DIRS, detect_scope
from mirage.core.render.json import jsonl_bytes
from mirage.types import DirListing, FileStat, FileType


def _session_extra(match: ScopeMatch) -> dict[str, str]:
    return {"session_id": match.slots["session_id"]}


def _prompt_extra(match: ScopeMatch) -> dict[str, str]:
    return {"prompt_name": match.slots["prompt_name"]}


def _dataset_extra(match: ScopeMatch) -> dict[str, str]:
    return {"dataset_name": match.slots["dataset_name"]}


# What each kind's stat carries in ``extra``, listed or not.
EXTRAS = {
    "session": _session_extra,
    "prompt": _prompt_extra,
    "dataset": _dataset_extra,
}


def _dirs(names: list[str]) -> list[FileStat]:
    return [FileStat(name=name, type=FileType.DIRECTORY) for name in names]


# A trace listing is never the directory: it is one page of root
# observations, and a trace whose root never arrived has none. Cached as
# complete it would prove such a trace absent while read fetches it by id.
def _trace_rows(roots: list[dict[str, Any]]) -> list[FileStat]:
    """One file per trace, dated by ``latest_start``, so ``ls -lt`` and
    ``find -newermt`` read a trace's time from the listing; a trace can
    hold more than one root observation."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    for root in roots:
        grouped.setdefault(root.get("traceId", ""), []).append(root)
    return [
        FileStat(
            name=f"{i}.json", type=FileType.FILE, modified=latest_start(group)
        )
        for i, group in grouped.items()
    ]


def latest_start(roots: Iterable[Mapping[str, Any]]) -> str | None:
    """The start of the latest of a trace's root observations, which
    dates its file. A listing (newest first, bounded only below) holds a
    trace's latest root whenever it holds any of its roots, so a listed
    trace and one fetched by id are dated alike. Starts compare as
    instants to the millisecond, since a serializer writes some with a
    fraction and some without; the first of a tie wins.

    Args:
        roots (Iterable[Mapping[str, Any]]): the trace's root
            observations.
    """
    latest: tuple[int, str] | None = None
    for root in roots:
        start = root.get("startTime")
        millis = _millis_of(start) if isinstance(start, str) else None
        if millis is not None and isinstance(start, str):
            if latest is None or millis > latest[0]:
                latest = (millis, start)
    return latest[1] if latest is not None else None


def _millis_of(start: str) -> int | None:
    """``start`` in milliseconds since the epoch, read as UTC when it
    names no offset; None when it is not an ISO 8601 time."""
    try:
        moment = datetime.fromisoformat(start)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    epoch = datetime(1970, 1, 1, tzinfo=UTC)
    return (moment - epoch) // timedelta(milliseconds=1)


async def _list_traces(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> DirListing:
    traces = await fetch_traces(
        accessor.api,
        limit=accessor.config.default_trace_limit,
        from_timestamp=accessor.config.default_from_timestamp,
    )
    # The listing carries root observations while a read renders the
    # whole trace with its observations and scores, so a size here would
    # cost one fetch_trace per entry. Traces and prompts stay size-unknown
    # until a read hydrates them.
    return DirListing(entries=_trace_rows(traces), partial=True)


async def _list_sessions(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> DirListing:
    # The sessions of one page of the newest traces: an older one that
    # drops off it has not been deleted, so the listing evicts nothing.
    sessions = await fetch_sessions(
        accessor.api,
        limit=accessor.config.default_trace_limit,
        from_timestamp=accessor.config.default_from_timestamp,
    )
    return DirListing(entries=_dirs(sessions), window=True)


async def _list_session_traces(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> DirListing:
    traces = await fetch_traces(
        accessor.api,
        session_id=match.slots["session_id"],
        limit=accessor.config.default_trace_limit,
        from_timestamp=accessor.config.default_from_timestamp,
    )
    return DirListing(entries=_trace_rows(traces), partial=True)


async def _list_prompts(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> DirListing:
    prompts = await fetch_prompts(accessor.api, limit=match.limit)
    names = list(dict.fromkeys(p.get("name", "") for p in prompts))
    return DirListing(
        entries=_dirs(names),
        partial=match.limit is not None and len(prompts) >= match.limit,
    )


async def _list_prompt_versions(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> list[FileStat]:
    prompt_name = match.slots["prompt_name"]
    prompts = await fetch_prompts(accessor.api, name=prompt_name)
    rows: list[FileStat] = []
    for p in prompts:
        if p.get("name") != prompt_name:
            continue
        # The list endpoint returns PromptMeta, which carries every
        # version of a prompt in a `versions` array; there is no scalar
        # `version`.
        rows.extend(
            FileStat(name=f"{version}.json", type=FileType.FILE)
            for version in sorted(p.get("versions", []))
        )
    return rows


async def _list_datasets(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> DirListing:
    datasets = await fetch_datasets(accessor.api, match.limit)
    return DirListing(
        entries=_dirs([d.get("name", "") for d in datasets]),
        partial=match.limit is not None and len(datasets) >= match.limit,
    )


async def _list_dataset(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> list[FileStat] | None:
    try:
        await fetch_dataset_id(accessor.api, match.slots["dataset_name"])
    except LangfuseApiError as exc:
        if exc.status == 404:
            return None
        raise
    return [
        FileStat(name="items.jsonl", type=FileType.FILE),
        FileStat(name="runs", type=FileType.DIRECTORY),
    ]


def _visible_run(run: dict[str, Any]) -> bool:
    name = run.get("name")
    return isinstance(name, str) and bool(name) and not name.startswith(".")


async def _list_dataset_runs(
    accessor: LangfuseAccessor, match: ScopeMatch
) -> DirListing:
    runs = await fetch_dataset_runs(
        accessor.api,
        match.slots["dataset_name"],
        limit=match.limit,
        accept=_visible_run,
    )
    # The listing already carries the run document read() renders, so
    # each run file's exact size is free here.
    rows = [
        FileStat(
            name=f"{r.get('name', '')}.jsonl",
            type=FileType.FILE,
            size=len(jsonl_bytes([r])),
        )
        for r in runs
    ]
    return DirListing(
        entries=rows,
        partial=match.limit is not None and len(rows) >= match.limit,
        window=True,
    )


readdir = make_readdir(
    detect_scope,
    listers={
        "traces": _list_traces,
        "sessions": _list_sessions,
        "session": _list_session_traces,
        "prompts": _list_prompts,
        "prompt": _list_prompt_versions,
        "datasets": _list_datasets,
        "dataset": _list_dataset,
        "runs": _list_dataset_runs,
    },
    static_root=tuple(TOP_LEVEL_DIRS),
    extras=EXTRAS,
)
