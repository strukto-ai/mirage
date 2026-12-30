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

from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.types import FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.dispatched_ops import CachingRAM, path_of, searched


class _UnsizedRAM(CachingRAM):
    async def stat(self, path):
        row = await super().stat(path)
        return replace(row, size=None)


@pytest.mark.asyncio
async def test_a_stat_with_no_size_takes_the_cached_length():
    # An API mount cannot size a file without fetching it; once a read
    # kept its bytes, every caller of the dispatcher sees their length.
    vfs = _UnsizedRAM()
    vfs._store.dirs.add("/")
    vfs._store.files["/f"] = b"hello\n"
    ws = Workspace({"/api": vfs}, mode=MountMode.WRITE, cache=CacheConfig())
    try:
        assert (await ws.vfs.stat("/api/f")).size is None
        await ws.vfs.read("/api/f")
        assert (await ws.vfs.stat("/api/f")).size == len(b"hello\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_directory_stat_does_not_probe_cached_bytes():
    vfs = _UnsizedRAM()
    vfs._store.dirs.update({"/", "/d"})
    ws = Workspace({"/api": vfs})
    try:
        await ws.cache.set("/api/d", b"not a file")
        get = AsyncMock(wraps=ws.cache.get)
        ws.cache.get = get
        row = await ws.vfs.stat("/api/d")
        assert (row.type, row.size) == (FileType.DIRECTORY, None)
        assert get.call_args_list == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_subtree_read_names_the_links_on_its_own_mount():
    # No backend stores a link, so the walk a subtree read stands in for
    # meets them only here; one below a nested mount is that mount's.
    ws = Workspace(
        {"/base/": RAMVFS(), "/base/inner/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell("echo hi > /base/f.txt")
    await ws.shell("ln -s /base/f.txt /base/kept")
    await ws.shell("ln -s /base/f.txt /base/inner/lnk")
    tree, _ = await ws.dispatch(
        "read_tree", PathSpec.from_str_path("/base"), nofollow=True
    )
    assert sorted(tree) == ["f.txt", "kept"]
    assert tree["kept"].type is FileType.SYMLINK


@pytest.mark.asyncio
async def test_a_subtree_read_answers_a_link_over_what_the_backend_holds():
    # A writer past mirage can put a key where a link stands; a stat of
    # the name answers the link, so the subtree read answers it too.
    ram = RAMVFS()
    ws = Workspace({"/base/": ram}, mode=MountMode.WRITE)
    await ws.shell("echo hi > /base/f.txt")
    await ws.shell("ln -s /base/f.txt /base/d")
    ram._store.dirs.add("/d")
    ram._store.files["/d/x"] = b"x"
    tree, _ = await ws.dispatch(
        "read_tree", PathSpec.from_str_path("/base"), nofollow=True
    )
    row, _ = await ws.dispatch(
        "stat", PathSpec.from_str_path("/base/d"), nofollow=True
    )
    assert sorted(tree) == ["d", "f.txt"]
    assert tree["d"].type is row.type is FileType.SYMLINK


@pytest.mark.asyncio
async def test_a_hide_filters_a_tree_read_instead_of_declining(secret_hidden):
    with Workspace({"/ram/": searched()}) as ws:
        found, _ = await ws.dispatch("read_tree", path_of("/ram/d"))
        assert set(found) == {"a.txt"}


@pytest.mark.asyncio
async def test_a_hide_drops_its_files_from_a_search(secret_hidden):
    with Workspace({"/ram/": searched()}) as ws:
        hits, _ = await ws.dispatch(
            "files_containing",
            path_of("/ram/d"),
            text="a",
            whole_word=False,
            ignore_case=False,
        )
        assert [hit.virtual for hit in hits] == ["/ram/d/a.txt"]
