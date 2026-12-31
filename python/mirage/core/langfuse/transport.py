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

import base64
import json
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from contextlib import aclosing
from typing import Any, TypeVar
from urllib.parse import quote

import aiohttp

from mirage.core.api.client import api_request
from mirage.core.api.errors import error_body
from mirage.core.api.paginate import cursor_pages
from mirage.core.api.session import SessionPool
from mirage.core.langfuse.constants import PAGE_SIZE
from mirage.core.langfuse.errors import LangfuseApiError
from mirage.errors.fs import enoent
from mirage.utils.dates import rfc3339_of
from mirage.utils.records import as_object
from mirage.vfs.langfuse.config import LangfuseConfig
from mirage.vfs.secrets import reveal_secret

T = TypeVar("T")

Query = dict[str, str | int | None]


async def fetch_or_enoent(pending: Awaitable[T], virtual: str) -> T:
    """Await a Langfuse fetch, translating a 404 into ENOENT.

    Every other status stays a LangfuseApiError: only "this resource does not
    exist" is a filesystem-level missing file.

    Args:
        pending (Awaitable[T]): pending Langfuse API call.
        virtual (str): virtual path named in the ENOENT message.

    Returns:
        T: the API result.

    Raises:
        FileNotFoundError: Langfuse reported 404 for this resource.
    """
    try:
        return await pending
    except LangfuseApiError as exc:
        if exc.status == 404:
            raise enoent(virtual) from exc
        raise


def _langfuse_error(resp: aiohttp.ClientResponse, text: str) -> Exception:
    message = error_body(text).get("message")
    return LangfuseApiError(
        message
        if isinstance(message, str)
        else f"Langfuse API error: HTTP {resp.status}",
        resp.status,
    )


class HttpLangfuseTransport:
    """The project's public API, signed in with its key pair.

    Args:
        config (LangfuseConfig): the project's keys and host.
        pool (SessionPool): the client's keep-alive sessions.
    """

    def __init__(self, config: LangfuseConfig, pool: SessionPool) -> None:
        keys = f"{config.public_key}:{reveal_secret(config.secret_key)}"
        self._headers = {
            "Authorization": f"Basic {base64.b64encode(keys.encode()).decode()}",
            "Accept": "application/json",
        }
        self._host = config.host.rstrip("/")
        self._pool = pool

    async def request(
        self, path: str, query: Mapping[str, str | int | None] | None = None
    ) -> Any:
        """One GET, decoded.

        Args:
            path (str): the endpoint, from the host's root.
            query (Mapping[str, str | int | None] | None): its parameters;
                one that is None is left out.
        """
        text = await api_request(
            "GET",
            f"{self._host}{path}",
            error_of=_langfuse_error,
            headers=self._headers,
            params={k: v for k, v in (query or {}).items() if v is not None},
            read="text",
            session=self._pool,
        )
        try:
            return json.loads(text)
        except ValueError as exc:
            raise LangfuseApiError(
                f"Langfuse API: invalid JSON: {exc}"
            ) from exc


def _get_data(body: Any) -> list[dict[str, Any]]:
    rows = as_object(body).get("data")
    return rows if isinstance(rows, list) else []


# A root observation stands for its trace: v4 keeps no trace entity, and
# the root carries the trace's name, user, session and tags.
OBSERVATIONS = "/api/public/v2/observations"
TRACE_FIELDS = "core,basic"
OBSERVATION_FIELDS = (
    "core,basic,time,io,metadata,model,usage,prompt,metrics,trace_context"
)
SCORE_FIELDS = "details,subject"
EXPERIMENT_FIELDS = "core,metadata,scores"
# The experiments endpoint requires a lower bound; the epoch asks for all.
EXPERIMENTS_FROM = "1970-01-01T00:00:00.000Z"


