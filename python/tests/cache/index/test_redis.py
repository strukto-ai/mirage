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
import time
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
import pytest_asyncio

from mirage.cache.index import LookupStatus
from mirage.cache.index.config import ListResult, row_json
from mirage.cache.index.redis import _READ_LISTING, RedisIndexCacheStore
from mirage.cache.index.scope import command_scope
from mirage.cache.index.store import IndexCacheStore
from mirage.types import FileStat, FileType
from mirage.utils.clock import ManualClock

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


@pytest_asyncio.fixture()
async def store(redis_prefix):
    s = RedisIndexCacheStore(ttl=60, url=REDIS_URL, key_prefix=redis_prefix)
    await s.clear()
    yield s
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_list_dir_expired(store):
    entries = [
        (
            "file.txt",
            FileStat(name="F", type=FileType.FILE, fingerprint="f"),
        ),
    ]
    past = datetime.now(timezone.utc) + timedelta(seconds=1)
    await store.set_dir("/dir", entries, expired_at=past)
    time.sleep(1.5)
    result = await store.list_dir("/dir")
    assert result.status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_key_prefix_isolation(redis_prefix):
    s1 = RedisIndexCacheStore(
        ttl=60, url=REDIS_URL, key_prefix=f"{redis_prefix}ns1:"
    )
    s2 = RedisIndexCacheStore(
        ttl=60, url=REDIS_URL, key_prefix=f"{redis_prefix}ns2:"
    )
    await s1.clear()
    await s2.clear()
    await s1.put(
        "/shared", FileStat(name="a", type=FileType.FILE, fingerprint="a")
    )
    assert (await s2.get("/shared")).status == LookupStatus.NOT_FOUND
    assert (await s1.get("/shared")).entry is not None
    await s1.clear()
    await s2.clear()
    await s1.close()
    await s2.close()


# The one wire format: what pydantic writes for a FileStat, snake_case and
# every field. `redis.test.ts` pins the same literal, so a row either
# language writes is one the other reads.
ENTRY_WIRE = (
    '{"name":"a.txt","size":6,"modified":"2026-01-01T00:00:00Z",'
    '"fingerprint":"/a.txt","revision":null,"type":"file","content":null,'
    '"mode":null,"uid":null,"gid":null,"atime":null,"ctime":null,'
    '"birthtime":null,"dev":null,"nlink":null,"blocks":null,"extra":{}}'
)


@pytest.mark.asyncio
async def test_entry_wire_format_is_the_shared_json(store):
    await store.put(
        "/a.txt",
        FileStat(
            name="a.txt",
            type=FileType.FILE,
            size=6,
            modified="2026-01-01T00:00:00Z",
            fingerprint="/a.txt",
        ),
    )
    assert await store._client.get(store._entry_key("/a.txt")) == ENTRY_WIRE


def _row(name: str) -> FileStat:
    return FileStat(name=name, type=FileType.FILE, fingerprint=name)


LISTED = [("a", _row("a")), ("b", _row("b"))]


@pytest.fixture
def reads(store, monkeypatch):
    sent: list[tuple[str, ...]] = []
    mget = store._client.mget
    run = store._client.eval

    async def counted(*keys):
        sent.append(keys)
        return await mget(*keys)

    async def listed(script, count, *args):
        if script == _READ_LISTING:
            sent.append(args)
        return await run(script, count, *args)

    monkeypatch.setattr(store._client, "mget", counted)
    monkeypatch.setattr(store._client, "eval", listed)
    return sent


@pytest_asyncio.fixture()
async def peer(redis_prefix):
    s = RedisIndexCacheStore(ttl=60, url=REDIS_URL, key_prefix=redis_prefix)
    yield s
    await s.close()


async def _seed(store: RedisIndexCacheStore) -> None:
    store.seed(
        {"/d/c": _row("c")},
        {"/d": ["/d/a", "/d/b", "/d/c"]},
        datetime.now(timezone.utc) + timedelta(seconds=60),
    )


async def _replace(store: RedisIndexCacheStore) -> None:
    assert await store.replace_if_unchanged(
        "/d/a",
        row_json(_row("a")),
        replace(_row("a"), fingerprint="new"),
    )


async def _refill_tree(store: RedisIndexCacheStore) -> None:
    await store.invalidate_dir("/d")
    await store.refill_dirs(
        [("/d", [("a", _row("a"))])], await store.refill_token()
    )


async def _refill(store: RedisIndexCacheStore) -> None:
    await store.refill_dir(
        "/d", [("a", _row("a"))], await store.refill_token()
    )


