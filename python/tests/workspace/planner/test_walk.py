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
import gc
import logging
import weakref
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from dataclasses import replace
from types import SimpleNamespace
from typing import cast

import pytest

from mirage.cache.index.constants import ROW_BYTES
from mirage.errors.fs import eacces, enoent, enotdir, enotsup, walk_declined
from mirage.errors.types import WalkLimitError
from mirage.io.types import IOResult
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.errors import CycleError
from mirage.view.constants import WALK_REMAINING_DEPTH
from mirage.view.types import LinkView, MountView, _DirectoryReadDepth
from mirage.workspace.planner import walk
from mirage.workspace.planner.constants import LISTINGS_HELD, WALK_ROWS
from mirage.workspace.planner.walk import (
    FirstRead,
    SiblingReads,
    WalkBudget,
    defer_subtrees,
    dispatched_read_tree,
    dispatched_walk_tree,
    lists_locally,
    paged_subtrees,
    tree_walk,
)

FILE = FileType.FILE
DIR = FileType.DIRECTORY
_VIEW = MountView(
    descendants=lambda _path: [],
    visible_descendants=lambda _path: [],
    is_root=lambda _path: False,
    root_of=lambda _path: "/",
)


def _found() -> dict[str, FileStat]:
    return {
        "b.txt": FileStat(name="b.txt", type=FILE, size=2),
        "a/c.txt": FileStat(name="c.txt", type=FILE, size=3),
        "e": FileStat(name="e", type=DIR),
    }


class _Mount:
    def __init__(self, answer=None, refuse=None, level=None) -> None:
        self.answer = answer
        self.refuse = refuse
        self.level = level
        self.asked: list[str] = []
        self.levels: list[str] = []
        self.calls: list[str] = []

    async def read_tree(
        self, path: PathSpec, limit: int | None = None, level: bool = False
    ):
        (self.levels if level else self.asked).append(path.virtual)
        if self.refuse is not None:
            raise self.refuse("ram", "read_tree", path)
        return self.level if level else self.answer

    async def readdir(self, path: PathSpec, index=None) -> list[str]:
        self.calls.append(f"readdir {path.virtual}")
        return []

    async def stat(self, path: PathSpec, index=None) -> FileStat:
        self.calls.append(f"stat {path.virtual}")
        return FileStat(name=path.virtual, type=FILE)


def _walk(mount: _Mount):
    return tree_walk(mount.read_tree, mount.readdir, mount.stat)


def _level_names_oracle(rows: dict[str, FileStat]) -> list[str]:
    return list(dict.fromkeys(key.split("/", 1)[0] for key in rows))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "keys",
    [
        [],
        ["10", "2", "__proto__", "a", "", "."],
        ["10", "2", "__proto__", "a", "b/c", "d", "b"],
        ["b/c", "d", "b", "e", "e/x", "f/y"],
        ["", "/a", "a/", "a//b", "./a"],
    ],
)
async def test_level_matches_name_and_stat_snapshots(keys: list[str]):
    rows = {name: FileStat(name=name, type=FILE) for name in keys}
    direct = [
        (name, row)
        for name, row in rows.items()
        if name not in ("", ".") and "/" not in name
    ]
    expected = [f"/m/{name}" for name in _level_names_oracle(rows)]
    mount = _Mount(level=rows)
    listing, stat = tree_walk(
        mount.read_tree, mount.readdir, mount.stat, whole=False
    )
    path = PathSpec.from_str_path("/m")
    first = await listing(path)
    assert first == expected

    first.append("/m/output-only")
    rows.clear()
    rows["provider-only"] = FileStat(name="provider-only", type=FILE)

    assert await listing(path) == expected
    for name, row in direct:
        assert await stat(PathSpec.from_str_path(f"/m/{name}")) is row
    assert mount.levels == ["/m"]
    assert not mount.calls
    if "f/y" in keys:
        assert (await stat(PathSpec.from_str_path("/m/f"))).name == "/m/f"
        assert mount.calls == ["stat /m/f"]


@pytest.mark.asyncio
async def test_deferred_levels_forward_depth_and_refresh_a_cut_listing():
    calls = []
    mount = _Mount()

    async def read_tree(path, *, limit=None, level=False, remaining_depth=1):
        calls.append((level, limit, remaining_depth))
        return {
            name: FileStat(name=name, type=FILE)
            for name in ("a/x", "a/y", "b")[:limit]
        }

    listing, stat = tree_walk(
        defer_subtrees(read_tree), mount.readdir, mount.stat, whole=False
    )
    path = PathSpec.from_str_path("/m")
    limited = {name: FileStat(name=name, type=FILE) for name in ("a/x", "a/y")}
    assert await listing(path, limit=2, remaining_depth=3) == [
        f"/m/{name}" for name in _level_names_oracle(limited)
    ]
    assert await listing(path) == ["/m/a", "/m/b"]
    assert await listing(path) == ["/m/a", "/m/b"]
    assert (await stat(PathSpec.from_str_path("/m/b"))).name == "b"
    assert calls == [(True, 2, 3), (True, None, 1)]
    assert not mount.calls


@pytest.mark.asyncio
async def test_deferred_first_level_is_not_cut_by_the_subtree_bound():
    limits = []
    mount = _Mount()

    async def read_tree(path, *, limit=None, level=False):
        assert level
        limits.append(limit)
        return {name: FileStat(name=name, type=FILE) for name in "ab"[:limit]}

    listing, _ = tree_walk(
        defer_subtrees(read_tree), mount.readdir, mount.stat, subtree_limit=1
    )
    assert await listing(PathSpec.from_str_path("/m")) == ["/m/a", "/m/b"]
    assert limits == [1, None]


async def _no_pages(path, limit=None):
    return None


class _Pages:
    """A mount that hands on a subtree in pages of 1000."""

    def __init__(self, rows, refuse=None, vouches=True) -> None:
        self.rows = rows
        self.refuse = refuse
        self.vouches = vouches
        self.limits: list[int | None] = []
        self.pages = 0
        self.closed = 0
        self.whole: list[str] = []

    async def walk_tree(self, path, limit=None):
        self.limits.append(limit)
        return self._batches(path)

    async def _batches(self, path):
        rows = list(self.rows.items())
        try:
            for at in range(0, len(rows), 1000):
                self.pages += 1
                yield rows[at : at + 1000]
                if self.refuse is not None:
                    raise self.refuse
            if self.vouches:
                yield [("", FileStat(name="", type=DIR))]
        finally:
            self.closed += 1

    async def read_tree(self, path, limit=None, level=False):
        self.whole.append(path.virtual)
        return self.rows


def _files(folder: str, count: int) -> dict[str, FileStat]:
    return {folder: FileStat(name=folder, type=DIR)} | {
        f"{folder}/{i:05}": FileStat(name=f"{i:05}", type=FILE)
        for i in range(count)
    }


def _empty_folders(count: int) -> dict[str, FileStat]:
    return {
        f"d{n:04}": FileStat(name=f"d{n:04}", type=DIR) for n in range(count)
    }


def _below(folder: str, rows: dict[str, FileStat]) -> dict[str, FileStat]:
    return {folder: FileStat(name=folder.rpartition("/")[2], type=DIR)} | {
        f"{folder}/{name}": row for name, row in rows.items()
    }


_IGNORE = {".ignore": FileStat(name=".ignore", type=FILE)}


