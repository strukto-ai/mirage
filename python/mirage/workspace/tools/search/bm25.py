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
from weakref import WeakKeyDictionary

from mirage.utils.activity import Activity
from mirage.workspace.tools.search.metadata import document_terms, terms
from mirage.workspace.tools.search.types import Candidate, Operation


@dataclass(eq=False, slots=True)
class _Document:
    name: str
    key: str
    size: int


class _Index:
    """Inverted index for one registration, independent of its permissions."""

    def __init__(self) -> None:
        self.documents: dict[tuple[str, ...], _Document] = {}
        self.postings: dict[str, list[tuple[_Document, int]]] = {}

    def document(self, fn: Operation) -> _Document:
        native = fn.mcp_tool
        name = native.name if native is not None else fn.name
        cached = self.documents.get(fn.words)
        if cached is not None:
            if cached.name == name:
                return cached
            # A generated name changed after a collision with another install.
            for word, posting in tuple(self.postings.items()):
                for pos, (doc, _) in enumerate(posting):
                    if doc is cached:
                        posting.pop(pos)
                        if not posting:
                            del self.postings[word]
                        break
        label = name if native is not None else name.removeprefix("mcp__")
        words = document_terms(fn, label)
        key = "\n".join((fn.source_name, *fn.words, label))
        doc = _Document(name, key, len(words))
        # Terms with the same frequency share a single posting for this document.
        hits: dict[int, tuple[_Document, int]] = {}
        for word, count in Counter(words).items():
            hit = hits.setdefault(count, (doc, count))
            self.postings.setdefault(word, []).append(hit)
        if fn.owner is not None:
            self.documents[fn.words] = doc
        return doc


_INDEXES: WeakKeyDictionary[Activity, _Index] = WeakKeyDictionary()


def rank_matches[T](
    candidates: Sequence[Candidate[T]], query: str, limit: int
) -> list[T]:
    """Score only the visible intersection of each posting with this call.

    Args:
        candidates (Sequence[Candidate[T]]): Profile-visible operations.
        query (str): Trimmed search text.
        limit (int): Maximum number of hits.
    """
    words = dict.fromkeys(terms(query))
    if not words or not candidates:
        return []
    indexes: set[_Index] = set()
    visible: dict[_Document, Candidate[T]] = {}
    unbound = _Index()
    for candidate in candidates:
        fn = candidate.operation
        owner = fn.owner
        index = unbound
        if owner is not None:
            cached = _INDEXES.get(owner)
            if cached is None:
                cached = _INDEXES[owner] = _Index()
            index = cached
        indexes.add(index)
        visible[index.document(fn)] = candidate
    average = sum(doc.size for doc in visible) / len(visible) or 1
    scores: dict[_Document, float] = {}
    for word in words:
        matches = [
            pair
            for index in indexes
            for pair in index.postings.get(word, ())
            if pair[0] in visible
        ]
        weight = math.log((len(visible) + 1) / (len(matches) + 0.5))
        for doc, count in matches:
            length = 1.2 * (0.25 + 0.75 * doc.size / average)
            scores[doc] = scores.get(doc, 0.0) + weight * count / (
                count + length
            )
    ranked = sorted(scores, key=lambda doc: (-scores[doc], doc.key))
    return [visible[doc].value for doc in ranked[:limit]]
