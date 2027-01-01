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
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from fakeredis.aioredis import FakeRedis
from redis.exceptions import ResponseError

from mirage.cache.file.io import mutation_lock
from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index.config import (
    Evicted,
    IndexConfig,
    LookupStatus,
    RedisIndexConfig,
    row_json,
)
from mirage.cache.index.ram import ListingCheckStore, RAMIndexCacheStore
from mirage.cache.index.redis import RedisIndexCacheStore
from mirage.cache.index.scope import command_scope
from mirage.cache.index.store import IndexCacheStore
from mirage.cache.index.view import IndexView
from mirage.errors.types import OperationNotSupportedError
from mirage.types import DirListing, FileStat, FileType
from mirage.utils.clock import ManualClock
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import override


async def _cancelled(paths):
    raise asyncio.CancelledError


async def _unavailable(paths):
    raise RuntimeError("unavailable")


@pytest.mark.asyncio
@pytest.mark.parametrize("store_kind", ["ram", "redis"])
@pytest.mark.parametrize("phase", ["backend", "store"])
@pytest.mark.parametrize("method", ["set_dir", "set_partial_dir"])
@pytest.mark.parametrize("shadow", [False, True])
async def test_late_index_write_cannot_cross_mount_ownership(
    monkeypatch, store_kind, phase, method, shadow
):
    config = IndexConfig()
    if store_kind == "redis":
        url = os.environ.get("REDIS_URL")
        if not url:
            pytest.skip("REDIS_URL not set")
        config = RedisIndexConfig(url=url, key_prefix=f"lifecycle:{uuid4()}:")
    vfs = RAMVFS()
    prefix = "/" if shadow else "/data"
    ws = Workspace({prefix: vfs}, index=config)
    index = ws.mount(prefix).index_store
    entry = FileStat(name="stale", type=FileType.FILE, fingerprint="old")
    entered = asyncio.Event()
    release = asyncio.Event()

    async def pause():
        entered.set()
        await release.wait()

    if phase == "store":
        original = index.refill_dir

        async def delayed_store(*args, **kwargs):
            await pause()
            return await original(*args, **kwargs)

        monkeypatch.setattr(index, "refill_dir", delayed_store)

    async def delayed_readdir(_client, _path):
        if phase == "backend":
            await pause()
        return DirListing([entry], partial=method == "set_partial_dir")

    override(ws.mount(prefix).vfs, "readdir", delayed_readdir)
    reading = asyncio.create_task(ws.vfs.readdir("/data"))
    changing = None
    replacement = RAMVFS()
    replacement.client.store.files["/own"] = b"own\n"
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        if shadow:
            ws.add_mount("/data", replacement)
            changing = asyncio.create_task(ws.vfs.readdir("/data"))
        else:
            changing = asyncio.create_task(ws.unmount("/data"))
        await asyncio.sleep(0)
        if phase == "store":
            assert not changing.done()
            release.set()
        if shadow:
            await asyncio.wait_for(changing, timeout=5)
        else:
            # The unmount frees the prefix before the read lets it close.
            async with asyncio.timeout(5):
                while ws._registry.try_mount_for_prefix("/data") is not None:
                    await asyncio.sleep(0)
            ws.add_mount("/data", replacement)
            await ws.vfs.readdir("/data")
        replaced = ws.mount("/data").index_store
        fresh = FileStat(name="fresh", type=FileType.FILE, fingerprint="new")
        await replaced.put("/data/fresh", fresh)
        release.set()
        await asyncio.wait_for(reading, timeout=5)
        await asyncio.wait_for(changing, timeout=5)
        for candidate in (index, replaced):
            assert (
                await candidate.get("/data/stale")
            ).status == LookupStatus.NOT_FOUND
            assert "/data/stale" not in (
                (await candidate.list_dir("/data")).entries or []
            )
            if method in ("set_dir", "set_partial_dir"):
                listing = await candidate.list_dir("/data")
                shares = candidate is replaced or store_kind == "redis"
                own = ["/data/own"] if shares else None
                assert (listing.entries, listing.partial_entries) == (
                    own,
                    None,
                )
        assert (await replaced.get("/data/fresh")).entry.fingerprint == "new"
    finally:
        release.set()
        await asyncio.gather(
            reading, *([changing] if changing else []), return_exceptions=True
        )
        await index.clear()
        await ws.close()


T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
EPOCH = datetime.fromtimestamp(0, timezone.utc)
YEAR = timedelta(days=365)


@pytest.fixture
def clock() -> ManualClock:
    return ManualClock(start=T0.timestamp())


@asynccontextmanager
async def _store(
    kind: str, ttl: float, clock: ManualClock | None = None
) -> AsyncIterator[IndexCacheStore]:
    if kind == "ram":
        yield RAMIndexCacheStore(ttl=ttl, clock=clock)
        return
    url = os.environ.get("REDIS_URL")
    if kind == "redis" and not url:
        pytest.skip("REDIS_URL not set")
    client = FakeRedis() if kind == "fake-redis" else None
    store = RedisIndexCacheStore(
        ttl=ttl,
        client=client,
        url=url or "redis://localhost:6379/0",
        key_prefix=f"view:[{uuid4()}]:",
        clock=clock,
    )
    try:
        yield store
    finally:
        await store.clear()
        await store.close()
        if client is not None:
            await client.aclose()


class _SpyStore(RAMIndexCacheStore):
    def __init__(self, ttl: float, clock: ManualClock) -> None:
        super().__init__(ttl=ttl, clock=clock)
        self.asked: list[datetime | None] = []

    async def set_dir(
        self,
        vfs_path,
        entries,
        expired_at=None,
        *,
        window=False,
        excluded=(),
        version=None,
    ) -> list[Evicted]:
        self.asked.append(expired_at)
        return await super().set_dir(
            vfs_path,
            entries,
            expired_at,
            window=window,
            excluded=excluded,
            version=version,
        )

    async def set_partial_dir(
        self, vfs_path, entries, expired_at=None
    ) -> None:
        self.asked.append(expired_at)
        await super().set_partial_dir(vfs_path, entries, expired_at)


