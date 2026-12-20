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
from collections.abc import AsyncIterator
from contextlib import ExitStack, asynccontextmanager
from urllib.parse import parse_qsl, urlsplit, urlunsplit

import aiohttp
import httpx

from mirage.accessor.jaeger import JaegerAccessor
from mirage.accessor.langfuse import LangfuseAccessor
from mirage.workspace import Workspace


def world_url(base: str, control: str) -> str:
    """Keep the simulator's run prefix and tenant selector.

    Args:
        base (str): the target's simulator URL.
        control (str): requests or faults.
    """
    parts = urlsplit(base)
    path = parts.path.rstrip("/") + "/_world/" + control
    return urlunsplit(parts._replace(path=path))


def _reported(row: dict) -> dict:
    request = {
        "method": row["method"],
        "path": row["path"],
        "query": dict(parse_qsl(row["query"], keep_blank_values=True)),
    }
    body = row.get("body")
    if isinstance(body, dict) and isinstance(body.get("query"), str):
        match = re.match(r"\s*(?:query|mutation)\s+(\w+)", body["query"])
        request["operation"] = match[1] if match else None
        request["variables"] = body.get("variables")
    return request


@asynccontextmanager
async def _simulator(base: str) -> AsyncIterator[list[dict]]:
    url = world_url(base, "requests")
    rows: list[dict] = []
    async with aiohttp.ClientSession() as session:
        async with session.post(url) as response:
            response.raise_for_status()
        try:
            yield rows
        finally:
            async with session.delete(url) as response:
                response.raise_for_status()
                report = await response.json()
                rows.extend(_reported(row) for row in report["requests"])


@asynccontextmanager
async def _mounted_clients(ws: Workspace) -> AsyncIterator[list[dict]]:
    rows: list[dict] = []

    async def sent(session, context, params) -> None:
        url = params.url
        rows.append(
            {
                "method": params.method,
                "path": url.path,
                "query": dict(url.query),
            }
        )

    async def sending(request: httpx.Request) -> None:
        url = request.url
        rows.append(
            {
                "method": request.method,
                "path": url.path,
                "query": dict(url.params),
            }
        )

    with ExitStack() as stack:
        attached = False
        for mount in ws.mounts():
            accessor = mount.vfs.accessor
            if isinstance(accessor, JaegerAccessor):
                trace = aiohttp.TraceConfig()
                trace.on_request_headers_sent.append(sent)
                trace.freeze()
                configs = accessor.pool.get().trace_configs
                configs.append(trace)
                stack.callback(configs.remove, trace)
            elif isinstance(accessor, LangfuseAccessor):
                # The generated API wraps its HTTPX client. Observe actual
                # sends, including retries, without replacing the SDK.
                client = accessor.api._client_wrapper.httpx_client.httpx_client
                hooks = client.event_hooks["request"]
                hooks.append(sending)
                stack.callback(hooks.remove, sending)
            else:
                continue
            attached = True
        if not attached:
            raise ValueError(
                "requests need a simulator or a supported HTTP client"
            )
        yield rows


def _route(row: dict) -> str:
    return f"{row['method']} {row['path']}"


def request_notes(expected: list[dict], actual: list[dict]) -> list[str]:
    """Compare counts by endpoint and retain pagination order within each.

    Args:
        expected (list[dict]): the case's request budget.
        actual (list[dict]): requests through the last byte of command output.
    """
    wanted = sorted(expected, key=_route)
    seen = sorted(actual, key=_route)
    routes = [_route(row) for row in seen]
    if [_route(row) for row in wanted] != routes:
        return [
            f"requests: expected {[_route(row) for row in wanted]}, got {routes}"
        ]
    notes = []
    for index, (want, got) in enumerate(zip(wanted, seen, strict=True)):
        for key, value in want.items():
            if key not in got or got[key] != value:
                notes.append(
                    f"requests: {_route(want)} #{index + 1} {key} differs"
                )
    return notes


@asynccontextmanager
async def request_budget(
    ws: Workspace, base: str | None, expected: list[dict]
) -> AsyncIterator[list[str]]:
    """Record only while a case declaring a budget runs.

    Args:
        ws (Workspace): the target's workspace.
        base (str | None): simulator URL for this run, if available.
        expected (list[dict]): HTTP requests the command must make.
    """
    notes: list[str] = []
    async with _simulator(base) if base else _mounted_clients(ws) as rows:
        yield notes
    notes.extend(request_notes(expected, rows))
