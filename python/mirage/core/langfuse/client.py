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

import json
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterable
from contextlib import aclosing
from datetime import UTC, datetime
from typing import Any, TypeVar, cast

from langfuse.api.client import AsyncLangfuseAPI
from langfuse.api.core.api_error import ApiError as SdkError
from langfuse.api.core.pydantic_utilities import UniversalBaseModel

from mirage.core.api.errors import ApiError
from mirage.core.api.paginate import cursor_pages
from mirage.core.langfuse.constants import PAGE_SIZE
from mirage.errors.fs import enoent

T = TypeVar("T")


class LangfuseApiError(ApiError):
    """A Langfuse call that answered with a status the caller cannot use."""


async def _answer(pending: Awaitable[T]) -> T:
    """Await a Langfuse SDK call, its HTTP failure as a ``LangfuseApiError``
    worded with the API's own message.

    Args:
        pending (Awaitable[T]): the SDK call.
    """
    try:
        return await pending
    except SdkError as exc:
        raise _langfuse_error(exc) from exc


def _langfuse_error(exc: SdkError) -> LangfuseApiError:
    body = exc.body
    message = (
        str(body["message"])
        if isinstance(body, dict) and "message" in body
        else f"Langfuse API error: HTTP {exc.status_code}"
    )
    return LangfuseApiError(message, exc.status_code)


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


# mode="json" is load-bearing: the SDK's models only apply their field
# aliases (createdAt, userId, expectedOutput, ...) and datetime serialization
# inside a json-mode serializer. A python-mode dump returns snake_case keys,
# and by_alias does not restore them. The cost is that timestamps carry
# microsecond precision where the API sent milliseconds, a rendering
# divergence from TypeScript that is documented rather than papered over with
# string rewriting that could alter trace content.
def _to_dict(obj: UniversalBaseModel) -> dict[str, Any]:
    if hasattr(obj, "model_dump"):
        return cast(dict[str, Any], _wire_numbers(obj.model_dump(mode="json")))
    if hasattr(obj, "dict"):
        return cast(dict[str, Any], _wire_numbers(obj.dict()))
    return vars(obj)


# The SDK's float fields (latency, totalCost, a score's value, ...) turn the
# API's 1 into 1.0. Langfuse serves JSON from Node, whose JSON.stringify
# never writes a fraction on an integral number below 1e21, so such a float
# goes back to the integer the API sent.
def _wire_numbers(value: Any) -> Any:
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return int(value)
    if isinstance(value, dict):
        return {key: _wire_numbers(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_wire_numbers(item) for item in value]
    return value


# A root observation stands for its trace: v4 keeps no trace entity, and
# the root carries the trace's name, user, session and tags.
TRACE_FIELDS = "core,basic"
OBSERVATION_FIELDS = (
    "core,basic,time,io,metadata,model,usage,prompt,metrics,trace_context"
)
SCORE_FIELDS = "details,subject"
EXPERIMENT_FIELDS = "core,metadata,scores"
# The experiments endpoint requires a lower bound; the epoch asks for all.
EXPERIMENTS_FROM = datetime(1970, 1, 1, tzinfo=UTC)


async def _collect(
    page: Callable[..., Awaitable[Any]],
    limit: int | None = None,
    accept: Callable[[dict[str, Any]], bool] | None = None,
    *,
    max_rows: int | None = None,
    **kwargs: Any,
) -> list[dict[str, Any]]:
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
        result = await _answer(page(limit=size, cursor=cursor, **kwargs))
        scanned += len(result.data)
        return {
            "results": _get_data(result.data),
            "next_cursor": result.meta.cursor,
            "has_more": bool(result.data),
        }

    async with aclosing(cursor_pages(fetch, max_results=max_rows)) as pages:
        async for rows in pages:
            if accept is not None:
                rows = [row for row in rows if accept(row)]
            if limit is not None and len(out) + len(rows) >= limit:
                out.extend(rows[: limit - len(out)])
                break
            out.extend(rows)
    return out


def _get_data(rows: Iterable[UniversalBaseModel]) -> list[dict[str, Any]]:
    return [_to_dict(row) for row in rows]


async def fetch_traces(
    api: AsyncLangfuseAPI,
    limit: int = 100,
    session_id: str | None = None,
    from_timestamp: str | None = None,
    *,
    max_names: int | None = None,
    name_field: str = "traceId",
) -> list[dict[str, Any]]:
    """The root observations of the newest traces, one or more per trace.

    Args:
        api (AsyncLangfuseAPI): the Langfuse API client.
        limit (int): the most root observations to return.
        session_id (str | None): only this session's traces.
        from_timestamp (str | None): ISO 8601 lower bound on start time.
        max_names (int | None): stop at this many distinct visible names.
        name_field (str): root field naming each entry.

    Returns:
        list[dict[str, Any]]: root observations, newest first.
    """
    kwargs: dict[str, Any] = {
        "fields": TRACE_FIELDS,
        "is_root_observation": True,
    }
    if session_id:
        kwargs["session_id"] = session_id
    if from_timestamp:
        kwargs["from_start_time"] = datetime.fromisoformat(
            from_timestamp.replace("Z", "+00:00")
        )
    if max_names is None or max_names >= limit:
        return await _collect(api.observations.get_many, limit, **kwargs)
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
        api.observations.get_many, max_names, first, max_rows=limit, **kwargs
    )


def _start_time(observation: dict[str, Any]) -> str:
    return observation.get("startTime") or ""


