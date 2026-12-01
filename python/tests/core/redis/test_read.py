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

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.read import batch_read, read
from mirage.core.redis.stream import read_stream
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec
from mirage.vfs.redis.store import RedisStore

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


@pytest_asyncio.fixture()
async def accessor(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await s.clear()
    await s.add_dir("/")
    await s.add_dir("/sub")
    await s.set_file("/hello.txt", b"hello world")
    await s.set_file("/sub/nested.txt", b"nested")
    a = RedisAccessor(s)
    yield a
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_read_bytes(accessor):
    result = await read(
        accessor,
        PathSpec(
            vfs_path="hello.txt", virtual="/hello.txt", directory="/hello.txt"
        ),
    )
    assert result == b"hello world"


@pytest.mark.asyncio
async def test_read_bytes_nested(accessor):
    result = await read(
        accessor,
        PathSpec(
            vfs_path="sub/nested.txt",
            virtual="/sub/nested.txt",
            directory="/sub/nested.txt",
        ),
    )
    assert result == b"nested"


@pytest.mark.asyncio
async def test_read_bytes_not_found(accessor):
    with pytest.raises(FileNotFoundError):
        await read(
            accessor,
            PathSpec(
                vfs_path="nope.txt", virtual="/nope.txt", directory="/nope.txt"
            ),
        )


@pytest.mark.asyncio
async def test_read_bytes_empty_file(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}e:")
    await s.clear()
    await s.set_file("/empty", b"")
    a = RedisAccessor(s)
    result = await read(
        a, PathSpec(vfs_path="empty", virtual="/empty", directory="/empty")
    )
    assert result == b""
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_read_bytes_binary_data(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}b:")
    await s.clear()
    data = bytes(range(256))
    await s.set_file("/bin", data)
    a = RedisAccessor(s)
    result = await read(
        a, PathSpec(vfs_path="bin", virtual="/bin", directory="/bin")
    )
    assert result == data
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_read_bytes_normalizes_path(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}n:")
    await s.clear()
    await s.set_file("/file.txt", b"data")
    a = RedisAccessor(s)
    result = await read(
        a,
        PathSpec(
            vfs_path="file.txt", virtual="file.txt", directory="file.txt"
        ),
    )
    assert result == b"data"
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_read_bytes_window_uses_getrange(accessor):
    """A window is sliced by redis, and the bounds are inclusive."""
    spec = PathSpec(
        vfs_path="hello.txt", virtual="/hello.txt", directory="/hello.txt"
    )
    assert await read(accessor, offset=6, size=5, path_spec=spec) == b"world"
    assert (
        await read(accessor, offset=6, size=None, path_spec=spec) == b"world"
    )
    assert await read(accessor, offset=0, size=5, path_spec=spec) == b"hello"


@pytest.mark.asyncio
async def test_read_bytes_window_past_eof_is_empty(accessor):
    spec = PathSpec(
        vfs_path="hello.txt", virtual="/hello.txt", directory="/hello.txt"
    )
    assert await read(accessor, offset=99, size=5, path_spec=spec) == b""


@pytest.mark.asyncio
async def test_read_bytes_zero_length_is_empty_and_preserves_missing(
    redis_prefix,
):
    store = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    try:
        await store.set_file("/data", b"payload")
        await store.set_file("/empty", b"")
        accessor = RedisAccessor(store)
        data = PathSpec(vfs_path="data", virtual="/data", directory="/data")
        empty = PathSpec(
            vfs_path="empty", virtual="/empty", directory="/empty"
        )
        missing = PathSpec(
            vfs_path="missing", virtual="/missing", directory="/missing"
        )
        assert await read(accessor, data, offset=0, size=0) == b""
        assert await read(accessor, data, offset=4, size=0) == b""
        assert await read(accessor, empty, offset=0, size=0) == b""
        assert await read(accessor, empty, offset=4, size=0) == b""
        with pytest.raises(FileNotFoundError):
            await read(accessor, missing, offset=0, size=0)
        with pytest.raises(FileNotFoundError):
            await read(accessor, missing, offset=4, size=0)
    finally:
        await store.clear()
        await store.close()


@pytest.mark.asyncio
async def test_read_bytes_window_on_a_missing_key_still_raises(accessor):
    """GETRANGE answers "" for a missing key, so EXISTS decides absence."""
    with pytest.raises(FileNotFoundError):
        await read(
            accessor,
            PathSpec(
                vfs_path="nope.txt", virtual="/nope.txt", directory="/nope.txt"
            ),
            offset=1,
            size=2,
        )


@pytest.mark.asyncio
async def test_read_bytes_directory_is_eisdir(accessor):
    with pytest.raises(IsADirectoryError):
        await read(accessor, PathSpec.from_str_path("/sub"))


@pytest.mark.asyncio
async def test_a_batch_read_answers_the_files_their_own_reads_would(accessor):
    # A folder and a file gone are left for their own reads to answer;
    # each file read is recorded once, as its own read records it, one
    # named twice too.
    files = [
        PathSpec.from_str_path(p)
        for p in (
            "/hello.txt",
            "/sub",
            "/gone",
            "/sub/nested.txt",
            "/hello.txt",
        )
    ]
    scope = RecordingScope()
    try:
        got = await batch_read(accessor, files, 64)
    finally:
        scope.close()
    assert got == {"/hello.txt": b"hello world", "/sub/nested.txt": b"nested"}
    assert [(r.path, r.bytes, r.complete) for r in scope.records] == [
        ("/hello.txt", 11, True),
        ("/sub/nested.txt", 6, True),
    ]
    assert await batch_read(accessor, files, 64, 11) == {
        "/hello.txt": b"hello world"
    }


@pytest.mark.asyncio
async def test_every_read_finds_a_file_by_its_backend_key(accessor):
    # A spec carries its backend key (vfs_path), which need not be the tail
    # of its virtual path; a batch read, a whole read and a ranged read all
    # find the file at that key, as every TypeScript read does.
    spec = PathSpec.from_str_path("/view/name", vfs_path="sub/nested.txt")
    assert await batch_read(accessor, [spec], 64) == {"/view/name": b"nested"}
    assert [c async for c in read_stream(accessor, spec)] == [b"nested"]
    assert await read(accessor, spec, 1, 3) == b"est"
