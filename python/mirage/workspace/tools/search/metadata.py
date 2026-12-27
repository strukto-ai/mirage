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

import re
from collections import deque
from collections.abc import Mapping

from mirage.types import JsonValue
from mirage.workspace.tools.declarations import local_target
from mirage.workspace.tools.search.types import Operation

_TITLE_LIMIT = 80


def _title(value: JsonValue) -> str:
    if not isinstance(value, str):
        return ""
    text = (
        value[: 2 * _TITLE_LIMIT]
        .replace("\r", "\n")
        .partition("\n")[0]
        .strip()
    )
    if "://" in text:
        return ""
    if len(text) > _TITLE_LIMIT:
        return text[: _TITLE_LIMIT - 1] + "…"
    return text


def source_title(fn: Operation) -> str:
    """Use the same public source title in search and in the prompt.

    Args:
        fn (Operation): One operation of a visible source.
    """
    title = _title(fn.source_description)
    return title if title and title != fn.source_name else fn.kind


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


def terms(text: str) -> list[str]:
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


def _schema_terms(root: Mapping[str, JsonValue], words: list[str]) -> None:
    # Breadth first so shared schemas use the shortest path to the depth cap.
    pending: deque[tuple[Mapping[str, JsonValue], int]] = deque()
    seen: set[int] = set()

    def enqueue(schema: Mapping[str, JsonValue], depth: int) -> None:
        if depth <= 16 and id(schema) not in seen:
            seen.add(id(schema))
            pending.append((schema, depth))

    enqueue(root, 0)
    while pending:
        schema, depth = pending.popleft()
        note = schema.get("description")
        if isinstance(note, str):
            words.extend(terms(note))
        props = schema.get("properties")
        if isinstance(props, dict):
            for key, value in props.items():
                words.extend(terms(key))
                if "_" in key:
                    words.extend(terms(key.replace("_", " ")))
                if isinstance(value, dict):
                    enqueue(value, depth + 1)
        items = schema.get("items")
        if isinstance(items, dict):
            enqueue(items, depth + 1)
        for name in ("anyOf", "oneOf", "allOf"):
            branches = schema.get(name)
            if isinstance(branches, list):
                for branch in branches:
                    if isinstance(branch, dict):
                        enqueue(branch, depth + 1)
        target = local_target(root, schema.get("$ref"))
        if isinstance(target, dict):
            enqueue(target, depth + 1)


def document_terms(
    fn: Operation, name: str
) -> tuple[list[str], frozenset[str]]:
    """Index public MCP metadata and command spellings without copying a schema.

    Args:
        fn (Operation): Native or generated tool.
        name (str): Tool name before applying runtime aliases.
    """
    words = terms(name.replace("__", " ") + " " + name.replace("_", " "))
    for word in (fn.source_name, *fn.words):
        parts = terms(word)
        if not set(parts) <= set(words):
            words.extend(parts)
    identifiers = frozenset(words)
    if fn.source_name:
        words.extend(
            word for word in terms(source_title(fn)) if word not in words
        )
    native = fn.mcp_tool
    if native is not None:
        title = _title((native.definition or {}).get("title")) or _title(
            native.annotations.get("title")
        )
        words.extend(terms(title))
    words.extend(terms(fn.description))
    _schema_terms(fn.input_schema, words)
    return words, identifiers
