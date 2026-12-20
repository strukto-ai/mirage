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

import pytest
from aioresponses import aioresponses

from mirage.accessor.jaeger import JaegerAccessor
from mirage.core.api.client import stall_timeout
from mirage.core.jaeger.client import (
    JaegerApiError,
    fetch_operations,
    fetch_services,
    fetch_trace,
    fetch_traces,
    is_trace_id,
)
from mirage.vfs.jaeger.config import JaegerConfig

TRACES_URL = re.compile(r"^http://localhost:16686/api/v3/traces\?.*$")


def sent_params(m: aioresponses) -> dict:
    ((_key, calls),) = m.requests.items()
    assert len(calls) == 1
    return calls[0].kwargs["params"]


@pytest.mark.parametrize(
    "value,valid",
    [
        ("a" * 32, True),
        ("a" * 16, True),
        ("A" * 32, True),
        ("zzz", False),
        ("a" * 31, False),
        ("a" * 33, False),
        ("", False),
    ],
)
def test_is_trace_id(value, valid):
    assert is_trace_id(value) is valid


@pytest.mark.asyncio
async def test_accessor_reuses_session_and_closes_it():
    accessor = JaegerAccessor(JaegerConfig(timeout=12))
    first = accessor.pool.get()
    second = accessor.pool.get()

    assert first is second
    assert first.timeout == stall_timeout(12)

    await accessor.close()

    assert first.closed is True
    assert accessor.pool._session is None


@pytest.mark.asyncio
async def test_fetch_traces_sends_explicit_time_window():
    accessor = JaegerAccessor(JaegerConfig())
    with aioresponses() as m:
        m.get(TRACES_URL, payload={"result": {"resourceSpans": []}})
        try:
            await fetch_traces(accessor, "checkout", limit=7)
        finally:
            await accessor.close()
        params = sent_params(m)
    assert params["query.service_name"] == "checkout"
    assert params["query.search_depth"] == 7
    assert params["query.start_time_min"] == "1970-01-01T00:00:00Z"
    assert params["query.start_time_max"] > params["query.start_time_min"]


@pytest.mark.asyncio
async def test_fetch_traces_forwards_iso_window():
    accessor = JaegerAccessor(JaegerConfig())
    with aioresponses() as m:
        m.get(TRACES_URL, payload={"result": {"resourceSpans": []}})
        try:
            await fetch_traces(
                accessor,
                "checkout",
                from_timestamp="2026-01-01T00:00:00Z",
                to_timestamp="2026-01-02T00:00:00Z",
            )
        finally:
            await accessor.close()
        params = sent_params(m)
    assert params["query.start_time_min"] == "2026-01-01T00:00:00Z"
    assert params["query.start_time_max"] == "2026-01-02T00:00:00Z"


@pytest.mark.asyncio
async def test_fetch_traces_surfaces_api_error_message():
    accessor = JaegerAccessor(JaegerConfig())
    with aioresponses() as m:
        m.get(
            TRACES_URL,
            status=400,
            payload={
                "error": {"httpCode": 400, "message": "service is required"}
            },
        )
        try:
            with pytest.raises(JaegerApiError) as excinfo:
                await fetch_traces(accessor, "checkout")
        finally:
            await accessor.close()
    assert excinfo.value.status == 400
    assert "service" in str(excinfo.value)


@pytest.mark.asyncio
async def test_fetch_traces_reports_status_without_body_message():
    accessor = JaegerAccessor(JaegerConfig())
    with aioresponses() as m:
        m.get(TRACES_URL, status=503, body="upstream unavailable")
        try:
            with pytest.raises(JaegerApiError) as excinfo:
                await fetch_traces(accessor, "checkout")
        finally:
            await accessor.close()
    assert excinfo.value.status == 503
    assert str(excinfo.value) == "Jaeger API error: HTTP 503"


@pytest.mark.asyncio
async def test_fetch_traces_rejects_non_object_payload():
    accessor = JaegerAccessor(JaegerConfig())
    with aioresponses() as m:
        m.get(TRACES_URL, payload=["not", "an", "object"])
        try:
            with pytest.raises(JaegerApiError) as excinfo:
                await fetch_traces(accessor, "checkout")
        finally:
            await accessor.close()
    assert "JSON object" in str(excinfo.value)


