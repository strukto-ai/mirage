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
import os

import pytest
import pytest_asyncio
from redis.exceptions import ResponseError

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.fs.rename import rename
from mirage.types import PathSpec
from mirage.vfs.redis.store import RedisStore

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


def spec(path: str) -> PathSpec:
    return PathSpec(vfs_path=path.lstrip("/"), virtual=path, directory=path)


async def refuse(*_args: str | bytes) -> None:
    raise ResponseError(
        "OOM command not allowed when used memory > 'maxmemory'."
    )


@pytest_asyncio.fixture()
async def accessor(redis_prefix):
    store = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await store.clear()
    await store.add_dir("/")
    await store.add_dir("/dir")
    await store.add_dir("/d")
    await store.set_file("/a.txt", b"hi")
    await store.set_file("/plain", b"y")
    await store.set_file("/dir/f", b"x")
    yield RedisAccessor(store)
    await store.clear()
    await store.close()


@pytest.mark.asyncio
async def test_rename_file(accessor):
    await rename(accessor, spec("/a.txt"), spec("/d/b.txt"))
    assert await accessor.store.get_file("/d/b.txt") == b"hi"
    assert not await accessor.store.has_file("/a.txt")


@pytest.mark.asyncio
async def test_rename_dir_moves_children(accessor):
    await rename(accessor, spec("/dir"), spec("/d/moved"))
    assert await accessor.store.has_dir("/d/moved")
    assert await accessor.store.get_file("/d/moved/f") == b"x"
    assert not await accessor.store.has_file("/dir/f")


@pytest.mark.asyncio
async def test_rename_dir_moves_nested_subdirectories(accessor):
    """The subtree, not just the files under it.

    A synthetic-directory store records each subdirectory as a member of
    its own set; leaving them behind implied a phantom source tree, so the
    old name kept appearing in its parent's listing and then stat as
    missing. The one-level fixture above cannot see this, which is how it
    survived.
    """
    store = accessor.store
    await store.add_dir("/dir/sub")
    await store.set_file("/dir/sub/deep", b"z")
    await store.set_modified("/dir/sub/deep", "T0")
    await rename(accessor, spec("/dir"), spec("/d/moved"))
    assert not await store.has_dir("/dir/sub")
    assert await store.has_dir("/d/moved/sub")
    assert await store.get_file("/d/moved/sub/deep") == b"z"
    assert not await store.has_file("/dir/sub/deep")
    # mtimes travel with the subtree; GNU mv preserves them.
    assert await store.get_modified("/d/moved/sub/deep") == "T0"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "src, dst, code",
    [
        ("/a.txt", "/d", errno.EISDIR),
        ("/dir", "/plain", errno.ENOTDIR),
        ("/d", "/dir", errno.ENOTEMPTY),
        ("/dir", "/dir/sub", errno.EINVAL),
    ],
)
async def test_rename_refuses_what_rename_2_refuses(accessor, src, dst, code):
    # The store has no kernel to refuse these: it kept a file and a
    # directory under one key, or merged two trees.
    store = accessor.store
    before = (await store.list_files(), await store.list_dirs())
    with pytest.raises(OSError) as info:
        await rename(accessor, spec(src), spec(dst))
    assert info.value.errno == code
    assert (await store.list_files(), await store.list_dirs()) == before


@pytest.mark.asyncio
async def test_rename_dir_onto_an_empty_dir_replaces_it(accessor):
    await rename(accessor, spec("/dir"), spec("/d"))
    assert await accessor.store.get_file("/d/f") == b"x"
    assert not await accessor.store.has_dir("/dir")


@pytest.mark.asyncio
async def test_rename_missing_source(accessor):
    with pytest.raises(FileNotFoundError):
        await rename(accessor, spec("/nope"), spec("/d/x"))


@pytest.mark.asyncio
async def test_rename_file_into_missing_parent_is_enoent(accessor):
    with pytest.raises(FileNotFoundError):
        await rename(accessor, spec("/a.txt"), spec("/missing/a.txt"))
    assert await accessor.store.get_file("/a.txt") == b"hi"
    assert not await accessor.store.has_file("/missing/a.txt")


