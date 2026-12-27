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

from unittest.mock import patch

import pytest

from mirage.core.gmail.history import current_history_id, list_history
from mirage.core.google.client import TokenManager
from mirage.core.google.config import GoogleConfig


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "profile", [{}, {"historyId": None}, {"historyId": ""}]
)
async def test_a_profile_needs_a_history_id(profile):
    manager = TokenManager(GoogleConfig(access_token="token"))
    with patch("mirage.core.gmail.history.google_get", return_value=profile):
        with pytest.raises(
            RuntimeError, match="gmail: the profile names no historyId"
        ):
            await current_history_id(manager)


@pytest.mark.asyncio
async def test_history_keeps_the_last_id_across_an_empty_page():
    manager = TokenManager(GoogleConfig(access_token="token"))
    pages = [
        {"history": [{"id": "11"}], "historyId": 12, "nextPageToken": "next"},
        {"history": None, "historyId": None, "nextPageToken": ""},
    ]
    with patch(
        "mirage.core.gmail.history.google_get", side_effect=pages
    ) as get:
        assert await list_history(manager, "10") == ([{"id": "11"}], "12")
    assert get.await_count == 2
    assert get.await_args.kwargs["params"] == {
        "startHistoryId": "10",
        "maxResults": 500,
        "pageToken": "next",
    }