COUNTING = {
    "seed": _seed,
    "refill_dir": _refill,
    "refill_dirs": _refill_tree,
    "invalidate_missing": lambda s: s.invalidate_missing(["/d/new"]),
    "add_entry": lambda s: s.add_entry("/d/c", _row("c")),
    "set_dir": lambda s: s.set_dir("/d", [("a", _row("a"))]),
    "set_partial_dir": lambda s: s.set_partial_dir("/d", [("c", _row("c"))]),
    "invalidate_entry": lambda s: s.invalidate_entry("/d/a"),
    "invalidate_dir": lambda s: s.invalidate_dir("/d"),
    "invalidate_prefix": lambda s: s.invalidate_prefix("/d"),
    "invalidate": lambda s: s.invalidate(),
    "clear": lambda s: s.clear(),
}

NOT_COUNTING = {
    "put": lambda s: s.put("/d/a", replace(_row("a"), fingerprint="new")),
    "replace_if_unchanged": _replace,
}

READS = {
    # What it expires depends on the reader: tests of its own below.
    "outdate",
    "refill_token",
    "ttl",
    "clock",
    "scope_snapshot",
    "get",
    "get_many",
    "list_dir",
    "read_dirs",
    "read_ahead",
    "held_dirs",
    "serves_listing",
    "serves_row",
    "serves_ahead",
    "report_gone",
    "entries",
    "listed_this_command",
    "holds_subtree",
    "stored_listing",
    "stored_stat",
    "stored_tree",
    "close",
}


@pytest.mark.asyncio
@pytest.mark.parametrize("method", sorted(COUNTING))
async def test_a_listing_write_is_seen_by_the_same_command(
    store, peer, method
):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        before = await store.list_dir("/d")
        await COUNTING[method](store)
        after = await store.list_dir("/d")
    assert after == await peer.list_dir("/d")
    assert after != before


@pytest.mark.asyncio
@pytest.mark.parametrize("method", sorted(NOT_COUNTING))
async def test_a_row_write_keeps_the_listing_read(store, reads, method):
    await store.set_dir("/d", LISTED)
    reads.clear()
    async with command_scope():
        before = await store.list_dir("/d")
        await NOT_COUNTING[method](store)
        after = await store.list_dir("/d")
    assert after == before
    assert len(reads) == 1
    assert (await store.get("/d/a")).entry.fingerprint == "new"


def test_every_store_method_is_classified():
    public = {
        name
        for owner in (IndexCacheStore, RedisIndexCacheStore)
        for name in vars(owner)
        if not name.startswith("_")
    }
    assert public == READS | COUNTING.keys() | NOT_COUNTING.keys()


@pytest.mark.asyncio
async def test_a_write_on_another_keyspace_keeps_the_listing_read(
    store, reads, redis_prefix
):
    other = RedisIndexCacheStore(
        ttl=60, url=REDIS_URL, key_prefix=f"{redis_prefix}other:"
    )
    await store.set_dir("/d", LISTED)
    reads.clear()
    try:
        async with command_scope():
            await store.list_dir("/d")
            await other.set_dir("/d", [("z", _row("z"))])
            await store.list_dir("/d")
    finally:
        await other.clear()
        await other.close()
    assert len(reads) == 1


@pytest.mark.asyncio
async def test_a_listing_read_in_a_command_ends_at_its_store_clock_expiry(
    redis_prefix,
):
    clock = ManualClock(start=4_000_000_000.0)
    store = RedisIndexCacheStore(
        ttl=60, url=REDIS_URL, key_prefix=redis_prefix, clock=clock
    )
    try:
        await store.set_dir("/d", LISTED)
        async with command_scope():
            assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]
            clock.advance(60)
            after = await store.list_dir("/d")
        assert after.status is LookupStatus.EXPIRED
    finally:
        await store.clear()
        await store.close()


@pytest.mark.asyncio
async def test_a_peer_store_write_on_the_keyspace_is_seen(store, peer):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        await store.list_dir("/d")
        await peer.invalidate_entry("/d/a")
        after = await store.list_dir("/d")
    assert after.partial_entries == ["/d/b"]


@pytest.mark.asyncio
async def test_a_peer_store_seed_is_seen_once_flushed(store, peer):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        await _seed(peer)
        await store.list_dir("/d")
        await peer.get("/d/c")
        after = await store.list_dir("/d")
    assert after.entries == ["/d/a", "/d/b", "/d/c"]


