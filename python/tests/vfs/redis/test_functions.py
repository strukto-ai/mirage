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

from mirage.cache.index import RAMIndexCacheStore
from mirage.core.redis.client import RedisClient
from mirage.core.redis.fs.mkdir import mkdir
from mirage.types import ContentType, FileType, PathSpec
from mirage.vfs.redis import RedisVFS
from mirage.vfs.redis.store import RedisStore
from tests.fixtures.vfs_io import call_over


def _op(name: str):
    return call_over(RedisVFS, name)


read = _op("read")
readdir = _op("readdir")
stat = _op("stat")
write = _op("write")
create = _op("create")
mkdir_op = _op("mkdir")
unlink = _op("unlink")
rmdir = _op("rmdir")
rename = _op("rename")
append_bytes = _op("append")
truncate = _op("truncate")

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


def _scope(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=(path).strip("/"), virtual=path, directory=path, resolved=True
    )


@pytest_asyncio.fixture()
async def client(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await s.clear()
    await s.add_dir("/")
    await s.add_dir("/sub")
    await s.set_file("/hello.txt", b"hello")
    await s.set_file("/sub/child.txt", b"child")
    a = RedisClient(s)
    yield a
    await s.clear()
    await s.close()


@pytest.fixture
def index():
    return RAMIndexCacheStore(ttl=600)


@pytest.mark.asyncio
async def test_op_read(client, index):
    result = await read(client, _scope("/hello.txt"), index=index)
    assert result == b"hello"


@pytest.mark.asyncio
async def test_op_read_not_found(client, index):
    with pytest.raises(FileNotFoundError):
        await read(client, _scope("/nope.txt"), index=index)


@pytest.mark.asyncio
async def test_op_write(client):
    await write(client, _scope("/new.txt"), data=b"new data")
    assert await client.store.get_file("/new.txt") == b"new data"


@pytest.mark.asyncio
async def test_op_write_and_read(client, index):
    await write(client, _scope("/w.txt"), data=b"written")
    result = await read(client, _scope("/w.txt"), index=index)
    assert result == b"written"


@pytest.mark.asyncio
async def test_op_stat_file(client, index):
    result = await stat(client, _scope("/hello.txt"), index=index)
    assert result.name == "hello.txt"
    assert result.size == 5
    assert result.content == ContentType.TEXT


@pytest.mark.asyncio
async def test_op_stat_directory(client, index):
    result = await stat(client, _scope("/sub"), index=index)
    assert result.type == FileType.DIRECTORY


@pytest.mark.asyncio
async def test_op_readdir(client, index):
    result = await readdir(client, _scope("/"), index=index)
    names = [row.name for row in result]
    assert "hello.txt" in names
    assert "sub" in names


@pytest.mark.asyncio
async def test_op_create(client):
    await create(client, _scope("/created.txt"))
    assert await client.store.get_file("/created.txt") == b""


@pytest.mark.asyncio
async def test_op_mkdir(client):
    await mkdir_op(client, _scope("/newdir"))
    assert await client.store.has_dir("/newdir")


@pytest.mark.asyncio
async def test_op_unlink(client):
    await unlink(client, _scope("/hello.txt"))
    assert not await client.store.has_file("/hello.txt")


@pytest.mark.asyncio
async def test_op_unlink_not_found(client):
    with pytest.raises(FileNotFoundError):
        await unlink(client, _scope("/missing.txt"))


@pytest.mark.asyncio
async def test_op_rmdir(client):
    await mkdir(
        client,
        PathSpec(vfs_path="empty", virtual="/empty", directory="/empty"),
    )
    await rmdir(client, _scope("/empty"))
    assert not await client.store.has_dir("/empty")


@pytest.mark.asyncio
async def test_op_rename(client):
    src = _scope("/hello.txt")
    dst = _scope("/renamed.txt")
    await rename(client, src, dst)
    assert await client.store.has_file("/renamed.txt")
    assert not await client.store.has_file("/hello.txt")


@pytest.mark.asyncio
async def test_op_append(client):
    await append_bytes(client, _scope("/hello.txt"), data=b" world")
    assert await client.store.get_file("/hello.txt") == b"hello world"


@pytest.mark.asyncio
async def test_op_truncate(client):
    await truncate(client, _scope("/hello.txt"), length=3)
    assert await client.store.get_file("/hello.txt") == b"hel"
