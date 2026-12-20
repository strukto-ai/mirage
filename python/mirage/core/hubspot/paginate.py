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

from collections.abc import Mapping
from contextlib import aclosing
from typing import Any

from mirage.accessor.hubspot import HubSpotAccessor
from mirage.core.api.errors import ApiError
from mirage.core.api.paginate import PageShape, cursor_items, cursor_pages
from mirage.core.hubspot.client import Row, hubspot_call, list_associations
from mirage.core.hubspot.constants import PAGE_SIZE


def next_cursor(answer: Mapping[str, Any]) -> str | None:
    """Where the next page of an answer starts, None on the last one.

    Args:
        answer (Mapping[str, Any]): the page as HubSpot answers it.
    """
    after: str | None = answer.get("paging", {}).get("next", {}).get("after")
    return after


def _results_cursor(answer: Mapping[str, Any]) -> str | None:
    if not isinstance(answer.get("results"), list):
        raise ApiError("HubSpot page has no results array")
    return next_cursor(answer)


RESULTS = PageShape(next_cursor=_results_cursor)


async def list_owners(accessor: HubSpotAccessor) -> list[Row]:
    """Every user who can own a record.

    Args:
        accessor (HubSpotAccessor): the account.
    """

    async def fetch(after: str | None) -> Row:
        params = {"limit": str(PAGE_SIZE)}
        if after is not None:
            params["after"] = after
        return await hubspot_call(
            accessor, "GET", "/crm/v3/owners", params=params
        )

    return await cursor_items(fetch, shape=RESULTS)


async def association_ids(
    accessor: HubSpotAccessor, kind: str, record: str, to_kind: str
) -> list[Row]:
    """Linked record IDs as inputs for a batch read.

    Args:
        accessor (HubSpotAccessor): the account.
        kind (str): the source type.
        record (str): the source record ID.
        to_kind (str): the linked type.
    """

    async def fetch(after: str | None) -> Row:
        return await list_associations(
            accessor, kind, record, to_kind, after=after
        )

    ids: list[Row] = []
    async with aclosing(cursor_pages(fetch, shape=RESULTS)) as pages:
        async for rows in pages:
            ids.extend({"id": str(row["toObjectId"])} for row in rows)
    return ids