def _row(name: str = "a") -> FileStat:
    return FileStat(name=name, type=FileType.FILE, fingerprint=name)


def _folder(name: str) -> FileStat:
    return FileStat(name=name, type=FileType.DIRECTORY)


def _owns_all(_key: str) -> bool:
    return True


def _owns_none(_key: str) -> bool:
    return False


_FENCED = {
    "replace_if_unchanged": lambda view: view.replace_if_unchanged(
        "/data/a", row_json(_row()), _row("new")
    ),
    "get": lambda view: view.get("/data/a"),
    "get_many": lambda view: view.get_many(["/data/a"]),
    "list_dir": lambda view: view.list_dir("/data"),
    "read_dirs": lambda view: view.read_dirs(["/data"]),
    "held_dirs": lambda view: view.held_dirs(["/data"]),
    "refill_dirs": lambda view: view.refill_dirs(
        [("/data", [("a", _row())])], ""
    ),
    "put": lambda view: view.put("/data/a", _row()),
    "set_dir": lambda view: view.set_dir("/data", [("a", _row())]),
    "set_partial_dir": lambda view: view.set_partial_dir(
        "/data", [("a", _row())]
    ),
    "entries": lambda view: view.entries(),
    "invalidate_dir": lambda view: view.invalidate_dir("/data"),
    "invalidate_prefix": lambda view: view.invalidate_prefix("/data"),
    "invalidate": lambda view: view.invalidate(),
    "holds_subtree": lambda view: view.holds_subtree("/data"),
}


@pytest.mark.asyncio
@pytest.mark.parametrize("method", list(_FENCED))
async def test_a_locked_view_never_waits_for_the_lock_its_caller_holds(method):
    cache = RAMFileCacheStore()
    store = RAMIndexCacheStore()
    async with mutation_lock(cache):
        view = IndexView(store, cache, "/data", _owns_all, locked=True)
        await asyncio.wait_for(_FENCED[method](view), 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("method", list(_FENCED))
async def test_an_unlocked_view_waits_for_the_mutation_lock(method):
    cache = RAMFileCacheStore()
    view = IndexView(RAMIndexCacheStore(), cache, "/data", _owns_all)
    lock = mutation_lock(cache)
    await lock.acquire()
    call = asyncio.ensure_future(_FENCED[method](view))
    try:
        await asyncio.sleep(0.02)
        assert not call.done()
        lock.release()
        await asyncio.wait_for(call, 1)
    finally:
        if lock.locked():
            lock.release()
        await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
async def test_cached_tree_limit_uses_levels_without_losing_the_listing():
    store = RAMIndexCacheStore()
    await store.set_dir(
        "/data", [("d", FileStat(name="d", type=FileType.DIRECTORY))]
    )
    await store.set_dir("/data/d", [("a", _row()), ("b", _row("b"))])
    for index in (
        store,
        IndexView(store, RAMFileCacheStore(), "/data", _owns_all),
        IndexView(
            store, RAMFileCacheStore(), "/data", _owns_all, owns_by_prefix=True
        ),
    ):
        assert await index.stored_tree("/absent", 1) is None
        with pytest.raises(OperationNotSupportedError):
            await index.stored_tree("/data", 2)
        tree = await index.stored_tree("/data", 3)
        assert tree is not None and set(tree) == {"d", "d/a", "d/b"}
        assert tree == await index.stored_tree("/data")
    assert await store.stored_tree("/data/d", 1, level=True) == {"a": _row()}
    assert await store.stored_tree("/data/d", 0, level=True) == {}
    await store.set_dir("/data/d", [("b", _row("b")), ("a", _row())])
    assert await store.stored_tree("/data/d", 1, level=True) is None


# Ownership a callback decides key by key is asked of it for each key; only
# a view told its prefix and nested mounts say it all reads in one call.
@pytest.mark.asyncio
async def test_a_key_the_callback_refuses_is_never_read():
    store = RAMIndexCacheStore()
    await store.set_dir(
        "/data", [("open", _row("open")), ("private", _row("private"))]
    )
    view = IndexView(
        store,
        RAMFileCacheStore(),
        "/data",
        lambda key: key != "/data/private",
    )
    assert await view.stored_stat("/data/private") is None
    assert await view.stored_tree("/data") is None
    assert set(await view.get_many(["/data/open", "/data/private"])) == {
        "/data/open"
    }


# An awaiting store read is a window a mount can retire in; the RAM store
# reads in one call, so a store that awaits stands for every other kind.
@pytest.mark.asyncio
async def test_batch_filters_requested_paths_before_and_after_the_read(
    monkeypatch,
):
    client = FakeRedis()
    store = RedisIndexCacheStore(
        client=client,
        url="redis://localhost:6379/0",
        key_prefix=f"view:[{uuid4()}]:",
    )
    owned = {"/data/a", "/data/retired", "/data/unrequested"}
    asked = []
    entered = asyncio.Event()
    release = asyncio.Event()

    async def get_many(keys):
        asked.append(list(keys))
        entered.set()
        await release.wait()
        return {
            "/data/a": _row(),
            "/data/retired": _row("retired"),
            "/data/nested/f": _row("f"),
            "/data/unrequested": _row("unrequested"),
        }

    monkeypatch.setattr(store, "get_many", get_many)
    view = IndexView(
        store, RAMFileCacheStore(), "/data", lambda key: key in owned
    )
    reading = asyncio.create_task(
        view.get_many(
            ["/data/a", "/data/nested/f", "/data/retired", "/data/a"]
        )
    )
    try:
        await asyncio.wait_for(entered.wait(), 1)
        assert asked == [["/data/a", "/data/retired"]]
        owned.remove("/data/retired")
        release.set()
        assert await asyncio.wait_for(reading, 1) == {"/data/a": _row()}
    finally:
        release.set()
        await asyncio.gather(reading, return_exceptions=True)
        await store.close()
        await client.aclose()


@pytest.mark.asyncio
async def test_empty_or_retired_batch_never_reaches_the_store(monkeypatch):
    store = RAMIndexCacheStore()
    asked = []

    async def get_many(keys):
        asked.append(list(keys))
        return {"/data/a": _row()}

    monkeypatch.setattr(store, "get_many", get_many)
    cache = RAMFileCacheStore()
    active = IndexView(store, cache, "/data", _owns_all)
    retired = IndexView(store, cache, "/data", _owns_none)
    assert await active.get_many([]) == {}
    assert await retired.get_many(["/data/a"]) == {}
    assert asked == []


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["put", "set_dir", "set_partial_dir"])
@pytest.mark.parametrize("owned", [False, True])
async def test_a_locked_view_keeps_the_ownership_fence(method, owned):
    cache = RAMFileCacheStore()
    store = RAMIndexCacheStore()
    owns = _owns_all if owned else _owns_none
    async with mutation_lock(cache):
        view = IndexView(store, cache, "/data", owns, locked=True)
        await asyncio.wait_for(_FENCED[method](view), 1)
    listing = await store.list_dir("/data")
    written = {
        "put": (await store.get("/data/a")).entry is not None,
        "set_dir": listing.entries == ["/data/a"],
        "set_partial_dir": listing.partial_entries == ["/data/a"],
    }[method]
    assert written is owned
    if not owned:
        assert (await store.get("/data/a")).entry is None
        assert (listing.entries, listing.partial_entries) == (None, None)


