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

import pytest

from mirage.core.dev.pipe import DevicePipe
from mirage.core.ram.client import RAMState
from mirage.core.ram.fs import rename as rename_module
from mirage.core.ram.fs.rename import rename
from mirage.types import PathSpec
from mirage.vfs.dev.store import DevFiles, DevStore
from mirage.vfs.ram.store import RAMStore
from tests.fixtures.ram_capacity import capped, ram_path, table_bytes


def spec(path: str) -> PathSpec:
    return PathSpec(vfs_path=path.lstrip("/"), virtual=path, directory=path)


def dev_spec(key: str) -> PathSpec:
    return PathSpec(
        vfs_path=key.lstrip("/"),
        virtual="/dev" + key,
        directory="/dev" + key[: key.rindex("/") + 1],
    )


@pytest.fixture
def client():
    store = RAMStore()
    store.files["/a.txt"] = b"hi"
    store.files["/plain"] = b"y"
    store.dirs.add("/dir")
    store.files["/dir/f"] = b"x"
    store.dirs.add("/d")
    return RAMState(store)


@pytest.mark.asyncio
async def test_rename_file(client):
    await rename(client, spec("/a.txt"), spec("/d/b.txt"))
    assert client.store.files["/d/b.txt"] == b"hi"
    assert "/a.txt" not in client.store.files


@pytest.mark.asyncio
async def test_rename_onto_its_own_name_leaves_it_as_it_was(client):
    await rename(client, spec("/a.txt"), spec("/a.txt"))
    await rename(client, spec("/dir"), spec("/dir"))
    assert client.store.files["/a.txt"] == b"hi"
    assert "/dir" in client.store.dirs
    assert client.store.files["/dir/f"] == b"x"


@pytest.mark.asyncio
async def test_rename_dir_moves_children(client):
    await rename(client, spec("/dir"), spec("/d/moved"))
    assert "/d/moved" in client.store.dirs
    assert client.store.files["/d/moved/f"] == b"x"
    assert "/dir/f" not in client.store.files


@pytest.mark.asyncio
async def test_rename_dir_moves_nested_subdirectories(client):
    """The subtree, not just the files under it.

    A synthetic-directory store records each subdirectory as an entry of
    its own; leaving them behind implied a phantom source tree, so the old
    name kept appearing in its parent's listing and then stat as missing.
    The one-level fixture above cannot see this, which is how it survived.
    """
    store = client.store
    store.dirs.add("/dir/sub")
    store.files["/dir/sub/deep"] = b"z"
    store.modified["/dir/sub/deep"] = "T0"
    await rename(client, spec("/dir"), spec("/d/moved"))
    assert "/dir/sub" not in store.dirs
    assert "/d/moved/sub" in store.dirs
    assert store.files["/d/moved/sub/deep"] == b"z"
    assert "/dir/sub/deep" not in store.files
    # mtimes travel with the subtree; GNU mv preserves them.
    assert store.modified["/d/moved/sub/deep"] == "T0"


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
async def test_rename_refuses_what_rename_2_refuses(client, src, dst, code):
    # The store has no kernel to refuse these: it kept a file and a
    # directory under one key, or merged two trees.
    before = (dict(client.store.files), set(client.store.dirs))
    with pytest.raises(OSError) as info:
        await rename(client, spec(src), spec(dst))
    assert info.value.errno == code
    assert (client.store.files, client.store.dirs) == before


@pytest.mark.asyncio
async def test_rename_dir_onto_an_empty_dir_replaces_it(client):
    await rename(client, spec("/dir"), spec("/d"))
    assert client.store.files["/d/f"] == b"x"
    assert "/dir" not in client.store.dirs


@pytest.mark.asyncio
async def test_rename_missing_source(client):
    with pytest.raises(FileNotFoundError):
        await rename(client, spec("/nope"), spec("/d/x"))


@pytest.mark.asyncio
async def test_rename_file_into_missing_parent_is_enoent(client):
    with pytest.raises(FileNotFoundError):
        await rename(client, spec("/a.txt"), spec("/missing/a.txt"))
    assert client.store.files["/a.txt"] == b"hi"
    assert "/missing/a.txt" not in client.store.files


