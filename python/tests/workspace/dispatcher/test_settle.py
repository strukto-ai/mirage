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

import pytest

from mirage.cache.index import NULL_INDEX, IndexCacheStore
from mirage.context import (
    reset_caller,
    set_current_session,
)
from mirage.types import (
    MountMode,
    PathSpec,
)
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.dispatched import TAPE, Tape


@pytest.mark.asyncio
async def test_rename_carries_the_nodes_below_a_directory():
    # A rename re-anchors a whole subtree, and the part of it no backend
    # can see has to move with it: the link below the source used to
    # stay at a name the rename had emptied, so the moved directory was
    # missing it and the old name still answered readlink.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s a.txt /ram/d/link")
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/ram/d"),
            dst=PathSpec.from_str_path("/ram/e"),
        )
        assert not ws._namespace.is_link("/ram/d/link")
        assert ws._namespace.readlink("/ram/e/link") == "a.txt"


@pytest.mark.asyncio
async def test_rename_replaces_an_empty_destination():
    # The other half of rename(2): a destination with nothing in it is
    # replaced, and the subtree re-anchors onto the new name.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s a.txt /ram/d/link")
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/ram/d"),
            dst=PathSpec.from_str_path("/ram/e"),
        )
        assert ws._namespace.readlink("/ram/e/link") == "a.txt"
        assert not ws._namespace.is_link("/ram/d/link")


@pytest.mark.asyncio
async def test_a_tree_copy_merges_beside_a_link_at_the_destination():
    # Only a rename asks for an empty destination: a copy merges into
    # the directory and the link already there stays.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e/d && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s gone /ram/e/d/stale")
        assert (await ws.shell("cp -r /ram/d /ram/e")).exit_code == 0
        assert (await ws.shell("cat /ram/e/d/a.txt")).stdout == b"hi\n"
        assert ws._namespace.readlink("/ram/e/d/stale") == "gone"


class TreeCopyRAM(RAMVFS):
    """A RAM store that keeps its listings and copies a tree in one op,
    as OneDrive's server-side copy does."""

    index_ttl = 60
    local = False

    async def dir_copy(self, src: PathSpec, dst: PathSpec) -> None:
        store = self._store
        base = "/" + src.vfs_path.strip("/")
        landing = "/" + dst.vfs_path.strip("/")
        for name in list(store.dirs):
            if name.startswith(base + "/"):
                store.dirs.add(landing + name[len(base) :])
        for name, data in list(store.files.items()):
            if name.startswith(base + "/"):
                store.files[landing + name[len(base) :]] = data


@pytest.mark.asyncio
async def test_a_tree_copy_drops_the_listing_an_empty_directory_joins():
    # The copy wrote no file, so only the directory it made says which
    # listing changed.
    ws = Workspace({"/ram/": TreeCopyRAM()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /ram/s/e /ram/d && echo x > /ram/d/x")
        assert (await ws.shell("ls /ram/d")).stdout == b"x\n"
        await ws.dispatch(
            "dir_copy",
            PathSpec.from_str_path("/ram/s"),
            dst=PathSpec.from_str_path("/ram/d"),
        )
        assert (await ws.shell("ls /ram/d")).stdout == b"e\nx\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_directory_rename_drops_the_listing_cached_below_it(tmp_path):
    # The old name kept answering from its cached children after the
    # move, so a later rename onto that name saw a directory that was no
    # longer there and landed the source inside it.
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "readme.md").write_text("notes\n", encoding="utf-8")
    with Workspace(
        {"/disk/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    ) as ws:
        listed = await ws.shell("ls /disk/docs")
        assert listed.stdout == b"readme.md\n"
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/disk/docs"),
            dst=PathSpec.from_str_path("/disk/moved"),
        )
        gone = await ws.shell("test -d /disk/docs && echo stale || echo gone")
        assert gone.stdout == b"gone\n"
        assert (await ws.shell("ls /disk/docs")).exit_code != 0
        assert (await ws.shell("ls /disk/moved")).stdout == b"readme.md\n"


@pytest.mark.asyncio
async def test_a_rename_carries_the_node_at_the_source(tmp_path):
    # The subtree below the source was re-anchored and the source's own
    # node was not, so the mode a chmod recorded stayed at the emptied
    # name: the landing read as the unclamped file and whatever was
    # created at the old name next inherited the overlay.
    (tmp_path / "a.txt").write_text("one\n", encoding="utf-8")
    with Workspace(
        {"/disk/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    ) as ws:
        assert (await ws.shell("chmod 400 /disk/a.txt")).exit_code == 0
        assert ws.namespace.meta_for("/disk/a.txt").mode == 0o400
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/disk/a.txt"),
            dst=PathSpec.from_str_path("/disk/b.txt"),
        )
        assert ws.namespace.meta_for("/disk/a.txt") is None
        assert ws.namespace.meta_for("/disk/b.txt").mode == 0o400


@pytest.mark.asyncio
async def test_a_rename_replaces_the_node_at_the_landing(tmp_path):
    # rename(2) replaces the destination, so the overlay it carried goes
    # with it rather than staying to shadow what just landed.
    (tmp_path / "a.txt").write_text("one\n", encoding="utf-8")
    (tmp_path / "b.txt").write_text("two\n", encoding="utf-8")
    with Workspace(
        {"/disk/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    ) as ws:
        assert (await ws.shell("chmod 400 /disk/b.txt")).exit_code == 0
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/disk/a.txt"),
            dst=PathSpec.from_str_path("/disk/b.txt"),
        )
        assert ws.namespace.meta_for("/disk/b.txt") is None


@pytest.mark.asyncio
async def test_rmdir_keeps_a_link_created_while_the_backend_removes():
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir /data/d; ln -s nowhere /data/d/old")
        mount = ws.namespace.mount_for("/data/d")
        execute = mount.call

        async def link_arrives(op, *args, **kwargs):
            if op == "rmdir":
                await ws.dispatch(
                    "symlink",
                    PathSpec.from_str_path("/data/d/late"),
                    target="nowhere",
                )
            return await execute(op, *args, **kwargs)

        mount.call = link_arrives
        session = ws.create_session(
            "remover", profile={"paths": {"hide": ["/data/d/old"]}}
        )
        token = set_current_session(session)
        try:
            await ws.vfs.rmdir("/data/d")
        finally:
            reset_caller(token)
        assert not ws.namespace.is_link("/data/d/old")
        assert ws.namespace.readlink("/data/d/late") == "nowhere"


class _LostReply(Tape):
    """A store whose write lands and whose reply then breaks off."""

    async def write(
        self, path: PathSpec, data: bytes, index: IndexCacheStore = NULL_INDEX
    ) -> None:
        self.files[path.vfs_path.strip("/")] = data
        raise ConnectionError("reply lost")


@pytest.mark.asyncio
async def test_a_write_that_raises_still_drops_the_cached_bytes():
    # The store may hold the new bytes though the write raised, so the
    # copy cached before it is not served again.
    tape = _LostReply()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        await ws.dispatch("read", TAPE)
        with pytest.raises(ConnectionError):
            await ws.dispatch("write", TAPE, data=b"new")
        got, _ = await ws.dispatch("read", TAPE)
        assert (got, tape.reads) == (b"new", 2)
