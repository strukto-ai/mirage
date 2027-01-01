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
import gc
from collections.abc import AsyncIterator
from dataclasses import replace
from unittest.mock import AsyncMock, patch

import pytest
from fakeredis.aioredis import FakeRedis

from mirage.cache.context import publish_read, read_versioned
from mirage.cache.file.io import mutation_lock
from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index import NULL_INDEX
from mirage.cache.index.config import LookupStatus, row_json
from mirage.cache.index.constants import LISTING_TRUST_WINDOW
from mirage.cache.index.ram import RAMIndexCacheStore
from mirage.cache.index.redis import RedisIndexCacheStore
from mirage.cache.index.scope import command_scope
from mirage.cache.index.view import IndexView
from mirage.cache.manager import CacheManager
from mirage.core.api.responses import ListingBodies
from mirage.errors.types import CommandTimeoutError
from mirage.observe.context import (
    RecordingScope,
    active_records,
    recording_active,
)
from mirage.observe.record import OpRecord, RecordIndex
from mirage.types import (
    DEFAULT_READ_TTL,
    FileChangeKind,
    FileStat,
    FileType,
    PathSpec,
)
from mirage.utils.clock import ManualClock
from mirage.utils.key_prefix import mount_key


def _run(coro):
    return asyncio.run(coro)


def _stores(
    clock: ManualClock | None = None,
) -> tuple[RAMFileCacheStore, RAMIndexCacheStore]:
    return RAMFileCacheStore(clock=clock), RAMIndexCacheStore(
        ttl=600, clock=clock
    )


async def _seed(cache: RAMFileCacheStore, index: RAMIndexCacheStore) -> None:
    await cache.set("/data/arch/h.txt", b"two\n")
    await index.set_dir(
        "/data/arch",
        [
            (
                "h.txt",
                FileStat(name="h.txt", type=FileType.FILE, fingerprint="h"),
            ),
        ],
    )


async def _write_case() -> tuple[bool, bool]:
    cache, index = _stores()
    await _seed(cache, index)
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/arch/h.txt"), FileChangeKind.UPDATE
    )
    cached = await cache.exists("/data/arch/h.txt")
    listing = await index.list_dir("/data/arch")
    return cached, listing.entries is not None


def test_write_evicts_file_and_parent_listing():
    cached, listed = _run(_write_case())
    assert cached is False
    assert listed is False


@pytest.mark.asyncio
async def test_a_created_row_lives_no_longer_than_the_read_limit():
    # A store whose own lifetime is a day must not keep the listing a
    # create starts past the mount's read limit.
    clock = ManualClock(start=1000.0)
    index = RAMIndexCacheStore(ttl=86400, clock=clock)
    manager = CacheManager(RAMFileCacheStore(), index, "/data/", True)
    row = FileStat(name="new.txt", type=FileType.FILE, size=1)
    await manager.invalidate(
        PathSpec.from_str_path("/new.txt"), FileChangeKind.CREATE, row
    )
    listing = await index.list_dir("/data")
    assert listing.partial_entries == ["/data/new.txt"]
    clock.advance(DEFAULT_READ_TTL)
    assert (await index.list_dir("/data")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_a_created_row_naming_another_file_lists_the_parent_again():
    # A store that matches names without case wrote `N` for a write to `n`:
    # the row proves nothing about `n`, so the parent is listed again.
    index = RAMIndexCacheStore(ttl=600)
    old = FileStat(name="N", type=FileType.FILE, size=1)
    await index.set_dir("/data", [("N", old)])
    manager = CacheManager(RAMFileCacheStore(), index, "/data/", True)
    row = FileStat(name="N", type=FileType.FILE, size=2)
    await manager.invalidate(
        PathSpec.from_str_path("/n"), FileChangeKind.CREATE, row
    )
    assert (await index.list_dir("/data")).entries is None
    assert (await index.get("/data/n")).entry is None


async def _unlink_case() -> tuple[bool, bool, FileStat | None]:
    cache, index = _stores()
    await _seed(cache, index)
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/arch/h.txt"), FileChangeKind.DELETE, leaf=True
    )
    cached = await cache.exists("/data/arch/h.txt")
    listing = await index.list_dir("/data/arch")
    entry = await index.get("/data/arch/h.txt")
    return cached, listing.entries is not None, entry.entry


def test_unlink_evicts_file_listing_and_entry():
    cached, listed, entry = _run(_unlink_case())
    assert cached is False
    assert listed is False
    assert entry is None


async def _local_case() -> tuple[bool, bool]:
    cache, index = _stores()
    await _seed(cache, index)
    manager = CacheManager(cache, index, "/data/", False)
    await manager.invalidate(
        PathSpec.from_str_path("/arch/h.txt"), FileChangeKind.UPDATE
    )
    cached = await cache.exists("/data/arch/h.txt")
    listing = await index.list_dir("/data/arch")
    return cached, listing.entries is not None


def test_local_mount_keeps_file_cache_but_invalidates_index():
    cached, listed = _run(_local_case())
    assert cached is True
    assert listed is False


async def _pathspec_case() -> bool:
    cache, index = _stores()
    await _seed(cache, index)
    manager = CacheManager(cache, index, "/data/", True)
    spec = PathSpec(
        vfs_path=mount_key("/data/arch/h.txt", "/data/"),
        virtual="/data/arch/h.txt",
        directory="/data/arch",
    )
    await manager.invalidate(spec, FileChangeKind.UPDATE)
    return await cache.exists("/data/arch/h.txt")


def test_pathspec_input_maps_to_virtual_key():
    assert _run(_pathspec_case()) is False


def _spec(path: str = "/data/x.txt") -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, "/data/"), virtual=path, directory="/data/"
    )


async def _cached_size_case(data: bytes) -> int | None:
    cache, index = _stores()
    await cache.set("/data/x.txt", data)
    manager = CacheManager(cache, index, "/data/", True)
    return (await manager.cached_sizes([_spec()]))[0]


def test_cached_size_reports_the_length():
    assert _run(_cached_size_case(b"cached")) == 6


def test_cached_size_of_an_empty_render_is_zero_not_none():
    size = _run(_cached_size_case(b""))
    assert size == 0, (
        "an empty cached render has a known size; None would read as "
        "unknown and reach ls -l and stat as a missing size"
    )


async def _cached_size_miss_case() -> int | None:
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    return (await manager.cached_sizes([_spec()]))[0]


def test_cached_size_miss_returns_none():
    assert _run(_cached_size_miss_case()) is None


async def _cached_sizes_case() -> list[int | None]:
    cache, index = _stores()
    await cache.set("/data/x.txt", b"cached")
    await cache.set("/data/e.txt", b"")
    manager = CacheManager(cache, index, "/data/", True)
    paths = ["/data/x.txt", "/data/miss.txt", "/data/e.txt", "/other/x.txt"]
    return await manager.cached_sizes([_spec(p) for p in paths])


def test_cached_sizes_answer_each_path_in_order():
    assert _run(_cached_sizes_case()) == [6, None, 0, None]


async def _no_index_case() -> bool:
    cache, _ = _stores()
    await cache.set("/data/a.txt", b"x")
    manager = CacheManager(cache, NULL_INDEX, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/a.txt"), FileChangeKind.UPDATE
    )
    return await cache.exists("/data/a.txt")


def test_null_index_is_tolerated():
    assert _run(_no_index_case()) is False


async def _drop_case() -> tuple[bool, bool, LookupStatus]:
    cache, index = _stores()
    await _seed(cache, index)
    await cache.set("/other/keep.txt", b"safe\n")
    manager = CacheManager(cache, index, "/data/", True)
    await manager.drop()
    return (
        await cache.exists("/data/arch/h.txt"),
        await cache.exists("/other/keep.txt"),
        (await index.list_dir("/data/arch")).status,
    )