# (store ttl, mount read ttl, the writer's expiry, seconds later, status).
# None as the status is a live listing.
CAP_ROWS = [
    (86400, 2, None, 3, LookupStatus.EXPIRED),
    (86400, 2, None, 1, None),
    (60, 600, None, 61, LookupStatus.EXPIRED),
    (60, 600, None, 59, None),
    (0, 600, None, 0, LookupStatus.EXPIRED),
    (86400, 2, "year", 3, LookupStatus.EXPIRED),
    (60, 600, "year", 61, None),
    (86400, 2, "epoch", 0, LookupStatus.EXPIRED),
    (86400, None, None, 3, None),
    (86400, None, "year", 3, None),
]


def _expiry(explicit: str | None) -> datetime | None:
    if explicit is None:
        return None
    return T0 + YEAR if explicit == "year" else EPOCH


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
@pytest.mark.parametrize("method", ["set_dir", "set_partial_dir"])
@pytest.mark.parametrize("store_ttl,read_ttl,explicit,after,status", CAP_ROWS)
async def test_the_view_caps_a_listing_only_when_it_must(
    clock, kind, method, store_ttl, read_ttl, explicit, after, status
):
    async with _store(kind, store_ttl, clock) as store:
        view = IndexView(
            store, RAMFileCacheStore(), "/data", _owns_all, read_ttl=read_ttl
        )
        await getattr(view, method)(
            "/data", [("a", _row())], _expiry(explicit)
        )
        clock.advance(after)
        assert (await store.list_dir("/data")).status == status


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
@pytest.mark.parametrize(
    "after,status", [(1, None), (3, LookupStatus.EXPIRED)]
)
async def test_the_cap_counts_from_the_write_not_the_view(
    clock, kind, after, status
):
    async with _store(kind, 86400, clock) as store:
        view = IndexView(
            store, RAMFileCacheStore(), "/data", _owns_all, read_ttl=2
        )
        clock.advance(5)
        await view.set_dir("/data", [("a", _row())])
        clock.advance(after)
        assert (await store.list_dir("/data")).status == status


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["set_dir", "set_partial_dir"])
@pytest.mark.parametrize(
    "store_ttl,read_ttl,asked",
    [
        (60, 600, None),
        (86400, 2, T0 + timedelta(seconds=2)),
    ],
)
async def test_the_view_passes_the_writer_expiry_through_unless_it_caps(
    clock, method, store_ttl, read_ttl, asked
):
    store = _SpyStore(store_ttl, clock)
    view = IndexView(
        store, RAMFileCacheStore(), "/data", _owns_all, read_ttl=read_ttl
    )
    await getattr(view, method)("/data", [("a", _row())])
    assert store.asked == [asked]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
