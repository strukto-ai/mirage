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
from collections.abc import Iterable
from typing import Any

from bson.codec_options import CodecOptions, DatetimeConversion
from pymongo import AsyncMongoClient
from pymongo.asynchronous.database import AsyncDatabase

from mirage.core.api.base import BackendClient
from mirage.core.api.responses import FoundPaths, ResponseCache
from mirage.vfs.gridfs.config import GridFSConfig
from mirage.vfs.secrets import reveal_secret


class GridFSClient(BackendClient):
    def __init__(self, config: GridFSConfig) -> None:
        self.config = config
        self.found = FoundPaths()
        self._drivers: dict[
            asyncio.AbstractEventLoop | None, AsyncMongoClient[dict[str, Any]]
        ] = {}

    def caches(self) -> Iterable[ResponseCache[Any, Any]]:
        return (self.found,)

    @property
    def driver(self) -> AsyncMongoClient[dict[str, Any]]:
        """Reuse a MongoDB driver within the event loop it binds to."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        client = self._drivers.get(loop)
        if client is None:
            timeout_ms = self.config.timeout * 1000
            client = AsyncMongoClient(
                reveal_secret(self.config.uri),
                connectTimeoutMS=timeout_ms,
                socketTimeoutMS=timeout_ms,
                datetime_conversion=DatetimeConversion.DATETIME,
            )
            self._drivers[loop] = client
        return client

    async def close(self) -> None:
        clients = list(self._drivers.values())
        self._drivers.clear()
        for client in clients:
            await client.close()

    def db(self) -> AsyncDatabase[dict[str, Any]]:
        # A date without its zone would read as the host's local time.
        return self.driver.get_database(
            self.config.database, codec_options=CodecOptions(tz_aware=True)
        )
