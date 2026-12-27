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
import json
import logging
from collections.abc import Callable, Mapping, Sequence
from importlib.resources import files
from typing import TypeAlias

from mirage.core.render.json import ecma_json_text
from mirage.runtime.errors import FunctionError
from mirage.runtime.stored import StoredValues
from mirage.runtime.types import (
    CallBudget,
    CodeControl,
    CodeMode,
    FunctionCall,
    OutputFn,
)
from mirage.runtime.wasm.constants import HOST_FD
from mirage.types import JsonValue

logger = logging.getLogger(__name__)

CALL_LIMIT = 32
Reply: TypeAlias = dict[str, JsonValue]

# The code mode globals a program gets, the `tools` object it calls its
# functions on, the mode's output helpers and `store` and `load`, as a
# function that takes the host descriptor, the functions' names and the
# code mode. The TypeScript build embeds this file too.
FUNCTIONS_SHIM = (
    (files("mirage.runtime.js.quickjs") / "functions.js")
    .read_bytes()
    .decode("utf-8")
)


def functions_preamble(names: Sequence[str], mode: CodeMode) -> str:
    """The source that gives a program its code mode globals before it
    runs, with or without functions.

    Args:
        names (Sequence[str]): the functions' names.
        mode (CodeMode): whose code mode they answer as: Claude Code's
            also makes each a global, and each has its own way to print.
    """
    return (
        f"std.evalScript({json.dumps(FUNCTIONS_SHIM)})"
        f"({HOST_FD}, {json.dumps(list(names))}, {json.dumps(mode)});"
    )


def _failed(name: str, message: str) -> bytes:
    said: JsonValue = {"error": {"name": name, "message": message}}
    return ecma_json_text(said).encode()


class FunctionCalls:
    """One QuickJS program's tool calls, delivered in completion order.

    The descriptor is synchronous. A call returns its id immediately so
    the guest can start more calls before asking for a completion.
    Completed calls share one byte budget until the guest takes them.
    Each reply includes its descriptor newline in the count. An
    over-budget call keeps only a sentinel for its RangeError.
    """

    def __init__(
        self,
        functions: Mapping[str, FunctionCall],
        stored: StoredValues,
        catalog: Callable[[], JsonValue] | None = None,
        room: int | None = None,
        budget: CallBudget | None = None,
        control: CodeControl | None = None,
    ) -> None:
        self._functions = functions
        self._stored = stored
        self._catalog = catalog
        self._room = room
        self._budget = budget
        self._control = control
        self._written = 0
        self._held = 0
        self._pending: dict[int, asyncio.Task[bytes | None]] = {}
        self._ready: asyncio.Queue[int] = asyncio.Queue()
        self._serial = 0

    def track(self, sink: OutputFn) -> OutputFn:
        if self._control is None:
            return sink

        async def counted(data: bytes) -> None:
            await sink(data)
            self._written += len(data)

        return counted

    async def close(self) -> None:
        """Stop and drain calls left behind by exit, cancellation or a trap."""
        for task in self._pending.values():
            task.cancel()
        await asyncio.gather(*self._pending.values(), return_exceptions=True)
        self._pending.clear()
        self._ready = asyncio.Queue()
        self._held = 0

    async def answer(self, request: bytes) -> bytes:
        """Answer one JSON line. Catalog, store and load stay synchronous.

        Args:
            request (bytes): the line written to the host descriptor.
        """
        try:
            asked = json.loads(request)
        except ValueError as error:
            logger.debug(
                "a program wrote its host a line that is no JSON: %s", error
            )
            asked = None
        if not isinstance(asked, list) or not asked:
            return _failed("TypeError", "a request is a JSON list")
        kind, *rest = asked
        if kind == "yield" and not rest:
            if self._control:
                self._control("yield", str(self._written))
            return b"{}"
        if kind == "notify" and len(rest) == 1 and isinstance(rest[0], str):
            if not rest[0].strip():
                return _failed("TypeError", "notify expects non-empty text")
            if self._control and self._control("notify", rest[0]):
                return b'{"print":true}'
            return b"{}"
        if kind == "catalog" and not rest:
            return _valued(
                self._catalog() if self._catalog is not None else []
            )
        if kind == "store" and len(rest) == 2:
            try:
                self._stored.store(rest[0], rest[1])
            except TypeError as error:
                return _failed("TypeError", str(error))
            except ValueError as error:
                return _failed("RangeError", str(error))
            return b"{}"
        if kind == "load" and len(rest) == 1 and isinstance(rest[0], str):
            if not self._stored.has(rest[0]):
                return b"{}"
            return _valued(self._stored.load(rest[0]))
        if kind == "next" and not rest:
            return await self._next()
        if kind != "call" or len(rest) != 2:
            return _failed("TypeError", "a call is a name and one object")
        name, given = rest
        call = self._functions.get(name) if isinstance(name, str) else None
        if call is None:
            return _failed("ReferenceError", f"{name} is not defined")
        if not isinstance(given, dict):
            return _failed(
                "TypeError", f"{name} takes one object of arguments"
            )
        if self._budget is not None:
            try:
                self._budget.admit(
                    name,
                    len(ecma_json_text(given).encode()),
                    len(self._pending),
                )
            except FunctionError as error:
                return _failed("RangeError", str(error))
        elif len(self._pending) >= CALL_LIMIT:
            return _failed("RangeError", "too many pending calls")
        self._serial += 1
        serial = self._serial
        task = asyncio.create_task(self._call(serial, name, call, given))
        self._pending[serial] = task
        task.add_done_callback(lambda _: self._ready.put_nowait(serial))
        return _valued(serial)

    async def _call(
        self,
        serial: int,
        name: str,
        call: FunctionCall,
        given: Mapping[str, JsonValue],
    ) -> bytes | None:
        try:
            value = (
                await self._budget.invoke(name, call, given)
                if self._budget is not None
                else await call(given)
            )
            reply: Reply = {"value": value}
        except FunctionError as error:
            reply = {"error": {"name": "McpToolError", "message": str(error)}}
        encoded = ecma_json_text([serial, reply]).encode()
        held = self._held + len(encoded) + 1
        if self._room is not None and held > self._room:
            return None
        self._held = held
        return encoded

    async def _next(self) -> bytes:
        if not self._pending:
            return b"null"
        # Return control regularly for guest timers and promise continuations.
        try:
            serial = await asyncio.wait_for(self._ready.get(), timeout=0.025)
        except TimeoutError:
            return b"null"
        encoded = self._pending.pop(serial).result()
        if encoded is None:
            error = {
                "name": "RangeError",
                "message": "pending tool replies exceed max_memory",
            }
            return ecma_json_text([serial, {"error": error}]).encode()
        self._held -= len(encoded) + 1
        return encoded


def _valued(value: JsonValue) -> bytes:
    return ecma_json_text({"value": value}).encode()
