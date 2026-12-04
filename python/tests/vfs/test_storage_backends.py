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

from mirage import RAMVFS, DiskVFS, MountMode, Workspace
from mirage.core.hierarchy.probe import rows_of
from mirage.types import PathSpec
from mirage.utils.glob_walk import make_resolve_glob
from mirage.vfs.redis import RedisVFS

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture(params=["ram", "disk", "redis"])
async def storage(request, tmp_path, redis_prefix):
    if request.param == "ram":
        vfs = RAMVFS()
    elif request.param == "disk":
        vfs = DiskVFS(root=str(tmp_path))
    else:
        url = os.environ.get("REDIS_URL")
        if not url:
            pytest.skip("REDIS_URL not set")
        vfs = RedisVFS(url=url, key_prefix=redis_prefix)
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    try:
        yield ws, vfs
    finally:
        try:
            if isinstance(vfs, RedisVFS):
                await vfs._store.clear()
        finally:
            await ws.close()


@pytest.fixture
def workspace(storage):
    return storage[0]


async def test_cat_n_multidigit_alignment(workspace):
    body = b"".join(f"line{i}\n".encode() for i in range(1, 13))
    await workspace.vfs.write("/big.txt", body)
    io = await workspace.shell("cat -n /big.txt")
    assert io.exit_code == 0
    lines = io.stdout.split(b"\n")
    assert lines[0] == b"     1\tline1"
    assert lines[8] == b"     9\tline9"
    assert lines[9] == b"    10\tline10"
    assert lines[11] == b"    12\tline12"


async def test_head_default_n_10(workspace):
    body = b"".join(f"line{i}\n".encode() for i in range(1, 15))
    await workspace.vfs.write("/f.txt", body)
    io = await workspace.shell("head /f.txt")
    assert io.exit_code == 0
    lines = io.stdout.decode().splitlines()
    assert len(lines) == 10
    assert lines[0] == "line1"
    assert lines[9] == "line10"


async def test_tail_default_n_10(workspace):
    body = b"\n".join(f"line{i}".encode() for i in range(1, 21)) + b"\n"
    await workspace.vfs.write("/f.txt", body)
    io = await workspace.shell("tail /f.txt")
    assert io.exit_code == 0
    expected = b"\n".join(f"line{i}".encode() for i in range(11, 21)) + b"\n"
    assert io.stdout == expected


async def test_ls_a_shows_dotfiles(storage):
    workspace, vfs = storage
    if isinstance(vfs, RedisVFS):
        await vfs._store.add_dir("/")
    await workspace.vfs.write("/.hidden", b"h")
    await workspace.vfs.write("/visible.txt", b"v")
    io = await workspace.shell("ls -a /")
    assert io.exit_code == 0
    names = set(io.stdout.decode().strip().split("\n"))
    assert ".hidden" in names
    assert "visible.txt" in names


@pytest.mark.parametrize(
    ("prefix", "names", "glob"),
    [
        ("", ("a.txt", "b.txt", "c.py"), "*.txt"),
        ("/src", ("main.py", "util.py", "data.json"), "*.py"),
    ],
    ids=["root", "subdirectory"],
)
async def test_glob_expands_matches_and_preserves_literal_scopes(
    storage, prefix, names, glob
):
    workspace, vfs = storage
    if isinstance(vfs, RedisVFS):
        await vfs._store.add_dir("/")
    if prefix:
        await workspace.vfs.mkdir(prefix)
    for name in names:
        await workspace.vfs.write(f"{prefix}/{name}", b"content")
    await workspace.vfs.write("/readme.md", b"readme")

    async def raw_readdir(path):
        rows = rows_of(await vfs.readdir(path))
        base = (path.dir if path.pattern else path).virtual.rstrip("/")
        return [f"{base}/{row.name}" for row in rows]

    directory = PathSpec(
        virtual=prefix or "/",
        directory=prefix or "/",
        vfs_path=prefix.strip("/"),
        resolved=False,
    )
    literal = PathSpec.from_str_path("/readme.md" if prefix else "/a.txt")
    pattern = PathSpec(
        virtual=f"{prefix}/{glob}",
        directory=prefix or "/",
        vfs_path=f"{prefix}/{glob}".lstrip("/"),
        pattern=glob,
        resolved=False,
    )
    expected = [f"{prefix}/{name}" for name in names[:2]]
    for readdir in (raw_readdir, workspace.vfs.readdir):
        resolve = make_resolve_glob(readdir)
        assert await resolve([directory]) == [directory]
        (one,) = await resolve([literal])
        assert one.virtual == literal.virtual
        assert one.resolved
        assert (
            sorted(row.virtual for row in await resolve([pattern])) == expected
        )
        first, *matches = await resolve([literal, pattern])
        assert first == literal
        assert sorted(row.virtual for row in matches) == expected
