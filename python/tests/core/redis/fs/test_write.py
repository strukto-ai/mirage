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
import errno
import os

import pytest
import pytest_asyncio

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.fs.write import batch_write, write
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec
from mirage.vfs.redis.constants import STAGE_BYTES, STAGE_TTL
from mirage.vfs.redis.store import RedisStore

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


@pytest_asyncio.fixture()
async def accessor(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await s.clear()
    await s.add_dir("/")
    await s.add_dir("/sub")
    a = RedisAccessor(s)
    yield a
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_write_bytes(accessor):
    await write(
        accessor,
        PathSpec(
            vfs_path="hello.txt", virtual="/hello.txt", directory="/hello.txt"
        ),
        b"hello",
    )
    assert await accessor.store.get_file("/hello.txt") == b"hello"
    assert await accessor.store.get_modified("/hello.txt") is not None


@pytest.mark.asyncio
async def test_write_bytes_overwrite(accessor):
    await write(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        b"first",
    )
    await write(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        b"second",
    )
    assert await accessor.store.get_file("/file.txt") == b"second"


@pytest.mark.asyncio
async def test_write_bytes_parent_not_found(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}p:")
    await s.clear()
    await s.add_dir("/")
    a = RedisAccessor(s)
    # The operand is what a GNU stderr line names, so the error carries the
    # virtual path, not the internal "parent does not exist" phrasing.
    with pytest.raises(FileNotFoundError, match="/no/parent/file.txt"):
        await write(
            a,
            PathSpec(
                vfs_path="no/parent/file.txt",
                virtual="/no/parent/file.txt",
                directory="/no/parent/file.txt",
            ),
            b"data",
        )
    assert not await s.has_file("/no/parent/file.txt")
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_write_bytes_under_a_plain_file_is_not_a_directory(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}nd:")
    await s.clear()
    await s.add_dir("/")
    await s.set_file("/plain", b"x")
    a = RedisAccessor(s)
    with pytest.raises(NotADirectoryError):
        await write(
            a,
            PathSpec(
                vfs_path="plain/file.txt",
                virtual="/plain/file.txt",
                directory="/plain/file.txt",
            ),
            b"data",
        )
    assert not await s.has_file("/plain/file.txt")
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_write_bytes_deep_under_a_plain_file_is_not_a_directory(
    redis_prefix,
):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}ndd:")
    await s.clear()
    await s.add_dir("/")
    await s.set_file("/plain", b"x")
    a = RedisAccessor(s)
    with pytest.raises(NotADirectoryError):
        await write(
            a,
            PathSpec(
                vfs_path="plain/sub/file.txt",
                virtual="/plain/sub/file.txt",
                directory="/plain/sub/file.txt",
            ),
            b"data",
        )
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_write_bytes_onto_a_directory_is_a_directory(accessor):
    with pytest.raises(IsADirectoryError):
        await write(accessor, PathSpec.from_str_path("/sub"), b"data")
    assert not await accessor.store.has_file("/sub")
    assert await accessor.store.has_dir("/sub")


@pytest.mark.asyncio
async def test_write_bytes_to_subdir(accessor):
    await write(
        accessor,
        PathSpec(
            vfs_path="sub/file.txt",
            virtual="/sub/file.txt",
            directory="/sub/file.txt",
        ),
        b"nested data",
    )
    assert await accessor.store.get_file("/sub/file.txt") == b"nested data"


@pytest.mark.asyncio
async def test_write_bytes_root_parent(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=f"{redis_prefix}r:")
    await s.clear()
    await s.add_dir("/")
    a = RedisAccessor(s)
    await write(
        a,
        PathSpec(
            vfs_path="root_file.txt",
            virtual="/root_file.txt",
            directory="/root_file.txt",
        ),
        b"root",
    )
    assert await s.get_file("/root_file.txt") == b"root"
    await s.clear()
    await s.close()


@pytest.mark.asyncio
async def test_write_bytes_sets_modified(accessor):
    await write(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        b"data",
    )
    assert await accessor.store.get_modified("/file.txt") is not None


@pytest.mark.asyncio
async def test_write_bytes_modified_uses_z_suffix(accessor):
    await write(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        b"data",
    )
    modified = await accessor.store.get_modified("/file.txt")
    assert modified is not None
    assert modified.endswith("Z")
    assert "+00:00" not in modified


def _spec(name: str) -> PathSpec:
    return PathSpec(vfs_path=name, virtual=f"/{name}", directory=f"/{name}")


async def _quiet(chunks: list[bytes], hold: asyncio.Event):
    for chunk in chunks:
        yield chunk
    await hold.wait()


