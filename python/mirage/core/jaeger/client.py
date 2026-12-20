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
import re
from collections import defaultdict
from datetime import UTC, datetime
from typing import Any

import aiohttp

from mirage.accessor.jaeger import JaegerAccessor
from mirage.core.api.client import api_request
from mirage.core.api.errors import ApiError
from mirage.utils.records import as_object, records, string_of

TRACE_ID_RE = re.compile(r"^[0-9a-f]{16}$|^[0-9a-f]{32}$", re.IGNORECASE)

# Jaeger's own query service self-instruments, so a `jaeger` service shows up
# in listings alongside the ones a user actually sent.


class JaegerApiError(ApiError):
    """A Jaeger query the service refused or answered badly."""


def is_trace_id(value: str) -> bool:
    """Report whether a name is a syntactically valid Jaeger trace id.

    Checked before calling the API so a malformed id becomes ENOENT instead of
    the API's 400 "invalid length for TraceID".

    Args:
        value (str): candidate trace id.

    Returns:
        bool: True when the value is 16 or 32 hex digits.
    """
    return bool(TRACE_ID_RE.match(value))


def _error_of(resp: aiohttp.ClientResponse, text: str) -> Exception:
    """Map a Jaeger error response to a JaegerApiError.

    Args:
        resp (aiohttp.ClientResponse): a response with status >= 400.
        text (str): the response body.

    Returns:
        Exception: JaegerApiError carrying the API's message when the body
            supplies one, the HTTP status otherwise.
    """
    message = f"Jaeger API error: HTTP {resp.status}"
    try:
        body = json.loads(text)
    except ValueError:
        body = None
    error = as_object(as_object(body).get("error"))
    return JaegerApiError(string_of(error, "message") or message, resp.status)


async def _get(
    accessor: JaegerAccessor,
    endpoint: str,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    url = f"{accessor.config.host.rstrip('/')}{endpoint}"
    payload = await api_request(
        "GET",
        url,
        error_of=_error_of,
        params=params,
        session=accessor.pool,
    )
    if not isinstance(payload, dict):
        raise JaegerApiError("Jaeger response must be a JSON object")
    return payload


def _trace_documents(payload: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Split Jaeger's OTLP batch by trace id without losing resource data.

    A resource and even a single instrumentation scope may contain
    spans from several traces. A distributed trace can span several
    resources. Keep the OTLP envelopes in order and share the span
    objects between the response and the per-trace documents.

    Args:
        payload (dict[str, Any]): response of the v3 trace query.
    """
    resources = as_object(payload.get("result")).get("resourceSpans")
    if not isinstance(resources, list):
        raise JaegerApiError("Jaeger response missing resourceSpans")
    traces: dict[str, dict[str, Any]] = {}
    for resource in records(resources):
        scopes: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for scope in records(resource.get("scopeSpans")):
            spans: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for span in records(scope.get("spans")):
                trace_id = string_of(span, "traceId")
                if is_trace_id(trace_id):
                    spans[trace_id.lower()].append(span)
            for trace_id, group in spans.items():
                scopes[trace_id].append({**scope, "spans": group})
        for trace_id, grouped in scopes.items():
            doc = traces.setdefault(trace_id, {"resourceSpans": []})
            doc["resourceSpans"].append({**resource, "scopeSpans": grouped})
    return traces


async def fetch_services(accessor: JaegerAccessor) -> list[str]:
    payload = await _get(accessor, "/api/v3/services")
    services = payload.get("services")
    if not isinstance(services, list):
        raise JaegerApiError("Jaeger response missing services")
    return [name for name in services if isinstance(name, str)]


async def fetch_operations(
    accessor: JaegerAccessor, service: str
) -> list[dict[str, Any]]:
    payload = await _get(accessor, "/api/v3/operations", {"service": service})
    operations = payload.get("operations")
    if not isinstance(operations, list):
        raise JaegerApiError("Jaeger response missing operations")
    return records(operations)


async def fetch_traces(
    accessor: JaegerAccessor,
    service: str,
    limit: int = 100,
    from_timestamp: str | None = None,
    to_timestamp: str | None = None,
) -> dict[str, dict[str, Any]]:
    """Search a service's complete traces within the v3 query window.

    Args:
        accessor (JaegerAccessor): jaeger accessor.
        service (str): service name to search.
        limit (int): maximum traces to return.
        from_timestamp (str | None): lower bound, or the Unix epoch.
        to_timestamp (str | None): upper bound, or now.
    """
    params = {
        "query.service_name": service,
        "query.search_depth": limit,
        "query.start_time_min": from_timestamp or "1970-01-01T00:00:00Z",
        "query.start_time_max": to_timestamp or datetime.now(UTC).isoformat(),
    }
    try:
        payload = await _get(accessor, "/api/v3/traces", params)
    except JaegerApiError as exc:
        if exc.status == 404 and str(exc) == "No traces found":
            return {}
        raise
    return _trace_documents(payload)


async def fetch_trace(
    accessor: JaegerAccessor, trace_id: str
) -> dict[str, Any]:
    """Fetch one trace by its 64- or 128-bit id.

    Args:
        accessor (JaegerAccessor): jaeger accessor.
        trace_id (str): 16 or 32 hex digit trace id.
    """
    payload = await _get(accessor, f"/api/v3/traces/{trace_id}")
    traces = _trace_documents(payload)
    key = trace_id.lower()
    trace = traces.get(key) or traces.get(key.zfill(32))
    if trace is None:
        raise JaegerApiError("trace not found", 404)
    return trace