@pytest.mark.asyncio
async def test_rename_dir_into_missing_parent_is_enoent(accessor):
    with pytest.raises(FileNotFoundError):
        await rename(accessor, spec("/dir"), spec("/missing/dir"))
    assert await accessor.store.has_dir("/dir")
    assert await accessor.store.get_file("/dir/f") == b"x"
    assert not await accessor.store.has_dir("/missing/dir")


@pytest.mark.asyncio
async def test_rename_into_missing_grandparent_is_enoent(accessor):
    with pytest.raises(FileNotFoundError):
        await rename(accessor, spec("/a.txt"), spec("/missing/sub/a.txt"))
    assert await accessor.store.get_file("/a.txt") == b"hi"


@pytest.mark.asyncio
async def test_rename_under_a_file_is_enotdir(accessor):
    with pytest.raises(NotADirectoryError):
        await rename(accessor, spec("/a.txt"), spec("/plain/c.txt"))
    assert await accessor.store.get_file("/a.txt") == b"hi"
    assert not await accessor.store.has_file("/plain/c.txt")


@pytest.mark.asyncio
async def test_rename_deep_under_a_file_is_enotdir(accessor):
    with pytest.raises(NotADirectoryError):
        await rename(accessor, spec("/a.txt"), spec("/plain/sub/c.txt"))
    assert await accessor.store.get_file("/a.txt") == b"hi"


@pytest.mark.asyncio
async def test_rename_resolves_dest_before_source(accessor):
    # rename(2) resolves the destination path first: a bad destination
    # parent outranks a missing source (ENOTDIR, not ENOENT).
    with pytest.raises(NotADirectoryError):
        await rename(accessor, spec("/nope"), spec("/plain/x"))


@pytest.mark.asyncio
async def test_rename_to_root_child_is_allowed(accessor):
    await rename(accessor, spec("/a.txt"), spec("/b.txt"))
    assert await accessor.store.get_file("/b.txt") == b"hi"


@pytest.mark.asyncio
async def test_rename_file_keeps_the_source_when_the_write_is_refused(
    accessor, monkeypatch
):
    # A full Redis refuses SET but still runs DEL, so deleting first lost
    # both names.
    monkeypatch.setattr(accessor.store, "set_file", refuse)
    with pytest.raises(ResponseError):
        await rename(accessor, spec("/a.txt"), spec("/d/b.txt"))
    assert await accessor.store.get_file("/a.txt") == b"hi"


@pytest.mark.asyncio
async def test_rename_dir_keeps_the_source_when_the_write_is_refused(
    accessor, monkeypatch
):
    monkeypatch.setattr(accessor.store, "add_dir", refuse)
    with pytest.raises(ResponseError):
        await rename(accessor, spec("/dir"), spec("/d/moved"))
    assert await accessor.store.has_dir("/dir")
    assert await accessor.store.get_file("/dir/f") == b"x"


@pytest.mark.asyncio
async def test_rename_dir_keeps_the_subtree_when_a_file_write_is_refused(
    accessor, monkeypatch
):
    # The second write is refused, after the first landed: a walk that
    # deleted each file once copied would already have lost the first.
    store = accessor.store
    await store.add_dir("/dir/sub")
    await store.set_file("/dir/sub/deep", b"z")
    real_set_file = store.set_file
    written: list[str] = []

    async def refuse_the_second(path: str, data: bytes) -> None:
        written.append(path)
        if len(written) == 2:
            await refuse()
        await real_set_file(path, data)

    monkeypatch.setattr(store, "set_file", refuse_the_second)
    with pytest.raises(ResponseError):
        await rename(accessor, spec("/dir"), spec("/d/moved"))
    assert await store.has_dir("/dir")
    assert await store.has_dir("/dir/sub")
    assert await store.get_file("/dir/f") == b"x"
    assert await store.get_file("/dir/sub/deep") == b"z"


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/a.txt", "/dir"])
async def test_rename_onto_itself_keeps_it(accessor, path):
    await rename(accessor, spec(path), spec(path))
    assert await accessor.store.get_file("/a.txt") == b"hi"
    assert await accessor.store.get_file("/dir/f") == b"x"
    assert await accessor.store.has_dir("/dir")