async def _collect(
    transport: HttpLangfuseTransport,
    path: str,
    query: Query,
    limit: int | None = None,
    accept: Callable[[dict[str, Any]], bool] | None = None,
    max_rows: int | None = None,
) -> list[dict[str, Any]]:
    """The rows of a cursor-paged endpoint.

    Args:
        transport (HttpLangfuseTransport): the project's API.
        path (str): the endpoint.
        query (Query): its parameters, page size and cursor left out.
        limit (int | None): the most accepted rows to return.
        accept (Callable | None): keep rows passing this test.
        max_rows (int | None): the most rows to look through.
    """
    out: list[dict[str, Any]] = []
    if limit is not None and limit <= 0:
        return out
    scanned = 0

    async def fetch(cursor: str | None) -> dict[str, Any]:
        nonlocal scanned
        size = PAGE_SIZE if limit is None else min(PAGE_SIZE, limit - len(out))
        if max_rows is not None:
            # After a short prefix, page through duplicate roots in bulk.
            size = min(PAGE_SIZE if scanned else size, max_rows - scanned)
        body = await transport.request(
            path, {**query, "limit": size, "cursor": cursor}
        )
        rows = _get_data(body)
        scanned += len(rows)
        return {
            "results": rows,
            "next_cursor": as_object(as_object(body).get("meta")).get(
                "cursor"
            ),
            "has_more": bool(rows),
        }

    async with aclosing(cursor_pages(fetch, max_results=max_rows)) as pages:
        async for rows in pages:
            for row in rows:
                if accept is not None and not accept(row):
                    continue
                out.append(row)
                if limit is not None and len(out) >= limit:
                    return out
    return out


async def fetch_traces(
    transport: HttpLangfuseTransport,
    limit: int = 100,
    session_id: str | None = None,
    from_timestamp: str | None = None,
    *,
    max_names: int | None = None,
    name_field: str = "traceId",
) -> list[dict[str, Any]]:
    """The root observations of the newest traces, one or more per trace.

    Args:
        transport (HttpLangfuseTransport): the project's API.
        limit (int): the most root observations to return.
        session_id (str | None): only this session's traces.
        from_timestamp (str | None): ISO 8601 lower bound on start time.
        max_names (int | None): stop at this many distinct visible names.
        name_field (str): root field naming each entry.

    Returns:
        list[dict[str, Any]]: root observations, newest first.
    """
    query: Query = {
        "fields": TRACE_FIELDS,
        "isRootObservation": "true",
        "sessionId": session_id or None,
        # The API takes a full RFC 3339 time and nothing shorter.
        "fromStartTime": rfc3339_of(from_timestamp) or from_timestamp or None,
    }
    if max_names is None or max_names >= limit:
        return await _collect(transport, OBSERVATIONS, query, limit)
    seen: set[str] = set()

    def first(root: dict[str, Any]) -> bool:
        name = root.get(name_field)
        if (
            not isinstance(name, str)
            or not name
            or name.startswith(".")
            or name in seen
        ):
            return False
        seen.add(name)
        return True

    return await _collect(
        transport, OBSERVATIONS, query, max_names, first, max_rows=limit
    )


def _start_time(observation: dict[str, Any]) -> str:
    return observation.get("startTime") or ""


async def fetch_trace(
    transport: HttpLangfuseTransport, trace_id: str
) -> dict[str, Any]:
    """One trace: its root observation, the rest and its scores.

    Args:
        transport (HttpLangfuseTransport): the project's API.
        trace_id (str): the trace id.

    Returns:
        dict[str, Any]: the root observation with ``observations`` and
        ``scores`` added.

    Raises:
        LangfuseApiError: 404 when the trace has no observations.
    """
    observations = await _collect(
        transport,
        OBSERVATIONS,
        {"traceId": trace_id, "fields": OBSERVATION_FIELDS},
    )
    if not observations:
        raise LangfuseApiError(f"trace {trace_id} not found", 404)
    roots = [o for o in observations if o.get("isRootObservation")]
    root = min(roots or observations, key=_start_time)
    scores = await _collect(
        transport,
        "/api/public/v3/scores",
        {"traceId": trace_id, "fields": SCORE_FIELDS},
    )
    return {
        **root,
        "observations": [o for o in observations if o is not root],
        "scores": scores,
    }


