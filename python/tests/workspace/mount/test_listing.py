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
from collections.abc import AsyncIterator
from unittest.mock import patch

import pytest

from mirage.cache.index import IndexConfig
from mirage.cache.index.constants import TREE_WRITE_FOLDERS, TREE_WRITE_ROWS
from mirage.cache.index.ram import ListingCheckStore, RAMIndexCacheStore
from mirage.cache.index.scope import command_scope
from mirage.core.object_store.fs.readdir import walk_key
from mirage.errors.types import WalkDeclinedError
from mirage.types import (
    DirListing,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
    ReadPolicy,
    ReadSpec,
)
from mirage.utils.clock import ManualClock
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.listing import (
    beyond_window,
    entry_at,
    index_key,
    keep_listing,
    keep_tree,
    kept_walk,
    stored_prefix,
    stored_walk,
)


async def _unavailable(paths):
    raise RuntimeError("unavailable")


class Folders(VFS):
    """A store that knows its entries only by id, as Drive does."""

    name = "folders"

    def __init__(self) -> None:
        super().__init__()
        self.nodes: dict[str, dict] = {
            "root": {"name": "", "parent": None, "dir": True, "data": b""}
        }
        self.calls: list[tuple[str, str]] = []
        self._ids = 0

    def add(self, name: str, parent: str = "root", data: bytes | None = None):
        self._ids += 1
        node_id = f"n{self._ids}"
        self.nodes[node_id] = {
            "name": name,
            "parent": parent,
            "dir": data is None,
            "data": data or b"",
        }
        return node_id

    def stat_of(self, node_id: str) -> FileStat:
        node = self.nodes[node_id]
        return FileStat(
            name=node["name"],
            type=FileType.DIRECTORY if node["dir"] else FileType.FILE,
            size=None if node["dir"] else len(node["data"]),
            extra={"id": node_id},
        )

    def _folder(self, path: PathSpec, parent: FileStat | None) -> str:
        if parent is not None:
            return parent.extra["id"]
        if "/" in path.vfs_path.strip("/"):
            raise FileNotFoundError(path.virtual)
        return "root"

    async def readdir(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> list[FileStat]:
        if entry is None and path.vfs_path.strip("/"):
            raise FileNotFoundError(path.virtual)
        folder = "root" if entry is None else entry.extra["id"]
        self.calls.append(("list", folder))
        if folder not in self.nodes:
            raise FileNotFoundError(path.virtual)
        return [
            self.stat_of(node_id)
            for node_id, node in self.nodes.items()
            if node["parent"] == folder
        ]

    async def stat(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> FileStat:
        if not path.vfs_path.strip("/"):
            return FileStat(name="/", type=FileType.DIRECTORY)
        if entry is None or entry.extra["id"] not in self.nodes:
            raise FileNotFoundError(path.virtual)
        self.calls.append(("stat", entry.extra["id"]))
        return self.stat_of(entry.extra["id"])

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
        entry: FileStat | None = None,
    ) -> bytes:
        if entry is None or entry.extra["id"] not in self.nodes:
            raise FileNotFoundError(path.virtual)
        self.calls.append(("read", entry.extra["id"]))
        return self.nodes[entry.extra["id"]]["data"]

    async def write(
        self,
        path: PathSpec,
        data: bytes,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> FileStat:
        if entry is not None:
            self.calls.append(("update", entry.extra["id"]))
            self.nodes[entry.extra["id"]]["data"] = data
            return self.stat_of(entry.extra["id"])
        folder = self._folder(path, parent)
        self.calls.append(("write", folder))
        name = path.vfs_path.strip("/").rsplit("/", 1)[-1]
        return self.stat_of(self.add(name, folder, data))

    async def mkdir(
        self,
        path: PathSpec,
        parents: bool = False,
        parent: FileStat | None = None,
    ) -> FileStat:
        folder = self._folder(path, parent)
        self.calls.append(("mkdir", folder))
        name = path.vfs_path.strip("/").rsplit("/", 1)[-1]
        return self.stat_of(self.add(name, folder))

    async def read_tree(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> dict[str, FileStat] | None:
        root = "root" if entry is None else entry.extra["id"]
        self.calls.append(("tree", root))
        found = {"": self.stat_of(root)}
        pending = [(root, "")]
        while pending:
            folder, base = pending.pop()
            for node_id, node in self.nodes.items():
                if node["parent"] != folder:
                    continue
                relative = f"{base}/{node['name']}" if base else node["name"]
                found[relative] = self.stat_of(node_id)
                if node["dir"]:
                    pending.append((node_id, relative))
        return found

    def walk_tree(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> AsyncIterator[list[tuple[str, FileStat]]]:
        root = "root" if entry is None else entry.extra["id"]
        self.calls.append(("walk", root))
        rows: list[tuple[str, FileStat]] = []
        pending = [(root, "")]
        while pending:
            folder, base = pending.pop()
            for node_id, node in self.nodes.items():
                if node["parent"] != folder:
                    continue
                relative = f"{base}/{node['name']}" if base else node["name"]
                rows.append((relative, self.stat_of(node_id)))
                if node["dir"]:
                    pending.append((node_id, relative))
        return _batches(
            sorted(rows, key=lambda row: walk_key(row[0])),
            [("", self.stat_of(root))],
        )

    async def unlink(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> None:
        if entry is None or entry.extra["id"] not in self.nodes:
            raise FileNotFoundError(path.virtual)
        self.calls.append(("unlink", entry.extra["id"]))
        del self.nodes[entry.extra["id"]]

    async def rename(
        self,
        src: PathSpec,
        dst: PathSpec,
        entry: FileStat | None = None,
        dst_parent: FileStat | None = None,
        dst_entry: FileStat | None = None,
    ) -> FileStat:
        if entry is None:
            raise FileNotFoundError(src.virtual)
        moved = entry.extra["id"]
        self.calls.append(
            (
                "rename",
                f"{moved}>{self._folder(dst, dst_parent)}"
                f"{'' if dst_entry is None else '!' + dst_entry.extra['id']}",
            )
        )
        if dst_entry is not None:
            del self.nodes[dst_entry.extra["id"]]
        node = self.nodes[moved]
        node["parent"] = self._folder(dst, dst_parent)
        node["name"] = dst.vfs_path.strip("/").rsplit("/", 1)[-1]
        return self.stat_of(moved)


def _workspace(store: Folders, clock: ManualClock | None = None) -> Workspace:
    return Workspace(
        {"/f/": (store, MountMode.WRITE)}, mode=MountMode.WRITE, clock=clock
    )


def _at(path: str) -> PathSpec:
    return PathSpec.from_str_path(path)


@pytest.mark.asyncio
async def test_a_listing_answers_the_stats_after_it():
    async with command_scope():
        store = Folders()
        store.add("a.txt", data=b"hi")
        store.add("d")
        ws = _workspace(store)
        listed, _ = await ws.dispatch("readdir", _at("/f"))
        assert sorted(listed) == ["/f/a.txt", "/f/d"]
        row, _ = await ws.dispatch("stat", _at("/f/a.txt"))
        assert (row.name, row.size) == ("a.txt", 2)
        with pytest.raises(FileNotFoundError):
            await ws.dispatch("stat", _at("/f/gone.txt"))
        assert store.calls == [("list", "root")]


@pytest.mark.asyncio
async def test_a_cold_read_lists_its_parent_and_reads_by_id():
    store = Folders()
    d = store.add("d")
    f = store.add("f.txt", d, b"deep")
    ws = _workspace(store)
    data, _ = await ws.dispatch("read", _at("/f/d/f.txt"))
    assert data == b"deep"
    assert store.calls == [("list", "root"), ("list", d), ("read", f)]


@pytest.mark.asyncio
async def test_a_nested_create_hands_each_level_the_one_above():
    async with command_scope():
        store = Folders()
        ws = _workspace(store)
        await ws.dispatch("mkdir", _at("/f/a/b/c"), parents=True)
        by_name = {
            node["name"]: (node_id, node)
            for node_id, node in store.nodes.items()
        }
        assert by_name["a"][1]["parent"] == "root"
        assert by_name["b"][1]["parent"] == by_name["a"][0]
        assert by_name["c"][1]["parent"] == by_name["b"][0]
        assert store.calls == [
            ("list", "root"),
            ("mkdir", "root"),
            ("mkdir", by_name["a"][0]),
            ("mkdir", by_name["b"][0]),
        ]
        await ws.dispatch("write", _at("/f/a/b/c/x.txt"), data=b"x")
        assert store.nodes[f"n{store._ids}"]["parent"] == by_name["c"][0]
        listed, _ = await ws.dispatch("readdir", _at("/f/a/b/c"))
        assert listed == ["/f/a/b/c/x.txt"]
        assert store.calls[-1] == ("write", by_name["c"][0])


@pytest.mark.asyncio
async def test_a_listing_kept_through_a_create_needs_no_second_request():
    async with command_scope():
        store = Folders()
        store.add("old.txt", data=b"o")
        ws = _workspace(store)
        await ws.dispatch("readdir", _at("/f"))
        await ws.dispatch("write", _at("/f/new.txt"), data=b"n")
        listed, _ = await ws.dispatch("readdir", _at("/f"))
        assert sorted(listed) == ["/f/new.txt", "/f/old.txt"]
        assert [call for call in store.calls if call[0] == "list"] == [
            ("list", "root")
        ]


@pytest.mark.asyncio
async def test_a_rename_is_handed_where_it_lands_and_what_it_replaces():
    store = Folders()
    a = store.add("a.txt", data=b"a")
    d = store.add("d")
    b = store.add("b.txt", d, b"b")
    ws = _workspace(store)
    await ws.dispatch("rename", _at("/f/a.txt"), dst=_at("/f/d/b.txt"))
    assert ("rename", f"{a}>{d}!{b}") in store.calls
    assert store.nodes[a]["parent"] == d and b not in store.nodes
    await ws.dispatch("rename", _at("/f/d/b.txt"), dst=_at("/f/c.txt"))
    assert ("rename", f"{a}>root") in store.calls


@pytest.mark.asyncio
async def test_a_stale_entry_is_listed_again_once():
    store = Folders()
    old = store.add("a.txt", data=b"old")
    ws = _workspace(store)
    await ws.dispatch("readdir", _at("/f"))
    del store.nodes[old]
    new = store.add("a.txt", data=b"new")
    data, _ = await ws.dispatch("read", _at("/f/a.txt"))
    assert data == b"new"
    assert store.calls == [("list", "root"), ("list", "root"), ("read", new)]


@pytest.mark.asyncio
async def test_a_subtree_read_is_kept_and_answers_the_walk_after_it():
    store = Folders()
    d = store.add("d")
    sub = store.add("sub", d)
    store.add("f.txt", d, b"f")
    store.add("g.txt", sub, b"gg")
    ws = _workspace(store)
    tree, _ = await ws.dispatch("read_tree", _at("/f/d"))
    assert sorted(tree) == ["f.txt", "sub", "sub/g.txt"]
    assert store.calls == [("list", "root"), ("tree", d)]
    store.calls.clear()
    assert (await ws.dispatch("stat", _at("/f/d")))[0].name == "d"
    assert (await ws.dispatch("stat", _at("/f/d/sub/g.txt")))[0].size == 2
    listed, _ = await ws.dispatch("readdir", _at("/f/d/sub"))
    assert listed == ["/f/d/sub/g.txt"]
    again, _ = await ws.dispatch("read_tree", _at("/f/d"))
    assert sorted(again) == sorted(tree)
    assert store.calls == []


@pytest.mark.asyncio
async def test_one_level_is_the_listing_with_each_childs_stat():
    store = Folders()
    d = store.add("d")
    store.add("sub", d)
    store.add("f.txt", d, b"f")
    ws = _workspace(store)
    level, _ = await ws.dispatch("read_tree", _at("/f/d"), level=True)
    assert {name: row.type for name, row in level.items()} == {
        "sub": FileType.DIRECTORY,
        "f.txt": FileType.FILE,
    }
    assert level["f.txt"].size == 1
    assert store.calls == [("list", "root"), ("list", d)]
    store.calls.clear()
    listed, _ = await ws.dispatch("readdir", _at("/f/d"))
    assert sorted(listed) == ["/f/d/f.txt", "/f/d/sub"]
    assert store.calls == []


@pytest.mark.asyncio
async def test_a_stat_asks_the_backend_once_its_listing_expires():
    store = Folders()
    a = store.add("a.txt", data=b"a")
    clock = ManualClock(start=1000.0)
    ws = _workspace(store, clock)
    await ws.dispatch("readdir", _at("/f"))
    await ws.dispatch("stat", _at("/f/a.txt"))
    assert store.calls == [("list", "root")]
    clock.advance(store.index_ttl + 1)
    await ws.dispatch("stat", _at("/f/a.txt"))
    assert store.calls == [("list", "root"), ("list", "root"), ("stat", a)]


@pytest.mark.asyncio
async def test_a_kept_listing_names_its_seeds_and_leaves_a_view_partial():
    index = RAMIndexCacheStore()
    dirs = [
        FileStat(name="d", type=FileType.DIRECTORY),
        FileStat(name="v.txt", type=FileType.FILE),
    ]
    seeded = DirListing(
        dirs, seeds={"d": [FileStat(name="in.txt", type=FileType.FILE)]}
    )
    assert await keep_listing(index, "/m", seeded) == ["/m/d", "/m/v.txt"]
    assert await index.stored_listing("/m/d") == ["/m/d/in.txt"]
    assert (await index.stored_stat("/m/d/in.txt")).name == "in.txt"
    with pytest.raises(FileNotFoundError):
        await index.stored_stat("/m/nope")
    view = DirListing([dirs[1]], partial=True)
    await keep_listing(index, "/p", view)
    assert await index.stored_listing("/p") is None
    assert (await entry_at(index, "/p/v.txt", None)).name == "v.txt"
    assert await index.stored_stat("/p/other") is None


def test_an_index_key_is_the_virtual_path_and_a_glob_keys_its_directory():
    spec = PathSpec(virtual="/m/a/b", directory="/m/a/", vfs_path="/a/b")
    assert index_key("/m/", spec) == "/m/a/b"
    root = PathSpec(virtual="/m", directory="/", vfs_path="/")
    assert index_key("/m/", root) == "/m"
    glob = PathSpec(
        virtual="/m/a/*.txt",
        directory="/m/a/",
        vfs_path="a/*.txt",
        pattern="*.txt",
    )
    assert index_key("/m/", glob) == "/m/a"


@pytest.mark.asyncio
async def test_a_window_proves_nothing_absent_and_answers_no_glob():
    index = RAMIndexCacheStore()
    day = FileStat(name="d3", type=FileType.DIRECTORY)
    await keep_listing(index, "/w", DirListing([day], window=True))
    assert await index.stored_listing("/w") == ["/w/d3"]
    assert await index.stored_listing("/w", glob=True) is None
    assert await index.stored_stat("/w/d1") is None
    assert await beyond_window(index, "/w/d1")
    assert not await beyond_window(index, "/w/d3")
    assert await index.stored_tree("/w") is None


@pytest.mark.asyncio
async def test_a_tree_read_leaves_a_live_listing_alone():
    # A listing that landed while the tree read ran may be newer than it:
    # the read fills only the folders no live listing holds.
    index = RAMIndexCacheStore(ttl=600)
    new = FileStat(name="new.txt", type=FileType.FILE, size=1)
    await index.set_dir("/m/d", [("new.txt", new)])
    tree = {
        "d": FileStat(name="d", type=FileType.DIRECTORY),
        "d/old.txt": FileStat(name="old.txt", type=FileType.FILE, size=1),
        "e": FileStat(name="e", type=FileType.DIRECTORY),
    }
    await keep_tree(index, "/m", tree)
    assert await index.stored_listing("/m/d") == ["/m/d/new.txt"]
    assert await index.stored_listing("/m") == ["/m/d", "/m/e"]
    assert await index.stored_listing("/m/e") == []


@pytest.mark.asyncio
async def test_a_tree_is_kept_a_page_at_a_time(monkeypatch):
    # Each page is one hold of the mount's lock, so none takes the whole
    # tree, and a folder comes before those in it.
    index = RAMIndexCacheStore()
    pages: list[list[tuple[str, int]]] = []
    refill = index.refill_dirs

    async def refill_dirs(listings, token):
        pages.append([(folder, len(rows)) for folder, rows in listings])
        return await refill(listings, token)

    monkeypatch.setattr(index, "refill_dirs", refill_dirs)
    tree = {}
    for i in range(TREE_WRITE_FOLDERS + 44):
        tree[f"d{i:03}"] = FileStat(name=f"d{i:03}", type=FileType.DIRECTORY)
    for folder, files in (("d298", TREE_WRITE_ROWS + 1), ("d299", 7)):
        for i in range(files):
            row = FileStat(name=f"f{i:04}", type=FileType.FILE, size=i)
            tree[f"{folder}/{row.name}"] = row
    await keep_tree(index, "/m", tree, await index.refill_token())
    assert [len(page) for page in pages] == [TREE_WRITE_FOLDERS, 43, 1, 1]
    assert pages[0][0] == ("/m", TREE_WRITE_FOLDERS + 44)
    assert pages[2:] == [
        [("/m/d298", TREE_WRITE_ROWS + 1)],
        [("/m/d299", 7)],
    ]
    assert await index.stored_tree("/m") == tree


class Days(VFS):
    """A channel whose listing is a window of recent days, as Slack's is:
    a day outside it is still there when its channel is."""

    name = "days"

    def __init__(self) -> None:
        super().__init__()
        self.calls: list[str] = []

    async def readdir(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> list[FileStat] | DirListing:
        key = path.vfs_path.strip("/")
        self.calls.append(f"list {key}")
        if not key:
            return [FileStat(name="chan", type=FileType.DIRECTORY)]
        if key == "chan" and path.pattern is not None:
            return DirListing(
                [
                    FileStat(name="d1", type=FileType.DIRECTORY),
                    FileStat(name="d3", type=FileType.DIRECTORY),
                ],
                window=True,
            )
        if key == "chan":
            return DirListing(
                [FileStat(name="d3", type=FileType.DIRECTORY)], window=True
            )
        raise FileNotFoundError(path.virtual)

    async def stat(
        self,
        path: PathSpec,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> FileStat:
        key = path.vfs_path.strip("/")
        self.calls.append(f"stat {key}")
        if not key:
            return FileStat(name="/", type=FileType.DIRECTORY)
        if entry is not None:
            return entry
        name = key.rsplit("/", 1)[-1]
        if parent is not None and name.startswith("d"):
            return FileStat(name=name, type=FileType.DIRECTORY)
        raise FileNotFoundError(path.virtual)


@pytest.mark.asyncio
async def test_a_name_beyond_a_window_is_the_backends_to_answer():
    store = Days()
    ws = Workspace({"/w/": (store, MountMode.READ)})
    try:
        await ws.dispatch("readdir", _at("/w/chan"))
        store.calls.clear()
        day, _ = await ws.dispatch("stat", _at("/w/chan/d1"))
        assert day.type is FileType.DIRECTORY
        # The window does not name d1, so the backend answers it, handed
        # the channel its listing names: no listing is asked again.
        assert store.calls and all(c == "stat chan/d1" for c in store.calls)
        with pytest.raises(FileNotFoundError):
            await ws.dispatch("stat", _at("/w/chan/x1"))
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_glob_past_a_window_asks_the_backend():
    store = Days()
    ws = Workspace({"/w/": (store, MountMode.READ)})
    try:
        await ws.dispatch("readdir", _at("/w/chan"))
        r = await ws.shell("echo /w/chan/d*")
        assert await r.stdout_str() == "/w/chan/d1 /w/chan/d3\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_commands_glob_past_a_window_asks_the_backend():
    # A command's own glob lists through the dispatcher, the pattern riding
    # along.
    store = Days()
    ws = Workspace({"/w/": (store, MountMode.READ)})
    try:
        await ws.dispatch("readdir", _at("/w/chan"))
        r = await ws.shell("ls -d /w/chan/d1*")
        assert await r.stdout_str() == "/w/chan/d1\n"
        # A word that matched nothing stays as typed and names no directory.
        r = await ws.shell("test -e /w/chan/x*; echo $?")
        assert await r.stdout_str() == "1\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_lookup_a_check_cleared_midway_looks_again():
    # A fresh check clears the index without the lookup's lock: the
    # parent's listing lands, then is gone before its row is read.
    store = Days()
    ws = Workspace({"/w/": (store, MountMode.READ)})
    try:
        index = ws.mount("/w").index_store
        listed = index.refill_dir
        cleared: list[str] = []

        async def set_then_clear(key, *args, **kwargs):
            gone = await listed(key, *args, **kwargs)
            if key == "/w" and not cleared:
                cleared.append(key)
                await index.clear()
            return gone

        with patch.object(index, "refill_dir", set_then_clear):
            row, _ = await ws.dispatch("stat", _at("/w/chan"))
        assert row.type is FileType.DIRECTORY
        assert cleared == ["/w"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_root_stat_lists_nothing_outside_the_mount():
    store = Days()
    ws = Workspace({"/m/w/": (store, MountMode.READ)})
    try:
        root, _ = await ws.dispatch("stat", _at("/m/w"))
        assert root.type is FileType.DIRECTORY
        # The root holds itself, so the parent a stat is handed asks no
        # listing.
        assert store.calls == ["stat "]
    finally:
        await ws.close()


class Keys(VFS):
    """A store addressed by path, as Dropbox is: its stat asks by path."""

    name = "keys"
    sizes_always_known = True
    sole_writer = True
    listing_stat_version = 0

    def __init__(self, files: dict[str, bytes]) -> None:
        super().__init__()
        self.files = files
        self.calls: list[tuple[str, str]] = []

    async def readdir(self, path: PathSpec) -> list[FileStat] | DirListing:
        self.calls.append(("list", path.vfs_path.strip("/")))
        return [
            FileStat(name=name, type=FileType.FILE, size=len(data))
            for name, data in sorted(self.files.items())
        ]

    async def stat(self, path: PathSpec) -> FileStat:
        key = path.vfs_path.strip("/")
        if not key:
            return FileStat(name="/", type=FileType.DIRECTORY)
        self.calls.append(("stat", key))
        if key not in self.files:
            raise FileNotFoundError(path.virtual)
        return FileStat(
            name=key, type=FileType.FILE, size=len(self.files[key])
        )

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
        entry: FileStat | None = None,
    ) -> bytes:
        if entry is None:
            raise FileNotFoundError(path.virtual)
        key = path.vfs_path.strip("/")
        self.calls.append(("read", key))
        return self.files[key]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "rg --sort path --files --max-filesize 2 /k",
        "find /k -maxdepth 1 -type f -size 2c",
    ],
)
async def test_zero_ttl_reuses_visible_rows_only_for_the_current_walk(command):
    keys = Keys({"a": b"aa", "b": b"bbb", "private": b"xx"})
    ws = Workspace({"/k": keys}, index=IndexConfig(ttl=0))
    try:
        ws.create_session(
            "viewer", profile={"paths": {"hide": ["/k/private"]}}
        )
        first = await ws.shell(command, session_id="viewer")
        assert (first.exit_code, await first.stdout_str()) == (0, "/k/a\n")
        assert keys.calls == [("list", "")]

        keys.files.update(a=b"aaa", b=b"bb")
        keys.calls.clear()
        second = await ws.shell(command, session_id="viewer")
        assert (second.exit_code, await second.stdout_str()) == (0, "/k/b\n")
        assert keys.calls == [("list", "")]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["partial", "window", "unsized", "retired"])
async def test_zero_ttl_walk_checks_unreliable_rows_by_path(kind):
    keys = Keys({"f": b"aa"})
    ws = Workspace({"/k": keys}, index=IndexConfig(ttl=0))

    listings = 0

    async def listed(path: PathSpec) -> DirListing:
        nonlocal listings
        listings += 1
        if kind == "retired":
            await ws.mount("/k").index_store.invalidate_missing(["/k/new"])
        row = FileStat(
            name="f", type=FileType.FILE, size=None if kind == "unsized" else 2
        )
        return DirListing(
            [row], partial=kind == "partial", window=kind == "window"
        )

    keys.readdir = listed
    try:
        result = await ws.shell("find /k -maxdepth 1 -type f -size 2c")
        assert (result.exit_code, await result.stdout_str()) == (0, "/k/f\n")
        assert keys.calls == [("stat", "f")]
        assert listings == (2 if kind == "retired" else 1)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["", ".", "..", "d/f", "f"])
async def test_zero_ttl_requires_distinct_direct_children(name):
    keys = Keys({"f": b"aa"})
    original = keys.readdir

    async def listed(path: PathSpec) -> list[FileStat]:
        rows = await original(path)
        assert isinstance(rows, list)
        return [*rows, FileStat(name=name, type=FileType.FILE, size=3)]

    keys.readdir = listed
    ws = Workspace({"/k": keys}, index=IndexConfig(ttl=0))
    try:
        level, _ = await ws.dispatch("read_tree", _at("/k"), level=True)
        assert level is None
        assert keys.calls == [("list", "")]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("during", [False, True])
async def test_zero_ttl_declines_a_level_shadowed_by_a_nested_mount(during):
    keys = Keys({"f": b"aa"})
    ws = Workspace({"/k": keys}, index=IndexConfig(ttl=0))
    try:
        if during:
            original = keys.readdir

            async def listed(path: PathSpec) -> list[FileStat] | DirListing:
                rows = await original(path)
                ws.add_mount("/k/f", RAMVFS())
                return rows

            keys.readdir = listed
        else:
            ws.add_mount("/k/f", RAMVFS())

        level, _ = await ws.dispatch("read_tree", _at("/k"), level=True)
        assert level is None
        assert keys.calls == ([("list", "")] if during else [])
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_zero_ttl_declines_the_level_before_listing_a_pinned_revision():
    keys = Keys({"f": b"aa"})
    ws = Workspace({"/k": keys}, index=IndexConfig(ttl=0))
    try:
        ws.mount("/k").revisions["/k/f"] = "r1"
        level, _ = await ws.dispatch("read_tree", _at("/k"), level=True)
        assert level is None
        assert keys.calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_fresh_reads_decline_the_one_level_shortcut():
    keys = Keys({"f": b"aa"})
    ws = Workspace({"/k": keys}, read=ReadSpec(policy=ReadPolicy.FRESH))
    try:
        level, _ = await ws.dispatch("read_tree", _at("/k"), level=True)
        assert level is None
        assert keys.calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_name_an_earlier_listing_leaves_out_is_asked_by_path():
    keys = Keys({"f": b"1\n"})
    ws = Workspace({"/k": keys})
    try:
        await (await ws.shell("ls /k")).stdout_str()
        keys.files["new"] = b"2\n"
        keys.calls.clear()
        r = await ws.shell("cat /k/new")
        out = await r.stdout_str()
    finally:
        await ws.close()
    assert (r.exit_code, out) == (0, "2\n")
    assert ("stat", "new") in keys.calls and ("read", "new") in keys.calls
    assert ("list", "") not in keys.calls


@pytest.mark.asyncio
async def test_a_listing_the_command_fetched_proves_a_name_absent():
    keys = Keys({"f": b"1\n"})
    ws = Workspace({"/k": keys})
    try:
        r = await ws.shell("cat /k/f* /k/missing")
        await r.stderr_str()
    finally:
        await ws.close()
    assert r.exit_code == 1
    assert ("stat", "missing") not in keys.calls


@pytest.mark.asyncio
async def test_a_miss_outside_a_command_asks_by_path():
    keys = Keys({"f": b"1\n"})
    ws = Workspace({"/k": keys})
    try:
        await (await ws.shell("ls /k")).stdout_str()
        keys.files["new"] = b"2\n"
        found = await ws.vfs.stat("/k/new")
    finally:
        await ws.close()
    assert found.name == "new"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cat", "stat", "read"])
async def test_a_point_observation_expires_a_contradictory_listing(operation):
    keys = Keys({"f": b"1\n"})
    ws = Workspace({"/k": keys})
    try:
        await ws.vfs.readdir("/k")
        keys.files["new"] = b"2\n"
        keys.calls.clear()
        if operation == "cat":
            result = await ws.shell("cat /k/new; ls /k")
            assert await result.stdout_str() == "2\nf\nnew\n"
            assert result.exit_code == 0
        else:
            if operation == "stat":
                assert (await ws.vfs.stat("/k/new")).name == "new"
            else:
                assert await ws.vfs.read("/k/new") == b"2\n"
            assert ("list", "") not in keys.calls
            assert await ws.vfs.readdir("/k") == ["/k/f", "/k/new"]
        assert keys.calls.count(("list", "")) == 1
        await ws.vfs.readdir("/k")
        assert keys.calls.count(("list", "")) == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("partial", [False, True])
async def test_a_late_listing_cannot_restore_absence_after_a_point_stat(
    partial,
):
    keys = Keys({"f": b"1\n"})
    ws = Workspace({"/k": keys})
    if partial:
        await ws.mount("/k").index_store.set_partial_dir(
            "/k", [("f", FileStat(name="f", type=FileType.FILE))]
        )
    entered, release = asyncio.Event(), asyncio.Event()
    original = keys.readdir

    async def delayed(path):
        rows = await original(path)
        if not entered.is_set():
            entered.set()
            await release.wait()
        return rows

    keys.readdir = delayed
    listing = asyncio.create_task(ws.vfs.readdir("/k"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        keys.files["new"] = b"2\n"
        assert (await ws.vfs.stat("/k/new")).name == "new"
        release.set()
        await listing
        assert await ws.vfs.readdir("/k") == ["/k/f", "/k/new"]
    finally:
        release.set()
        await listing
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["/", "/data", "/nested/data"])
async def test_a_point_read_repairs_a_deep_ancestor_without_cached_intermediates(
    prefix,
):
    ram = RAMVFS()
    ram.client.store.files["/keep"] = b"keep"
    ws = Workspace({prefix: ram})
    base = prefix.rstrip("/")
    try:
        await ws.vfs.readdir(prefix)
        ram.client.store.files["/a/b/new"] = b"new"
        assert await ws.vfs.read(base + "/a/b/new") == b"new"
        names = await ws.vfs.readdir(prefix)
        assert base + "/a" in names
        assert base + "/keep" in names
    finally:
        await ws.close()


class Pulls(VFS):
    def __init__(self, fail=False, empty=False):
        super().__init__()
        self.files = {"f": b"old"}
        self.fail = fail
        self.empty = empty
        self.tail = False
        self.closed = False

    async def readdir(self, path):
        return [
            FileStat(name=name, type=FileType.FILE, size=len(data))
            for name, data in sorted(self.files.items())
        ]

    async def read(self, path):
        try:
            if self.fail:
                raise RuntimeError("read failed")
            if not self.empty:
                yield b"n"
                self.tail = True
                raise AssertionError("consumer pulled the tail")
        finally:
            self.closed = True


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["prefix", "empty", "failure"])
async def test_stream_point_observation_does_not_drain_the_source(kind):
    store = Pulls(fail=kind == "failure", empty=kind == "empty")
    ws = Workspace({"/k": store})
    try:
        await ws.vfs.readdir("/k")
        store.files["new"] = b"new"
        if kind == "failure":
            with pytest.raises(RuntimeError, match="read failed"):
                await ws.vfs.read("/k/new", stream=True)
            assert (
                await ws.mount("/k").index_store.list_dir("/k")
            ).entries == ["/k/f"]
        else:
            stream = await ws.vfs.read("/k/new", stream=True)
            if kind == "prefix":
                assert await anext(stream) == b"n"
            else:
                assert [chunk async for chunk in stream] == []
            await stream.aclose()
            assert await ws.vfs.readdir("/k") == ["/k/f", "/k/new"]
        assert not store.tail
        assert store.closed
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rejected_warm_still_resolves_a_backend_id():
    folders = Folders()
    folders.add("found", data=b"present")
    ws = Workspace({"/f": folders})
    index = ws.mount("/f").index_store
    await index.set_partial_dir("/f", [])
    original = folders.readdir

    async def retire_refill(path, entry=None):
        rows = await original(path, entry)
        await index.invalidate_missing(["/f/new"])
        return rows

    folders.readdir = retire_refill
    try:
        assert (await ws.vfs.stat("/f/found")).name == "found"
        assert (await index.list_dir("/f")).partial_entries == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_rejected_complete_listing_answers_a_miss_without_relisting():
    folders = Folders()
    folders.add("found", data=b"present")
    ws = Workspace({"/f": folders})
    index = ws.mount("/f").index_store
    original = folders.readdir

    async def retire_refill(path, entry=None):
        rows = await original(path, entry)
        await index.invalidate_missing(["/f/new"])
        return rows

    folders.readdir = retire_refill
    try:
        with pytest.raises(FileNotFoundError):
            await ws.vfs.stat("/f/missing")
        assert folders.calls.count(("list", "root")) == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["scratch", "retired", "live"])
async def test_only_a_current_direct_stat_can_note_a_probe(kind):
    keys = Keys({"new": b"present"})
    ws = Workspace({"/k": keys})
    mount = ws.mount("/k")
    manager = mount.cache_manager
    original = keys.stat

    async def stat(path):
        row = await original(path)
        if kind != "live":
            manager.retire()
        return row

    keys.stat = stat
    index = ListingCheckStore() if kind == "scratch" else mount.index
    try:
        async with command_scope():
            await mount.call("stat", "/k/new", index=index)
            found = manager.probed_stat(PathSpec.from_str_path("/k/new"))
            assert (found is not None) is (kind == "live")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_retired_beyond_stat_does_not_note_a_probe():
    keys = Keys({"new": b"present"})
    ws = Workspace({"/k": keys})
    mount = ws.mount("/k")
    await mount.index_store.set_dir("/k", [])
    manager = mount.cache_manager
    original = keys.stat

    async def stat(path):
        row = await original(path)
        manager.retire()
        return row

    keys.stat = stat
    try:
        async with command_scope():
            assert await ws.vfs.read("/k/new") == b"present"
            assert (
                manager.probed_stat(PathSpec.from_str_path("/k/new")) is None
            )
    finally:
        await ws.close()


class CachedKeys(Keys):
    caches_reads = True


@pytest.mark.asyncio
async def test_recovery_removes_bytes_of_a_file_the_peer_deleted(monkeypatch):
    keys = CachedKeys({"old": b"deleted bytes"})
    ws = Workspace({"/k": keys})
    try:
        await ws.vfs.readdir("/k")
        assert await ws.vfs.read("/k/old") == b"deleted bytes"
        del keys.files["old"]
        keys.files["new"] = b"new"

        with monkeypatch.context() as patcher:
            patcher.setattr(
                ws.mount("/k").index_store, "invalidate_missing", _unavailable
            )
            assert (await ws.vfs.stat("/k/new")).name == "new"
        assert await ws.vfs.readdir("/k") == ["/k/new"]
        with pytest.raises(FileNotFoundError):
            await ws.vfs.read("/k/old")
    finally:
        await ws.close()


async def _batches(
    *batches: list[tuple[str, FileStat]],
) -> AsyncIterator[list[tuple[str, FileStat]]]:
    for batch in batches:
        yield batch


_WALKED = [
    ("d", FileStat(name="d", type=FileType.DIRECTORY)),
    ("d/a.txt", FileStat(name="a.txt", type=FileType.FILE, size=1)),
    ("e.txt", FileStat(name="e.txt", type=FileType.FILE, size=2)),
]


@pytest.mark.asyncio
async def test_cached_prefix_stops_before_unproven_siblings():
    index = RAMIndexCacheStore()
    await index.set_dir("/m", [_WALKED[0], _WALKED[2]])
    await index.set_dir("/m/d", [("a.txt", _WALKED[1][1]), _WALKED[2]])
    for limit, count in ((2, 1), (3, 2), (5, 4)):
        walk = stored_prefix(index, "/m", limit)
        rows = await anext(walk)
        assert [rel for rel, _ in rows] == [
            "d",
            "d/a.txt",
            "d/e.txt",
            "e.txt",
        ][:count]
        with pytest.raises(WalkDeclinedError):
            await anext(walk)


@pytest.mark.asyncio
async def test_a_cached_walk_comes_in_bounded_batches():
    tree = {"d": FileStat(name="d", type=FileType.DIRECTORY)}
    for i in range(4200):
        name = str(i)
        tree[f"d/{name}"] = FileStat(name=name, type=FileType.FILE)
    rows = 0
    async for batch in stored_walk(tree):
        assert len(batch) <= 4096
        rows += len(batch)
    assert rows == 4202
    assert [rel for rel, _ in batch] == [""]


@pytest.mark.asyncio
async def test_a_walk_read_to_its_end_is_kept_and_answers_the_next():
    index = RAMIndexCacheStore(ttl=600)
    own = ("", FileStat(name="m", type=FileType.DIRECTORY))
    handed = [
        row
        async for batch in kept_walk(
            index, "/m", _batches(_WALKED[:1], _WALKED[1:], [own])
        )
        for row in batch
    ]
    assert handed == [*_WALKED, own]
    assert await index.stored_listing("/m") == ["/m/d", "/m/e.txt"]
    assert await index.stored_listing("/m/d") == ["/m/d/a.txt"]
    kept = await index.stored_tree("/m")
    assert kept is not None
    again = [row async for batch in stored_walk(kept) for row in batch]
    assert [rel for rel, _ in again] == ["d", "d/a.txt", "e.txt", ""]
    assert [batch async for batch in stored_walk({})] == [
        [("", FileStat(name="", type=FileType.DIRECTORY))]
    ]


@pytest.mark.asyncio
async def test_streamed_cache_only_commits_complete_sibling_lists() -> None:
    index = RAMIndexCacheStore(ttl=600)
    own = ("", FileStat(name="m", type=FileType.DIRECTORY))
    newer = FileStat(name="a.txt", type=FileType.FILE, size=3)
    empty = ("empty", FileStat(name="empty", type=FileType.DIRECTORY))
    stream = kept_walk(
        index, "/m", _batches(_WALKED[:2], [("d/a.txt", newer), empty], [own])
    )
    assert await anext(stream) == _WALKED[:2]
    assert await index.stored_listing("/m/d") is None
    assert [batch async for batch in stream][-1] == [own]
    assert await index.stored_listing("/m/d") == ["/m/d/a.txt"]
    assert await index.stored_stat("/m/d/a.txt") == newer
    assert await index.stored_listing("/m/empty") == []


@pytest.mark.asyncio
async def test_a_walk_left_early_or_not_vouched_for_keeps_nothing():
    index = RAMIndexCacheStore(ttl=600)
    walk = kept_walk(index, "/m", _batches(_WALKED[:1], _WALKED[1:]))
    assert await anext(walk) == _WALKED[:1]
    await walk.aclose()
    assert await index.stored_listing("/m") is None
    unsized = [("f.txt", FileStat(name="f.txt", type=FileType.FILE))]
    assert [b async for b in kept_walk(index, "/m", _batches(unsized))] == [
        unsized
    ]
    assert await index.stored_listing("/m") is None


@pytest.mark.asyncio
async def test_a_streamed_subtree_read_is_kept_and_answers_the_next():
    store = Folders()
    d = store.add("d")
    sub = store.add("sub", d)
    store.add("f.txt", d, b"f")
    store.add("g.txt", sub, b"gg")
    ws = _workspace(store)
    walk, _ = await ws.dispatch("walk_tree", _at("/f/d"))
    rows = [rel async for batch in walk for rel, _ in batch]
    assert rows == ["f.txt", "sub", "sub/g.txt", ""]
    assert store.calls == [("list", "root"), ("walk", d)]
    store.calls.clear()
    listed, _ = await ws.dispatch("readdir", _at("/f/d/sub"))
    assert listed == ["/f/d/sub/g.txt"]
    for op in ("walk_tree", "read_tree"):
        limited, _ = await ws.dispatch(op, _at("/f/d"), limit=2)
        assert limited is None
    level, _ = await ws.dispatch("read_tree", _at("/f/d"), level=True, limit=1)
    assert list(level) == ["f.txt"]
    again, _ = await ws.dispatch("walk_tree", _at("/f/d"))
    assert [rel async for batch in again for rel, _ in batch] == rows
    assert store.calls == []
