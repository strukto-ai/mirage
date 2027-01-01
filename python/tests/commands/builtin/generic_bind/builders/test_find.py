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

from mirage import ReadDirOptions
from mirage.cache.index import IndexConfig
from mirage.core.object_store.fs.readdir import walk_key
from mirage.policy.base import Policy
from mirage.policy.types import VfsContext
from mirage.types import (
    DirListing,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
    ReadPolicy,
    ReadSpec,
)
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.spec import Mount
from mirage.workspace.planner.constants import WALK_ROWS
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

    read_tree = VFS.read_tree
    walk_limit = 2

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[int | None] = []
        self._store.dirs.add("/d")
        for name in ("a", "b", "c"):
            self._store.files[f"/d/{name}"] = b""

    async def readdir(self, path, *, options=ReadDirOptions()):
        self.asked.append(options.limit)
        return await super().readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["find /ram/d -maxdepth 1", "tree /ram/d"])
async def test_a_walk_hands_its_listing_the_limit(line):
    vfs = AskedRAM()
    with Workspace({"/ram/": vfs}) as ws:
        await ws.shell(line)
    assert vfs.asked == [3]


class DepthRAM(RAMVFS):
    walk_limit = 1000

    def __init__(self, *, seed: bool = False) -> None:
        super().__init__()
        self.seed = seed
        self.asked: list[tuple[str, ReadDirOptions]] = []
        self._store.dirs.update(
            {"/d", "/d/a", "/d/a/deep", "/d/b", "/d/c", "/d/c/deep"}
        )
        self._store.files.update({"/d/a/deep/end": b"", "/d/c/deep/end": b""})

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> list[FileStat] | DirListing:
        self.asked.append((path.virtual, options))
        rows = await super().readdir(path)
        if self.seed and path.vfs_path == "d" and options.remaining_depth > 1:
            children = await super().readdir(
                PathSpec.from_str_path(path.child("a"), "d/a")
            )
            return DirListing(rows, seeds={"a": children, "b": []})
        return rows


@pytest.mark.asyncio
@pytest.mark.parametrize("read", [None, ReadSpec(policy=ReadPolicy.FRESH)])
async def test_find_hands_each_missed_directory_its_frame_depth(read):
    provider = DepthRAM()
    mount = Mount(provider, index=IndexConfig(ttl=600), read=read)
    with Workspace({"/m": mount}) as ws:
        output = await ws.shell("find /m/d -maxdepth 0")
        assert (output.stdout, output.stderr, output.exit_code) == (
            b"/m/d\n",
            None,
            0,
        )
        assert provider.asked == []
        await ws.readdir("/m/d")
        assert provider.asked == [("/m/d", ReadDirOptions())]
        provider.asked.clear()

        output = await ws.shell("find /m/d -maxdepth 3")
        assert (output.stdout, output.stderr, output.exit_code) == (
            b"/m/d\n/m/d/a\n/m/d/a/deep\n/m/d/a/deep/end\n/m/d/b\n"
            b"/m/d/c\n/m/d/c/deep\n/m/d/c/deep/end\n",
            None,
            0,
        )
        expected = {
            "/m/d/a": 2,
            "/m/d/a/deep": 1,
            "/m/d/b": 2,
            "/m/d/c": 2,
            "/m/d/c/deep": 1,
        }
        if read is not None:
            expected["/m/d"] = 3
        assert {
            path: opts.remaining_depth for path, opts in provider.asked
        } == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("read", [None, ReadSpec(policy=ReadPolicy.FRESH)])
async def test_find_reuses_only_the_complete_descendant_listings(read):
    provider = DepthRAM(seed=True)
    mount = Mount(provider, index=IndexConfig(ttl=600), read=read)
    with Workspace({"/m": mount}) as ws:
        output = await ws.shell("find /m/d -maxdepth 2")
        assert (output.stdout, output.stderr, output.exit_code) == (
            b"/m/d\n/m/d/a\n/m/d/a/deep\n/m/d/b\n/m/d/c\n/m/d/c/deep\n",
            None,
            0,
        )
        assert provider.asked[0] == (
            "/m/d",
            ReadDirOptions(limit=1001, remaining_depth=2),
        )
        assert [path for path, _ in provider.asked] == ["/m/d", "/m/d/c"]

        output = await ws.shell("find /m/d -maxdepth 3 -name end -print")
        assert (output.stdout, output.stderr, output.exit_code) == (
            b"/m/d/a/deep/end\n/m/d/c/deep/end\n",
            None,
            0,
        )
        deeper = {path for path, _ in provider.asked[2:]}
        assert {"/m/d/a/deep", "/m/d/c/deep"} <= deeper
        if read is None:
            assert len(deeper) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before",
    [
        "echo hi > /note.txt",
        "echo hi > /dev/null",
        "mkdir /d",
        "touch /t; chmod 600 /t",
    ],
)
async def test_find_hands_the_depth_on_after_a_write_elsewhere(before):
    provider = DepthRAM(seed=True)
    with Workspace(
        {
            "/": Mount(RAMVFS(), mode=MountMode.WRITE),
            "/m": Mount(provider, index=IndexConfig(ttl=600)),
        }
    ) as ws:
        assert (await ws.shell(before)).exit_code == 0
        output = await ws.shell("find /m/d -maxdepth 2")
    assert output.stdout == (
        b"/m/d\n/m/d/a\n/m/d/a/deep\n/m/d/b\n/m/d/c\n/m/d/c/deep\n"
    )
    assert [(path, opts.remaining_depth) for path, opts in provider.asked] == [
        ("/m/d", 2),
        ("/m/d/c", 1),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, ttl",
    [
        ("ls /m/d", 600),
        ("find /m/d -maxdepth 1", 600),
        ("find -H /m/d -maxdepth 3", 600),
        ("find -L /m/d -maxdepth 3", 600),
        ("find /m/d -xdev -maxdepth 3", 600),
        ("find /m/d -maxdepth 3 -empty", 600),
        ("find /m/d -maxdepth 3 -name b -prune", 600),
        ("find /m/d -maxdepth 3 -name deep -quit", 600),
        ("find /m/d -maxdepth 3", 0),
    ],
)
async def test_find_uses_ordinary_options_without_safe_depth(line, ttl):
    provider = DepthRAM()
    with Workspace({"/m": Mount(provider, index=IndexConfig(ttl=ttl))}) as ws:
        output = await ws.shell(line)
    assert (output.stderr, output.exit_code) == (None, 0)
    assert provider.asked and all(
        opts.remaining_depth == 1 for _, opts in provider.asked
    )


