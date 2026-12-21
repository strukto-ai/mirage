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

from collections.abc import Mapping, Sequence

from mirage.shell.join import shell_join
from mirage.types import JsonValue
from mirage.workspace.tools.search.bm25 import rank_matches
from mirage.workspace.tools.search.types import Candidate, Operation


def select[T](
    candidates: Sequence[Candidate[T]], query: str, limit: int
) -> list[T]:
    """Prefer exact interface names, then CLI spellings and native MCP names.

    Args:
        candidates (Sequence[Candidate[T]]): Visible tools and their names.
        query (str): Trimmed search query.
        limit (int): Maximum number of hits.
    """
    exact: list[T] = []
    fallback: list[T] = []
    native: list[T] = []
    for item in candidates:
        fn = item.operation
        if query in item.names:
            exact.append(item.value)
            if len(exact) == limit:
                return exact
        elif (
            fn.shell_enabled
            and (query.startswith("'") or query.startswith(fn.words[0]))
            and shell_join(fn.words) == query
        ):
            fallback.append(item.value)
        elif fn.mcp_tool is not None and fn.mcp_tool.name == query:
            native.append(item.value)
    if exact or fallback or native:
        return (exact or fallback or native)[:limit]
    return rank_matches(candidates, query, limit)


def rank(
    functions: Mapping[str, Operation], query: str, limit: int | None = None
) -> list[Operation]:
    if query in functions:
        return [functions[query]]
    return select(
        [Candidate(fn, fn, ()) for fn in functions.values()],
        query,
        len(functions) if limit is None else limit,
    )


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
