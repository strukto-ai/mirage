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
import hashlib
import json
from types import SimpleNamespace

import pytest

from mirage.cache.file.entry import CacheEntry
from mirage.cache.file.ram import RAMFileCacheStore
from mirage.concurrency.limiter import owned_task
from mirage.io.yield_budget import YieldBudget
from mirage.utils.clock import ManualClock
from mirage.workspace.snapshot.keys import CacheKey
from mirage.workspace.snapshot.state import _restore_cache


@pytest.mark.asyncio
async def test_cold_misses_leave_no_locks_and_wait_for_a_queued_write():
    cache = RAMFileCacheStore()
    for i in range(100):
        assert await cache.get(f"/missing/{i}") is None
    assert not cache._key_lock._locks
    async with cache._key_lock.with_lock("/a"):
        writer = owned_task(cache.set("/a", b"data"))
        reader = owned_task(cache.get("/a"))
        assert not reader.done()
    await writer
    assert await reader == b"data"


@pytest.mark.asyncio
@pytest.mark.parametrize("clear", [False, True], ids=["remove", "clear"])
async def test_removal_releases_bytes_metadata_and_locks(clear):
    cache = RAMFileCacheStore()
    await cache.set("/a", b"data")
    assert cache._store.files["/a"] == b"data"
    assert cache._entries["/a"].size == 4
    if clear:
        await cache.set("/b", b"more")
        await cache.clear()
    else:
        await cache.remove("/a")
    assert not cache._store.files
    assert not cache._entries
    assert not cache._key_lock._locks
    assert cache.cache_size == 0


@pytest.mark.asyncio
async def test_eviction_rechecks_the_oldest_key_after_a_queued_read():
    cache = RAMFileCacheStore(cache_limit=3)
    for key in ("/a", "/b", "/c"):
        await cache.set(key, b"x")
    async with cache._key_lock.with_lock("/a"):
        read = owned_task(cache.get("/a"))
        write = owned_task(cache.set("/d", b"yy"))
        assert not write.done()
    assert await read == b"x"
    await write
    assert await cache.sizes(["/a", "/b", "/c", "/d"]) == [1, None, None, 2]
    assert cache.cache_size == 3
    assert not cache._key_lock._locks


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["read", "old", "new"])
async def test_unchanged_entries_do_not_join_a_pending_eviction(operation):
    cache = RAMFileCacheStore(cache_limit=5)
    await cache.set("/a", b"a")
    await cache.keep_fingerprints({"/v": "v"})
    await cache.set("/x", b"x", fingerprint="new")
    async with cache._key_lock.with_lock("/a"):
        write = owned_task(cache.set("/b", b"b"))
        assert not write.done()
        pending = (
            owned_task(cache.get("/v"))
            if operation == "read"
            else owned_task(cache.keep_fingerprints({"/x": operation}))
        )
        pending.cancel()
    await write
    assert await cache.fingerprints(["/v", "/x"]) == ["v", "new"]
    assert await cache.get("/x") == b"x"
    assert await pending is None


@pytest.mark.asyncio
async def test_a_restore_ignores_invalid_sizes_before_replacing_bytes():
    cache = RAMFileCacheStore(cache_limit=2)
    await cache.set("/a", b"a")
    for size in (-1, 0, 2):
        cache.load_entry("/a", b"x", CacheEntry(size=size, cached_at=0))
    assert await cache.get("/a") == b"a"
    assert cache.cache_size == 1


@pytest.mark.asyncio
async def test_bulk_eviction_rechecks_capacity_after_yielding(monkeypatch):
    cache = RAMFileCacheStore(cache_limit=1024)
    for i in range(1024):
        await cache.set(str(i), b"x")

    async def replace(_budget):
        await cache.clear()
        await cache.set("replacement", b"y")

    monkeypatch.setattr(YieldBudget, "run", replace)
    await cache.set("large", bytes(1024))
    assert await cache.get("replacement") == b"y"
    assert cache.cache_size == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("replaced", [False, True])
async def test_cancelled_eviction_rolls_back_only_its_own_write(replaced):
    cache = RAMFileCacheStore(cache_limit=1)
    await cache.set("/a", b"x")
    async with cache._key_lock.with_lock("/a"):
        write = owned_task(cache.set("/b", b"y"))
        assert not write.done()
        if replaced:
            newer = owned_task(cache.set("/b", b"z"))
            assert not newer.done()
        write.cancel()
        with pytest.raises(asyncio.CancelledError):
            await write
    if replaced:
        await newer
        assert await cache.get("/b") == b"z"
        assert await cache.get("/a") is None
    else:
        assert await cache.sizes(["/a", "/b"]) == [1, None]
    assert cache.cache_size == 1
    assert not cache._key_lock._locks


