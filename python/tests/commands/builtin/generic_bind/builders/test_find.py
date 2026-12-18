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

from collections.abc import AsyncIterator
from typing import Any

import pytest

from mirage.core.object_store.readdir import walk_key
from mirage.types import FileStat, FileType, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.answers import Answers, run_generic

TREE = {
    "/mnt": ["/mnt/table1", "/mnt/notes.txt"],
    "/mnt/table1": ["/mnt/table1/rows.jsonl"],
}

DIRS = {"/mnt", "/mnt/table1"}


async def _readdir(path: PathSpec) -> list[str]:
    return TREE.get(path.virtual.rstrip("/") or "/", [])


def _mount(stat_calls: list[str], read_tree: Any = None) -> Answers:
    async def stat(path: PathSpec) -> FileStat:
        stat_calls.append(path.virtual)
        if (
            path.virtual not in TREE
            and path.virtual not in TREE.get("/mnt", [])
            and path.virtual != "/mnt/table1/rows.jsonl"
        ):
            raise FileNotFoundError(path.virtual)
        if path.virtual in DIRS:
            return FileStat(
                name=path.virtual,
                type=FileType.DIRECTORY,
                modified="2099-01-01T00:00:00+00:00",
            )
        return FileStat(
            type=FileType.FILE,
            name=path.virtual,
            size=3,
            modified="2099-01-01T00:00:00+00:00",
        )

    answers: dict[str, Any] = {"readdir": _readdir, "stat": stat}
    if read_tree is not None:
        answers["read_tree"] = read_tree
    return Answers("/mnt/", **answers)


def _root() -> PathSpec:
    return PathSpec(
        virtual="/mnt", directory="/mnt", resolved=False, vfs_path=""
    )


async def _lines(
    mount: Answers, roots: list[PathSpec], texts: list[str] | None = None
) -> list[str]:
    out, _io = await run_generic("find", mount, roots, texts or [])
    return out.decode().splitlines()


@pytest.mark.asyncio
async def test_walk_stats_children_to_classify():
    stat_calls: list[str] = []
    lines = await _lines(_mount(stat_calls), [_root()])
    assert "/mnt/notes.txt" in lines
    assert "/mnt/table1/rows.jsonl" in lines
    assert "/mnt/table1" in lines
    # classification comes from stat, an index lookup right after readdir
    assert len(stat_calls) > 1


@pytest.mark.asyncio
async def test_walk_honors_multiple_start_points():
    roots = [
        PathSpec(
            virtual="/mnt/table1",
            directory="/mnt/table1",
            resolved=False,
            vfs_path="table1",
        ),
        PathSpec(
            virtual="/mnt/notes.txt",
            directory="/mnt",
            resolved=False,
            vfs_path="notes.txt",
        ),
    ]
    lines = await _lines(_mount([]), roots)
    # GNU find walks every start point in operand order
    assert "/mnt/table1/rows.jsonl" in lines
    assert "/mnt/notes.txt" in lines
    assert lines.index("/mnt/table1/rows.jsonl") < lines.index(
        "/mnt/notes.txt"
    )


def _tree() -> dict[str, FileStat]:
    return {
        "notes.txt": FileStat(
            type=FileType.FILE,
            name="notes.txt",
            size=3,
            modified="2099-01-01T00:00:00+00:00",
        ),
        "table1": FileStat(
            name="table1",
            type=FileType.DIRECTORY,
            modified="2099-01-01T00:00:00+00:00",
        ),
        "table1/rows.jsonl": FileStat(
            type=FileType.FILE,
            name="rows.jsonl",
            size=3,
            modified="2099-01-01T00:00:00+00:00",
        ),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "texts, trees",
    [([], ["/mnt"]), (["-maxdepth", "1"], ["level /mnt"])],
    ids=["unbounded", "maxdepth-lists-its-levels"],
)
async def test_find_reads_the_tree_in_one_call(texts, trees):
    asked: list[str] = []
    stats: list[str] = []

    async def read_tree(
        path: PathSpec, level: bool = False
    ) -> dict[str, FileStat]:
        asked.append(f"level {path.virtual}" if level else path.virtual)
        return {
            key: row
            for key, row in _tree().items()
            if not level or "/" not in key
        }

    whole = await _lines(_mount(stats, read_tree), [_root()], texts)
    assert whole == await _lines(_mount([]), [_root()], texts)
    assert asked == trees
    assert stats == ["/mnt"]


