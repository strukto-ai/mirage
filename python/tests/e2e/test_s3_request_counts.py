import hashlib
import os
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any
from unittest.mock import patch

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.index import redis as redis_index
from mirage.cache.index.config import IndexConfig, RedisIndexConfig
from mirage.cache.index.redis import RedisIndexCacheStore
from mirage.types import MountMode, PathSpec, ReadPolicy, ReadSpec
from mirage.utils.clock import ManualClock
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace import Workspace
from mirage.workspace.mount import Mount
from tests.e2e.s3_mock import (
    MultiBucketSession,
    _mock_s3_error,
    patch_s3_session,
)

T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)


@contextmanager
def _counted(session: MultiBucketSession) -> Iterator[Counter]:
    client = session._client
    counts = Counter()
    original_head = client.head_object
    original_list = client.list_objects_v2
    original_paginator = client.get_paginator

    async def head(**kwargs):
        counts["head"] += 1
        return await original_head(**kwargs)

    async def listing(**kwargs):
        counts["list"] += 1
        return await original_list(**kwargs)

    def paginator(name):
        result = original_paginator(name)
        original = result.paginate

        async def paginate(**kwargs):
            async for page in original(**kwargs):
                counts["list"] += 1
                yield page

        result.paginate = paginate
        return result

    with (
        patch_s3_session(session),
        patch.object(client, "head_object", head),
        patch.object(client, "list_objects_v2", listing),
        patch.object(client, "get_paginator", paginator),
    ):
        yield counts


def _s3_vfs() -> S3VFS:
    return S3VFS(
        S3Config(
            bucket="bucket",
            region="us-east-1",
            aws_access_key_id="fake",
            aws_secret_access_key="fake",
        )
    )


@pytest.fixture
def counted_s3():
    session = MultiBucketSession(
        {"bucket": {"a.txt": b"hello", "d/b.txt": b"abc"}}
    )
    with _counted(session) as counts:
        yield Workspace({"/s3": (_s3_vfs(), MountMode.WRITE)}), counts


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command,expected",
    [
        ("cat /s3/a.txt", {"head": 1}),
        ("tail -n +1 /s3/a.txt", {"head": 1}),
        ("tail -c +2 /s3/a.txt", {"head": 1}),
        ("tail -c 3 /s3/a.txt", {"head": 1}),
        ("tail -z -n 1 /s3/a.txt", {"head": 1}),
        ("stat /s3/missing", {"head": 1, "list": 1}),
        ("cp /s3/a.txt /s3/new.txt", {"head": 2, "list": 1}),
        ("mv /s3/a.txt /s3/new.txt", {"head": 3, "list": 1}),
    ],
)
async def test_command_request_counts(counted_s3, command, expected):
    ws, counts = counted_s3
    result = await ws.shell(command)
    await result.stdout_str()
    assert result.exit_code == (1 if "missing" in command else 0)
    assert counts == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("flags", "heads", "listings", "expected"),
    [
        ("-1av", 0, 2, "/s3/a:\n.\n..\nx\n\n/s3/b:\n.\n..\ny\n"),
        ("-1a --sort=width", 0, 2, "/s3/a:\n.\nx\n..\n\n/s3/b:\n.\ny\n..\n"),
        ("-1d", 2, 2, "/s3/a\n/s3/b\n"),
        ("-1", 2, 0, "/s3/a\n/s3/b\n"),
    ],
)
async def test_ls_avoids_speculative_file_probes(
    flags, heads, listings, expected
):
    keys = ("a/x", "b/y") if listings else ("a", "b")
    session = MultiBucketSession({"bucket": dict.fromkeys(keys, b"file")})
    with _counted(session) as counts:
        ws = Workspace({"/s3": (_s3_vfs(), MountMode.READ)})
        try:
            result = await ws.shell(f"ls {flags} /s3/a /s3/b")
            output = await result.stdout_str()
            assert result.exit_code == 0
            assert output == expected
            assert await result.stderr_str() == ""
            assert counts["head"] == heads
            assert counts["list"] == listings
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_recursive_walks_share_complete_index(counted_s3):
    ws, counts = counted_s3
    cold = await ws.shell("du -a /s3")
    cold_text = await cold.stdout_str()
    counts.clear()
    warm = await ws.shell("du -a /s3")
    assert await warm.stdout_str() == cold_text
    assert counts == {}
    found = await ws.shell("find /s3 -type f")
    assert found.exit_code == 0
    found_text = await found.stdout_str()
    assert "a.txt" in found_text and "b.txt" in found_text
    assert counts == {}


