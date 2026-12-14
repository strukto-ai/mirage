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
import logging
from collections.abc import Mapping, Sequence
from importlib.resources import files

from mirage.core.render.json import ecma_json_text
from mirage.runtime.errors import FunctionError
from mirage.runtime.stored import StoredValues
from mirage.runtime.types import CodeMode, FunctionCall
from mirage.runtime.wasm.constants import HOST_FD
from mirage.types import JsonValue

logger = logging.getLogger(__name__)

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


async def answer(
    functions: Mapping[str, FunctionCall],
    stored: StoredValues,
    request: bytes,
) -> bytes:
    """Answer one request a program wrote to its host descriptor, a JSON
    line: ``["call", name, arguments]`` calls a function,
    ``["store", key, value]`` keeps a value and ``["load", key]`` reads
    one. Out comes ``{"value": ...}`` (``{}`` for a key nothing is stored
    under), or ``{"error": {"name": ..., "message": ...}}`` for the
    program to throw, named as JavaScript names it: a function fails as
    ``McpToolError``, the name Claude Code throws an MCP tool's failure
    by, and a value past the room the stored values have as
    ``RangeError``.

    Args:
        functions (Mapping[str, FunctionCall]): the functions the program
            may call, by name.
        stored (StoredValues): what the session's programs keep.
        request (bytes): the line the program wrote.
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
    if kind == "store" and len(rest) == 2:
        try:
            stored.store(rest[0], rest[1])
        except TypeError as error:
            return _failed("TypeError", str(error))
        except ValueError as error:
            return _failed("RangeError", str(error))
        return b"{}"
    if kind == "load" and len(rest) == 1 and isinstance(rest[0], str):
        if not stored.has(rest[0]):
            return b"{}"
        return _valued(stored.load(rest[0]))
    if kind != "call" or len(rest) != 2:
        return _failed("TypeError", "a call is a name and one object")
    name, given = rest
    call = functions.get(name) if isinstance(name, str) else None
    if call is None:
        return _failed("ReferenceError", f"{name} is not defined")
    if not isinstance(given, dict):
        return _failed("TypeError", f"{name} takes one object of arguments")
    try:
        value = await call(given)
    except FunctionError as error:
        return _failed("McpToolError", str(error))
    return _valued(value)


def _valued(value: JsonValue) -> bytes:
    return ecma_json_text({"value": value}).encode()
