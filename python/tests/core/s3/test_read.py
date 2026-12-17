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

from collections.abc import AsyncIterator, Callable, Iterator

import boto3
import pytest
import pytest_asyncio
from moto.server import ThreadedMotoServer

from mirage import Workspace
from mirage.core.generic.constants import LINE_WINDOW
from mirage.errors.fs import MissingPathError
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
        assert isinstance(row, FileRead | MissingPathError)
        rows[row.path.virtual] = row
    return rows


def _specs(*keys: str) -> list[PathSpec]:
    return [PathSpec.from_str_path("/" + key) for key in keys]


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
    assert answered > 0


@pytest.mark.asyncio
async def test_batch_rows_follow_the_hook_contract(s3_mount):
    vfs = s3_mount()
    paths = _specs("a.txt", "b.txt", "sub", "gone", "big.log")
    whole = await _rows(vfs, paths, inline_bytes=1024)
    assert whole["/a.txt"].data == FILES["a.txt"]
    assert whole["/a.txt"].stat.size == len(FILES["a.txt"])
    assert whole["/b.txt"].data == FILES["b.txt"]
    assert isinstance(whole["/gone"], MissingPathError)
    assert "/sub" not in whole
    assert "/big.log" not in whole

    stats = await _rows(vfs, paths, first_lines=0)
    assert stats["/big.log"].data == b""
    assert stats["/big.log"].stat.size == len(BIG)
    assert "/gone" not in stats

    head = await _rows(vfs, paths, first_lines=2)
    assert head["/a.txt"].data == b"a1\na2\n"
    assert head["/big.log"].data == b"line 000000\nline 000001\n"
    tail = await _rows(vfs, paths, last_lines=1)
    assert tail["/b.txt"].data == b"b2"
    assert tail["/big.log"].data == BIG.splitlines(keepends=True)[-1]


@pytest.mark.asyncio
async def test_whole_reads_fetch_only_what_fits_in_order(s3_mount):
    rows = await _rows(
        s3_mount(), _specs("a.txt", "big.log", "b.txt"), inline_bytes=14
    )
    assert sorted(rows) == ["/a.txt", "/b.txt"]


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
