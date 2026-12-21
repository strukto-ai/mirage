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

import errno
import logging
from collections.abc import AsyncIterator, Callable, Iterator
from dataclasses import replace

import boto3
import pytest
import pytest_asyncio
from botocore.exceptions import ClientError
from moto.server import ThreadedMotoServer

from mirage import Workspace
from mirage.cache.file.config import CacheConfig
from mirage.core.generic.constants import LINE_WINDOW
from mirage.core.object_store.driver import ObjectMeta
from mirage.core.s3.client import create_s3_client
from mirage.core.s3.fs import read as read_module
from mirage.errors.fs import StaleReadError
from mirage.observe.context import RecordingScope
from mirage.types import FileRead, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.s3 import S3VFS, S3Config

BUCKET = "batch"
BIG = b"".join(b"line %06d\n" % i for i in range(LINE_WINDOW // 4))
FILES = {
    "a.txt": b"a1\na2\na3\n",
    "b.txt": b"b1\nb2",
    "empty.txt": b"",
    "sub/x.txt": b"x1\nx2\n",
    "mark/": b"",
    "big.log": BIG,
    "long.txt": b"x" * LINE_WINDOW + b"\n",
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
]
BATCHED = ("head", "tail", "stat", "ls")


@pytest.fixture(scope="module")
def moto_endpoint() -> Iterator[str]:
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    server.start()
    host, port = server.get_host_and_port()
    endpoint = f"http://{host}:{port}"
    client = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
        region_name="us-east-1",
    )
    client.create_bucket(Bucket=BUCKET)
    for key, body in FILES.items():
        client.put_object(Bucket=BUCKET, Key=key, Body=body)
    yield endpoint
    server.stop()


@pytest_asyncio.fixture
async def s3_mount(moto_endpoint) -> AsyncIterator[Callable[[], BaseVFS]]:
    built: list[BaseVFS] = []

    def build() -> BaseVFS:
        vfs = S3VFS(
            S3Config(
                bucket=BUCKET,
                region="us-east-1",
                endpoint_url=moto_endpoint,
                path_style=True,
                aws_access_key_id="testing",
                aws_secret_access_key="testing",
            )
        )
        built.append(vfs)
        return vfs

    yield build
    for vfs in built:
        await vfs.close()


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


async def _rows(vfs: BaseVFS, paths: list[PathSpec], **options) -> dict:
    stream = vfs.read_many(paths, **options)
    assert stream is not None
    rows = {}
    async for row in stream:
        assert isinstance(row, FileRead)
        rows[row.path.virtual] = row
    return rows


def _specs(*keys: str) -> list[PathSpec]:
    return [PathSpec.from_str_path("/" + key) for key in keys]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("offset", "size", "expected"),
    [(2, 3, b"\na2"), (7, None, b"3\n"), (99, 2, b"")],
)
async def test_read_slices_a_store_ignoring_range(
    s3_mount, monkeypatch, offset, size, expected
):
    vfs = s3_mount()
    config = vfs.accessor.config
    client = await vfs.accessor.cached_client(lambda: create_s3_client(config))
    get = client.get_object
    path = PathSpec.from_str_path("/d/a.txt")
    with Workspace({"/d": vfs}) as ws:
        if offset < len(FILES["a.txt"]):
            assert await ws.vfs.read(path, offset, size) == expected

        async def whole(**kwargs):
            kwargs.pop("Range")
            return await get(**kwargs)

        monkeypatch.setattr(client, "get_object", whole)
        assert await ws.vfs.read(path, offset, size) == expected


@pytest.mark.asyncio
async def test_ignored_range_stops_and_closes_before_the_suffix(
    s3_mount, monkeypatch
):
    vfs = s3_mount()
    config = vfs.accessor.config
    client = await vfs.accessor.cached_client(lambda: create_s3_client(config))

    class Body:
        closes = 0

        async def iter_chunks(self, size):
            yield b"01"
            yield b"2345"
            pytest.fail("read past the requested window")

        def close(self):
            self.closes += 1

    body = Body()

    async def whole(**kwargs):
        assert kwargs["Range"] == "bytes=1-3"
        return {
            "Body": body,
            "ContentLength": 12,
            "ResponseMetadata": {"HTTPStatusCode": 200},
            "ETag": '"tag"',
            "VersionId": "v3",
        }

    monkeypatch.setattr(client, "get_object", whole)
    scope = RecordingScope()
    try:
        data = await read_module.read(vfs.accessor, _specs("a.txt")[0], 1, 3)
    finally:
        scope.close()
    assert data == b"123"
    assert [(r.bytes, r.fingerprint, r.revision) for r in scope.records] == [
        (6, "tag", "v3")
    ]
    assert body.closes == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("command", COMMANDS)
