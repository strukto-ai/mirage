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
from mirage.workspace.tools.constants import SEARCH_LIMIT
from mirage.workspace.tools.declarations import Operation, declaration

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


def _stem(word: str) -> str:
    """A word's plural folded to its singular, by Harman's S-stemmer, so
    a search for ``item`` finds ``list_items``: ``ies`` to ``y``, ``es``
    to ``e`` and a final ``s`` dropped, each where its rule allows.

    Args:
        word (str): one lowercase word.
    """
    if len(word) <= 3:
        return word
    if word.endswith("ies") and not word.endswith(("eies", "aies")):
        return word[:-3] + "y"
    if word.endswith("es") and not word.endswith(("aes", "ees", "oes")):
        return word[:-1]
    if word.endswith("s") and not word.endswith(("us", "ss")):
        return word[:-1]
    return word


def _terms(text: str) -> list[str]:
    """Each word of ``text``, lower-cased and stemmed, and after a word
    that camelCase or an acronym joins, its parts, split as a command
    name splits them: ``listObservations`` reads ``listobservations
    list observations``, and ``OAuth`` still matches ``oauth``.

    Args:
        text (str): a name, description or query.
    """
    found: list[str] = []
    for word in re.findall(r"\w+", text):
        split = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", word)
        split = re.sub(r"(?<=[A-Z])(?=[A-Z][a-z]{2})", " ", split)
        parts = split.lower().split()
        found.append(_stem(word.lower()))
        if len(parts) > 1:
            found += [_stem(part) for part in parts]
    return found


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
    branches = schema.get("anyOf")
    if isinstance(branches, list):
        for branch in branches:
            if isinstance(branch, dict):
                terms.extend(_schema_terms(branch, depth + 1))
    return terms


def _document_terms(fn: Operation) -> Counter[str]:
    name = fn.name.removeprefix("mcp__")
    terms = _terms(name.replace("__", " ") + " " + name.replace("_", " "))
    source = _terms(fn.words[0]) if fn.words else []
    if not set(source) <= set(terms):
        terms.extend(source)
    terms.extend(_terms(fn.description))
    terms.extend(_schema_terms(fn.input_schema))
    return Counter(terms)


def rank(functions: Mapping[str, Operation], query: str) -> list[Operation]:
    """Rank session-visible tools with BM25 over the text Codex's tool
    search reads (each name, the name with spaces, the source it belongs to,
    its description and its schema's property names and descriptions),
    plurals folded, an exact name first.

    Args:
        functions (Mapping[str, Operation]): tools by name.
        query (str): the trimmed query.
    """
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
    return rank(functions, query)[:limit]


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


def _definition(fn: Operation) -> dict[str, JsonValue]:
    if fn.definition is not None:
        entry = dict(fn.definition)
        if entry.get("description") is None:
            entry["description"] = fn.description
        return entry
    return {
        "name": fn.name,
        "description": fn.description,
        "inputSchema": dict(fn.input_schema),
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


def listing(functions: Mapping[str, Operation]) -> list[JsonValue]:
    """Every tool a Codex Python program can call, each as the MCP
    definition its ``tool_search`` hit gives, for ``ALL_TOOLS``.

    Args:
        functions (Mapping[str, Operation]): session-visible tools.
    """
    return [_definition(functions[k]) for k in sorted(functions)]
