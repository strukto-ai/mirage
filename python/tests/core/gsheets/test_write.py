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

from unittest.mock import AsyncMock, patch

import pytest

from mirage.core.google.client import TokenManager
from mirage.core.google.config import GoogleConfig
from mirage.core.gsheets.write import append_values, update_values


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("write", "method", "path"),
    [
        (append_values, "POST", "Tab!A1:append"),
        (update_values, "PUT", "Tab!A1"),
    ],
)
async def test_a_write_sends_the_values_and_answers_the_reply(
    write, method, path
):
    manager = TokenManager(
        GoogleConfig(access_token="tok", api_base="http://sheets.local")
    )
    with patch(
        "mirage.core.gsheets.write.google_request",
        new_callable=AsyncMock,
        return_value={"updatedCells": 2},
    ) as sent:
        out = await write(manager, "sid", "Tab!A1", [["a", "b"]])
    assert out == {"updatedCells": 2}
    sent.assert_awaited_once_with(
        manager,
        method,
        f"http://sheets.local/v4/spreadsheets/sid/values/{path}"
        "?valueInputOption=USER_ENTERED",
        json_body={"values": [["a", "b"]]},
    )
