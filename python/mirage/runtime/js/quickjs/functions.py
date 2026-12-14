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
from collections.abc import Mapping, Sequence
from importlib.resources import files

from mirage.runtime.errors import FunctionError
from mirage.runtime.types import CodeMode, FunctionCall
from mirage.runtime.wasm.constants import HOST_FD
from mirage.types import JsonValue

# The `tools` object a program calls its functions on, as a function that
# takes the host descriptor, the functions' names and the code mode. The
# TypeScript build embeds this file too.
FUNCTIONS_SHIM = (
    (files("mirage.runtime.js.quickjs") / "functions.js")
    .read_bytes()
    .decode("utf-8")
)


def functions_preamble(names: Sequence[str], mode: CodeMode) -> str:
    """The source that gives a program its functions before it runs.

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
    return json.dumps(said, ensure_ascii=False).encode()


async def answer(
    functions: Mapping[str, FunctionCall], request: bytes
) -> bytes:
    """Answer one call a program wrote to its host descriptor: the JSON
    line ``[name, arguments]`` in, and out ``{"value": ...}``, or
    ``{"error": {"name": ..., "message": ...}}`` for the program to
    throw. A function of an MCP server fails as ``McpToolError``, the
    name Claude Code throws it by.

    Args:
        functions (Mapping[str, FunctionCall]): the functions the program
            may call, by name.
        request (bytes): the line the program wrote.
    """
    try:
        name, given = json.loads(request)
    except (ValueError, TypeError):
        return _failed("TypeError", "a call is a name and one object")
    call = functions.get(name) if isinstance(name, str) else None
    if call is None:
        return _failed("ReferenceError", f"{name} is not defined")
    if not isinstance(given, dict):
        return _failed("TypeError", f"{name} takes one object of arguments")
    try:
        value = await call(given)
    except FunctionError as error:
        kind = "McpToolError" if error.tool.startswith("mcp__") else "Error"
        return _failed(kind, str(error))
    return json.dumps({"value": value}, ensure_ascii=False).encode()