async def test_batch_reads_print_what_single_reads_print(
    s3_mount, command, monkeypatch
):
    hook = S3VFS.read_many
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

    monkeypatch.setattr(S3VFS, "read_many", counted)
    batched = await _shell(s3_mount, command)
    monkeypatch.setattr(S3VFS, "read_many", BaseVFS.read_many)
    plain = await _shell(s3_mount, command)
    assert batched == plain
    assert (answered > 0) == command.startswith(BATCHED)


@pytest.mark.asyncio
async def test_batch_rows_follow_the_hook_contract(s3_mount):
    vfs = s3_mount()
    paths = _specs("a.txt", "b.txt", "sub", "gone", "big.log")
    assert vfs.read_many(paths, inline_bytes=1024) is None

    stats = await _rows(vfs, paths, first_lines=0)
    assert stats["/big.log"].data == b""
    assert stats["/big.log"].stat.size == len(BIG)
    assert "/gone" not in stats

    head = await _rows(vfs, paths, first_lines=2)
    assert head["/a.txt"].data == b"a1\na2\n"
    assert head["/a.txt"].stat.size == len(FILES["a.txt"])
    assert "/gone" not in head
    assert "/sub" not in head
    assert "/long.txt" not in await _rows(
        vfs, _specs("long.txt"), first_lines=1
    )
    assert head["/big.log"].data == b"line 000000\nline 000001\n"
    tail = await _rows(vfs, paths, last_lines=1)
    assert tail["/b.txt"].data == b"b2"
    assert tail["/big.log"].data == BIG.splitlines(keepends=True)[-1]


@pytest.mark.asyncio
async def test_windows_reserve_their_bytes_before_fetching(s3_mount):
    vfs = s3_mount()
    paths = _specs("a.txt", "b.txt")
    assert await _rows(vfs, paths, last_lines=1, inline_bytes=2) == {}
    tail = await _rows(vfs, paths, last_lines=1, inline_bytes=LINE_WINDOW)
    assert len(tail) == 1


@pytest.mark.asyncio
async def test_batch_leaves_the_root_and_folder_spellings(s3_mount):
    rows = await _rows(
        s3_mount(),
        [
            PathSpec.from_str_path("/"),
            PathSpec(vfs_path="mark/", virtual="/mark/", directory="/mark/"),
        ],
        first_lines=0,
    )
    assert rows == {}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "logged"),
    [
        (
            ClientError({"Error": {"Code": "SlowDown"}}, "HeadObject"),
            "SlowDown",
        ),
        (
            ClientError(
                {"Error": {"Code": "see https://x/?sig=secret"}}, "Get"
            ),
            "ClientError",
        ),
        (TimeoutError("secret"), "TimeoutError"),
    ],
)
async def test_failed_requests_are_left_out_logging_only_a_code(
    s3_mount, monkeypatch, caplog, error, logged
):
    async def refuse(*args, **kwargs):
        raise error

    monkeypatch.setattr(
        read_module, "DRIVER", replace(read_module.DRIVER, head=refuse)
    )
    with caplog.at_level(logging.DEBUG, logger=read_module.__name__):
        rows = await _rows(s3_mount(), _specs("a.txt", "b.txt"), first_lines=0)
    assert rows == {}
    assert logged in caplog.text
    assert "secret" not in caplog.text