def _skips_cache(folder: str) -> bool:
    return folder.rsplit("/", 1)[-1] == ".cache"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("rows", "rules", "pages"),
    [
        # Past WALK_ROWS of what it never opens, the read stops.
        (_files(".cache", 9000) | _files("z", 5), frozenset(), 5),
        # A folder the walk opens is read whole, however large.
        (_files("a", 9000) | _files("z", 5), frozenset(), None),
        (_files(".cache", 4000) | _files("z", 5000), frozenset(), None),
        # Only the walk knows what an ignore file leaves out, so a folder
        # beside or below it is read no further than that either.
        (_IGNORE | _files("a", 9000), frozenset({".ignore"}), 5),
        (
            # A folder's own file says nothing of the ones beside it,
            _files("a", 9000)
            | _below("b", _IGNORE | _files("x", 5))
            | _files("c", 9000)
            | _below("d", _below("a", _IGNORE) | _files("b", 9000)),
            frozenset({".ignore"}),
            None,
        ),
        (
            # and holds for each one below it, however deep.
            _below("d", _files("a", 900) | _below("b", _IGNORE))
            | _below("d/b", _files("x", 4000) | _files("y", 9000)),
            frozenset({".ignore"}),
            10,
        ),
        # WALK_ROWS itself is not past it, nor is the folder's own entry.
        (_IGNORE | _files("a", 4096), frozenset({".ignore"}), None),
        # Many small folders are not one large one.
        (_IGNORE | _empty_folders(9000), frozenset({".ignore"}), None),
    ],
)
async def test_a_paged_read_gives_up_in_folders_the_walk_passes_over(
    rows, rules, pages
):
    mount = _Pages(rows)
    read = paged_subtrees(
        mount.read_tree, mount.walk_tree, _skips_cache, rules=rules
    )
    found = await read(PathSpec.from_str_path("/m"))
    assert found == (rows if pages is None else None)
    assert mount.pages == (pages or -(-len(rows) // 1000))
    assert mount.closed == 1
    assert mount.whole == []


@pytest.mark.asyncio
@pytest.mark.parametrize(("limit", "answers"), [(6000, True), (5999, False)])
async def test_a_paged_read_holds_no_more_files_than_the_walk_may(
    limit, answers
):
    mount = _Pages(_files("a", 3000) | _files("b", 3000) | _files("c", 0))
    read = paged_subtrees(mount.read_tree, mount.walk_tree, _skips_cache)
    found = await read(PathSpec.from_str_path("/m"), limit)
    assert found == (mount.rows if answers else None)
    assert (mount.limits, mount.whole) == ([limit], [])


@pytest.mark.asyncio
@pytest.mark.parametrize(("spare", "answers"), [(0, True), (-1, False)])
async def test_a_paged_read_holds_no_more_rows_than_memory_does(
    monkeypatch, spare, answers
):
    folders = _empty_folders(5000)
    room = (len(folders) + spare) * ROW_BYTES
    monkeypatch.setattr(walk, "memory_room", lambda: room)
    mount = _Pages(folders)
    read = paged_subtrees(mount.read_tree, mount.walk_tree, _skips_cache)
    found = await read(PathSpec.from_str_path("/m"))
    assert found == (folders if answers else None)
    # The mount is told, since it may hold rows it has yet to hand on.
    assert mount.limits == [len(folders) + spare]


@pytest.mark.asyncio
@pytest.mark.parametrize("level", [False, True])
async def test_a_paged_read_knows_of_an_ignore_file_above_it(level):
    top = _Pages(_IGNORE | _files("src", 9000))
    below = _Pages(_files("node_modules", 9000))

    async def walk_tree(path, limit=None):
        return await (top if path.virtual == "/m" else below).walk_tree(path)

    read = paged_subtrees(
        top.read_tree, walk_tree, _skips_cache, rules=frozenset({".ignore"})
    )
    source = PathSpec.from_str_path("/m/src")
    assert await read(source) == below.rows
    found = await read(PathSpec.from_str_path("/m"), level=level)
    assert found == (top.rows if level else None)
    assert await read(source) is None
    assert await read(PathSpec.from_str_path("/n/src")) == below.rows
    assert below.pages == 10 + 5 + 10


@pytest.mark.asyncio
async def test_a_paged_read_the_mount_does_not_vouch_for_is_read_whole():
    path = PathSpec.from_str_path("/m")
    mount = _Pages(_files("a", 1500), vouches=False)
    declined = _Mount()
    for whole, found in (
        (mount.read_tree, mount.rows),
        (declined.read_tree, None),
    ):
        read = paged_subtrees(whole, mount.walk_tree, _skips_cache)
        assert await read(path) == found
    assert (mount.pages, mount.whole, declined.asked) == (4, ["/m"], ["/m"])
    empty = _Pages({}, vouches=False)
    read = paged_subtrees(empty.read_tree, empty.walk_tree, _skips_cache)
    assert await read(path) is None
    assert empty.whole == []


@pytest.mark.asyncio
async def test_a_paged_read_tells_an_empty_folder_from_no_answer():
    path = PathSpec.from_str_path("/m")
    empty = _Pages({})
    assert (
        await paged_subtrees(empty.read_tree, empty.walk_tree, _skips_cache)(
            path
        )
        == {}
    )
    for refuse in (eacces(path), enoent(path), enotsup("s3", "walk", path)):
        mount = _Pages(_files("a", 1500), refuse)
        read = paged_subtrees(mount.read_tree, mount.walk_tree, _skips_cache)
        assert await read(path) is None
        assert (mount.closed, mount.whole) == (1, [])


@pytest.mark.asyncio
async def test_a_subtree_with_no_pages_with_links_or_bounded_is_read_whole():
    path = PathSpec.from_str_path("/m")
    mount = _Pages(_files("a", 3))
    unpaged = paged_subtrees(mount.read_tree, _no_pages, _skips_cache)
    assert await unpaged(path) == mount.rows
    bounded = paged_subtrees(mount.read_tree, mount.walk_tree, _skips_cache)
    assert await bounded(path, WALK_ROWS) == mount.rows
    links = cast(
        LinkView, SimpleNamespace(subtree=lambda root: [f"{root}/link"])
    )
    linked = paged_subtrees(
        mount.read_tree, mount.walk_tree, _skips_cache, links
    )
    assert await linked(path) == mount.rows
    assert (mount.pages, mount.whole) == (0, ["/m"] * 3)


@pytest.mark.asyncio
async def test_a_prefetch_failure_reaches_only_its_own_sibling():
    calls = []
    mount = _Mount()

    async def read(path, *, level=False):
        assert level
        calls.append(path.virtual)
        if path.virtual == "/":
            return {name: FileStat(name=name, type=DIR) for name in "ab"}
        if path.virtual == "/b":
            raise eacces(path)
        return {"leaf": FileStat(name="leaf", type=FILE)}

    async with aclosing(SiblingReads(lambda _: 4)) as reads:
        listing, _ = tree_walk(
            read, mount.readdir, mount.stat, whole=False, reads=reads
        )
        assert await listing(PathSpec.from_str_path("/")) == ["/a", "/b"]
        assert await listing(PathSpec.from_str_path("/a")) == ["/a/leaf"]
        with pytest.raises(PermissionError):
            await listing(PathSpec.from_str_path("/b"))
    assert sorted(calls) == ["/", "/a", "/b"]
    assert not mount.calls


@pytest.mark.asyncio
async def test_deferred_root_batch_distinguishes_empty_from_unavailable():
    dirs = {name: FileStat(name=name, type=DIR) for name in "ab"}
    rows = {"b/file": FileStat(name="file", type=FILE)}
    mount = _Mount(rows, level=dirs)
    read = defer_subtrees(mount.read_tree)
    root = PathSpec.from_str_path("/")
    assert await read(root) is None
    assert await read(root, level=True) == dirs
    assert await read(PathSpec.from_str_path("/a")) == {}
    assert await read(PathSpec.from_str_path("/b")) == {"file": rows["b/file"]}
    assert mount.levels == ["/"]
    assert mount.asked == ["/"]

    unavailable = defer_subtrees(_Mount(level=dirs).read_tree)
    assert await unavailable(root) is None
    assert await unavailable(PathSpec.from_str_path("/a")) is None


@pytest.mark.asyncio
async def test_deferred_probe_falls_back_only_for_an_unavailable_level():
    root = PathSpec.from_str_path("/m")
    rows = _found()
    calls = []

    async def read(path, *, limit=None, level=False):
        calls.append((level, limit))
        if level:
            raise enotsup("ram", "read_tree", path)
        return rows

    assert await defer_subtrees(read)(root, limit=4) is rows
    assert calls == [(True, 4), (False, 4)]
    mount = _Mount(refuse=lambda _vfs, _op, path: eacces(path))
    with pytest.raises(PermissionError):
        await defer_subtrees(mount.read_tree)(root)
    assert not mount.asked


@pytest.mark.asyncio
async def test_a_prefetched_sibling_is_read_again_under_a_wider_limit():
    limits = []
    mount = _Mount()

    async def read_tree(path, *, limit=None, level=False):
        assert level
        if path.virtual == "/m":
            return {name: FileStat(name=name, type=DIR) for name in "ab"}
        if path.virtual == "/m/b":
            limits.append(limit)
        return {
            name: FileStat(name=name, type=FILE) for name in "wxyz"[:limit]
        }

    async with aclosing(SiblingReads(lambda _: 2)) as reads:
        listing, _ = tree_walk(
            read_tree, mount.readdir, mount.stat, whole=False, reads=reads
        )
        await listing(PathSpec.from_str_path("/m"))
        await listing(PathSpec.from_str_path("/m/a"), limit=3)
        assert await listing(PathSpec.from_str_path("/m/b"), limit=4) == [
            f"/m/b/{name}" for name in "wxyz"
        ]
    assert limits == [3, 4]


@pytest.mark.asyncio
@pytest.mark.parametrize("limit,bound", [(6, 6), (12, 12)])
async def test_a_deferred_walk_batches_siblings_under_the_original_limit(
    limit, bound
):
    calls = []
    leaf = FileStat(name="file", type=FILE, size=2)
    level_rows = {
        "a": FileStat(name="a", type=DIR),
        "b": FileStat(name="b", type=DIR),
        "file": leaf,
    }

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        if level:
            return level_rows
        return {"a/file": leaf, "b/file": leaf, "file": replace(leaf, size=9)}

    mount = _Mount()
    readdir, stat = tree_walk(
        defer_subtrees(read_tree),
        mount.readdir,
        mount.stat,
    )
    assert await readdir(PathSpec.from_str_path("/m"), limit=limit) == [
        "/m/a",
        "/m/b",
        "/m/file",
    ]
    assert (await stat(PathSpec.from_str_path("/m/file"))).size == 2
    assert calls == [("/m", limit, True)]
    for child in ("a", "b"):
        assert await readdir(
            PathSpec.from_str_path(f"/m/{child}"), limit=2
        ) == [f"/m/{child}/file"]
    assert (await stat(PathSpec.from_str_path("/m/file"))).size == 2
    assert calls == [("/m", limit, True), ("/m", bound, False)]
    assert not mount.calls


@pytest.mark.asyncio
async def test_paged_single_child_uses_the_remaining_level_budget():
    calls = []

    async def streamed(path, limit):
        calls.append(("stream", path.virtual, limit))
        return None

    async def read(path, *, limit=None, level=False):
        assert level
        calls.append(("level", path.virtual, limit))
        if path.virtual == "/m":
            return {"a": FileStat(name="a", type=DIR)}
        return {"x": FileStat(name="x", type=FILE, size=2)}

    mount = _Mount()
    listing, stat = tree_walk(
        defer_subtrees(read, streamed=streamed), mount.readdir, mount.stat
    )
    await listing(PathSpec.from_str_path("/m"), limit=9000)
    assert await listing(PathSpec.from_str_path("/m/a"), limit=8999) == [
        "/m/a/x"
    ]
    assert (await stat(PathSpec.from_str_path("/m/a/x"))).size == 2
    assert calls == [
        ("level", "/m", WALK_ROWS),
        ("stream", "/m/a", 8999),
        ("level", "/m/a", 8999),
    ]
    assert not mount.calls


@pytest.mark.asyncio
async def test_single_child_stream_supplies_the_level_and_its_subtrees():
    calls = []
    top = FileStat(name="src", type=DIR)
    leaf = FileStat(name="x", type=FILE, size=2)

    async def pages():
        try:
            yield [("a", replace(top, name="a")), ("a/x", leaf)]
            yield [
                ("b", replace(top, name="b")),
                ("b/c", replace(top, name="c")),
            ]
            yield [("b/c/x", leaf), ("empty", replace(top, name="empty"))]
            yield [("x", leaf), ("", top)]
        finally:
            calls.append("closed")

    async def streamed(path, limit):
        calls.append((path.virtual, limit))
        return pages()

    mount = _Mount(level={"src": top})
    listing, stat = tree_walk(
        defer_subtrees(mount.read_tree, streamed=streamed),
        mount.readdir,
        mount.stat,
        subtree_limit=3,
    )
    at = PathSpec.from_str_path
    assert await listing(at("/m"), limit=9000) == ["/m/src"]
    assert not calls
    assert await listing(at("/m/src"), limit=8999) == [
        "/m/src/a",
        "/m/src/b",
        "/m/src/empty",
        "/m/src/x",
    ]
    assert calls == [("/m/src", 8999), "closed"]
    assert await stat(at("/m/src/x")) == leaf
    assert await listing(at("/m/src/a")) == ["/m/src/a/x"]
    assert await listing(at("/m/src/b")) == ["/m/src/b/c"]
    assert await listing(at("/m/src/b/c")) == ["/m/src/b/c/x"]
    assert await stat(at("/m/src/b/c/x")) == leaf
    assert await listing(at("/m/src/empty")) == []
    assert mount.levels == ["/m"]
    assert not mount.asked
    assert not mount.calls


@pytest.mark.asyncio
@pytest.mark.parametrize("paged", [True, False])
async def test_deferred_rows_only_cover_the_current_siblings(paged):
    top = FileStat(name="src", type=DIR)
    dirs = {name: replace(top, name=name) for name in (".skip", ".use", "b")}
    leaf = FileStat(name="old", type=FILE)
    rows = {f"{name}/old": leaf for name in dirs}
    fresh = {"new": replace(leaf, name="new")}
    calls = []

    async def pages():
        yield list(dirs.items())
        yield list(rows.items())

    async def streamed(path, limit):
        calls.append(path.virtual)
        return pages()

    async def read(path, *, limit=None, level=False):
        calls.append(path.virtual)
        if path.virtual.endswith("/.skip"):
            return fresh
        if not level:
            return rows
        return {"src": top} if paged else dirs

    mount = _Mount()
    listing, _ = tree_walk(
        defer_subtrees(read, streamed=streamed if paged else None),
        mount.readdir,
        mount.stat,
    )
    at = PathSpec.from_str_path
    for root in ("/one", "/two"):
        if paged:
            assert await listing(at(root)) == [root + "/src"]
            root += "/src"
        assert await listing(at(root)) == [f"{root}/{name}" for name in dirs]
        for name in (".use", "b"):
            path = f"{root}/{name}"
            assert await listing(at(path)) == [path + "/old"]
    assert len(calls) == 4
    skipped = "/one/src/.skip" if paged else "/one/.skip"
    assert await listing(at(skipped)) == [skipped + "/new"]
    assert calls[-1] == skipped


@pytest.mark.asyncio
@pytest.mark.parametrize("fallback", ["unavailable", "refused", "oversized"])
async def test_paged_walk_batches_siblings_below_a_single_directory(fallback):
    calls = []
    streams = []
    bound = 32
    folders = {
        f"d{i:02}": FileStat(name=f"d{i:02}", type=DIR) for i in range(20)
    }
    leaf = FileStat(name="x", type=FILE, size=2)

    async def pages(path):
        try:
            yield [
                ("d00", folders["d00"]),
                ("d00/stale", replace(leaf, name="stale")),
            ]
            if fallback == "refused":
                raise enotsup("ram", "walk_tree", path)
            yield [
                (f"d00/f{i}", replace(leaf, name=f"f{i}"))
                for i in range(bound)
            ]
            pytest.fail("the walk read past the subtree bound")
        finally:
            streams.append("closed")

    async def streamed(path, limit):
        streams.append((path.virtual, limit))
        return None if fallback == "unavailable" else pages(path)

    async def read(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        if path.virtual == "/m":
            return {"src": FileStat(name="src", type=DIR)}
        assert path.virtual == "/m/src"
        if level:
            return folders
        return {f"{name}/x": leaf for name in folders}

    mount = _Mount()
    listing, stat = tree_walk(
        defer_subtrees(read, streamed=streamed),
        mount.readdir,
        mount.stat,
        subtree_limit=bound,
    )
    await listing(PathSpec.from_str_path("/m"), limit=9000)
    assert await listing(PathSpec.from_str_path("/m/src"), limit=8999) == [
        f"/m/src/{name}" for name in folders
    ]
    assert streams == [("/m/src", 8999)] + (
        [] if fallback == "unavailable" else ["closed"]
    )
    assert calls == [("/m", bound, True), ("/m/src", 8999, True)]
    for name in folders:
        folder = f"/m/src/{name}"
        assert await listing(PathSpec.from_str_path(folder), limit=2) == [
            f"{folder}/x"
        ]
        assert await stat(PathSpec.from_str_path(f"{folder}/x")) == leaf
    assert calls[2:] == [("/m/src", bound, False)]
    assert len(streams) == (1 if fallback == "unavailable" else 2)
    assert not mount.calls


@pytest.mark.asyncio
async def test_a_declined_deferred_batch_is_not_retried_for_each_child():
    calls = []
    row = FileStat(name="file", type=FILE, size=2)

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        if not level:
            raise walk_declined("ram", "read_tree", path)
        if path.virtual == "/m":
            return {name: FileStat(name=name, type=DIR) for name in ("a", "b")}
        return {"file": row}

    mount = _Mount()
    readdir, stat = tree_walk(
        defer_subtrees(read_tree), mount.readdir, mount.stat
    )
    assert await readdir(PathSpec.from_str_path("/m"), limit=10) == [
        "/m/a",
        "/m/b",
    ]
    for child in ("a", "b"):
        assert await readdir(
            PathSpec.from_str_path(f"/m/{child}"), limit=3
        ) == [f"/m/{child}/file"]
        assert (
            await stat(PathSpec.from_str_path(f"/m/{child}/file"))
        ).size == 2
    assert calls == [
        ("/m", 10, True),
        ("/m", 10, False),
        ("/m/a", 3, True),
        ("/m/b", 3, False),
        ("/m/b", 3, True),
    ]
    assert not mount.calls


@pytest.mark.asyncio
async def test_a_bounded_walk_declines_an_oversized_tree_and_batches_a_child():
    calls = []
    row = FileStat(name="leaf", type=FILE, size=2)
    folder = FileStat(name="sub", type=DIR)

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        if level:
            return {"sub": folder}
        rows = (
            {"sub": folder, "sub/leaf": row}
            if path.virtual == "/m"
            else {"leaf": row}
        )
        return None if limit is not None and len(rows) > limit else rows

    mount = _Mount()
    readdir, stat = tree_walk(
        read_tree, mount.readdir, mount.stat, subtree_limit=1
    )
    assert await readdir(PathSpec.from_str_path("/m")) == ["/m/sub"]
    assert await readdir(PathSpec.from_str_path("/m/sub")) == ["/m/sub/leaf"]
    assert (await stat(PathSpec.from_str_path("/m/sub/leaf"))).size == 2
    assert calls == [
        ("/m", 1, False),
        ("/m", None, True),
        ("/m/sub", 1, False),
    ]
    assert not mount.calls


@pytest.mark.asyncio
async def test_an_answer_past_the_bound_is_kept_rather_than_asked_for_again():
    calls = []
    rows = {f"d{i}/f": FileStat(name="f", type=FILE, size=i) for i in range(3)}

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        return rows

    mount = _Mount()
    readdir, stat = tree_walk(
        read_tree, mount.readdir, mount.stat, subtree_limit=1
    )
    assert await readdir(PathSpec.from_str_path("/m")) == [
        "/m/d0",
        "/m/d1",
        "/m/d2",
    ]
    for i in range(3):
        folder = PathSpec.from_str_path(f"/m/d{i}")
        assert await readdir(folder) == [f"/m/d{i}/f"]
        assert (await stat(PathSpec.from_str_path(f"/m/d{i}/f"))).size == i
    assert calls == [("/m", 1, False)]
    assert not mount.calls


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("local", "room", "limit", "asked"),
    [
        (True, None, None, WALK_ROWS),
        (True, None, 10, 10),
        (True, 10**12, WALK_ROWS * 2, WALK_ROWS),
        (False, None, None, None),
        (False, None, WALK_ROWS * 2, WALK_ROWS * 2),
        (False, 0, None, WALK_ROWS),
        (False, ROW_BYTES * WALK_ROWS * 3, None, WALK_ROWS * 3),
        (False, ROW_BYTES * WALK_ROWS * 3, 10, 10),
        (True, 0, -1, None),
        (False, 0, -1, None),
    ],
)
async def test_a_subtree_is_bounded_by_its_store_or_by_memory(
    monkeypatch, local, room, limit, asked
):
    # A folder of a mount's own store costs no request, so a big one is
    # read level by level; elsewhere each folder is one, so the subtree is
    # read whole up to what memory holds.
    monkeypatch.setattr(walk, "memory_room", lambda: room)
    limits = []

    async def dispatch(name, path, *, nofollow, limit=None):
        limits.append(limit)
        return {}, IOResult()

    mounts = replace(
        _VIEW, answers=lambda _path, _name: True, local=lambda _path: local
    )
    read_tree = dispatched_read_tree(dispatch, mounts, None, False)
    assert await read_tree(PathSpec.from_str_path("/m"), limit=limit) == {}
    assert limits == [asked]


@pytest.mark.asyncio
async def test_a_folder_wider_than_walk_rows_is_listed_whole_from_its_level():
    # A listing is one list, so the level of a folder wider than the bound
    # is read whole: every name is listed and each stat answered from it.
    calls = []
    rows = {
        f"f{i}": FileStat(name=f"f{i}", type=FILE, size=i)
        for i in range(WALK_ROWS + 1)
    }

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        return rows if level else None

    mount = _Mount()
    readdir, stat = tree_walk(read_tree, mount.readdir, mount.stat)
    listed = await readdir(PathSpec.from_str_path("/m"))
    assert listed == [f"/m/f{i}" for i in range(WALK_ROWS + 1)]
    last = await stat(PathSpec.from_str_path(f"/m/f{WALK_ROWS}"))
    assert last.size == WALK_ROWS
    assert calls == [("/m", None, False), ("/m", None, True)]
    assert not mount.calls


@pytest.mark.asyncio
async def test_a_walk_that_reads_after_it_walks_keeps_its_subtrees_whole():
    # tar and zip read once the walk has planned the archive, and their
    # read-ahead follows the subtree each file lies in.
    calls = []
    leaf = FileStat(name="f0", type=FILE, size=1)
    rows = {f"f{i}": replace(leaf, name=f"f{i}") for i in range(WALK_ROWS + 1)}

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        return rows

    mount = _Mount()
    readdir, _ = tree_walk(
        read_tree, mount.readdir, mount.stat, subtree_limit=-1
    )
    assert len(await readdir(PathSpec.from_str_path("/m"))) == WALK_ROWS + 1
    assert calls == [("/m", -1, False)]


# Released with no subtree_limit too: what a walk holds grows with the
# folders on its path, not with the tree.
@pytest.mark.asyncio
@pytest.mark.parametrize("subtree_limit", [None, 2])
async def test_a_depth_first_walk_releases_only_completed_directories(
    subtree_limit,
):
    mount = _Mount(level={"file": FileStat(name="file", type=FILE, size=2)})
    readdir, stat = tree_walk(
        mount.read_tree,
        mount.readdir,
        mount.stat,
        False,
        subtree_limit=subtree_limit,
    )
    for folder in ("/m", "/m/a", "/m/ab"):
        await readdir(PathSpec.from_str_path(folder))
    assert (await stat(PathSpec.from_str_path("/m/file"))).size == 2
    assert (await stat(PathSpec.from_str_path("/m/ab/file"))).size == 2
    await stat(PathSpec.from_str_path("/m/a/file"))
    assert mount.calls == ["stat /m/a/file"]
    assert not mount.asked


@pytest.mark.asyncio
async def test_supplied_listing_releases_the_previous_subtree():
    mount = _Mount(level={"file": FileStat(name="file", type=FILE)})
    supplied: dict[str, list[str]] = {"/m/indexed": []}

    def listing_for(path: PathSpec) -> list[str] | None:
        return supplied.get(path.virtual)

    readdir, stat = tree_walk(
        mount.read_tree,
        mount.readdir,
        mount.stat,
        False,
        subtree_limit=2,
        listing_for=listing_for,
    )
    assert await readdir(PathSpec.from_str_path("/m/scan")) == ["/m/scan/file"]
    assert await readdir(PathSpec.from_str_path("/m/indexed")) == []
    await stat(PathSpec.from_str_path("/m/scan/file"))
    assert mount.levels == ["/m/scan"]
    assert mount.calls == ["stat /m/scan/file"]


@pytest.mark.asyncio
async def test_one_answer_lists_and_stats_the_whole_walk():
    mount = _Mount(_found())
    readdir, stat = _walk(mount)
    root = PathSpec.from_str_path("/m")
    assert await readdir(root) == ["/m/a", "/m/b.txt", "/m/e"]
    assert await readdir(PathSpec.from_str_path("/m/a")) == ["/m/a/c.txt"]
    assert await readdir(PathSpec.from_str_path("/m/e")) == []
    implied = await stat(PathSpec.from_str_path("/m/a"))
    assert (implied.name, implied.type) == ("a", DIR)
    assert (await stat(PathSpec.from_str_path("/m/a/c.txt"))).size == 3
    assert mount.asked == ["/m"]
    assert mount.calls == []


@pytest.mark.asyncio
async def test_listings_are_in_code_point_order():
    names = ["\U0001f600.txt", "\ue000.txt"]
    mount = _Mount({n: FileStat(name=n, type=FILE, size=1) for n in names})
    readdir, _ = _walk(mount)
    assert await readdir(PathSpec.from_str_path("/m")) == [
        "/m/\ue000.txt",
        "/m/\U0001f600.txt",
    ]


@pytest.mark.asyncio
async def test_the_root_and_paths_the_answer_lacks_go_to_the_mount():
    mount = _Mount(_found())
    readdir, stat = _walk(mount)
    await readdir(PathSpec.from_str_path("/m"))
    await stat(PathSpec.from_str_path("/m"))
    await stat(PathSpec.from_str_path("/m/zz"))
    await readdir(PathSpec.from_str_path("/other"))
    assert mount.calls == ["stat /m", "stat /m/zz"]
    assert mount.asked == ["/m", "/other"]


@pytest.mark.asyncio
async def test_a_folder_below_a_link_is_asked_for_on_its_own():
    # The answer holds the link as a leaf, so nothing in it covers what a
    # walk that follows the link meets below.
    mount = _Mount({"l": FileStat(name="l", type=FileType.SYMLINK)})
    readdir, stat = _walk(mount)
    await readdir(PathSpec.from_str_path("/m"))
    mount.answer = {
        "e": FileStat(name="e", type=FileType.DIRECTORY),
        "e/f": FileStat(name="f", type=FILE, size=3),
    }
    assert await readdir(PathSpec.from_str_path("/m/l/d")) == ["/m/l/d/e"]
    assert await readdir(PathSpec.from_str_path("/m/l/d/e")) == ["/m/l/d/e/f"]
    assert (await stat(PathSpec.from_str_path("/m/l/d/e/f"))).size == 3
    assert (mount.asked, mount.calls) == (["/m", "/m/l/d"], [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mount",
    [
        _Mount(None),
        _Mount(refuse=walk_declined),
        # A subtree read stops at a link at the final name; readdir
        # opens what it leads to.
        _Mount(refuse=lambda _vfs, _op, path: enotdir(path)),
    ],
    ids=["none", "declined", "link"],
)
async def test_no_answer_walks_the_usual_way_and_asks_once(mount):
    readdir, _ = _walk(mount)
    for _ in range(2):
        await readdir(PathSpec.from_str_path("/m"))
    assert mount.calls == ["readdir /m", "readdir /m"]
    assert mount.asked == ["/m"]


@pytest.mark.asyncio
async def test_a_level_lists_its_directory_and_answers_its_childrens_stats():
    mount = _Mount(
        level={
            "e": FileStat(name="e", type=DIR),
            "b.txt": FileStat(name="b.txt", type=FILE, size=2),
            "l/x": FileStat(name="x", type=FileType.SYMLINK),
        }
    )
    readdir, stat = tree_walk(
        mount.read_tree, mount.readdir, mount.stat, False
    )
    root = PathSpec.from_str_path("/m")
    assert await readdir(root) == ["/m/e", "/m/b.txt", "/m/l"]
    assert (await stat(PathSpec.from_str_path("/m/b.txt"))).size == 2
    await stat(PathSpec.from_str_path("/m/l"))
    await readdir(PathSpec.from_str_path("/m/e"))
    await stat(PathSpec.from_str_path("/m/l/x"))
    assert mount.asked == []
    assert mount.levels == ["/m", "/m/e"]
    assert mount.calls == ["stat /m/l", "stat /m/l/x"]


@pytest.mark.asyncio
@pytest.mark.parametrize("refuse", [None, enotsup])
async def test_a_level_that_gives_way_is_asked_once(refuse):
    mount = _Mount(refuse=refuse)
    readdir, _ = tree_walk(mount.read_tree, mount.readdir, mount.stat, False)
    for _ in range(2):
        await readdir(PathSpec.from_str_path("/m"))
    assert mount.levels == ["/m"]
    assert mount.calls == ["readdir /m", "readdir /m"]


@pytest.mark.asyncio
async def test_a_backends_refusal_propagates():
    readdir, _ = _walk(_Mount(refuse=enotsup))
    with pytest.raises(OSError):
        await readdir(PathSpec.from_str_path("/m"))


def test_no_read_tree_hands_back_the_walk():
    mount = _Mount()
    assert tree_walk(None, mount.readdir, mount.stat) == (
        mount.readdir,
        mount.stat,
    )


@pytest.mark.asyncio
async def test_a_dotted_or_refused_operand_is_never_answered_from_an_earlier_answer():
    mount = _Mount(_found())
    readdir, stat = _walk(mount)
    await readdir(PathSpec.from_str_path("/m"))
    dotted = PathSpec.from_str_path("/m/x/../a", cwd="/")
    await stat(dotted)
    await readdir(dotted)
    assert (await stat(PathSpec.from_str_path("/m/a/b.txt"))).size == 2
    assert (await stat(PathSpec.from_str_path("/m/b.txt"))).size == 2
    await stat(PathSpec.from_str_path("/outside"))
    refused = replace(PathSpec.from_str_path("/m/e"), walk_error="ENOENT")
    await stat(refused)
    await readdir(refused)
    assert mount.asked == ["/m", "/m/a", "/m/e"]
    assert mount.calls == ["stat /m/a", "stat /outside", "stat /m/e"]


def _limits(limits: dict[str, int]) -> MountView:
    def root_of(path: str) -> str:
        return max(
            (r for r in limits if (path.rstrip("/") + "/").startswith(r)),
            key=len,
        )

    return MountView(
        descendants=lambda path: [],
        visible_descendants=lambda path: [],
        is_root=lambda path: False,
        root_of=root_of,
        walk_limit=lambda path: limits[root_of(path)],
    )


@pytest.mark.asyncio
async def test_shortcuts_check_the_landing_and_dispatch_the_original_path():
    calls = []
    rows = _found()
    mounts = replace(
        _limits({"/m/": -1}),
        answers=lambda path, name: path.startswith("/m/"),
        descendants=lambda path: ["/m/d/sub"] if path == "/m/d" else [],
    )

    async def dispatch(name, path, /, **options):
        calls.append((name, path, options))
        if name == "walk_tree":
            raise walk_declined("ram", name, path)
        return rows, IOResult()

    landings = {"/link/d": "/m/d", "/link/e": "/m/e"}

    def landing(path):
        if path not in landings:
            raise CycleError(path)
        return landings[path]

    read = dispatched_read_tree(dispatch, mounts, landing, crossing=True)
    walk = dispatched_walk_tree(dispatch, mounts, landing)
    for raw in ("/link/d", "/loop/d"):
        path = PathSpec.from_str_path(raw)
        assert await read(path) is None
        assert await read(path, level=True) is None
        assert await walk(path) is None
    assert calls == []

    path = PathSpec.from_str_path("/link/e")
    assert await read(path, limit=2, remaining_depth=3) is rows
    assert await read(path, limit=2, level=True, remaining_depth=3) is rows
    assert await walk(path) is None
    options = {"nofollow": True, "limit": 2}
    assert calls == [
        ("read_tree", path, options),
        (
            "read_tree",
            path,
            {
                **options,
                "level": True,
                WALK_REMAINING_DEPTH: _DirectoryReadDepth(path, 3),
            },
        ),
        ("walk_tree", path, {"nofollow": True}),
    ]


@pytest.mark.asyncio
async def test_streamed_walk_declines_shortcuts_but_preserves_access_errors():
    rows = _found()
    mounts = replace(_limits({"/": -1}), answers=lambda *_: True)

    async def stream():
        yield list(rows.items())

    async def dispatch(name, path, /, **options):
        assert options == {"nofollow": True}
        if path.virtual == "/unsupported":
            raise enotsup("ram", name, path)
        if path.virtual == "/link":
            raise enotdir(path)
        if path.virtual == "/denied":
            raise eacces(path)
        return (stream() if name == "walk_tree" else rows), IOResult()

    root = PathSpec.from_str_path("/")
    read = dispatched_read_tree(dispatch, mounts, None, crossing=False)
    assert await read(root) is rows
    walk = dispatched_walk_tree(dispatch, mounts, None)
    pages = await walk(root)
    assert pages is not None
    assert [page async for page in pages] == [list(rows.items())]
    for path in ("/unsupported", "/link"):
        assert await walk(PathSpec.from_str_path(path)) is None
    with pytest.raises(PermissionError):
        await walk(PathSpec.from_str_path("/denied"))


STOP = "stopped after {} files (walk_limit); narrow the path"


async def _forty_names(path: PathSpec, limit: int | None = None) -> list[str]:
    return [f"{path.virtual}/{i}" for i in range(40)]


@pytest.mark.asyncio
async def test_uncapped_listing_preserves_depth_without_spending():
    root = PathSpec.from_str_path("/m")
    budget = WalkBudget(root, None)

    async def readdir(path, **options):
        assert path is root
        assert options == {"remaining_depth": 3}
        return ["/m/a", "/m/b"]

    assert await budget.listing(readdir, root, remaining_depth=3) == [
        "/m/a",
        "/m/b",
    ]
    assert not budget.spent


def test_file_fallback_reuses_its_position_without_stopping_the_owner():
    budget = WalkBudget(PathSpec.from_str_path("/m"), _limits({"/m/": 2}))
    first = budget.file_charge("/m/a")
    assert first.check_owner(2)
    assert first.charge_handler(1)
    assert first.charge_handler(2)
    assert budget.spent == {"/m": 1}
    second = budget.file_charge("/m/b")
    with pytest.raises(WalkLimitError):
        second.charge_handler(1)
    assert not second.charge_handler(1)
    assert not budget.stopped_at("/m")
    assert second.charge_handler(2)
    third = budget.file_charge("/m/c")
    with pytest.raises(WalkLimitError):
        third.check_owner(2)
    assert not third.check_owner(2)
    assert budget.stopped_at("/m")
    assert budget.spent == {"/m": 2}
    assert budget.stopped == [f"/m: {STOP.format(1)}", f"/m: {STOP.format(2)}"]


def test_a_walk_budget_stops_once_spent_and_opens_nothing_more():
    budget = WalkBudget(PathSpec.from_str_path("/m/d"), _limits({"/m/": 2}))
    assert [budget.spend("/m/d") for _ in range(3)] == [True, True, False]
    assert not budget.opens("/m/d/sub")
    assert budget.stopped == [f"/m/d: {STOP.format(2)}"]


def test_a_walk_budget_charges_the_mount_a_link_leads_to():
    mounts = replace(
        _limits({"/m/": -1, "/far/": 2}),
        landing=lambda path: path.replace("/m/link", "/far", 1),
    )
    budget = WalkBudget(PathSpec.from_str_path("/m"), mounts)
    assert budget.listing_limit("/m") is None
    assert budget.listing_limit("/m/link/d") == 3
    assert [budget.spend("/m/link/d") for _ in range(3)] == [True, True, False]
    assert not budget.opens("/m/link")
    assert budget.spent == {"/far": 2}
    assert budget.stopped == [f"/m: {STOP.format(2)}"]


def test_a_walk_budget_charges_each_mount_under_its_own_root():
    budget = WalkBudget(
        PathSpec.from_str_path("/"), _limits({"/": -1, "/m/": 2, "/n/": 3})
    )
    assert all(budget.spend("/") for _ in range(50))
    assert [budget.spend("/m/d") for _ in range(3)] == [True, True, False]
    assert all(budget.spend("/n") for _ in range(3))
    assert budget.stopped == [f"/m: {STOP.format(2)}"]


@pytest.mark.parametrize("mounts", [None, _limits({"/": -1, "/other/": -1})])
def test_a_native_owner_stop_applies_across_its_uncapped_directories(mounts):
    scope = PathSpec.from_str_path("/m/a")
    budget = WalkBudget(PathSpec.from_str_path("/m"), mounts)
    budget.charge_read(scope.virtual, scope, 1, 0, stops_owner=True)
    with pytest.raises(WalkLimitError):
        budget.charge_read(scope.virtual, scope, 1, 1, stops_owner=True)
    assert budget.spent == {"/": 1}
    assert budget.stopped_at("/m/b")
    if mounts is not None:
        assert not budget.stopped_at("/other")
    assert budget.stopped_at(scope.virtual)


def test_zero_search_limit_reports_the_owner_once_even_at_the_first_read():
    root = PathSpec.from_str_path("/db")
    budget = WalkBudget(root, _limits({"/db/": -1}))
    for name, reported in (("one", False), ("two", True)):
        scope = PathSpec.from_str_path(f"/db/{name}")
        with pytest.raises(WalkLimitError) as error:
            budget.charge_read(scope.virtual, scope, 0, 0, separate=True)
        assert error.value.directory == root
        assert error.value.already_reported is reported
    assert not budget.stopped_at(root.virtual)


def test_indexed_scopes_share_only_their_owners_candidate_limit():
    root = PathSpec.from_str_path("/db")
    one = PathSpec.from_str_path("/db/one")
    two = PathSpec.from_str_path("/db/two")
    nested = PathSpec.from_str_path("/db/nested")
    budget = WalkBudget(root, _limits({"/db/": 1, "/db/nested/": 1}))
    budget.charge_read(one.virtual, one, 2, 0, separate=True)
    budget.charge_read(two.virtual, two, 2, 0, separate=True)
    message = "/db: stopped after 2 files (search_limit); narrow the path"
    for reported in (False, True):
        with pytest.raises(WalkLimitError) as shared:
            budget.charge_read(two.virtual, two, 2, 1, separate=True)
        assert str(shared.value) == message
        assert shared.value.already_reported is reported
    assert budget.stopped == [message]
    assert not budget.stopped_at(root.virtual)
    assert budget.file_charge("/db/file").charge_handler(1)
    budget.charge_read(nested.virtual, nested, 1, 0, separate=True)
    with pytest.raises(WalkLimitError) as local:
        budget.charge_read(nested.virtual, nested, 1, 1, separate=True)
    assert str(local.value) == (
        "/db/nested: stopped after 1 files (search_limit); narrow the path"
    )


def test_a_native_walk_keeps_a_stricter_scope_limit():
    budget = WalkBudget(PathSpec.from_str_path("/m/d"), _limits({"/m/": 2}))
    scope = PathSpec.from_str_path("/m/d/native")
    budget.charge_read(scope.virtual, scope, 1, 0)
    with pytest.raises(WalkLimitError) as local:
        budget.charge_read(scope.virtual, scope, 1, 1)
    assert str(local.value) == f"/m/d/native: {STOP.format(1)}"
    assert budget.spend("/m/d/split")
    with pytest.raises(WalkLimitError) as shared:
        budget.charge_read(scope.virtual, scope, 2, 0, True)
    assert str(shared.value) == f"/m/d: {STOP.format(2)}"


@pytest.mark.parametrize("raw, shown", [("d", "d"), ("", ".")])
def test_a_walk_budget_names_the_operand_as_typed(raw, shown):
    operand = replace(PathSpec.from_str_path("/m/d"), raw_path=raw)
    budget = WalkBudget(operand, _limits({"/m/": 0}))
    assert not budget.spend("/m/d")
    assert budget.stopped == [f"{shown}: {STOP.format(0)}"]


@pytest.mark.asyncio
async def test_a_walk_budget_listing_cuts_one_and_skips_the_next():
    asked: list[tuple[str, int | None]] = []

    async def readdir(path: PathSpec, limit: int | None = None) -> list[str]:
        asked.append((path.virtual, limit))
        return [f"{path.virtual}/{i}" for i in range(3)]

    budget = WalkBudget(PathSpec.from_str_path("/m"), _limits({"/m/": 2}))
    listed = await budget.listing(readdir, PathSpec.from_str_path("/m"))
    assert listed == ["/m/0", "/m/1"]
    assert await budget.listing(readdir, PathSpec.from_str_path("/m/0")) == []
    assert asked == [("/m", 3)]
    assert budget.stopped == [f"/m: {STOP.format(2)}"]


@pytest.mark.asyncio
async def test_a_walk_budget_asks_the_mount_table_once_a_listing():
    asked: list[str] = []
    mounts = _limits({"/m/": 100})
    limit_of = mounts.walk_limit
    assert limit_of is not None

    def walk_limit(path: str) -> int:
        asked.append(path)
        return limit_of(path)

    budget = WalkBudget(
        PathSpec.from_str_path("/m"), replace(mounts, walk_limit=walk_limit)
    )
    for directory in ("/m", "/m/a"):
        listed = await budget.listing(
            _forty_names, PathSpec.from_str_path(directory)
        )
        assert len(listed) == 40
    assert asked == ["/m", "/m/a"]
    assert budget.spent == {"/m": 80}


@pytest.mark.asyncio
async def test_first_directory_does_not_wait_for_a_stalled_sibling():
    mount = _Mount()
    stalled = asyncio.Event()
    closed = asyncio.Event()

    async def read(path, *, level=False):
        assert level
        if path.virtual == "/m":
            return {name: FileStat(name=name, type=DIR) for name in "ab"}
        if path.virtual == "/m/b":
            stalled.set()
            try:
                await asyncio.Event().wait()
            finally:
                closed.set()
        await stalled.wait()
        return {"leaf": FileStat(name="leaf", type=FILE)}

    async with aclosing(SiblingReads(lambda _: 2)) as reads:
        listing, _ = tree_walk(
            read, mount.readdir, mount.stat, False, reads=reads
        )
        await listing(PathSpec.from_str_path("/m"))
        assert await asyncio.wait_for(
            listing(PathSpec.from_str_path("/m/a")), 1
        ) == ["/m/a/leaf"]
    assert closed.is_set()


class _Levels:
    """Folders that list slowly, counting the listings open at once."""

    def __init__(self, tree: dict[str, list[str]]) -> None:
        self.tree = tree
        self.asked: list[str] = []
        self.open = 0
        self.peak = 0

    async def read_tree(
        self, path: PathSpec, *, limit=None, level=False, remaining_depth=1
    ):
        assert level
        self.asked.append(path.virtual)
        self.open += 1
        self.peak = max(self.peak, self.open)
        try:
            await asyncio.sleep(0)
            await asyncio.sleep(0)
        finally:
            self.open -= 1
        return {
            name.rstrip("/"): FileStat(
                name=name.rstrip("/"),
                type=DIR if name.endswith("/") else FILE,
            )
            for name in self.tree[path.virtual]
        }

    async def walked(
        self, reads: SiblingReads, root: str, skips: tuple[str, ...] = ()
    ) -> list[str]:
        """The folders a walk opens, in the order it does, which is its
        listings', passing over those named in ``skips``."""
        mount = _Mount()
        listing, stat = tree_walk(
            self.read_tree, mount.readdir, mount.stat, False, reads=reads
        )
        opened: list[str] = []
        waiting = [(root, 1)]
        while waiting:
            folder, depth = waiting.pop()
            opened.append(folder)
            below = []
            for child in await listing(PathSpec.from_str_path(folder)):
                row = await stat(PathSpec.from_str_path(child))
                name = child.rpartition("/")[2]
                if (
                    row.type is DIR
                    and name not in skips
                    and (reads.enters is None or reads.enters(child, row))
                    and (reads.maxdepth is None or depth < reads.maxdepth)
                ):
                    below.append((child, depth + 1))
            waiting.extend(reversed(below))
        assert not mount.calls
        return opened


def _folders(root: str, width: int, depth: int) -> dict[str, list[str]]:
    if not depth:
        return {root: ["leaf"]}
    tree = {root: [f"{chr(97 + i)}/" for i in range(width)]}
    for i in range(width):
        tree.update(_folders(f"{root}/{chr(97 + i)}", width, depth - 1))
    return tree


@pytest.mark.asyncio
@pytest.mark.parametrize("width", [1, 3, 8])
async def test_a_walk_lists_each_folder_once_and_no_wider_than_its_mount(
    width,
):
    levels = _Levels(_folders("/m", 5, 2))
    async with aclosing(SiblingReads(lambda _: width)) as reads:
        opened = await levels.walked(reads, "/m")
    assert opened == sorted(levels.tree)
    assert sorted(levels.asked) == opened
    assert levels.peak == width


@pytest.mark.asyncio
@pytest.mark.parametrize("by_name", [True, False])
async def test_a_walk_reads_ahead_in_the_order_it_opens_folders(by_name):
    # A search opens them as their folder lists them, by name or not.
    tree = _folders("/m", 5, 2)
    if not by_name:
        tree = {folder: names[::-1] for folder, names in tree.items()}
    levels = _Levels(tree)
    async with aclosing(SiblingReads(lambda _: 3, by_name=by_name)) as reads:
        opened = await levels.walked(reads, "/m")
    assert sorted(levels.asked) == sorted(opened) == sorted(tree)
    assert levels.peak == 3
    for folder in tree:
        asked, met = (
            [at for at in order if at.rpartition("/")[0] == folder]
            for order in (levels.asked, opened)
        )
        assert asked == met


@pytest.mark.asyncio
async def test_a_walk_reads_ahead_only_the_folders_it_opens():
    tree = _folders("/m", 3, 2)
    tree["/m"].append(".git/")
    levels = _Levels(tree)
    reads = SiblingReads(
        lambda _: 8,
        maxdepth=2,
        enters=lambda virtual, row: virtual not in ("/m/.git", "/m/b"),
    )
    async with aclosing(reads):
        opened = await levels.walked(reads, "/m")
    assert opened == ["/m", "/m/a", "/m/c"]
    assert sorted(levels.asked) == opened


@pytest.mark.asyncio
async def test_folders_a_walk_passes_over_leave_its_window_open():
    # An ignore file closes a folder only once its parent is listed, so the
    # window has listings the walk never takes.
    tree = _folders("/m", 20, 1)
    skips = tuple("abdefhijlm")
    for name in skips:
        tree.update(_folders(f"/m/{name}", 20, 1))
    levels = _Levels(tree)
    async with aclosing(SiblingReads(lambda _: 2)) as reads:
        opened = await levels.walked(reads, "/m", skips)
        assert len(reads.pending) <= 2 * LISTINGS_HELD + 1
    assert opened == [
        "/m",
        *(f"/m/{name}" for name in "cgknopqrst"),
    ]
    assert len(set(levels.asked)) == len(levels.asked)
    # Two read ahead, and the one the walk waits for beside them.
    assert levels.peak <= 3
    assert levels.open == 0


@pytest.mark.asyncio
async def test_a_walk_lets_go_of_the_listings_it_went_past(caplog):
    mount = _Mount()
    names = [f"f{i:02}" for i in range(40)]
    ended = asyncio.Event()

    async def read(path, *, level=False):
        assert level
        if path.virtual == "/m":
            return {name: FileStat(name=name, type=DIR) for name in names}
        if path.virtual == "/m/f01":
            raise eacces("/m/f01")
        if path.virtual == "/m/f02":
            try:
                await asyncio.Event().wait()
            finally:
                ended.set()
        return {"leaf": FileStat(name="leaf", type=FILE)}

    async with aclosing(SiblingReads(lambda _: 4)) as reads:
        listing, _ = tree_walk(
            read, mount.readdir, mount.stat, False, reads=reads
        )
        await listing(PathSpec.from_str_path("/m"))
        with caplog.at_level(logging.DEBUG):
            for name in ("f00", "f20", "f38"):
                assert await listing(PathSpec.from_str_path(f"/m/{name}")) == [
                    f"/m/{name}/leaf"
                ]
                for _ in range(50):
                    await asyncio.sleep(0)
        assert ended.is_set()
        assert not reads.pending.keys() & {"/m/f01", "/m/f02"}
    logged = [r for r in caplog.records if "went past" in r.getMessage()]
    assert [r.levelno for r in logged] == [logging.DEBUG]


@pytest.mark.asyncio
async def test_listings_the_walk_went_past_count_toward_what_it_holds():
    levels = _Levels(_folders("/m", 20, 1))
    mount = _Mount()
    held = 2 * LISTINGS_HELD
    async with aclosing(SiblingReads(lambda _: 2)) as reads:
        listing, _ = tree_walk(
            levels.read_tree, mount.readdir, mount.stat, False, reads=reads
        )
        await listing(PathSpec.from_str_path("/m"))
        for name in "afk":
            await listing(PathSpec.from_str_path(f"/m/{name}"))
            for _ in range(50):
                await asyncio.sleep(0)
            assert len(reads.pending) == held
    assert levels.open == 0


@pytest.mark.asyncio
async def test_an_abandoned_walk_holds_a_few_listings_and_ends_them():
    levels = _Levels(_folders("/m", 26, 2))
    mount = _Mount()
    async with aclosing(SiblingReads(lambda _: 2)) as reads:
        listing, _ = tree_walk(
            levels.read_tree, mount.readdir, mount.stat, False, reads=reads
        )
        await listing(PathSpec.from_str_path("/m"))
        await listing(PathSpec.from_str_path("/m/a"))
        for _ in range(50):
            await asyncio.sleep(0)
        # Those two, and what the walk may hold of the folders after them.
        assert len(levels.asked) == 2 + 2 * LISTINGS_HELD
        assert len(reads.pending) == 2 * LISTINGS_HELD
    assert not reads.pending
    assert levels.open == 0


def _says(answer: bool) -> Callable[[str], Awaitable[bool]]:
    async def says(_virtual: str) -> bool:
        return answer

    return says


def _specs(*paths: str) -> list[PathSpec]:
    return [PathSpec.from_str_path(path) for path in paths]


@pytest.mark.asyncio
async def test_a_walk_reads_on_into_its_next_operands():
    names = [f"/m/{name}" for name in "abcdef"]
    tree = {}
    for name in names:
        tree.update(_folders(name, 2, 2))
    levels = _Levels(tree)
    async with aclosing(
        SiblingReads(lambda _: 4, _specs(*names), maxdepth=2)
    ) as reads:
        for root in names:
            assert await levels.walked(reads, root) == [
                root,
                f"{root}/a",
                f"{root}/b",
            ]
    assert len(levels.asked) == len(set(levels.asked)) == 18
    assert levels.peak == 4


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "roots",
    [
        ("/m", "/m/a"),
        ("/m/a", "/m"),
        ("/m/b", "/m/a", "/m/b"),
        ("/m/c", "/m/a", "/m/b"),
    ],
)
async def test_operands_that_overlap_are_each_walked_in_full(roots):
    tree = _folders("/m", 3, 2)
    levels = _Levels(tree)
    async with aclosing(SiblingReads(lambda _: 4, _specs(*roots))) as reads:
        for root in roots:
            assert await levels.walked(reads, root) == sorted(
                folder
                for folder in tree
                if folder == root or folder.startswith(f"{root}/")
            )
        # A folder two operands hold is listed for each of them, never more.
        assert not reads.pending
    walked = [
        f for root in roots for f in tree if f"{f}/".startswith(f"{root}/")
    ]
    assert sorted(levels.asked) == sorted(walked)


@pytest.mark.asyncio
async def test_operand_stats_go_out_a_window_at_a_time():
    asked: list[str] = []

    async def stat(path: PathSpec) -> FileStat:
        asked.append(path.virtual)
        if path.virtual == "/m/b":
            raise eacces(path.virtual)
        kind = FILE if path.virtual == "/m/c" else DIR
        return FileStat(name=path.virtual[-1], type=kind)

    paths = _specs(*(f"/m/{name}" for name in "abcde"))
    reads = SiblingReads(lambda _: 3)
    stated = reads.stats(stat, paths)
    assert (await stated(paths[0])).type is DIR
    assert asked == ["/m/a", "/m/b", "/m/c"]
    with pytest.raises(PermissionError):
        await stated(paths[1])
    assert (await stated(paths[2])).type is FILE
    assert len(asked) == 3
    assert (await stated(paths[4])).type is DIR
    # One the command passed over is asked for only if it comes back to it.
    assert asked == ["/m/a", "/m/b", "/m/c", "/m/e"]
    assert (await stated(paths[0])).type is DIR
    assert len(asked) == 5
    assert [spec.virtual for spec in reads.operands] == ["/m/a", "/m/e"]


@pytest.mark.asyncio
async def test_an_operand_the_walk_leaves_closed_is_not_read_ahead():
    async def stat(path: PathSpec) -> FileStat:
        return FileStat(name=path.virtual[-1], type=DIR)

    paths = _specs(*(f"/m/{name}" for name in "abc"))
    reads = SiblingReads(lambda _: 3)
    stated = reads.stats(stat, paths, lambda virtual, row: row.name != "b")
    for path in paths:
        assert (await stated(path)).type is DIR
    assert [spec.virtual for spec in reads.operands] == ["/m/a", "/m/c"]


def _answers(
    row: FileStat | None,
) -> Callable[[PathSpec], Awaitable[FileStat]]:
    async def stat(path: PathSpec) -> FileStat:
        await asyncio.sleep(0)
        if row is None:
            raise enoent(path)
        return row

    return stat


@pytest.mark.asyncio
async def test_a_lone_operands_stat_goes_out_with_the_walks_first_read():
    levels = _Levels({"/m": ["a/", "f"], "/m/a": ["leaf"]})
    asked = asyncio.Event()

    async def read_tree(path, **options):
        asked.set()
        return await levels.read_tree(path, **options)

    async def stat(_path):
        # Only the read below the operand lets its stat go on.
        await asked.wait()
        return FileStat(name="m", type=DIR)

    operand = PathSpec.from_str_path("/m")
    first = FirstRead(read_tree, _VIEW, whole=False)
    async with aclosing(SiblingReads(lambda _: 4, first=first)) as reads:
        row = await reads.stats(stat, [operand])(operand)
        assert row is not None and row.type is DIR
        assert levels.asked == ["/m"]
        assert await levels.walked(reads, "/m") == ["/m", "/m/a"]
    assert levels.asked == ["/m", "/m/a"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "opens", "asked"),
    [(DIR, True, 1), (DIR, False, 2), (FILE, True, 2), (None, True, 2)],
)
async def test_a_first_read_is_kept_only_for_a_folder_the_walk_opens(
    kind, opens, asked
):
    levels = _Levels({"/m": ["f"]})
    row = None if kind is None else FileStat(name="m", type=kind)
    operand = PathSpec.from_str_path("/m")
    first = FirstRead(levels.read_tree, _VIEW, whole=False)
    stated = first.beside(_answers(row), operand, lambda _virtual, _row: opens)
    if kind is None:
        with pytest.raises(FileNotFoundError):
            await stated(operand)
    else:
        assert await stated(operand) is row
    assert levels.asked == ["/m"]
    # The walk's read of it, had it opened one that was dropped.
    assert await first.read_tree(operand, level=True) is not None
    assert len(levels.asked) == asked
    await first.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("view", "options"),
    [
        # A stat that costs no call tells first.
        (replace(_VIEW, keeps_stat=_says(True)), {}),
        # So does a mount that may refuse the walk.
        (None, {"asks_mount": True}),
        (_VIEW, {"asks_mount": True}),
        (replace(_VIEW, answers=lambda *_: True), {"asks_mount": True}),
    ],
)
async def test_nothing_is_read_beside_a_stat_that_tells_first(view, options):
    levels = _Levels({"/m": ["f"]})
    operand = PathSpec.from_str_path("/m")
    first = FirstRead(levels.read_tree, view, whole=False, **options)
    row = FileStat(name="m", type=DIR)
    assert await first.beside(_answers(row), operand)(operand) is row
    assert levels.asked == []


