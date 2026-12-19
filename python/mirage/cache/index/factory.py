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

from collections.abc import Callable

from mirage.cache.index.config import IndexConfig, RedisIndexConfig
from mirage.cache.index.constants import (
    DEFAULT_KEY_PREFIX,
    MEMORY_SHARE,
    ROW_BYTES,
)
from mirage.cache.index.ram import RAMIndexCacheStore
from mirage.cache.index.store import IndexCacheStore
from mirage.utils.clock import Clock
from mirage.utils.ids import IdSource
from mirage.utils.loader import optional_attr


def build_index(
    config: IndexConfig | None,
    ttl: float,
    clock: Clock | None = None,
    workspace_id: str | None = None,
    ids: IdSource | None = None,
    rows: int | None = None,
) -> IndexCacheStore:
    """The index store a mount runs its driver under.

    A mount builds one when it is placed, from the workspace or mount
    ``index`` config when there is one and from the driver's own
    ``index_ttl`` otherwise.

    Args:
        config (IndexConfig | None): the configured store, or None for
            a RAM store at the driver's TTL.
        ttl (float): the driver's ``index_ttl``, read when ``config``
            is None.
        clock (Clock | None): the workspace's clock, which the store
            stamps and compares every expiry on; None means the system
            clock.
        workspace_id (str | None): scopes a redis store whose config
            names no prefix, so two workspaces on one server never read
            each other's listings; None keeps the shared default.
        ids (IdSource | None): the workspace's id source, which a redis
            store draws its generation and lease tokens from; None means
            the system source.
        rows (int | None): the most rows a RAM store holds before it
            sheds folders (``row_limit``); None for no bound.
    """
    if config is None:
        return RAMIndexCacheStore(ttl=ttl, clock=clock, rows=rows)
    if isinstance(config, RedisIndexConfig):
        redis_store: Callable[..., IndexCacheStore] = optional_attr(
            "mirage.cache.index.redis:RedisIndexCacheStore",
            "redis",
            "RedisIndexConfig",
        )
        return redis_store(
            ttl=config.ttl,
            url=config.url,
            key_prefix=(
                config.key_prefix
                if config.key_prefix is not None
                else DEFAULT_KEY_PREFIX
                if workspace_id is None
                else f"{DEFAULT_KEY_PREFIX}{workspace_id}:"
            ),
            clock=clock,
            ids=ids,
        )
    return RAMIndexCacheStore(ttl=config.ttl, clock=clock, rows=rows)


def row_limit(max_memory: int | None) -> int | None:
    """The rows a RAM index holds under a workspace's ``max_memory``:
    a ``MEMORY_SHARE`` of it at ``ROW_BYTES`` a row. Shedding a folder
    changes no answer, only which ones the backend is asked again.

    Args:
        max_memory (int | None): the workspace's limit in bytes, None
            for no cap.
    """
    if max_memory is None:
        return None
    return max_memory // MEMORY_SHARE // ROW_BYTES
