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

from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Any

from mirage.core.linear.client import LinearClient
from mirage.core.linear.errors import LinearAPIError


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


async def connection_pages(
    client: LinearClient,
    query: str,
    variables: dict[str, Any],
    path: tuple[str, ...],
    limit: int | None = None,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    merged_vars = dict(variables)
    merged_vars["after"] = None
    seen: set[str] = set()
    remaining = limit
    while remaining is None or remaining > 0:
        merged_vars["first"] = 50 if remaining is None else min(50, remaining)
        data = await client.transport.graphql(query, merged_vars)
        cursor: Any = data
        for key in path:
            if not isinstance(cursor, dict):
                break
            cursor = cursor.get(key)
        if (
            not isinstance(cursor, dict)
            or not isinstance(cursor.get("nodes"), list)
            or not all(isinstance(node, dict) for node in cursor["nodes"])
        ):
            raise LinearAPIError(
                f"unexpected GraphQL shape at {'.'.join(path)}"
            )
        page = cursor["nodes"]
        if remaining is not None:
            if len(page) > remaining:
                page = page[:remaining]
            remaining -= len(page)
        yield page
        if remaining == 0:
            return
        after = next_cursor(cursor.get("pageInfo"), seen, "connection")
        if after is None:
            break
        merged_vars["after"] = after


async def paginate_connection(
    client: LinearClient,
    query: str,
    variables: dict[str, Any],
    path: tuple[str, ...],
    limit: int | None = None,
) -> list[dict[str, Any]]:
    pages = connection_pages(client, query, variables, path, limit)
    async with aclosing(pages):
        return [node async for page in pages for node in page]
