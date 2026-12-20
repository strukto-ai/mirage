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

# Relation behavior adapted from schpet/linear-cli v3.1.0,
# 02571d34be662e5487204841fb80bf23ed79b4f0, ISC.
# Copyright (c) Peter Schilling and contributors.
# See licenses/third_party/schpet-linear-cli.txt for the permission notice.

from typing import Any

from mirage.accessor.linear import LinearAccessor
from mirage.core.linear.errors import LinearAPIError
from mirage.core.linear.graphql import graphql_request


def next_cursor(info: Any, seen: set[str], subject: str) -> str | None:
    """Return a fresh cursor or None at the end of a connection.

    Args:
        info (Any): GraphQL pageInfo from the service.
        seen (set[str]): cursors already used by this walk.
        subject (str): the kind of page for diagnostics.
    """
    if not isinstance(info, dict) or type(info.get("hasNextPage")) is not bool:
        raise LinearAPIError(f"unexpected {subject} page info")
    if not info["hasNextPage"]:
        return None
    cursor = info.get("endCursor")
    if not isinstance(cursor, str) or not cursor or cursor in seen:
        raise LinearAPIError(f"{subject} pagination did not advance")
    seen.add(cursor)
    return cursor


async def paginate_connection(
    accessor: LinearAccessor,
    query: str,
    variables: dict[str, Any] | None,
    path: tuple[str, ...],
    limit: int | None = None,
) -> list[dict[str, Any]]:
    merged_vars = dict(variables or {})
    merged_vars.setdefault("first", 50)
    merged_vars["after"] = None
    seen: set[str] = set()
    nodes: list[dict[str, Any]] = []
    while True:
        data = await graphql_request(accessor, query, merged_vars)
        cursor: Any = data
        for key in path:
            if not isinstance(cursor, dict):
                break
            cursor = cursor.get(key)
        if not isinstance(cursor, dict) or not isinstance(
            cursor.get("nodes"), list
        ):
            raise LinearAPIError(
                f"unexpected GraphQL shape at {'.'.join(path)}"
            )
        nodes.extend(cursor["nodes"])
        if limit is not None and len(nodes) >= limit:
            break
        after = next_cursor(cursor.get("pageInfo"), seen, "connection")
        if after is None:
            break
        merged_vars["after"] = after
    return nodes
