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
import logging
from unittest.mock import Mock

import pytest
from opentelemetry import metrics, trace
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader

from mirage import MountMode, Session, Workspace
from mirage.observe import trace as tracing
from mirage.runtime.python.monty import MontyRuntime
from mirage.tools.base import Tool
from mirage.utils.clock import ManualClock
from mirage.vfs.ram import RAMVFS
from mirage.workspace.agent.operations import operation_result
from mirage.workspace.tools.functions import tool_attributes
from tests.fixtures.mcp_server import served_mcp


@pytest.fixture
def reader(monkeypatch):
    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], shutdown_on_exit=False)
    monkeypatch.setenv("MIRAGE_TOOL_METRICS", " True ")
    monkeypatch.setattr(metrics, "get_meter", provider.get_meter)
    monkeypatch.setattr(
        trace, "get_tracer", trace.NoOpTracerProvider().get_tracer
    )
    tracing._instruments.cache_clear()
    try:
        yield reader
    finally:
        tracing._instruments.cache_clear()
        provider.shutdown()


def _labels(point):
    assert set(point.attributes) == {"operation", "outcome"}
    return point.attributes["operation"], point.attributes["outcome"]


def _measurements(reader):
    data = reader.get_metrics_data()
    (resource,) = data.resource_metrics
    (scope,) = resource.scope_metrics
    assert "private-" not in scope.to_json()
    assert scope.scope.name == "mirage.observe"
    by_name = {metric.name: metric for metric in scope.metrics}
    assert set(by_name) == {
        "mirage.operation.count",
        "mirage.operation.duration",
    }
    count = by_name["mirage.operation.count"]
    duration = by_name["mirage.operation.duration"]
    assert count.unit == "{operation}"
    assert duration.unit == "s"

    totals = {_labels(p): p.value for p in count.data.data_points}
    durations = {_labels(p): p for p in duration.data.data_points}
    assert totals == {key: p.count for key, p in durations.items()}
    return totals, durations


@pytest.mark.asyncio
async def test_completed_calls_and_nested_failures_without_recording_spans(
    reader,
):
    async with served_mcp() as mcp:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            await ws.tools.list()
            await ws.tools.search("private-query")
            assert (await ws.tools.code_wait("private-id")).is_error
            assert not (
                await ws.tools.write("/private-path", "private-text")
            ).is_error
            assert (await ws.tools.read("/private-missing")).is_error
            # An MCP failure returned as data does not fail its caller.
            result = await ws.tools.code_execute(
                "monty", "await mcp__fruit__fail_always()"
            )
            assert not result.is_error
            assert (await ws.tools.code_execute("monty", "1 / 0")).is_error
        finally:
            await ws.close()
    totals, _ = _measurements(reader)
    assert totals == {
        ("tool.call", "success"): 1,
        ("tool.call", "error"): 2,
        ("code.execute", "success"): 1,
        ("code.execute", "error"): 1,
    }


@pytest.mark.asyncio
async def test_code_counts_its_first_response_even_if_the_cell_fails_later(
    reader,
):
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        for key in ("yield_time_ms", "max_output_tokens"):
            rejected = await ws.tools.call(
                "code_execute", {"code": "1", key: None}
            )
            assert rejected.is_error and key in rejected.text
        for name in ("write", "edit"):
            assert (await ws.tools.call(name, {})).is_error
        assert reader.get_metrics_data() is None

        first = await ws.tools.code_execute("monty", "yield_control()\n1 / 0")
        assert first.cell_id and not first.is_error
        totals, _ = _measurements(reader)
        assert totals == {("code.execute", "success"): 1}
        final = await ws.tools.code_wait(first.cell_id)
        assert final.is_error and "Script failed" in final.text
        after_wait, _ = _measurements(reader)
        assert after_wait == totals
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_and_nested_tool_use_the_workspace_clock(reader):
    clock = ManualClock()

    class Tick(Tool):
        write = False

        async def execute(self, *args: str) -> str:
            clock.advance(0.125)
            return "ok"

    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        clock=clock,
    )
    try:
        await ws.add_tools({"tick": Tick(interfaces={"mcp": True})})
        result = await ws.tools.code_execute(
            "monty", "await mcp__tick__tick(args=[])"
        )
        assert not result.is_error
    finally:
        await ws.close()
    totals, durations = _measurements(reader)
    assert totals == {
        ("tool.call", "success"): 1,
        ("code.execute", "success"): 1,
    }
    for point in durations.values():
        assert point.sum == 0.125
        assert tuple(point.explicit_bounds) == (
            0.001,
            0.005,
            0.01,
            0.025,
            0.05,
            0.1,
            0.25,
            0.5,
            1,
            2.5,
            5,
            10,
            30,
            60,
        )
        assert point.bucket_counts[6] == 1  # (0.1, 0.25] seconds


