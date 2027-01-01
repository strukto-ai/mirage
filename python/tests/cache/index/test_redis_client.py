import asyncio
import json
import os
import re
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
import pytest_asyncio
from fakeredis.aioredis import FakeRedis
from redis.asyncio import Redis
from redis.exceptions import ResponseError

from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index import redis as redis_index
from mirage.cache.index.config import Evicted, LookupStatus, row_json
from mirage.cache.index.constants import (
    CHILDREN_PREFIX,
    DEFAULT_KEY_PREFIX,
    ENTRY_PREFIX,
    GENERATION_KEY,
    REGISTRY_PAGE,
)
from mirage.cache.index.redis import RedisIndexCacheStore
from mirage.cache.index.scope import command_scope
from mirage.cache.index.view import IndexView
from mirage.cache.manager import CacheManager
from mirage.types import FileChangeKind, FileStat, FileType, PathSpec
from mirage.utils.ids import SeededIdSource


async def _unavailable_seed_flush():
    raise RuntimeError("unavailable")


async def _listing(client, prefix, path):
    base = f"{prefix}mirage:idx:"
    fields = await client.hgetall(f"{base}directory:{path}")
    if not fields:
        return None
    entries = await client.zrange(f"{base}listed:{path}", 1, -1)
    folders = await client.smembers(f"{base}folders:{path}")
    return {
        "entries": entries,
        "folders": [int(entry in folders) for entry in entries],
        "expires_at": float(fields["expires_at"]),
        "generation": fields["generation"],
        "partial": fields["partial"] == "1",
        "version": fields.get("version"),
        "window": fields["window"] == "1",
    }


@pytest_asyncio.fixture(params=["fake", "redis"])
async def rolling_client(request):
    url = os.environ.get("REDIS_URL")
    if request.param == "redis" and not url:
        pytest.skip("REDIS_URL not set")
    client = (
        FakeRedis(decode_responses=True)
        if request.param == "fake"
        else Redis.from_url(url, decode_responses=True)
    )
    prefix = f"rolling:{uuid4()}:"
    try:
        yield client, prefix
    finally:
        keys = [key async for key in client.scan_iter(match=f"{prefix}*")]
        if keys:
            await client.delete(*keys)
        await client.aclose()


@pytest.fixture
def client():
    value = MagicMock()
    value.scan = AsyncMock()
    value.mget = AsyncMock(return_value=[])
    value.set = AsyncMock()
    value.delete = AsyncMock()
    value.eval = AsyncMock()
    value.get = AsyncMock(
        return_value=(b'{"name":"a.txt","type":"file","fingerprint":"a"}')
    )
    pipe = MagicMock()
    pipe.execute = AsyncMock()
    value.pipeline.return_value = pipe
    return value


@pytest.mark.asyncio
async def test_list_dir_decodes_injected_client_values(client):
    client.eval = AsyncMock(
        return_value=[
            "g:d",
            "4102444800",
            "0",
            None,
            "0",
            b"g",
            b"d",
            [b"/folder/a.txt"],
        ]
    )
    store = RedisIndexCacheStore(client=client, key_prefix="")
    result = await store.list_dir("/folder")
    assert result.entries == ["/folder/a.txt"]
    client.eval.assert_awaited_once_with(
        redis_index._READ_LISTING,
        2,
        "mirage:idx:generation",
        "mirage:idx:generation:/folder",
        "mirage:idx:directory:",
        "/folder",
    )


@pytest.mark.asyncio
async def test_invalidate_dir_is_one_script_over_its_three_keys(client):
    # The rows go and the child list becomes a tombstone in one step, so no
    # writer lands between reading the listing and dropping it.
    client.eval = AsyncMock()
    store = RedisIndexCacheStore(client=client, key_prefix="")
    await store.invalidate_dir("/folder")
    args = client.eval.await_args.args
    assert args[1:5] == (
        4,
        "mirage:idx:directory:/folder",
        "mirage:idx:tombstone:/folder",
        "mirage:idx:generation:/folder",
    )


@pytest.mark.asyncio
async def test_entries_batches_each_nonempty_scan_page(client):
    keys = [
        b"test:mirage:idx:entry:/folder/a.txt",
        b"test:mirage:idx:entry:/gone",
    ]
    client.scan.side_effect = [(1, []), (0, keys)]
    client.mget.return_value = [client.get.return_value, None]
    store = RedisIndexCacheStore(client=client, key_prefix="test:")
    entries = await store.entries()
    assert list(entries) == ["/folder/a.txt"]
    assert entries["/folder/a.txt"].fingerprint == "a"
    client.mget.assert_awaited_once_with(keys)
    client.get.assert_not_awaited()


@pytest.mark.asyncio
async def test_falsey_injected_client_is_used_and_not_closed(client):
    client.__bool__.return_value = False
    store = RedisIndexCacheStore(client=client)

    await store.get("/folder/a.txt")
    await store.close()
    await store.close()

    client.get.assert_awaited_once()
    client.aclose.assert_not_called()