@pytest.mark.asyncio
async def test_zero_ttl_walk_reports_a_denied_head_for_a_listed_file():
    session = MultiBucketSession({"bucket": {"c.txt": b"v1"}})

    def deny():
        raise _mock_s3_error("AccessDenied", 403)

    session._client.before("head_object", deny)
    with patch_s3_session(session):
        ws = Workspace({"/s3": _s3_vfs()}, index=IndexConfig(ttl=0))
        try:
            result = await ws.shell("find /s3 -maxdepth 1 -type f -size 2c")
            assert result.exit_code == 1
            assert result.stdout == b""
            assert result.stderr == b"find: '/s3/c.txt': Permission denied\n"
            assert session._client.calls["head_object"] == 1
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_zero_ttl_walk_checks_head_when_an_object_shares_a_prefix():
    session = MultiBucketSession(
        {"bucket": {"c.txt": b"file", "c.txt/child": b"nested"}}
    )
    with patch_s3_session(session):
        ws = Workspace({"/s3": _s3_vfs()}, index=IndexConfig(ttl=0))
        try:
            result = await ws.shell("find /s3 -maxdepth 1 -type f -size 4c")
            assert (result.exit_code, result.stdout) == (0, b"/s3/c.txt\n")
            assert not result.stderr
            assert session._client.calls["head_object"] == 1
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_writing_an_object_preserves_its_existing_prefix_in_walks():
    objects = {"a/child": b"hello"}
    session = MultiBucketSession({"bucket": objects})
    with patch_s3_session(session):
        ws = Workspace({"/s3": (_s3_vfs(), MountMode.WRITE)})
        try:
            assert await ws.vfs.readdir("/s3") == ["/s3/a"]
            await ws.vfs.write("/s3/a", b"file")
            assert objects == {"a": b"file", "a/child": b"hello"}
            assert await ws.vfs.read("/s3/a/child") == b"hello"
            tree, _ = await ws.dispatch(
                "read_tree", PathSpec.from_str_path("/s3")
            )
            assert tree is None
            for _ in range(2):
                result = await ws.shell("find /s3 -type f")
                assert result.exit_code == 0
                assert await result.stderr_str() == ""
                assert await result.stdout_str() == "/s3/a/child\n"
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    not os.environ.get("REDIS_URL"), reason="REDIS_URL not set"
)
async def test_write_settlement_preserves_a_peer_fresh_listing(redis_prefix):
    objects = {"a.txt": b"initial"}
    session = MultiBucketSession({"bucket": objects})
    index_config = RedisIndexConfig(
        url=os.environ["REDIS_URL"], key_prefix=redis_prefix
    )
    writer = Workspace(
        {"/s3": (_s3_vfs(), MountMode.WRITE)}, index=index_config
    )
    peer = Workspace(
        {
            "/s3": Mount(
                vfs=_s3_vfs(),
                mode=MountMode.WRITE,
                read=ReadSpec(policy=ReadPolicy.FRESH),
            )
        },
        index=index_config,
    )
    index = writer.mount("/s3").index_store
    assert isinstance(index, RedisIndexCacheStore)
    original_pipeline = index._client.pipeline
    refilled = False
    newer = b"newer-value"
    fingerprint = hashlib.md5(newer).hexdigest()

    def pipeline(*args, **kwargs):
        transaction = original_pipeline(*args, **kwargs)
        execute = transaction.execute

        async def delayed_execute(*args, **kwargs):
            nonlocal refilled
            publishes_write = any(
                command[0][0].lower() == "eval"
                and command[0][1] == redis_index._ADD_ENTRY
                for command in transaction.command_stack
            )
            if publishes_write and not refilled:
                refilled = True
                assert objects["a.txt"] == b"old"
                await session._client.put_object(
                    Bucket="bucket", Key="a.txt", Body=newer
                )
                before = session._client.bucket_calls[
                    "list_objects_v2", "bucket"
                ]
                assert await peer.vfs.readdir("/s3") == ["/s3/a.txt"]
                assert (
                    session._client.bucket_calls["list_objects_v2", "bucket"]
                    > before
                )
                peer_stat = await peer.vfs.stat("/s3/a.txt")
                assert peer_stat.size == len(newer)
            return await execute(*args, **kwargs)

        transaction.execute = delayed_execute
        return transaction

    with patch_s3_session(session):
        try:
            await writer.vfs.readdir("/s3")
            with patch.object(index._client, "pipeline", pipeline):
                await writer.vfs.write("/s3/a.txt", b"old")
            assert refilled
            current = await writer.vfs.stat("/s3/a.txt")
            assert current.size == len(newer)
            assert current.fingerprint in (None, fingerprint)
        finally:
            await index.clear()
            await writer.close()
            await peer.close()