async def _chunks_of(*chunks: bytes):
    for chunk in chunks:
        yield chunk


async def _settle(read, want: bytes) -> bytes | None:
    for _ in range(100):
        got = await read()
        if got == want:
            return got
        await asyncio.sleep(0.01)
    return await read()


# Each chunk is appended where it lands, so a reader watches a slow
# program's log grow while it runs.
@pytest.mark.asyncio
async def test_a_streamed_write_shows_each_chunk_as_it_arrives(accessor):
    hold = asyncio.Event()
    writing = asyncio.create_task(
        write(accessor, _spec("log"), _quiet([b"a\n", b"b\n"], hold))
    )
    read = lambda: accessor.store.get_file("/log")  # noqa: E731
    assert await _settle(read, b"a\nb\n") == b"a\nb\n"
    hold.set()
    await writing
    assert await accessor.store.get_file("/log") == b"a\nb\n"


# A streamed append lands after what another appender added meanwhile.
@pytest.mark.asyncio
async def test_a_streamed_append_keeps_another_appenders_bytes(accessor):
    await accessor.store.set_file("/log", b"start\n")
    hold = asyncio.Event()
    writing = asyncio.create_task(
        write(accessor, _spec("log"), _quiet([b"mine\n"], hold), append=True)
    )
    read = lambda: accessor.store.get_file("/log")  # noqa: E731
    await _settle(read, b"start\nmine\n")
    await write(accessor, _spec("log"), b"theirs\n", append=True)
    hold.set()
    await writing
    assert await accessor.store.get_file("/log") == b"start\nmine\ntheirs\n"


# An append of bytes is one APPEND, so appends in flight at once all land,
# as two `>>` writers' lines do.
@pytest.mark.asyncio
async def test_racing_appends_of_bytes_all_land(accessor):
    await accessor.store.set_file("/log", b"")
    parts = [f"{i}\n".encode() for i in range(20)]
    await asyncio.gather(
        *(write(accessor, _spec("log"), part, append=True) for part in parts)
    )
    got = await accessor.store.get_file("/log")
    assert sorted(got.splitlines(keepends=True)) == sorted(parts)


# A file another appender creates after the stream found it missing keeps
# that appender's bytes: the stream creates it with APPEND, not a SET.
@pytest.mark.asyncio
async def test_a_streamed_append_keeps_bytes_of_a_racing_create(
    accessor, monkeypatch
):
    store = accessor.store

    async def raced(path: str) -> bool:
        await store.append_file(path, b"theirs\n")
        return False

    monkeypatch.setattr(store, "has_file", raced)
    await write(accessor, _spec("log"), _chunks_of(b"mine\n"), append=True)
    assert await store.get_file("/log") == b"theirs\nmine\n"


# An atomic write shows nothing until it ends whole.
@pytest.mark.asyncio
async def test_an_atomic_streamed_write_lands_at_its_end(accessor):
    await accessor.store.set_file("/f", b"old")
    hold = asyncio.Event()
    writing = asyncio.create_task(
        write(accessor, _spec("f"), _quiet([b"new"], hold), atomic=True)
    )
    await asyncio.sleep(0.05)
    assert await accessor.store.get_file("/f") == b"old"
    hold.set()
    await writing
    assert await accessor.store.get_file("/f") == b"new"


async def _stages(accessor) -> list[str]:
    store = accessor.store
    pattern = f"{store.key_prefix}tmp:*"
    return [k async for k in store._client.scan_iter(pattern)]


# The stream goes to a stage key that expires unless a block keeps it,
# and lands over the file in one step, kept for good.
@pytest.mark.asyncio
async def test_an_atomic_stream_goes_to_a_stage_that_expires(accessor):
    store = accessor.store
    await store.set_file("/f", b"old")
    block = b"n" * STAGE_BYTES
    hold = asyncio.Event()
    writing = asyncio.create_task(
        write(
            accessor,
            _spec("f"),
            _quiet([block[:9], block[9:]], hold),
            atomic=True,
        )
    )
    staged = await _settle(lambda: _stage_bytes(accessor), block)
    assert staged == block
    assert await store.get_file("/f") == b"old"
    [stage] = await _stages(accessor)
    assert 0 < await store._client.ttl(stage) <= STAGE_TTL
    hold.set()
    await writing
    assert await store.get_file("/f") == block
    assert await store._client.ttl(store._fk("/f")) == -1
    assert await store.get_modified("/f") is not None
    assert await _stages(accessor) == []