# A file has nothing to read below it, and a name with an extension is most
# likely a file's.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("word", "asked"),
    [
        ("a.txt", []),
        ("../b.tar.gz", []),
        ("a", ["/m"]),
        ("a.d/", ["/m"]),
        ("a.d/b", ["/m"]),
        (".git", ["/m"]),
        (".", ["/m"]),
        ("..", ["/m"]),
        ("", ["/m"]),
    ],
)
async def test_a_word_with_an_extension_waits_for_its_stat(word, asked):
    levels = _Levels({"/m": ["f"]})
    operand = replace(PathSpec.from_str_path("/m"), raw_path=word)
    first = FirstRead(levels.read_tree, _VIEW, whole=False)
    row = FileStat(name="m", type=DIR)
    assert await first.beside(_answers(row), operand)(operand) is row
    assert levels.asked == asked
    # A folder after all is read as the walk opens it, and once.
    assert await first.read_tree(operand, level=True) is not None
    assert levels.asked == ["/m"]
    await first.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("view", "options", "call"),
    [
        (_VIEW, {"whole": True}, {}),
        (_VIEW, {"whole": True, "limit": -1}, {"limit": -1}),
        # A walk that counts nothing is not held to the mount's limit.
        (replace(_VIEW, walk_limit=lambda _: 9), {"whole": True}, {}),
        (
            replace(_VIEW, walk_limit=lambda _: 9),
            {"whole": False, "depth": 3, "budgeted": True},
            {"limit": 10, "level": True, "remaining_depth": 3},
        ),
        (
            replace(_VIEW, answers=lambda *_: False, keeps_stat=_says(False)),
            {"whole": False, "depth": 1, "asks_mount": True},
            {"level": True},
        ),
    ],
)
async def test_a_first_read_answers_the_call_the_walk_makes(
    view, options, call
):
    calls: list[dict] = []

    async def read_tree(path, **given):
        calls.append(given)
        return {}

    operand = PathSpec.from_str_path("/m")
    first = FirstRead(read_tree, view, **options)
    row = FileStat(name="m", type=DIR)
    await first.beside(_answers(row), operand)(operand)
    assert calls == [call]
    # Another call is the mount's to answer, and so is a second one.
    await first.read_tree(operand, limit=1)
    await first.read_tree(operand, **call)
    assert calls == [call, {"limit": 1}]
    await first.read_tree(operand, **call)
    assert calls == [call, {"limit": 1}, call]