@pytest.mark.asyncio
async def test_find_warms_du_on_a_non_root_directory(counted_s3):
    ws, counts = counted_s3
    found = await ws.shell("find /s3/d")
    assert found.exit_code == 0
    assert "b.txt" in await found.stdout_str()
    counts.clear()
    first = await ws.shell("du -a /s3/d")
    first_text = await first.stdout_str()
    assert first.exit_code == 0
    assert counts == {}
    counts.clear()
    second = await ws.shell("du -a /s3/d")
    assert await second.stdout_str() == first_text
    assert counts == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("warmup", ["find", "du -a"])
async def test_deleted_recursive_root_is_not_reported_after_expiry(warmup):
    objects = {"d/a.txt": b"old"}
    session = MultiBucketSession({"bucket": objects})
    vfs = S3VFS(
        S3Config(
            bucket="bucket",
            region="us-east-1",
            aws_access_key_id="fake",
            aws_secret_access_key="fake",
        )
    )
    clock = ManualClock(start=T0.timestamp())
    ws = Workspace({"/s3": (vfs, MountMode.WRITE)}, clock=clock)
    with patch_s3_session(session):
        first = await ws.shell(warmup + " /s3/d")
        await first.stdout_str()
        assert first.exit_code == 0
        objects.clear()
        clock.advance(601)
        for command in ["stat", "find"]:
            result = await ws.shell(command + " /s3/d")
            assert await result.stdout_str() == ""
            assert result.exit_code == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "index_ttl,mount_ttl,steps",
    [
        (86400, 2, [(1, False, 0), (2, True, 1)]),
        (5, 600, [(6, True, 1)]),
    ],
)
async def test_a_listing_lives_as_long_as_the_shorter_of_index_and_mount_ttl(
    index_ttl, mount_ttl, steps
):
    clock = ManualClock(start=T0.timestamp())
    objects = {"a.txt": b"hello"}
    with _counted(MultiBucketSession({"bucket": objects})) as counts:
        ws = Workspace(
            {
                "/s3": Mount(
                    vfs=_s3_vfs(),
                    mode=MountMode.WRITE,
                    read=ReadSpec(ttl=mount_ttl),
                )
            },
            index=IndexConfig(ttl=index_ttl),
            clock=clock,
        )
        try:
            first = await ws.shell("ls /s3")
            assert (first.exit_code, await first.stdout_str()) == (
                0,
                "a.txt\n",
            )
            objects["b.txt"] = b"new"
            for seconds, shown, listed in steps:
                clock.advance(seconds)
                before = counts["list"]
                result = await ws.shell("ls /s3")
                assert (result.exit_code, await result.stdout_str()) == (
                    0,
                    "a.txt\nb.txt\n" if shown else "a.txt\n",
                )
                assert counts["list"] - before == listed
        finally:
            await ws.close()