class ObserveReads(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> None:
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize("policy", [None, ObserveReads()])
async def test_find_hints_respect_session_visibility_and_listing_policies(
    policy,
):
    provider = DepthRAM()
    with Workspace(
        {"/m": Mount(provider, index=IndexConfig(ttl=600))},
        policies=[] if policy is None else [policy],
    ) as ws:
        if policy is None:
            ws.create_session(
                "veiled", profile={"paths": {"hide": ["/m/d/a"]}}
            )
        output = await ws.shell(
            "find /m/d -maxdepth 2",
            session_id="veiled" if policy is None else None,
        )
    visible = b"" if policy is None else b"/m/d/a\n/m/d/a/deep\n"
    assert (output.stdout, output.stderr, output.exit_code) == (
        b"/m/d\n" + visible + b"/m/d/b\n/m/d/c\n/m/d/c/deep\n",
        None,
        0,
    )
    assert provider.asked[0] == (
        "/m/d",
        ReadDirOptions(limit=None if policy is None else 1001),
    )
    assert all(opts.remaining_depth == 1 for _, opts in provider.asked)


@pytest.mark.asyncio
async def test_find_keeps_namespace_boundaries_and_resets_at_a_new_operand():
    parent = DepthRAM()
    child = DepthRAM()
    parent._store.dirs.update({"/else", "/else/deep"})
    with Workspace(
        {
            "/m": Mount(
                parent, mode=MountMode.WRITE, index=IndexConfig(ttl=600)
            ),
            "/m/d/nested": Mount(child, index=IndexConfig(ttl=600)),
        }
    ) as ws:
        output = await ws.shell("find /m/d -maxdepth 3")
        assert (output.stderr, output.exit_code) == (None, 0)
        assert b"/m/d/nested/d/a\n" in output.stdout
        assert parent.asked[0] == ("/m/d", ReadDirOptions(limit=1001))
        assert child.asked[0][0] == "/m/d/nested"
        assert child.asked[0][1].remaining_depth == 2
        assert (await ws.shell("ln -s /m/else /m/alias")).exit_code == 0

        child.asked.clear()
        output = await ws.shell("find /m/alias/deep /m/d/nested/d -maxdepth 3")
        assert (output.stderr, output.exit_code) == (None, 0)
        assert b"/m/alias/deep\n" in output.stdout
        assert ("/m/else/deep", ReadDirOptions(limit=1001)) in parent.asked
        assert b"/m/d/nested/d/a/deep/end\n" in output.stdout
        assert ("/m/d/nested/d/a", 2) in [
            (path, opts.remaining_depth) for path, opts in child.asked
        ]


class WalkedRAM(RAMVFS):
    """A RAM mount that streams its subtree a row at a time, noting each
    row a walk pulls, with no walk limit unless a test sets one."""

    def __init__(self, extra: int = 0) -> None:
        super().__init__()
        self.walk_limit = -1
        self.pulled: list[str] = []
        self._store.dirs.update({"/d", "/d/a"})
        for name in ("/d/a/x", "/d/b", "/d/c"):
            self._store.files[name] = b"x"
        for i in range(extra):
            self._store.files[f"/d/a/z{i:05}"] = b"x"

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
async def test_streamed_walk_charges_later_siblings_before_descending() -> (
    None
):
    vfs = WalkedRAM(WALK_ROWS + 100)
    vfs.walk_limit = WALK_ROWS + 1
    with Workspace({"/ram/": vfs}) as ws:
        io = await ws.shell("find /ram/d -type f")
        files = (await io.stdout_str()).splitlines()
        assert len(files) == WALK_ROWS
        assert files[0] == "/ram/d/a/x"
        assert files[-3:] == [
            f"/ram/d/a/z{WALK_ROWS - 4:05}",
            "/ram/d/b",
            "/ram/d/c",
        ]
        assert io.exit_code == 1
        assert f"stopped after {WALK_ROWS + 1} files" in await io.stderr_str()
        assert len(vfs.pulled) == WALK_ROWS + 1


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