@pytest.mark.asyncio
async def test_a_read_during_an_unfinished_write_is_not_kept(
    store, monkeypatch
):
    await store.set_dir("/d", LISTED)
    evaluate = store._client.eval
    entered = asyncio.Event()
    release = asyncio.Event()

    async def held(*args):
        if args[0] != _READ_LISTING:
            entered.set()
            await release.wait()
        return await evaluate(*args)

    monkeypatch.setattr(store._client, "eval", held)
    async with command_scope():
        writing = asyncio.create_task(store.invalidate_entry("/d/a"))
        await entered.wait()
        assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]
        release.set()
        await writing
        after = await store.list_dir("/d")
    assert after.partial_entries == ["/d/b"]


@pytest.mark.asyncio
async def test_a_missing_or_expired_listing_is_read_each_time(store, reads):
    await store.set_dir("/d", LISTED)
    await store.invalidate()
    reads.clear()
    async with command_scope():
        for folder, status in (
            ("/missing", LookupStatus.NOT_FOUND),
            ("/d", LookupStatus.EXPIRED),
        ):
            for _ in range(2):
                assert (await store.list_dir(folder)).status is status
    assert len(reads) == 4


@pytest.mark.asyncio
async def test_a_lookup_of_one_child_reads_that_child_alone(store, reads):
    await store.set_dir("/d", LISTED)
    await store.invalidate_entry("/d/b")
    reads.clear()
    assert (await store.list_dir("/d", "/d/a")).partial_entries == ["/d/a"]
    async with command_scope():
        assert (await store.list_dir("/d", "/d/b")).partial_entries == []
        assert (await store.get("/d/a")).entry.fingerprint == "a"
        assert (await store.list_dir("/d", "/d/a")).partial_entries == ["/d/a"]
        assert (await store.list_dir("/d", "/d/z")).partial_entries == []
    assert [sent[-1] for sent in reads] == ["/d/a", "/d/b", "/d"]


@pytest.mark.asyncio
@pytest.mark.parametrize("method", sorted(NOT_COUNTING))
@pytest.mark.parametrize("writer", ["self", "peer"])
async def test_row_batches_see_row_writes_without_reloading_membership(
    store, peer, reads, method, writer
):
    await store.set_dir("/d", LISTED)
    reads.clear()
    async with command_scope():
        await store.list_dir("/d")
        assert (await store.get("/d/a")).entry.fingerprint != "new"
        await NOT_COUNTING[method](store if writer == "self" else peer)
        assert (await store.get("/d/a")).entry.fingerprint == "new"
        await store.get("/d/b")
    assert len(reads) == 3


@pytest.mark.asyncio
async def test_a_row_write_leaves_its_siblings_batched(store, reads):
    await store.set_dir("/d", LISTED)
    reads.clear()
    async with command_scope():
        await store.list_dir("/d")
        for name in ("a", "b"):
            path = f"/d/{name}"
            row = (await store.get(path)).entry
            assert await store.replace_if_unchanged(
                path,
                row_json(row),
                replace(row, fingerprint="new"),
            )
    assert len(reads) == 2


@pytest.mark.asyncio
async def test_a_new_command_reads_rows_changed_outside_the_process(
    store, reads
):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        await store.list_dir("/d")
        await store.get("/d/a")
    await store._client.set(
        store._entry_key("/d/a"),
        row_json(replace(_row("a"), fingerprint="external")),
    )
    async with command_scope():
        await store.list_dir("/d")
        assert (await store.get("/d/a")).entry.fingerprint == "external"


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["complete", "partial", "window"])
async def test_a_known_point_observation_keeps_the_listing_memo(
    store, reads, kind
):
    if kind == "partial":
        await store.set_partial_dir("/d", LISTED)
    else:
        await store.set_dir("/d", LISTED, window=kind == "window")
    reads.clear()
    async with command_scope():
        before = await store.list_dir("/d")
        assert await store.invalidate_missing(["/d/a"]) is False
        assert await store.list_dir("/d") == before
    assert len(reads) == 1


@pytest.mark.asyncio
async def test_an_unknown_point_observation_keeps_the_listing_memo(
    store, reads
):
    await store.set_dir("/d", LISTED)
    reads.clear()
    async with command_scope():
        before = await store.list_dir("/d")
        assert await store.invalidate_missing(["/e/new"]) is False
        assert await store.list_dir("/d") == before
    assert len(reads) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("observer", ["self", "peer"])
async def test_an_observation_a_kept_listing_leaves_out_drops_the_memo(
    store, peer, observer
):
    await store.set_dir("/d", LISTED)
    writer = store if observer == "self" else peer
    async with command_scope():
        assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]
        await store._client.delete(store._children_key("/d"))
        assert await writer.invalidate_missing(["/d/new"]) is False
        assert (await store.list_dir("/d")).entries is None