@contextmanager
def _redis_counted(index: RedisIndexCacheStore) -> Iterator[Counter]:
    counts = Counter()
    client = index._client

    def counted(name):
        original = getattr(client, name)

        async def send(*args, **kwargs):
            counts[name] += 1
            return await original(*args, **kwargs)

        return patch.object(client, name, send)

    with counted("mget"), counted("get"):
        yield counts


@pytest.mark.asyncio
@pytest.mark.skipif(
    not os.environ.get("REDIS_URL"), reason="REDIS_URL not set"
)
@pytest.mark.parametrize("rows", [50, 1000])
async def test_a_warm_long_listing_batches_its_rows(redis_prefix, rows):
    session = MultiBucketSession(
        {"bucket": {f"d/{n:02}.txt": b"x" for n in range(rows)}}
    )
    ws = Workspace(
        {"/s3": (_s3_vfs(), MountMode.WRITE)},
        index=RedisIndexConfig(
            url=os.environ["REDIS_URL"], key_prefix=redis_prefix
        ),
    )
    index = ws.mount("/s3").index_store
    assert isinstance(index, RedisIndexCacheStore)
    with patch_s3_session(session):
        try:
            cold = await ws.shell("ls -l /s3/d")
            listed = await cold.stdout_str()
            assert cold.exit_code == 0
            with _redis_counted(index) as counts:
                warm = await ws.shell("ls -l /s3/d")
                assert await warm.stdout_str() == listed
            assert counts["mget"] + counts["get"] <= (rows + 255) // 256 + 4
            made = await ws.shell("mkdir -p /s3/m/a/b && ls /s3/m/a")
            assert (made.exit_code, await made.stdout_str()) == (0, "b\n")
            teed = await ws.shell("ls -l /s3/d | tee /s3/d/out")
            assert await teed.stdout_str() == listed
            after = await ws.shell("ls /s3/d")
            assert "out\n" in await after.stdout_str()
        finally:
            await index.clear()
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command,large,expected,window",
    [
        ("head -c 3 /s3/log", False, b"abc", "bytes=0-2"),
        ("head -n 1 --bytes=4 /s3/log", False, b"abc\n", "bytes=0-3"),
        ("head -c 3 -n 1 -z /s3/log", False, b"abc\ndef\n", "bytes=0-65535"),
        ("head -c -2 /s3/log", False, b"abc\nde", "bytes=0-65535"),
        ("head -c 8 /s3/log", False, b"abc\ndef\n", "bytes=0-65535"),
        ("head -c 64 /s3/log", True, b"abc\ndef\n" * 8, "bytes=0-63"),
        ("cat /s3/log | head -c 64", True, b"abc\ndef\n" * 8, "bytes=0-65535"),
        ("cat /s3/log | head", True, b"abc\ndef\n" * 5, "bytes=0-65535"),
    ],
)
async def test_s3_head_requests_only_the_selected_prefix(
    command, large, expected, window
):
    data = b"abc\ndef\n" * 8 + b"x" * (128 * 1024) if large else b"abc\ndef\n"
    session = MultiBucketSession({"bucket": {"log": data}})
    client = session._client
    with (
        _counted(session) as counts,
        patch.object(client, "get_object", wraps=client.get_object) as get,
    ):
        ws = Workspace({"/s3": (_s3_vfs(), MountMode.READ)})
        try:
            result = await ws.shell(command)
            assert await result.materialize_stdout() == expected
            assert (result.exit_code, await result.stderr_str()) == (0, "")
            assert counts == {"head": 1}
            assert [c.kwargs.get("Range") for c in get.await_args_list] == [
                window
            ]
            # A partial read must never become the file in the read cache.
            whole = await ws.shell("cat /s3/log")
            assert await whole.materialize_stdout() == data
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cached", [False, True])
@pytest.mark.parametrize(
    "command,expected,windows",
    [
        ("head -c 0", slice(0), []),
        ("head -c 4096", slice(4096), ["bytes=0-4095"]),
        (
            "head -c 1048577",
            slice(1048577),
            ["bytes=0-1048575", "bytes=1048576-1048576"],
        ),
        ("tail -c 4096", slice(-4096, None), ["bytes=1048577-1052672"]),
    ],
)
async def test_s3_reads_only_the_requested_bytes(
    cached, command, expected, windows
):
    data = b"x" * (1 << 20) + b"!" + b"z" * 4096
    session = MultiBucketSession({"bucket": {"log": data}})
    client = session._client
    with (
        _counted(session) as counts,
        patch.object(client, "get_object", wraps=client.get_object) as get,
    ):
        ws = Workspace(
            {"/s3": _s3_vfs()}, cache=CacheConfig() if cached else None
        )
        try:
            result = await ws.shell(f"{command} /s3/log")
            assert await result.materialize_stdout() == data[expected]
            assert (result.exit_code, await result.stderr_str()) == (0, "")
            assert counts == {"head": 1}
            ranges = [c.kwargs.get("Range") for c in get.await_args_list]
            assert ranges == windows
            assert not await ws.cache.exists("/s3/log")
            whole = await ws.shell("cat /s3/log")
            assert await whole.materialize_stdout() == data
            assert await ws.cache.exists("/s3/log") is cached
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("policy", [ReadPolicy.BOUNDED, ReadPolicy.FRESH])
async def test_s3_head_does_not_pin_a_warm_read_to_an_older_listing(policy):
    objects = {"log": b"listed"}
    session = MultiBucketSession({"bucket": objects})
    with patch_s3_session(session):
        mount = Mount(
            vfs=_s3_vfs(), mode=MountMode.READ, read=ReadSpec(policy=policy)
        )
        ws = Workspace({"/s3": mount}, cache=CacheConfig())
        try:
            assert (await ws.shell("ls -l /s3")).exit_code == 0
            objects["log"] = b"cached"
            assert (
                await (await ws.shell("cat /s3/log")).materialize_stdout()
                == b"cached"
            )
            assert await ws.cache.exists("/s3/log")
            objects["log"] = b"latest"
            calls = session._client.calls
            calls.clear()
            result = await ws.shell("head -c 3 /s3/log")
            fresh = policy is ReadPolicy.FRESH
            assert await result.materialize_stdout() == (
                b"lat" if fresh else b"cac"
            )
            assert (result.exit_code, await result.stderr_str()) == (0, "")
            assert calls["head_object"] == int(fresh)
            assert calls["get_object"] == int(fresh)
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("second", ["/s3/log", "/s3/./log"])
async def test_s3_head_reuses_one_probe_for_repeated_operands(second):
    objects = {"log": b"a" * 100}
    session = MultiBucketSession({"bucket": objects})
    client = session._client

    def replace():
        objects["log"] = b"b" * 25

    with patch_s3_session(session):
        ws = Workspace({"/s3": _s3_vfs()})
        try:
            assert (await ws.shell("ls -l /s3")).exit_code == 0
            client.calls.clear()
            client.before("head_object", lambda: None)
            client.before("head_object", replace)
            result = await ws.shell(f"head -q -c 50 /s3/log {second}")
            assert await result.materialize_stdout() == b"a" * 100
            assert (result.exit_code, await result.stderr_str()) == (0, "")
            assert client.calls["head_object"] == 1
            assert client.calls["get_object"] == 2
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("stale_listing", [False, True])
async def test_s3_head_never_combines_windows_from_different_versions(
    stale_listing,
):
    first = b"a" * (1 << 20)
    objects: dict[str, bytes] = {}
    session = MultiBucketSession({"bucket": objects})

    def replace():
        objects["log"] = b"z" * (len(first) + 2)

    client = session._client
    with patch_s3_session(session):
        ws = Workspace({"/s3": _s3_vfs()}, cache=CacheConfig())
        try:
            if stale_listing:
                objects["log"] = b"old"
                assert (await ws.shell("ls -l /s3")).exit_code == 0
            objects["log"] = first + b"bb"
            client.before("get_object", lambda: None)
            client.before("get_object", replace)
            result = await ws.shell("head -c 1048577 /s3/log")
            assert await result.materialize_stdout() == first
            assert result.exit_code == 1
            assert "/s3/log" in await result.stderr_str()
            assert client.calls["head_object"] == 1
            assert client.calls["get_object"] == 2
            assert not await ws.cache.exists("/s3/log")
        finally:
            await ws.close()