def test_drop_evicts_this_mount_only():
    """A path-unknown mutation drops the bodies under the mount without
    reaching into a neighbouring mount's keyspace, and expires the
    listings rather than clearing them, so a backend whose index is its
    listing can tell the drop from an empty folder."""
    assert _run(_drop_case()) == (False, True, LookupStatus.EXPIRED)


async def _drop_local_case() -> bool:
    cache, index = _stores()
    await _seed(cache, index)
    manager = CacheManager(cache, index, "/data/", False)
    await manager.drop()
    return await cache.exists("/data/arch/h.txt")


def test_drop_leaves_a_non_caching_mount_alone():
    """A mount that does not cache reads owns no entries here, so the
    keys under its prefix belong to whoever put them there."""
    assert _run(_drop_local_case()) is True


async def _drop_root_case() -> tuple[str, bool, bool]:
    cache, index = _stores()
    await cache.set("/a.txt", b"x")
    await cache.set("/sub/b.txt", b"y")
    manager = CacheManager(cache, index, "/", True)
    await manager.drop()
    return (
        manager._prefix,
        await cache.exists("/a.txt"),
        await cache.exists("/sub/b.txt"),
    )


def test_drop_reaches_every_key_on_a_root_mount():
    """A root mount strips to the empty prefix, so the eviction argument
    is "/" and matches every key rather than nothing."""
    prefix, a, b = _run(_drop_root_case())
    assert prefix == ""
    assert a is False
    assert b is False


async def _ancestors_case() -> tuple[bool, bool, bool]:
    cache, index = _stores()
    for directory in ("/data", "/data/a", "/data/a/b"):
        await index.set_dir(directory, [])
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/a/b/c.txt"), FileChangeKind.UPDATE
    )
    return (
        (await index.list_dir("/data")).entries is not None,
        (await index.list_dir("/data/a")).entries is not None,
        (await index.list_dir("/data/a/b")).entries is not None,
    )


def test_a_change_drops_every_listing_up_to_the_mount_root():
    """One put materializes every missing level of the key, so every
    listing above the written file gained an entry."""
    assert _run(_ancestors_case()) == (False, False, False)


async def _ancestors_root_mount_case() -> tuple[bool, bool]:
    cache, index = _stores()
    for directory in ("/", "/a"):
        await index.set_dir(directory, [])
    manager = CacheManager(cache, index, "/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/a/b/c.txt"), FileChangeKind.UPDATE
    )
    return (
        (await index.list_dir("/")).entries is not None,
        (await index.list_dir("/a")).entries is not None,
    )


def test_a_change_reaches_the_root_listing():
    root, a = _run(_ancestors_root_mount_case())
    assert root is False
    assert a is False


async def _subtree_case() -> tuple[bool, bool, bool, bool]:
    cache, index = _stores()
    await cache.set("/data/chan/day/chat.jsonl", b"one\n")
    await cache.set("/data/chan/day/files/a.png", b"png")
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await index.set_dir("/data/chan/day", [("chat.jsonl", entry)])
    await index.set_dir("/data/chan/day/files", [("a.png", entry)])
    await index.set_dir("/data/chan", [("day", entry)])
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/chan/day"), FileChangeKind.UNKNOWN
    )
    return (
        await cache.exists("/data/chan/day/files/a.png"),
        (await index.list_dir("/data/chan/day")).entries is not None,
        (await index.list_dir("/data/chan/day/files")).entries is not None,
        (await index.list_dir("/data/chan")).entries is not None,
    )


def test_an_unknown_change_drops_nested_bodies_and_listings():
    body, own, nested, parent = _run(_subtree_case())
    assert body is False
    assert own is False
    assert nested is False
    assert parent is False


async def _write_leaves_subtree_case() -> bool:
    cache, index = _stores()
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await index.set_dir("/data/chan/day/files", [("a.png", entry)])
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/chan/day"), FileChangeKind.UPDATE
    )
    return (await index.list_dir("/data/chan/day/files")).entries is not None


def test_write_does_not_reach_into_the_subtree():
    assert _run(_write_leaves_subtree_case()) is True


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "ram-no-bodies", "redis"])
async def test_removing_a_folder_drops_what_is_cached_beneath_it(kind):
    client = FakeRedis() if kind == "redis" else None
    index = (
        RedisIndexCacheStore(client=client, key_prefix="remove:")
        if client is not None
        else RAMIndexCacheStore(ttl=600)
    )
    cache = None if kind == "ram-no-bodies" else RAMFileCacheStore()
    try:
        if cache is not None:
            await cache.set("/data/dir/sub/f", b"old\n")
            await cache.set("/data/dir2/x", b"keep\n")
        await index.set_dir("/data/dir/sub", [("f", _entry("f"))])
        await index.set_dir("/data/dirx", [("y", _entry("y"))])
        await index.set_dir("/data", [("other", _entry("other"))])
        manager = CacheManager(cache, index, "/data/", cache is not None)
        await manager.invalidate(
            PathSpec.from_str_path("/data/dir"), FileChangeKind.DELETE
        )
        assert (
            await index.list_dir("/data/dir/sub")
        ).status == LookupStatus.NOT_FOUND
        assert (await index.list_dir("/data")).entries is None
        assert (await index.list_dir("/data/dirx")).entries == ["/data/dirx/y"]
        if cache is not None:
            assert await cache.exists("/data/dir/sub/f") is False
            assert await cache.exists("/data/dir2/x") is True
    finally:
        if client is not None:
            await client.aclose()


@pytest.mark.asyncio
async def test_removing_a_file_does_unlink_work_and_nothing_more():
    cache, index = _stores()
    await cache.set("/data/d/f", b"f")
    await cache.set("/data/d/g", b"g")
    await cache.set("/data/e/h", b"h")
    await index.set_dir(
        "/data",
        [
            (
                name,
                FileStat(name=name, type=FileType.DIRECTORY, fingerprint=name),
            )
            for name in ("d", "e")
        ],
    )
    await index.set_dir("/data/d", [("f", _entry("f")), ("g", _entry("g"))])
    await index.set_dir("/data/e", [("h", _entry("h"))])
    manager = CacheManager(cache, index, "/data/", True)
    with (
        patch.object(cache, "remove", wraps=cache.remove) as evict,
        patch.object(
            index, "invalidate_prefix", wraps=index.invalidate_prefix
        ) as drop,
        patch.object(
            index, "holds_subtree", wraps=index.holds_subtree
        ) as probe,
    ):
        await manager.invalidate(
            PathSpec.from_str_path("/data/d/f"), FileChangeKind.DELETE
        )
    assert await cache.exists("/data/d/f") is False
    assert await cache.exists("/data/d/g") is True
    assert await cache.exists("/data/e/h") is True
    assert (await index.list_dir("/data")).partial_entries == ["/data/e"]
    assert {key: row.type for key, row in (await index.entries()).items()} == {
        "/data/e": FileType.DIRECTORY,
        "/data/d/g": FileType.FILE,
        "/data/e/h": FileType.FILE,
    }
    assert (await index.list_dir("/data/d")).entries is None
    assert (await index.list_dir("/data/e")).entries == ["/data/e/h"]
    assert not any(c.kwargs.get("subtree") for c in evict.call_args_list)
    assert drop.call_count == 0
    assert probe.call_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["probe", "drop"])
