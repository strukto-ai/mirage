import asyncio
import os
from contextlib import nullcontext
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
import pytest_asyncio
from fakeredis.aioredis import FakeRedis

from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index import Evicted, LookupStatus, RAMIndexCacheStore
from mirage.cache.index.config import row_json
from mirage.cache.index.constants import TREE_READ_PAGE
from mirage.cache.index.redis import RedisIndexCacheStore
from mirage.cache.index.scope import command_scope
from mirage.cache.index.store import IndexCacheStore
from mirage.cache.index.view import IndexView
from mirage.errors.types import OperationNotSupportedError
from mirage.types import FileStat, FileType
from mirage.utils.clock import ManualClock


async def _unavailable(paths):
    raise RuntimeError("unavailable")


@pytest_asyncio.fixture(params=["ram", "fake-redis", "redis"])
async def store_factory(request):
    backend = request.param
    url = os.environ.get("REDIS_URL")
    if backend == "redis" and not url:
        pytest.skip("REDIS_URL not set")
    client = FakeRedis() if backend == "fake-redis" else None
    prefix = f"contract:[{uuid4()}]:"
    stores = []

    def build(ttl=3600, clock=None):
        if backend == "ram":
            if stores:
                return stores[0]
            value = RAMIndexCacheStore(ttl=ttl, clock=clock)
        else:
            value = RedisIndexCacheStore(
                ttl=ttl,
                clock=clock,
                client=client,
                url=url or "redis://localhost:6379/0",
                key_prefix=prefix,
            )
        stores.append(value)
        return value

    yield build
    cleanup = build()
    await cleanup.clear()
    for value in stores:
        await value.close()
    if client is not None:
        await client.aclose()


@pytest.fixture
def store(store_factory):
    return store_factory()


def entry(name="a"):
    return FileStat(
        name=name,
        type=FileType.FILE,
        size=2,
        modified="2026-09-05T10:55:39.123000Z",
        fingerprint=name,
        extra={"nested": {"tags": ["x", "y"]}},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("listed", "placed"),
    [
        (["a", "z"], ["/d/a", "/d/m", "/d/z"]),
        (["z", "a"], ["/d/m", "/d/z", "/d/a"]),
        (["z", "y"], ["/d/m", "/d/z", "/d/y"]),
        (["b", "a"], ["/d/b", "/d/a", "/d/m"]),
    ],
)
async def test_a_new_child_goes_before_the_first_one_past_it(
    store, listed, placed
):
    await store.set_dir("/d", [(name, entry(name)) for name in listed])
    await store.add_entry("/d/m", entry("m"))
    assert (await store.list_dir("/d")).entries == placed


@pytest.mark.asyncio
async def test_put_and_get(store):
    row = FileStat(
        name="Test File",
        type=FileType.FILE,
        modified="2026-04-01T00:00:00.000Z",
        fingerprint="file1",
    )
    await store.put("/folder/test_file.txt", row)
    result = await store.get("/folder/test_file.txt")
    assert result.entry == row


@pytest.mark.asyncio
async def test_get_not_found(store):
    result = await store.get("/nonexistent/file.txt")
    assert result.status == LookupStatus.NOT_FOUND
    assert result.entry is None


@pytest.mark.asyncio
async def test_list_dir_not_found(store):
    result = await store.list_dir("/some_dir")
    assert result.status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_set_dir_preserves_insertion_order(store):
    names = [
        "2026-05-03_zebra__id3.gdoc.json",
        "2026-05-02_apple__id2.gdoc.json",
        "2026-05-01_mango__id1.gdoc.json",
    ]
    await store.set_dir("/mydir", [(name, entry(name)) for name in names])
    result = await store.list_dir("/mydir")
    assert result.status is None
    assert result.entries == [f"/mydir/{name}" for name in names]


@pytest.mark.asyncio
async def test_set_dir_root(store):
    entries = [
        (
            "top.txt",
            FileStat(name="T", type=FileType.FILE, fingerprint="t"),
        ),
    ]
    await store.set_dir("/", entries)
    result = await store.list_dir("/")
    assert result.status is None
    assert result.entries == ["/top.txt"]


@pytest.mark.asyncio
async def test_list_dir_fresh(store):
    entries = [
        (
            "file.txt",
            FileStat(name="F", type=FileType.FILE, fingerprint="f"),
        ),
    ]
    future = datetime.now(timezone.utc) + timedelta(seconds=3600)
    await store.set_dir("/dir", entries, expired_at=future)
    result = await store.list_dir("/dir")
    assert result.status is None
    assert result.entries == ["/dir/file.txt"]


