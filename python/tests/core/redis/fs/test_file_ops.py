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

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.fs.copy import copy
from mirage.core.redis.fs.exists import exists
from mirage.core.redis.fs.rename import rename
from mirage.core.redis.fs.rm import rm_r
from mirage.core.redis.fs.rmdir import rmdir
from mirage.core.redis.fs.truncate import truncate
from mirage.core.redis.fs.unlink import unlink
from mirage.core.redis.fs.write import write
from mirage.types import PathSpec
from mirage.vfs.redis.store import RedisStore

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


@pytest_asyncio.fixture()
async def accessor(redis_prefix):
    s = RedisStore(url=REDIS_URL, key_prefix=redis_prefix)
    await s.clear()
    await s.add_dir("/")
    await s.add_dir("/dir")
    await s.set_file("/file.txt", b"hello")
    await s.set_file("/dir/child.txt", b"child")
    a = RedisAccessor(s)
    yield a
    await s.clear()
    await s.close()


@pytest_asyncio.fixture()
async def mk_store(redis_prefix):
    stores = []

    async def _make(prefix):
        s = RedisStore(url=REDIS_URL, key_prefix=redis_prefix + prefix)
        await s.clear()
        await s.add_dir("/")
        stores.append(s)
        return RedisAccessor(s)

    yield _make
    for s in stores:
        await s.clear()
        await s.close()


@pytest.mark.asyncio
async def test_copy(accessor):
    await copy(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        PathSpec(
            vfs_path="copy.txt", virtual="/copy.txt", directory="/copy.txt"
        ),
    )
    assert await accessor.store.get_file("/copy.txt") == b"hello"
    assert await accessor.store.get_file("/file.txt") == b"hello"
    assert await accessor.store.get_modified("/copy.txt") is not None


@pytest.mark.asyncio
async def test_copy_not_found(mk_store):
    a = await mk_store("test:fops:cp:")
    with pytest.raises(FileNotFoundError):
        await copy(
            a,
            PathSpec(
                vfs_path="nope.txt", virtual="/nope.txt", directory="/nope.txt"
            ),
            PathSpec(
                vfs_path="dst.txt", virtual="/dst.txt", directory="/dst.txt"
            ),
        )


@pytest.mark.asyncio
async def test_rename_file(accessor):
    await rename(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        PathSpec(
            vfs_path="renamed.txt",
            virtual="/renamed.txt",
            directory="/renamed.txt",
        ),
    )
    assert await accessor.store.has_file("/renamed.txt")
    assert not await accessor.store.has_file("/file.txt")
    assert await accessor.store.get_file("/renamed.txt") == b"hello"


@pytest.mark.asyncio
async def test_directory_operations_match_literal_names(accessor):
    store = accessor.store
    src = PathSpec.from_str_path("/d*")
    dst = PathSpec.from_str_path("/dir2")
    await store.add_dir("/d*")
    await store.set_file("/d*/x", b"x")
    await rename(accessor, src, dst)
    assert await store.has_dir("/dir2")
    assert await store.get_file("/dir2/x") == b"x"
    assert await store.get_file("/dir/child.txt") == b"child"
    assert not await store.has_dir("/d*")
    assert not await store.has_file("/d*/x")
    await store.add_dir("/d*")
    await rmdir(accessor, src)
    await rm_r(accessor, PathSpec.from_str_path("/dir"))
    assert not await store.has_file("/dir/child.txt")
    assert await store.get_file("/dir2/x") == b"x"


@pytest.mark.asyncio
async def test_rename_not_found(mk_store):
    a = await mk_store("test:fops:rn:")
    with pytest.raises(FileNotFoundError):
        await rename(
            a,
            PathSpec(vfs_path="nope", virtual="/nope", directory="/nope"),
            PathSpec(vfs_path="dst", virtual="/dst", directory="/dst"),
        )


@pytest.mark.asyncio
async def test_rm_r_file(accessor):
    await rm_r(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
    )
    assert not await accessor.store.has_file("/file.txt")