# A listing's row can be older than the object: another writer appended
# since. tac checks a listed length against a fresh stat before it reads
# where the engine asks, so the lines added since are not lost.
@pytest.mark.asyncio
async def test_s3_tac_reads_the_lines_added_since_the_listing():
    session = MultiBucketSession({"bucket": {"d/f": b"1\n2\n"}})
    with _counted(session):
        ws = Workspace({"/s3": (_s3_vfs(), MountMode.READ)})
        try:
            listed = await ws.shell("ls -l /s3/d")
            assert listed.exit_code == 0
            session._client.buckets["bucket"]["d/f"] = b"1\n2\n3\n"
            io = await ws.shell("tac /s3/d/f")
            assert await io.stdout_str() == "3\n2\n1\n"
        finally:
            await ws.close()


# The same stale row under a redirect: wc and tail seek the file a `<`
# opened by its length, which the redirect checks against a fresh stat,
# so they count and print the object as its read serves it now.
@pytest.mark.asyncio
async def test_s3_redirected_reads_take_the_length_the_object_has_now():
    session = MultiBucketSession({"bucket": {"d/f": b"1\n2\n"}})
    with _counted(session):
        ws = Workspace({"/s3": (_s3_vfs(), MountMode.READ)})
        try:
            listed = await ws.shell("ls -l /s3/d")
            assert listed.exit_code == 0
            session._client.buckets["bucket"]["d/f"] = b"1\n2\n3\n"
            io = await ws.shell("wc -c < /s3/d/f; tail -n 1 < /s3/d/f")
            assert await io.stdout_str() == "6\n3\n"
        finally:
            await ws.close()