async def _stage_bytes(accessor) -> bytes | None:
    stages = await _stages(accessor)
    if len(stages) != 1:
        return None
    return await accessor.store._client.get(stages[0])


# A stream that fails leaves the file as it was and its stage gone.
@pytest.mark.asyncio
async def test_a_failed_atomic_stream_drops_its_stage(accessor):
    await accessor.store.set_file("/f", b"old")

    async def failing():
        yield b"new"
        raise OSError(errno.EIO, "the source failed")

    with pytest.raises(OSError, match="the source failed"):
        await write(accessor, _spec("f"), failing(), atomic=True)
    assert await accessor.store.get_file("/f") == b"old"
    assert await _stages(accessor) == []


# A stage that expired before its stream ended fails the write (EIO) and
# changes nothing, its time included, even once a later block made the
# stage again without the bytes before it.
@pytest.mark.asyncio
async def test_an_atomic_stream_whose_stage_expired_fails(accessor):
    store = accessor.store
    await store.set_file("/f", b"old")
    await store.set_modified("/f", "2020-01-01T00:00:00Z")

    async def outlived():
        yield b"n" * STAGE_BYTES
        for stage in await _stages(accessor):
            await store.drop_stage(stage)
        yield b"tail"

    with pytest.raises(OSError) as raised:
        await write(accessor, _spec("f"), outlived(), atomic=True)
    assert raised.value.errno == errno.EIO
    assert await store.get_file("/f") == b"old"
    assert await store.get_modified("/f") == "2020-01-01T00:00:00Z"
    assert await _stages(accessor) == []


# A replacement writes at its own position (SETRANGE): a truncation behind
# its back leaves a hole up to where it writes next.
@pytest.mark.asyncio
async def test_a_streamed_replacement_keeps_its_position(accessor):
    second = asyncio.Event()

    async def source():
        yield b"a\n"
        await second.wait()
        yield b"b\n"

    writing = asyncio.create_task(write(accessor, _spec("f"), source()))
    read = lambda: accessor.store.get_file("/f")  # noqa: E731
    assert await _settle(read, b"a\n") == b"a\n"
    await accessor.store.set_file("/f", b"")
    second.set()
    await writing
    assert await accessor.store.get_file("/f") == b"\0\0b\n"


# An append that brings nothing leaves an existing file as it was, its
# modification time included (`true >> f`), and creates a missing one.
@pytest.mark.asyncio
async def test_an_empty_streamed_append_leaves_the_file_alone(accessor):
    await accessor.store.set_file("/f", b"kept")
    await accessor.store.set_modified("/f", "2020-01-01T00:00:00Z")
    await write(accessor, _spec("f"), _chunks_of(), append=True)
    assert await accessor.store.get_file("/f") == b"kept"
    assert await accessor.store.get_modified("/f") == "2020-01-01T00:00:00Z"
    await write(accessor, _spec("new"), _chunks_of(), append=True)
    assert await accessor.store.get_file("/new") == b""


@pytest.mark.asyncio
async def test_a_batch_write_lands_every_file_in_one_transaction(accessor):
    await write(accessor, PathSpec.from_str_path("/sub/x"), b"old")
    executed: list[bool] = []
    client = accessor.store._client
    pipeline = client.pipeline

    def counting(transaction: bool = True, **kwargs):
        executed.append(transaction)
        return pipeline(transaction=transaction, **kwargs)

    client.pipeline = counting
    scope = RecordingScope()
    try:
        await batch_write(
            accessor,
            [
                (PathSpec.from_str_path("/sub/x"), b"new"),
                (PathSpec.from_str_path("/sub/y"), b"made"),
            ],
        )
    finally:
        scope.close()
        del client.pipeline
    assert executed == [True]
    assert await accessor.store.get_file("/sub/x") == b"new"
    assert await accessor.store.get_file("/sub/y") == b"made"
    assert await accessor.store.get_modified(
        "/sub/x"
    ) == await accessor.store.get_modified("/sub/y")
    assert [(r.path, r.bytes) for r in scope.records] == [
        ("/sub/x", 3),
        ("/sub/y", 4),
    ]


@pytest.mark.asyncio
async def test_a_batch_write_one_file_refuses_writes_none(accessor):
    await write(accessor, PathSpec.from_str_path("/sub/x"), b"kept")
    with pytest.raises(FileNotFoundError):
        await batch_write(
            accessor,
            [
                (PathSpec.from_str_path("/sub/x"), b"lost"),
                (PathSpec.from_str_path("/gone/y"), b"y"),
            ],
        )
    assert await accessor.store.get_file("/sub/x") == b"kept"
    assert await accessor.store.get_file("/gone/y") is None