@pytest.mark.asyncio
async def test_rm_r_directory(accessor):
    await rm_r(
        accessor, PathSpec(vfs_path="dir", virtual="/dir", directory="/dir")
    )
    assert not await accessor.store.has_dir("/dir")
    assert not await accessor.store.has_file("/dir/child.txt")


@pytest.mark.asyncio
async def test_rmdir_empty(mk_store):
    a = await mk_store("test:fops:rd:")
    await a.store.add_dir("/empty")
    await rmdir(
        a, PathSpec(vfs_path="empty", virtual="/empty", directory="/empty")
    )
    assert not await a.store.has_dir("/empty")


@pytest.mark.asyncio
async def test_rmdir_not_empty(accessor):
    # The condition, not the wording: this raised a bare OSError whose
    # only signal was its message, which `classify` cannot name at all.
    with pytest.raises(OSError) as excinfo:
        await rmdir(
            accessor,
            PathSpec(vfs_path="dir", virtual="/dir", directory="/dir"),
        )
    assert excinfo.value.errno == errno.ENOTEMPTY


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "op, late",
    [
        ("rm_r", "/dir/late.txt"),
        ("rm_r", "/dir/sub/late.txt"),
        ("rename", "/dir/sub/late.txt"),
        ("rmdir", "/dir/late.txt"),
    ],
)
async def test_a_child_written_during_a_directory_op_keeps_its_directories(
    accessor, op, late
):
    # The op lists before it acts, so a key written under /dir meanwhile
    # stays; the directories above it are recorded again and the op is
    # ENOTEMPTY, never success over an orphan.
    store = accessor.store
    await store.set_attrs("/dir", {"mode": "700"})
    if op == "rmdir":
        await store.del_file("/dir/child.txt")
    else:
        await store.add_dir("/dir/sub")
    hook = "remove_dir" if op == "rmdir" else "del_file"
    inner = getattr(store, hook)

    async def racing(key: str) -> None:
        setattr(store, hook, inner)
        await store.set_file(late, b"late")
        await inner(key)

    setattr(store, hook, racing)
    src = PathSpec(vfs_path="dir", virtual="/dir", directory="/dir")
    with pytest.raises(OSError) as excinfo:
        if op == "rename":
            dst = PathSpec(vfs_path="moved", virtual="/moved", directory="/")
            await rename(accessor, src, dst)
        else:
            await (rm_r if op == "rm_r" else rmdir)(accessor, src)
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert await store.get_file(late) == b"late"
    for up in ("/dir", "/dir/sub") if "/sub/" in late else ("/dir",):
        assert await store.has_dir(up)
    assert await store.get_attrs("/dir") == {"mode": "700"}
    if op == "rename":
        assert await store.get_file("/moved/child.txt") == b"child"


@pytest.mark.asyncio
async def test_a_file_that_took_a_removed_directory_name_stays_a_file(
    accessor,
):
    # A late child still makes the removal ENOTEMPTY, but the name a file
    # took since is that file's: no directory goes back beside it.
    store = accessor.store
    inner_del, inner_remove = store.del_file, store.remove_dir

    async def racing_del(key: str) -> None:
        store.del_file = inner_del
        await store.set_file("/dir/late.txt", b"late")
        await inner_del(key)

    async def racing_remove(key: str) -> None:
        await inner_remove(key)
        if key == "/dir":
            store.remove_dir = inner_remove
            await store.set_file("/dir", b"file")

    store.del_file = racing_del
    store.remove_dir = racing_remove
    with pytest.raises(OSError) as excinfo:
        await rm_r(
            accessor,
            PathSpec(vfs_path="dir", virtual="/dir", directory="/dir"),
        )
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert await store.get_file("/dir") == b"file"
    assert not await store.has_dir("/dir")