async def test_a_failed_removal_still_drops_the_body_and_listings(stage):
    cache, index = _stores()
    await cache.set("/data/d/f", b"f")
    for directory in ("/data/d", "/data/d/f"):
        await index.set_dir(directory, [])
    method = "holds_subtree" if stage == "probe" else "invalidate_prefix"
    error = RuntimeError("registry recovery failed")
    manager = CacheManager(cache, index, "/data/", True)
    with patch.object(index, method, AsyncMock(side_effect=error)):
        with pytest.raises(RuntimeError) as caught:
            await manager.invalidate(
                PathSpec.from_str_path("/data/d/f"), FileChangeKind.DELETE
            )
    assert caught.value is error
    assert await cache.exists("/data/d/f") is False
    for directory in ("/data/d", "/data/d/f"):
        assert (await index.list_dir(directory)).entries is None


async def _prefix_lookalike_case() -> bool:
    cache, index = _stores()
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await index.set_dir("/d/day", [("chat.jsonl", entry)])
    manager = CacheManager(cache, index, "/d/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/day"), FileChangeKind.DELETE, leaf=True
    )
    return (await index.list_dir("/d/day")).entries is not None


def test_a_relative_path_that_looks_prefixed_is_still_prefixed():
    # "/day" starts with the "/d" prefix as characters while naming
    # something else; reading it as absolute evicted "/day" and left
    # "/d/day" cached, which is an eviction that hits no key.
    assert _run(_prefix_lookalike_case()) is False


def _entry(name: str = "a") -> FileStat:
    return FileStat(name=name, type=FileType.FILE, fingerprint=name)


async def _waits_for_the_lock(cache: RAMFileCacheStore, view) -> bool:
    lock = mutation_lock(cache)
    await lock.acquire()
    call = asyncio.ensure_future(view.list_dir("/data"))
    try:
        await asyncio.sleep(0.02)
        waited = not call.done()
        lock.release()
        await asyncio.wait_for(call, 1)
        return waited
    finally:
        if lock.locked():
            lock.release()
        await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
async def test_scope_index_is_one_view_per_store():
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    assert manager.scope_index() is manager.scope_index()


@pytest.mark.asyncio
async def test_scope_index_without_a_file_cache_is_the_raw_store():
    _, index = _stores()
    manager = CacheManager(None, index, "/data/", True)
    assert manager.scope_index() is index


@pytest.mark.asyncio
async def test_the_locked_index_without_a_file_cache_is_the_raw_store():
    _, index = _stores()
    manager = CacheManager(None, index, "/data/", True)
    assert manager._locked_index() is index


@pytest.mark.asyncio
async def test_the_locked_index_is_never_memoized_nor_shared():
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    locked = manager._locked_index()
    assert isinstance(locked, IndexView)
    assert locked is not manager._locked_index()
    assert locked is not manager.scope_index()
    assert await _waits_for_the_lock(cache, manager.scope_index())


@pytest.mark.asyncio
async def test_a_write_through_the_locked_view_counts_for_the_shared_one():
    # A glob writes through its own locked view; the command's later ls
    # through the shared view must trust that same write.
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    async with command_scope():
        await manager._locked_index().set_dir("/data", [])
        assert manager.listing_trusted("/data") is True
        assert manager.listing_trusted("/data/other") is False


@pytest.mark.asyncio
async def test_a_write_before_the_command_does_not_count():
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    await manager.scope_index().set_dir("/data", [])
    async with command_scope():
        assert manager.listing_trusted("/data") is False


@pytest.mark.asyncio
@pytest.mark.parametrize("producer", ["none", "earlier", "later"])
async def test_a_listing_another_command_fetched_is_not_this_ones(producer):
    # Fetched while this command runs, but by no command or by another
    # session's, started before or after this one: its miss is no proof.
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    ready, release = asyncio.Event(), asyncio.Event()

    async def note():
        ready.set()
        await release.wait()
        await manager.scope_index().set_dir("/data", [])

    async def produce():
        if producer == "none":
            await note()
        else:
            async with command_scope():
                await note()

    early = None if producer == "later" else asyncio.create_task(produce())
    if early is not None:
        await ready.wait()
    async with command_scope():
        task = early or asyncio.create_task(produce())
        await ready.wait()
        release.set()
        await task
        assert manager.listed_this_command("/data") is False


@pytest.fixture
def clock() -> ManualClock:
    return ManualClock(start=100.0)


@pytest.mark.asyncio
async def test_outside_a_command_a_listing_is_trusted_for_the_window(clock):
    cache, index = _stores(clock)
    manager = CacheManager(cache, index, "/data/", True)
    await manager.scope_index().set_dir("/data", [])
    clock.advance(LISTING_TRUST_WINDOW - 0.01)
    assert manager.listing_trusted("/data") is True
    assert manager.listing_trusted("/data/other") is False
    clock.advance(0.02)
    assert manager.listing_trusted("/data") is False


@pytest.mark.asyncio
async def test_inside_a_command_the_window_does_not_apply(clock):
    # A listing the previous command fetched a moment ago is still re-listed by
    # the next one: the window is only for reads that belong to no command.
    cache, index = _stores(clock)
    manager = CacheManager(cache, index, "/data/", True)
    await manager.scope_index().set_dir("/data", [])
    clock.advance(0.01)
    async with command_scope():
        assert manager.listing_trusted("/data") is False
        await manager.scope_index().set_dir("/data", [])
        clock.advance(LISTING_TRUST_WINDOW * 10)
        assert manager.listing_trusted("/data") is True


@pytest.mark.asyncio
async def test_version_checks_out_of_their_window_are_dropped_past_the_bound(
    clock, monkeypatch
):
    # A check serves only a caller inside its window, so once the map is
    # full the stale entries are dead weight; dropping one costs at most
    # another check, never a stale listing.
    monkeypatch.setattr("mirage.cache.manager.CHECKED_LIMIT", 4, raising=False)
    cache, index = _stores(clock)
    manager = CacheManager(cache, index, "/data/", True)

    async def check() -> str:
        return "V"

    for n in range(4):
        assert (
            await manager.checked_version(f"/data/old{n}", "V", check) == "V"
        )
    clock.advance(LISTING_TRUST_WINDOW + 0.01)
    assert await manager.checked_version("/data/new", "V", check) == "V"
    assert list(manager._checked) == ["/data/new"]


@pytest.mark.asyncio
async def test_a_late_older_check_never_replaces_a_newer_memo(clock):
    # Check A is sent and stalls; once it is out of the window a caller
    # sends check B, which answers V2 first. A then lands with V1, the
    # head it saw before the move. Recording A would put the memo back to
    # V1: a listing stored at V2 would be re-checked, and one stored at V1
    # served as current.
    cache, index = _stores(clock)
    manager = CacheManager(cache, index, "/data/", True)
    release = asyncio.Event()
    asked: list[str] = []

    async def check_a() -> str:
        await release.wait()
        return "V1"

    def answer(version: str):
        async def check() -> str:
            asked.append(version)
            return version

        return check

    first = asyncio.create_task(
        manager.checked_version("/data", "V0", check_a)
    )
    await asyncio.sleep(0)
    clock.advance(LISTING_TRUST_WINDOW + 0.01)
    assert await manager.checked_version("/data", "V0", answer("V2")) == "V2"
    release.set()
    assert await first == "V1"
    asked.clear()
    assert await manager.checked_version("/data", "V2", answer("V3")) == "V2"
    assert asked == []
    assert await manager.checked_version("/data", "V1", answer("V4")) == "V4"
    assert asked == ["V4"]


