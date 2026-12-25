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

from collections.abc import Iterable
from typing import Any

from bson.codec_options import CodecOptions
from pymongo.asynchronous.database import AsyncDatabase

from mirage.accessor.mongodb import MongoClientAccessor
from mirage.accessor.responses import FoundPaths, ResponseCache
from mirage.vfs.gridfs.config import GridFSConfig


class GridFSAccessor(MongoClientAccessor):
    def __init__(self, config: GridFSConfig) -> None:
        super().__init__(config.uri, config.timeout)
        self.config = config
        self.found = FoundPaths()

    def caches(self) -> Iterable[ResponseCache[Any, Any]]:
        return (self.found,)

    def db(self) -> AsyncDatabase[dict[str, Any]]:
        # A date without its zone would read as the host's local time.
        return self.client.get_database(
            self.config.database, codec_options=CodecOptions(tz_aware=True)
        )
