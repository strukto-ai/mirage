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
from mirage.core.hubspot.client import (
    batch_objects,
    hubspot_call,
    list_owners,
    next_cursor,
)
from mirage.core.hubspot.config import HubSpotConfig
from mirage.core.hubspot.errors import HubSpotApiError

OWNERS = "https://api.hubapi.com/crm/v3/owners"


@pytest.mark.asyncio
async def test_a_batch_is_sent_in_parts(account, monkeypatch):
    monkeypatch.setattr("mirage.core.hubspot.client.MAX_BATCH", 1)
    ids = [{"id": "101"}, {"id": "102"}]
    found = await batch_objects(account, "contacts", "read", ids, ["email"])
    assert [row["id"] for row in found["results"]] == ["101", "102"]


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
async def test_a_refusal_says_why(account):
    config = HubSpotConfig(token="stale", base_url=account.config.base_url)
    async with HubSpotAccessor(config) as accessor:
        with pytest.raises(
            HubSpotApiError, match="401 Authentication"
        ) as said:
            await hubspot_call(accessor, "GET", "/crm/v3/owners")
    assert said.value.status == 401


@pytest.mark.asyncio
async def test_a_refusal_without_a_message_gives_its_reason():
    async with HubSpotAccessor(HubSpotConfig(token="pat")) as accessor:
        with aioresponses() as m:
            m.get(OWNERS, status=403, body="no", reason="Forbidden")
            with pytest.raises(HubSpotApiError, match="403 Forbidden"):
                await hubspot_call(accessor, "GET", "/crm/v3/owners")
