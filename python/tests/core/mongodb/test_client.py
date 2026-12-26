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

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from bson.codec_options import DatetimeConversion

from mirage.core.mongodb.client import MongoDBClient
from mirage.vfs.mongodb.config import MongoDBConfig


@pytest.fixture
def client():
    return MongoDBClient(config=MongoDBConfig(uri="mongodb://localhost:27017"))


@pytest.mark.asyncio
async def test_client_constructs_async_mongo_client(client):
    sentinel = MagicMock()
    with patch(
        "mirage.core.mongodb.client.AsyncMongoClient", return_value=sentinel
    ) as ctor:
        sdk = client.driver
    assert sdk is sentinel
    ctor.assert_called_once_with(
        "mongodb://localhost:27017",
        connectTimeoutMS=30000,
        socketTimeoutMS=30000,
        datetime_conversion=DatetimeConversion.DATETIME_AUTO,
    )


@pytest.mark.asyncio
async def test_client_is_cached_per_event_loop(client):
    with patch(
        "mirage.core.mongodb.client.AsyncMongoClient",
        side_effect=lambda *a, **k: MagicMock(),
    ) as ctor:
        first = client.driver
        second = client.driver
    assert first is second
    ctor.assert_called_once()


def test_client_built_outside_event_loop_uses_loopless_key(client):
    with patch(
        "mirage.core.mongodb.client.AsyncMongoClient",
        side_effect=lambda *a, **k: MagicMock(),
    ) as ctor:
        first = client.driver
        second = client.driver
    assert first is second
    ctor.assert_called_once()
    assert 0 in client._drivers


@pytest.mark.asyncio
async def test_close_releases_all_clients_and_caches(client):
    first = MagicMock()
    first.close = AsyncMock()
    second = MagicMock()
    second.close = AsyncMock()
    client._drivers = {1: first, 2: second}
    asked: list[str] = []

    async def names() -> list[str]:
        asked.append("db")
        return ["row"]

    await client.listings.get("db", names)

    await client.close()

    first.close.assert_awaited_once_with()
    second.close.assert_awaited_once_with()
    assert client._drivers == {}
    await client.listings.get("db", names)
    assert asked == ["db", "db"]