class AskedRAM(RAMVFS):
    """A RAM mount held to two files, with no tree read, noting the limit
    each listing is handed."""

    read_tree = BaseVFS.read_tree
    walk_limit = 2

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[int | None] = []
        self._store.dirs.add("/d")
        for name in ("a", "b", "c"):
            self._store.files[f"/d/{name}"] = b""

    async def readdir(self, path, limit=None):
        self.asked.append(limit)
        return await super().readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["find /ram/d -maxdepth 1", "tree /ram/d"])
async def test_a_walk_hands_its_listing_the_limit(line):
    vfs = AskedRAM()
    with Workspace({"/ram/": vfs}) as ws:
        await ws.shell(line)
    assert vfs.asked == [3]


class WalkedRAM(RAMVFS):
    """A RAM mount that streams its subtree a row at a time, noting each
    row a walk pulls, with no walk limit unless a test sets one."""

    def __init__(self) -> None:
        super().__init__()
        self.walk_limit = -1
        self.pulled: list[str] = []
        self._store.dirs.update({"/d", "/d/a"})
        for name in ("/d/a/x", "/d/b", "/d/c"):
            self._store.files[name] = b"x"

    def walk_tree(
        self, path: PathSpec
    ) -> AsyncIterator[list[tuple[str, FileStat]]]:
        return self._rows(path.mount_path.rstrip("/") + "/")

    async def _rows(
        self, below: str
    ) -> AsyncIterator[list[tuple[str, FileStat]]]:
        rows = [
            (
                key[len(below) :],
                FileStat(name=key.rsplit("/", 1)[-1], type=FileType.DIRECTORY),
            )
            for key in self._store.dirs
            if key.startswith(below)
        ] + [
            (
                key[len(below) :],
                FileStat(
                    name=key.rsplit("/", 1)[-1],
                    type=FileType.FILE,
                    size=len(data),
                ),
            )
            for key, data in self._store.files.items()
            if key.startswith(below)
        ]
        for rel, row in sorted(rows, key=lambda item: walk_key(item[0])):
            self.pulled.append(rel)
            yield [(rel, row)]


@pytest.mark.asyncio
async def test_find_takes_a_streamed_walk_no_further_than_it_reads():
    vfs = WalkedRAM()
    with Workspace({"/ram/": vfs}) as ws:
        io = await ws.shell("find /ram/d -name b -print -quit")
        assert await io.stdout_str() == "/ram/d/b\n"
        assert vfs.pulled == ["a", "a/x", "b"]
        io = await ws.shell("find /ram/d -type f")
        assert await io.stdout_str() == "/ram/d/a/x\n/ram/d/b\n/ram/d/c\n"


@pytest.mark.asyncio
async def test_find_lists_a_pruning_walk_folder_by_folder():
    """A stream would hand every row under a pruned folder before the
    names past it; a walk that prunes lists folder by folder, never
    opening the folder it prunes."""
    vfs = WalkedRAM()
    with Workspace({"/ram/": vfs}) as ws:
        io = await ws.shell("find /ram/d -name a -prune -o -print")
        assert await io.stdout_str() == "/ram/d\n/ram/d/b\n/ram/d/c\n"
        assert vfs.pulled == []
        io = await ws.shell("find /ram/d -depth -name a -prune -o -print")
        assert vfs.pulled == ["a", "a/x", "b", "c"]


@pytest.mark.asyncio
async def test_find_lists_a_capped_walk_folder_by_folder():
    """A stream read in the walk's order would read all of a skipped
    folder to reach the next name, so a walk the limit caps lists each
    folder instead, as far as the limit lets it."""
    vfs = WalkedRAM()
    vfs.walk_limit = 2
    with Workspace({"/ram/": vfs}) as ws:
        io = await ws.shell("find /ram/d -name b -print -quit")
        assert await io.stdout_str() == "/ram/d/b\n"
        assert vfs.pulled == []