# A walk that prunes reads a level at a time: entering one folder lists it
# alone, never a sibling the walk prunes, so a match found first quits
# before the pruned folder is listed at all.
@pytest.mark.asyncio
async def test_s3_find_reads_a_pruning_walk_a_level_at_a_time():
    objects = {f"z/{n:03d}": b"x" for n in range(500)}
    objects["a/hit"] = b"h"
    session = MultiBucketSession({"bucket": objects})
    session._client.page_size = 100
    with _counted(session) as counts:
        ws = Workspace({"/s3": (_s3_vfs(), MountMode.READ)})
        try:
            io = await ws.shell(
                "find /s3 -name z -prune -o -name hit -print -quit"
            )
            assert await io.stdout_str() == "/s3/a/hit\n"
            assert counts["list"] == 2
        finally:
            await ws.close()


# A pruned folder is never listed: on a mount no limit caps, find walks
# folder by folder, as a streamed walk of the whole tree would list every
# object under the folder before the names past it.
@pytest.mark.asyncio
async def test_s3_find_lists_no_pruned_folder():
    objects = {f"a/{n:03d}": b"x" for n in range(500)}
    objects["z"] = b"z"
    session = MultiBucketSession({"bucket": objects})
    session._client.page_size = 100
    vfs = _s3_vfs()
    vfs.walk_limit = -1
    with _counted(session) as counts:
        ws = Workspace({"/s3": (vfs, MountMode.READ)})
        try:
            io = await ws.shell("find /s3 -name a -prune -o -print")
            assert await io.stdout_str() == "/s3\n/s3/z\n"
            assert counts["list"] == 1
        finally:
            await ws.close()


