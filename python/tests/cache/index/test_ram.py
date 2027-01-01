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

from datetime import datetime, timedelta, timezone

import pytest

from mirage.cache.index import RAMIndexCacheStore
from mirage.cache.index.config import Evicted, ListResult, LookupStatus
from mirage.cache.index.constants import DROPS_KEPT
from mirage.cache.index.ram import ListingCheckStore
from mirage.cache.index.scope import command_scope
from mirage.types import FileStat, FileType
from mirage.utils.clock import ManualClock


@pytest.fixture
def store():
    return RAMIndexCacheStore(ttl=60)


@pytest.mark.asyncio
async def test_a_put_row_is_the_same_object_back(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.put("/f.txt", entry)
    assert (await store.get("/f.txt")).entry is entry
    assert await store.entries() == {"/f.txt": entry}


@pytest.mark.asyncio
async def test_a_listing_names_its_children_by_key(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/dir", [("f.txt", entry)])
    assert (await store.list_dir("/dir")).entries == ["/dir/f.txt"]
    assert await store.holds_subtree("/dir")


@pytest.mark.asyncio
async def test_a_listing_expires_after_the_store_ttl():
    clock = ManualClock(start=1000.0)
    store = RAMIndexCacheStore(ttl=60, clock=clock)
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/dir", [("f.txt", entry)])
    clock.advance(59)
    assert (await store.list_dir("/dir")).entries == ["/dir/f.txt"]
    clock.advance(1)
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_invalidate_dir_evicts_child_entries(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/dir", [("f.txt", entry)])
    assert (await store.get("/dir/f.txt")).entry is not None
    await store.invalidate_dir("/dir")
    assert (await store.get("/dir/f.txt")).entry is None
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND
    assert not await store.holds_subtree("/dir")


@pytest.mark.asyncio
async def test_invalidate_expires_without_discarding(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/dir", [("f.txt", entry)])
    await store.invalidate()
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    assert await store.holds_subtree("/dir")
    assert (await store.get("/dir/f.txt")).entry == entry
    await store.clear()
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_invalidate_expires_every_directory(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/a", [("f.txt", entry)])
    await store.set_dir("/b", [("g.txt", entry)])
    await store.invalidate()
    assert (await store.list_dir("/a")).status == LookupStatus.EXPIRED
    assert (await store.list_dir("/b")).status == LookupStatus.EXPIRED


# An empty store has nothing to expire, and must not grow a row that makes
# a never-listed directory answer EXPIRED instead of NOT_FOUND.
@pytest.mark.asyncio
async def test_invalidate_leaves_an_unlisted_directory_absent(store):
    await store.invalidate()
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_clear_leaves_an_empty_store(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.put("/f.txt", entry)
    await store.set_dir("/dir", [("f.txt", entry)])
    await store.clear()
    assert await store.entries() == {}
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND
    assert not await store.holds_subtree("/")


@pytest.mark.asyncio
async def test_invalidate_prefix_drops_nested_listings(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/chan/2026-08-15", [("chat.jsonl", entry)])
    await store.set_dir("/chan/2026-08-15/files", [("a.png", entry)])
    await store.invalidate_prefix("/chan/2026-08-15")
    assert not await store.holds_subtree("/chan/2026-08-15")
    assert (await store.get("/chan/2026-08-15/files/a.png")).entry is None


@pytest.mark.asyncio
async def test_invalidate_dir_leaves_nested_listing(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/chan/2026-08-15", [("chat.jsonl", entry)])
    await store.set_dir("/chan/2026-08-15/files", [("a.png", entry)])
    await store.invalidate_dir("/chan/2026-08-15")
    assert (await store.list_dir("/chan/2026-08-15/files")).entries == [
        "/chan/2026-08-15/files/a.png"
    ]


@pytest.mark.asyncio
async def test_invalidate_prefix_respects_path_boundary(store):
    entry = FileStat(name="f", type=FileType.FILE, fingerprint="1")
    await store.set_dir("/chan/day", [("a", entry)])
    await store.set_dir("/chan/daytime", [("b", entry)])
    await store.invalidate_prefix("/chan/day")
    assert (await store.list_dir("/chan/day")).status == LookupStatus.NOT_FOUND
    assert (await store.list_dir("/chan/daytime")).entries == [
        "/chan/daytime/b"
    ]
    assert (await store.get("/chan/daytime/b")).entry == entry


def _row(name: str = "c.txt") -> FileStat:
    return FileStat(name=name, type=FileType.FILE, fingerprint="F1")


@pytest.mark.asyncio
async def test_many_removed_folders_preserve_siblings_and_exclusions(store):
    names = [f"d{i}" for i in range(10)]
    await store.set_dir(
        "/dir",
        [
            (name, FileStat(name=name, type=FileType.DIRECTORY))
            for name in names
        ],
    )
    await store.put("/dir/d1/deep/drop", _row("drop"))
    await store.put("/dir/d10/keep", _row("keep"))
    await store.put("/dir/d2/pin/keep", _row("keep"))
    await store.set_dir("/dir", [], excluded=("/dir/d2/pin",))
    assert set(await store.entries()) == {"/dir/d10/keep", "/dir/d2/pin/keep"}


@pytest.mark.asyncio
async def test_a_scratch_store_hints_the_row_its_source_holds():
    src = RAMIndexCacheStore()
    await src.set_dir("/m/a", [("c.txt", _row())])
    scratch = ListingCheckStore(hints=src)
    assert (
        await scratch.hint("/m/a/c.txt") == (await src.get("/m/a/c.txt")).entry
    )
    assert await scratch.hint("/m/a/missing.txt") is None


@pytest.mark.asyncio
async def test_a_hint_is_never_an_answer():
    # Seeding the scratch store with the mount's rows would hand every
    # backend cached metadata as truth -- the #1040 bug.
    src = RAMIndexCacheStore()
    await src.set_dir("/m/a", [("c.txt", _row())])
    scratch = ListingCheckStore(hints=src)
    assert (await scratch.get("/m/a/c.txt")).entry is None
    assert (await scratch.list_dir("/m/a")).entries is None
    assert await scratch.hint("/m/a/c.txt") is not None


def test_hints_outside_a_freshness_check_are_refused():
    with pytest.raises(TypeError, match="hints"):
        RAMIndexCacheStore(hints=RAMIndexCacheStore())


@pytest.mark.asyncio
async def test_an_expired_row_still_hints():
    # The id is confirmed by the backend before anything trusts it, so an
    # expired listing is still a usable address.
    clock = ManualClock(start=1000.0)
    src = RAMIndexCacheStore(ttl=60, clock=clock)
    await src.set_dir("/m/a", [("c.txt", _row())])
    clock.advance(61)
    assert (await src.list_dir("/m/a")).status == LookupStatus.EXPIRED
    scratch = ListingCheckStore(hints=src)
    assert await scratch.hint("/m/a/c.txt") is not None


@pytest.mark.asyncio
async def test_narrow_invalidation_preserves_exact_deadline():
    clock = ManualClock(start=1000.0)
    store = RAMIndexCacheStore(clock=clock)
    deadline = datetime.fromtimestamp(1000.0, timezone.utc) + timedelta(
        seconds=3600
    )
    await store.set_dir(
        "/repo", [("a", FileStat(name="a", type=FileType.FILE))], deadline
    )
    await store.invalidate_entry("/repo/a")
    clock.advance(3599)
    assert (await store.list_dir("/repo")).partial_entries == []
    clock.advance(1)
    assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_a_check_store_ages_on_its_hints_clock():
    clock = ManualClock(start=1000.0)
    scratch = ListingCheckStore(hints=RAMIndexCacheStore(clock=clock))
    await scratch.set_dir("/d", [])
    clock.advance(scratch.ttl)
    assert (await scratch.list_dir("/d")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_insert_keeps_code_point_and_custom_listing_order(
    store: RAMIndexCacheStore,
) -> None:
    await store.set_dir("/d", [("a", _row("a")), ("😀", _row("😀"))])
    await store.add_entry("/d/\ue000", _row("\ue000"))
    await store.add_entry("/d/b", _row("b"))
    assert (await store.list_dir("/d")).entries == [
        "/d/a",
        "/d/b",
        "/d/\ue000",
        "/d/😀",
    ]
    await store.set_dir("/d", [("z", _row("z")), ("a", _row("a"))])
    await store.add_entry("/d/m", _row("m"))
    assert (await store.list_dir("/d")).entries == ["/d/m", "/d/z", "/d/a"]


# Once an invalidation has buried a folder's children, the next one buries
# only what changed since, and a re-list still finds every child gone that
# burying them all would have remembered, in the folder's order.
@pytest.mark.asyncio
async def test_an_invalidation_after_a_bury_remembers_what_changed(store):
    def stat(name: str, kind: FileType = FileType.FILE) -> FileStat:
        return FileStat(name=name, type=kind)

    await store.set_dir("/d", [("a", stat("a")), ("b", stat("b"))])
    await store.invalidate_entry("/d/a")
    await store.add_entry("/d/z", stat("z"))
    await store.add_entry("/d/m", stat("m"))
    await store.put("/d/b", stat("b", FileType.DIRECTORY))
    await store.invalidate_entry("/d/x")
    await store.invalidate_prefix("/d")
    assert await store.set_dir("/d", []) == [
        Evicted("/d/a", folder=False),
        Evicted("/d/b", folder=True),
        Evicted("/d/m", folder=False),
        Evicted("/d/z", folder=False),
    ]


# What each write buries is pinned by the store's own tests in mirage-rs
# (cache/index/ram.rs); here, the listing the writes leave.
@pytest.mark.asyncio
async def test_writes_into_a_large_folder_leave_the_rest_listed(store):
    rows = [
        (f"f{i}", FileStat(name=f"f{i}", type=FileType.FILE))
        for i in range(200)
    ]
    await store.set_dir("/d", rows)
    for i in range(100):
        await store.invalidate_entry(f"/d/f{i}")
    assert (await store.list_dir("/d")).partial_entries == [
        f"/d/f{i}" for i in range(100, 200)
    ]


@pytest.mark.asyncio
async def test_a_folder_refreshed_again_is_buried_once(store):
    sub = FileStat(name="sub", type=FileType.DIRECTORY)
    await store.set_dir(
        "/d", [("a", FileStat(name="a", type=FileType.FILE)), ("sub", sub)]
    )
    await store.invalidate_entry("/d/a")
    for _ in range(50):
        await store.put("/d/sub", sub)
    await store.invalidate_entry("/d/x")
    assert await store.set_dir("/d", []) == [
        Evicted("/d/sub", folder=True),
        Evicted("/d/a", folder=False),
    ]


def _rows(folder: str, count: int) -> list[tuple[str, FileStat]]:
    return [
        (f"f{at}", FileStat(name=f"f{at}", type=FileType.FILE))
        for at in range(count)
    ]


@pytest.mark.asyncio
async def test_past_its_row_limit_a_store_sheds_the_folder_used_longest_ago():
    store = RAMIndexCacheStore(ttl=60, rows=12)
    for folder in ("/a", "/b", "/c"):
        await store.set_dir(folder, _rows(folder, 4))
    assert (await store.list_dir("/a")).entries is not None
    await store.set_dir("/d", _rows("/d", 4))
    for folder in ("/b", "/c"):
        listed = await store.list_dir(folder)
        assert listed.status == LookupStatus.NOT_FOUND
        assert (await store.get(f"{folder}/f0")).status == (
            LookupStatus.NOT_FOUND
        )
    for folder in ("/a", "/d"):
        assert len((await store.list_dir(folder)).entries or []) == 4
    assert len(await store.entries()) == 8
    gone = await store.set_dir("/b", _rows("/b", 1))
    assert [child.path for child in gone] == ["/b/f1", "/b/f2", "/b/f3"]


EXPIRED = ListResult(status=LookupStatus.EXPIRED)


def _file(name: str) -> FileStat:
    return FileStat(name=name, type=FileType.FILE)


@pytest.mark.asyncio
async def test_a_dropped_listing_serves_the_command_that_was_running(store):
    await store.set_dir("/d", [("a", _file("a"))])
    async with command_scope():
        token = await store.refill_token()
        await store.outdate()
        assert (await store.list_dir("/d")).entries == ["/d/a"]
        assert await store.stored_listing("/d") == ["/d/a"]
        assert (await store.stored_stat("/d/a")).name == "a"
        assert list(await store.stored_tree("/d")) == ["a"]
        # One that was on its way is this command's too.
        await store.refill_dir("/e", [("b", _file("b"))], token)
        assert (await store.list_dir("/e")).entries == ["/e/b"]
        async with command_scope():
            assert await store.list_dir("/d") == EXPIRED
            assert await store.list_dir("/e") == EXPIRED
            assert await store.stored_stat("/d/a") is None
            assert await store.stored_tree("/d") is None
    assert await store.list_dir("/d") == EXPIRED
    assert await store.list_dir("/e") == EXPIRED


@pytest.mark.asyncio
async def test_a_change_drops_a_listing_for_the_running_command_too(store):
    await store.set_dir("/d", [("a", _file("a"))])
    async with command_scope():
        await store.outdate()
        await store.add_entry("/d/b", _file("b"))
        assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]
        await store.invalidate()
        assert await store.list_dir("/d") == EXPIRED


@pytest.mark.asyncio
async def test_a_command_is_served_from_the_last_drop_before_it(store):
    await store.set_dir("/d", [("a", _file("a"))])
    await store.outdate()
    async with command_scope():
        assert await store.list_dir("/d") == EXPIRED
        await store.set_dir("/d", [("b", _file("b"))])
        for _ in range(DROPS_KEPT):
            await store.outdate()
        assert (await store.list_dir("/d")).entries == ["/d/b"]
        # Past those it tells apart, it lists again rather than serve a
        # wrong one.
        await store.outdate()
        assert await store.list_dir("/d") == EXPIRED