@pytest.mark.parametrize("explicit,after", [("year", 3), ("epoch", 0)])
async def test_a_seed_is_capped_for_every_folder(clock, kind, explicit, after):
    async with _store(kind, 86400, clock) as store:
        view = IndexView(
            store, RAMFileCacheStore(), "/data", _owns_all, read_ttl=2
        )
        folders = ["/data/one", "/data/two", "/data/three"]
        view.seed(
            {folder + "/f": _row("f") for folder in folders},
            {folder: [folder + "/f"] for folder in folders},
            _expiry(explicit),
        )
        clock.advance(after)
        assert [
            (await store.list_dir(folder)).status for folder in folders
        ] == [LookupStatus.EXPIRED] * 3


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_the_cap_is_taken_after_the_fence_is_entered(clock, kind):
    async with _store(kind, 86400, clock) as store:
        cache = RAMFileCacheStore()
        view = IndexView(store, cache, "/data", _owns_all, read_ttl=2)
        lock = mutation_lock(cache)
        await lock.acquire()
        writing = asyncio.ensure_future(view.set_dir("/data", [("a", _row())]))
        try:
            await asyncio.sleep(0.02)
            assert not writing.done()
            clock.advance(1.5)
            lock.release()
            await asyncio.wait_for(writing, 1)
            clock.advance(1)
            assert (await store.list_dir("/data")).status is None
            clock.advance(1.1)
            expired = await store.list_dir("/data")
            assert expired.status == LookupStatus.EXPIRED
        finally:
            if lock.locked():
                lock.release()
            await asyncio.gather(writing, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_view_reports_the_lifetime_its_listings_get(kind):
    # Uncapped, the store's default; capped, whichever is shorter, since
    # that is how long a listing written through the view lives.
    async with _store(kind, 42) as store:
        cache = RAMFileCacheStore()
        assert IndexView(store, cache, "/data", _owns_all).ttl == 42
        assert (
            IndexView(store, cache, "/data", _owns_all, read_ttl=10).ttl == 10
        )
        assert (
            IndexView(store, cache, "/data", _owns_all, read_ttl=600).ttl == 42
        )
        await store.clear()
        await store.close()


def _evicted() -> tuple[
    list[Evicted], Callable[[list[Evicted]], Awaitable[None]]
]:
    evicted: list[Evicted] = []

    async def on_gone(gone: list[Evicted]) -> None:
        evicted.extend(gone)

    return evicted, on_gone


def _child(name: str, kind: str = "file") -> FileStat:
    folder = kind == "folder"
    return FileStat(
        name=name, type=FileType.DIRECTORY if folder else FileType.FILE
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_the_view_hands_each_dropped_child_to_cleanup(kind):
    evicted, on_gone = _evicted()
    async with _store(kind, 600) as store:
        view = IndexView(
            store, RAMFileCacheStore(), "/data", _owns_all, on_gone=on_gone
        )
        await view.set_dir(
            "/data", [("a", _child("a")), ("sub", _child("sub", "folder"))]
        )
        await view.set_dir("/data", [])
        assert evicted == [
            Evicted("/data/a", folder=False),
            Evicted("/data/sub", folder=True),
        ]


@pytest.mark.asyncio
async def test_a_window_hands_nothing_to_cleanup():
    evicted, on_gone = _evicted()
    view = IndexView(
        RAMIndexCacheStore(),
        RAMFileCacheStore(),
        "/data",
        _owns_all,
        on_gone=on_gone,
    )
    await view.set_dir("/data", [("a", _child("a"))])
    await view.set_dir("/data", [], window=True)
    assert evicted == []


@pytest.mark.asyncio
async def test_cleanup_skips_a_key_the_mount_no_longer_owns():
    # A nested mount took /data/n after the parent listed it: its bytes and
    # overlay are that mount's now.
    evicted, on_gone = _evicted()
    owned = {"/data", "/data/a", "/data/n"}
    view = IndexView(
        RAMIndexCacheStore(),
        RAMFileCacheStore(),
        "/data",
        lambda key: key in owned,
        on_gone=on_gone,
    )
    await view.set_dir("/data", [("a", _child("a")), ("n", _child("n"))])
    owned.discard("/data/n")
    # What set_dir hands back is filtered too, not only what cleanup sees.
    assert await view.set_dir("/data", []) == [
        Evicted("/data/a", folder=False)
    ]
    assert evicted == [Evicted("/data/a", folder=False)]


@pytest.mark.asyncio
async def test_cleanup_rechecks_ownership_after_the_write():
    # The mount table can change between the fenced write and the cleanup
    # that follows it; the second check is the one that counts.
    evicted, on_gone = _evicted()
    owned = {"/data", "/data/a"}
    store = RAMIndexCacheStore()
    view = IndexView(
        store,
        RAMFileCacheStore(),
        "/data",
        lambda key: key in owned,
        on_gone=on_gone,
    )
    await view.set_dir("/data", [("a", _child("a"))])
    original = store.set_dir

    async def mount_then_write(*args, **kwargs):
        gone = await original(*args, **kwargs)
        owned.discard("/data/a")
        return gone

    store.set_dir = mount_then_write
    await view.set_dir("/data", [])
    assert evicted == []


@pytest.mark.asyncio
async def test_cleanup_runs_after_the_fence():
    # Cleanup evicts file-cache entries; run inside the mutation fence it
    # would wait on the lock its own write holds.
    cache = RAMFileCacheStore()
    done: list[str] = []

    async def on_gone(gone: list[Evicted]) -> None:
        async with mutation_lock(cache):
            done.extend(child.path for child in gone)

    view = IndexView(
        RAMIndexCacheStore(), cache, "/data", _owns_all, on_gone=on_gone
    )
    await view.set_dir("/data", [("a", _child("a"))])
    await asyncio.wait_for(view.set_dir("/data", []), 2)
    assert done == ["/data/a"]


@pytest.mark.asyncio
async def test_report_gone_hands_owned_keys_to_cleanup():
    evicted, on_gone = _evicted()
    view = IndexView(
        RAMIndexCacheStore(),
        RAMFileCacheStore(),
        "/data",
        lambda key: key != "/data/n",
        on_gone=on_gone,
    )
    await view.report_gone(
        [Evicted("/data/a", folder=False), Evicted("/data/n", folder=True)]
    )
    assert evicted == [Evicted("/data/a", folder=False)]


@pytest.mark.asyncio
async def test_report_gone_on_a_raw_store_is_a_no_op():
    await RAMIndexCacheStore().report_gone([Evicted("/a", folder=False)])


def _gate(
    answer: bool,
) -> tuple[list[str], Callable[[str, str | None], Awaitable[bool]]]:
    asked: list[str] = []

    async def may_serve(key: str, version: str | None) -> bool:
        asked.append(key)
        return answer

    return asked, may_serve


class _VersionGate:
    def __init__(self, answer: bool) -> None:
        self.answer = answer
        self.asked: list[tuple[str, str | None]] = []

    async def __call__(self, key: str, version: str | None) -> bool:
        self.asked.append((key, version))
        return self.answer


@pytest.mark.asyncio
async def test_the_gate_is_handed_the_stored_version():
    gate = _VersionGate(True)
    view = IndexView(
        RAMIndexCacheStore(),
        RAMFileCacheStore(),
        "/data",
        _owns_all,
        may_serve_listing=gate,
    )
    await view.set_dir("/data", [("a", _child("a"))], version="v1")
    await view.set_partial_dir("/data/p", [("b", _child("b"))])
    await view.list_dir("/data")
    await view.list_dir("/data/p")
    assert gate.asked == [("/data", "v1"), ("/data/p", None)]


@pytest.mark.asyncio
async def test_a_refusal_keeps_the_version_for_the_next_serve():
    gate = _VersionGate(False)
    async with _store("ram", 600) as store:
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            may_serve_listing=gate,
        )
        await view.set_dir("/data", [("a", _child("a"))], version="v1")
        assert (await view.list_dir("/data")).status == LookupStatus.EXPIRED
        gate.answer = True
        served = await view.list_dir("/data")
        assert served.entries == ["/data/a"]
        assert served.version == "v1"
        assert gate.asked == [("/data", "v1"), ("/data", "v1")]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
@pytest.mark.parametrize("partial", [False, True])
async def test_a_refused_listing_reads_expired_and_stays_stored(kind, partial):
    # Refusing is not dropping: the listing stays for the re-list to diff
    # against, and every reader already re-lists an EXPIRED answer.
    asked, may_serve = _gate(False)
    async with _store(kind, 600) as store:
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            may_serve_listing=may_serve,
        )
        writer = view.set_partial_dir if partial else view.set_dir
        await writer("/data", [("a", _child("a"))])
        assert (await view.list_dir("/data")).status == LookupStatus.EXPIRED
        assert asked == ["/data"]
        stored = await store.list_dir("/data")
        assert (stored.partial_entries if partial else stored.entries) == [
            "/data/a"
        ]