@pytest.mark.asyncio
async def test_a_subtree_removal_drops_only_the_keys_below():
    cache = RAMFileCacheStore()
    await cache.set("/data/a.txt", b"a")
    await cache.set("/data/sub/b.txt", b"bb")
    await cache.set("/other/c.txt", b"ccc")
    await cache.set("/database/d.txt", b"d")
    await cache.remove("/data", subtree=True)
    assert await cache.exists("/database/d.txt") is True
    assert await cache.exists("/data/a.txt") is False
    assert await cache.exists("/data/sub/b.txt") is False
    assert await cache.exists("/other/c.txt") is True


@pytest.mark.asyncio
async def test_a_subtree_removal_reclaims_the_evicted_bytes():
    """Each key below goes through remove(), so the LRU accounting stays
    truthful instead of leaking the dropped entries' sizes."""
    cache = RAMFileCacheStore()
    await cache.set("/data/a.txt", b"12345")
    await cache.set("/other/c.txt", b"xy")
    await cache.remove("/data", subtree=True)
    assert cache.cache_size == 2
    assert cache.cache_entries == 1


# `asyncio.Lock.acquire` does not suspend on a free lock, and neither store
# holds the key's lock across an await, so a writer never parks on its own.
# The tests below take the lock themselves; that is what forces the writer
# to park and makes the invalidation guard observable at all.


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["set", "keep_fingerprints"])
async def test_a_cancelled_write_keeps_the_previous_entry(operation):
    # Cancellation safety, not a race: the writer is cancelled while parked
    # on the lock, so `set` unwinds through its `finally` and must leave
    # both the previous entry and the writer bookkeeping untouched. Nothing
    # else covers `_invalidation.leave` surviving a cancellation.
    cache = RAMFileCacheStore(cache_limit="64MB")
    await cache.set("/file", b"old", fingerprint="etag-old")
    async with cache._key_lock.with_lock("/file"):
        pending = owned_task(_fill(cache, operation, "/file"))
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
    assert await cache.get("/file") == b"old"
    assert cache.cache_size == 3
    assert await cache.is_fresh("/file", "etag-old")
    assert cache._invalidation._writers == {}


async def _fill(cache: RAMFileCacheStore, operation: str, key: str) -> None:
    if operation == "keep_fingerprints":
        await cache.keep_fingerprints({key: "v1"})
    else:
        await cache.set(key, b"x")


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["set", "keep_fingerprints"])
async def test_clear_while_a_writer_is_parked_discards_its_write(operation):
    cache = RAMFileCacheStore()
    async with cache._key_lock.with_lock("/large"):
        pending = owned_task(_fill(cache, operation, "/large"))
        await cache.clear()
    await pending
    assert await cache.get("/large") is None
    assert (await cache.fingerprints(["/large"]))[0] is None
    assert cache.cache_size == 0


@pytest.mark.asyncio
async def test_a_subtree_removal_while_a_writer_is_parked_discards_its_write():
    cache = RAMFileCacheStore()
    async with cache._key_lock.with_lock("/d/large"):
        pending = owned_task(cache.set("/d/large", b"x"))
        await cache.remove("/d", subtree=True)
    await pending
    assert await cache.get("/d/large") is None


@pytest.mark.asyncio
async def test_a_writer_queued_behind_a_removal_of_its_key_is_discarded():
    cache = RAMFileCacheStore()
    async with cache._key_lock.with_lock("/large"):
        first = owned_task(cache.set("/large", b"x"))
        removal = owned_task(cache.remove("/large"))
        second = owned_task(cache.set("/large", b"y"))
    await asyncio.gather(first, removal, second)
    assert await cache.get("/large") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("subtree", [False, True])
async def test_parked_fill_survives_an_unrelated_removal(subtree):
    cache = RAMFileCacheStore()
    async with cache._key_lock.with_lock("/large"):
        fill = owned_task(cache.set("/large", b"x"))
        await cache.remove("/other", subtree=subtree)
    await fill
    assert await cache.get("/large") == b"x"


