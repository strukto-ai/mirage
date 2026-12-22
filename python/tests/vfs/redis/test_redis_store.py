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

import os

import pytest
import pytest_asyncio
from redis.asyncio import Redis

from mirage.vfs.redis.constants import SCAN_COUNT
from mirage.vfs.redis.store import RedisStore

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


@pytest_asyncio.fixture()
async def store(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await s.clear()
    await s.add_dir("/")
    yield s
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_get_set_file(store):
    await store.set_file("/a.txt", b"hello")
    assert await store.get_file("/a.txt") == b"hello"


@pytest.mark.asyncio
async def test_get_file_missing(store):
    assert await store.get_file("/nope") is None


@pytest.mark.asyncio
async def test_del_file(store):
    await store.set_file("/a.txt", b"data")
    await store.del_file("/a.txt")
    assert await store.get_file("/a.txt") is None


@pytest.mark.asyncio
async def test_has_file(store):
    assert await store.has_file("/a.txt") is False
    await store.set_file("/a.txt", b"x")
    assert await store.has_file("/a.txt") is True


@pytest.mark.asyncio
async def test_list_files(store):
    await store.set_file("/a.txt", b"a")
    await store.set_file("/b.txt", b"b")
    await store.set_file("/sub/c.txt", b"c")
    files = await store.list_files()
    assert "/a.txt" in files
    assert "/b.txt" in files
    assert "/sub/c.txt" in files


@pytest.mark.asyncio
async def test_list_files_prefix(store):
    await store.set_file("/a.txt", b"a")
    await store.set_file("/sub/b.txt", b"b")
    files = await store.list_files("/sub/")
    assert "/sub/b.txt" in files
    assert "/a.txt" not in files


@pytest.mark.asyncio
async def test_file_len(store):
    await store.set_file("/a.txt", b"hello")
    assert await store.file_len("/a.txt") == 5


@pytest.mark.asyncio
async def test_has_dir(store):
    assert await store.has_dir("/") is True
    assert await store.has_dir("/sub") is False


@pytest.mark.asyncio
async def test_add_remove_dir(store):
    await store.add_dir("/sub")
    assert await store.has_dir("/sub") is True
    await store.remove_dir("/sub")
    assert await store.has_dir("/sub") is False


@pytest.mark.asyncio
async def test_list_dirs(store):
    await store.add_dir("/a")
    await store.add_dir("/b")
    dirs = await store.list_dirs()
    assert "/" in dirs
    assert "/a" in dirs
    assert "/b" in dirs


@pytest.mark.asyncio
async def test_get_set_modified(store):
    await store.set_modified("/a.txt", "2026-01-01T00:00:00")
    result = await store.get_modified("/a.txt")
    assert result == "2026-01-01T00:00:00"


@pytest.mark.asyncio
async def test_get_modified_missing(store):
    assert await store.get_modified("/nope") is None


@pytest.mark.asyncio
async def test_del_modified(store):
    await store.set_modified("/a.txt", "2026-01-01")
    await store.del_modified("/a.txt")
    assert await store.get_modified("/a.txt") is None


@pytest.mark.asyncio
async def test_clear(store):
    await store.set_file("/a.txt", b"data")
    await store.add_dir("/sub")
    await store.set_modified("/a.txt", "2026-01-01")
    await store.clear()
    assert await store.get_file("/a.txt") is None
    assert await store.has_dir("/sub") is False
    assert await store.get_modified("/a.txt") is None


@pytest.mark.asyncio
async def test_clear_drops_a_browser_staging_key(redis_prefix, store):
    staging = f"{redis_prefix}tmp:/big:abc"
    await store._client.set(staging, b"partial")
    await store.clear()
    assert await store._client.exists(staging) == 0


@pytest.mark.asyncio
async def test_prefix_with_glob_metacharacters_matches_literally(redis_prefix):
    mine = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}[ab]?:")
    neighbour = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}ax:")
    try:
        await mine.clear()
        await neighbour.clear()
        await neighbour.set_file("/other", b"x")
        await mine.set_file("/mine", b"y")
        assert await mine.list_files() == ["/mine"]
        await mine.clear()
        assert await neighbour.has_file("/other") is True
    finally:
        await neighbour.clear()
        await mine.close()
        await neighbour.close()