@pytest.mark.asyncio
@pytest.mark.parametrize("known", [False, True])
async def test_peer_observation_drops_a_contradicted_memo_after_eviction(
    store, peer, known
):
    await store.set_dir("/d", LISTED)
    key = store._children_key("/d")
    async with command_scope():
        assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]
        if known:
            await store._client.zadd(
                f"{store._key_prefix}mirage:idx:listed:/d", {"/d/new": 3}
            )
            assert "/d/new" in (await peer.list_dir("/d")).entries
        await store._client.delete(key)
        ticket = await store.refill_token()
        assert await peer.invalidate_missing(["/d/new"]) is False
        assert await store.refill_dir("/d", LISTED, ticket) is None
        assert (await store.list_dir("/d")).entries is None


@pytest.mark.asyncio
async def test_peer_unknown_observation_keeps_an_unrelated_memo(
    store, peer, reads
):
    await store.set_dir("/d", LISTED)
    reads.clear()
    async with command_scope():
        before = await store.list_dir("/d")
        assert await peer.invalidate_missing(["/e/new"]) is False
        assert await store.list_dir("/d") == before
    assert len(reads) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("repeat", [False, True])
@pytest.mark.parametrize("evicted", [None, "-observations", "-observed"])
async def test_observation_token_eviction_cannot_revive_an_old_refill(
    store, repeat, evicted
):
    """A refill naming every child observed since its ticket is kept until
    either observation key is evicted, which no later observation revives."""
    await store.set_dir("/dir", [])
    if repeat:
        await store.invalidate_missing(["/dir/first"])
    ticket = await store.refill_token()
    await store.invalidate_missing(["/dir/new"])
    if evicted is not None:
        await store._client.delete(store._generation_key + evicted)
    if repeat:
        await store.invalidate_missing(["/dir/another"])
    names = ["another", "new"] if repeat else ["new"]
    listed = [(name, _row(name)) for name in names]
    if evicted is None:
        assert await store.refill_dir("/dir", listed, ticket) == []
        return
    assert await store.refill_dir("/dir", listed, ticket) is None
    fresh = await store.refill_token()
    assert fresh != ticket
    assert await store.refill_dir("/dir", listed, fresh) == []


EXPIRED = ListResult(status=LookupStatus.EXPIRED)


@pytest.mark.asyncio
async def test_a_dropped_listing_serves_the_command_that_was_running(
    store, peer
):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        token = await store.refill_token()
        await store.outdate()
        assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]
        assert (await store.list_dir("/d", "/d/a")).entries == ["/d/a"]
        assert (await store.stored_stat("/d/a")).name == "a"
        # One that was on its way is this command's too.
        assert await store.refill_dir("/e", LISTED, token) == []
        assert (await store.list_dir("/e")).entries == ["/e/a", "/e/b"]
        for folder in ("/d", "/e"):
            async with command_scope():
                assert await store.list_dir(folder) == EXPIRED
                assert await peer.list_dir(folder) == EXPIRED
    for folder in ("/d", "/e"):
        assert await store.list_dir(folder) == EXPIRED


@pytest.mark.asyncio
async def test_a_drop_reaches_every_mounts_store_on_the_prefix(store, peer):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        for mount in (store, peer, store):
            await mount.outdate()
        for mount in (store, peer):
            assert (await mount.list_dir("/d")).entries == ["/d/a", "/d/b"]
    for mount in (store, peer):
        assert await mount.list_dir("/d") == EXPIRED


@pytest.mark.asyncio
async def test_a_dropped_listing_follows_the_changes_to_it(store, peer):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        await store.outdate()
        await store.add_entry("/d/c", _row("c"))
        listed = await store.list_dir("/d")
        assert listed.entries == ["/d/a", "/d/b", "/d/c"]
        await store.outdate()
        await peer.invalidate_entry("/d/a")
        left = await store.list_dir("/d", "/d/b")
        assert left.partial_entries == ["/d/b"]
        assert (await store.list_dir("/d", "/d/a")).partial_entries == []
        async with command_scope():
            assert await store.list_dir("/d") == EXPIRED
            await store.add_entry("/d/e", _row("e"))
            assert (await store.list_dir("/d")).partial_entries == ["/d/e"]
        # What the newer command left is the newest there is.
        assert (await store.list_dir("/d")).partial_entries == ["/d/e"]


