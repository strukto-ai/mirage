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

from mirage.core.trello.client import TrelloClient
from mirage.core.trello.config import TrelloConfig
from mirage.core.trello.transport import TrelloAPIError, get_board, get_card
from tests.fixtures.trello_account import (
    CARD,
)
from tests.fixtures.trello_account import (
    trello_account as trello_account,
)


@pytest.mark.asyncio
async def test_unexpected_card_body_has_no_http_error_status(trello_account):
    await trello_account.run.answer_next("GET", CARD, 200, [])
    config = trello_account.config().model_copy(
        update={"base_url": trello_account.run.url + "/"}
    )
    async with TrelloClient(config) as client:
        with pytest.raises(
            TrelloAPIError, match="unexpected response for card c1"
        ) as exc:
            await get_card(client.transport, "c1")
    assert exc.value.status is None


@pytest.mark.asyncio
async def test_trello_masks_credentials_echoed_in_a_refusal():
    config = TrelloConfig(api_key="test-key", api_token="test-token")
    async with TrelloClient(config) as client:
        with aioresponses() as http:
            http.get(
                f"{config.base_url}/boards/b1?key=test-key&token=test-token",
                status=401,
                body="invalid test-key and test-token",
            )
            with pytest.raises(TrelloAPIError) as exc:
                await get_board(client.transport, "b1")
    assert (
        str(exc.value)
        == "Trello API error (/boards/b1): HTTP 401: invalid *** and ***"
    )
