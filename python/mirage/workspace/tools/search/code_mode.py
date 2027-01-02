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

import copy
from collections.abc import Mapping

from mirage.runtime.errors import FunctionError
from mirage.types import JsonValue
from mirage.workspace.tools.constants import SEARCH_LIMIT
from mirage.workspace.tools.declarations import declaration
from mirage.workspace.tools.search.query import checked, rank
from mirage.workspace.tools.search.types import Operation

SEARCH_DESCRIPTION = """Search by source, operation or parameter with
`const matches = await tools.tool_search({ query: "linear create issue", limit: 8 })`.
Choose a match from `matches.tools`. Read its TypeScript declaration
in `match.description`. Use the exact name in `await tools[match.name](args)`
with one plain JSON object.

exec tool declaration:
```ts
declare const tools: { tool_search(args: {
  // Maximum number of tools to return. Defaults to 8.
  limit?: number;
  // Search query for deferred tools.
  query: string;
}): Promise<{ tools: Array<{ description: string; name: string; }>; }>; };
```"""


def _entry(fn: Operation) -> dict[str, JsonValue]:
    return {"name": fn.name, "description": declaration(fn)}


def catalog(functions: Mapping[str, Operation]) -> list[JsonValue]:
    """The complete set of callable entries in a Codex JavaScript program.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
    """
    entries: list[JsonValue] = [
        _entry(functions[k]) for k in sorted(functions)
    ]
    entries.append({"name": "tool_search", "description": SEARCH_DESCRIPTION})
    return entries


def _ranked(
    functions: Mapping[str, Operation], arguments: Mapping[str, JsonValue]
) -> list[Operation]:
    if arguments.keys() - {"query", "limit"}:
        raise FunctionError("tool_search", "tool_search: unexpected argument")
    try:
        query, limit = checked(
            arguments.get("query"), arguments.get("limit", SEARCH_LIMIT)
        )
    except ValueError as error:
        raise FunctionError("tool_search", f"tool_search: {error}") from None
    return rank(functions, query, limit)


def search(
    functions: Mapping[str, Operation], arguments: Mapping[str, JsonValue]
) -> JsonValue:
    """Find tools for a Codex JavaScript program, each answered as the
    declaration ALL_TOOLS gives it.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
        arguments (Mapping[str, JsonValue]): search query and optional limit.
    """
    return {"tools": [_entry(fn) for fn in _ranked(functions, arguments)]}


def _definition(fn: Operation, *, detach: bool = True) -> dict[str, JsonValue]:
    definition = fn.definition
    if definition is not None:
        known = dict(definition)
        if fn.result_schema is not None:
            known["outputSchema"] = dict(fn.result_schema)
        entry = copy.deepcopy(known) if detach else known
        if entry.get("description") is None:
            entry["description"] = fn.description
        return entry
    return {
        "name": fn.name,
        "description": fn.description,
        "inputSchema": copy.deepcopy(dict(fn.input_schema))
        if detach
        else dict(fn.input_schema),
    }


def definitions(
    functions: Mapping[str, Operation], arguments: Mapping[str, JsonValue]
) -> JsonValue:
    """Find tools for a program, each answered as its MCP definition.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
        arguments (Mapping[str, JsonValue]): search query and optional limit.
    """
    return {"tools": [_definition(fn) for fn in _ranked(functions, arguments)]}


def listing(
    functions: Mapping[str, Operation], *, detach: bool = True
) -> list[JsonValue]:
    """Every tool a Codex Python program can call, each as the MCP
    definition its ``tool_search`` hit gives, for ``ALL_TOOLS``.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
        detach (bool): copy nested schemas unless the guest will do that on lookup.
    """
    return [
        _definition(functions[k], detach=detach) for k in sorted(functions)
    ]