@pytest.mark.asyncio
async def test_a_directory_made_again_during_a_removal_keeps_its_metadata(
    accessor,
):
    # A removed empty directory made again before the final check is a
    # child the removal left: ENOTEMPTY, and its new attributes stay.
    store = accessor.store
    await store.add_dir("/dir/sub")
    inner = store.remove_dir

    async def racing(key: str) -> None:
        await inner(key)
        if key == "/dir/sub":
            store.remove_dir = inner
            await store.add_dir("/dir/sub")
            await store.set_attrs("/dir/sub", {"mode": "750"})

    store.remove_dir = racing
    with pytest.raises(OSError) as excinfo:
        await rm_r(
            accessor,
            PathSpec(vfs_path="dir", virtual="/dir", directory="/dir"),
        )
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert await store.has_dir("/dir")
    assert await store.get_attrs("/dir/sub") == {"mode": "750"}


@pytest.mark.asyncio
async def test_a_directory_removed_after_the_final_listing_stays_removed(
    accessor,
):
    # The repair rebuilds only the directories a leftover key needs: one
    # another client removed after the final listing stays removed.
    store = accessor.store
    await store.add_dir("/dir/sub")
    inner_remove, inner_list = store.remove_dir, store.list_dirs
    lists = 0

    async def racing_remove(key: str) -> None:
        await inner_remove(key)
        if key == "/dir/sub":
            store.remove_dir = inner_remove
            await store.add_dir("/dir/sub")

    async def racing_list() -> set[str]:
        nonlocal lists
        lists += 1
        dirs = await inner_list()
        if lists == 2:
            store.list_dirs = inner_list
            await inner_remove("/dir/sub")
        return dirs

    store.remove_dir = racing_remove
    store.list_dirs = racing_list
    with pytest.raises(OSError) as excinfo:
        await rm_r(
            accessor,
            PathSpec(vfs_path="dir", virtual="/dir", directory="/dir"),
        )
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert not await store.has_dir("/dir/sub")


@pytest.mark.asyncio
async def test_rmdir_not_found(mk_store):
    a = await mk_store("test:fops:rd2:")
    with pytest.raises(FileNotFoundError):
        await rmdir(
            a, PathSpec(vfs_path="nope", virtual="/nope", directory="/nope")
        )


@pytest.mark.asyncio
async def test_unlink(accessor):
    await unlink(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
    )
    assert not await accessor.store.has_file("/file.txt")


@pytest.mark.asyncio
async def test_unlink_not_found(mk_store):
    a = await mk_store("test:fops:ul:")
    with pytest.raises(FileNotFoundError):
        await unlink(
            a,
            PathSpec(
                vfs_path="nope.txt", virtual="/nope.txt", directory="/nope.txt"
            ),
        )


@pytest.mark.asyncio
async def test_truncate_shorter(accessor):
    await truncate(accessor, PathSpec.from_str_path("/file.txt"), 3)
    assert await accessor.store.get_file("/file.txt") == b"hel"


@pytest.mark.asyncio
async def test_truncate_longer(accessor):
    await truncate(accessor, PathSpec.from_str_path("/file.txt"), 8)
    data = await accessor.store.get_file("/file.txt")
    assert data == b"hello\x00\x00\x00"
    assert len(data) == 8


@pytest.mark.asyncio
async def test_truncate_nonexistent(mk_store):
    a = await mk_store("test:fops:tr:")
    await truncate(a, PathSpec.from_str_path("/new.txt"), 5)
    assert await a.store.get_file("/new.txt") == b"\x00\x00\x00\x00\x00"


@pytest.mark.asyncio
async def test_truncate_to_zero(accessor):
    await truncate(accessor, PathSpec.from_str_path("/file.txt"), 0)
    assert await accessor.store.get_file("/file.txt") == b""


@pytest.mark.asyncio
async def test_append_to_existing(accessor):
    await write(
        accessor,
        PathSpec(
            vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
        ),
        b" world",
        append=True,
    )
    assert await accessor.store.get_file("/file.txt") == b"hello world"