@pytest.mark.asyncio
async def test_a_fill_without_a_token_is_never_fresh():
    cache = RAMFileCacheStore()
    await cache.set("/a", b"data")
    assert await cache.get_versioned("/a") == (b"data", None)
    for remote in ("etag-1", "", None, hashlib.md5(b"data").hexdigest()):
        assert not await cache.is_fresh("/a", remote)


@pytest.mark.asyncio
async def test_an_empty_token_is_stored_as_none():
    cache = RAMFileCacheStore()
    await cache.set("/a", b"data", fingerprint="")
    assert await cache.get_versioned("/a") == (b"data", None)
    assert not await cache.is_fresh("/a", "")


@pytest.mark.asyncio
async def test_a_snapshot_round_trip_preserves_both_token_states():
    # Capture and restore in one test because the pair is the contract:
    # a tokenless entry that came back holding md5(data) would read as
    # FRESH on a simple-PUT S3 object, and a token-bearing entry that came
    # back holding None would refetch forever. Both are silent.
    src = RAMFileCacheStore()
    await src.set("/none", b"data")
    await src.set("/tok", b"data", fingerprint="etag-1")
    captured = [
        {
            CacheKey.KEY: k,
            CacheKey.DATA: src._store.files[k],
            CacheKey.FINGERPRINT: e.fingerprint,
            CacheKey.TTL: e.ttl,
            CacheKey.CACHED_AT: e.cached_at,
            CacheKey.SIZE: e.size,
        }
        for k, e in src._entries.items()
    ]
    # Through JSON, because that is what a snapshot actually survives.
    for entry in captured:
        entry[CacheKey.DATA] = entry[CacheKey.DATA].decode()
    revived = json.loads(json.dumps(captured))
    for entry in revived:
        entry[CacheKey.DATA] = entry[CacheKey.DATA].encode()

    dst = RAMFileCacheStore()
    _restore_cache(SimpleNamespace(cache=dst), {"cache": {"entries": revived}})

    assert dst._entries["/none"].fingerprint is None
    assert not await dst.is_fresh("/none", hashlib.md5(b"data").hexdigest())
    assert await dst.is_fresh("/tok", "etag-1")


@pytest.mark.asyncio
@pytest.mark.parametrize("stored", ["", None])
async def test_a_restored_entry_folds_a_tokenless_spelling_like_a_write(
    stored,
):
    # The snapshot is a third entry point into the entry table, and it has to
    # agree with `set`/`add` about what "no token" is. A document is not
    # obliged to spell it the way this version does: an older writer
    # stored `""`, and an entry restored holding it would answer
    # `is_fresh(path, "")` with True where a freshly written one answers
    # False -- a false FRESH, which is the one direction that serves wrong
    # bytes.
    cache = RAMFileCacheStore()

    _restore_cache(
        SimpleNamespace(cache=cache),
        {
            "cache": {
                "entries": [
                    {
                        CacheKey.KEY: "/a",
                        CacheKey.DATA: b"x",
                        CacheKey.FINGERPRINT: stored,
                        CacheKey.TTL: None,
                        CacheKey.CACHED_AT: 0,
                        CacheKey.SIZE: 1,
                    }
                ]
            }
        },
    )
    assert cache._entries["/a"].fingerprint is None
    assert not await cache.is_fresh("/a", "")


@pytest.mark.asyncio
async def test_a_version_kept_without_bytes_is_never_read():
    cache = RAMFileCacheStore()
    await cache.keep_fingerprints({"/a": "v1"})
    assert not await cache.exists("/a")
    assert await cache.get("/a") is None
    assert not await cache.is_fresh("/a", "v1")
    assert (await cache.fingerprints(["/a"]))[0] == "v1"
    await cache.set("/a", b"read", fingerprint="v1")
    assert await cache.get("/a") == b"read"


@pytest.mark.asyncio
async def test_sizes_answer_only_live_bytes_in_key_order():
    clock = ManualClock(start=1000.0)
    cache = RAMFileCacheStore(clock=clock)
    await cache.set("/a", b"abc")
    await cache.set("/empty", b"")
    await cache.set("/old", b"x", ttl=1)
    await cache.keep_fingerprints({"/v": "v1"})
    clock.advance(10)
    keys = ["/a", "/empty", "/old", "/v", "/none"]
    assert await cache.sizes(keys) == [3, 0, None, None, None]