@pytest.mark.asyncio
async def test_a_recent_answer_refuses_the_listing_it_refused_without_asking(
    clock,
):
    # A listing stored at V1 that the backend answered V2 for stays
    # refused inside the window: nothing about that listing changed, so
    # asking again would only repeat the answer. Another stored version,
    # or the same one past the window, is asked.
    cache, index = _stores(clock)
    manager = CacheManager(cache, index, "/data/", True)
    asked: list[str] = []

    def answer(version: str):
        async def check() -> str:
            asked.append(version)
            return version

        return check

    assert await manager.checked_version("/data", "V1", answer("V2")) == "V2"
    assert await manager.checked_version("/data", "V1", answer("V3")) == "V2"
    assert asked == ["V2"]
    assert await manager.checked_version("/data", "V0", answer("V4")) == "V4"
    assert asked == ["V2", "V4"]
    clock.advance(LISTING_TRUST_WINDOW + 0.01)
    assert await manager.checked_version("/data", "V0", answer("V5")) == "V5"
    assert asked == ["V2", "V4", "V5"]


def _probed() -> FileStat:
    return FileStat(name="h.txt", size=4, type=FileType.FILE)


@pytest.mark.asyncio
async def test_a_probed_stat_is_served_for_the_rest_of_its_command_only():
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    path = PathSpec.from_str_path("/data/arch/h.txt")
    stat = _probed()
    async with command_scope():
        manager.note_probed(path, stat)
        assert manager.probed_stat(path) is stat
        assert (
            manager.probed_stat(PathSpec.from_str_path("/data/arch/other"))
            is None
        )
    assert manager.probed_stat(path) is None
    async with command_scope():
        assert manager.probed_stat(path) is None


@pytest.mark.asyncio
async def test_a_probe_outside_a_command_is_never_served():
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    path = PathSpec.from_str_path("/data/arch/h.txt")
    manager.note_probed(path, _probed())
    assert manager.probed_stat(path) is None


async def _write(manager: CacheManager, index) -> None:
    await manager.invalidate(
        PathSpec.from_str_path("/data/elsewhere"), FileChangeKind.UPDATE
    )


async def _unlink(manager: CacheManager, index) -> None:
    await manager.invalidate(
        PathSpec.from_str_path("/data/elsewhere"),
        FileChangeKind.DELETE,
        leaf=True,
    )


async def _subtree(manager: CacheManager, index) -> None:
    await manager.invalidate(
        PathSpec.from_str_path("/data/elsewhere"), FileChangeKind.UNKNOWN
    )


async def _remove(manager: CacheManager, index) -> None:
    await manager.invalidate(
        PathSpec.from_str_path("/data/elsewhere"), FileChangeKind.DELETE
    )


async def _past(manager: CacheManager, index) -> None:
    await manager.drop()


async def _relisted_gone(manager: CacheManager, index) -> None:
    view = manager.scope_index()
    await view.set_dir(
        "/data/arch",
        [
            (
                "h.txt",
                FileStat(name="h.txt", type=FileType.FILE, fingerprint="h"),
            ),
        ],
    )
    await view.set_dir("/data/arch", [])


# Every entry point that drops cached state: a write the command makes, a drop
# after a write past the dispatcher (native code, a remote runtime line, a
# path-less CLI mutation), and a re-list that found the file gone. Each one
# means the backend may no longer match what the probe saw.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "drop",
    [_write, _unlink, _subtree, _remove, _past, _relisted_gone],
)
async def test_every_cache_drop_in_the_command_retires_its_probed_stats(drop):
    cache, index = _stores()
    told: list[str | None] = []
    manager = CacheManager(
        cache,
        index,
        "/data/",
        True,
        on_gone=_ignore_gone,
        forget=lambda path, kind: told.append(path),
    )
    path = PathSpec.from_str_path("/data/arch/h.txt")
    async with command_scope():
        manager.note_probed(path, _probed())
        assert manager.probed_stat(path) is not None
        await drop(manager, index)
        assert manager.probed_stat(path) is None
        # What the mount's client keeps goes with them.
        assert told


async def _ignore_gone(_gone) -> None:
    return None


@pytest.mark.asyncio
async def test_a_change_names_its_path_to_what_the_client_keeps():
    cache, index = _stores()
    told: list[tuple[str | None, FileChangeKind]] = []
    manager = CacheManager(
        cache,
        index,
        "/data/",
        True,
        forget=lambda path, kind: told.append((path, kind)),
    )
    await _write(manager, index)
    await _remove(manager, index)
    await manager.drop()
    assert told == [
        ("elsewhere", FileChangeKind.UPDATE),
        ("elsewhere", FileChangeKind.DELETE),
        (None, FileChangeKind.UNKNOWN),
    ]


@pytest.mark.asyncio
async def test_probed_stats_of_finished_commands_age_out_past_the_bound(
    monkeypatch,
):
    # Only the probing command can be served an answer, so the oldest
    # entries go first; dropping one costs at most a backend stat, never a
    # wrong answer.
    monkeypatch.setattr("mirage.cache.manager.PROBED_LIMIT", 4)
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    for n in range(6):
        async with command_scope():
            manager.note_probed(
                PathSpec.from_str_path(f"/data/old{n}"), _probed()
            )
    async with command_scope():
        mine = PathSpec.from_str_path("/data/mine")
        manager.note_probed(mine, _probed())
        assert manager.probed_stat(mine) is not None
        assert list(manager._probed) == [
            "/data/old3",
            "/data/old4",
            "/data/old5",
            "/data/mine",
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize("scoped", [False, True])
async def test_an_overlapping_probe_belongs_only_to_its_command(scoped):
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    path = PathSpec.from_str_path("/data/arch/h.txt")
    ready, release = asyncio.Event(), asyncio.Event()

    async def note():
        ready.set()
        await release.wait()
        manager.note_probed(path, _probed())

    async def produce():
        if scoped:
            async with command_scope():
                await note()
        else:
            await note()

    producer = asyncio.create_task(produce())
    await ready.wait()
    async with command_scope():
        release.set()
        await producer
        assert manager.probed_stat(path) is None


@pytest.mark.asyncio
async def test_one_large_command_keeps_only_its_newest_probes(monkeypatch):
    # A walk probes each file just before it reads it, so the newest answers
    # are the ones it asks for; the map stays at the bound however large the
    # walk, during it and after it.
    monkeypatch.setattr("mirage.cache.manager.PROBED_LIMIT", 4)
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    async with command_scope():
        for n in range(64):
            manager.note_probed(
                PathSpec.from_str_path(f"/data/f{n}"), _probed()
            )
        assert len(manager._probed) == 4
        assert manager.probed_stat(PathSpec.from_str_path("/data/f63"))
        assert manager.probed_stat(PathSpec.from_str_path("/data/f0")) is None
        manager.note_probed(PathSpec.from_str_path("/data/f60"), _probed())
        assert list(manager._probed)[-1] == "/data/f60"
    assert len(manager._probed) == 4


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "interference", ["none", "write", "replace", "unmount"]
)
async def test_retained_fallback_row_is_fenced(interference):
    cache, index = _stores()
    owns = [True]
    manager = CacheManager(
        cache, index, "/data/", True, owns_path=lambda _: owns[0]
    )
    old = FileStat(name="a", type=FileType.FILE, fingerprint="old")
    new = replace(old, fingerprint="confirmed")
    await index.set_dir("/data", [("a", old)])
    listing = await index.list_dir("/data")
    old = (await index.get("/data/a")).entry
    generation = manager.generation
    async with manager.mutation():
        pending = asyncio.create_task(
            manager.retain_resolved_entry(
                PathSpec.from_str_path("/data/a"),
                generation,
                row_json(old),
                new,
            )
        )
        await asyncio.sleep(0)
        assert not pending.done()
        if interference == "write":
            await manager.invalidate(
                PathSpec.from_str_path("/data/a"), FileChangeKind.UPDATE
            )
        elif interference == "replace":
            await index.put("/data/a", replace(old, fingerprint="newer"))
        elif interference == "unmount":
            owns[0] = False
    await pending
    row = (await index.get("/data/a")).entry
    if interference == "none":
        assert row.fingerprint == new.fingerprint
        assert await index.list_dir("/data") == listing
    elif interference == "replace":
        assert row.fingerprint == "newer"
    else:
        assert row is None or row.fingerprint == "old"


