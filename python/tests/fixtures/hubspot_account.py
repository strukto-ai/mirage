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

from collections.abc import AsyncIterator

import pytest_asyncio

from mirage.accessor.hubspot import HubSpotAccessor
from mirage.core.hubspot.config import HubSpotConfig
from tests.fixtures.simworld_server import FIXTURES, Run


@pytest_asyncio.fixture
async def account(hubspot_origin: str) -> AsyncIterator[HubSpotAccessor]:
    """The fake's account."""
    config = HubSpotConfig(token="pat-integ", base_url=hubspot_origin)
    async with HubSpotAccessor(config) as accessor:
        yield accessor


@pytest_asyncio.fixture
async def faulted(
    hubspot_origin: str,
) -> AsyncIterator[tuple[HubSpotAccessor, Run]]:
    """The fake's account in a run of its own, and the run that answers
    its next requests as a test says."""
    run = Run(hubspot_origin, {"Authorization": "Bearer pat-integ"})
    try:
        await run.reset(world=FIXTURES / "hubspot" / "v1")
        config = HubSpotConfig(token="pat-integ", base_url=run.url)
        async with HubSpotAccessor(config) as accessor:
            yield accessor, run
    finally:
        await run.close()