@pytest.mark.asyncio
async def test_a_served_listing_passes_through():
    _, may_serve = _gate(True)
    view = IndexView(
        RAMIndexCacheStore(),
        RAMFileCacheStore(),
        "/data",
        _owns_all,
        may_serve_listing=may_serve,
    )
    await view.set_dir("/data", [("a", _child("a"))])
    assert (await view.list_dir("/data")).entries == ["/data/a"]


@pytest.mark.asyncio
async def test_the_gate_is_asked_only_about_a_listing_the_store_has():
    asked, may_serve = _gate(False)
    store = RAMIndexCacheStore()
    owned = {"/data", "/data/old"}
    view = IndexView(
        store,
        RAMFileCacheStore(),
        "/data",
        lambda key: key in owned or key.startswith("/data/x"),
        may_serve_listing=may_serve,
    )
    assert (await view.list_dir("/data/x")).status == LookupStatus.NOT_FOUND
    await store.set_dir(
        "/data/old",
        [("a", _child("a"))],
        datetime.now(timezone.utc) - timedelta(seconds=1),
    )
    assert (await view.list_dir("/data/old")).status == LookupStatus.EXPIRED
    assert (await view.list_dir("/elsewhere")).status == LookupStatus.NOT_FOUND
    assert asked == []


@pytest.mark.asyncio
async def test_ownership_lost_during_the_read_stays_not_found():
    asked, may_serve = _gate(False)
    store = RAMIndexCacheStore()
    owned = {"/data"}
    await store.set_dir("/data", [("a", _child("a"))])
    original = store.list_dir

    async def unmount_mid_read(key, child=None):
        result = await original(key, child)
        owned.clear()
        return result

    store.list_dir = unmount_mid_read
    view = IndexView(
        store,
        RAMFileCacheStore(),
        "/data",
        lambda key: key in owned,
        may_serve_listing=may_serve,
    )
    assert (await view.list_dir("/data")).status == LookupStatus.NOT_FOUND
    assert asked == []


@pytest.mark.asyncio
async def test_the_gate_runs_outside_the_fence():
    # Task 1.3's gate stats the backend; inside the mutation fence it would
    # hold every writer of the mount for that round trip.
    cache = RAMFileCacheStore()
    entered, release = asyncio.Event(), asyncio.Event()

    async def slow_gate(_key: str, _version: str | None) -> bool:
        entered.set()
        await release.wait()
        return True

    view = IndexView(
        RAMIndexCacheStore(),
        cache,
        "/data",
        _owns_all,
        may_serve_listing=slow_gate,
    )
    await view.set_dir("/data", [("a", _child("a"))])
    reading = asyncio.create_task(view.list_dir("/data"))
    await entered.wait()

    async def write() -> None:
        async with mutation_lock(cache):
            pass

    await asyncio.wait_for(write(), 2)
    release.set()
    assert (await reading).entries == ["/data/a"]