@pytest.mark.asyncio
@pytest.mark.parametrize("interference", ["replace", "delete"])
async def test_retention_cannot_overwrite_a_peer_workspace(
    monkeypatch, interference
):
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True)
    peer = CacheManager(RAMFileCacheStore(), index, "/data/", True)
    path = PathSpec.from_str_path("/data/a")
    old = FileStat(name="a", type=FileType.FILE, fingerprint="old")
    latest = replace(old, size=9)
    await index.put(path.virtual, old)
    original_get = index.get
    original_replace = index.replace_if_unchanged
    interferences = 0

    async def interfere():
        nonlocal interferences
        interferences += 1
        async with peer.mutation():
            view = peer._locked_index()
            if interference == "replace":
                await view.put(path.virtual, latest)
            else:
                await view.invalidate_entry(path.virtual)

    async def stale_get(key):
        result = await original_get(key)
        await interfere()
        return result

    async def raced_replace(key, predecessor, replacement):
        await interfere()
        return await original_replace(key, predecessor, replacement)

    monkeypatch.setattr(index, "get", stale_get)
    monkeypatch.setattr(index, "replace_if_unchanged", raced_replace)
    await manager.retain_resolved_entry(
        path,
        manager.generation,
        row_json(old),
        replace(old, fingerprint="confirmed"),
    )
    assert interferences == 1
    result = (await original_get(path.virtual)).entry
    assert result == (latest if interference == "replace" else None)


@pytest.mark.asyncio
@pytest.mark.parametrize("fingerprint", ["verified", None])
async def test_fill_keeps_exact_read_fact_without_observing(fingerprint):
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(), "/s3/", True)
    data = b"payload"

    async def fetch():
        assert not recording_active()
        publish_read("/s3/a.txt", data, fingerprint)
        publish_read("/s3/a.txt", b"foreign", "wrong")
        return data

    assert (
        await manager.fill(PathSpec.from_str_path("/s3/a.txt", "a.txt"), fetch)
        is data
    )
    assert await cache.is_fresh("/s3/a.txt", "verified") is (
        fingerprint is not None
    )
    assert not await cache.is_fresh("/s3/a.txt", "wrong")
    assert not recording_active()


@pytest.mark.asyncio
async def test_concurrent_fills_cannot_borrow_a_same_path_token():
    caches = [RAMFileCacheStore(), RAMFileCacheStore()]
    managers = [
        CacheManager(cache, RAMIndexCacheStore(), "/s3/", True)
        for cache in caches
    ]
    first_ready, release = asyncio.Event(), asyncio.Event()
    data = [b"first", b"other"]

    async def first():
        publish_read("/s3/a.txt", data[0], "first-token")
        first_ready.set()
        await release.wait()
        return data[0]

    async def second():
        await first_ready.wait()
        publish_read("/s3/a.txt", data[1], "other-token")
        release.set()
        return data[1]

    await asyncio.gather(
        managers[0].fill(PathSpec.from_str_path("/s3/a.txt", "a.txt"), first),
        managers[1].fill(PathSpec.from_str_path("/s3/a.txt", "a.txt"), second),
    )
    assert await caches[0].is_fresh("/s3/a.txt", "first-token")
    assert await caches[1].is_fresh("/s3/a.txt", "other-token")


@pytest.mark.asyncio
async def test_failed_fact_capture_does_not_leak_into_next_fill():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(), "/s3/", True)
    data = b"payload"

    async def failing():
        publish_read("/s3/a.txt", data, "orphan")
        raise ValueError("failed fetch")

    with pytest.raises(ValueError, match="failed fetch"):
        await manager.fill(
            PathSpec.from_str_path("/s3/a.txt", "a.txt"), failing
        )
    assert not await cache.exists("/s3/a.txt")
    await manager.fill(
        PathSpec.from_str_path("/s3/a.txt", "a.txt"),
        AsyncMock(return_value=data),
    )
    assert not await cache.is_fresh("/s3/a.txt", "orphan")


@pytest.mark.asyncio
async def test_a_cold_read_bigger_than_the_cache_is_not_kept():
    cache = RAMFileCacheStore(cache_limit=10)
    index = RAMIndexCacheStore(ttl=600)
    await cache.set("/data/warm", b"abc")
    manager = CacheManager(cache, index, "/data/", True)

    fetch = AsyncMock(return_value=b"x" * 11)
    assert await manager.fill(_spec("/data/big"), fetch) == b"x" * 11
    assert not await cache.exists("/data/big")
    assert await cache.get("/data/warm") == b"abc"


@pytest.mark.asyncio
async def test_a_cold_read_the_store_refuses_still_returns_its_bytes(
    refusing_store,
):
    manager = CacheManager(
        refusing_store(), RAMIndexCacheStore(ttl=600), "/data/", True
    )

    fetch = AsyncMock(return_value=b"hello")
    assert await manager.fill(_spec("/data/a"), fetch) == b"hello"


@pytest.mark.asyncio
async def test_a_write_keeps_its_bytes_with_their_token_and_the_bound():
    cache = RAMFileCacheStore()
    manager = CacheManager(
        cache, RAMIndexCacheStore(ttl=600), "/s3/", True, read_ttl=45
    )
    await manager.keep_written(_spec("/s3/f.txt"), b"hello", "etag")
    assert await cache.get("/s3/f.txt") == b"hello"
    assert await cache.is_fresh("/s3/f.txt", "etag") is True
    assert cache._entries["/s3/f.txt"].ttl == 45


@pytest.mark.asyncio
async def test_a_write_keeps_nothing_on_a_mount_that_does_not_cache():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/s3/", False)
    await manager.keep_written(_spec("/s3/f.txt"), b"hello", None)
    assert await cache.exists("/s3/f.txt") is False


@pytest.mark.asyncio
async def test_a_write_bigger_than_the_cache_drops_the_stale_copy():
    cache = RAMFileCacheStore(cache_limit=10)
    await cache.set("/s3/warm", b"abc")
    await cache.set("/s3/big", b"old")
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/s3/", True)
    await manager.keep_written(_spec("/s3/big"), b"x" * 11, None)
    assert await cache.exists("/s3/big") is False
    assert await cache.get("/s3/warm") == b"abc"


# The write landed: a refused fill, or a refused drop too, is no failure,
# and the stale copy goes when it can.
@pytest.mark.asyncio
@pytest.mark.parametrize("down", [False, True])
async def test_a_write_the_store_refuses_never_fails(refusing_store, down):
    cache = refusing_store(down)
    await RAMFileCacheStore.set(cache, "/s3/f", b"old")
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/s3/", True)
    await manager.keep_written(_spec("/s3/f"), b"new", None)
    assert await cache.exists("/s3/f") is down