@pytest.mark.asyncio
async def test_traces_group_by_id_and_preserve_resources_and_scopes():
    a, b = "a" * 32, "b" * 32
    first = {"traceId": a, "name": "GET /checkout"}
    second = {"traceId": b, "name": "POST /checkout"}
    child = {"traceId": a, "name": "charge-card"}
    scope = {
        "scope": {"name": "server"},
        "spans": [first, second, {}, {"traceId": "invalid"}],
    }
    checkout = {"resource": {"attributes": []}, "scopeSpans": [scope]}
    billing = {"scopeSpans": [{"spans": [child]}]}
    response = {"result": {"resourceSpans": [checkout, billing]}}
    with aioresponses() as api:
        api.get(TRACES_URL, payload=response)
        api.get(f"http://localhost:16686/api/v3/traces/{a}", payload=response)
        async with JaegerAccessor(JaegerConfig()) as accessor:
            docs = await fetch_traces(accessor, "checkout")
            assert list(docs) == [a, b]
            assert docs[a] == {
                "resourceSpans": [
                    {**checkout, "scopeSpans": [{**scope, "spans": [first]}]},
                    billing,
                ]
            }
            assert docs[b] == {
                "resourceSpans": [
                    {**checkout, "scopeSpans": [{**scope, "spans": [second]}]}
                ]
            }
            assert await fetch_trace(accessor, a) == docs[a]


@pytest.mark.asyncio
async def test_empty_search_is_distinct_from_unavailable_route():
    with aioresponses() as api:
        api.get(
            TRACES_URL,
            status=404,
            payload={"error": {"httpCode": 404, "message": "No traces found"}},
        )
        api.get(TRACES_URL, status=404, body="page not found")
        async with JaegerAccessor(JaegerConfig()) as accessor:
            assert await fetch_traces(accessor, "checkout") == {}
            with pytest.raises(JaegerApiError, match="HTTP 404"):
                await fetch_traces(accessor, "checkout")


@pytest.mark.asyncio
async def test_incomplete_responses_do_not_look_like_empty_folders():
    async with JaegerAccessor(JaegerConfig()) as accessor:
        base = f"{accessor.config.host}/api/v3"
        with aioresponses() as api:
            api.get(f"{base}/services", payload={})
            api.get(
                f"{base}/operations?service=checkout",
                payload={"operations": {}},
            )
            api.get(TRACES_URL, payload={"result": {}})
            with pytest.raises(JaegerApiError, match="services"):
                await fetch_services(accessor)
            with pytest.raises(JaegerApiError, match="operations"):
                await fetch_operations(accessor, "checkout")
            with pytest.raises(JaegerApiError, match="resourceSpans"):
                await fetch_traces(accessor, "checkout")


@pytest.mark.asyncio
async def test_operations_for_a_known_service_can_be_empty():
    async with JaegerAccessor(JaegerConfig()) as accessor:
        with aioresponses() as api:
            api.get(
                f"{accessor.config.host}/api/v3/operations?service=checkout",
                payload={"operations": []},
            )
            assert await fetch_operations(accessor, "checkout") == []


@pytest.mark.asyncio
async def test_lookup_accepts_a_padded_id_and_refuses_unrelated_spans():
    short = "a" * 16
    other = "b" * 32
    doc = {
        "resourceSpans": [
            {"scopeSpans": [{"spans": [{"traceId": short.zfill(32)}]}]}
        ]
    }
    async with JaegerAccessor(JaegerConfig()) as accessor:
        base = f"{accessor.config.host}/api/v3/traces"
        with aioresponses() as api:
            api.get(f"{base}/{short}", payload={"result": doc})
            api.get(f"{base}/{other}", payload={"result": doc})
            assert await fetch_trace(accessor, short) == doc
            with pytest.raises(JaegerApiError) as excinfo:
                await fetch_trace(accessor, other)
            assert excinfo.value.status == 404