def test_unknown_operations_and_builtin_discovery_skip_metrics(
    reader, monkeypatch
):
    monkeypatch.setenv("MIRAGE_TOOL_METRICS", "1")
    clock = ManualClock()
    with tracing.tool_span(clock, "private-operation", {}):
        pass
    for name in ("code_wait", "tool_search", "tools_list", "tools_search"):
        with tracing.tool_span(
            clock, "tool.call", tool_attributes(name, "private-id")
        ):
            pass
    attrs = {"mirage.tool.kind": "mcp", "mirage.tool.name": "code_wait"}
    with tracing.tool_span(clock, "tool.call", attrs) as (span, _):
        assert not span.is_recording()
        clock.advance(0.125)
    totals, durations = _measurements(reader)
    assert totals == {("tool.call", "success"): 1}
    assert durations["tool.call", "success"].sum == 0.125


@pytest.mark.parametrize("setting", [None, "0", "yes"])
def test_disabled_skips_clock_and_meter(setting, monkeypatch):
    if setting is None:
        monkeypatch.delenv("MIRAGE_TOOL_METRICS", raising=False)
    else:
        monkeypatch.setenv("MIRAGE_TOOL_METRICS", setting)
    clock, instruments = Mock(spec=ManualClock), Mock()
    monkeypatch.setattr(tracing, "_instruments", instruments)
    with tracing.tool_span(clock, "tool.call", {}) as (_, fail):
        fail()
    clock.monotonic.assert_not_called()
    instruments.assert_not_called()


@pytest.mark.asyncio
async def test_cancellation_is_counted_and_propagated(reader):
    entered = asyncio.Event()

    async def blocked():
        entered.set()
        await asyncio.Future()

    task = asyncio.create_task(
        operation_result(ManualClock(), "tool.call", {}, blocked)
    )
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    totals, _ = _measurements(reader)
    assert totals == {("tool.call", "error"): 1}


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["start", "finish", "meter"])
async def test_broken_metrics_and_debug_sink_keep_the_yielded_cell(
    fault, monkeypatch
):
    monkeypatch.setenv("MIRAGE_TOOL_METRICS", "1")
    # Fail just the metrics clock, leaving Monty's execution clock intact.
    clock = Mock(spec=ManualClock)
    error = RuntimeError("private-clock")
    clock.monotonic.side_effect = {
        "start": [error],
        "finish": [0, error],
        "meter": [0, 1],
    }[fault]
    monkeypatch.setattr(Session, "_record_clock", property(lambda _: clock))
    meter = Mock(side_effect=RuntimeError("private-meter"))
    debug = Mock(side_effect=RuntimeError("private-sink"))
    monkeypatch.setattr(tracing, "_instruments", meter)
    monkeypatch.setattr(tracing.logger, "debug", debug)
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        first = await ws.tools.code_execute(
            "monty", "yield_control()\nprint('done')"
        )
        assert first.cell_id and not first.is_error
        final = await ws.tools.code_wait(first.cell_id)
        assert not final.is_error and final.text.endswith("done\n")
    finally:
        await ws.close()
    assert clock.monotonic.call_count == (1 if fault == "start" else 2)
    assert meter.call_count == (1 if fault == "meter" else 0)
    debug.assert_called_once_with("Could not record tool metrics")


@pytest.mark.parametrize(
    "error", [ValueError("private-input"), asyncio.CancelledError()]
)
def test_clock_failure_at_exit_preserves_the_original_exception(
    error, monkeypatch
):
    monkeypatch.setenv("MIRAGE_TOOL_METRICS", "1")
    clock = Mock(spec=ManualClock)
    clock.monotonic.side_effect = [0, RuntimeError("private-clock")]
    debug = Mock(side_effect=RuntimeError("private-sink"))
    monkeypatch.setattr(tracing.logger, "debug", debug)
    with pytest.raises(type(error)) as caught:
        with tracing.tool_span(clock, "tool.call", {}):
            raise error
    assert caught.value is error
    assert not tracing.private_operation()
    debug.assert_called_once_with("Could not record tool metrics")


def test_broken_provider_cannot_replace_errors_or_leak_content(
    monkeypatch, caplog
):
    monkeypatch.setenv("MIRAGE_TOOL_METRICS", "1")
    monkeypatch.setattr(
        tracing, "_instruments", Mock(side_effect=RuntimeError("private-key"))
    )
    clock = ManualClock()
    with caplog.at_level(logging.DEBUG, logger=tracing.__name__):
        with tracing.tool_span(clock, "tool.call", {}):
            pass
        with pytest.raises(ValueError, match="private-input"):
            with tracing.tool_span(clock, "code.execute", {}):
                raise ValueError("private-input")
    assert not tracing.private_operation()
    assert "private-" not in caplog.text
    assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
        (logging.DEBUG, "Could not record tool metrics")
    ] * 2
