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
import errno
import posixpath
from contextlib import aclosing
from dataclasses import replace

import pytest

from mirage.cache.index import NULL_INDEX
from mirage.commands.builtin.constants import WALK_ROWS
from mirage.commands.builtin.utils.tree import (
    SiblingReads,
    WalkBudget,
    defer_subtrees,
    tree_walk,
)
from mirage.errors.fs import enotdir, enotsup, walk_declined
from mirage.errors.types import WalkLimitError
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.view.types import MountView
from mirage.workspace import Workspace

FILE = FileType.FILE
DIR = FileType.DIRECTORY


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

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        if level:
            return {"sub": FileStat(name="sub", type=DIR)}
        if path.virtual == "/m":
            return {"sub": FileStat(name="sub", type=DIR), "sub/leaf": row}
        return {"leaf": row}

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
async def test_a_walk_holds_no_subtree_past_walk_rows():
    calls = []
    leaf = FileStat(name="f0", type=FILE, size=1)
    rows = {f"f{i}": replace(leaf, name=f"f{i}") for i in range(WALK_ROWS + 1)}

    async def read_tree(path, *, limit=None, level=False):
        calls.append((path.virtual, limit, level))
        return {"f0": leaf} if level else rows

    mount = _Mount()
    readdir, stat = tree_walk(read_tree, mount.readdir, mount.stat)
    assert await readdir(PathSpec.from_str_path("/m")) == ["/m/f0"]
    assert (await stat(PathSpec.from_str_path("/m/f0"))).size == 1
    assert calls == [("/m", WALK_ROWS, False), ("/m", None, True)]
    assert not mount.calls


@pytest.mark.asyncio
async def test_a_folder_wider_than_walk_rows_is_listed_whole_from_its_level():
    # A listing is one list, so the level of a folder wider than the window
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
    assert calls == [("/m", WALK_ROWS, False), ("/m", None, True)]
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
    assert calls == [("/m", None, False)]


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
async def test_a_level_that_gives_way_is_asked_once():
    mount = _Mount()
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
    refused = replace(PathSpec.from_str_path("/m/e"), walk_error="ENOENT")
    await stat(refused)
    await readdir(refused)
    assert mount.asked == ["/m", "/m/a", "/m/e"]
    assert mount.calls == ["stat /m/a", "stat /m/e"]


class GuardedRAM(RAMVFS):
    """A RAM mount that refuses every full walk, keeping its reads."""

    def __init__(self) -> None:
        super().__init__()
        self.scans: list[str] = []
        self.reads: list[str] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.virtual)
        return await super().read(path, offset, size)

    async def before_full_walk(self, path, *, files=None, index=NULL_INDEX):
        self.scans.append(path.virtual)
        raise ValueError(f"{files} files in scope, narrow the path")


async def _guarded(line: str) -> tuple[GuardedRAM, bytes, bytes, int]:
    vfs = GuardedRAM()
    vfs._store.dirs.update({"/d", "/d/sub", "/e"})
    vfs._store.files.update(
        {"/d/a.txt": b"ada\n", "/d/sub/b.txt": b"bob\n", "/e/a.txt": b"x\n"}
    )
    ws = Workspace({"/g/": vfs, "/out/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(line)
        stdout = await result.stdout_str()
        return vfs, stdout.encode(), result.stderr or b"", result.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "tar -cf /out/a.tar /g/d",
        "tar -cf - /g/d",
        "zip -qr /out/a.zip /g/d",
        "cp -r /g/d /out/c",
        "cp -r /g/d /g/c",
        "mv /g/d /out/m",
        "diff -r /g/d /g/e",
        "rm -r /g/d",
    ],
)
async def test_a_command_reading_a_whole_directory_asks_first(line):
    vfs, _, stderr, code = await _guarded(line)
    name = line.split()[0]
    assert vfs.scans and vfs.reads == []
    assert stderr == f"{name}: 2 files in scope, narrow the path\n".encode()
    assert code != 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, out",
    [
        (
            "printf x > /out/t; cp -rb -T /g/d /out/t; cat /out/t; ls /out",
            "xt\n",
        ),
        ("mkdir /out/t; mv -T /g/d /out/t; ls -d /out/t", "/out/t\n"),
        ("rm -rf /g/d; ls /g/d", "a.txt\nsub\n"),
    ],
)
async def test_a_refused_tree_copy_leaves_the_destination_alone(line, out):
    _, stdout, stderr, _ = await _guarded(line)
    assert stdout == out.encode()
    assert stderr.endswith(b"2 files in scope, narrow the path\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /g/d/a.txt",
        "find /g/d",
        "ls -R /g/d",
        "du -a /g/d",
        "cp /g/d/a.txt /out/a.txt",
        "zip -q /out/a.zip /g/d/a.txt",
        "grep ada /g/d/a.txt",
        "rg --files --sort path /g/d /out",
    ],
)
async def test_a_command_reading_named_files_asks_nothing(line):
    vfs, _, stderr, code = await _guarded(line)
    assert (vfs.scans, stderr, code) == ([], b"", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["grep -r ada /g/d", "rg ada /g/d", "rg --sort modified ada /g/d /out"],
)
async def test_a_search_stops_at_the_limit_rather_than_asking(line):
    vfs, stdout, stderr, code = await _guarded(line)
    assert (vfs.scans, stdout, stderr, code) == (
        [],
        b"/g/d/a.txt:ada\n",
        b"",
        0,
    )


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