@pytest.mark.asyncio
async def test_a_line_is_indexed_a_bounded_number_of_times(monkeypatch):
    # One index per line, absorbing only new records; one per write was quadratic.
    built: list[int] = []
    real = RecordIndex.__init__

    def counted(self, records):
        built.append(len(records))
        real(self, records)

    monkeypatch.setattr(RecordIndex, "__init__", counted)
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(), "/data/", True
    )
    path = _spec("/data/f")
    scope = RecordingScope()
    try:
        records = active_records()
        for i in range(50):
            records.append(
                OpRecord(
                    op="write",
                    path="/data/f",
                    source="s3",
                    bytes=1,
                    timestamp=0,
                    duration_ms=0,
                    fingerprint=f"v{i}",
                )
            )
            assert await manager.read_versions([path]) == [f"v{i}"]
    finally:
        scope.close()
    assert len(built) < 3, built


async def _repeated_mount_case(prefix: str) -> None:
    index = RAMIndexCacheStore(ttl=600)
    manager = CacheManager(None, index, prefix, True)
    directory = prefix + prefix + "/a"
    ancestors = [prefix, prefix + prefix, directory]
    for ancestor in ancestors:
        await index.set_dir(ancestor, [])
    await index.set_dir(prefix + "/unrelated", [])
    path = PathSpec(
        vfs_path=directory[len(prefix) :].strip("/") + "/b.txt",
        virtual=directory + "/b.txt",
        directory=directory,
    )
    await manager.invalidate(path, FileChangeKind.UPDATE)
    for ancestor in ancestors:
        assert (await index.list_dir(ancestor)).entries is None
    assert (await index.list_dir(prefix + "/unrelated")).entries is not None


@pytest.mark.parametrize("prefix", ["/data", "/nested/data"])
def test_ancestor_eviction_with_repeated_mount_name(prefix: str):
    _run(_repeated_mount_case(prefix))


@pytest.mark.asyncio
async def test_write_preserves_sibling_rows_without_listing_trust():
    cache, index = _stores()
    a = FileStat(name="a", type=FileType.FILE)
    b = FileStat(name="b", type=FileType.FILE)
    await index.set_dir("/data/dir", [("a", a), ("b", b)], version="v1")
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/dir/a"), FileChangeKind.UPDATE
    )
    assert (await index.get("/data/dir/a")).entry is None
    assert (await index.get("/data/dir/b")).entry == b
    assert (await index.list_dir("/data/dir")).partial_entries == [
        "/data/dir/b"
    ]
    assert not manager.listing_trusted("/data/dir")


@pytest.mark.asyncio
async def test_ancestor_mutation_preserves_unrelated_branches():
    cache, index = _stores()
    branch = FileStat(name="dir", type=FileType.DIRECTORY)
    sibling = FileStat(name="keep", type=FileType.DIRECTORY)
    await index.set_dir("/data", [("dir", branch), ("keep", sibling)])
    manager = CacheManager(cache, index, "/data/", True)
    await manager.invalidate(
        PathSpec.from_str_path("/dir/new/a"), FileChangeKind.UPDATE
    )
    assert (await index.get("/data/dir")).entry is None
    assert (await index.get("/data/keep")).entry == sibling
    assert (await index.list_dir("/data")).partial_entries == ["/data/keep"]


class _Fetches:
    """A cold read that waits for its release and counts its calls."""

    def __init__(self, *answers: bytes, token: str | None = None) -> None:
        self.answers = list(answers)
        self.token = token
        self.calls = 0
        self.release = asyncio.Event()

    async def __call__(self) -> bytes:
        answer = self.answers[min(self.calls, len(self.answers) - 1)]
        self.calls += 1
        await self.release.wait()
        publish_read("/data/a", answer, self.token)
        return answer


@pytest.mark.asyncio
async def test_concurrent_cold_fills_of_one_file_share_one_fetch():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/data/", True)
    fetch = _Fetches(b"payload")
    fills = [
        asyncio.ensure_future(manager.fill(_spec("/data/a"), fetch))
        for _ in range(3)
    ]
    await asyncio.sleep(0)
    fetch.release.set()
    assert await asyncio.gather(*fills) == [b"payload"] * 3
    assert fetch.calls == 1
    assert await cache.get("/data/a") == b"payload"


def _listing_manager() -> tuple[
    CacheManager, RAMFileCacheStore, ListingBodies
]:
    cache, index = _stores()
    manager = CacheManager(cache, index, "/data/", True, listing_bodies=True)
    return manager, cache, ListingBodies()


@pytest.mark.asyncio
async def test_listing_fill_leaves_waiting_reader_to_fetch_and_cache_live_bytes():
    manager, cache, bodies = _listing_manager()
    path = _spec("/data/a")
    ready, release = asyncio.Event(), asyncio.Event()

    async def listed():
        async with command_scope():
            bodies.collector()("a", b"listed")
            body = bodies.find("a")
            ready.set()
            await release.wait()
            return body

    async def live():
        assert await cache.get(path.virtual) is None
        return b"live"

    owner = asyncio.create_task(manager.fill(path, listed))
    await ready.wait()
    waiter = asyncio.create_task(manager.fill(path, live))
    release.set()
    assert await owner == b"listed"
    assert await waiter == b"live"
    assert await cache.get(path.virtual) == b"live"


@pytest.mark.asyncio
async def test_a_hosts_drop_leaves_a_command_what_it_asked_for():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/data/", True)
    path, row = _spec("/data/a"), FileStat(name="a", type=FileType.FILE)
    fetch = _Fetches(b"old", b"new")

    async def later() -> bytes:
        async with command_scope():
            return await manager.fill(path, fetch)

    async with command_scope():
        manager.note_probed(path, row)
        reading = asyncio.ensure_future(manager.fill(path, fetch, ahead=True))
        await asyncio.sleep(0)
        await manager.drop(outside=True)
        joining = asyncio.ensure_future(manager.fill(path, fetch))
        await asyncio.sleep(0)
        other = asyncio.ensure_future(later())
        await asyncio.sleep(0)
        fetch.release.set()
        assert await reading == await joining == b"old"
        assert await other == b"new"
        assert await cache.get("/data/a") == b"new"
        assert manager.probed_stat(path) is row
        assert manager.held_ahead(path)
        async with command_scope():
            assert not manager.held_ahead(path)
            assert manager.take_ahead(path) is None
        assert manager.take_ahead(path) == (b"old", None)
        assert manager.take_ahead(path) is None
    assert fetch.calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", [False, True])
async def test_a_command_holds_what_it_read_ahead_by_another_fetch(changed):
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    path, fetch = _spec("/data/a"), _Fetches(b"body")
    reading = asyncio.ensure_future(manager.fill(path, fetch))
    await asyncio.sleep(0)
    async with command_scope():
        joining = asyncio.ensure_future(manager.fill(path, fetch, ahead=True))
        await asyncio.sleep(0)
        if changed:
            await manager.drop()
        fetch.release.set()
        assert await reading == await joining == b"body"
        await manager.drop(outside=True)
        held = manager.take_ahead(path)
        assert held == (None if changed else (b"body", None))
    assert fetch.calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("in_flight", [False, True])
async def test_a_change_takes_from_a_command_what_it_read_ahead(in_flight):
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    path, fetch = _spec("/data/a"), _Fetches(b"old")
    async with command_scope():
        reading = asyncio.ensure_future(manager.fill(path, fetch, ahead=True))
        await asyncio.sleep(0)
        if in_flight:
            await manager.drop()
        fetch.release.set()
        await reading
        if not in_flight:
            await manager.drop()
        assert not manager.held_ahead(path)
        assert manager.take_ahead(path) is None


