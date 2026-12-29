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
from contextlib import asynccontextmanager
from weakref import WeakKeyDictionary

from mirage.cache.index.store import IndexCacheStore
from mirage.cache.lock import KeyLock

_locks: WeakKeyDictionary[IndexCacheStore, KeyLock] = WeakKeyDictionary()


@asynccontextmanager
async def index_lock(index: IndexCacheStore, path: str) -> AsyncIterator[None]:
    """Serialize an in-process refresh and its lookup for one index scope.

    Args:
        index (IndexCacheStore): the store being refreshed.
        path (str): the parent directory shared by the lookups.
    """
    lock = _locks.get(index)
    if lock is None:
        lock = _locks[index] = KeyLock()
    async with lock.with_lock(path):
        yield