@pytest.mark.asyncio
async def test_append_to_new(mk_store):
    a = await mk_store("test:fops:ap:")
    await write(
        a,
        PathSpec(vfs_path="new.txt", virtual="/new.txt", directory="/new.txt"),
        b"data",
        append=True,
    )
    assert await a.store.get_file("/new.txt") == b"data"


@pytest.mark.asyncio
async def test_append_into_missing_parent_leaves_no_orphan(mk_store):
    # `>>` is not `mkdir -p` either: GNU reports ENOENT on the operand.
    a = await mk_store("test:fops:ap:orphan:")
    with pytest.raises(FileNotFoundError):
        await write(
            a,
            PathSpec(
                vfs_path="missing/new.txt",
                virtual="/missing/new.txt",
                directory="/missing/new.txt",
            ),
            b"data",
            append=True,
        )
    assert not await a.store.has_file("/missing/new.txt")


@pytest.mark.asyncio
async def test_append_under_a_plain_file_is_not_a_directory(mk_store):
    a = await mk_store("test:fops:ap:notdir:")
    await a.store.set_file("/plain", b"x")
    with pytest.raises(NotADirectoryError):
        await write(
            a,
            PathSpec(
                vfs_path="plain/new.txt",
                virtual="/plain/new.txt",
                directory="/plain/new.txt",
            ),
            b"data",
            append=True,
        )
    assert not await a.store.has_file("/plain/new.txt")


@pytest.mark.asyncio
async def test_append_multiple(mk_store):
    a = await mk_store("test:fops:ap2:")
    await write(
        a,
        PathSpec(vfs_path="f.txt", virtual="/f.txt", directory="/f.txt"),
        b"a",
        append=True,
    )
    await write(
        a,
        PathSpec(vfs_path="f.txt", virtual="/f.txt", directory="/f.txt"),
        b"b",
        append=True,
    )
    await write(
        a,
        PathSpec(vfs_path="f.txt", virtual="/f.txt", directory="/f.txt"),
        b"c",
        append=True,
    )
    assert await a.store.get_file("/f.txt") == b"abc"


@pytest.mark.asyncio
async def test_exists_file(accessor):
    assert (
        await exists(
            accessor,
            PathSpec(
                vfs_path="file.txt", virtual="/file.txt", directory="/file.txt"
            ),
        )
        is True
    )


@pytest.mark.asyncio
async def test_exists_dir(accessor):
    assert (
        await exists(
            accessor,
            PathSpec(vfs_path="dir", virtual="/dir", directory="/dir"),
        )
        is True
    )


@pytest.mark.asyncio
async def test_exists_root(accessor):
    assert (
        await exists(
            accessor, PathSpec(vfs_path="", virtual="/", directory="/")
        )
        is True
    )


@pytest.mark.asyncio
async def test_exists_missing(mk_store):
    a = await mk_store("test:fops:ex:")
    assert (
        await exists(
            a, PathSpec(vfs_path="nope", virtual="/nope", directory="/nope")
        )
        is False
    )


@pytest.mark.asyncio
async def test_truncate_no_create_after_deletion(accessor, monkeypatch):
    store = accessor.store
    mutate = store.truncate_file

    async def delete_then_truncate(path, length, modified, no_create=False):
        await store.del_file(path)
        await store.del_modified(path)
        return await mutate(path, length, modified, no_create)

    monkeypatch.setattr(store, "truncate_file", delete_then_truncate)
    await truncate(accessor, PathSpec.from_str_path("/file.txt"), 2, True)
    assert await store.get_file("/file.txt") is None
    assert await store.get_modified("/file.txt") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("length", [0, 2, 8])
async def test_truncate_existing_atomically_resizes(accessor, length):
    await truncate(accessor, PathSpec.from_str_path("/file.txt"), length, True)
    assert await accessor.store.get_file("/file.txt") == b"hello"[
        :length
    ].ljust(length, b"\0")
    assert await accessor.store.get_modified("/file.txt") is not None
