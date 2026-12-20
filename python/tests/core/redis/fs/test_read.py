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

import logging
import os
from collections.abc import AsyncIterator, Callable

import pytest
import pytest_asyncio

from mirage import Workspace
from mirage.accessor.redis import RedisAccessor
from mirage.core.generic.constants import LINE_WINDOW
from mirage.core.redis.fs.read import batch_read, read, read_many
from mirage.core.redis.fs.stream import read_stream
from mirage.observe.context import RecordingScope
from mirage.types import FileRead, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.redis import RedisVFS
from mirage.vfs.redis.store import RedisStore

REDIS_URL = os.environ.get("REDIS_URL", "")
BIG = b"".join(b"line %06d\n" % i for i in range(LINE_WINDOW // 4))
FILES = {
    "a.txt": b"a1\na2\na3\n",
    "b.txt": b"b1\nb2",
    "empty.txt": b"",
    "sub/x.txt": b"x1\nx2\n",
    "big.log": BIG,
}
OPERANDS = "/d/a.txt /d/sub /d/gone /d/empty.txt /d/b.txt /d/big.log /d/a.txt"
COMMANDS = [
    f"cat {OPERANDS}",
    f"head -n 2 {OPERANDS}",
    f"tail -n 2 {OPERANDS}",
    f"wc -l {OPERANDS}",
    f"stat {OPERANDS}",
    f"ls -l {OPERANDS}",
    "cat /d/a.txt /d/b.txt /d/sub/x.txt",
    "head -n 1 /d/*.txt",
    "tail -n 1 /d/big.log",
]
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


@pytest_asyncio.fixture
async def batch_store(redis_prefix) -> AsyncIterator[RedisStore]:
    store = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await store.clear()
    for folder in ("/", "/sub"):
        await store.add_dir(folder)
    for key, body in FILES.items():
        await store.set_file("/" + key, body)
        await store.set_modified("/" + key, "2026-01-01T00:00:00Z")
    yield store
    await store.clear()
    await store.close()


@pytest.fixture
def redis_mount(batch_store, redis_prefix) -> Callable[[], BaseVFS]:
    return lambda: RedisVFS(url=REDIS_URL, key_prefix=redis_prefix)


async def _shell(build: Callable[[], BaseVFS], command: str) -> tuple:
    ws = Workspace({"/d": build()})
    try:
        result = await ws.shell(command)
        return (
            result.exit_code,
            await result.stdout_str(),
            await result.stderr_str(),
        )
    finally:
        await ws.close()


async def _rows(store: RedisStore, keys: list[str], **options) -> dict:
    options.setdefault("first_lines", None)
    options.setdefault("last_lines", None)
    options.setdefault("inline_bytes", None)
    rows = {}
    async for row in read_many(
        RedisAccessor(store),
        [PathSpec.from_str_path("/" + key) for key in keys],
        **options,
    ):
        assert isinstance(row, FileRead)
        rows[row.path.virtual] = row
    return rows


@pytest.mark.asyncio
@pytest.mark.parametrize("command", COMMANDS)
async def test_batch_reads_print_what_single_reads_print(
    redis_mount, command, monkeypatch
):
    hook = RedisVFS.read_many
    answered = 0

    def counted(self, paths, **options):
        stream = hook(self, paths, **options)
        if stream is None:
            return None

        async def rows():
            nonlocal answered
            async for row in stream:
                answered += 1
                yield row

        return rows()

    monkeypatch.setattr(RedisVFS, "read_many", counted)
    batched = await _shell(redis_mount, command)
    monkeypatch.setattr(RedisVFS, "read_many", BaseVFS.read_many)
    plain = await _shell(redis_mount, command)
    assert batched == plain
    assert answered > 0


@pytest.mark.asyncio
async def test_batch_windows_read_ranges_of_large_values(batch_store):
    keys = ["a.txt", "big.log"]
    head = await _rows(
        batch_store,
        keys,
        first_lines=1,
        inline_bytes=LINE_WINDOW + len(FILES["a.txt"]),
    )
    assert head["/big.log"].data == b"line 000000\n"
    assert head["/a.txt"].data == b"a1\n"
    tail = await _rows(
        batch_store, ["big.log"], last_lines=1, inline_bytes=LINE_WINDOW
    )
    assert tail["/big.log"].data == BIG.splitlines(keepends=True)[-1]


@pytest.mark.asyncio
async def test_batch_windows_leave_out_a_file_changed_since_its_stat(
    batch_store, monkeypatch
):
    edge = b"x" * LINE_WINDOW
    await batch_store.set_file("/edge.log", edge)
    windows = batch_store.get_windows
    replies: list = []

    async def grown(
        paths: list[str], offset: int, size: int, lengths: list[int]
    ) -> list:
        await batch_store.set_file("/edge.log", edge + b"y\n")
        replies.extend(await windows(paths, offset, size, lengths))
        return replies

    monkeypatch.setattr(batch_store, "get_windows", grown)
    tail = await _rows(
        batch_store,
        ["edge.log", "a.txt"],
        last_lines=1,
        inline_bytes=2 * LINE_WINDOW,
    )
    assert "/edge.log" not in tail
    assert tail["/a.txt"].data == b"a3\n"
    assert replies[0] == (LINE_WINDOW + 2, b"")


@pytest.mark.asyncio
@pytest.mark.parametrize("call", ["stat_many", "get_files", "get_windows"])
async def test_batch_leaves_the_files_of_a_failed_call(
    batch_store, monkeypatch, caplog, call
):
    async def refuse(*args, **kwargs):
        raise RuntimeError("redis://user:secret@host refused EVAL")

    monkeypatch.setattr(batch_store, call, refuse)
    options = {"last_lines": 1} if call == "get_windows" else {}
    with caplog.at_level(logging.DEBUG, logger="mirage.core.redis.fs.read"):
        rows = await _rows(batch_store, ["a.txt", "b.txt"], **options)
    assert rows == {}
    assert "batch read leaves 2 files: RuntimeError" in caplog.text
    assert "secret" not in caplog.text


@pytest.mark.asyncio
async def test_batch_reads_only_whole_files_that_fit(batch_store):
    rows = await _rows(
        batch_store, ["a.txt", "big.log", "b.txt"], inline_bytes=14
    )
    assert sorted(rows) == ["/a.txt", "/b.txt"]
    assert rows["/b.txt"].data == FILES["b.txt"]