@pytest.mark.asyncio
async def test_a_version_never_replaces_bytes_written_since():
    cache = RAMFileCacheStore()
    await cache.set("/a", b"theirs", fingerprint="v2")
    await cache.keep_fingerprints({"/a": "v1"})
    assert await cache.get("/a") == b"theirs"
    assert (await cache.fingerprints(["/a"]))[0] == "v2"
    await cache.remove("/a")
    assert (await cache.fingerprints(["/a"]))[0] is None


@pytest.mark.asyncio
async def test_a_version_replaces_bytes_past_their_bound():
    # Past its bound the entry vouches for nothing; keep the version seen since.
    cache = RAMFileCacheStore()
    await cache.set("/a", b"old", fingerprint="v1", ttl=0)
    await cache.keep_fingerprints({"/a": "v2"})
    assert (await cache.fingerprints(["/a"]))[0] == "v2"
    assert await cache.get("/a") is None
    # The old bytes leave the store with their entry, not outside the limit.
    assert "/a" not in cache._store.files


@pytest.mark.asyncio
async def test_a_version_restamped_counts_its_size_once():
    cache = RAMFileCacheStore()
    for token in ("v1", "v2", "v3"):
        await cache.keep_fingerprints({"/a": token})
    assert cache.cache_size == len("/a") + len("v3")


@pytest.mark.asyncio
async def test_a_version_an_expiry_leaves_stays_within_the_limit():
    clock = ManualClock(start=1000.0)
    cache = RAMFileCacheStore(cache_limit=20, clock=clock)
    await cache.set("/a-long-key", b"x", fingerprint="v1234567890", ttl=1)
    await cache.keep_fingerprints({"/a-long-key": "v1234567890"})
    clock.advance(10)
    assert await cache.get("/a-long-key") is None
    assert cache.cache_size <= 20


@pytest.mark.asyncio
@pytest.mark.parametrize("kept", [True, False], ids=["kept", "not kept"])
async def test_an_expired_entry_still_answers_its_version(kept):
    # The token stays true for the bytes read, all a condition says; a
    # version kept for a conditional mount outlives its bytes, as on redis.
    clock = ManualClock(start=1000.0)
    cache = RAMFileCacheStore(clock=clock)
    await cache.set("/a", b"x", fingerprint="v1", ttl=1)
    if kept:
        await cache.keep_fingerprints({"/a": "v1"})
    clock.advance(10)
    assert not await cache.exists("/a")
    assert (await cache.fingerprints(["/a"]))[0] == "v1"
    assert await cache.get("/a") is None
    assert (await cache.fingerprints(["/a"]))[0] == ("v1" if kept else None)
    assert "/a" not in cache._store.files


@pytest.mark.asyncio
async def test_ttl_boundary_is_exact_on_the_store_clock():
    clock = ManualClock(start=1000.0)
    cache = RAMFileCacheStore(cache_limit="1MB", clock=clock)
    await cache.set("/f.txt", b"hello", ttl=10)
    clock.advance(9)
    assert await cache.exists("/f.txt") is True
    assert await cache.get("/f.txt") == b"hello"
    clock.advance(1)
    assert await cache.exists("/f.txt") is False
    assert await cache.get("/f.txt") is None
    assert cache.cache_size == 0
    assert not cache._key_lock._locks


@pytest.mark.asyncio
async def test_a_version_replaces_bytes_the_clock_expired():
    clock = ManualClock(start=1000.0)
    cache = RAMFileCacheStore(cache_limit="1MB", clock=clock)
    await cache.set("/a", b"old", fingerprint="v1", ttl=5)
    await cache.keep_fingerprints({"/a": "v2"})
    assert (await cache.fingerprints(["/a"]))[0] == "v1"
    clock.advance(5)
    await cache.keep_fingerprints({"/a": "v2"})
    assert (await cache.fingerprints(["/a"]))[0] == "v2"
    assert await cache.get("/a") is None


@pytest.mark.asyncio
async def test_versioned_read_pairs_bytes_with_their_token():
    cache = RAMFileCacheStore()
    await cache.set("/f", b"one", fingerprint="v1")
    read = await cache.get_versioned("/f")
    await cache.set("/f", b"two", fingerprint="v2")
    assert read == (b"one", "v1")
    assert await cache.get_versioned("/f") == (b"two", "v2")
    await cache.set("/f", b"")
    assert await cache.get_versioned("/f") == (b"", None)
    await cache.remove("/f")
    await cache.keep_fingerprints({"/f": "v3"})
    assert await cache.get_versioned("/f") is None