@pytest.mark.asyncio
async def test_children_that_change_at_once_all_stay_listed(store, peer):
    await store.set_dir("/d", LISTED)
    await asyncio.gather(
        *(
            store.add_entry(f"/d/{name}", _row(f"new-{name}"))
            for name in "abcd"
        ),
        *(peer.add_entry(f"/d/{name}", _row(name)) for name in "ef"),
    )
    listed = await store.list_dir("/d")
    assert listed.entries == [f"/d/{name}" for name in "abcdef"]
    assert (await store.stored_stat("/d/b")).fingerprint == "new-b"
    await asyncio.gather(
        store.add_entry("/d/g", _row("g")), peer.invalidate_entry("/d/a")
    )
    assert (await store.stored_stat("/d/g")).name == "g"
    assert (await store.get("/d/a")).entry is None


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["invalidate_entry", "invalidate_dir"])
async def test_an_add_gives_way_to_a_change_of_its_own_child(
    store, peer, method, monkeypatch
):
    await store.set_dir("/d", LISTED)
    pipeline = store._client.pipeline

    def late(*args, **kwargs):
        pipe = pipeline(*args, **kwargs)
        execute = pipe.execute

        async def after_a_change():
            await peer.add_entry("/d/b", _row("b"))
            changed = "/d" if method == "invalidate_dir" else "/d/a"
            await getattr(peer, method)(changed)
            return await execute()

        pipe.execute = after_a_change
        return pipe

    monkeypatch.setattr(store._client, "pipeline", late)
    await store.add_entry("/d/a", _row("stale"))
    monkeypatch.undo()
    entry = (await store.get("/d/a")).entry
    assert entry is None or entry.fingerprint != "stale"


@pytest.mark.asyncio
@pytest.mark.parametrize("who", ["store", "peer"])
async def test_a_change_drops_what_a_host_had_outdated(store, peer, who):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        await store.outdate()
        await (store if who == "store" else peer).invalidate()
        await store.outdate()
        assert await store.list_dir("/d") == EXPIRED


@pytest.mark.asyncio
@pytest.mark.parametrize("partial", [False, True])
async def test_an_older_fetch_never_replaces_one_from_after_the_drop(
    store, peer, partial
):
    async with command_scope():
        old = await store.refill_token()
        await store.outdate()
        fresh = await store.refill_token()
        new = [("c", _row("c"))]
        assert await store.refill_dir("/d", new, fresh) is not None
        late = await store.refill_dir("/d", LISTED, old, partial=partial)
        assert late is None
        assert (await store.list_dir("/d")).entries == ["/d/c"]
        assert (await peer.list_dir("/d")).entries == ["/d/c"]
        # Nor once another drop came after both.
        await peer.outdate()
        late = await store.refill_dir("/d", LISTED, old, partial=partial)
        assert late is None
        assert (await store.list_dir("/d")).entries == ["/d/c"]
    assert await peer.list_dir("/d") == EXPIRED


@pytest.mark.asyncio
@pytest.mark.parametrize("lost", ["trimmed", "evicted"])
async def test_an_older_fetch_gives_way_where_the_drops_are_forgotten(
    store, lost
):
    drops = f"{store._generation_key}-drops"
    old = await store.refill_token()
    await store.outdate()
    new = [("c", _row("c"))]
    fresh = await store.refill_token()
    assert await store.refill_dir("/d", new, fresh) is not None
    await store.outdate()
    if lost == "trimmed":
        await store._client.ltrim(drops, 0, 0)
    else:
        await store._client.delete(drops)
    assert await store.refill_dir("/d", LISTED, old) is None
    # One fetched since is the newest, whatever is held.
    now = await store.refill_token()
    assert await store.refill_dir("/d", LISTED, now) is not None
    assert (await store.list_dir("/d")).entries == ["/d/a", "/d/b"]


@pytest.mark.asyncio
async def test_many_paths_are_observed_a_page_at_a_time(store, monkeypatch):
    await store.set_dir("/z", LISTED)
    run, sent = store._client.eval, []

    async def counted(script, count, *args):
        sent.append(len(args))
        return await run(script, count, *args)

    monkeypatch.setattr(store._client, "eval", counted)
    seen = [f"/d/{at:04}" for at in range(1500)] + ["/z/new"]
    assert await store.invalidate_missing(seen)
    assert [size > 1000 for size in sent] == [True, False]
    monkeypatch.undo()
    assert await store.list_dir("/z") == EXPIRED


@pytest.mark.asyncio
async def test_an_outdated_listing_that_leaves_a_path_out_is_expired(store):
    await store.set_dir("/d", LISTED)
    async with command_scope():
        await store.outdate()
        assert await store.invalidate_missing(["/d/new"])
        assert await store.list_dir("/d") == EXPIRED
