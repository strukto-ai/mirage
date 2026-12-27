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

from collections.abc import Mapping
from typing import Never

from mirage.core.render.json import ecma_json_text
from mirage.runtime.errors import FunctionError
from mirage.runtime.types import CodeControl, FunctionCall
from mirage.types import JsonValue
from mirage.workspace.code_mode.config import CodeModeLimits


class ProgramBudget:
    """Account for accepted calls and returned UTF-8 JSON in one program."""

    def __init__(
        self, limits: CodeModeLimits, control: CodeControl | None
    ) -> None:
        self._limits = limits
        self._control = control
        self._reported: set[str] = set()
        self._calls = self._requests = self._responses = 0

    def _fail(
        self, name: str, code: str, limit: int, actual: int, action: str
    ) -> Never:
        message = f"{name}: {code} ({actual} > {limit}). {action}"
        if self._control is not None and code not in self._reported:
            self._reported.add(code)
            self._control("limit", message)
        raise FunctionError(name, message)

    def admit(self, name: str, size: int, pending: int) -> None:
        limits = self._limits
        if size > limits.max_request_bytes:
            self._fail(
                name,
                "REQUEST_BYTES_EXCEEDED",
                limits.max_request_bytes,
                size,
                "Call never started. Reduce the request size.",
            )
        if pending >= limits.max_concurrent_calls:
            self._fail(
                name,
                "CONCURRENT_CALLS_EXCEEDED",
                limits.max_concurrent_calls,
                pending + 1,
                "Call never started. Wait for outstanding calls before retrying it.",
            )
        if self._calls >= limits.max_calls:
            self._fail(
                name,
                "TOTAL_CALLS_EXCEEDED",
                limits.max_calls,
                self._calls + 1,
                "Call never started. Continue remaining work in a new execution.",
            )
        if self._requests + size > limits.max_total_request_bytes:
            self._fail(
                name,
                "TOTAL_REQUEST_BYTES_EXCEEDED",
                limits.max_total_request_bytes,
                self._requests + size,
                "Call never started. Reduce the request or continue "
                "in a new execution.",
            )
        self._calls += 1
        self._requests += size

    async def invoke(
        self, name: str, call: FunctionCall, given: Mapping[str, JsonValue]
    ) -> JsonValue:
        try:
            value = await call(given)
        except FunctionError as error:
            self.reply(name, len(ecma_json_text(str(error)).encode()))
            raise
        self.reply(name, len(ecma_json_text(value).encode()))
        return value

    def reply(self, name: str, size: int) -> None:
        limits = self._limits
        caution = (
            "Call ran but its response was withheld. "
            "Verify writes before retrying."
        )
        if size > limits.max_response_bytes:
            self._fail(
                name,
                "RESPONSE_BYTES_EXCEEDED",
                limits.max_response_bytes,
                size,
                caution,
            )
        if self._responses + size > limits.max_total_response_bytes:
            self._fail(
                name,
                "TOTAL_RESPONSE_BYTES_EXCEEDED",
                limits.max_total_response_bytes,
                self._responses + size,
                caution,
            )
        self._responses += size