@pytest.mark.asyncio
async def test_clear(store):
    row = entry()
    await store.put("/folder/test.txt", row)
    await store.set_dir("/folder", [("test.txt", row)])

    await store.clear()
    result = await store.get("/folder/test.txt")
    assert result.status == LookupStatus.NOT_FOUND
    result = await store.list_dir("/folder")
    assert result.status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_listing_lifecycle(store):
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND
    await store.set_dir("/dir", [])
    assert (await store.list_dir("/dir")).entries == []
    await store.set_dir("/dir", [("b", entry("b")), ("a", entry())])
    assert (await store.list_dir("/dir")).entries == ["/dir/b", "/dir/a"]
    assert (await store.get("/dir/a")).entry == entry()
    await store.invalidate_dir("/dir")
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND
    assert (await store.get("/dir/a")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize("offset", [-1, 0])
async def test_past_deadline_is_not_clamped(store, offset):
    deadline = datetime.now(timezone.utc) + timedelta(seconds=offset)
    await store.set_dir("/dir", [("a", entry())], deadline)
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_invalidate_preserves_stale_distinction_and_can_refill(store):
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    store.seed({"/dir/a": entry()}, {"/dir": ["/dir/a"], "/empty": []}, future)
    await store.invalidate()
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    assert (await store.list_dir("/empty")).status == LookupStatus.EXPIRED
    assert (await store.list_dir("/absent")).status == LookupStatus.NOT_FOUND
    assert (await store.get("/dir/a")).entry is not None
    await store.set_dir("/dir", [], future)
    assert (await store.list_dir("/dir")).entries == []
    assert (await store.list_dir("/empty")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_seeds_merge_copy_inputs_and_flush_on_close(
    store, store_factory
):
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    children = {"/one": ["/one/a"]}
    store.seed({"/one/a": entry()}, children, future)
    children["/one"].clear()
    store.seed(
        {"/two/b": entry("b")}, {"/two": ["/two/b"], "/empty": []}, future
    )
    await store.close()
    await store.close()
    reader = store_factory()
    assert (await reader.list_dir("/one")).entries == ["/one/a"]
    assert (await reader.list_dir("/two")).entries == ["/two/b"]
    assert (await reader.list_dir("/empty")).entries == []
    assert set(await reader.entries()) == {"/one/a", "/two/b"}


@pytest.mark.asyncio
async def test_clear_discards_pending_seeds(store):
    store.seed({"/a": entry()}, {"/": ["/a"]}, datetime.now(timezone.utc))
    await store.clear()
    assert await store.entries() == {}
    assert (await store.list_dir("/")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "root, lookalike",
    [("/chan/day", "/chan/daytime"), ("/a[1]", "/a1")],
    ids=["plain", "glob-metacharacters"],
)
async def test_prefix_invalidation_is_literal_and_scoped(
    store, root, lookalike
):
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    removed = [root, root + "/nested"]
    retained = [lookalike, root + "-other"]
    for path in removed + retained:
        await store.set_dir(path, [("a", entry())], future)
    await store.invalidate_prefix(root)
    for path in removed:
        assert (await store.list_dir(path)).status == LookupStatus.NOT_FOUND
        assert (await store.get(path + "/a")).status == LookupStatus.NOT_FOUND
    for path in retained:
        assert (await store.list_dir(path)).entries == [path + "/a"]
        assert (await store.get(path + "/a")).entry == entry()


@pytest.mark.asyncio
async def test_invalidation_is_visible_to_other_clients(store, store_factory):
    peer = store_factory()
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    await store.set_dir("/dir", [("a", entry())], future)
    await peer.invalidate()
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    await store.set_dir("/dir", [], future)
    assert (await peer.list_dir("/dir")).entries == []
    await peer.invalidate_dir("/dir")
    await store.invalidate()
    assert (await peer.list_dir("/dir")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_a_listing_expires_after_the_ttl(store_factory):
    clock = ManualClock(start=1000)
    store = store_factory(ttl=1, clock=clock)
    assert store.ttl == 1
    await store.set_dir("/dir", [("a", entry())])
    got = (await store.get("/dir/a")).entry
    assert (await store.list_dir("/dir")).entries == ["/dir/a"]
    clock.advance(1)
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    assert (await store.get("/dir/a")).entry == got
    await store.invalidate_dir("/dir")
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND
    assert (await store.get("/dir/a")).status == LookupStatus.NOT_FOUND


def folder(name):
    return FileStat(name=name, type=FileType.DIRECTORY, fingerprint=name)


@pytest.mark.asyncio
async def test_batch_returns_only_requested_retained_rows(store):
    assert await store.get_many([]) == {}
    store.seed(
        {
            "/dir/a": entry(),
            "/dir/sub": folder("sub"),
            "/dir/other": entry("other"),
        },
        {"/dir": ["/dir/a", "/dir/sub", "/dir/other"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    assert await store.get_many([]) == {}
    assert await store.get_many(
        ["/dir/a", "/dir/missing", "/dir/sub", "/dir/a"]
    ) == {"/dir/a": entry(), "/dir/sub": folder("sub")}


@pytest.mark.asyncio
async def test_batch_keeps_rows_after_their_parent_listing_expires(store):
    past = datetime.now(timezone.utc) - timedelta(seconds=1)
    await store.set_dir("/dir", [("a", entry())], past)
    assert await store.get_many(["/dir/a", "/dir/missing"]) == {
        "/dir/a": entry()
    }
    assert (await store.get("/dir/a")).entry == entry()
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_default_batch_reads_each_distinct_path_once(monkeypatch):
    store = RAMIndexCacheStore()
    await store.put("/dir/a", entry())
    asked = []
    original = store.get

    async def get(key):
        asked.append(key)
        return await original(key)

    monkeypatch.setattr(store, "get", get)
    assert await IndexCacheStore.get_many(
        store, ["/dir/a", "/dir/missing", "/dir/a"]
    ) == {"/dir/a": entry()}
    assert asked == ["/dir/a", "/dir/missing"]
    assert await IndexCacheStore.get_many(store, []) == {}
    assert asked == ["/dir/a", "/dir/missing"]


@pytest.mark.asyncio
async def test_first_listing_evicts_nothing(store):
    assert await store.set_dir("/dir", [("a", entry())]) == []


@pytest.mark.asyncio
async def test_relist_evicts_the_rows_it_no_longer_names(store):
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))])
    assert await store.set_dir("/dir", [("b", entry("b"))]) == [
        Evicted("/dir/a", folder=False)
    ]
    assert (await store.get("/dir/a")).status == LookupStatus.NOT_FOUND
    assert (await store.get("/dir/b")).entry is not None
    assert (await store.list_dir("/dir")).entries == ["/dir/b"]


@pytest.mark.asyncio
async def test_relist_over_an_expired_listing_still_evicts(store):
    past = datetime.now(timezone.utc) - timedelta(seconds=1)
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))], past)
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    assert await store.set_dir("/dir", [("b", entry("b"))]) == [
        Evicted("/dir/a", folder=False)
    ]
    assert (await store.get("/dir/a")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_dropped_folders_take_their_subtrees(store):
    await store.set_dir(
        "/dir", [("sub", folder("sub")), ("f", entry("f")), ("b", folder("b"))]
    )
    await store.set_dir(
        "/dir/sub", [("x", entry("x")), ("deep", folder("deep"))]
    )
    await store.set_dir("/dir/sub/deep", [("y", entry("y"))])
    await store.set_dir("/dir/sub2", [("z", entry("z"))])
    await store.set_dir("/dir/b", [("old", entry("old"))])
    await store.set_dir("/dir/b/nested", [("keep", entry("keep"))])
    assert await store.set_dir(
        "/dir", [("f", entry("f"))], excluded=("/dir/b/nested",)
    ) == [Evicted("/dir/sub", folder=True), Evicted("/dir/b", folder=True)]
    for path in ["/dir/sub", "/dir/sub/x", "/dir/sub/deep/y", "/dir/b/old"]:
        assert (await store.get(path)).status == LookupStatus.NOT_FOUND
    for path in ["/dir/sub", "/dir/sub/deep", "/dir/b"]:
        assert (await store.list_dir(path)).status == LookupStatus.NOT_FOUND
    for path in ["/dir/sub2/z", "/dir/b/nested/keep"]:
        assert (await store.list_dir(path.rsplit("/", 1)[0])).entries == [path]
        assert (await store.get(path)).entry is not None


@pytest.mark.asyncio
async def test_partial_listing_evicts_nothing(store):
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))])
    await store.set_partial_dir("/dir", [("b", entry("b"))])
    assert (await store.get("/dir/a")).entry is not None


@pytest.mark.asyncio
async def test_relist_keeps_rows_only_put_wrote(store):
    await store.put("/dir/p", entry("p"))
    await store.set_dir("/dir", [("a", entry())])
    assert await store.set_dir("/dir", []) == [Evicted("/dir/a", folder=False)]
    assert (await store.get("/dir/p")).entry is not None