@pytest.mark.asyncio
async def test_a_joined_fill_carries_the_token_its_fetch_kept():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    fetch = _Fetches(b"payload", token="etag")
    told: list[tuple[str, bytes, str | None]] = []
    leader = asyncio.ensure_future(
        manager.fill(
            _spec("/data/a"),
            fetch,
            joined=lambda data, token: told.append(("leader", data, token)),
        )
    )
    await asyncio.sleep(0)
    joiner = asyncio.ensure_future(
        read_versioned(
            _spec("/data/a"),
            lambda: manager.fill(
                _spec("/data/a"),
                fetch,
                joined=lambda data, token: told.append(
                    ("joiner", data, token)
                ),
            ),
        )
    )
    await asyncio.sleep(0)
    fetch.release.set()
    assert await leader == b"payload"
    assert await joiner == (b"payload", "etag")
    assert told == [("joiner", b"payload", "etag")]


@pytest.mark.asyncio
async def test_a_read_after_a_write_does_not_join_the_fetch_before_it():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/data/", True)
    old = _Fetches(b"old")
    leader = asyncio.ensure_future(manager.fill(_spec("/data/a"), old))
    await asyncio.sleep(0)
    await manager.invalidate(_spec("/data/a"), FileChangeKind.UPDATE)
    new = _Fetches(b"new")
    follower = asyncio.ensure_future(manager.fill(_spec("/data/a"), new))
    new.release.set()
    old.release.set()
    assert await follower == b"new"
    assert await leader == b"old"
    assert (old.calls, new.calls) == (1, 1)
    assert await cache.get("/data/a") == b"new"


@pytest.mark.asyncio
async def test_a_failed_shared_fetch_fails_every_reader_and_keeps_nothing():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/data/", True)
    release = asyncio.Event()
    calls = 0

    async def failing() -> bytes:
        nonlocal calls
        calls += 1
        await release.wait()
        raise ValueError("backend down")

    fills = [
        asyncio.ensure_future(manager.fill(_spec("/data/a"), failing))
        for _ in range(2)
    ]
    await asyncio.sleep(0)
    release.set()
    for outcome in await asyncio.wait_for(
        asyncio.gather(*fills, return_exceptions=True), 1
    ):
        assert isinstance(outcome, ValueError)
    assert calls == 1
    assert not await cache.exists("/data/a")


@pytest.mark.asyncio
async def test_a_cancelled_leader_leaves_its_joiners_to_fetch_their_own():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    stuck = asyncio.Event()
    calls = 0

    async def fetch() -> bytes:
        nonlocal calls
        calls += 1
        if calls == 1:
            await stuck.wait()
        return b"payload"

    leader = asyncio.ensure_future(manager.fill(_spec("/data/a"), fetch))
    await asyncio.sleep(0)
    joiner = asyncio.ensure_future(manager.fill(_spec("/data/a"), fetch))
    await asyncio.sleep(0)
    leader.cancel()
    assert await asyncio.wait_for(joiner, 1) == b"payload"
    assert calls == 2


@pytest.mark.asyncio
async def test_a_timed_out_leader_leaves_its_joiners_to_fetch_their_own():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    stuck = asyncio.Event()
    calls = 0

    async def fetch() -> bytes:
        nonlocal calls
        calls += 1
        if calls == 1:
            await stuck.wait()
            raise CommandTimeoutError("cat", 1)
        return b"payload"

    leader = asyncio.ensure_future(manager.fill(_spec("/data/a"), fetch))
    await asyncio.sleep(0)
    joiner = asyncio.ensure_future(manager.fill(_spec("/data/a"), fetch))
    await asyncio.sleep(0)
    stuck.set()
    with pytest.raises(CommandTimeoutError):
        await leader
    assert await joiner == b"payload"
    assert calls == 2


@pytest.mark.asyncio
async def test_a_fill_that_answers_no_bytes_is_not_shared():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    release = asyncio.Event()
    calls = 0

    async def fetch() -> list[str]:
        nonlocal calls
        calls += 1
        await release.wait()
        return [f"answer {calls}"]

    fills = [
        asyncio.ensure_future(manager.fill(_spec("/data/a"), fetch))
        for _ in range(2)
    ]
    await asyncio.sleep(0)
    release.set()
    assert sorted(await asyncio.gather(*fills)) == [["answer 1"], ["answer 2"]]


@pytest.mark.asyncio
async def test_under_fresh_a_fetch_sent_before_the_command_is_not_joined():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    fetch = _Fetches(b"payload")
    leader = asyncio.ensure_future(
        manager.fill(_spec("/data/a"), fetch, fresh=True)
    )
    await asyncio.sleep(0)
    async with command_scope():
        fetch.release.set()
        assert (
            await manager.fill(_spec("/data/a"), fetch, fresh=True)
            == b"payload"
        )
    await leader
    assert fetch.calls == 2


@pytest.mark.asyncio
async def test_under_fresh_a_fetch_sent_after_the_command_started_is_joined():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", True
    )
    fetch = _Fetches(b"payload")
    async with command_scope():
        fills = [
            asyncio.ensure_future(
                manager.fill(_spec("/data/a"), fetch, fresh=True)
            )
            for _ in range(2)
        ]
        await asyncio.sleep(0)
        fetch.release.set()
        assert await asyncio.gather(*fills) == [b"payload", b"payload"]
    assert fetch.calls == 1


class _Chunks:
    """A cold stream of chunks, each after its gate opens; counts opens."""

    def __init__(
        self, *chunks: bytes, fail: bool = False, token: str | None = None
    ) -> None:
        self.chunks = chunks
        self.fail = fail
        self.token = token
        self.opened = 0
        self.closed = 0
        self.gates = [asyncio.Event() for _ in chunks]
        for gate in self.gates:
            gate.set()

    def open(self) -> tuple[AsyncIterator[bytes], list[OpRecord]]:
        self.opened += 1
        if self.token is None:
            return self._pull(), []
        read = OpRecord(
            op="read",
            path="/data/a",
            source="s3",
            bytes=0,
            timestamp=0,
            duration_ms=0,
            fingerprint=self.token,
        )
        return self._pull(), [read]

    async def _pull(self) -> AsyncIterator[bytes]:
        try:
            for gate, chunk in zip(self.gates, self.chunks):
                await gate.wait()
                yield chunk
            if self.fail:
                raise ValueError("backend down")
        finally:
            self.closed += 1


