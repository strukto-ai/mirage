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
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from heapq import nsmallest
from weakref import WeakKeyDictionary

from mirage.utils.activity import Activity
from mirage.workspace.tools.search.metadata import document_terms, terms
from mirage.workspace.tools.search.types import Candidate, Operation


@dataclass(eq=False, slots=True)
class _Document:
    name: str
    key: str
    size: int
    counts: dict[str, int]
    identifiers: frozenset[str]


_INDEXES: WeakKeyDictionary[Activity, dict[tuple[str, ...], _Document]] = (
    WeakKeyDictionary()
)


def _document_of(fn: Operation) -> _Document:
    """Cache term frequencies per operation so queries never scan hidden tools."""
    native = fn.mcp_tool
    name = native.name if native is not None else fn.name
    index = None
    if fn.owner is not None:
        index = _INDEXES.get(fn.owner)
        if index is None:
            index = _INDEXES[fn.owner] = {}
        cached = index.get(fn.words)
        if cached is not None and cached.name == name:
            return cached
    label = name if native is not None else name.removeprefix("mcp__")
    words, identifiers = document_terms(fn, label)
    key = "\n".join((fn.source_name, *fn.words, label))
    doc = _Document(name, key, len(words), Counter(words), identifiers)
    if index is not None:
        index[fn.words] = doc
    return doc


def rank_matches[T](
    candidates: Sequence[Candidate[T]], query: str, limit: int
) -> list[T]:
    """Compute frequencies and scores from visible documents only.

    Args:
        candidates (Sequence[Candidate[T]]): Profile-visible operations.
        query (str): Trimmed search text.
        limit (int): Maximum number of hits.
    """
    words = dict.fromkeys(terms(query))
    if not words or not candidates:
        return []
    visible = {_document_of(c.operation): c for c in candidates}
    average = sum(doc.size for doc in visible) / len(visible) or 1
    scores: dict[_Document, float] = {}
    for word in words:
        matches = [
            (doc, count)
            for doc in visible
            if (count := doc.counts.get(word)) is not None
        ]
        weight = math.log((len(visible) + 1) / (len(matches) + 0.5))
        for doc, count in matches:
            length = 1.2 * (0.25 + 0.75 * doc.size / average)
            scores[doc] = scores.get(doc, 0.0) + weight * count / (
                count + length
            )
    # A long parameter schema must not bury a full name or command match.
    ranked = nsmallest(
        limit,
        scores,
        key=lambda doc: (
            not words.keys() <= doc.identifiers,
            -scores[doc],
            doc.key,
        ),
    )
    return [visible[doc].value for doc in ranked]