@pytest.mark.asyncio
async def test_a_first_read_is_let_go_of_once_the_walk_has_it():
    class Rows(dict):
        pass

    async def read_tree(path, **options):
        return Rows()

    operand = PathSpec.from_str_path("/m")
    first = FirstRead(read_tree, _VIEW, whole=True)
    row = FileStat(name="m", type=DIR)
    await first.beside(_answers(row), operand)(operand)
    held = weakref.ref(await first.read_tree(operand))
    gc.collect()
    assert held() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("opens", [True, False])
async def test_a_first_read_that_fails_fails_the_walks(opens):
    unread: list[dict] = []
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda _, context: unread.append(context))

    async def read_tree(path, **options):
        raise eacces(path)

    operand = PathSpec.from_str_path("/m")
    first = FirstRead(read_tree, _VIEW, whole=True)
    row = FileStat(name="m", type=DIR)
    await first.beside(_answers(row), operand, lambda *_: opens)(operand)
    if opens:
        with pytest.raises(PermissionError):
            await first.read_tree(operand)
    await first.aclose()
    del first
    gc.collect()
    assert unread == []


class _Subtrees:
    """Operands read whole, each answering ``rows`` entries."""

    def __init__(self, rows: dict[str, int]) -> None:
        self.rows = rows
        self.asked: list[tuple[str, int | None]] = []
        self.rounds = 0
        self._landing: asyncio.Future[None] | None = None

    async def read_tree(self, path, *, limit=None, level=False):
        assert not level
        self.asked.append((path.virtual, limit))
        if self._landing is None:
            self.rounds += 1
            self._landing = asyncio.get_running_loop().create_future()
            self._lands = asyncio.create_task(self._land())
        await self._landing
        size = self.rows[path.virtual]
        if limit is not None and size > limit:
            return None
        return {
            f"f{at:05}": FileStat(name=f"f{at:05}", type=FILE)
            for at in range(size)
        }

    async def _land(self) -> None:
        # A round takes every read asked for before the loop has no more.
        for _ in range(50):
            await asyncio.sleep(0)
        assert self._landing is not None
        self._landing.set_result(None)
        self._landing = None