@pytest.mark.asyncio
async def test_rename_dir_into_missing_parent_is_enoent(client):
    with pytest.raises(FileNotFoundError):
        await rename(client, spec("/dir"), spec("/missing/dir"))
    assert "/dir" in client.store.dirs
    assert client.store.files["/dir/f"] == b"x"
    assert "/missing/dir" not in client.store.dirs


@pytest.mark.asyncio
async def test_rename_into_missing_grandparent_is_enoent(client):
    with pytest.raises(FileNotFoundError):
        await rename(client, spec("/a.txt"), spec("/missing/sub/a.txt"))
    assert client.store.files["/a.txt"] == b"hi"


@pytest.mark.asyncio
async def test_rename_under_a_file_is_enotdir(client):
    with pytest.raises(NotADirectoryError):
        await rename(client, spec("/a.txt"), spec("/plain/c.txt"))
    assert client.store.files["/a.txt"] == b"hi"
    assert "/plain/c.txt" not in client.store.files


@pytest.mark.asyncio
async def test_rename_deep_under_a_file_is_enotdir(client):
    with pytest.raises(NotADirectoryError):
        await rename(client, spec("/a.txt"), spec("/plain/sub/c.txt"))
    assert client.store.files["/a.txt"] == b"hi"


@pytest.mark.asyncio
async def test_rename_resolves_dest_before_source(client):
    # rename(2) resolves the destination path first: a bad destination
    # parent outranks a missing source (ENOTDIR, not ENOENT).
    with pytest.raises(NotADirectoryError):
        await rename(client, spec("/nope"), spec("/plain/x"))


@pytest.mark.asyncio
async def test_rename_to_root_child_is_allowed(client):
    await rename(client, spec("/a.txt"), spec("/b.txt"))
    assert client.store.files["/b.txt"] == b"hi"


@pytest.mark.asyncio
@pytest.mark.parametrize("pipe_end", ["source", "destination"])
async def test_rename_at_a_live_descriptor_is_eperm(pipe_end):
    store = DevStore(DevFiles("owner"))
    endpoint = DevicePipe(True)
    path, _ = store.files.allocate_input(endpoint)
    store.files["/plain"] = b"x"
    src, dst = (
        (path[4:], "/moved") if pipe_end == "source" else ("/plain", path[4:])
    )
    with pytest.raises(PermissionError) as caught:
        await rename(RAMState(store), dev_spec(src), dev_spec(dst))
    assert caught.value.errno == errno.EPERM
    assert store.files.pipe_of(path[4:]) is endpoint
    assert store.files["/plain"] == b"x"
    assert "/moved" not in store.files


@pytest.mark.asyncio
async def test_a_capped_rename_onto_a_file_takes_back_the_replaced_bytes():
    client, usage = capped(10, {"/a": b"123", "/b": b"12345"})
    await rename(client, ram_path("/a"), ram_path("/b"))
    assert usage.used == table_bytes(client) == 3


@pytest.mark.asyncio
async def test_a_capped_rename_onto_itself_keeps_the_file_and_its_count():
    client, usage = capped(10, {"/a": b"123"})
    usage.used = 3
    await rename(client, ram_path("/a"), ram_path("/a"))
    assert client.store.files == {"/a": b"123"}
    assert usage.used == table_bytes(client) == 3


@pytest.mark.asyncio
async def test_a_directory_move_takes_back_a_file_another_writer_put_in_its_way(
    monkeypatch,
):
    client, usage = capped(100, {"/a/x": b"123"})
    client.store.dirs.add("/a")
    checked = rename_module.check_rename

    def check_then_fill(store, src_spec, s, dst_spec, d):
        checked(store, src_spec, s, dst_spec, d)
        store.files["/b/x"] = b"12345"

    monkeypatch.setattr(rename_module, "check_rename", check_then_fill)
    await rename(client, ram_path("/a"), ram_path("/b"))
    assert client.store.files == {"/b/x": b"123"}
    assert usage.used == table_bytes(client) == 3


@pytest.mark.asyncio
async def test_a_capped_directory_renamed_onto_itself_keeps_its_count():
    client, usage = capped(100, {"/d/x": b"12345678"})
    client.store.dirs.add("/d")
    usage.used = 8
    await rename(client, ram_path("/d"), ram_path("/d"))
    assert client.store.files == {"/d/x": b"12345678"}
    assert usage.used == table_bytes(client) == 8
