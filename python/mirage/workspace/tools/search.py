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
import re
from collections.abc import Mapping

from mirage.rs.stream import open_stream
from mirage.runtime.errors import FunctionError
from mirage.types import JsonValue
from mirage.workspace.tools.constants import PREFIX, SEARCH_LIMIT
from mirage.workspace.tools.declarations import (
    Operation,
    declaration,
    identifier,
)

SEARCH_DESCRIPTION = """Use `await tools.tool_search({query: "..."})` to rank tools.
Inspect the TypeScript declaration before calling `tools[match.name](args)`.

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


def _part(text: str) -> list[str]:
    text = text.strip()
    return [text] if text else []


def _schema_parts(
    schema: Mapping[str, JsonValue], depth: int = 0
) -> list[str]:
    if depth > 16:
        return []
    note = schema.get("description")
    parts = _part(note) if isinstance(note, str) else []
    props = schema.get("properties")
    if isinstance(props, dict):
        for key, value in props.items():
            parts += _part(key)
            if isinstance(value, dict):
                parts += _schema_parts(value, depth + 1)
    items = schema.get("items")
    if isinstance(items, dict):
        parts += _schema_parts(items, depth + 1)
    branches = schema.get("anyOf")
    if isinstance(branches, list):
        for branch in branches:
            if isinstance(branch, dict):
                parts += _schema_parts(branch, depth + 1)
    return parts


def search_text(fn: Operation) -> str:
    """The text Codex's tool search ranks a tool by. An MCP server's tool
    reads as Codex reads an MCP tool: its qualified name, the name it is
    called by, the server's own name for it, its source, title and
    description and the names of its arguments. Any other tool reads as
    Codex reads a function: its name, the name with spaces for
    underscores, its description and each description and property name
    in its schema.

    Args:
        fn (Operation): the tool.
    """
    tool = fn.tool
    if tool is None:
        return " ".join(
            [
                *_part(fn.name),
                *_part(fn.name.replace("_", " ")),
                *_part(fn.description),
                *_schema_parts(fn.input_schema),
            ]
        )
    source = fn.source_name or (fn.words[0] if fn.words else "")
    title = (tool.definition or {}).get("title")
    props = tool.input_schema.get("properties")
    return " ".join(
        [
            identifier(PREFIX, source, tool.name),
            fn.name,
            tool.name,
            source,
            *(_part(title) if isinstance(title, str) else []),
            *_part(tool.description),
            *(sorted(props) if isinstance(props, dict) else []),
        ]
    )


def _well_formed(text: str) -> str:
    return re.sub("[\ud800-\udfff]", "�", text)


def rank(functions: Mapping[str, Operation], query: str) -> list[str]:
    """The keys of the tools whose search text holds a word of the query,
    best first, as Codex's tool search ranks them: BM25 over each
    ``search_text``, its words lower-cased, split at Unicode word
    boundaries, stemmed in English and common words skipped. Equal
    scores keep key order.

    Args:
        functions (Mapping[str, Operation]): tools by key.
        query (str): the trimmed query.
    """
    keys = sorted(functions)
    stream = open_stream(
        "tool_search",
        {
            "documents": [
                _well_formed(search_text(functions[key])) for key in keys
            ],
            "query": _well_formed(query),
        },
    )
    return [keys[index] for index in json.loads(stream.finish())]


def checked(query: JsonValue, limit: JsonValue) -> tuple[str, int]:
    """The query, trimmed, and the limit every tool search takes: a query
    of 1 to 256 characters and a whole limit from 1 to 100.

    Args:
        query (JsonValue): the text to find.
        limit (JsonValue): the most matches to answer.

    Raises:
        ValueError: either is out of its range.
    """
    if not isinstance(query, str) or not query.strip() or len(query) > 256:
        raise ValueError("query must contain 1 to 256 characters")
    if (
        isinstance(limit, bool)
        or not isinstance(limit, int)
        or not 1 <= limit <= 100
    ):
        raise ValueError("limit must be an integer from 1 to 100")
    return query.strip(), limit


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
    return [functions[key] for key in rank(functions, query)[:limit]]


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


def definitions(
    functions: Mapping[str, Operation], arguments: Mapping[str, JsonValue]
) -> JsonValue:
    """Find tools for a program, each answered as its MCP definition.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
        arguments (Mapping[str, JsonValue]): search query and optional limit.
    """
    return {
        "tools": [
            dict(fn.definition)
            if fn.definition is not None
            else {
                "name": fn.name,
                "description": fn.description,
                "inputSchema": dict(fn.input_schema),
            }
            for fn in _ranked(functions, arguments)
        ]
    }