async def fetch_sessions(
    transport: HttpLangfuseTransport,
    limit: int = 100,
    from_timestamp: str | None = None,
    *,
    max_names: int | None = None,
) -> list[str]:
    """The sessions of the newest traces, newest first.

    Args:
        transport (HttpLangfuseTransport): the project's API.
        limit (int): the most traces to look through.
        from_timestamp (str | None): ISO 8601 lower bound on start time.
        max_names (int | None): stop at this many distinct visible names.

    Returns:
        list[str]: distinct session ids.
    """
    roots = await fetch_traces(
        transport,
        limit=limit,
        from_timestamp=from_timestamp,
        max_names=max_names,
        name_field="sessionId",
    )
    return list(
        dict.fromkeys(r["sessionId"] for r in roots if r.get("sessionId"))
    )


async def _numbered_pages(
    transport: HttpLangfuseTransport,
    path: str,
    query: Query,
    limit: int | None = None,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    if limit is not None and limit <= 0:
        return
    # The service calculates the page offset from the requested page size.
    # Keep it fixed even when the final page only needs one more item.
    size = PAGE_SIZE if limit is None else min(limit, PAGE_SIZE)
    page = 1
    while True:
        body = await transport.request(
            path, {**query, "page": page, "limit": size}
        )
        rows = _get_data(body)
        meta = as_object(as_object(body).get("meta"))
        total = meta.get("totalPages")
        if meta.get("page") != page or not isinstance(total, int):
            raise LangfuseApiError("invalid Langfuse pagination")
        if not rows and page == 1 and total in (0, 1):
            return
        if total < page or not rows:
            raise LangfuseApiError("invalid Langfuse pagination")
        yield rows if limit is None else rows[:limit]
        if page >= total:
            return
        if limit is not None:
            limit -= len(rows)
            if limit <= 0:
                return
        page += 1


async def fetch_prompts(
    transport: HttpLangfuseTransport,
    name: str | None = None,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    pages = _numbered_pages(
        transport, "/api/public/v2/prompts", {"name": name}, limit
    )
    return [row async for page in pages for row in page]


async def fetch_prompt(
    transport: HttpLangfuseTransport,
    name: str,
    version: int | None = None,
) -> dict[str, Any]:
    prompt: dict[str, Any] = await transport.request(
        f"/api/public/v2/prompts/{quote(name, safe='')}", {"version": version}
    )
    return prompt


async def fetch_datasets(
    transport: HttpLangfuseTransport, limit: int | None = None
) -> list[dict[str, Any]]:
    pages = _numbered_pages(transport, "/api/public/v2/datasets", {}, limit)
    return [row async for page in pages for row in page]


def dataset_item_pages(
    transport: HttpLangfuseTransport,
    dataset_name: str,
    limit: int | None = None,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    return _numbered_pages(
        transport,
        "/api/public/dataset-items",
        {"datasetName": dataset_name},
        limit,
    )


async def fetch_dataset_id(
    transport: HttpLangfuseTransport, dataset_name: str
) -> str:
    dataset = await transport.request(
        f"/api/public/v2/datasets/{quote(dataset_name, safe='')}"
    )
    dataset_id = as_object(dataset).get("id")
    if not isinstance(dataset_id, str) or not dataset_id:
        raise LangfuseApiError("invalid Langfuse dataset")
    return dataset_id


async def fetch_dataset_runs(
    transport: HttpLangfuseTransport,
    dataset_name: str,
    run_name: str | None = None,
    *,
    limit: int | None = None,
    accept: Callable[[dict[str, Any]], bool] | None = None,
) -> list[dict[str, Any]]:
    """The experiments run on a dataset.

    Args:
        transport (HttpLangfuseTransport): the project's API.
        dataset_name (str): the dataset's name.
        run_name (str | None): only the experiment of this name.
        limit (int | None): maximum number of accepted experiments.
        accept (Callable | None): keep experiments passing this test.

    Returns:
        list[dict[str, Any]]: experiments, latest activity first.
    """
    query: Query = {
        "fromStartTime": EXPERIMENTS_FROM,
        "datasetId": await fetch_dataset_id(transport, dataset_name),
        "fields": EXPERIMENT_FIELDS,
    }
    # The name parameter splits on commas; the filter matches whole names.
    if run_name is not None:
        query["filter"] = json.dumps(
            [
                {
                    "type": "string",
                    "column": "name",
                    "operator": "=",
                    "value": run_name,
                }
            ]
        )
    return await _collect(
        transport, "/api/public/experiments", query, limit, accept
    )
