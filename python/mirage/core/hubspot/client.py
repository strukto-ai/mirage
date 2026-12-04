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

import json
import logging
from dataclasses import replace
from typing import Any, TypedDict
from urllib.parse import quote

import aiohttp

from mirage.accessor.hubspot import HubSpotAccessor
from mirage.core.api.client import RetryPolicy, api_request
from mirage.core.hubspot.constants import MAX_BATCH, PAGE_SIZE
from mirage.core.hubspot.errors import HubSpotApiError
from mirage.types import JsonValue
from mirage.vfs.secrets import reveal_secret

logger = logging.getLogger(__name__)

Row = dict[str, Any]


class Batch(TypedDict):
    results: list[Row]
    errors: list[Row]


RETRY = RetryPolicy(statuses=frozenset({429, 502, 503, 504}), max_retries=3)

# A create that answered 502 may have landed, so a write retries only the
# 429, which HubSpot answers before it applies anything.
WRITE_RETRY = replace(RETRY, statuses=frozenset({429}))


def _error_of(resp: aiohttp.ClientResponse, text: str) -> Exception:
    said = resp.reason or ""
    try:
        said = json.loads(text)["message"]
    except (ValueError, KeyError, TypeError) as exc:
        logger.debug("HubSpot error body has no message: %s", exc)
    return HubSpotApiError(
        f"HubSpot API error: {resp.status} {said}", resp.status
    )


async def hubspot_call(
    accessor: HubSpotAccessor,
    method: str,
    path: str,
    *,
    params: dict[str, str] | None = None,
    body: Row | None = None,
    retry: RetryPolicy = RETRY,
) -> Row:
    """One call of the account.

    Args:
        accessor (HubSpotAccessor): the account.
        method (str): the HTTP method.
        path (str): the path below the origin, its parts quoted.
        params (dict[str, str] | None): query parameters.
        body (Row | None): the JSON body.
        retry (RetryPolicy): which answers are asked for again.
    """
    token = reveal_secret(accessor.config.token)
    answer: Row = await api_request(
        method,
        f"{accessor.config.base_url.rstrip('/')}{path}",
        error_of=_error_of,
        headers={"Authorization": f"Bearer {token}"},
        params=params,
        json_body=body,
        retry=retry,
        session=accessor.pool,
    )
    return answer


def segment(value: str) -> str:
    return quote(value, safe="")


def next_cursor(answer: Row) -> str | None:
    """Where the next page of an answer starts, None on the last one.

    Args:
        answer (Row): the page as HubSpot answers it.
    """
    after: str | None = answer.get("paging", {}).get("next", {}).get("after")
    return after


async def list_objects(
    accessor: HubSpotAccessor,
    kind: str,
    limit: int,
    after: str | None = None,
    properties: list[str] | None = None,
) -> Row:
    """One page of a type's records, oldest id first.

    Args:
        accessor (HubSpotAccessor): the account.
        kind (str): the object type, such as ``contacts``.
        limit (int): the most records, up to 100.
        after (str | None): where the page starts.
        properties (list[str] | None): the properties to read, None for
            the type's default ones.
    """
    params = {"limit": str(limit)}
    if after is not None:
        params["after"] = after
    if properties:
        params["properties"] = ",".join(properties)
    return await hubspot_call(
        accessor, "GET", f"/crm/v3/objects/{segment(kind)}", params=params
    )


async def search_objects(
    accessor: HubSpotAccessor, kind: str, query: dict[str, JsonValue]
) -> Row:
    """One page of a search, with the total it matched.

    Args:
        accessor (HubSpotAccessor): the account.
        kind (str): the object type.
        query (dict[str, JsonValue]): the search request.
    """
    path = f"/crm/v3/objects/{segment(kind)}/search"
    return await hubspot_call(accessor, "POST", path, body=query)


async def batch_objects(
    accessor: HubSpotAccessor,
    kind: str,
    verb: str,
    inputs: list[Row],
    properties: list[str] | None = None,
) -> Batch:
    """What a batch call answers, its ``results`` and ``errors``, 100 a call.

    Args:
        accessor (HubSpotAccessor): the account.
        kind (str): the object type.
        verb (str): ``read``, ``create`` or ``update``.
        inputs (list[Row]): one entry per record.
        properties (list[str] | None): for a read, the properties wanted.
    """
    path = f"/crm/v3/objects/{segment(kind)}/batch/{verb}"
    retry = RETRY if verb == "read" else WRITE_RETRY
    found: Batch = {"results": [], "errors": []}
    for start in range(0, len(inputs), MAX_BATCH):
        body: Row = {"inputs": inputs[start : start + MAX_BATCH]}
        if properties:
            body["properties"] = properties
        answer = await hubspot_call(
            accessor, "POST", path, body=body, retry=retry
        )
        found["results"] += answer["results"]
        found["errors"] += answer.get("errors", [])
    return found


async def list_associations(
    accessor: HubSpotAccessor,
    kind: str,
    record: str,
    to_kind: str,
    limit: int = PAGE_SIZE,
    after: str | None = None,
) -> Row:
    """One page of the records linked to one.

    Args:
        accessor (HubSpotAccessor): the account.
        kind (str): the record's type.
        record (str): the record's id.
        to_kind (str): the type of the linked records.
        limit (int): the most links.
        after (str | None): where the page starts.
    """
    params = {"limit": str(limit)}
    if after is not None:
        params["after"] = after
    path = (
        f"/crm/v4/objects/{segment(kind)}/{segment(record)}"
        f"/associations/{segment(to_kind)}"
    )
    return await hubspot_call(accessor, "GET", path, params=params)


async def associate(
    accessor: HubSpotAccessor, source: tuple[str, str], to: tuple[str, str]
) -> Row:
    """Link two records with HubSpot's default association.

    Args:
        accessor (HubSpotAccessor): the account.
        source (tuple[str, str]): the first record's type and id.
        to (tuple[str, str]): the second record's type and id.
    """
    path = (
        f"/crm/v4/objects/{segment(source[0])}/{segment(source[1])}"
        f"/associations/default/{segment(to[0])}/{segment(to[1])}"
    )
    # aiohttp calls a PUT without a body an octet-stream, which HubSpot
    # answers with 415.
    return await hubspot_call(
        accessor, "PUT", path, body={}, retry=WRITE_RETRY
    )


async def list_owners(accessor: HubSpotAccessor) -> list[Row]:
    """Every user who can own a record.

    Args:
        accessor (HubSpotAccessor): the account.
    """
    found: list[Row] = []
    params = {"limit": str(PAGE_SIZE)}
    while True:
        answer = await hubspot_call(
            accessor, "GET", "/crm/v3/owners", params=params
        )
        found += answer["results"]
        after = next_cursor(answer)
        if after is None:
            return found
        params["after"] = after