async def fetch_trace(api: AsyncLangfuseAPI, trace_id: str) -> dict[str, Any]:
    """One trace: its root observation, the rest and its scores.

    Args:
        api (AsyncLangfuseAPI): the Langfuse API client.
        trace_id (str): the trace id.

    Returns:
        dict[str, Any]: the root observation with ``observations`` and
        ``scores`` added.

    Raises:
        LangfuseApiError: 404 when the trace has no observations.
    """
    observations = await _collect(
        api.observations.get_many,
        trace_id=trace_id,
        fields=OBSERVATION_FIELDS,
    )
    if not observations:
        raise LangfuseApiError(f"trace {trace_id} not found", 404)
    roots = [o for o in observations if o.get("isRootObservation")]
    root = min(roots or observations, key=_start_time)
    scores = await _collect(
        api.scores.get_many, trace_id=trace_id, fields=SCORE_FIELDS
    )
    return {
        **root,
        "observations": [o for o in observations if o is not root],
        "scores": scores,
    }


async def fetch_sessions(
    api: AsyncLangfuseAPI,
    limit: int = 100,
    from_timestamp: str | None = None,
    *,
    max_names: int | None = None,
) -> list[str]:
    """The sessions of the newest traces, newest first.

    Args:
        api (AsyncLangfuseAPI): the Langfuse API client.
        limit (int): the most traces to look through.
        from_timestamp (str | None): ISO 8601 lower bound on start time.
        max_names (int | None): stop at this many distinct visible names.

    Returns:
        list[str]: distinct session ids.
    """
    roots = await fetch_traces(
        api,
        limit=limit,
        from_timestamp=from_timestamp,
        max_names=max_names,
        name_field="sessionId",
    )
    return list(
        dict.fromkeys(r["sessionId"] for r in roots if r.get("sessionId"))
    )


async def _numbered_pages(
    request: Callable[..., Awaitable[Any]],
    limit: int | None = None,
    **kwargs: Any,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    if limit is not None and limit <= 0:
        return
    # The service calculates the page offset from the requested page size.
    # Keep it fixed even when the final page only needs one more item.
    size = PAGE_SIZE if limit is None else min(limit, PAGE_SIZE)
    page = 1
    while True:
        result = await _answer(request(page=page, limit=size, **kwargs))
        total = result.meta.total_pages
        if result.meta.page != page:
            raise LangfuseApiError("invalid Langfuse pagination")
        if not result.data and page == 1 and total in (0, 1):
            return
        if total < page or not result.data:
            raise LangfuseApiError("invalid Langfuse pagination")
        yield _get_data(result.data if limit is None else result.data[:limit])
        if page >= total:
            return
        if limit is not None:
            limit -= len(result.data)
            if limit <= 0:
                return
        page += 1


async def fetch_prompts(
    api: AsyncLangfuseAPI, name: str | None = None, limit: int | None = None
) -> list[dict[str, Any]]:
    pages = _numbered_pages(api.prompts.list, limit, name=name)
    return [row async for page in pages for row in page]


async def fetch_prompt(
    api: AsyncLangfuseAPI,
    name: str,
    version: int | None = None,
) -> dict[str, Any]:
    kwargs: dict[str, Any] = {"prompt_name": name}
    if version is not None:
        kwargs["version"] = version
    result = await _answer(api.prompts.get(**kwargs))
    return _to_dict(result)


async def fetch_datasets(
    api: AsyncLangfuseAPI, limit: int | None = None
) -> list[dict[str, Any]]:
    pages = _numbered_pages(api.datasets.list, limit)
    return [row async for page in pages for row in page]


def dataset_item_pages(
    api: AsyncLangfuseAPI, dataset_name: str, limit: int | None = None
) -> AsyncGenerator[list[dict[str, Any]], None]:
    return _numbered_pages(
        api.dataset_items.list, limit, dataset_name=dataset_name
    )


async def fetch_dataset_id(api: AsyncLangfuseAPI, dataset_name: str) -> str:
    dataset = await _answer(api.datasets.get(dataset_name))
    dataset_id = dataset.id
    if not isinstance(dataset_id, str) or not dataset_id:
        raise LangfuseApiError("invalid Langfuse dataset")
    return dataset_id


async def fetch_dataset_runs(
    api: AsyncLangfuseAPI,
    dataset_name: str,
    run_name: str | None = None,
    *,
    limit: int | None = None,
    accept: Callable[[dict[str, Any]], bool] | None = None,
) -> list[dict[str, Any]]:
    """The experiments run on a dataset.

    Args:
        api (AsyncLangfuseAPI): the Langfuse API client.
        dataset_name (str): the dataset's name.
        run_name (str | None): only the experiment of this name.
        limit (int | None): maximum number of accepted experiments.
        accept (Callable | None): keep experiments passing this test.

    Returns:
        list[dict[str, Any]]: experiments, latest activity first.
    """
    dataset_id = await fetch_dataset_id(api, dataset_name)
    kwargs: dict[str, Any] = {
        "from_start_time": EXPERIMENTS_FROM,
        "dataset_id": dataset_id,
        "fields": EXPERIMENT_FIELDS,
    }
    # The name parameter splits on commas; the filter matches whole names.
    if run_name is not None:
        kwargs["filter"] = json.dumps(
            [
                {
                    "type": "string",
                    "column": "name",
                    "operator": "=",
                    "value": run_name,
                }
            ]
        )
    return await _collect(api.experiments.list, limit, accept, **kwargs)
