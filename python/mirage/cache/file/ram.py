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
from collections import OrderedDict

from mirage.cache.file.entry import CacheEntry, Holds
from mirage.cache.file.invalidation import Invalidation, with_fill_guard
from mirage.cache.file.mixin import FileCacheMixin, validate_max_drain_bytes
from mirage.cache.file.utils import token_or_none
from mirage.cache.lock import KeyLockMixin
from mirage.io.yield_budget import YieldBudget
from mirage.types import PathSpec
from mirage.utils.clock import Clock, SystemClock
from mirage.utils.key_prefix import under_path
from mirage.utils.size import parse_limit
from mirage.vfs.ram import RAMVFS


class RAMFileCacheStore(RAMVFS, FileCacheMixin, KeyLockMixin):
    """RAMVFS with LRU cache tracking.

    Data lives in inherited _store.files (RAMStore).
    _entries tracks LRU metadata only.
    All RAM commands (cat, grep, head, ...) inherited.

    Args:
        cache_limit (str | int): capacity, as bytes or a size string.
        max_drain_bytes (int | None): cap on a background drain's buffer;
            None derives it from ``cache_limit``.
        clock (Clock | None): the clock every entry's age is measured
            against; None means the system clock.
    """

    def __init__(
        self,
        cache_limit: str | int = "32MB",
        max_drain_bytes: int | None = None,
        clock: Clock | None = None,
    ) -> None:
        parsed_limit = parse_limit(cache_limit, "limit")
        validate_max_drain_bytes(parsed_limit, max_drain_bytes)
        super().__init__()
        self._cache_limit: int = parsed_limit
        self._cache_size: int = 0
        self._invalidation = Invalidation()
        self._entries: OrderedDict[str, CacheEntry] = OrderedDict()
        self._clock: Clock = clock if clock is not None else SystemClock()
        self.max_drain_bytes: int | None = max_drain_bytes

    def _seconds(self) -> int:
        """The current whole second on the store's clock."""
        return int(self._clock.now())

    async def get(self, key: str) -> bytes | None:
        if key not in self._entries and key not in self._key_locks:
            return None
        held = await self.get_versioned(key)
        return held[0] if held is not None else None

    async def get_versioned(self, key: str) -> tuple[bytes, str | None] | None:
        # The lookup and LRU update never suspend. Join an existing queue
        # so a read cannot pass an earlier writer.
        if key in self._key_locks:
            async with self._key_lock.with_lock(key):
                result = self._read_entry(key)
        else:
            result = self._read_entry(key)
        if result is None or isinstance(result, tuple):
            return result
        if self._cache_size > self._cache_limit:
            await self._evict(key, result)
        return None

    def _read_entry(
        self, key: str
    ) -> tuple[bytes, str | None] | CacheEntry | None:
        entry = self._entries.get(key)
        if entry is None or not entry.has_bytes:
            return None
        if entry.ttl is None or not entry.is_expired(self._seconds()):
            self._entries.move_to_end(key)
            data = self._store.files.get(key)
            return (data, entry.fingerprint) if data is not None else None
        self._drop_entry(key)
        # Only a version installed by this read can need eviction.
        if entry.holds is Holds.BYTES_AND_VERSION and entry.fingerprint:
            return self._put_version(key, entry.fingerprint)
        return None

    async def set(
        self,
        key: str,
        data: bytes,
        fingerprint: str | None = None,
        ttl: int | None = None,
    ) -> None:
        await self._fill(key, data, fingerprint, ttl)

    async def keep_fingerprints(self, fingerprints: dict[str, str]) -> None:
        for key, fingerprint in fingerprints.items():
            await self._fill(key, fingerprint)

    async def _fill(
        self,
        key: str,
        value: bytes | str,
        fingerprint: str | None = None,
        ttl: int | None = None,
    ) -> None:
        # Only a queued install can suspend. Stamp before waiting so an
        # intervening invalidation discards the bytes it read earlier.
        if key in self._key_locks:
            with with_fill_guard(self._invalidation, [key]) as is_live:
                async with self._key_lock.with_lock(key):
                    if not is_live(key):
                        return
                    added = self._install(key, value, fingerprint, ttl)
        else:
            added = self._install(key, value, fingerprint, ttl)
        if added is not None and self._cache_size > self._cache_limit:
            await self._evict(key, added)

    def _install(
        self,
        key: str,
        value: bytes | str,
        fingerprint: str | None,
        ttl: int | None,
    ) -> CacheEntry | None:
        if isinstance(value, str):
            return self._set_version(key, value)
        self._drop_entry(key)
        entry = CacheEntry(
            size=len(value),
            cached_at=self._seconds(),
            fingerprint=token_or_none(fingerprint),
            ttl=ttl,
        )
        self._entries[key] = entry
        self._store.files[key] = value
        self._cache_size += entry.size
        return entry

    def _set_version(self, key: str, fingerprint: str) -> CacheEntry | None:
        entry = self._entries.get(key)
        if (
            entry is not None
            and entry.has_bytes
            and not entry.is_expired(self._seconds())
        ):
            if entry.fingerprint == fingerprint:
                entry.holds = Holds.BYTES_AND_VERSION
            return None
        self._drop_entry(key)
        return self._put_version(key, fingerprint)

    async def remove(
        self,
        key: str,
        *,
        subtree: bool = False,
        excluded: tuple[str, ...] = (),
    ) -> None:
        async with self._key_lock.with_lock(key):
            # Advanced here, when the removal takes effect, not when it
            # was called: a writer queued behind it took its stamp before
            # this ran, and only a later invalidation tells it its bytes
            # predate the removal. Per key: a fill of another key still
            # hashing is not this removal's business.
            self._invalidation.invalidate(key)
            self._drop_entry(key)
        if not subtree:
            return
        prefix = key.rstrip("/") + "/"
        # Before the removals below: a fill in flight under the prefix has
        # no entry yet, so only its registration can name it.
        self._invalidation.invalidate_prefix(prefix, excluded)
        for below in [
            k
            for k in self._entries
            if k.startswith(prefix)
            and not any(under_path(k, p) for p in excluded)
        ]:
            await self.remove(below)

    async def exists(self, key: str | PathSpec) -> bool:
        """Whether the cache holds a live entry for ``key``.

        The cache's own key test, which a path answers by its mount path.

        Args:
            key (str | PathSpec): the entry's key.
        """
        entry = self._entries.get(
            key if isinstance(key, str) else key.mount_path
        )
        return (
            entry is not None
            and entry.has_bytes
            and not entry.is_expired(self._seconds())
        )

    async def sizes(self, keys: list[str]) -> list[int | None]:
        now = self._seconds()
        return [
            e.size
            if e is not None and e.has_bytes and not e.is_expired(now)
            else None
            for e in map(self._entries.get, keys)
        ]

    async def fingerprints(self, keys: list[str]) -> list[str | None]:
        return [
            e.fingerprint if e is not None else None
            for e in map(self._entries.get, keys)
        ]

    def _put_version(self, key: str, fingerprint: str) -> CacheEntry:
        version = CacheEntry(
            size=len(key) + len(fingerprint),
            cached_at=self._seconds(),
            fingerprint=fingerprint,
            holds=Holds.VERSION,
        )
        self._entries[key] = version
        self._cache_size += version.size
        return version

    async def is_fresh(self, key: str, remote_fingerprint: str) -> bool:
        entry = self._entries.get(key)
        if entry is None or not entry.has_bytes:
            return False
        # An entry that carries no token verifies against nothing, and
        # says so here rather than relying on the caller to ask only when
        # it holds one. Without the first clause a caller arriving with
        # no remote token compares None to None and is told the copy is
        # fresh; the redis store, whose meta key is simply absent, would
        # answer False for the same pair.
        return (
            entry.fingerprint is not None
            and entry.fingerprint == remote_fingerprint
        )

    async def is_unbounded(self, key: str) -> bool:
        entry = self._entries.get(key)
        return entry is not None and entry.has_bytes and entry.ttl is None

    async def clear(self) -> None:
        self._invalidation.invalidate_all()
        self._entries.clear()
        self._store.files.clear()
        self._cache_size = 0

    def load_entry(self, key: str, data: bytes, entry: CacheEntry) -> None:
        """Keep an entry as it was saved, as a snapshot restores one, and
        drop the oldest past the limit. A cache with no room keeps none,
        and one an entry does not fit keeps no older copy of its key.

        Args:
            key (str): the cache key.
            data (bytes): the saved bytes.
            entry (CacheEntry): the saved entry.
        """
        if entry.size != len(data):
            return
        self._drop_entry(key)
        if self._cache_limit == 0 or entry.size > self._cache_limit:
            return
        self._entries[key] = entry
        self._store.files[key] = data
        self._cache_size += entry.size
        while self._cache_size > self._cache_limit:
            self._drop_entry(next(iter(self._entries)))

    def _drop_entry(self, key: str) -> None:
        entry = self._entries.pop(key, None)
        if entry is not None:
            self._cache_size -= entry.size
        self._store.files.pop(key, None)

    async def _evict(self, installed: str, added: CacheEntry) -> None:
        budget = None
        batch = 0
        try:
            while self._cache_size > self._cache_limit and self._entries:
                if batch == 512:
                    budget = budget or YieldBudget()
                    await budget.run()
                    batch = 0
                    continue
                batch += 1
                key = next(iter(self._entries))
                if key not in self._key_locks:
                    self._drop_entry(key)
                    continue
                async with self._key_lock.with_lock(key):
                    # A prior read may have promoted the key while we waited.
                    if (
                        self._cache_size > self._cache_limit
                        and next(iter(self._entries)) == key
                    ):
                        self._drop_entry(key)
        except asyncio.CancelledError:
            # Roll back our fill without undoing a newer write.
            if (
                self._cache_size > self._cache_limit
                and self._entries.get(installed) is added
            ):
                self._drop_entry(installed)
            raise

    @property
    def cache_size(self) -> int:
        return self._cache_size

    @property
    def cache_entries(self) -> int:
        return len(self._entries)

    @property
    def cache_limit(self) -> int:
        return self._cache_limit