@pytest.mark.asyncio
async def test_every_written_folder_is_noted_after_its_write():
    # The note is what lets the same command trust the listing; noting it
    # before the store holds it would trust a listing another reader sees
    # half-written.
    noted: list[str] = []
    store = RAMIndexCacheStore()
    original = store.set_dir

    async def write_then_check(*args, **kwargs):
        assert noted == []
        return await original(*args, **kwargs)

    store.set_dir = write_then_check
    view = IndexView(
        store,
        RAMFileCacheStore(),
        "/data",
        _owns_all,
        note_written=noted.append,
    )
    await view.set_dir("/data", [("a", _child("a"))])
    await view.set_partial_dir("/data/p", [("b", _child("b"))])
    view.seed(
        {"/data/s/c": _child("c")},
        {"/data/s": ["/data/s/c"], "/data/t": []},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    assert noted == ["/data", "/data/p", "/data/s", "/data/t"]


@pytest.mark.asyncio
@pytest.mark.parametrize("owns", [_owns_all, _owns_none])
async def test_a_view_answers_holds_subtree_from_its_store(owns):
    holding = RAMIndexCacheStore()
    await holding.set_dir("/data/dir/sub", [("f", _row("f"))])
    cache = RAMFileCacheStore()
    assert await IndexView(holding, cache, "/data", owns).holds_subtree(
        "/data/dir"
    )
    empty = IndexView(RAMIndexCacheStore(), cache, "/data", owns)
    assert not await empty.holds_subtree("/data/dir")


@pytest.mark.asyncio
async def test_a_scratch_store_hints_only_what_its_view_owns():
    # The probe hints through mount.index, the view, not its raw store: a
    # row the view does not own is no lead.
    raw = RAMIndexCacheStore()
    await raw.set_dir("/data", [("a", _row())])
    owned = IndexView(raw, RAMFileCacheStore(), "/data", _owns_all)
    foreign = IndexView(raw, RAMFileCacheStore(), "/data", _owns_none)
    assert await ListingCheckStore(hints=owned).hint("/data/a")
    assert await ListingCheckStore(hints=foreign).hint("/data/a") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("owned", [False, True])
async def test_conditional_replacement_keeps_ownership(owned):
    store = RAMIndexCacheStore()
    await store.put("/data/a", _row())
    old = (await store.get("/data/a")).entry
    view = IndexView(store, RAMFileCacheStore(), "/data", lambda _: owned)
    assert (
        await view.replace_if_unchanged("/data/a", row_json(old), _row("new"))
        is owned
    )
    assert (await store.get("/data/a")).entry.fingerprint == (
        "new" if owned else "a"
    )


@pytest.mark.asyncio
async def test_failed_point_observation_does_not_serve_the_known_stale_listing(
    monkeypatch,
):
    index = RAMIndexCacheStore()
    view = IndexView(index, RAMFileCacheStore(), "/data", lambda _: True)
    await index.set_dir(
        "/other", [("keep", FileStat(name="keep", type=FileType.FILE))]
    )
    await index.set_dir(
        "/data", [("old", FileStat(name="old", type=FileType.FILE))]
    )

    with monkeypatch.context() as patcher:
        patcher.setattr(index, "invalidate_missing", _unavailable)
        with pytest.raises(RuntimeError, match="unavailable"):
            await view.invalidate_missing(["/data/new"])
    assert (await view.list_dir("/data")).status == LookupStatus.EXPIRED
    await view.invalidate_missing(["/data/new"])
    assert (await index.list_dir("/other")).entries == ["/other/keep"]
    await view.set_dir(
        "/data", [("new", FileStat(name="new", type=FileType.FILE))]
    )
    assert (await view.list_dir("/data")).entries == ["/data/new"]


@pytest.mark.asyncio
async def test_failed_observation_recovery_cannot_touch_a_replacement_mount(
    monkeypatch,
):
    index = RAMIndexCacheStore()
    owned = [True]
    view = IndexView(index, RAMFileCacheStore(), "/data", lambda _: owned[0])

    with monkeypatch.context() as patcher:
        patcher.setattr(index, "invalidate_missing", _unavailable)
        with pytest.raises(RuntimeError):
            await view.invalidate_missing(["/data/new"])
    owned[0] = False
    await index.set_dir(
        "/data",
        [("replacement", FileStat(name="replacement", type=FileType.FILE))],
    )
    assert await view.invalidate_missing(["/data/new"]) is False
    await view.refill_token()
    assert (await index.list_dir("/data")).entries == ["/data/replacement"]


@pytest.mark.asyncio
async def test_guarded_refill_drops_a_listing_if_the_fetch_loses_its_generation(
    monkeypatch,
):
    index = RAMIndexCacheStore()
    view = IndexView(index, RAMFileCacheStore(), "/data", lambda p: True)
    current = True
    refill = index.refill_dir

    async def after_write(*args, **kwargs):
        nonlocal current
        current = False
        return await refill(*args, **kwargs)

    token = await view.refill_token()
    monkeypatch.setattr(index, "refill_dir", after_write)
    assert (
        await view.refill_dir(
            "/data/a", [("old", _row())], token, current=lambda: current
        )
        is None
    )
    assert (await view.list_dir("/data/a")).entries is None


@pytest.mark.asyncio
async def test_listing_refill_recovers_a_failed_observation_scope(monkeypatch):
    index = RAMIndexCacheStore()
    view = IndexView(
        index,
        RAMFileCacheStore(),
        "/data",
        lambda p: not p.startswith("/data/nested"),
        excluded_prefixes=lambda: ("/data/nested",),
    )
    await index.set_dir("/data", [("old", _row())])
    await index.set_dir("/other", [("keep", _row())])
    await index.set_dir("/data/nested", [("keep", _row())])
    old = await view.refill_token()

    with monkeypatch.context() as patcher:
        patcher.setattr(index, "invalidate_missing", _unavailable)
        with pytest.raises(RuntimeError):
            await view.invalidate_missing(["/data/new"])
    assert await view.refill_dir("/data", [("old", _row())], old) is None
    fresh = await view.refill_token()
    assert await view.refill_dir("/data", [("old", _row())], old) is None
    assert await view.refill_dir("/data", [("new", _row())], fresh) == [
        Evicted("/data/old", folder=False)
    ]
    assert (await view.list_dir("/data")).entries == ["/data/new"]
    assert (await index.list_dir("/other")).entries == ["/other/keep"]
    assert (await index.list_dir("/data/nested")).entries == [
        "/data/nested/keep"
    ]


@pytest.mark.asyncio
async def test_cancelled_point_observation_keeps_the_view_verified(
    monkeypatch,
):
    index = RAMIndexCacheStore()
    view = IndexView(index, RAMFileCacheStore(), "/data", lambda _: True)
    await index.set_dir("/data", [("old", _row())])

    with monkeypatch.context() as patcher:
        patcher.setattr(index, "invalidate_missing", _cancelled)
        with pytest.raises(asyncio.CancelledError):
            await view.invalidate_missing(["/data/old"])
    assert (await view.list_dir("/data")).entries == ["/data/old"]
    await view.refill_token()
    assert (await index.list_dir("/data")).entries == ["/data/old"]


_TREE = [
    ("/data", [("a", _row()), ("sub", _folder("sub"))]),
    ("/data/sub", [("x", _row("x")), ("nested", _folder("nested"))]),
    ("/data/sub/nested", [("theirs", _row("theirs"))]),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_tree_stays_out_of_a_nested_mount(kind):
    nested = "/data/sub/nested"

    def owns(key: str) -> bool:
        return key != nested and not key.startswith(nested + "/")

    noted: list[str] = []
    async with _store(kind, 600) as store:
        await store.set_dir(nested, [("kept", _row("kept"))])
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            owns,
            note_written=noted.append,
            excluded_prefixes=lambda: (nested,),
        )
        token = await view.refill_token()
        written = await view.refill_dirs(_TREE, token)
        assert list(written) == noted == ["/data", "/data/sub"]
        tree = await view.stored_tree("/data")
        assert tree is not None and set(tree) == {"a", "sub", "sub/x"}
        assert (await store.list_dir(nested)).entries == [nested + "/kept"]
        # Listed while nothing was mounted there, and mounted since.
        await store.set_dir("/data/sub", _TREE[1][1])
        tree = await view.stored_tree("/data")
        assert tree is not None and set(tree) == {"a", "sub", "sub/x"}
        assert await view.stored_tree(nested) is None
        assert await view.held_dirs([nested, "/data"]) == {
            "/data": (await store.held_dirs(["/data"]))["/data"]
        }


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_tree_write_replaces_only_what_the_gate_refuses(kind):
    asked: list[tuple[str, str | None]] = []

    async def gate(folder: str, version: str | None) -> bool:
        asked.append((folder, version))
        return version == "pinned"

    cache = RAMFileCacheStore()
    gone: list[Evicted] = []

    async def on_gone(children: list[Evicted]) -> None:
        # Outside the fence, or this would wait for its own caller.
        async with mutation_lock(cache):
            gone.extend(children)

    async with _store(kind, 600) as store:
        view = IndexView(
            store,
            cache,
            "/data",
            _owns_all,
            on_gone=on_gone,
            may_serve_listing=gate,
        )
        token = await store.refill_token()
        await store.set_dir("/data", [("stale", _row("stale"))], version="old")
        await store.set_dir(
            "/data/sub", [("kept", _row("kept"))], version="pinned"
        )
        written = await asyncio.wait_for(view.refill_dirs(_TREE, token), 5)
        assert asked == [("/data", "old"), ("/data/sub", "pinned")]
        assert gone == [Evicted("/data/stale", folder=False)]
        assert written == {"/data": gone, "/data/sub/nested": []}
        assert (await store.list_dir("/data/sub")).entries == [
            "/data/sub/kept"
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_tree_asks_the_gate_of_a_folder_as_it_opens_it(kind):
    asked: list[str] = []

    async def gate(folder: str, version: str | None) -> bool:
        asked.append(folder)
        return folder != "/data/sub"

    async with _store(kind, 600) as store:
        await store.refill_dirs(_TREE, await store.refill_token())
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            may_serve_listing=gate,
        )
        assert await view.stored_tree("/data") is None
        assert asked == ["/data", "/data/sub"]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
@pytest.mark.parametrize(
    ("taken", "asked"),
    [
        ("/data/sub/x", None),
        ("/data/sub/x", "/data/sub"),
        # An empty folder, read ahead of the one the walk opens first.
        ("/data/none", "/data/sub"),
        ("/data/none", "/data/none"),
    ],
)
async def test_a_tree_serves_nothing_its_mount_does_not_own(
    kind, taken, asked
):
    lost: set[str] = set()

    async def gate(folder: str, version: str | None) -> bool:
        if folder == asked:
            lost.add(taken)
        return True

    async with _store(kind, 600) as store:
        await store.refill_dirs(
            [
                (
                    "/data",
                    [("none", _folder("none")), ("sub", _folder("sub"))],
                ),
                ("/data/none", []),
                ("/data/sub", [("x", _row("x"))]),
            ],
            await store.refill_token(),
        )
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            lambda key: key not in lost,
            may_serve_listing=gate,
        )
        if asked is None:
            lost.add(taken)
        assert await view.stored_tree("/data") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