# A walk of one folder lists that folder's keys alone: a sibling whose name
# begins with the folder's (docs-old beside docs) is a different folder, so
# none of its keys are listed, whether the walk reads the subtree whole or
# streams it.
@pytest.mark.asyncio
@pytest.mark.parametrize("walk_limit", [None, -1], ids=["bounded", "streamed"])
async def test_s3_find_lists_no_sibling_sharing_the_folder_name(walk_limit):
    objects = {f"docs/{n:03d}": b"x" for n in range(250)}
    objects.update({f"docs-old/{n:04d}": b"x" for n in range(1000)})
    session = MultiBucketSession({"bucket": objects})
    session._client.page_size = 100
    vfs = _s3_vfs()
    if walk_limit is not None:
        vfs.walk_limit = walk_limit
    with _counted(session) as counts:
        ws = Workspace({"/s3": (vfs, MountMode.READ)})
        try:
            io = await ws.shell("find /s3/docs -type f | wc -l")
            assert await io.stdout_str() == "250\n"
            assert counts["list"] == 4
        finally:
            await ws.close()


def _read_keys(session: MultiBucketSession) -> tuple[list[str], Any]:
    """The keys a line fetches, filled as it runs, and the patch that fills
    them.

    Args:
        session (MultiBucketSession): the bucket's fake.
    """
    client = session._client
    original = client.get_object
    keys: list[str] = []

    async def get(**kwargs):
        keys.append(kwargs["Key"])
        return await original(**kwargs)

    return keys, patch.object(client, "get_object", get)


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["rg -l needle /b/d", "grep -rl needle /b/d"])
async def test_a_search_past_one_walks_rows_lists_no_folder_again(line):
    # 2,000 folders of two files are more rows than a walk holds; the pages
    # that name them still name every folder's files.
    objects = {
        f"d/{i // 2:04}/{i % 2}.txt": b"needle" if i % 1000 == 0 else b"hay"
        for i in range(4000)
    }
    session = MultiBucketSession({"bucket": objects})
    session._client.page_size = 1000
    vfs = _s3_vfs()
    vfs.walk_limit = -1
    with _counted(session) as counts:
        with Workspace({"/b": vfs}) as ws:
            out = await ws.shell(f"{line} | sort")
            found = (await out.stdout_str()).split()
    assert found == [
        f"/b/{key}" for key, data in objects.items() if data == b"needle"
    ]
    assert counts["list"] <= 8


@pytest.mark.asyncio
async def test_a_search_reads_a_folder_past_an_ignored_one_whole():
    # The ignored folder fills what the walk holds, so the pages never reach
    # `src`, whose folders then take one request together.
    objects = {".ignore": b"node_modules/\n"}
    objects |= {f"node_modules/{i:04}.md": b"needle" for i in range(6000)}
    objects |= {f"src/{i}/{i}.md": b"needle" for i in range(6)}
    session = MultiBucketSession({"bucket": objects})
    session._client.page_size = 1000
    with _counted(session) as counts:
        with Workspace({"/b": _s3_vfs()}) as ws:
            out = await ws.shell("rg -l needle /b | wc -l")
            assert (await out.stdout_str()).strip() == "6"
    assert counts["list"] <= 7


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options",
    ["--exclude-dir=skip", "--include='*.md'", "--exclude='*.txt'"],
)
async def test_a_search_reads_ahead_no_file_it_leaves_out(options):
    objects = {
        f"d/{folder}/{i:02}.{ext}": b"needle\n"
        for folder, ext in (("a", "md"), ("skip", "txt"), ("z", "md"))
        for i in range(20)
    }
    session = MultiBucketSession({"bucket": objects})
    keys, counting = _read_keys(session)
    with patch_s3_session(session), counting:
        with Workspace({"/b": _s3_vfs()}) as ws:
            out = await ws.shell(f"grep -rl {options} needle /b/d | wc -l")
            assert (await out.stdout_str()).strip() == "40"
    assert sorted(keys) == sorted(k for k in objects if "skip" not in k)