@pytest.mark.asyncio
async def test_stat_many_at_matches_each_point_stat_in_order(store):
    assert await store.stat_many_at([]) == []
    await store.set_file("/a", b"abc")
    await store.set_attrs("/a", {"mode": "420"})
    await store.set_modified("/a", "2026-01-01T00:00:00+00:00")
    await store.set_file("/empty", b"")
    await store.add_dir("/dir")
    await store.set_file("/both", b"x")
    await store.add_dir("/both")
    paths = ["/a", "/empty", "/gone", "/dir", "/both"]
    rows = await store.stat_many_at(paths)
    assert rows == [await store.stat_at(path) for path in paths]
    assert rows == [
        (False, True, {"mode": "420"}, 3, "2026-01-01T00:00:00+00:00"),
        (False, True, {}, 0, None),
        (False, False, {}, 0, None),
        (True, False, {}, 0, None),
        (True, True, {}, 1, None),
    ]


@pytest.mark.asyncio
async def test_stat_many_answers_what_the_single_getters_do(store):
    await store.set_file("/a.txt", b"hello")
    await store.set_modified("/a.txt", "2026-01-01T00:00:00+00:00")
    await store.set_attrs("/a.txt", {"mode": "420"})
    await store.add_dir("/d")
    paths = [("/a.txt", False), ("/d", True), ("/gone", False)]
    singles = [
        (
            await store.get_attrs(p),
            None if is_dir else await store.file_len(p),
            await store.get_modified(p),
        )
        for p, is_dir in paths
    ]
    assert await store.stat_many(paths) == singles
    assert singles[0] == ({"mode": "420"}, 5, "2026-01-01T00:00:00+00:00")
    assert await store.stat_many([]) == []


@pytest.mark.asyncio
async def test_get_files_sizes_each_file_before_it_reads_it(store):
    # One round trip answers every file: one absent or empty, or longer
    # than the limit, is None, and so is one past what is left of the
    # room once the files before it took theirs; a smaller one after it
    # still fits.
    for path, data in (
        ("/a", b"a\n"),
        ("/e", b""),
        ("/long", b"x" * 9),
        ("/f", b"x" * 16),
        ("/g", b"x" * 16),
        ("/h", b"x" * 4),
    ):
        await store.set_file(path, data)
    assert await store.get_files(["/a", "/gone", "/e", "/long"], 8, None) == [
        b"a\n",
        None,
        None,
        None,
    ]
    assert await store.get_files(["/f", "/g", "/h"], 64, 20) == [
        b"x" * 16,
        None,
        b"x" * 4,
    ]
    assert await store.get_files(["/f"], 64, -1) == [None]
    assert await store.get_files([], 8, None) == []


@pytest.mark.asyncio
async def test_get_files_leaves_out_a_file_on_a_resp3_client(redis_prefix):
    # The script answers a file it leaves out with Lua's false. It never
    # switches its replies to RESP3 (redis.setresp), so that false reaches
    # a client speaking RESP3 as nil too, and the file is None on either
    # protocol.
    client = Redis.from_url(REDIS_URL, protocol=3)
    s = RedisStore(client=client, key_prefix=redis_prefix)
    await s.clear()
    try:
        await s.set_file("/a", b"a\n")
        await s.set_file("/long", b"x" * 9)
        assert await s.get_files(["/a", "/gone", "/long"], 8, None) == [
            b"a\n",
            None,
            None,
        ]
    finally:
        await s.clear()
        await client.aclose()


@pytest.mark.asyncio
async def test_every_scan_asks_for_many_keys_a_round_trip(store, monkeypatch):
    # Redis looks at COUNT keys a SCAN or SSCAN round trip, ten unless
    # asked for more, and a directory listing walks the whole keyspace, so
    # one listing of a large store took a round trip per ten keys. Every
    # walk the store makes asks for SCAN_COUNT.
    asked: list[tuple[str, object]] = []
    client = store._client
    for name in ("scan", "sscan"):
        original = getattr(client, name)

        async def counted(*args, _name=name, _original=original, **kwargs):
            asked.append((_name, kwargs.get("count")))
            return await _original(*args, **kwargs)

        monkeypatch.setattr(client, name, counted)
    await store.add_dir("/d")
    await store.set_file("/d/a", b"a")
    assert [item async for item in store.scan_paths("/d/")] == [
        ("/d/a", False)
    ]
    assert await store.list_files("/d/") == ["/d/a"]
    await store.clear()
    assert {name for name, _ in asked} == {"scan", "sscan"}
    assert {count for _, count in asked} == {SCAN_COUNT}