async def _drain(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


def _stream_manager(budget: int | None = None) -> CacheManager:
    return CacheManager(
        RAMFileCacheStore(max_drain_bytes=budget),
        RAMIndexCacheStore(ttl=600),
        "/data/",
        True,
    )


def test_failed_stream_setup_releases_fill_order():
    manager, _, _ = _listing_manager()
    with patch(
        "mirage.cache.manager.StreamFlight",
        side_effect=RuntimeError("setup failed"),
    ):
        with pytest.raises(RuntimeError, match="setup failed"):
            manager.fill_stream(_spec("/data/a"), _Chunks(b"live").open)
    assert not manager._orders
    assert not manager._streams


@pytest.mark.asyncio
async def test_listing_stream_is_private_even_when_pulled_after_the_command():
    manager, cache, bodies = _listing_manager()
    path = _spec("/data/a")

    async def listed() -> AsyncIterator[bytes]:
        body = bodies.find("a")
        assert body is not None
        yield body

    async with command_scope():
        bodies.collector()("a", b"listed")
        owner, _, _ = manager.fill_stream(path, lambda: (listed(), []))

    reader, _, joined = manager.fill_stream(path, _Chunks(b"live").open)
    assert not joined
    assert await _drain(reader) == b"live"
    assert await _drain(owner) == b"listed"
    assert await cache.get(path.virtual) == b"live"


@pytest.mark.asyncio
@pytest.mark.parametrize("from_listing", [False, True], ids=["live", "listed"])
async def test_private_streams_keep_the_newest_live_read(from_listing):
    manager, cache, bodies = _listing_manager()
    path = _spec("/data/a")

    async def newer() -> AsyncIterator[bytes]:
        body = bodies.find("a")
        yield body if body is not None else b"new"

    async with command_scope():
        first, _, _ = manager.fill_stream(path, _Chunks(b"old").open)
        if from_listing:
            bodies.collector()("a", b"listed")
        second, _, joined = manager.fill_stream(path, lambda: (newer(), []))
        assert not joined
        assert await _drain(second) == (b"listed" if from_listing else b"new")
        assert await cache.get(path.virtual) == (
            None if from_listing else b"new"
        )
        assert await _drain(first) == b"old"
        assert await cache.get(path.virtual) == (
            b"old" if from_listing else b"new"
        )


@pytest.mark.asyncio
async def test_a_shared_stream_keeps_the_token_its_backend_recorded():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/data/", True)
    source = _Chunks(b"ab", b"cd", token="v1")
    leader, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    joiner, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    assert (
        await asyncio.gather(_drain(leader), _drain(joiner)) == [b"abcd"] * 2
    )
    assert await cache.get_versioned("/data/a") == (b"abcd", "v1")


@pytest.mark.asyncio
async def test_under_fresh_a_stream_opened_before_the_command_is_not_joined():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    source.gates[1] = asyncio.Event()
    stream, _, _ = manager.fill_stream(
        _spec("/data/a"), source.open, fresh=True
    )
    assert await anext(stream) == b"ab"
    async with command_scope():
        again, _, joined = manager.fill_stream(
            _spec("/data/a"), source.open, fresh=True
        )
        assert not joined
        source.gates[1].set()
        assert await _drain(again) == b"abcd"
    await stream.aclose()


@pytest.mark.asyncio
async def test_a_stream_with_no_readable_cache_opens_its_own():
    manager = CacheManager(
        RAMFileCacheStore(), RAMIndexCacheStore(ttl=600), "/data/", False
    )
    source = _Chunks(b"ab")
    opened = [
        manager.fill_stream(_spec("/data/a"), source.open) for _ in range(2)
    ]
    assert [joined for _, _, joined in opened] == [False, False]
    assert [await _drain(stream) for stream, _, _ in opened] == [b"ab"] * 2
    assert source.opened == 2


@pytest.mark.asyncio
async def test_a_stream_opened_after_a_write_does_not_join_the_one_before_it():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    source.gates[1] = asyncio.Event()
    stream, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    assert await anext(stream) == b"ab"
    await manager.invalidate(_spec("/data/a"), FileChangeKind.UPDATE)
    again, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert not joined
    source.gates[1].set()
    assert await _drain(again) == b"abcd"
    await stream.aclose()
    assert source.opened == 2


@pytest.mark.asyncio
async def test_a_stream_closed_mid_pull_keeps_nothing_when_its_source_ends():
    cache = RAMFileCacheStore()
    manager = CacheManager(cache, RAMIndexCacheStore(ttl=600), "/data/", True)
    reached = asyncio.Event()

    async def source() -> AsyncIterator[bytes]:
        yield b"ab"
        reached.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            return

    stream, _, _ = manager.fill_stream(
        _spec("/data/a"), lambda: (source(), [])
    )
    assert await anext(stream) == b"ab"
    pulling = asyncio.ensure_future(anext(stream))
    await reached.wait()
    pulling.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pulling
    assert await cache.get("/data/a") is None


@pytest.mark.asyncio
async def test_a_stream_whose_source_is_cancelled_fails_its_readers():
    manager = _stream_manager()

    async def cancelled() -> AsyncIterator[bytes]:
        raise asyncio.CancelledError
        yield b""

    stream, _, _ = manager.fill_stream(
        _spec("/data/a"), lambda: (cancelled(), [])
    )
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(_drain(stream), 1)


@pytest.mark.asyncio
async def test_a_stream_opened_as_the_last_reader_leaves_does_not_join_it():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    stream, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    assert await anext(stream) == b"ab"
    leaving = asyncio.ensure_future(stream.aclose())
    await asyncio.sleep(0)
    again, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert not joined
    assert await _drain(again) == b"abcd"
    await leaving
    assert source.opened == 2


@pytest.mark.asyncio
async def test_a_stream_dropped_before_its_first_pull_leaves_no_flight():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    stream, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    del stream
    gc.collect()
    again, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert not joined
    assert await _drain(again) == b"abcd"


@pytest.mark.asyncio
async def test_a_stream_joiner_reads_on_after_its_leader_closes():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd", b"ef")
    leader, _, led = manager.fill_stream(_spec("/data/a"), source.open)
    assert await anext(leader) == b"ab"
    joiner, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert (led, joined) == (False, True)
    await leader.aclose()
    assert await _drain(joiner) == b"abcdef"
    assert await manager._file_cache.get("/data/a") == b"abcdef"
    assert (source.opened, source.closed) == (1, 1)


@pytest.mark.asyncio
async def test_a_stream_joiner_gets_its_first_chunk_without_waiting_for_eof():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    source.gates[1].clear()
    leader, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    reading = asyncio.ensure_future(_drain(leader))
    await asyncio.sleep(0)
    joiner, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert joined
    assert await asyncio.wait_for(anext(joiner), 1) == b"ab"
    await joiner.aclose()
    source.gates[1].set()
    assert await reading == b"abcd"
    assert source.opened == 1


@pytest.mark.asyncio
async def test_a_stream_past_the_budget_takes_no_new_joiner_and_keeps_nothing():
    manager = _stream_manager(budget=2)
    source = _Chunks(b"ab", b"cd", b"ef")
    leader, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    assert await anext(leader) == b"ab"
    joiner, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert joined
    assert await anext(leader) == b"cd"
    later, _, late_joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert not late_joined
    assert await _drain(leader) == b"ef"
    assert await _drain(joiner) == b"abcdef"
    assert await _drain(later) == b"abcdef"
    assert not await manager._file_cache.exists("/data/a")
    assert source.opened == 2


@pytest.mark.asyncio
async def test_a_failed_shared_stream_fails_every_reader():
    manager = _stream_manager()
    source = _Chunks(b"ab", fail=True)
    leader, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    joiner, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    for stream in (leader, joiner):
        with pytest.raises(ValueError, match="backend down"):
            await asyncio.wait_for(_drain(stream), 1)
    assert not await manager._file_cache.exists("/data/a")
    again, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert not joined
    await again.aclose()
    assert source.opened == 2


@pytest.mark.asyncio
async def test_a_cancelled_stream_leader_leaves_its_joiner_reading():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    source.gates[1].clear()
    leader, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    reading = asyncio.ensure_future(_drain(leader))
    await asyncio.sleep(0)
    joiner, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    assert await anext(joiner) == b"ab"
    rest = asyncio.ensure_future(_drain(joiner))
    await asyncio.sleep(0)
    reading.cancel()
    await asyncio.sleep(0)
    source.gates[1].set()
    assert await asyncio.wait_for(rest, 1) == b"cd"
    assert (source.opened, source.closed) == (1, 1)
    assert await manager._file_cache.get("/data/a") == b"abcd"


@pytest.mark.asyncio
async def test_the_last_stream_reader_closing_early_closes_the_source():
    manager = _stream_manager()
    source = _Chunks(b"ab", b"cd")
    leader, _, _ = manager.fill_stream(_spec("/data/a"), source.open)
    assert await anext(leader) == b"ab"
    await leader.aclose()
    assert source.closed == 1
    assert not await manager._file_cache.exists("/data/a")
    again, _, joined = manager.fill_stream(_spec("/data/a"), source.open)
    assert not joined
    await again.aclose()