@pytest.mark.asyncio
async def test_a_window_listing_evicts_nothing(store):
    # A window names what to show, not every child: dropping out of it is
    # not deletion, so the row stays while the listing is served whole.
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))])
    assert await store.set_dir("/dir", [("b", entry("b"))], window=True) == []
    assert (await store.get("/dir/a")).entry is not None
    listing = await store.list_dir("/dir")
    assert listing.entries == ["/dir/b"]
    # It is kept a window, so nothing reads it as proof of absence; a
    # complete listing after it is no window.
    assert listing.window
    await store.set_dir("/dir", [("b", entry("b"))])
    assert not (await store.list_dir("/dir")).window


@pytest.mark.asyncio
async def test_a_full_relist_over_a_partial_diffs_only_what_it_named(store):
    # The partial listing never claimed "a", so a later full listing has no
    # evidence that "a" went away; only "b", which it named, can be gone.
    await store.put("/dir/a", entry())
    await store.set_partial_dir("/dir", [("b", entry("b"))])
    assert await store.set_dir("/dir", []) == [Evicted("/dir/b", folder=False)]
    assert (await store.get("/dir/a")).entry is not None


@pytest.mark.asyncio
async def test_a_relist_after_invalidate_still_evicts(store):
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))])
    await store.invalidate()
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    assert await store.set_dir("/dir", [("b", entry("b"))]) == [
        Evicted("/dir/a", folder=False)
    ]
    assert (await store.get("/dir/a")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_a_relist_diffs_against_a_pending_seed(store):
    store.seed(
        {"/dir/a": entry(), "/dir/b": entry("b")},
        {"/dir": ["/dir/a", "/dir/b"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    assert await store.set_dir("/dir", [("b", entry("b"))]) == [
        Evicted("/dir/a", folder=False)
    ]


@pytest.mark.asyncio
async def test_a_dropped_listed_folder_without_a_folder_row_is_a_folder(store):
    # Classified by whether it holds a listing, not by its row's type.
    await store.set_dir("/dir", [("sub", entry("sub"))])
    await store.set_dir("/dir/sub", [("x", entry("x"))])
    assert await store.set_dir("/dir", []) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (await store.get("/dir/sub/x")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_a_relist_after_invalidate_dir_still_evicts(store):
    # Dropping a listing (a warm, a mutation) must not throw away what the
    # next re-list compares against.
    await store.set_dir("/dir", [("a", entry()), ("sub", folder("sub"))])
    await store.invalidate_dir("/dir")
    assert (await store.list_dir("/dir")).status == LookupStatus.NOT_FOUND
    assert await store.set_dir("/dir", []) == [
        Evicted("/dir/a", folder=False),
        Evicted("/dir/sub", folder=True),
    ]
    assert await store.set_dir("/dir", []) == []


@pytest.mark.asyncio
async def test_a_window_after_invalidate_dir_evicts_nothing(store):
    await store.set_dir("/dir", [("a", entry())])
    await store.invalidate_dir("/dir")
    assert await store.set_dir("/dir", [], window=True) == []
    assert await store.set_dir("/dir", []) == []


@pytest.mark.asyncio
async def test_a_partial_after_invalidate_dir_keeps_the_tombstone(store):
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))])
    await store.invalidate_dir("/dir")
    await store.set_partial_dir("/dir", [("b", entry("b"))])
    assert await store.set_dir("/dir", [("b", entry("b"))]) == [
        Evicted("/dir/a", folder=False)
    ]


@pytest.mark.asyncio
async def test_invalidate_prefix_keeps_an_existing_tombstone(store):
    # A warm resolving a folder drops its parent's listing and then the
    # folder's own prefix before listing it; the evidence has to survive
    # that cascade or the re-list finds nothing gone.
    await store.set_dir("/dir", [("a", entry()), ("b", entry("b"))])
    await store.invalidate_dir("/dir")
    await store.invalidate_prefix("/dir")
    assert await store.set_dir("/dir", [("a", entry())]) == [
        Evicted("/dir/b", folder=False)
    ]


@pytest.mark.asyncio
async def test_invalidate_entry_preserves_children_for_relist(store):
    await store.put("/dir", entry("dir"))
    await store.set_dir("/dir", [("a", entry())])
    await store.invalidate_entry("/dir")
    assert (await store.get("/dir")).status == LookupStatus.NOT_FOUND
    assert (await store.list_dir("/dir")).entries == ["/dir/a"]
    assert await store.set_dir("/dir", []) == [Evicted("/dir/a", folder=False)]


@pytest.mark.asyncio
async def test_prefix_invalidation_preserves_excluded_subtrees(store):
    for path in ["/dir/nested", "/dir/nested/sub", "/dir/nested2"]:
        await store.put(path, entry(path))
        await store.set_dir(path, [("a", entry())])
    await store.invalidate_prefix("/dir", excluded=("/dir/nested",))
    for path in ["/dir/nested", "/dir/nested/sub"]:
        assert (await store.get(path)).entry is not None
        assert (await store.list_dir(path)).entries == [path + "/a"]
    assert (await store.get("/dir/nested2/a")).status == LookupStatus.NOT_FOUND


def _sub(kind: FileType) -> FileStat:
    return FileStat(name="sub", type=kind)


@pytest.mark.asyncio
@pytest.mark.parametrize("prior", ["listed", "invalidated", "unlisted"])
async def test_directory_replaced_by_file_evicts_old_subtree(store, prior):
    old, new = _sub(FileType.DIRECTORY), _sub(FileType.FILE)
    if prior == "unlisted":
        await store.put("/dir/sub", old)
    else:
        await store.set_dir("/dir", [("sub", old)])
    await store.set_dir("/dir/sub", [("old", entry("old"))])
    await store.put("/dir/sub/unlisted", entry("unlisted"))
    await store.set_dir("/dir/sub/nested", [("keep", entry("keep"))])
    await store.set_dir("/dir/sub2", [("keep", entry("keep"))])
    if prior == "invalidated":
        await store.invalidate_dir("/dir")
    assert await store.set_dir(
        "/dir", [("sub", new)], excluded=("/dir/sub/nested",)
    ) == [Evicted("/dir/sub", folder=True)]
    assert (await store.get("/dir/sub")).entry.type is FileType.FILE
    assert (await store.list_dir("/dir")).entries == ["/dir/sub"]
    assert (await store.list_dir("/dir/sub")).status == LookupStatus.NOT_FOUND
    for path in ["/dir/sub/old", "/dir/sub/unlisted"]:
        assert (await store.get(path)).status == LookupStatus.NOT_FOUND
    for path in ["/dir/sub/nested", "/dir/sub2"]:
        assert (await store.list_dir(path)).entries == [path + "/keep"]
    assert await store.set_dir("/dir", [("sub", new)]) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("prior", ["listed", "invalidated", "unlisted"])
async def test_folder_known_by_its_row_replaced_by_file_evicts_rows(
    store, prior
):
    # The folder's own listing was never cached, so only its row's type
    # says it was a folder.
    old, new = _sub(FileType.DIRECTORY), _sub(FileType.FILE)
    if prior == "unlisted":
        await store.put("/dir/sub", old)
    else:
        await store.set_dir("/dir", [("sub", old)])
    await store.put("/dir/sub/stray", entry("stray"))
    if prior == "invalidated":
        await store.invalidate_dir("/dir")
    assert await store.set_dir("/dir", [("sub", new)]) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize("prior", ["listed", "invalidated", "unlisted"])
async def test_directory_relist_preserves_subtree(store, prior):
    child = _sub(FileType.DIRECTORY)
    if prior != "unlisted":
        await store.set_dir("/dir", [("sub", child)])
    await store.set_dir("/dir/sub", [("keep", entry("keep"))])
    if prior == "invalidated":
        await store.invalidate_dir("/dir")
    assert await store.set_dir("/dir", [("sub", child)]) == []
    assert (await store.list_dir("/dir/sub")).entries == ["/dir/sub/keep"]
    assert (await store.get("/dir/sub/keep")).entry is not None
    assert await store.set_dir("/dir", []) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (await store.get("/dir/sub/keep")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_repeated_partial_invalidation_preserves_full_baseline(store):
    await store.set_dir(
        "/dir", [("a", entry()), ("sub", folder("sub")), ("b", entry("b"))]
    )
    await store.set_dir("/dir/sub", [("old", entry("old"))])
    await store.invalidate_dir("/dir")
    await store.set_partial_dir("/dir", [("b", entry("b")), ("c", entry("c"))])
    await store.invalidate_dir("/dir")
    gone = await store.set_dir("/dir", [("b", entry("b"))])
    assert sorted(gone, key=lambda child: child.path) == [
        Evicted("/dir/a", folder=False),
        Evicted("/dir/c", folder=False),
        Evicted("/dir/sub", folder=True),
    ]
    assert (await store.get("/dir/sub/old")).status == LookupStatus.NOT_FOUND
    assert (await store.list_dir("/dir")).entries == ["/dir/b"]


@pytest.mark.asyncio
@pytest.mark.parametrize("invalidate_again", [False, True])
@pytest.mark.parametrize("retained", [False, True])
async def test_repeated_partial_invalidation_preserves_folder_evidence(
    store, invalidate_again, retained
):
    await store.set_dir("/dir", [("sub", folder("sub"))])
    await store.put("/dir/sub/orphan", entry("orphan"))
    await store.invalidate_dir("/dir")
    await store.set_partial_dir("/dir", [("sub", entry("sub"))])
    if invalidate_again:
        await store.invalidate_dir("/dir")
    rows = [("sub", entry("sub"))] if retained else []
    assert await store.set_dir("/dir", rows) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (
        await store.get("/dir/sub/orphan")
    ).status == LookupStatus.NOT_FOUND
    if retained:
        assert (await store.get("/dir/sub")).entry.type is FileType.FILE
    else:
        assert (await store.get("/dir/sub")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_a_seed_stamps_every_folder_it_writes(store, store_factory):
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    store.seed(
        {
            "/repo/a": entry(),
            "/repo/sub": folder("sub"),
            "/repo/sub/b": entry("b"),
        },
        {"/repo": ["/repo/a", "/repo/sub"], "/repo/sub": ["/repo/sub/b"]},
        future,
        version="v1",
    )
    await store.close()
    reader = store_factory()
    assert (await reader.list_dir("/repo")).version == "v1"
    assert (await reader.list_dir("/repo/sub")).version == "v1"


@pytest.mark.asyncio
async def test_an_unversioned_relist_clears_the_version(store):
    await store.set_dir("/dir", [("a", entry())], version="v1")
    assert (await store.list_dir("/dir")).version == "v1"
    await store.set_dir("/dir", [("a", entry())])
    listing = await store.list_dir("/dir")
    assert listing.entries == ["/dir/a"]
    assert listing.version is None


@pytest.mark.asyncio
async def test_a_partial_listing_never_inherits_the_version(store):
    await store.set_dir("/dir", [("a", entry())], version="v1")
    await store.set_partial_dir("/dir", [("b", entry("b"))])
    listing = await store.list_dir("/dir")
    assert listing.partial_entries == ["/dir/b"]
    assert listing.version is None


@pytest.mark.asyncio
async def test_an_unversioned_seed_clears_the_version(store):
    future = datetime.now(timezone.utc) + timedelta(hours=1)
    store.seed({"/dir/a": entry()}, {"/dir": ["/dir/a"]}, future, version="v1")
    assert (await store.list_dir("/dir")).version == "v1"
    store.seed({"/dir/a": entry()}, {"/dir": ["/dir/a"]}, future, version=None)
    listing = await store.list_dir("/dir")
    assert listing.entries == ["/dir/a"]
    assert listing.version is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "listings,row,state,probe,expected",
    [
        pytest.param(["/d/sub"], None, "normal", "/d", True, id="descendant"),
        pytest.param(["/d"], None, "nonempty", "/d", True, id="own nonempty"),
        pytest.param(["/d"], None, "normal", "/d", True, id="own empty"),
        pytest.param(
            ["/d/sub"], None, "expired", "/d", True, id="TTL expired"
        ),
        pytest.param(
            ["/d/sub"],
            None,
            "invalidated",
            "/d",
            True,
            id="generation expired",
        ),
        pytest.param([], ["/d", "file"], "normal", "/d", False, id="file row"),
        pytest.param(
            [], ["/d", "folder"], "normal", "/d", False, id="folder row"
        ),
        pytest.param(
            ["/d/sub"],
            ["/d", "file"],
            "normal",
            "/d",
            True,
            id="listing below file row",
        ),
        pytest.param(
            ["/", "/d", "/d/sub"],
            None,
            "buried",
            "/d",
            False,
            id="buried listings",
        ),
        pytest.param(
            [], ["/d/sub/f", "file"], "normal", "/d", False, id="row below"
        ),
        pytest.param(
            ["/d-old/sub", "/d.bak", "/dx"],
            None,
            "normal",
            "/d",
            False,
            id="lookalikes",
        ),
        pytest.param([], None, "normal", "/", False, id="empty root"),
        pytest.param(["/a"], None, "normal", "/", True, id="populated root"),
        pytest.param(
            ["/d/"], None, "normal", "/d", True, id="trailing listing"
        ),
        pytest.param(
            ["/d/sub"], None, "normal", "/d/", True, id="trailing probe"
        ),
        pytest.param(["/d/sub"], None, "seeded", "/d", True, id="seeded"),
        pytest.param(["/d/sub"], None, "partial", "/d", True, id="partial"),
    ],
)
async def test_holds_subtree(store, listings, row, state, probe, expected):
    if row is not None:
        kind = FileType.DIRECTORY if row[1] == "folder" else FileType.FILE
        await store.put(row[0], FileStat(name="row", type=kind))
    if state == "seeded":
        store.seed(
            {},
            dict.fromkeys(listings, []),
            datetime.now(timezone.utc) + timedelta(hours=1),
        )
    else:
        for path in listings:
            if state == "partial":
                await store.set_partial_dir(path, [("f", entry("f"))])
            else:
                deadline = (
                    datetime.now(timezone.utc) - timedelta(seconds=1)
                    if state == "expired"
                    else None
                )
                await store.set_dir(
                    path,
                    [("f", entry("f"))] if state == "nonempty" else [],
                    deadline,
                )
    if state == "invalidated":
        await store.invalidate()
    if state == "buried":
        for path in reversed(listings):
            await store.invalidate_dir(path)
    assert await store.holds_subtree(probe) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("expired", [False, True])
async def test_conditional_replacement_preserves_listing(store, expired):
    deadline = datetime.now(timezone.utc) + timedelta(
        seconds=-1 if expired else 3600
    )
    await store.set_dir("/dir", [("a", entry())], deadline, version="v1")
    listing = await store.list_dir("/dir")
    assert listing.status == (LookupStatus.EXPIRED if expired else None)
    old = (await store.get("/dir/a")).entry
    replacement = entry("confirmed")
    assert await store.replace_if_unchanged(
        "/dir/a", row_json(old), replacement
    )
    current = (await store.get("/dir/a")).entry
    assert current == replacement
    assert await store.list_dir("/dir") == listing
    pinned = replace(replacement, modified="pinned")
    assert await store.replace_if_unchanged(
        "/dir/a", row_json(current), pinned
    )
    assert (await store.get("/dir/a")).entry == pinned
    assert await store.list_dir("/dir") == listing
    assert not await store.replace_if_unchanged(
        "/dir/a", row_json(old), replacement
    )
    assert not await store.replace_if_unchanged(
        "/missing", row_json(old), replacement
    )
    assert not await IndexCacheStore.replace_if_unchanged(
        store, "/dir/a", row_json(pinned), old
    )
    assert (await store.get("/dir/a")).entry == pinned


@pytest.mark.asyncio
async def test_conditional_replacement_observes_pending_seed(store):
    old = replace(entry(), modified="old")
    await store.put("/dir/a", old)
    seeded = replace(old, extra={"nested": {"tags": ["changed"]}})
    store.seed(
        {"/dir/a": seeded},
        {"/dir": ["/dir/a"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    assert not await store.replace_if_unchanged(
        "/dir/a", row_json(old), entry("confirmed")
    )
    assert (await store.get("/dir/a")).entry == seeded


@pytest.mark.asyncio
@pytest.mark.parametrize("window", [False, True])
async def test_narrow_mutation_keeps_siblings_and_demotes_parent(
    store, window
):
    await store.set_dir(
        "/dir",
        [("a", entry()), ("b", entry("b"))],
        version="v1",
        window=window,
    )
    await store.invalidate_entry("/dir/a")
    assert (await store.get("/dir/a")).status == LookupStatus.NOT_FOUND
    assert (await store.get("/dir/b")).entry == entry("b")
    listing = await store.list_dir("/dir")
    assert listing.entries is None
    assert listing.partial_entries == ["/dir/b"]
    assert listing.version is None
    assert not listing.window


@pytest.mark.asyncio
async def test_a_lookup_of_one_child_narrows_to_it_as_listed_now(store):
    await store.set_dir(
        "/dir",
        [("a", entry()), ("b", entry("b"))],
        version="v1",
        window=True,
    )
    named = await store.list_dir("/dir", "/dir/a")
    assert (named.entries, named.version, named.window) == (
        ["/dir/a"],
        "v1",
        True,
    )
    assert (await store.list_dir("/dir", "/dir/z")).entries == []
    await store.invalidate_entry("/dir/a")
    assert (await store.list_dir("/dir", "/dir/a")).partial_entries == []
    await store.add_entry("/dir/c", entry("c"))
    listing = await store.list_dir("/dir", "/dir/c")
    assert listing.partial_entries == ["/dir/c"]
    missing = await store.list_dir("/none", "/none/a")
    assert missing.status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["deadline", "generation"])
async def test_narrow_mutation_does_not_revive_stale_parent(store, state):
    deadline = datetime.now(timezone.utc) + timedelta(
        seconds=-1 if state == "deadline" else 3600
    )
    await store.set_dir(
        "/dir", [("a", entry()), ("sub", folder("sub"))], deadline
    )
    await store.put("/dir/sub/stray", entry("stray"))
    if state == "generation":
        await store.invalidate()
    await store.invalidate_entry("/dir/a")
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    await store.add_entry("/dir/new", entry("new"))
    assert (await store.list_dir("/dir")).partial_entries == ["/dir/new"]
    gone = await store.set_dir("/dir", [("new", entry("new"))])
    assert sorted(gone, key=lambda child: child.path) == [
        Evicted("/dir/a", folder=False),
        Evicted("/dir/sub", folder=True),
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize("after", ["none", "broad", "prefix", "add"])
async def test_narrow_tombstones_survive_partial_overwrite(store, after):
    await store.set_dir("/dir", [("a", entry()), ("sub", folder("sub"))])
    await store.put("/dir/sub/stray", entry("stray"))
    await store.put("/dir/sub/nested/keep", entry("keep"))
    await store.invalidate_entry("/dir/a")
    await store.set_partial_dir("/dir", [("sub", entry("sub"))])
    if after == "broad":
        await store.invalidate_dir("/dir")
    elif after == "prefix":
        await store.invalidate_prefix("/dir", excluded=("/dir/sub/nested",))
    elif after == "add":
        await store.add_entry("/dir/sub", entry("sub"))
    gone = await store.set_dir(
        "/dir", [("sub", entry("sub"))], excluded=("/dir/sub/nested",)
    )
    assert sorted(gone, key=lambda child: child.path) == [
        Evicted("/dir/a", folder=False),
        Evicted("/dir/sub", folder=True),
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND
    assert (await store.get("/dir/sub/nested/keep")).entry == entry("keep")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind,window",
    [(FileType.FILE, False), (FileType.FILE, True), (FileType.SYMLINK, False)],
)
async def test_authoritative_add_demotes_replaced_folder_listing(
    store, kind, window
):
    replacement = FileStat(name="sub", type=kind, fingerprint="sub")
    await store.set_dir(
        "/dir",
        [("sub", folder("sub")), ("sibling", entry("sibling"))],
        version="v1",
        window=window,
    )
    await store.put("/dir/sub/stray", entry("stray"))
    await store.add_entry("/dir/sub", replacement)
    listing = await store.list_dir("/dir")
    assert listing.entries is None
    assert listing.partial_entries == ["/dir/sub", "/dir/sibling"]
    assert listing.version is None
    assert not listing.window
    assert (await store.get("/dir/sibling")).entry == entry("sibling")
    assert await store.set_dir(
        "/dir", [("sub", replacement), ("sibling", entry("sibling"))]
    ) == [Evicted("/dir/sub", folder=True)]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_concurrent_narrow_mutations_merge_history(store):
    await store.set_dir(
        "/dir", [("a", entry()), ("b", entry("b")), ("sub", folder("sub"))]
    )
    await store.put("/dir/sub/stray", entry("stray"))
    await asyncio.gather(
        store.invalidate_entry("/dir/a"), store.invalidate_entry("/dir/b")
    )
    assert (await store.list_dir("/dir")).partial_entries == ["/dir/sub"]
    gone = await store.set_dir("/dir", [])
    assert sorted(gone, key=lambda child: child.path) == [
        Evicted("/dir/a", folder=False),
        Evicted("/dir/b", folder=False),
        Evicted("/dir/sub", folder=True),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("flushed", [False, True])
async def test_split_seeds_classify_rows_from_merged_state(store, flushed):
    deadline = datetime.now(timezone.utc) + timedelta(hours=1)
    store.seed({"/dir/sub": folder("sub")}, {}, deadline)
    if flushed:
        assert (await store.get("/dir/sub")).entry == folder("sub")
    store.seed({}, {"/dir": ["/dir/sub"]}, deadline)
    assert (await store.list_dir("/dir")).entries == ["/dir/sub"]
    assert (await store.get("/dir/sub")).entry == folder("sub")


@pytest.mark.asyncio
@pytest.mark.parametrize("flushed", [False, True])
@pytest.mark.parametrize("parent_first", [False, True])
async def test_split_seeds_preserve_child_listing_directory_evidence(
    store, flushed, parent_first
):
    deadline = datetime.now(timezone.utc) + timedelta(hours=1)
    first = {"/dir": ["/dir/sub"]} if parent_first else {"/dir/sub": []}
    second = {"/dir/sub": []} if parent_first else {"/dir": ["/dir/sub"]}
    store.seed({}, first, deadline)
    if flushed:
        await store.list_dir(next(iter(first)))
    store.seed({}, second, deadline)
    assert (await store.list_dir("/dir")).entries == ["/dir/sub"]
    await store.put("/dir/sub/stray", entry("stray"))
    await store.invalidate_entry("/dir/a")
    await store.invalidate_dir("/dir/sub")
    await store.set_partial_dir("/dir", [("sub", entry("sub"))])
    assert await store.set_dir("/dir", [("sub", entry("sub"))]) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "publication", ["seed", "complete", "partial", "window"]
)
@pytest.mark.parametrize("prior", ["listed", "tombstone", "absent"])
async def test_child_listing_publication_preserves_existing_parent_evidence(
    store, publication, prior
):
    if prior != "absent":
        await store.set_dir("/dir", [("sub", entry("sub"))])
    if prior == "tombstone":
        await store.invalidate_entry("/dir/sub")
    if publication == "seed":
        store.seed(
            {},
            {"/dir/sub": []},
            datetime.now(timezone.utc) + timedelta(hours=1),
        )
        await store.list_dir("/dir/sub")
    elif publication == "partial":
        await store.set_partial_dir("/dir/sub", [])
    else:
        await store.set_dir("/dir/sub", [], window=publication == "window")
    await store.put("/dir/sub/stray", entry("stray"))
    await store.invalidate_entry("/dir/a")
    await store.invalidate_dir("/dir/sub")
    await store.set_partial_dir("/dir", [("sub", entry("sub"))])
    assert await store.set_dir("/dir", [("sub", entry("sub"))]) == (
        [] if prior == "absent" else [Evicted("/dir/sub", folder=True)]
    )
    assert (await store.get("/dir/sub/stray")).status == (
        None if prior == "absent" else LookupStatus.NOT_FOUND
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("window", [False, True])
@pytest.mark.parametrize("offset", [-1, 3600])
async def test_child_directory_proof_preserves_parent_listing_state(
    store, window, offset
):
    deadline = datetime.now(timezone.utc) + timedelta(seconds=offset)
    await store.set_dir(
        "/dir", [("sub", entry("sub"))], deadline, window=window, version="v1"
    )
    before = await store.list_dir("/dir")
    await store.set_dir("/dir/sub", [])
    assert await store.list_dir("/dir") == before


@pytest.mark.asyncio
@pytest.mark.parametrize("publication", ["seed", "partial"])
async def test_parent_publication_retains_previously_listed_child_directory(
    store, publication
):
    await store.set_dir("/dir/sub", [])
    await store.put("/dir/sub/stray", entry("stray"))
    if publication == "seed":
        store.seed(
            {"/dir/sub": entry("sub")},
            {"/dir": ["/dir/sub"]},
            datetime.now(timezone.utc) + timedelta(hours=1),
        )
        await store.list_dir("/dir")
    else:
        await store.set_partial_dir("/dir", [("sub", entry("sub"))])
    await store.invalidate_dir("/dir/sub")
    assert await store.set_dir("/dir", [("sub", entry("sub"))]) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize("listed", [False, True])
async def test_narrow_invalidation_preserves_own_listing_directory_evidence(
    store, listed
):
    if listed:
        await store.set_dir("/dir", [("sub", entry("sub"))])
    await store.set_dir("/dir/sub", [])
    await store.put("/dir/sub/stray", entry("stray"))
    await store.invalidate_entry("/dir/sub")
    await store.invalidate_dir("/dir/sub")
    assert await store.set_dir("/dir", []) == [
        Evicted("/dir/sub", folder=True)
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_incoming_authoritative_row_creates_no_prior_membership(store):
    await store.add_entry("/dir/sub", folder("sub"))
    await store.invalidate_prefix("/dir")
    await store.put("/dir/sub", folder("sub"))
    assert await store.set_dir("/dir", [("a", entry())]) == []
    assert (await store.get("/dir/sub")).entry == folder("sub")


@pytest.mark.asyncio
@pytest.mark.parametrize("publication", ["seed", "complete", "child-listing"])
async def test_current_membership_creates_no_history_after_prefix_forget(
    store, publication
):
    if publication == "seed":
        store.seed(
            {"/dir/sub": folder("sub")},
            {"/dir": ["/dir/sub"]},
            datetime.now(timezone.utc) + timedelta(hours=1),
        )
        await store.list_dir("/dir")
    else:
        await store.set_dir("/dir", [("sub", folder("sub"))])
        if publication == "child-listing":
            await store.set_dir("/dir/sub", [])
    await store.invalidate_prefix("/dir")
    await store.put("/dir/sub", folder("sub"))
    await store.put("/dir/sub/stray", entry("stray"))
    assert await store.set_dir("/dir", [("a", entry())]) == []
    assert (await store.get("/dir/sub")).entry == folder("sub")
    assert (await store.get("/dir/sub/stray")).entry == entry("stray")


@pytest.mark.asyncio
async def test_partial_incoming_file_creates_no_history_after_prefix_forget(
    store,
):
    await store.set_partial_dir("/dir", [("new", entry("new"))])
    await store.invalidate_prefix("/dir")
    await store.put("/dir/new", entry("new"))
    assert await store.set_dir("/dir", []) == []
    assert (await store.get("/dir/new")).entry == entry("new")


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", ["put", "add_entry"])
@pytest.mark.parametrize("expired", [False, True])
async def test_row_replacement_retains_only_its_required_history(
    store, replacement, expired
):
    deadline = datetime.now(timezone.utc) + timedelta(
        seconds=-1 if expired else 3600
    )
    await store.set_dir(
        "/dir",
        [("changed", folder("changed")), ("kept", folder("kept"))],
        deadline,
    )
    await getattr(store, replacement)("/dir/changed", entry("changed"))
    await store.invalidate_prefix("/dir")
    await store.put("/dir/kept", folder("kept"))
    await store.put("/dir/kept/stray", entry("stray"))
    gone = await store.set_dir("/dir", [("changed", entry("changed"))])
    expected = [Evicted("/dir/changed", folder=True)]
    if expired and replacement == "add_entry":
        expected.append(Evicted("/dir/kept", folder=True))
    assert sorted(gone, key=lambda child: child.path) == expected
    assert (await store.get("/dir/kept/stray")).status == (
        LookupStatus.NOT_FOUND if len(expected) == 2 else None
    )


@pytest.mark.asyncio
async def test_point_observation_retains_rows_and_only_expires_missing_membership(
    store,
):
    await store.set_dir("/dir", [("a", entry())], version="before")
    await store.set_dir("/other", [("a", entry())])
    assert await store.invalidate_missing(["/dir/new"]) is True
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    assert (await store.get("/dir/a")).entry == entry()
    assert (await store.list_dir("/other")).entries == ["/other/a"]
    assert await store.invalidate_missing(["/other/a"]) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["window", "partial", "expired", "absent"])
async def test_point_observation_does_not_reinterpret_incomplete_listings(
    store, kind
):
    if kind == "window":
        await store.set_dir("/dir", [("a", entry())], window=True)
    elif kind == "partial":
        await store.set_partial_dir("/dir", [("a", entry())])
    elif kind == "expired":
        await store.set_dir(
            "/dir",
            [("a", entry())],
            datetime.now(timezone.utc) - timedelta(seconds=1),
        )
    before = await store.list_dir("/dir")
    assert await store.invalidate_missing(["/dir/new"]) is False
    assert await store.list_dir("/dir") == before


@pytest.mark.asyncio
async def test_point_observation_fences_an_older_refill_even_without_a_cached_listing(
    store_factory,
):
    store = store_factory()
    peer = store_factory()
    ticket = await store.refill_token()
    await peer.invalidate_missing(["/dir/new"])
    assert (
        await store.refill_dir("/dir", [("old", entry("old"))], ticket) is None
    )
    assert (await store.list_dir("/dir")).entries is None
    fresh = await store.refill_token()
    assert await store.refill_dir("/dir", [("new", entry("new"))], fresh) == []
    assert (await store.list_dir("/dir")).entries == ["/dir/new"]


@pytest.mark.asyncio
async def test_point_observation_keeps_a_refill_that_names_the_path(
    store_factory,
):
    """An observation retires only a listing of its folder that leaves it
    out, so a search hit does not send an unrelated listing back."""
    store = store_factory()
    peer = store_factory()
    ticket = await store.refill_token()
    await peer.invalidate_missing(["/dir", "/dir/a", "/other", "/other/x"])
    assert await store.refill_dir("/dir", [("a", entry("a"))], ticket) == []
    assert (await store.list_dir("/dir")).entries == ["/dir/a"]
    assert (
        await store.refill_dir("/", [("other", folder("other"))], ticket)
        is None
    )
    listed = [("dir", folder("dir")), ("other", folder("other"))]
    assert await store.refill_dir("/", listed, ticket) == []


@pytest.mark.asyncio
async def test_a_path_observed_below_a_child_needs_it_listed_as_a_folder(
    store_factory,
):
    """A path observed below a child shows the child is a directory, so a
    refill fetched before then that lists it as a file is refused."""
    store = store_factory()
    peer = store_factory()
    ticket = await store.refill_token()
    await peer.invalidate_missing(["/d", "/d/new"])
    assert await store.refill_dir("/", [("d", entry("d"))], ticket) is None
    assert await store.refill_dir("/", [("d", folder("d"))], ticket) == []


@pytest.mark.asyncio
async def test_point_observation_refill_ticket_does_not_survive_clear(store):
    token = await store.refill_token()
    await store.clear()
    assert await store.refill_dir("/dir", [("old", entry())], token) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["partial", "window"])
async def test_point_observation_fences_refills_from_incomplete_listings(
    store, kind
):
    if kind == "partial":
        await store.set_partial_dir("/dir", [("a", entry())])
    else:
        await store.set_dir("/dir", [("a", entry())], window=True)
    ticket = await store.refill_token()
    async with command_scope():
        before = await store.list_dir("/dir")
        assert await store.invalidate_missing(["/dir/new"]) is False
        assert await store.list_dir("/dir") == before
    assert (
        await store.refill_dir("/dir", [("old", entry("old"))], ticket) is None
    )
    assert await store.list_dir("/dir") == before


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["invalidated", "expired-partial"])
async def test_a_stale_listing_naming_the_path_still_fences_refills(
    store, kind
):
    if kind == "invalidated":
        await store.set_dir("/dir", [("a", entry())])
        await store.invalidate()
    else:
        await store.set_partial_dir(
            "/dir",
            [("a", entry())],
            datetime.now(timezone.utc) - timedelta(seconds=1),
        )
    ticket = await store.refill_token()
    assert await store.invalidate_missing(["/dir/a"]) is False
    assert await store.refill_dir("/dir", [], ticket) is None


@pytest.mark.asyncio
async def test_empty_listing_remains_readable_after_point_invalidation(store):
    await store.set_dir("/dir", [])
    assert await store.invalidate_missing(["/dir/first"]) is True
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED
    token = await store.refill_token()
    assert (
        await store.refill_dir("/dir", [("first", entry("first"))], token)
        == []
    )
    assert (await store.list_dir("/dir")).entries == ["/dir/first"]


@pytest.mark.asyncio
async def test_prefix_forget_retires_an_older_refill(store):
    token = await store.refill_token()
    await store.invalidate_prefix("/dir")
    assert await store.refill_dir("/dir", [], token) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("deep", [False, True])
@pytest.mark.parametrize("directory", [False, True])
@pytest.mark.parametrize("recover_by_observation", [False, True])
async def test_failed_observation_recovery_preserves_deletion_history(
    store, monkeypatch, deep, directory, recover_by_observation
):
    cache = RAMFileCacheStore()
    parent = "/data/sub" if deep else "/data"
    old = parent + "/old"
    body = old + "/inside" if directory else old
    await cache.set(body, b"deleted bytes")
    await store.set_dir(
        parent, [("old", folder("old") if directory else entry("old"))]
    )
    if directory:
        await store.set_dir(old, [("inside", entry("inside"))])
    removed = []

    async def cleanup(gone):
        removed.extend(gone)
        for child in gone:
            await cache.remove(child.path, subtree=child.folder)

    view = IndexView(store, cache, "/data", lambda _: True, on_gone=cleanup)

    with monkeypatch.context() as patcher:
        patcher.setattr(store, "invalidate_missing", _unavailable)
        with pytest.raises(RuntimeError):
            await view.invalidate_missing([parent + "/new"])
    if recover_by_observation:
        await view.invalidate_missing([parent + "/new"])
    ticket = await view.refill_token()
    assert await view.refill_dir(parent, [("new", entry("new"))], ticket) == [
        Evicted(old, folder=directory)
    ]
    assert removed == [Evicted(old, folder=directory)]
    assert await cache.get(body) is None


TREE = [
    ("/d", [("a", entry("a")), ("sub", folder("sub"))]),
    ("/d/sub", [("x", entry("x"))]),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("held", "kept"),
    [
        ("complete", ["/d/new"]),
        ("window", ["/d/new"]),
        ("partial", ["/d/a", "/d/sub"]),
        ("expired", ["/d/a", "/d/sub"]),
        ("refused", ["/d/a", "/d/sub"]),
    ],
)
async def test_a_tree_refill_leaves_each_live_listing_alone(store, held, kept):
    token = await store.refill_token()
    rows = [("new", entry("new"))]
    if held == "partial":
        await store.set_partial_dir("/d", rows)
    else:
        past = datetime.now(timezone.utc) - timedelta(seconds=1)
        await store.set_dir(
            "/d",
            rows,
            past if held == "expired" else None,
            window=held == "window",
        )
    stamps = await store.held_dirs(["/d", "/d/sub"])
    assert set(stamps) == (
        {"/d"} if held in ("complete", "window", "refused") else set()
    )
    written = await store.refill_dirs(
        TREE,
        token,
        refused={"/d": stamps["/d"].stamp} if held == "refused" else None,
    )
    assert (await store.list_dir("/d")).entries == kept
    assert (await store.list_dir("/d/sub")).entries == ["/d/sub/x"]
    assert set(written) == (
        {"/d/sub"} if kept == ["/d/new"] else {"/d", "/d/sub"}
    )


@pytest.mark.asyncio
async def test_a_tree_refill_reports_what_each_folder_lost(store):
    past = datetime.now(timezone.utc) - timedelta(seconds=1)
    await store.set_dir(
        "/d", [("dead", folder("dead")), ("sub", folder("sub"))], past
    )
    await store.set_dir("/d/dead", [("y", entry("y"))])
    await store.set_dir("/d/sub", [("old", entry("old"))], past)
    written = await store.refill_dirs(TREE, await store.refill_token())
    assert written == {
        "/d": [Evicted("/d/dead", folder=True)],
        "/d/sub": [Evicted("/d/sub/old", folder=False)],
    }
    assert set(await store.entries()) == {"/d/a", "/d/sub", "/d/sub/x"}


@pytest.mark.asyncio
async def test_a_tree_refill_retires_only_the_folder_contradicted(store):
    token = await store.refill_token()
    await store.invalidate_missing(["/d/sub/seen"])
    assert await store.refill_dirs(TREE, token) == {"/d": []}
    assert (await store.list_dir("/d")).entries == ["/d/a", "/d/sub"]
    assert (await store.list_dir("/d/sub")).entries is None
    assert await store.stored_tree("/d") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("in_command", [False, True])
async def test_a_stored_tree_answers_as_its_listings_do(store, in_command):
    # One folder past what a read takes, one empty, and a chain.
    tree = {"wide": folder("wide"), "none": folder("none")}
    for i in range(TREE_READ_PAGE + 50):
        tree[f"wide/f{i:03}"] = entry(f"f{i:03}")
    for depth in range(1, 40):
        tree["/".join(f"c{i}" for i in range(depth))] = folder(f"c{depth - 1}")
    listings: dict[str, list[tuple[str, FileStat]]] = {"/d": []}
    for path in sorted(tree):
        parent, _, name = f"/d/{path}".rpartition("/")
        listings[parent].append((name, tree[path]))
        if tree[path].type is FileType.DIRECTORY:
            listings[f"/d/{path}"] = []
    await store.refill_dirs(list(listings.items()), await store.refill_token())
    async with command_scope() if in_command else nullcontext():
        # Asked again within the command, and handed rows of its own each time.
        for _ in range(3):
            found = await store.stored_tree("/d", len(tree))
            assert found == tree
            found["c0/c1"].extra["edited"] = True
        with pytest.raises(OperationNotSupportedError):
            await store.stored_tree("/d", len(tree) - 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("lost", ["window", "partial", "expired", "absent"])
async def test_a_stored_tree_needs_each_listing_whole(store, lost):
    await store.refill_dirs(TREE, await store.refill_token())
    rows = [("x", entry("x"))]
    if lost == "window":
        await store.set_dir("/d/sub", rows, window=True)
    elif lost == "partial":
        await store.set_partial_dir("/d/sub", rows)
    elif lost == "expired":
        past = datetime.now(timezone.utc) - timedelta(seconds=1)
        await store.set_dir("/d/sub", rows, past)
    else:
        await store.invalidate_dir("/d/sub")
    assert await store.stored_tree("/d") is None


@pytest.mark.asyncio
async def test_a_tree_fetched_through_a_drop_serves_its_command_alone(store):
    async with command_scope():
        token = await store.refill_token()
        await store.outdate()
        assert set(await store.refill_dirs(TREE, token)) == {"/d", "/d/sub"}
        found = await store.stored_tree("/d")
        assert found is not None and set(found) == {"a", "sub", "sub/x"}
        # One it holds already is live to it, so it stays.
        assert await store.refill_dirs(TREE, token) == {}
    async with command_scope():
        assert await store.stored_tree("/d") is None
