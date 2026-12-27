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

import asyncio
from datetime import datetime, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from bson import decode, encode
from bson.codec_options import DatetimeConversion

from mirage.core.gridfs.client import GridFSClient
from mirage.vfs.gridfs.config import GridFSConfig


@pytest.fixture
def client() -> GridFSClient:
    return GridFSClient(
        config=GridFSConfig(
            uri="mongodb://localhost:27017", database="db", bucket="data"
        )
    )


@pytest.mark.asyncio
async def test_client_connects_to_the_configured_uri(client):
    sentinel = MagicMock()
    with patch(
        "mirage.core.gridfs.client.AsyncMongoClient", return_value=sentinel
    ) as ctor:
        sdk = client.driver
        assert client.driver is sdk
    assert sdk is sentinel
    ctor.assert_called_once_with(
        "mongodb://localhost:27017",
        connectTimeoutMS=30000,
        socketTimeoutMS=30000,
        datetime_conversion=DatetimeConversion.DATETIME,
    )


def test_close_releases_each_driver_once_across_event_loops(client):
    async def driver():
        return client.driver

    drivers = [MagicMock(close=AsyncMock()) for _ in range(3)]
    with patch(
        "mirage.core.gridfs.client.AsyncMongoClient", side_effect=drivers
    ):
        assert client.driver is drivers[0]
        assert client.driver is drivers[0]
        assert asyncio.run(driver()) is drivers[1]
        assert asyncio.run(driver()) is drivers[2]
    asyncio.run(client.close())
    asyncio.run(client.close())
    for sdk in drivers:
        sdk.close.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_a_stored_date_comes_back_in_utc(client):
    uploaded = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
    options = client.db().codec_options
    await client.close()
    assert decode(encode({"at": uploaded}), options) == {"at": uploaded}
