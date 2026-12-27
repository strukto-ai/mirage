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

import asyncio
from collections.abc import Sequence

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer
from opentelemetry import propagate, trace
from opentelemetry.context import Context
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage import RAMVFS, MountMode, Tool, Workspace
from mirage.runtime.python.monty import MontyRuntime

PROGRAM = """
from pathlib import Path

matches = await tool_search(query="price")
assert matches["tools"]
total = 0
for item in ["pen", "book"]:
    result = await mcp__price__price(args=[item])
    total += int(result["content"][0]["text"])
Path("/data/total.txt").write_text(str(total))
print(total)
"""


async def price(request: web.Request) -> web.Response:
    """The downstream service receives only the context sent over HTTP."""
    parent = propagate.extract(request.headers, context=Context())
    tracer = trace.get_tracer("catalog")
    with tracer.start_as_current_span(
        "catalog.lookup", context=parent, kind=trace.SpanKind.SERVER
    ):
        amount = {"pen": 3, "book": 12}[request.match_info["item"]]
        return web.Response(text=str(amount))


class Price(Tool):
    """The host owns the HTTP client. Monty can only call the tool."""

    description = "Look up an item's price"
    write = False

    def __init__(self, client: ClientSession) -> None:
        super().__init__(interfaces={"code_mode": True})
        self.client = client

    async def execute(self, item: str) -> str:
        if item not in {"pen", "book"}:
            raise ValueError("Unknown item")
        tool_span = trace.get_current_span()
        tool_span.set_attribute("catalog.operation", "price")
        tracer = trace.get_tracer("storefront")
        with tracer.start_as_current_span(
            "GET /prices/{item}", kind=trace.SpanKind.CLIENT
        ):
            headers: dict[str, str] = {}
            propagate.inject(headers)
            async with self.client.get(
                f"/prices/{item}", headers=headers
            ) as response:
                response.raise_for_status()
                return await response.text()


async def agent_turn(client: ClientSession) -> str:
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        await ws.add_tools({"price": Price(client)})
        tracer = trace.get_tracer("storefront")
        with tracer.start_as_current_span("agent.turn") as turn:
            result = await ws.tools.code_execute("monty", PROGRAM)
            assert not result.is_error and result.text == "15\n"
            assert trace.get_current_span() is turn
            check = await ws.shell("cat /data/total.txt")
            assert check.stdout == b"15"
            return result.text.strip()
    finally:
        await ws.close()


def show_trace(spans: Sequence[ReadableSpan]) -> None:
    """Walk the actual parent IDs and verify both HTTP round trips."""
    [root] = [s for s in spans if s.name == "agent.turn"]
    assert root.context is not None
    trace_id = root.context.trace_id
    by_id = {
        s.context.span_id: s
        for s in spans
        if s.context and s.context.trace_id == trace_id
    }
    print(f"Trace {trace_id:032x}")

    def visit(span: ReadableSpan, depth: int) -> None:
        assert span.context is not None
        attrs = span.attributes or {}
        detail = attrs.get("mirage.tool.name") or attrs.get("mirage.runtime")
        label = span.name + (f"  {detail}" if detail else "")
        inputs = attrs.get("mirage.tool.input_count")
        if isinstance(inputs, int):
            label += f"  (arguments {inputs})"
        kind = attrs.get("mirage.tool.output_kind")
        if kind:
            size = attrs.get("mirage.tool.output_bytes")
            length = f", {size} bytes" if isinstance(size, int) else ""
            label += f"  (output {kind}{length})"
        calls = attrs.get("mirage.vfs.calls")
        if isinstance(calls, int):
            label += f"  (file calls {calls})"
        print(f"{span.context.span_id:016x}  " + "  " * depth + label)
        for child in by_id.values():
            if child.parent and child.parent.span_id == span.context.span_id:
                visit(child, depth + 1)

    visit(root, 0)
    lookups = [s for s in spans if s.name == "catalog.lookup"]
    assert len(lookups) == 2
    for lookup in lookups:
        assert lookup.parent and lookup.parent.is_remote
        assert lookup.parent.trace_id == trace_id
        client = by_id[lookup.parent.span_id]
        assert client.kind == trace.SpanKind.CLIENT and client.parent
        tool = by_id[client.parent.span_id]
        assert tool.name == "tool.call" and tool.attributes
        assert tool.attributes["catalog.operation"] == "price"
        assert tool.attributes["mirage.tool.input_count"] == 1
        assert tool.attributes["mirage.tool.output_kind"] == "object"


async def run_turn() -> str:
    app = web.Application()
    app.router.add_get("/prices/{item}", price)
    async with TestServer(app) as service:
        async with ClientSession(base_url=service.make_url("/")) as client:
            return await agent_turn(client)


def main() -> None:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(BatchSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    try:
        with asyncio.Runner() as runner:
            total = runner.run(run_turn())
        if not provider.force_flush():
            raise TimeoutError("The last batch of spans did not flush")
        print(f"Total {total}")
        show_trace(
            sorted(
                exporter.get_finished_spans(), key=lambda s: s.start_time or 0
            )
        )
    finally:
        provider.shutdown()


if __name__ == "__main__":
    main()