@pytest.mark.asyncio
async def test_seed_flushes_before_first_lookup(client):
    client.mget.return_value = [b"d"]
    store = RedisIndexCacheStore(client=client)
    store.seed(
        {
            "/folder/a.txt": FileStat(
                name="a.txt", type=FileType.FILE, fingerprint="a"
            )
        },
        {"/folder": ["/folder/a.txt"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )

    client.get.return_value = None
    await store.get("/folder/a.txt")

    client.pipeline.return_value.execute.assert_awaited_once()


@pytest.mark.asyncio
async def test_failed_seed_flush_remains_retryable(client):
    client.get.return_value = b"g"
    client.mget.return_value = [b"d"]
    store = RedisIndexCacheStore(client=client)
    store.seed(
        {"/a": FileStat(name="a", type=FileType.FILE, fingerprint="a")},
        {"/": ["/a"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    pipe = client.pipeline.return_value
    pipe.execute.side_effect = [ConnectionError("retry"), None]
    with pytest.raises(ConnectionError, match="retry"):
        await store.close()
    await store.close()
    assert pipe.execute.await_count == 2
    assert pipe.set.call_args_list[:1] == pipe.set.call_args_list[1:]
    registry, seed, retry_registry, retry_seed = pipe.eval.call_args_list
    assert registry == retry_registry
    assert seed.args[:-1] == retry_seed.args[:-1]
    assert seed.args[-1]
    assert retry_seed.args[-1]


@pytest.mark.asyncio
async def test_concurrent_readers_flush_each_seed_once(client):
    client.get.return_value = None
    client.mget.return_value = [b"d"]
    store = RedisIndexCacheStore(client=client)
    store.seed(
        {"/a": FileStat(name="a", type=FileType.FILE, fingerprint="a")},
        {"/": ["/a"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    await asyncio.gather(store.get("/a"), store.get("/a"))
    client.pipeline.return_value.execute.assert_awaited_once()


@pytest.mark.asyncio
async def test_evicted_generation_cannot_revive_invalidated_listing():
    client = FakeRedis()
    store = RedisIndexCacheStore(client=client)
    try:
        await store.set_dir("/old", [])
        await store.invalidate()
        generation = DEFAULT_KEY_PREFIX + "mirage:idx:generation"
        assert await client.delete(generation) == 1
        assert (await store.list_dir("/old")).status == LookupStatus.EXPIRED
        await store.set_dir("/new", [])
        assert (await store.list_dir("/new")).entries == []
        assert (await store.list_dir("/old")).status == LookupStatus.EXPIRED
    finally:
        await store.close()
        await client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("empty", [False, True])
@pytest.mark.parametrize("seed", [False, True])
async def test_global_invalidation_expires_year_long_listings(
    rolling_client, empty, seed
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    row = FileStat(name="old.txt", type=FileType.FILE, fingerprint="old")
    deadline = datetime.now(timezone.utc) + timedelta(days=365)
    rows = [] if empty else [("old.txt", row)]
    try:
        if seed:
            store.seed(
                {f"/repo/{name}": entry for name, entry in rows},
                {"/repo": [f"/repo/{name}" for name, _ in rows]},
                deadline,
            )
        else:
            await store.set_dir("/repo", rows, expired_at=deadline)
        assert (await store.list_dir("/repo")).entries == [
            f"/repo/{name}" for name, _ in rows
        ]

        await RedisIndexCacheStore(
            client=client, key_prefix=prefix
        ).invalidate()
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
        await store.set_dir("/other", [])
        assert (await store.list_dir("/other")).entries == []
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
        await store.set_dir("/repo", [("new.txt", row)])
        assert (await store.list_dir("/repo")).entries == ["/repo/new.txt"]
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_invalidation_between_generation_and_seed_commit_stays_expired(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    original_pipeline = client.pipeline

    def delayed_pipeline():
        pipe = original_pipeline()
        execute = pipe.execute

        async def execute_after_clear():
            await RedisIndexCacheStore(
                client=client, key_prefix=prefix
            ).invalidate()
            return await execute()

        pipe.execute = execute_after_clear
        return pipe

    try:
        monkeypatch.setattr(client, "pipeline", delayed_pipeline)
        store.seed(
            {}, {"/repo": []}, datetime.now(timezone.utc) + timedelta(days=365)
        )
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
        monkeypatch.setattr(client, "pipeline", original_pipeline)
        await store.set_dir("/other", [])
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
    finally:
        await store.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation", ["invalidate_dir", "invalidate_prefix", "clear"]
)
async def test_scoped_invalidations_respect_literal_namespaces(
    rolling_client, operation
):
    client, prefix = rolling_client
    stores = [
        RedisIndexCacheStore(client=client, key_prefix=prefix + suffix)
        for suffix in ("literal[1]:", "literal1:")
    ]
    store, neighbor = stores
    row = FileStat(name="a.txt", type=FileType.FILE, fingerprint="a")
    try:
        for target in stores:
            for directory in ("/repo[1]", "/repo1"):
                await target.set_dir(directory, [("a.txt", row)])
        if operation == "clear":
            await store.clear()
        else:
            await getattr(store, operation)("/repo[1]")
        assert (
            await store.get("/repo[1]/a.txt")
        ).status == LookupStatus.NOT_FOUND
        assert (
            await store.list_dir("/repo[1]")
        ).status == LookupStatus.NOT_FOUND
        assert (await neighbor.list_dir("/repo[1]")).entries == [
            "/repo[1]/a.txt"
        ]
        assert (await neighbor.list_dir("/repo1")).entries == ["/repo1/a.txt"]
        if operation != "clear":
            assert (await store.list_dir("/repo1")).entries == ["/repo1/a.txt"]
    finally:
        for target in stores:
            await target.close()


@pytest.mark.asyncio
async def test_an_evicted_tombstone_is_buried_again_from_the_listing(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    try:
        await store.set_dir("/d", [_row("a"), _row("b")])
        await store.invalidate_entry("/d/a")
        await client.delete(f"{prefix}mirage:idx:tombstone:/d")
        await store.invalidate_entry("/d/b")
        gone = await store.set_dir("/d", [])
        assert [evicted.path for evicted in gone] == ["/d/b"]
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_clear_finds_listing_parts_the_registry_lost(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    try:
        await store.set_dir("/d", [_row("a")])
        await client.delete(
            f"{prefix}mirage:idx:directory:/d",
            f"{prefix}mirage:idx:generation:/d",
            f"{prefix}mirage:idx:paths",
        )
        await store.clear()
        for part in ("listed", "folders", "fresh"):
            pattern = f"{prefix}mirage:idx:{part}:*"
            assert [key async for key in client.scan_iter(pattern)] == []
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_evicted_directory_token_cannot_revive_restored_listing(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    try:
        await store.set_dir("/repo", [])
        payload_key = f"{prefix}mirage:idx:directory:/repo"
        original = await client.hgetall(payload_key)
        await client.delete(f"{prefix}mirage:idx:generation:/repo")
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
        await store.set_dir("/repo", [])
        assert (await store.list_dir("/repo")).entries == []
        await client.hset(payload_key, mapping=original)
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_seed_directory_tokens_use_bounded_round_trips(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    get = MagicMock(wraps=client.get)
    mget = MagicMock(wraps=client.mget)
    pipeline = MagicMock(wraps=client.pipeline)
    monkeypatch.setattr(client, "get", get)
    monkeypatch.setattr(client, "mget", mget)
    monkeypatch.setattr(client, "pipeline", pipeline)
    try:
        store.seed(
            {},
            {f"/repo/{i}": [] for i in range(1000)},
            datetime.now(timezone.utc) + timedelta(days=365),
        )
        assert (await store.list_dir("/repo/0")).entries == []
        assert get.call_count == 1
        assert mget.call_count == 1
        assert pipeline.call_count == 2
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_batched_initialization_preserves_observed_tokens(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    try:
        await store.set_dir("/present", [])
        original_pipeline = client.pipeline

        def invalidate_during_pipeline():
            pipe = original_pipeline()
            execute = pipe.execute

            async def execute_after_invalidation():
                await client.set(
                    f"{prefix}mirage:idx:generation:/present", "replacement"
                )
                return await execute()

            pipe.execute = execute_after_invalidation
            return pipe

        monkeypatch.setattr(client, "pipeline", invalidate_during_pipeline)
        store.seed(
            {},
            {"/present": [], "/missing": []},
            datetime.now(timezone.utc) + timedelta(days=365),
        )
        assert (
            await store.list_dir("/present")
        ).status == LookupStatus.EXPIRED
        assert (await store.list_dir("/missing")).entries == []
    finally:
        await store.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "race",
    [
        "none",
        "global-change",
        "directory-change",
        "missing-global",
        "missing-directory",
    ],
)
async def test_repeated_seeds_preserve_final_snapshot_without_reviving_races(
    rolling_client, monkeypatch, race
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.set_dir("/dir", [])
    await store.set_dir("/other", [])
    deadline = datetime(2090, 1, 1, microsecond=123456, tzinfo=timezone.utc)
    seeds = [
        ("/dir", "a", "dir-1", deadline),
        ("/other", "x", "other-1", deadline + timedelta(hours=1)),
        ("/dir", "b", "dir-2", deadline + timedelta(hours=2)),
        ("/other", "y", "other-2", deadline + timedelta(hours=3)),
        ("/dir", "c", "dir-3", deadline + timedelta(hours=4)),
    ]
    rows = {}
    for directory, name, version, expires_at in seeds:
        path = f"{directory}/{name}"
        row = FileStat(name=name, type=FileType.FILE, fingerprint=version)
        rows[path] = row
        store.seed(
            {path: row},
            {directory: [path]},
            expires_at,
            version=version,
        )
    pipeline = client.pipeline
    intercepted = False

    def delayed_pipeline(*args, **kwargs):
        pipe = pipeline(*args, **kwargs)
        execute = pipe.execute

        async def execute_after_token_change(*args, **kwargs):
            nonlocal intercepted
            if not intercepted and any(
                str(command[0][0]).lower() == "eval"
                and command[0][1] == redis_index._SEED_LISTING
                for command in pipe.command_stack
            ):
                intercepted = True
                if race != "none":
                    key = f"{prefix}mirage:idx:generation"
                    if race in ("directory-change", "missing-directory"):
                        key += ":/dir"
                    if race.startswith("missing-"):
                        await client.delete(key)
                    else:
                        await client.set(key, str(uuid4()))
            return await execute(*args, **kwargs)

        pipe.execute = execute_after_token_change
        return pipe

    try:
        with monkeypatch.context() as patch:
            patch.setattr(client, "pipeline", delayed_pipeline)
            listing = await store.list_dir("/dir")
        assert intercepted
        assert await store.get_many(list(rows)) == rows
        raw = await _listing(client, prefix, "/dir")
        assert raw["entries"] == ["/dir/c"]
        assert raw["version"] == "dir-3"
        assert raw["expires_at"] == (deadline + timedelta(hours=4)).timestamp()
        if race == "none":
            assert listing.entries == ["/dir/c"]
            assert listing.version == "dir-3"
            assert await store.stored_stat("/dir/c") == rows["/dir/c"]
        else:
            assert listing.status == LookupStatus.EXPIRED
            assert await store.stored_stat("/dir/c") is None
        other = await store.list_dir("/other")
        if race in ("global-change", "missing-global"):
            assert other.status == LookupStatus.EXPIRED
        else:
            assert other.entries == ["/other/y"]
            assert other.version == "other-2"
        await store.set_dir("/reviver", [])
        final = await store.list_dir("/dir")
        if race == "none":
            assert final.entries == ["/dir/c"]
        else:
            assert final.status == LookupStatus.EXPIRED
    finally:
        await store.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("timing", ["before", "after"])
@pytest.mark.parametrize("scope", ["global", "directory"])
async def test_scalar_initialization_does_not_adopt_replacement_tokens(
    rolling_client, monkeypatch, timing, scope
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    writer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    generation_key = f"{prefix}mirage:idx:generation"
    target = generation_key if scope == "global" else f"{generation_key}:/repo"
    original_set = client.set
    original_pipeline = client.pipeline
    fresh = FileStat(name="new.txt", type=FileType.FILE, fingerprint="new")
    stale = FileStat(name="old.txt", type=FileType.FILE, fingerprint="old")

    async def refill():
        await writer.set_dir("/repo", [("new.txt", fresh)])
        if scope == "global":
            await writer.invalidate()
        else:
            await writer.invalidate_dir("/repo")
        await writer.set_dir("/repo", [("new.txt", fresh)])

    async def set_during_refill(key, value, **options):
        if key != target or not options.get("nx"):
            return await original_set(key, value, **options)
        monkeypatch.setattr(client, "set", original_set)
        if timing == "before":
            await refill()
        result = await original_set(key, value, **options)
        if timing == "after":
            await refill()
        return result

    def pipeline_during_refill():
        pipe = original_pipeline()
        execute = pipe.execute

        async def execute_during_refill():
            monkeypatch.setattr(client, "pipeline", original_pipeline)
            if timing == "before":
                await refill()
            result = await execute()
            if timing == "after":
                await refill()
            return result

        pipe.execute = execute_during_refill
        return pipe

    try:
        if scope == "global":
            monkeypatch.setattr(client, "set", set_during_refill)
        else:
            monkeypatch.setattr(client, "pipeline", pipeline_during_refill)
        await store.set_dir(
            "/repo",
            [("old.txt", stale)],
            expired_at=datetime.now(timezone.utc) + timedelta(days=365),
        )
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
        await store.set_dir("/repo", [("new.txt", fresh)])
        assert (await store.list_dir("/repo")).entries == ["/repo/new.txt"]
    finally:
        await store.close()
        await writer.close()


@pytest.mark.asyncio
async def test_parallel_cold_directory_writes_remain_fresh(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    paths = [f"/repo/{i}" for i in range(20)]
    try:
        await asyncio.gather(*(store.set_dir(path, []) for path in paths))
        for path in paths:
            assert (await store.list_dir(path)).entries == []
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_shared_generation_failure_can_retry(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    original_get = client.get

    async def fail(key):
        await asyncio.sleep(0)
        raise ConnectionError(key)

    try:
        monkeypatch.setattr(client, "get", fail)
        results = await asyncio.gather(
            store.set_dir("/a", []),
            store.set_dir("/b", []),
            return_exceptions=True,
        )
        assert all(isinstance(result, ConnectionError) for result in results)
        monkeypatch.setattr(client, "get", original_get)
        await asyncio.gather(store.set_dir("/a", []), store.set_dir("/b", []))
        assert (await store.list_dir("/a")).entries == []
        assert (await store.list_dir("/b")).entries == []
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_cancelled_generation_waiter_does_not_cancel_peer(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    original_get = client.get
    started = asyncio.Event()
    release = asyncio.Event()

    async def delayed_get(key):
        started.set()
        await release.wait()
        return await original_get(key)

    try:
        monkeypatch.setattr(client, "get", delayed_get)
        cancelled = asyncio.create_task(store.set_dir("/cancelled", []))
        survivor = asyncio.create_task(store.set_dir("/survivor", []))
        await started.wait()
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancelled
        release.set()
        await survivor
        assert (await store.list_dir("/survivor")).entries == []
    finally:
        release.set()
        await store.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("timing", ["before", "after"])
async def test_seed_initialization_does_not_adopt_replacement_tokens(
    rolling_client, monkeypatch, timing
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    writer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    original_pipeline = client.pipeline
    fresh = FileStat(name="new.txt", type=FileType.FILE, fingerprint="new")

    async def refill():
        await writer.set_dir("/repo", [("new.txt", fresh)])
        await writer.invalidate_dir("/repo")
        await writer.set_dir("/repo", [("new.txt", fresh)])

    def pipeline_during_refill():
        monkeypatch.setattr(client, "pipeline", original_pipeline)
        pipe = original_pipeline()
        execute = pipe.execute

        async def execute_during_refill():
            if timing == "before":
                await refill()
            result = await execute()
            if timing == "after":
                await refill()
            return result

        pipe.execute = execute_during_refill
        return pipe

    try:
        monkeypatch.setattr(client, "pipeline", pipeline_during_refill)
        store.seed(
            {
                "/repo/old.txt": FileStat(
                    name="old.txt", type=FileType.FILE, fingerprint="old"
                )
            },
            {"/repo": ["/repo/old.txt"]},
            datetime.now(timezone.utc) + timedelta(days=365),
        )
        assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED
        await store.set_dir("/repo", [("new.txt", fresh)])
        assert (await store.list_dir("/repo")).entries == ["/repo/new.txt"]
    finally:
        await store.close()
        await writer.close()


@pytest.mark.asyncio
async def test_subtree_eviction_finishes_before_a_newer_listing(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    first = RedisIndexCacheStore(client=client, key_prefix=prefix)
    second = RedisIndexCacheStore(client=client, key_prefix=prefix)
    folder = FileStat(name="sub", type=FileType.DIRECTORY, fingerprint="sub")
    child = FileStat(name="new", type=FileType.FILE, fingerprint="new")
    await first.set_dir("/d", [("sub", folder)])
    await first.set_dir("/d/sub", [("new", child)])
    # Has the registry complete, so the swap needs no second script.
    assert await first.holds_subtree("/d")
    evaluate = client.eval
    interleave = True

    async def recreate_after_swap(*args, **kwargs):
        nonlocal interleave
        result = await evaluate(*args, **kwargs)
        if interleave:
            interleave = False
            await second.set_dir("/d", [("sub", folder)])
            await second.set_dir("/d/sub", [("new", child)])
        return result

    monkeypatch.setattr(client, "eval", recreate_after_swap)
    await first.set_dir("/d", [])
    assert (await second.get("/d/sub")).entry is not None
    assert (await second.list_dir("/d/sub")).entries == ["/d/sub/new"]
    assert (await second.get("/d/sub/new")).entry is not None


@pytest.mark.asyncio
async def test_subtree_eviction_does_not_scan_unrelated_keys(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    folder = FileStat(name="sub", type=FileType.DIRECTORY, fingerprint="sub")
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    await store.set_dir("/d", [("sub", folder)])
    await store.put("/d/sub/unlisted/deep", child)
    store.seed(
        {f"/other/{i}": child for i in range(200)},
        {},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    await store.get("/other/0")
    await client.set(prefix + "unrelated", "keep")
    evaluate = client.eval

    async def forbid_scan(script, *args, **kwargs):
        guarded = (
            """
local call = redis.call
local redis = {call = function(command, ...)
  if command == 'SCAN' then error('unexpected database scan') end
  return call(command, ...)
end}
"""
            + script
        )
        return await evaluate(guarded, *args, **kwargs)

    monkeypatch.setattr(client, "eval", forbid_scan)
    await store.set_dir("/d", [])
    assert (await store.get("/d/sub/unlisted/deep")).entry is None
    assert (await store.get("/other/0")).entry is not None
    assert await client.get(prefix + "unrelated") == "keep"


@pytest.mark.asyncio
@pytest.mark.parametrize("evicted", ["paths", "generation"])
@pytest.mark.parametrize("written", ["/unrelated", "/d"])
async def test_subtree_eviction_recovers_an_evicted_path_registry(
    rolling_client, evicted, written
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    folder = FileStat(name="sub", type=FileType.DIRECTORY, fingerprint="sub")
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    await store.set_dir("/d", [("sub", folder)])
    await store.put("/d/sub/unlisted/deep", child)
    await store.set_dir("/d/sub/buried", [("child", child)])
    await store.invalidate_dir("/d/sub/buried")
    await client.delete(prefix + "mirage:idx:paths")
    if evicted == "generation":
        await client.delete(prefix + "mirage:idx:generation")
    # The next write begins a registry, which leaves these out.
    await store.put("/unrelated", child)
    await store.put(written, child if written == "/unrelated" else folder)
    await store.set_dir("/d", [])
    assert (await store.get("/d/sub/unlisted/deep")).entry is None
    assert not await client.exists(
        prefix + "mirage:idx:tombstone:/d/sub/buried"
    )
    assert (await store.get("/unrelated")).entry is not None


@pytest.mark.asyncio
async def test_path_registry_prunes_removed_rows_but_preserves_tombstones(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    registry = prefix + "mirage:idx:paths"
    await store.clear()
    await store.put("/put-only", child)
    await store.invalidate_entry("/put-only")
    assert await client.zrange(registry, 0, -1) == ["", "/"]
    await store.invalidate_prefix("/")
    await store.set_dir("/d", [("child", child)])
    await store.set_dir("/d", [])
    assert await client.zrange(registry, 0, -1) == ["", "/d"]
    await store.set_dir("/d", [("child", child)])
    await store.invalidate_dir("/d")
    await store.invalidate_prefix("/d")
    assert await client.zrange(registry, 0, -1) == ["", "/d"]
    assert await client.exists(prefix + "mirage:idx:tombstone:/d")
    await store.clear()
    assert await client.zrange(registry, 0, -1) == [""]


@pytest.mark.asyncio
async def test_registry_prefix_invalidation_accepts_trailing_slashes(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    await store.set_dir("/literal[1]", [("child", child)])
    await store.set_dir("/literal[1]/nested", [("child", child)])
    await store.put("/literal[1]sibling/child", child)
    await store.invalidate_prefix(
        "/literal[1]/", excluded=("/literal[1]/nested/",)
    )
    assert (await store.get("/literal[1]/child")).entry is None
    assert (
        await store.list_dir("/literal[1]")
    ).status == LookupStatus.NOT_FOUND
    assert (await store.get("/literal[1]/nested/child")).entry is not None
    assert (await store.get("/literal[1]sibling/child")).entry is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("first", ["set_dir", "add_entry", "put", "outdate"])
async def test_a_new_prefix_scans_for_no_earlier_paths(
    rolling_client, monkeypatch, first
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=f"{prefix}new:")
    scanned = []
    scan = client.scan

    async def counted(*args, **kwargs):
        scanned.append(kwargs)
        return await scan(*args, **kwargs)

    monkeypatch.setattr(client, "scan", counted)
    row = FileStat(name="a", type=FileType.FILE, fingerprint="a")
    await store.invalidate_entry("/d/a")
    if first == "set_dir":
        await store.set_dir("/d", [("a", row)])
    elif first == "outdate":
        await store.outdate()
    else:
        await getattr(store, first)("/d/a", row)
    await store.set_dir("/d", [("a", row)])
    await store.set_dir("/d", [])
    assert (await store.get("/d/a")).entry is None
    assert scanned == []
    # The first folder to go needs every path below it, and no later one.
    sub = FileStat(name="sub", type=FileType.DIRECTORY)
    await store.set_dir("/d", [("sub", sub)])
    await store.set_dir("/d", [])
    scans = len(scanned)
    assert scans > 0
    await store.set_dir("/d", [("sub", sub)])
    await store.set_dir("/d", [])
    assert len(scanned) == scans


@pytest.mark.asyncio
@pytest.mark.parametrize("generation", [False, True])
async def test_a_prefix_drop_recovers_an_evicted_path_registry(
    rolling_client, generation
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    row = FileStat(name="f", type=FileType.FILE, fingerprint="f")
    # The folder itself has no listing that could tell of what is below it.
    await store.set_dir("/d/sub", [("f", row)])
    await client.delete(prefix + "mirage:idx:paths")
    if generation:
        await client.delete(prefix + "mirage:idx:generation")
    await store.put("/unrelated", row)
    await store.invalidate_prefix("/d")
    assert (await store.get("/d/sub/f")).entry is None
    assert (await store.get("/unrelated")).entry is not None


@pytest.mark.asyncio
async def test_cold_registry_recovery_never_scans_inside_lua(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(
        client=client, key_prefix=prefix + "literal[1]:"
    )
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    await store.put("/d/sub/orphan", child)
    evaluate = client.eval
    pipeline = client.pipeline
    guard = """
local call = redis.call
local redis = {call = function(command, ...)
  if command == 'SCAN' then error('atomic database scan') end
  return call(command, ...)
end}
"""

    async def guarded_eval(script, *args, **kwargs):
        return await evaluate(guard + script, *args, **kwargs)

    def guarded_pipeline():
        pipe = pipeline()
        run = pipe.eval

        def guarded_script(script, *args, **kwargs):
            return run(guard + script, *args, **kwargs)

        pipe.eval = guarded_script
        return pipe

    monkeypatch.setattr(client, "eval", guarded_eval)
    monkeypatch.setattr(client, "pipeline", guarded_pipeline)
    await client.delete(prefix + "literal[1]:mirage:idx:paths")
    await store.set_dir(
        "/d",
        [
            (
                "sub",
                FileStat(
                    name="sub", type=FileType.DIRECTORY, fingerprint="sub"
                ),
            )
        ],
    )
    await store.set_dir("/d", [])
    assert (await store.get("/d/sub/orphan")).entry is None


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["invalidate_prefix", "clear"])
async def test_large_wipes_page_the_registry(
    rolling_client, monkeypatch, operation
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    store.seed(
        {f"/d/{i}": child for i in range(400)},
        {},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    await store.set_dir("/other", [])
    evaluate = client.eval
    calls = 0

    async def bounded_eval(script, *args, **kwargs):
        nonlocal calls
        calls += 1
        guard = """
local call = redis.call
local redis = {call = function(command, ...)
  if command == 'ZRANGEBYLEX' then
    local args = {...}
    if args[4] ~= 'LIMIT' or tonumber(args[6]) > 128 then
      error('unbounded registry range')
    end
  end
  return call(command, ...)
end}
"""
        return await evaluate(guard + script, *args, **kwargs)

    monkeypatch.setattr(client, "eval", bounded_eval)
    if operation == "clear":
        await store.clear()
    else:
        await store.invalidate_prefix("/d")
    assert calls >= 4
    assert (await store.get("/d/0")).entry is None
    assert (await store.get("/d/399")).entry is None


def _row(name: str) -> tuple[str, FileStat]:
    return name, FileStat(name=name, type=FileType.FILE, fingerprint=name)


@pytest.mark.asyncio
async def test_a_versioned_listing_missing_a_child_row_is_served(
    rolling_client,
):
    # Redis eviction can drop a row while its listing survives. The store
    # serves the listing as written; the reader that finds a listed name
    # with no row refills on demand.
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.set_dir("/d", [_row("a"), _row("b")], version="v1")
    await client.delete(f"{prefix}{ENTRY_PREFIX}/d/b")
    listing = await store.list_dir("/d")
    assert listing.entries == ["/d/a", "/d/b"]
    assert listing.version == "v1"


@pytest.mark.asyncio
async def test_an_empty_versioned_listing_is_served(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.set_dir("/e", [], version="v1")
    listing = await store.list_dir("/e")
    assert listing.entries == []
    assert listing.version == "v1"


@pytest.mark.asyncio
async def test_a_row_without_a_version_key_reads_as_unversioned(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.set_dir("/d", [_row("a")], version="v1")
    await client.hdel(f"{prefix}{CHILDREN_PREFIX}/d", "version")
    listing = await store.list_dir("/d")
    assert listing.entries == ["/d/a"]
    assert listing.version is None


def test_the_two_inline_lua_copies_are_byte_identical():
    root = Path(__file__).resolve().parents[4]
    source = (
        root / "typescript/packages/core/src/cache/index/redis.ts"
    ).read_text()
    copies = {}
    for match in re.finditer(
        r"const ([A-Z_]+)\s*=\s*((?:[A-Z_]+\s*\+\s*)*)`([^`]*)`", source
    ):
        name, parents, body = match.groups()
        copies[name] = (
            "".join(
                copies[parent] for parent in re.findall(r"[A-Z_]+", parents)
            )
            + body
        )
    originals = {
        name[1:]: value
        for name, value in vars(redis_index).items()
        if name.startswith("_")
        and isinstance(value, str)
        and ("redis.call(" in value or name == "_PATH_RANGE")
    }
    assert copies.keys() == originals.keys()
    for name, original in originals.items():
        assert copies[name].encode() == original.encode(), name


@pytest.mark.asyncio
async def test_registry_recovery_restarts_if_evicted_during_a_scan(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    folder = FileStat(name="sub", type=FileType.DIRECTORY, fingerprint="sub")
    await store.set_dir("/d", [("sub", folder)])
    await store.put("/d/sub/old", child)
    await client.delete(prefix + "mirage:idx:paths")
    scan = client.scan
    evicted = False

    async def scan_during_eviction(*args, **kwargs):
        nonlocal evicted
        result = await scan(*args, **kwargs)
        if not evicted:
            evicted = True
            await client.delete(prefix + "mirage:idx:paths")
            await store.put("/d/sub/new", child)
        return result

    monkeypatch.setattr(client, "scan", scan_during_eviction)
    await store.set_dir("/d", [])
    assert evicted
    assert (await store.get("/d/sub/old")).entry is None
    assert (await store.get("/d/sub/new")).entry is None


@pytest.mark.asyncio
@pytest.mark.parametrize("directory", ["/d", "/d/nested"])
async def test_paged_invalidation_cannot_leave_a_refill_naming_deleted_rows(
    rolling_client, monkeypatch, directory
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    child = FileStat(name="child", type=FileType.FILE, fingerprint="child")
    await store.set_dir(directory, [(f"{i:03}", child) for i in range(300)])
    evaluate = client.eval
    refilled = False

    async def refill_between_pages(script, *args, **kwargs):
        nonlocal refilled
        result = await evaluate(script, *args, **kwargs)
        if not refilled and "local removed = cjson.decode(ARGV[5])" in script:
            refilled = True
            await store.set_dir(directory, [("000", child), ("zzz", child)])
        return result

    monkeypatch.setattr(client, "eval", refill_between_pages)
    await store.invalidate_prefix("/d")
    assert refilled
    assert (await store.get(directory + "/zzz")).entry is None
    assert (await store.list_dir(directory)).status in (
        LookupStatus.NOT_FOUND,
        LookupStatus.EXPIRED,
    )


@pytest.mark.asyncio
async def test_holds_subtree_sees_a_seed_not_yet_flushed(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    store.seed(
        {
            "/x/dir/sub/f": FileStat(
                name="f", type=FileType.FILE, fingerprint="f"
            )
        },
        {"/x/dir/sub": ["/x/dir/sub/f"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    assert await store.holds_subtree("/x/dir") is True


@pytest.mark.asyncio
async def test_holds_subtree_recovers_an_evicted_path_registry(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    child = FileStat(name="f", type=FileType.FILE, fingerprint="f")
    await store.set_dir("/x/dir/sub", [("f", child)])
    await client.delete(prefix + "mirage:idx:paths")
    # An empty registry would read as "nothing below", so a folder
    # delete would keep its subtree; the probe must rebuild it first.
    assert await store.holds_subtree("/x/dir") is True
    assert await client.zscore(prefix + "mirage:idx:paths", "") is not None


async def _buried(store: RedisIndexCacheStore, count: int) -> None:
    child = FileStat(name="g", type=FileType.FILE, fingerprint="g")
    for i in range(count):
        await store.set_dir(f"/x/dir/a{i:04}", [("g", child)])
        await store.invalidate_dir(f"/x/dir/a{i:04}")


@pytest.mark.asyncio
async def test_the_subtree_probe_reads_one_registry_page_per_script(
    rolling_client, monkeypatch
):
    # Buried listings stay registered as tombstones; walking all of them
    # in one atomic script would block the shared server for the whole
    # history of the folder.
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await _buried(store, REGISTRY_PAGE + 12)
    assert not await store.holds_subtree("/x/dir")
    evaluate = client.eval
    probes = []

    async def counted(script, *args, **kwargs):
        if script == redis_index._HOLDS_SUBTREE:
            probes.append(script)
        return await evaluate(script, *args, **kwargs)

    monkeypatch.setattr(client, "eval", counted)
    assert await store.holds_subtree("/x/dir") is False
    assert len(probes) == 2


@pytest.mark.asyncio
async def test_a_live_listing_at_the_end_of_a_full_page_is_found(
    rolling_client,
):
    # The next page starts strictly after the last member read, so the
    # last member of a full page is checked only on that page.
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await _buried(store, REGISTRY_PAGE - 1)
    child = FileStat(name="g", type=FileType.FILE, fingerprint="g")
    await store.set_dir("/x/dir/z", [("g", child)])
    assert await store.holds_subtree("/x/dir") is True


@pytest.mark.asyncio
@pytest.mark.parametrize("peer", ["none", "replace", "delete"])
async def test_redis_conditional_replacement_is_atomic(
    rolling_client, monkeypatch, peer
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    original = FileStat(
        name="a",
        type=FileType.FILE,
        size=2,
        modified="2026-09-05T10:55:39.123000Z",
        fingerprint="a",
        extra={"nested": {"tags": ["x", "y"]}},
    )
    await store.set_dir("/dir", [("a", original)], version="v1")
    old = (await store.get("/dir/a")).entry
    key = store._entry_key("/dir/a")
    sparse = {
        k: v
        for k, v in json.loads(row_json(old)).items()
        if v not in (None, {})
    }
    await client.set(
        key, json.dumps(dict(reversed(list(sparse.items()))), indent=2)
    )
    raw = await client.get(key)
    listing_raw = await _listing(client, prefix, "/dir")
    latest = replace(old, size=9)
    evaluate = client.eval
    calls = 0

    async def raced_eval(script, numkeys, *args):
        nonlocal calls
        calls += 1
        assert numkeys == 1 and args[0] == key and args[1] == raw
        if peer == "replace":
            await client.set(key, row_json(latest))
        elif peer == "delete":
            await client.delete(key)
        return await evaluate(script, numkeys, *args)

    with monkeypatch.context() as patch:
        patch.setattr(client, "eval", raced_eval)
        assert await store.replace_if_unchanged(
            "/dir/a",
            row_json(old),
            replace(old, fingerprint="confirmed", name="confirmed"),
        ) is (peer == "none")
    assert calls == 1
    current = (await store.get("/dir/a")).entry
    if peer == "none":
        assert current.fingerprint == "confirmed"
    else:
        assert current == (latest if peer == "replace" else None)
    assert await _listing(client, prefix, "/dir") == listing_raw


def test_a_store_built_without_a_prefix_shares_the_config_default():
    # A store built from config and one built directly must name the same
    # keys, or two workers on one Redis keep two indexes.
    store = RedisIndexCacheStore(client=FakeRedis(decode_responses=True))
    assert store._entry_key("/dir/a") == "mirage:index:mirage:idx:entry:/dir/a"


@pytest.mark.asyncio
async def test_narrow_invalidation_fences_captured_directory_generation(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    peer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    row = FileStat(name="a", type=FileType.FILE)
    await store.set_dir("/repo", [("a", row)])
    original = store._eval_complete

    async def publish_after_mutation(script, keys, args):
        await peer.invalidate_entry("/repo/a")
        return await original(script, keys, args)

    monkeypatch.setattr(store, "_eval_complete", publish_after_mutation)
    await store.set_dir("/repo", [("a", row)])
    assert (await store.list_dir("/repo")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_narrow_invalidation_preserves_exact_deadline(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    deadline = datetime.now(timezone.utc) + timedelta(seconds=3600)
    await store.set_dir(
        "/repo", [("a", FileStat(name="a", type=FileType.FILE))], deadline
    )
    await store.invalidate_entry("/repo/a")
    raw = await _listing(client, prefix, "/repo")
    assert raw["expires_at"] == deadline.timestamp()


@pytest.mark.asyncio
async def test_learning_a_child_directory_preserves_parent_freshness_fields(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    deadline = datetime.now(timezone.utc) + timedelta(hours=1)
    await store.set_dir(
        "/dir", [_row("sub")], deadline, window=True, version="v1"
    )
    before = await _listing(client, prefix, "/dir")
    await store.set_dir("/dir/sub", [])
    after = await _listing(client, prefix, "/dir")
    assert after == {**before, "folders": [1]}
    assert after["expires_at"] == deadline.timestamp()


@pytest.mark.asyncio
async def test_seed_commit_captures_concurrently_published_child_directory(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    peer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    row = FileStat(name="sub", type=FileType.FILE)
    store.seed(
        {"/dir/sub": row},
        {"/dir": ["/dir/sub"]},
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    pipeline = client.pipeline
    inserted = False

    def paused_pipeline(*args, **kwargs):
        pipe = pipeline(*args, **kwargs)
        execute = pipe.execute

        async def execute_after_child_publication(*args, **kwargs):
            nonlocal inserted
            if not inserted and any(
                str(command[0][0]).lower() == "eval"
                and command[0][1] == redis_index._SEED_LISTING
                for command in pipe.command_stack
            ):
                inserted = True
                await peer.set_dir("/dir/sub", [])
                await peer.put(
                    "/dir/sub/stray",
                    FileStat(name="stray", type=FileType.FILE),
                )
            return await execute(*args, **kwargs)

        pipe.execute = execute_after_child_publication
        return pipe

    with monkeypatch.context() as patch:
        patch.setattr(client, "pipeline", paused_pipeline)
        assert (await store.list_dir("/dir")).entries == ["/dir/sub"]
    assert inserted
    await store.invalidate_dir("/dir/sub")
    gone = await store.set_dir("/dir", [("sub", row)])
    assert [(child.path, child.folder) for child in gone] == [
        ("/dir/sub", True)
    ]
    assert (await store.get("/dir/sub/stray")).status == LookupStatus.NOT_FOUND


@pytest.mark.asyncio
@pytest.mark.parametrize("flushed", [False, True])
async def test_split_seed_membership_retains_directory_flags(
    rolling_client, flushed
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    deadline = datetime.now(timezone.utc) + timedelta(hours=1)
    store.seed(
        {"/dir/sub": FileStat(name="sub", type=FileType.DIRECTORY)},
        {},
        deadline,
    )
    if flushed:
        await store.get("/dir/sub")
    store.seed({}, {"/dir": ["/dir/sub"]}, deadline)
    await store.list_dir("/dir")
    raw = await _listing(client, prefix, "/dir")
    assert raw["folders"] == [1]


@pytest.mark.asyncio
async def test_entry_only_seed_preserves_directory_history_for_subtree_eviction(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    deadline = datetime.now(timezone.utc) + timedelta(hours=1)
    file = FileStat(name="sub", type=FileType.FILE, fingerprint="file")
    store.seed(
        {"/dir/sub": FileStat(name="sub", type=FileType.DIRECTORY)},
        {"/dir": ["/dir/sub"]},
        deadline,
    )
    store.seed(
        {
            "/dir/sub": file,
            "/dir/sub/stray": FileStat(name="stray", type=FileType.FILE),
        },
        {},
        deadline,
    )
    try:
        assert (await store.list_dir("/dir")).entries == ["/dir/sub"]
        assert (await store.get("/dir/sub")).entry == file
        assert (await store.get("/dir/sub/stray")).entry is not None
        gone = await store.set_dir("/dir", [("sub", file)])
        assert [(child.path, child.folder) for child in gone] == [
            ("/dir/sub", True)
        ]
        assert (
            await store.get("/dir/sub/stray")
        ).status == LookupStatus.NOT_FOUND
        assert (await store.get("/dir/sub")).entry == file
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_authoritative_add_fences_captured_directory_generation(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    writer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    peer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    old = FileStat(name="a", type=FileType.FILE, size=3, fingerprint="old")
    new = FileStat(name="a", type=FileType.FILE, size=11, fingerprint="new")
    await writer.set_dir("/dir", [("a", old)])
    original = writer._eval_complete

    async def publish_after_write(script, keys, args):
        await CacheManager(None, peer, "/dir/", True).invalidate(
            PathSpec.from_str_path("/a"), FileChangeKind.CREATE, new
        )
        assert (await peer.get("/dir/a")).entry == new
        return await original(script, keys, args)

    monkeypatch.setattr(writer, "_eval_complete", publish_after_write)
    await writer.set_dir("/dir", [("a", old)])
    assert (await writer.list_dir("/dir")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_batch_entry_lookup_uses_one_mget(rolling_client, monkeypatch):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    row = FileStat(name="a", type=FileType.FILE, size=3)
    await store.put("/dir/a", row)
    read = MagicMock(wraps=client.get)
    batch = MagicMock(wraps=client.mget)
    monkeypatch.setattr(client, "get", read)
    monkeypatch.setattr(client, "mget", batch)
    assert await store.get_many([]) == {}
    assert await store.get_many(["/dir/a", "/dir/missing", "/dir/a"]) == {
        "/dir/a": row
    }
    read.assert_not_called()
    batch.assert_called_once_with(
        [
            prefix + ENTRY_PREFIX + "/dir/a",
            prefix + ENTRY_PREFIX + "/dir/missing",
        ]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("peer_name", ["a", "b"])
@pytest.mark.parametrize("own_listing", [False, True])
@pytest.mark.parametrize(
    "publication", ["add", "complete", "window", "partial", "seed"]
)
async def test_delayed_authoritative_add_preserves_a_newer_publication(
    rolling_client, monkeypatch, peer_name, own_listing, publication
):
    client, prefix = rolling_client
    writer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    peer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    old = FileStat(name="a", type=FileType.FILE, size=3, fingerprint="old")
    new = FileStat(
        name=peer_name, type=FileType.FILE, size=11, fingerprint="new"
    )
    await writer.set_dir("/dir", [("a", old)])
    if own_listing:
        await writer.set_dir("/dir/a", [])
    pipeline = client.pipeline
    inserted = False
    generation_key = prefix + "mirage:idx:generation:/dir"
    expected_listing = None
    expected_generation = None

    def delayed_pipeline(*args, **kwargs):
        pipe = pipeline(*args, **kwargs)
        execute = pipe.execute

        async def execute_after_peer(*args, **kwargs):
            nonlocal inserted, expected_listing, expected_generation
            if not inserted and any(
                str(command[0][0]).lower() == "eval"
                and command[0][1] == redis_index._ADD_ENTRY
                for command in pipe.command_stack
            ):
                inserted = True
                rows = (
                    [("a", new)]
                    if peer_name == "a"
                    else [("a", old), ("b", new)]
                )
                if publication == "add":
                    await CacheManager(None, peer, "/dir/", True).invalidate(
                        PathSpec.from_str_path(f"/{peer_name}"),
                        FileChangeKind.CREATE,
                        new,
                    )
                elif publication == "partial":
                    await peer.set_partial_dir("/dir", rows)
                elif publication == "seed":
                    peer.seed(
                        {f"/dir/{name}": row for name, row in rows},
                        {"/dir": [f"/dir/{name}" for name, _ in rows]},
                        datetime.now(timezone.utc) + timedelta(hours=1),
                    )
                    await peer.list_dir("/dir")
                else:
                    await peer.set_dir(
                        "/dir", rows, window=publication == "window"
                    )
                expected_generation = await client.get(generation_key)
                assert (await peer.get(f"/dir/{peer_name}")).entry == new
                expected_listing = await _listing(client, prefix, "/dir")
            return await execute(*args, **kwargs)

        pipe.execute = execute_after_peer
        return pipe

    with monkeypatch.context() as patch:
        patch.setattr(client, "pipeline", delayed_pipeline)
        await CacheManager(None, writer, "/dir/", True).invalidate(
            PathSpec.from_str_path("/a"), FileChangeKind.CREATE, old
        )
    assert inserted
    assert (await writer.get(f"/dir/{peer_name}")).entry == new
    listing = await writer.list_dir("/dir")
    # A sibling the peer added says nothing of this one.
    kept = publication == "add" and peer_name == "b"
    both = ["/dir/a", "/dir/b"]
    # A folder that turned into a file leaves its parent's listing partial.
    if kept and not own_listing:
        assert listing.entries == both
    else:
        assert listing.entries is None
        left = [] if peer_name == "a" else ["/dir/b"]
        assert listing.partial_entries == (both if kept else left)
    assert listing.version is None
    assert not listing.window
    assert await writer.stored_stat("/dir/a") == (old if kept else None)
    if own_listing and not kept:
        assert (await writer.list_dir("/dir/a")).status in {
            LookupStatus.EXPIRED,
            LookupStatus.NOT_FOUND,
        }
    assert (await _listing(client, prefix, "/dir"))[
        "expires_at"
    ] == expected_listing["expires_at"]
    assert await client.get(generation_key) != expected_generation


@pytest.mark.asyncio
async def test_authoritative_add_preserves_exact_live_deadline(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    deadline = datetime.now(timezone.utc) + timedelta(hours=1)
    await store.set_dir(
        "/dir",
        [("a", FileStat(name="a", type=FileType.FILE))],
        deadline,
        version="v1",
        window=True,
    )
    await store.add_entry(
        "/dir/a", FileStat(name="a", type=FileType.FILE, size=11)
    )
    listing = await _listing(client, prefix, "/dir")
    assert listing["expires_at"] == deadline.timestamp()
    assert listing["version"] == "v1"
    assert listing["window"] is True
    assert not listing["partial"]


@pytest.mark.asyncio
async def test_authoritative_add_does_not_adopt_a_raced_global_generation(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    peer = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.set_dir("/dir", [])
    original = client.pipeline

    def pipeline_after_capture():
        pipe = original()
        execute = pipe.execute

        async def execute_after_invalidation():
            await peer.invalidate()
            return await execute()

        pipe.execute = execute_after_invalidation
        return pipe

    monkeypatch.setattr(client, "pipeline", pipeline_after_capture)
    await store.add_entry("/dir/a", FileStat(name="a", type=FileType.FILE))
    assert (await store.list_dir("/dir")).status == LookupStatus.EXPIRED


@pytest.mark.asyncio
async def test_generation_tokens_are_drawn_from_the_id_source():
    client = FakeRedis(decode_responses=True)
    store = RedisIndexCacheStore(
        client=client, key_prefix="ids:", ids=SeededIdSource(5)
    )
    try:
        await store.invalidate()
        expected = SeededIdSource(5)
        assert await client.get(f"ids:{GENERATION_KEY}") == expected.uuid7()
        epoch, unused = expected.uuid7(), expected.uuid7()
        generation = await client.get(f"ids:{GENERATION_KEY}")
        assert generation != unused
        assert await store.refill_token() == f"{generation} {epoch}:0"
    finally:
        await client.aclose()


def _record_nx_sets(client: FakeRedis, nx_sets: list[tuple[str, str]]) -> None:
    real = client.pipeline

    def pipeline(*args, **kwargs):
        pipe = real(*args, **kwargs)
        original = pipe.set

        def recording_set(name, value, *rest, **options):
            if options.get("nx"):
                nx_sets.append((name, value))
            return original(name, value, *rest, **options)

        pipe.set = recording_set
        return pipe

    client.pipeline = pipeline


@pytest.mark.asyncio
async def test_directory_tokens_are_drawn_in_seed_order():
    # Drawn in the order a listing names its directories, as the
    # TypeScript twin does, not in set order, which follows the
    # process's string hash seed.
    client = FakeRedis(decode_responses=True)
    nx_sets: list[tuple[str, str]] = []
    _record_nx_sets(client, nx_sets)
    store = RedisIndexCacheStore(
        client=client, key_prefix="ids:", ids=SeededIdSource(5)
    )
    paths = [f"/d{n}" for n in (7, 2, 5, 0, 6, 1, 4, 3)]
    try:
        store.seed(
            {},
            {path: [] for path in paths},
            datetime(2100, 1, 1, tzinfo=timezone.utc),
        )
        await store.invalidate()
        prefix = f"ids:{GENERATION_KEY}:"
        drawn = [
            (key.removeprefix(prefix), token)
            for key, token in nx_sets
            if key.startswith(prefix)
        ]
        assert [path for path, _ in drawn] == paths
        tokens = [token for _, token in drawn]
        assert tokens == sorted(tokens)
    finally:
        await client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("window", [False, True])
async def test_refill_tokens_stay_out_of_the_listing_script(
    rolling_client, monkeypatch, window
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    scripts: set[str] = set()
    tokens: list[str] = []
    real = client.eval

    async def recorded(script, *args):
        scripts.add(script)
        return await real(script, *args)

    monkeypatch.setattr(client, "eval", recorded)
    for name in ("a", "b"):
        tokens.append(await store.refill_token())
        assert (
            await store.refill_dir(
                "/dir",
                [(name, FileStat(name=name, type=FileType.FILE))],
                tokens[-1],
                window=window,
            )
            is not None
        )
        await store.invalidate_missing([f"/dir/new-{name}"])
    assert len(set(tokens)) == 2
    assert not any(token in script for script in scripts for token in tokens)
    assert (
        redis_index._WRITE_LISTING if window else redis_index._SWAP_LISTING
    ) in scripts


@pytest.mark.asyncio
async def test_a_failed_seed_flush_still_releases_the_listing_memo(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)

    monkeypatch.setattr(store, "_flush_seed", _unavailable_seed_flush)
    with pytest.raises(RuntimeError, match="unavailable"):
        await store.close()
    assert store._listings._closed


def _dir(name):
    return FileStat(name=name, type=FileType.DIRECTORY)


def _tree(folders, files, chain=False):
    """Listings of a tree with its files dealt round its folders, which sit
    side by side or one in the next."""
    paths = ["/m"]
    for i in range(folders):
        paths.append(f"{paths[-1] if chain else '/m'}/d{i}")
    listings = {path: [] for path in paths}
    for path in paths[1:]:
        parent, _, name = path.rpartition("/")
        listings[parent].append((name, _dir(name)))
    for i in range(files):
        row = FileStat(name=f"f{i}", type=FileType.FILE, size=i)
        listings[paths[i % len(paths)]].append((row.name, row))
    return list(listings.items())


@pytest.fixture
def trips(rolling_client, monkeypatch):
    """Each command or pipeline the client sends, which is one round trip."""
    client, _ = rolling_client
    sent = []
    execute, pipeline = client.execute_command, client.pipeline

    async def command(*args, **options):
        sent.append(args[:2])
        return await execute(*args, **options)

    def counted(*args, **options):
        pipe = pipeline(*args, **options)
        flush = pipe.execute

        async def execute_all(*flags, **named):
            held = "MULTI" if pipe.is_transaction else "PIPELINE"
            sent.append((held, len(pipe)))
            return await flush(*flags, **named)

        pipe.execute = execute_all
        return pipe

    monkeypatch.setattr(client, "execute_command", command)
    monkeypatch.setattr(client, "pipeline", counted)
    return sent


@pytest.mark.asyncio
@pytest.mark.parametrize("chain", [False, True])
@pytest.mark.parametrize("folders", [1, 20, 200])
async def test_a_tree_is_written_in_trips_its_folders_do_not_add_to(
    rolling_client, trips, folders, chain
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    tree = _tree(folders, 300, chain)
    token = await store.refill_token()
    trips.clear()
    # The generations, those not begun yet, and the writes.
    assert len(await store.refill_dirs(tree, token)) == folders + 1
    assert len(trips) == 3
    # A transaction would hold the server for the whole page.
    assert trips[-1] == ("PIPELINE", folders + 1)
    trips.clear()
    assert await store.refill_dirs(tree, token) == {}
    assert len(trips) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("folders", "files", "chain", "expected"),
    [
        (1, 10, False, 1),
        (100, 10, False, 1),
        (200, 300, False, 3),
        (60, 120, True, 1),
        (200, 300, True, 3),
    ],
)
async def test_a_tree_is_read_in_trips_that_follow_its_rows(
    rolling_client, trips, folders, files, chain, expected
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.refill_dirs(
        _tree(folders, files, chain), await store.refill_token()
    )
    async with command_scope():
        trips.clear()
        tree = await store.stored_tree("/m")
        assert tree is not None and len(tree) == folders + files
        assert len(trips) == expected
        # The command keeps what it read: a walk below it, a listing and a
        # row cost nothing more.
        trips.clear()
        assert await store.stored_tree("/m/d0") is not None
        assert (await store.list_dir("/m/d0")).entries is not None
        assert (await store.get("/m/d0")).entry is not None
        assert trips == []


@pytest.mark.asyncio
@pytest.mark.parametrize("written", [(), ("/m/d150", "/m/d90", "/m/d3")])
async def test_a_write_costs_a_gated_tree_one_read_more(
    rolling_client, trips, written
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)

    async def gate(folder, version):
        if folder in written:
            await store.set_dir("/elsewhere", [])
        return True

    await store.refill_dirs(_tree(200, 300), await store.refill_token())
    view = IndexView(
        store,
        RAMFileCacheStore(),
        "/m",
        lambda _: True,
        may_serve_listing=gate,
    )
    trips.clear()
    tree = await view.stored_tree("/m")
    assert tree is not None and len(tree) == 500
    reads = trips.count(("EVAL", redis_index._READ_TREE))
    assert 3 <= reads <= 3 + len(written)


@pytest.mark.asyncio
async def test_a_folder_past_the_page_sends_its_listing_alone(
    rolling_client, trips
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.refill_dirs(_tree(0, 600), await store.refill_token())
    async with command_scope():
        trips.clear()
        tree = await store.stored_tree("/m")
    assert tree is not None and len(tree) == 600
    assert [name for name, *_ in trips] == ["EVAL", "MGET", "MGET", "MGET"]


@pytest.mark.asyncio
async def test_a_tree_read_sees_a_row_written_since(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.refill_dirs(_tree(2, 4), await store.refill_token())
    async with command_scope():
        assert await store.stored_tree("/m") is not None
        await store.put(
            "/m/d0/f1", FileStat(name="f1", type=FileType.FILE, size=99)
        )
        tree = await store.stored_tree("/m")
        assert tree is not None and tree["d0/f1"].size == 99
        # A row Redis evicted leaves the tree for the backend to answer.
        await client.delete(f"{prefix}mirage:idx:entry:/m/d0/f1")
        await store.put("/m/d1/f2", FileStat(name="f2", type=FileType.FILE))
    async with command_scope():
        assert await store.stored_tree("/m") is None


@pytest.mark.asyncio
async def test_a_tree_read_hands_out_a_listing_and_rows_of_its_own(
    rolling_client,
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.refill_dirs(_tree(2, 3), await store.refill_token())
    listed = ["/m/d0", "/m/d1", "/m/f0"]
    async with command_scope():
        # Read from Redis, then twice from what the command keeps.
        for _ in range(3):
            read = (await store.read_dirs(["/m"]))["/m"]
            assert read.rows is not None
            assert read.listing.entries == listed
            assert read.rows["/m/d0"].extra == {}
            read.listing.entries.clear()
            read.rows["/m/d0"].extra["edited"] = True
        assert (await store.list_dir("/m")).entries == listed
        row = (await store.get("/m/d0")).entry
        assert row is not None and row.extra == {}


async def _tree_with_folders_gone(client, prefix, store):
    """Listings that name a folder each of ``_tree``'s first three lacks,
    with the path registry lost, so their writes need a scan."""
    past = datetime.now(timezone.utc) - timedelta(seconds=1)
    for i in range(3):
        await store.set_dir(f"/m/d{i}", [("dead", _dir("dead"))], past)
        await store.set_dir(f"/m/d{i}/dead", [("y", _dir("y"))])
    await client.delete(prefix + "mirage:idx:paths")


@pytest.mark.asyncio
@pytest.mark.parametrize("ended", [RuntimeError, asyncio.CancelledError])
async def test_a_failed_scan_keeps_what_the_other_folders_answered(
    rolling_client, monkeypatch, ended
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await _tree_with_folders_gone(client, prefix, store)

    async def scan():
        raise ended

    monkeypatch.setattr(store, "_recover_paths", scan)
    written = {}
    with pytest.raises(ended):
        await store.refill_dirs(
            _tree(20, 40), await store.refill_token(), written=written
        )
    assert written == {
        path: [] for path in ["/m", *(f"/m/d{i}" for i in range(3, 20))]
    }


@pytest.mark.asyncio
async def test_a_tree_write_scans_once_for_every_folder_that_goes(
    rolling_client, trips
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await _tree_with_folders_gone(client, prefix, store)
    token = await store.refill_token()
    trips.clear()
    written = await store.refill_dirs(_tree(20, 40), token)
    assert len(written) == 21
    assert {path: gone for path, gone in written.items() if gone} == {
        f"/m/d{i}": [Evicted(f"/m/d{i}/dead", folder=True)] for i in range(3)
    }
    begins = [
        sent
        for sent in trips
        if sent[0] == "EVAL" and sent[1] == redis_index._RECOVER_PATHS
    ]
    recovered = len(begins) + sum(sent[0] == "SCAN" for sent in trips)
    # Each of the three is asked again; the first of them scans.
    assert len(trips) == 3 + 1 + recovered + 3
    assert not [path for path in await store.entries() if "dead" in path]


@pytest.mark.asyncio
async def test_a_listing_newer_than_the_one_refused_stays(rolling_client):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    row = FileStat(name="new", type=FileType.FILE)
    token = await store.refill_token()
    await store.set_dir("/m", [], version="v1")
    refused = {
        folder: held.stamp
        for folder, held in (await store.held_dirs(["/m"])).items()
    }
    await store.set_dir("/m", [("new", row)], version="v1")
    assert "/m" not in await store.refill_dirs(
        _tree(1, 2), token, refused=refused
    )
    assert (await store.list_dir("/m")).entries == ["/m/new"]


@pytest.mark.asyncio
@pytest.mark.parametrize("moved", ["/m", None])
async def test_a_listing_its_folder_or_index_left_behind_gives_way(
    rolling_client, moved
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    await store.set_dir("/m", [("old", _dir("old"))])
    key = f"{prefix}mirage:idx:generation"
    await client.set(key if moved is None else f"{key}:{moved}", "moved")
    written = await store.refill_dirs(_tree(1, 2), await store.refill_token())
    assert written == {
        "/m": [Evicted("/m/old", folder=True)],
        "/m/d0": [],
    }


@pytest.mark.asyncio
async def test_a_failed_tree_write_raises_its_own_error(
    rolling_client, monkeypatch
):
    client, prefix = rolling_client
    store = RedisIndexCacheStore(client=client, key_prefix=prefix)
    token = await store.refill_token()
    monkeypatch.setattr(redis_index, "_SWAP_LISTING", "return redis.nope()")
    with pytest.raises(ResponseError, match="nope|nil value"):
        await store.refill_dirs(_tree(1, 2), token)
