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

import pytest
from aioresponses import aioresponses

from mirage.core.api.errors import PaginationStalledError
from mirage.core.langfuse.client import LangfuseClient
from mirage.core.langfuse.errors import LangfuseApiError
from mirage.core.langfuse.transport import (
    fetch_dataset_runs,
    fetch_prompts,
    fetch_sessions,
    fetch_trace,
    fetch_traces,
)
from mirage.vfs.langfuse.config import LangfuseConfig
from tests.fixtures.langfuse_api import (
    DATASETS,
    EXPERIMENTS,
    OBSERVATIONS,
    SCORES,
    LangfuseApi,
    page,
    rows,
)

ROOT = {
    "id": "root",
    "traceId": "t1",
    "startTime": "2026-01-01T00:00:00.000Z",
    "isRootObservation": True,
    "sessionId": "s1",
}
CHILD = {
    "id": "child",
    "traceId": "t1",
    "startTime": "2026-01-01T00:00:01.000Z",
    "parentObservationId": "root",
    "isRootObservation": False,
}


@pytest.fixture
def api() -> LangfuseApi:
    api = LangfuseApi()
    api.replies[SCORES] = rows()
    return api


def _client() -> LangfuseClient:
    return LangfuseClient(
        LangfuseConfig(public_key="pk", secret_key="sk", host="http://lf/")
    )


@pytest.mark.asyncio
async def test_a_request_is_signed_in_and_leaves_out_what_is_unset():
    async with _client() as client:
        with aioresponses() as http:
            http.get(
                "http://lf/api/public/v2/prompts?limit=100&page=1",
                payload=page(1, 1, {"name": "a b"}),
            )
            assert await fetch_prompts(client.transport) == [{"name": "a b"}]
            [(sent,)] = [http.requests[key] for key in http.requests]
    keys = base64.b64encode(b"pk:sk").decode()
    assert sent.kwargs["headers"]["Authorization"] == f"Basic {keys}"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status, body, message",
    [
        (401, '{"message": "Invalid credentials"}', "Invalid credentials"),
        (502, "<html>", "Langfuse API error: HTTP 502"),
        (404, '{"error": "x"}', "Langfuse API error: HTTP 404"),
    ],
)
async def test_a_refused_request_is_a_langfuse_api_error(
    status, body, message
):
    async with _client() as client:
        with aioresponses() as http:
            http.get(
                "http://lf/api/public/v2/prompts?limit=100&page=1",
                status=status,
                body=body,
            )
            with pytest.raises(LangfuseApiError) as caught:
                await fetch_prompts(client.transport)
    assert (str(caught.value), caught.value.status) == (message, status)


@pytest.mark.asyncio
async def test_an_answer_that_is_not_json_is_a_langfuse_api_error():
    async with _client() as client:
        with aioresponses() as http:
            http.get(
                "http://lf/api/public/v2/prompts?limit=100&page=1", body="<p>"
            )
            with pytest.raises(LangfuseApiError, match="invalid JSON"):
                await fetch_prompts(client.transport)


@pytest.mark.asyncio
async def test_fetch_trace_renders_the_root_with_the_rest_and_scores(api):
    api.replies[OBSERVATIONS] = rows(CHILD, ROOT)
    api.replies[SCORES] = rows({"id": "score-1"})

    data = await fetch_trace(api, "t1")

    assert data == {
        **ROOT,
        "observations": [CHILD],
        "scores": [{"id": "score-1"}],
    }
    assert [query["traceId"] for _, query in api.calls] == ["t1", "t1"]


@pytest.mark.asyncio
async def test_fetch_trace_follows_the_cursor(api):
    api.replies[OBSERVATIONS] = [rows(ROOT, cursor="next"), rows(CHILD)]

    data = await fetch_trace(api, "t1")

    assert data["observations"] == [CHILD]
    assert [q.get("cursor") for q in api.queries(OBSERVATIONS)] == [
        None,
        "next",
    ]


@pytest.mark.asyncio
async def test_fetch_trace_without_observations_is_a_404(api):
    api.replies[OBSERVATIONS] = rows()
    with pytest.raises(LangfuseApiError) as caught:
        await fetch_trace(api, "gone")
    assert caught.value.status == 404


@pytest.mark.asyncio
async def test_fetch_trace_refuses_a_repeated_cursor(api):
    api.replies[OBSERVATIONS] = rows(ROOT, cursor="same")
    with pytest.raises(PaginationStalledError):
        await fetch_trace(api, "t1")
    assert len(api.queries(OBSERVATIONS)) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "given, sent",
    [
        ("2026-01-01", "2026-01-01T00:00:00.000Z"),
        ("2026-01-01T02:00:00+02:00", "2026-01-01T00:00:00.000Z"),
        ("2026-01-01T00:00:00", "2026-01-01T00:00:00.000Z"),
        ("", None),
        (None, None),
    ],
)
async def test_a_lower_bound_is_sent_as_a_full_time(api, given, sent):
    api.replies[OBSERVATIONS] = rows(ROOT)
    assert await fetch_traces(api, from_timestamp=given) == [ROOT]
    [query] = api.queries(OBSERVATIONS)
    assert query.get("fromStartTime") == sent


@pytest.mark.asyncio
async def test_fetch_sessions_lists_distinct_sessions_of_root_observations(
    api,
):
    api.replies[OBSERVATIONS] = rows(
        {**ROOT, "traceId": "t1", "sessionId": "s1"},
        {**ROOT, "traceId": "t2", "sessionId": ""},
        {**ROOT, "traceId": "t3", "sessionId": "s1"},
        {**ROOT, "traceId": "t4", "sessionId": "s2"},
    )
    assert await fetch_sessions(api) == ["s1", "s2"]
    assert api.queries(OBSERVATIONS)[0]["isRootObservation"] == "true"


@pytest.mark.asyncio
async def test_fetch_dataset_runs_lists_experiments_by_dataset_id(api):
    api.replies[f"{DATASETS}/eval%2Fbasic"] = {"id": "ds-1"}
    api.replies[EXPERIMENTS] = rows({"name": "run-alpha"})

    runs = await fetch_dataset_runs(api, "eval/basic")

    assert runs == [{"name": "run-alpha"}]
    [query] = api.queries(EXPERIMENTS)
    assert query["datasetId"] == "ds-1"
    assert "filter" not in query

    await fetch_dataset_runs(api, "eval/basic", "run,alpha")

    assert json.loads(api.queries(EXPERIMENTS)[1]["filter"]) == [
        {
            "type": "string",
            "column": "name",
            "operator": "=",
            "value": "run,alpha",
        }
    ]