@pytest.mark.asyncio
async def test_windows_keep_a_body_sent_whole_only_when_it_fits(
    s3_mount, monkeypatch
):
    vfs = s3_mount()
    config = vfs.accessor.config
    client = await vfs.accessor.cached_client(lambda: create_s3_client(config))
    ranged = client.get_object

    async def whole(**kwargs):
        kwargs.pop("Range")
        return await ranged(**kwargs)

    monkeypatch.setattr(client, "get_object", whole)
    rows = await _rows(vfs, _specs("a.txt", "long.txt"), last_lines=1)
    assert sorted(rows) == ["/a.txt"]
    assert rows["/a.txt"].data == b"a3\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "changed", "code", "expected"),
    [
        ("tail -c 2", False, 0, "de"),
        ("tail -c 2", True, 1, ""),
        ("wc -c", True, 0, "7 /d/sized.txt\n"),
    ],
)
async def test_only_a_version_bound_seek_reuses_the_first_head(
    s3_mount, monkeypatch, command, changed, code, expected
):
    vfs = s3_mount()
    config = vfs.accessor.config
    client = await vfs.accessor.cached_client(lambda: create_s3_client(config))
    key = "sized.txt"
    await client.put_object(Bucket=BUCKET, Key=key, Body=b"abcde")
    head = client.head_object
    probes = 0

    async def probe(**kwargs):
        nonlocal probes
        probes += 1
        row = await head(**kwargs)
        if changed and probes == 1:
            await client.put_object(Bucket=BUCKET, Key=key, Body=b"abcdefg")
        return row

    monkeypatch.setattr(client, "head_object", probe)
    with Workspace({"/d": vfs}) as ws:
        result = await ws.shell(f"{command} /d/{key}")
        assert (result.exit_code, await result.stdout_str()) == (
            code,
            expected,
        )
        if code:
            assert await result.stderr_str() == (
                f"tail: error reading '/d/{key}': Input/output error\n"
            )
        if not changed:
            assert probes == 1


# A window read with the version its reader sized the file by goes out with
# If-Match, so the object replaced since fails the read (EIO), as one
# replaced in the middle of a stream does, and no window of another version
# reaches the reader.
@pytest.mark.asyncio
async def test_a_window_held_to_a_version_fails_once_the_object_is_replaced(
    moto_endpoint, s3_mount
):
    client = boto3.client(
        "s3",
        endpoint_url=moto_endpoint,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
        region_name="us-east-1",
    )
    client.put_object(Bucket=BUCKET, Key="pinned.txt", Body=b"first version\n")
    vfs = s3_mount()
    path = PathSpec.from_str_path("/pinned.txt")
    version = (await vfs.stat(path)).fingerprint
    window = await vfs.read(path, offset=6, size=7, version=version)
    assert window == b"version"
    client.put_object(Bucket=BUCKET, Key="pinned.txt", Body=b"other bytes!\n")
    with pytest.raises(StaleReadError) as raised:
        await vfs.read(path, offset=6, size=7, version=version)
    assert raised.value.errno == errno.EIO


# A cached copy answers a window held to a version only when it is that
# version: once the object is replaced, a window held to the cached copy's
# ETag still reads the copy, and one held to the new ETag reads the store.
@pytest.mark.asyncio
async def test_a_cached_copy_answers_a_window_only_of_its_version(
    moto_endpoint, s3_mount
):
    client = boto3.client(
        "s3",
        endpoint_url=moto_endpoint,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
        region_name="us-east-1",
    )
    client.put_object(Bucket=BUCKET, Key="cached.txt", Body=b"first version\n")
    ws = Workspace({"/d": s3_mount()}, cache=CacheConfig())
    try:
        assert await ws.vfs.read("/d/cached.txt") == b"first version\n"
        held = await ws.cache.get_versioned("/d/cached.txt")
        assert held is not None and held[1] is not None
        client.put_object(
            Bucket=BUCKET, Key="cached.txt", Body=b"other bytes!\n"
        )
        newer = client.head_object(Bucket=BUCKET, Key="cached.txt")
        spec = PathSpec.from_str_path("/d/cached.txt")
        kept, _ = await ws.dispatch(
            "read", spec, offset=6, size=7, version=held[1]
        )
        assert kept == b"version"
        now, _ = await ws.dispatch(
            "read",
            spec,
            offset=6,
            size=7,
            version=newer["ETag"].strip('"'),
        )
        assert now == b"bytes!\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_windows_leave_out_an_object_grown_after_its_range(
    s3_mount, monkeypatch
):
    async def grown(*args, **kwargs) -> ObjectMeta:
        return ObjectMeta(size=5)

    monkeypatch.setattr(
        read_module, "DRIVER", replace(read_module.DRIVER, head=grown)
    )
    assert await _rows(s3_mount(), _specs("empty.txt"), first_lines=1) == {}
