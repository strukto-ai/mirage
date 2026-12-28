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

import functools
import logging
import os
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from typing import Literal

from opentelemetry import context, metrics, trace

from mirage.observe.constants import TRACER_NAME
from mirage.utils.clock import Clock

logger = logging.getLogger(__name__)
_private_scope = ContextVar("mirage_private_operation", default=False)


def private_operation() -> bool:
    """Whether a nested line may contain generated code or tool arguments."""
    return _private_scope.get()


def fail_operation(span: trace.Span) -> None:
    """Mark a failed operation without quoting input or exception text.

    Args:
        span (trace.Span): the operation's own span.
    """
    span.set_attribute("mirage.operation.failed", True)
    span.set_status(trace.StatusCode.ERROR)


@contextmanager
def operation_span(
    name: str, attributes: Mapping[str, str | int | bool]
) -> Iterator[trace.Span]:
    """Parent an operation's work and record its outcome without its payload.

    Args:
        name (str): the fixed operation name.
        attributes (Mapping[str, str | int | bool]): safe metadata only.
    """
    span = trace.get_tracer(TRACER_NAME).start_span(
        name, attributes=attributes
    )
    token = context.attach(trace.set_span_in_context(span))
    private = name == "code.execute" or (
        name == "tool.call" and attributes.get("mirage.tool.name") != "shell"
    )
    guard = _private_scope.set(True) if private else None
    try:
        yield span
    except BaseException:
        fail_operation(span)
        raise
    finally:
        if guard is not None:
            _private_scope.reset(guard)
        context.detach(token)
        span.end()


@functools.cache
def _instruments() -> tuple[metrics.Counter, metrics.Histogram]:
    """Create the instruments on first use, through the API's meter provider."""
    meter = metrics.get_meter(TRACER_NAME)
    return (
        meter.create_counter("mirage.operation.count", unit="{operation}"),
        meter.create_histogram(
            "mirage.operation.duration",
            unit="s",
            # The default bounds group all positive subsecond calls together.
            explicit_bucket_boundaries_advisory=(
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
            ),
        ),
    )


def _metric_failure() -> None:
    # A broken host log handler cannot report its own failure. Keep the
    # caller's result or exception even when the diagnostic itself fails.
    with suppress(Exception):
        logger.debug("Could not record tool metrics")


@contextmanager
def tool_span(
    clock: Clock,
    name: Literal["tool.call", "code.execute"],
    attributes: Mapping[str, str | int | bool],
) -> Iterator[tuple[trace.Span, Callable[[], None]]]:
    """Trace a call and optionally measure it even without a recording span.

    Args:
        clock (Clock): the workspace clock for recording durations.
        name (str): the fixed operation name.
        attributes (Mapping[str, str | int | bool]): trace metadata only.

    Yields:
        The span and a callback for errors returned as normal results.
    """
    with operation_span(name, attributes) as span:
        started = None
        try:
            flag = os.getenv("MIRAGE_TOOL_METRICS", "").strip().lower()
            if (
                flag in ("1", "true")
                and name in ("tool.call", "code.execute")
                and not (
                    attributes.get("mirage.tool.kind") == "builtin"
                    and attributes.get("mirage.tool.name")
                    in (
                        "code_wait",
                        "tool_search",
                        "tools_list",
                        "tools_search",
                    )
                )
            ):
                started = clock.monotonic()
        except Exception:
            _metric_failure()
        if started is None:
            yield span, functools.partial(fail_operation, span)
            return

        failed = False

        def fail() -> None:
            nonlocal failed
            failed = True
            fail_operation(span)

        try:
            yield span, fail
        except BaseException:
            failed = True
            raise
        finally:
            # A nested call has its own result. Never attach span attributes,
            # tool names or exception text to a metric.
            labels = {
                "operation": name,
                "outcome": "error" if failed else "success",
            }
            try:
                elapsed = clock.monotonic() - started
                count, duration = _instruments()
                count.add(1, labels)
                duration.record(elapsed, labels)
            except Exception:
                _metric_failure()
