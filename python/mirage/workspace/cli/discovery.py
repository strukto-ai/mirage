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

import math
import re
from collections import Counter
from collections.abc import Mapping

from mirage.runtime.errors import FunctionError
from mirage.types import JsonValue
from mirage.workspace.cli.declarations import Operation, declaration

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


def _terms(text: str) -> list[str]:
    return re.findall(r"\w+", text.lower())


def _schema_terms(
    schema: Mapping[str, JsonValue], depth: int = 0
) -> list[str]:
    if depth > 16:
        return []
    note = schema.get("description")
    terms = _terms(note) if isinstance(note, str) else []
    props = schema.get("properties")
    if isinstance(props, dict):
        for key, value in props.items():
            terms.extend(_terms(key))
            if isinstance(value, dict):
                terms.extend(_schema_terms(value, depth + 1))
    items = schema.get("items")
    if isinstance(items, dict):
        terms.extend(_schema_terms(items, depth + 1))
    return terms


def _document_terms(fn: Operation) -> Counter[str]:
    name = fn.name.removeprefix("mcp__")
    terms = _terms(name.replace("__", " ") + " " + name.replace("_", " "))
    terms.extend(_terms(fn.description))
    terms.extend(_schema_terms(fn.input_schema))
    return Counter(terms)


def _rank(functions: Mapping[str, Operation], query: str) -> list[Operation]:
    """Rank session-visible tools with BM25, resolving exact names first."""
    if query in functions:
        return [functions[query]]
    terms = dict.fromkeys(_terms(query))
    if not terms or not functions:
        return []
    docs = {key: _document_terms(fn) for key, fn in functions.items()}
    average = sum(sum(doc.values()) for doc in docs.values()) / len(docs) or 1
    weights = {
        term: math.log(
            (len(docs) + 1) / (sum(term in doc for doc in docs.values()) + 0.5)
        )
        for term in terms
    }
    scores = {}
    for key, doc in docs.items():
        length = 1.2 * (0.25 + 0.75 * sum(doc.values()) / average)
        score = sum(
            weights[t] * doc[t] / (doc[t] + length) for t in terms if t in doc
        )
        if score:
            scores[key] = score
    return [
        functions[k] for k in sorted(scores, key=lambda k: (-scores[k], k))
    ]


def search(
    functions: Mapping[str, Operation], arguments: Mapping[str, JsonValue]
) -> JsonValue:
    """Find deferred tools using the same declarations as ALL_TOOLS.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
        arguments (Mapping[str, JsonValue]): search query and optional limit.
    """
    query = arguments.get("query")
    limit = arguments.get("limit", 8)
    if arguments.keys() - {"query", "limit"}:
        raise FunctionError("tool_search", "unexpected argument")
    if not isinstance(query, str) or not query.strip():
        raise FunctionError("tool_search", "query must not be empty")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit <= 0:
        raise FunctionError("tool_search", "limit must be greater than zero")
    hits = _rank(functions, query.strip())
    return {"tools": [_entry(fn) for fn in hits[:limit]]}