@pytest.mark.parametrize(
    ("meanwhile", "found"),
    [
        ("a child is observed", None),
        ("the folder is listed", {"sub": None, "sub/y": "y"}),
        ("a row is written", {"sub": None, "sub/x": "new"}),
        ("the host drops its caches", {"sub": None, "sub/x": "x"}),
    ],
)
@pytest.mark.parametrize("asked", ["/data", "/data/sub"])
@pytest.mark.parametrize("kept", [False, True])
async def test_a_tree_opens_each_folder_as_it_is_by_then(
    kind, meanwhile, found, asked, kept
):
    """Whether it happens as the gate is asked of the folder above or of the
    folder itself, and whether the command has walked the tree before."""
    acting = False

    async def gate(folder: str, version: str | None) -> bool:
        if folder != asked or not acting:
            return True
        if meanwhile == "a child is observed":
            await view.invalidate_missing(["/data/sub/new"])
        elif meanwhile == "the folder is listed":
            await store.set_dir("/data/sub", [("y", _row("y"))])
        elif meanwhile == "a row is written":
            await store.put("/data/sub/x", _row("new"))
        else:
            await store.outdate()
        return True

    async with _store(kind, 600) as store:
        await store.refill_dirs(
            [
                ("/data", [("sub", _folder("sub"))]),
                ("/data/sub", [("x", _row("x"))]),
            ],
            await store.refill_token(),
        )
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            may_serve_listing=gate,
        )
        async with command_scope():
            if kept:
                assert await view.stored_tree("/data") is not None
            acting = True
            tree = await view.stored_tree("/data")
        assert (
            tree and {path: row.fingerprint for path, row in tree.items()}
        ) == found


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_gated_tree_asks_who_owns_a_path_a_few_times_only(kind):
    """However many folders wait to be opened: each ask looks the path up
    among the workspace's mounts."""
    asked = 0

    def owns(path: str) -> bool:
        nonlocal asked
        asked += 1
        return True

    async def gate(folder: str, version: str | None) -> bool:
        return True

    names = [f"d{i}" for i in range(300)]
    async with _store(kind, 600) as store:
        await store.refill_dirs(
            [
                ("/data", [(name, _folder(name)) for name in names]),
                *((f"/data/{name}", [("x", _row("x"))]) for name in names),
            ],
            await store.refill_token(),
        )
        view = IndexView(
            store, RAMFileCacheStore(), "/data", owns, may_serve_listing=gate
        )
        tree = await view.stored_tree("/data")
        assert tree is not None and len(tree) == 600
        assert asked < 6 * len(tree)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_tree_serves_no_version_its_gate_was_not_asked_about(kind):
    asked: list[str | None] = []

    async def gate(folder: str, version: str | None) -> bool:
        asked.append(version)
        if version == "v1":
            await store.set_dir(folder, [("new", _row("new"))], version="v2")
        return True

    async with _store(kind, 600) as store:
        await store.set_dir("/data", [("old", _row("old"))], version="v1")
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            may_serve_listing=gate,
        )
        assert await view.stored_tree("/data") is None
        tree = await view.stored_tree("/data")
        assert tree is not None and set(tree) == {"new"}
        assert asked == ["v1", "v2"]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["fake-redis", "redis"])