STOP = "stopped after {} files (walk_limit); narrow the path"


async def _forty_names(path: PathSpec, limit: int | None = None) -> list[str]:
    return [f"{path.virtual}/{i}" for i in range(40)]


def test_a_walk_budget_stops_once_spent_and_opens_nothing_more():
    budget = WalkBudget(PathSpec.from_str_path("/m/d"), _limits({"/m/": 2}))
    assert [budget.spend("/m/d") for _ in range(3)] == [True, True, False]
    assert not budget.opens("/m/d/sub")
    assert budget.stopped == [f"/m/d: {STOP.format(2)}"]


def test_a_walk_budget_charges_each_mount_under_its_own_root():
    budget = WalkBudget(
        PathSpec.from_str_path("/"), _limits({"/": -1, "/m/": 2, "/n/": 3})
    )
    assert all(budget.spend("/") for _ in range(50))
    assert [budget.spend("/m/d") for _ in range(3)] == [True, True, False]
    assert all(budget.spend("/n") for _ in range(3))
    assert budget.stopped == [f"/m: {STOP.format(2)}"]


def test_indexed_scopes_share_only_their_owners_candidate_limit():
    root = PathSpec.from_str_path("/db")
    one = PathSpec.from_str_path("/db/one")
    two = PathSpec.from_str_path("/db/two")
    nested = PathSpec.from_str_path("/db/nested")
    budget = WalkBudget(root, _limits({"/db/": 1, "/db/nested/": 1}))
    budget.charge_read(one.virtual, one, 2, 0, separate=True)
    budget.charge_read(two.virtual, two, 2, 0, separate=True)
    message = "/db: stopped after 2 files (search_limit); narrow the path"
    for _ in range(2):
        with pytest.raises(WalkLimitError) as shared:
            budget.charge_read(two.virtual, two, 2, 1, separate=True)
        assert str(shared.value) == message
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


class SealedRAM(RAMVFS):
    """A RAM mount whose ``locked`` directory cannot be listed, as mode 000
    seals it from its owner, and which reads no subtree in one call."""

    async def read_tree(self, path, limit=None, index=NULL_INDEX):
        return None

    async def readdir(self, path: PathSpec, index=NULL_INDEX):
        if posixpath.basename(path.virtual.rstrip("/")) == "locked":
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return await super().readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, said, code",
    [
        (
            "cd /s && tar -cf /out/t.tar locked",
            "tar: locked: Cannot open: Permission denied\n"
            "tar: Exiting with failure status due to previous errors\n",
            2,
        ),
        (
            "cd /s && cp -r locked /out/c",
            "cp: cannot access 'locked': Permission denied\n",
            1,
        ),
        (
            "mkdir /out/c && cd /s && mv -T locked /out/c",
            "mv: cannot access 'locked': Permission denied\n",
            1,
        ),
        (
            "mkdir /out/c && cd /s && mv locked /out/c",
            "mv: cannot access 'locked': Permission denied\n",
            1,
        ),
    ],
)
async def test_a_directory_the_mount_cannot_list_is_the_walks_to_report(
    line, said, code
):
    # The guard leaves a directory it cannot list to the command's own walk,
    # which names it in GNU's words (tar 1.35 and coreutils 9.7 over a mode
    # 000 directory on debian:stable-slim). A move across mounts lists the
    # tree before it touches the destination, so the empty directory there
    # and the source both stay.
    vfs = SealedRAM()
    vfs._store.dirs.update({"/locked"})
    vfs._store.files.update({"/locked/x.txt": b"x\n"})
    ws = Workspace({"/s/": vfs, "/out/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(line)
        assert (result.stderr or b"", result.exit_code) == (
            said.encode(),
            code,
        )
        if line.startswith("mkdir"):
            kept = await ws.shell("ls -A /out /out/c /s/locked/x.txt")
            assert await kept.stdout_str() == (
                "/s/locked/x.txt\n\n/out:\nc\n\n/out/c:\n"
            )
    finally:
        await ws.close()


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
