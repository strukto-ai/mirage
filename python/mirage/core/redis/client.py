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

from weakref import WeakKeyDictionary

from mirage.context.session_context import CommandKey
from mirage.core.api.base import BackendClient
from mirage.vfs.redis.store import RedisStore


class RedisClient(BackendClient):
    def __init__(self, store: RedisStore) -> None:
        self.store = store
        self.walks: WeakKeyDictionary[
            CommandKey, tuple[str, list[str] | None]
        ] = WeakKeyDictionary()