async def test_a_tree_read_leaves_out_rows_its_mount_does_not_own(kind):
    async with _store(kind, 600) as store:
        await store.refill_dirs(_TREE, await store.refill_token())
        view = IndexView(
            store, RAMFileCacheStore(), "/data", lambda key: key != "/data/a"
        )
        read = (await view.read_dirs(["/data"]))["/data"]
        assert read.rows == {"/data/sub": _folder("sub")}


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_failed_observation_ends_a_tree_being_read(kind, monkeypatch):
    async def gate(folder: str, version: str | None) -> bool:
        if folder == "/data/sub/nested":
            monkeypatch.setattr(store, "invalidate_missing", _unavailable)
            with pytest.raises(RuntimeError, match="unavailable"):
                await view.invalidate_missing(["/data/new"])
        return True

    async with _store(kind, 600) as store:
        await store.refill_dirs(_TREE, await store.refill_token())
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            may_serve_listing=gate,
        )
        assert await view.stored_tree("/data") is None


async def _refuse_writes(store: IndexCacheStore, folder: str) -> None:
    """Make each write of one folder's listing fail."""
    if isinstance(store, RedisIndexCacheStore):
        await store._client.set(store._children_key(folder), "no listing")
        return
    refill = store.refill_dir

    async def refuse(path, *args, **kwargs):
        if path == folder:
            raise ResponseError("no listing")
        return await refill(path, *args, **kwargs)

    setattr(store, "refill_dir", refuse)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["ram", "fake-redis", "redis"])
async def test_a_failed_folder_leaves_the_others_cleaned_up(kind):
    noted: list[str] = []
    gone: list[Evicted] = []

    async def on_gone(children: list[Evicted]) -> None:
        gone.extend(children)

    async with _store(kind, 600) as store:
        past = datetime.now(timezone.utc) - timedelta(seconds=1)
        await store.set_dir("/data", [("stale", _row("stale"))], past)
        await _refuse_writes(store, "/data/sub/nested")
        view = IndexView(
            store,
            RAMFileCacheStore(),
            "/data",
            _owns_all,
            on_gone=on_gone,
            note_written=noted.append,
        )
        with pytest.raises(ResponseError):
            await view.refill_dirs(_TREE, await view.refill_token())
        assert noted == ["/data", "/data/sub"]
        assert gone == [Evicted("/data/stale", folder=False)]


@pytest.mark.asyncio
async def test_a_failed_observation_keeps_a_tree_out_both_ways(monkeypatch):
    store = RAMIndexCacheStore()
    view = IndexView(store, RAMFileCacheStore(), "/data", _owns_all)
    await store.refill_dirs(_TREE, await store.refill_token())
    token = await view.refill_token()
    with monkeypatch.context() as patcher:
        patcher.setattr(store, "invalidate_missing", _unavailable)
        with pytest.raises(RuntimeError, match="unavailable"):
            await view.invalidate_missing(["/data/new"])
    assert await view.stored_tree("/data") is None
    assert await view.held_dirs(["/data"]) == {}
    # With no live listing left to keep, only the view refuses the write.
    await store.outdate()
    assert await view.refill_dirs(_TREE, token) == {}
    assert len(await store.refill_dirs(_TREE, token)) == len(_TREE)


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["read_dirs", "held_dirs"])
async def test_a_tree_read_answers_nothing_once_its_mount_is_gone(method):
    owned = True
    store = RAMIndexCacheStore()
    await store.refill_dirs(_TREE, await store.refill_token())
    original = getattr(store, method)

    async def retire(*args):
        nonlocal owned
        answer = await original(*args)
        owned = False
        return answer

    setattr(store, method, retire)
    view = IndexView(store, RAMFileCacheStore(), "/data", lambda _: owned)
    assert await getattr(view, method)(["/data"]) == {}
