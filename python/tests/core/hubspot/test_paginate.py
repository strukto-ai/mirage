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

import pytest
from aioresponses import aioresponses

from mirage.accessor.hubspot import HubSpotAccessor
from mirage.core.api.errors import ApiError, PaginationStalledError
from mirage.core.hubspot.config import HubSpotConfig
from mirage.core.hubspot.paginate import (
    association_ids,
    list_owners,
    next_cursor,
)

OWNERS = "https://api.hubapi.com/crm/v3/owners"


@pytest.mark.asyncio
async def test_owners_follow_their_pages():
    async with HubSpotAccessor(HubSpotConfig(token="pat")) as accessor:
        with aioresponses() as m:
            page = {
                "results": [{"id": "1"}],
                "paging": {"next": {"after": "9"}},
            }
            m.get(f"{OWNERS}?limit=100", payload=page)
            m.get(
                f"{OWNERS}?after=9&limit=100",
                payload={"results": [{"id": "2"}]},
            )
            found = await list_owners(accessor)
    assert [row["id"] for row in found] == ["1", "2"]
    assert next_cursor(page) == "9"


@pytest.mark.asyncio
async def test_owners_stop_on_a_repeated_cursor():
    page = {"results": [{"id": "1"}], "paging": {"next": {"after": "9"}}}
    async with HubSpotAccessor(HubSpotConfig(token="pat")) as accessor:
        with aioresponses() as m:
            m.get(f"{OWNERS}?limit=100", payload=page)
            m.get(f"{OWNERS}?after=9&limit=100", payload=page)
            with pytest.raises(PaginationStalledError):
                await list_owners(accessor)


@pytest.mark.asyncio
async def test_association_ids_follow_their_pages():
    url = (
        "https://api.hubapi.com/crm/v4/objects/contacts/101/associations/notes"
    )
    async with HubSpotAccessor(HubSpotConfig(token="pat")) as accessor:
        with aioresponses() as m:
            m.get(
                f"{url}?limit=100",
                payload={
                    "results": [{"toObjectId": 7}],
                    "paging": {"next": {"after": "9"}},
                },
            )
            m.get(
                f"{url}?after=9&limit=100",
                payload={"results": [{"toObjectId": 8}]},
            )
            ids = await association_ids(accessor, "contacts", "101", "notes")
    assert ids == [{"id": "7"}, {"id": "8"}]


@pytest.mark.asyncio
async def test_a_malformed_page_is_not_an_empty_listing():
    async with HubSpotAccessor(HubSpotConfig(token="pat")) as accessor:
        with aioresponses() as m:
            m.get(f"{OWNERS}?limit=100", payload={})
            with pytest.raises(ApiError, match="no results array"):
                await list_owners(accessor)
