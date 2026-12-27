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

from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Any, Literal

from mirage.core.api.paginate import cursor_items, cursor_pages
from mirage.core.notion.constants import MAX_PAGE_SIZE
from mirage.core.notion.transport import HttpNotionTransport, complete_page
from mirage.types import JsonValue
from mirage.utils.records import as_object


async def paginate_tool(
    transport: HttpNotionTransport,
    method: Literal["GET", "POST"],
    path: str,
    body: dict[str, Any] | None = None,
    page_size: int = MAX_PAGE_SIZE,
    max_results: int | None = None,
) -> list[dict[str, Any]]:
    size = min(page_size, MAX_PAGE_SIZE)

    async def page(cursor: str | None) -> dict[str, Any]:
        args = {**(body or {}), "page_size": size}
        if cursor is not None:
            args["start_cursor"] = cursor
        if method == "GET":
            return complete_page(
                await transport.request(method, path, params=args)
            )
        return complete_page(await transport.request(method, path, args))

    return [as_object(row) for row in await cursor_items(page, max_results)]


async def search_pages(
    transport: HttpNotionTransport,
    query: str = "",
    page_size: int = MAX_PAGE_SIZE,
    max_results: int | None = None,
) -> list[dict[str, Any]]:
    body: dict[str, Any] = {
        "filter": {"value": "page", "property": "object"},
    }
    if query:
        body["query"] = query
    return await paginate_tool(
        transport,
        "POST",
        "/search",
        body,
        page_size=page_size,
        max_results=max_results,
    )


async def search_data_sources(
    transport: HttpNotionTransport,
    query: str = "",
    page_size: int = MAX_PAGE_SIZE,
) -> list[dict[str, Any]]:
    body: dict[str, Any] = {
        "filter": {"value": "data_source", "property": "object"},
    }
    if query:
        body["query"] = query
    return await paginate_tool(
        transport, "POST", "/search", body, page_size=page_size
    )


async def get_database(
    transport: HttpNotionTransport, database_id: str
) -> dict[str, Any]:
    return await transport.request("GET", f"/databases/{database_id}")


async def get_data_source(
    transport: HttpNotionTransport, data_source_id: str
) -> dict[str, Any]:
    return await transport.request("GET", f"/data_sources/{data_source_id}")


async def query_data_source_pages(
    transport: HttpNotionTransport,
    data_source_id: str,
    page_size: int = MAX_PAGE_SIZE,
    body: dict[str, Any] | None = None,
) -> AsyncGenerator[list[dict[str, Any]], None]:
    """Yield query pages only as the caller requests them.

    Each page is checked for an incomplete response before yielding its
    rows. Closing the iterator prevents further requests; the shared
    cursor walker retains its repeated-cursor and terminal-page rules.

    Args:
        transport (HttpNotionTransport): the account's config and pool.
        data_source_id (str): the data source to query.
        page_size (int): rows per request, capped at the API maximum.
        body (dict[str, Any] | None): query options, never mutated.
    """
    merged = dict(body or {})
    merged["page_size"] = min(page_size, MAX_PAGE_SIZE)

    async def fetch_page(cursor: str | None) -> dict[str, Any]:
        request = dict(merged)
        if cursor is not None:
            request["start_cursor"] = cursor
        return await query_data_source_page(transport, data_source_id, request)

    async with aclosing(cursor_pages(fetch_page)) as pages:
        async for page in pages:
            yield [as_object(row) for row in page]


async def query_data_source_page(
    transport: HttpNotionTransport, data_source_id: str, body: dict[str, Any]
) -> dict[str, Any]:
    """Query one page of rows, cursor envelope intact.

    ``ntn datasources query`` is explicitly one page at a time: it
    honors ``--limit``, reports ``has_more`` and hands the caller the
    cursor, so it cannot use the paginating helper the mount uses.

    Args:
        transport (HttpNotionTransport): the account's config and pool.
        data_source_id (str): the data source to query.
        body (dict[str, Any]): the request body, page size included.

    Returns:
        dict: the raw list response.

    Raises:
        NotionAPIError: when Notion marks the page incomplete, so a
            truncated result never prints as a successful query.
    """
    page = await transport.request(
        "POST", f"/data_sources/{data_source_id}/query", body
    )
    return complete_page(page)


async def get_page(
    transport: HttpNotionTransport, page_id: str
) -> dict[str, Any]:
    return await transport.request("GET", f"/pages/{page_id}")


async def get_self(transport: HttpNotionTransport) -> dict[str, Any]:
    return await transport.request("GET", "/users/me")


async def get_page_markdown(
    transport: HttpNotionTransport, page_id: str
) -> dict[str, Any]:
    return await transport.request("GET", f"/pages/{page_id}/markdown")


async def replace_page_markdown(
    transport: HttpNotionTransport,
    page_id: str,
    markdown: str,
    *,
    allow_deleting_content: bool = False,
) -> dict[str, Any]:
    replacement: dict[str, JsonValue] = {"new_str": markdown}
    if allow_deleting_content:
        replacement["allow_deleting_content"] = True
    return await transport.request(
        "PATCH",
        f"/pages/{page_id}/markdown",
        {
            "type": "replace_content",
            "replace_content": replacement,
        },
    )


async def list_block_children(
    transport: HttpNotionTransport,
    block_id: str,
    page_size: int = MAX_PAGE_SIZE,
) -> list[dict[str, Any]]:
    return await paginate_tool(
        transport, "GET", f"/blocks/{block_id}/children", page_size=page_size
    )


MAX_BLOCK_DEPTH = 10


async def list_block_tree(
    transport: HttpNotionTransport, block_id: str, depth: int = 0
) -> list[dict[str, Any]]:
    """List block children recursively, embedding nested blocks.

    Blocks with ``has_children`` get their descendants attached under a
    ``children`` key, except ``child_page``/``child_database`` whose
    children belong to a different page. Recursion stops at
    ``MAX_BLOCK_DEPTH``.

    Args:
        transport (HttpNotionTransport): the account's config and pool.
        block_id (str): page or block id whose children to list.
        depth (int): current recursion depth.

    Returns:
        list[dict]: top-level child blocks with nested ``children``.
    """
    blocks = await list_block_children(transport, block_id)
    if depth >= MAX_BLOCK_DEPTH:
        return blocks
    for block in blocks:
        if block.get("has_children") is not True or block.get("type") in (
            "child_page",
            "child_database",
        ):
            continue
        child = block.get("id")
        if isinstance(child, str) and child.strip():
            block["children"] = await list_block_tree(
                transport, child, depth + 1
            )
    return blocks


async def create_page(
    transport: HttpNotionTransport, body: dict[str, Any]
) -> dict[str, Any]:
    return await transport.request("POST", "/pages", body)


async def update_page(
    transport: HttpNotionTransport, page_id: str, body: dict[str, Any]
) -> dict[str, Any]:
    return await transport.request("PATCH", f"/pages/{page_id}", body)
