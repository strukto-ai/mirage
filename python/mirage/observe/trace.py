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

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar

from opentelemetry import context, trace

from mirage.observe.constants import TRACER_NAME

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