@pytest.mark.asyncio
async def test_operands_read_whole_are_read_ahead_once_one_answers():
    names = [f"/m/{name}" for name in "abcdefghij"]
    mount = _Mount()
    subtrees = _Subtrees(dict.fromkeys(names, 3))
    async with aclosing(
        SiblingReads(lambda _: 8, _specs(*names), whole=True)
    ) as reads:
        listing, _ = tree_walk(
            subtrees.read_tree, mount.readdir, mount.stat, reads=reads
        )
        for name in names:
            assert len(await listing(PathSpec.from_str_path(name))) == 3
    assert [name for name, _ in subtrees.asked] == names
    assert subtrees.rounds == 3


@pytest.mark.asyncio
async def test_a_large_operand_ends_the_reading_ahead():
    names = [f"/m/{name}" for name in "abcdef"]
    mount = _Mount()
    subtrees = _Subtrees(dict.fromkeys(names, WALK_ROWS + 1))
    async with aclosing(
        SiblingReads(lambda _: 8, _specs(*names), whole=True)
    ) as reads:
        listing, _ = tree_walk(
            subtrees.read_tree, mount.readdir, mount.stat, reads=reads
        )
        for name in names:
            found = await listing(PathSpec.from_str_path(name))
            assert len(found) == WALK_ROWS + 1
    # Only the second was read ahead, and then again without the bound.
    assert subtrees.asked == [
        ("/m/a", None),
        ("/m/b", WALK_ROWS),
        *((name, None) for name in names[1:]),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("limit", "asked"),
    [(5, 5), (WALK_ROWS + 9, WALK_ROWS), (None, WALK_ROWS)],
)
async def test_an_operand_is_read_ahead_no_further_than_the_walk_reads(
    limit, asked
):
    names = [f"/m/{name}" for name in "abc"]
    mount = _Mount()
    subtrees = _Subtrees(dict.fromkeys(names, 3))
    async with aclosing(
        SiblingReads(lambda _: 8, _specs(*names), whole=True)
    ) as reads:
        listing, _ = tree_walk(
            subtrees.read_tree, mount.readdir, mount.stat, reads=reads
        )
        for name in names:
            found = await listing(PathSpec.from_str_path(name), limit=limit)
            assert len(found) == 3
    assert subtrees.asked == [
        ("/m/a", limit),
        ("/m/b", asked),
        ("/m/c", asked),
    ]


@pytest.mark.parametrize(
    ("mounts", "local"),
    [
        (None, False),
        (_VIEW, False),
        (replace(_VIEW, local=lambda path: path.startswith("/disk")), True),
    ],
)
def test_only_a_mount_with_its_own_store_lists_locally(mounts, local):
    assert lists_locally(mounts, PathSpec.from_str_path("/disk/a")) is local
    assert not lists_locally(mounts, PathSpec.from_str_path("/s3/a"))
