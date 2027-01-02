import asyncio
import errno
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import replace
from functools import partial
from operator import attrgetter
from unittest.mock import patch

import pytest

from mirage.commands.builtin.generic.ls import (
    LS_FAILURE,
    LS_MINOR_PROBLEM,
    LS_OK,
    LsFlags,
    LsWarning,
    exit_status_for,
    ignored,
    laid_out,
    link_mode,
    ls,
    name_widths,
    parse_flags,
    probe_operand,
    sort_by_version,
    type_indicator,
)
from mirage.commands.builtin.utils.types import BlockSize, LsColumns
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.types import CommandTimeoutError
from mirage.io.types import IOResult, materialize
from mirage.types import (
    ContentType,
    FileEntry,
    FileSearchQuery,
    FileStat,
    FileType,
    LsFormat,
    LsIndicator,
    LsLinkMode,
    LsSortBy,
    LsTimeKind,
    MountMode,
    PathSpec,
)
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls
from mirage.view.types import MountView
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.machine import ScriptedMachine
from tests.fixtures.machine_files import FakeFiles, run


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["ls /", "ls / /workspace", "ls -l /"])
async def test_ls_machine_mount_metadata(line):
    machine = ScriptedMachine("box", FakeFiles().answer)
    ws = Workspace(
        {
            "/": RAMVFS(),
            "/workspace": RAMVFS(),
            "/tmp": MachineVFS(MachineVFSConfig(root="/tmp")),
            "/.dotmount": MachineVFS(MachineVFSConfig(root="/dev")),
        },
        machines={"box": machine},
        env={"PATH": "/usr/bin"},
    )
    try:
        code, out, err = await run(ws, line)
        assert (code, err) == (0, "")
        assert any(row.split()[-1:] == ["tmp"] for row in out.splitlines())
        assert ".dotmount" not in out
        if line == "ls -l /":
            assert machine.exec_calls > 0
            assert all("/dev" not in sent for sent in machine.lines)
        else:
            assert machine.exec_calls == 0, machine.lines
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_ls_hidden_only_listing_reads_the_directory_once():
    machine = ScriptedMachine("box", FakeFiles({"/hidden/.x": b""}).answer)
    ws = Workspace(
        {"/": MachineVFS(MachineVFSConfig(root="/"))},
        machines={"box": machine},
        env={"PATH": "/usr/bin"},
    )
    try:
        assert await run(ws, "ls /hidden") == (0, "", "")
        assert machine.exec_calls == 1, machine.lines
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("metadata", [False, True])
async def test_ls_during_a_concurrent_indexed_search(metadata: bool) -> None:
    entered, release = asyncio.Event(), asyncio.Event()
    content = b"needle\n"

    class SearchableRAM(RAMVFS):
        index_ttl = 60
        sole_writer = False
        search_covers_tree = True
        listings = 0

        async def readdir(self, path: PathSpec) -> list[FileStat]:
            self.listings += 1
            rows = await super().readdir(path)
            if self.listings == 1:
                entered.set()
                await release.wait()
            return rows

        async def search_files(
            self,
            scope: PathSpec,
            query: FileSearchQuery,
            *,
            controls: FileSearchControls,
        ) -> AsyncIterator[FileEntry]:
            return self._candidate(mounted_path(scope, "/new"))

        async def _candidate(self, path: PathSpec) -> AsyncIterator[FileEntry]:
            yield FileEntry(path, await self.stat(path), content)

    mount = SearchableRAM()
    mount._store.files["/listed"] = b"old"
    ws = Workspace({"/db": mount})
    ws.create_session("search")
    listing = asyncio.create_task(
        run(ws, "ls -F /db" if metadata else "ls /db")
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        mount._store.files["/new"] = content
        search = await asyncio.wait_for(
            ws.shell("rg -i needle /db", session_id="search"), timeout=5
        )
        assert search.exit_code == 0
        assert await search.stdout_str() == "/db/new:needle\n"
        assert await search.stderr_str() == ""
        release.set()
        assert await listing == (
            0,
            "listed\nnew\n" if metadata else "listed\n",
            "",
        )
        assert mount.listings == (2 if metadata else 1)
        assert await ws.vfs.readdir(PathSpec.from_str_path("/db")) == [
            "/db/listed",
            "/db/new",
        ]
        assert mount.listings == 2
    finally:
        release.set()
        await asyncio.gather(listing, return_exceptions=True)
        await ws.close()


def _spec(path: str) -> PathSpec:
    return PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))


def _make_fs_backend(tree: dict[str, FileStat]):
    """Build (readdir, stat) callables over an in-memory entry tree.

    `tree` maps absolute path → FileStat. Directories are entries whose
    type == FileType.DIRECTORY. readdir lists direct children of the path.
    """

    async def stat(p: PathSpec, index=None) -> FileStat:
        if p.virtual not in tree:
            raise FileNotFoundError(p.virtual)
        return tree[p.virtual]

    async def readdir(p: PathSpec, _index=None) -> list[str]:
        if p.virtual not in tree:
            raise FileNotFoundError(p.virtual)
        if tree[p.virtual].type != FileType.DIRECTORY:
            raise ValueError(f"not a directory: {p.virtual}")
        prefix = p.virtual.rstrip("/") + "/"
        children: list[str] = []
        for key in tree:
            if key == p.virtual:
                continue
            if key.startswith(prefix):
                remainder = key[len(prefix) :]
                if "/" not in remainder:
                    children.append(key)
        return sorted(children)

    return readdir, stat


async def _stat_denying(
    p: PathSpec,
    index=None,
    *,
    stat: Callable[..., Awaitable[FileStat]],
    blocked: str,
) -> FileStat:
    if p.virtual == blocked:
        raise PermissionError(13, "Permission denied")
    return await stat(p, index)


async def _readdir_denying(
    p: PathSpec,
    index=None,
    *,
    readdir: Callable[..., Awaitable[list[str]]],
    blocked: str,
) -> list[str]:
    if p.virtual == blocked:
        raise PermissionError(13, "Permission denied")
    return await readdir(p, index)


def _file(name: str, size: int = 0, modified: str | None = None) -> FileStat:
    return FileStat(
        name=name,
        size=size,
        modified=modified,
        type=FileType.FILE,
        content=ContentType.TEXT,
    )


def _dir(name: str) -> FileStat:
    return FileStat(name=name, size=None, type=FileType.DIRECTORY)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sort_by,order,needs_stat",
    [
        (LsSortBy.NONE, (0, 1, 2), False),
        (LsSortBy.VERSION, (2, 1, 0), False),
        (LsSortBy.EXTENSION, (0, 2, 1), False),
        (LsSortBy.WIDTH, (2, 0, 1), False),
        (LsSortBy.TIME, (1, 0, 2), True),
        (LsSortBy.SIZE, (2, 0, 1), True),
    ],
)
async def test_ls_stats_directory_operands_only_for_metadata_sorts(
    sort_by, order, needs_stat
):
    paths = ["/pkg10.a", "/pkg2.zz", "/a.y"]
    tree = {
        path: replace(
            _dir(path[1:]), size=size, modified=f"2026-01-0{day}T00:00:00Z"
        )
        for path, size, day in zip(paths, (3, 1, 2), (2, 3, 1))
    }
    for path in paths:
        tree[f"{path}/item"] = _file("item", 1, "2026-01-01T00:00:00Z")
    readdir, stat = _make_fs_backend(tree)
    seen: list[str] = []

    async def tracked(p: PathSpec) -> FileStat:
        seen.append(p.virtual)
        return await stat(p)

    output, io = await ls(
        [_spec(p) for p in paths],
        readdir=readdir,
        stat=tracked,
        flags=LsFlags(sort_by=sort_by),
    )
    expected = "\n".join(f"{paths[i]}:\nitem\n" for i in order)
    assert await materialize(output) == expected.encode()
    assert (io.exit_code, io.stderr or b"") == (LS_OK, b"")
    assert sorted(seen) == (sorted(tree) if needs_stat else [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,asked,out",
    [
        (
            {"sort_by": LsSortBy.NONE},
            "readdir",
            b"/a:\nitem\n\n/b:\nitem\n\n/c:\nitem\n",
        ),
        (
            {"sort_by": LsSortBy.NONE, "list_dir": True},
            "stat",
            b"/a\n/b\n/c\n",
        ),
        (
            {"sort_by": LsSortBy.TIME},
            "stat",
            b"/c:\nitem\n\n/b:\nitem\n\n/a:\nitem\n",
        ),
    ],
    ids=["listing", "list_dir", "time_sort"],
)
async def test_ls_asks_for_its_operands_together(options, asked, out):
    # The first operand's answer comes last; what ls prints still
    # follows the operands.
    paths = ["/a", "/b", "/c"]
    tree = {
        path: replace(_dir(path[1:]), modified=f"2026-01-0{day}T00:00:00Z")
        for path, day in zip(paths, (1, 2, 3))
    }
    tree.update({f"{path}/item": _file("item") for path in paths})
    readdir, stat = _make_fs_backend(tree)
    flight = {"now": 0, "peak": 0}

    def tracked(call, name):
        async def run(p: PathSpec, *args, **kwargs):
            if name == asked and p.virtual in paths:
                flight["now"] += 1
                flight["peak"] = max(flight["peak"], flight["now"])
                for _ in range(len(paths) - paths.index(p.virtual)):
                    await asyncio.sleep(0)
                flight["now"] -= 1
            return await call(p, *args, **kwargs)

        return run

    output, io = await ls(
        [_spec(p) for p in paths],
        readdir=tracked(readdir, "readdir"),
        stat=tracked(stat, "stat"),
        flags=LsFlags(**options),
    )
    assert await materialize(output) == out
    assert (io.exit_code, io.stderr or b"") == (LS_OK, b"")
    assert flight["peak"] == len(paths)


@pytest.mark.asyncio
async def test_ls_lists_recursive_operands_one_at_a_time():
    # Under -R a probe may read its operand's whole subtree into the
    # walk's cache, which keeps only the subtree a depth-first walk is in.
    paths = ["/a", "/b", "/c"]
    tree = {path: _dir(path[1:]) for path in paths}
    tree.update({f"{path}/item": _file("item") for path in paths})
    readdir, stat = _make_fs_backend(tree)
    flight = {"now": 0, "peak": 0}

    async def listing(p: PathSpec, *args, **kwargs) -> list[str]:
        flight["now"] += 1
        flight["peak"] = max(flight["peak"], flight["now"])
        for _ in range(3):
            await asyncio.sleep(0)
        flight["now"] -= 1
        return await readdir(p, *args, **kwargs)

    output, io = await ls(
        [_spec(p) for p in paths],
        readdir=listing,
        stat=stat,
        flags=LsFlags(recursive=True),
    )
    assert (
        await materialize(output) == b"/a:\nitem\n\n/b:\nitem\n\n/c:\nitem\n"
    )
    assert (io.exit_code, io.stderr or b"") == (LS_OK, b"")
    assert flight["peak"] == 1


@pytest.mark.asyncio
async def test_ls_asks_nothing_more_about_the_other_operands_once_one_fails():
    # An operand failing with an error ls does not report per operand fails
    # the command. After that, /b's listing would land but none of its
    # entries is stat'ed, and /c's batch stat would land but its listing is
    # never asked.
    held = asyncio.Event()
    listed: list[str] = []
    asked: list[str] = []

    async def failing(p: PathSpec, *args, **kwargs) -> list[str]:
        listed.append(p.virtual)
        if p.virtual == "/a":
            for _ in range(3):
                await asyncio.sleep(0)
            raise RuntimeError("backend down")
        await held.wait()
        return [f"{p.virtual}/x", f"{p.virtual}/y"]

    async def counted(p: PathSpec, *args, **kwargs) -> FileStat:
        asked.append(p.virtual)
        return _file(p.virtual.rsplit("/", 1)[-1])

    async def batch_stat(p: PathSpec) -> FileStat | None:
        if p.virtual == "/c":
            await held.wait()
        return None

    with pytest.raises(RuntimeError, match="backend down"):
        await ls(
            [_spec("/a"), _spec("/b"), _spec("/c")],
            readdir=failing,
            stat=counted,
            flags=LsFlags(indicator=LsIndicator.CLASSIFY),
            batch_stat=batch_stat,
        )
    held.set()
    await asyncio.sleep(0)
    assert (listed, asked) == (["/a", "/b"], [])


@pytest.mark.asyncio
async def test_ls_all_measures_each_name_once_for_width_sort():
    tree = {"/": _dir("/")}
    for name in ("apple.txt", "Banana.txt", "CHERRY.txt"):
        tree[f"/{name}"] = _file(name, 1, "2026-01-01T00:00:00Z")
    readdir, stat = _make_fs_backend(tree)
    with patch(
        "mirage.commands.builtin.generic.ls.name_widths", wraps=name_widths
    ) as measured:
        output, io = await ls(
            [_spec("/")],
            readdir=readdir,
            stat=stat,
            flags=LsFlags(
                all_files=True, show_dot_entries=True, sort_by=LsSortBy.WIDTH
            ),
        )
        assert (
            await materialize(output)
            == b".\n..\napple.txt\nBanana.txt\nCHERRY.txt\n"
        )
    assert (io.exit_code, io.stderr or b"") == (LS_OK, b"")
    measured.assert_called_once()
    assert len(measured.call_args.args[0]) == 5


@pytest.mark.asyncio
async def test_probe_operand_stats_one_entry_at_a_time():
    # On a mount that keeps no listing index each entry's stat is a
    # backend request; a whole directory's worth at once is a burst.
    tree = {"/dir": _dir("dir")}
    tree.update({f"/dir/{i}.json": _file(f"{i}.json") for i in range(40)})
    readdir, stat = _make_fs_backend(tree)
    flight = {"now": 0, "peak": 0}

    async def slow_stat(p: PathSpec, index=None) -> FileStat:
        flight["now"] += 1
        flight["peak"] = max(flight["peak"], flight["now"])
        await asyncio.sleep(0.001)
        flight["now"] -= 1
        return await stat(p, index)

    operand, _ = await probe_operand(
        _spec("/dir"), readdir=readdir, stat=slow_stat
    )
    assert sum(len(group) for _, group in operand.groups) == 40
    assert flight["peak"] == 1


@pytest.mark.asyncio
async def test_ls_unstattable_entry_is_a_minor_problem():
    """An entry below the operand is not a command-line arg, so GNU keeps
    listing its siblings, keeps the entry's own row of ``?``, and exits 1.
    """
    tree = {
        "/dir": _dir("dir"),
        "/dir/a.txt": _file("a.txt"),
        "/dir/locked.txt": _file("locked.txt"),
    }
    readdir, stat = _make_fs_backend(tree)

    denying_stat = partial(_stat_denying, stat=stat, blocked="/dir/locked.txt")
    output, io = await ls(
        [_spec("/dir")],
        readdir=readdir,
        stat=denying_stat,
        flags=LsFlags(layout=LsFormat.VERBOSE),
    )
    output = await materialize(output)
    assert io.exit_code == LS_MINOR_PROBLEM
    assert output.decode().endswith("? locked.txt\n")
    assert b"locked.txt" in (io.stderr or b"")


def _failing_entry(exc: Exception):
    """A readdir/stat pair over /dir whose b.txt fails its stat.

    Args:
        exc (Exception): what b.txt's stat raises.
    """
    tree = {
        "/dir": _dir("dir"),
        "/dir/a.txt": _file("a.txt", 1, "2026-01-01T00:00:00Z"),
        "/dir/b.txt": _file("b.txt", 1, "2026-01-01T00:00:00Z"),
    }
    readdir, stat = _make_fs_backend(tree)

    async def failing_stat(p: PathSpec, index=None) -> FileStat:
        if p.virtual == "/dir/b.txt":
            raise exc
        return await stat(p, index)

    return readdir, failing_stat


# GNU (coreutils 9.7, EIO injected on one entry with strace) lists every
# name, and only a listing that stats the entry (-l, -F, -t, -i ...)
# reports it, whatever the errno, and exits 1.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc, flags, row, stderr",
    [
        (
            FileNotFoundError("/dir/b.txt"),
            {"layout": LsFormat.VERBOSE},
            "?????????? ? ?    ?    ?            ? b.txt",
            b"ls: cannot access '/dir/b.txt': No such file or directory\n",
        ),
        (
            RuntimeError("S3 GET b.txt failed: 403 Forbidden"),
            {"indicator": LsIndicator.CLASSIFY},
            "b.txt",
            b"ls: cannot access '/dir/b.txt': S3 GET b.txt failed: 403 Forbidden\n",
        ),
        (
            OSError(errno.EIO, "socket hang up"),
            {"layout": LsFormat.VERBOSE},
            "?????????? ? ?    ?    ?            ? b.txt",
            b"ls: cannot access '/dir/b.txt': Input/output error\n",
        ),
    ],
)
async def test_ls_lists_an_unstattable_entry(exc, flags, row, stderr):
    readdir, stat = _failing_entry(exc)
    output, io = await ls(
        [_spec("/dir")], readdir=readdir, stat=stat, flags=LsFlags(**flags)
    )
    output = await materialize(output)
    *_, sibling, last = output.decode().splitlines()
    assert sibling.endswith("a.txt") and last == row
    assert (io.stderr or b"") == stderr
    assert io.exit_code == (LS_MINOR_PROBLEM if stderr else LS_OK)


# GNU (coreutils 9.7, both entries' stat denied) zeroes a failed stat, so
# -S sorts the rows as size 0 even where readdir marked a directory.
@pytest.mark.asyncio
async def test_ls_size_sort_counts_an_unstattable_directory_as_zero():
    tree = {
        "/d": _dir("d"),
        "/d/afile": _file("afile", 5000, "2026-01-01T00:00:00Z"),
        "/d/zdir": _dir("zdir"),
    }
    readdir, stat = _make_fs_backend(tree)

    async def marking_readdir(p: PathSpec, index=None) -> list[str]:
        return [
            f"{e}/" if tree[e].type == FileType.DIRECTORY else e
            for e in await readdir(p, index)
        ]

    async def denying_stat(p: PathSpec, index=None) -> FileStat:
        if p.virtual != "/d":
            raise PermissionError(errno.EACCES, "Permission denied")
        return await stat(p, index)

    output, io = await ls(
        [_spec("/d")],
        readdir=marking_readdir,
        stat=denying_stat,
        flags=LsFlags(sort_by=LsSortBy.SIZE),
    )
    assert io.exit_code == LS_MINOR_PROBLEM
    assert await materialize(output) == b"afile\nzdir\n"


@pytest.mark.asyncio
async def test_ls_still_ends_on_a_timeout():
    readdir, stat = _failing_entry(CommandTimeoutError("stat", 5))
    with pytest.raises(CommandTimeoutError):
        await ls(
            [_spec("/dir")],
            readdir=readdir,
            stat=stat,
            flags=LsFlags(layout=LsFormat.VERBOSE),
        )


@pytest.mark.asyncio
async def test_ls_still_propagates_the_operands_own_failure():
    _, stat = _failing_entry(RuntimeError("socket hang up"))

    async def readdir(p: PathSpec, _index=None) -> list[str]:
        raise RuntimeError("socket hang up")

    with pytest.raises(RuntimeError, match="socket hang up"):
        await ls([_spec("/dir")], readdir=readdir, stat=stat)


@pytest.mark.asyncio
async def test_ls_serious_problem_outranks_a_minor_one():
    tree = {
        "/dir": _dir("dir"),
        "/dir/a.txt": _file("a.txt"),
        "/dir/sub": _dir("sub"),
    }
    readdir, stat = _make_fs_backend(tree)

    denying_readdir = partial(
        _readdir_denying, readdir=readdir, blocked="/dir/sub"
    )
    out, io = await ls(
        [_spec("/dir"), _spec("/nope")],
        readdir=denying_readdir,
        stat=stat,
        flags=LsFlags(recursive=True),
    )
    await materialize(out)
    assert io.exit_code == LS_FAILURE
    # As ls does, an operand is checked before any is listed, so its
    # failure is named before what the walk meets below another.
    assert (io.stderr or b"").decode().splitlines() == [
        "ls: cannot access '/nope': No such file or directory",
        "ls: cannot open directory '/dir/sub': Permission denied",
    ]


@pytest.mark.asyncio
async def test_recursive_ls_lists_each_directory_as_the_walk_reaches_it():
    tree = {
        "/dir": _dir("dir"),
        "/dir/a": _dir("a"),
        "/dir/a/x": _file("x"),
        "/dir/b": _dir("b"),
        "/dir/b/y": _file("y"),
    }
    readdir, stat = _make_fs_backend(tree)
    listed: list[str] = []

    async def tracked(p: PathSpec, index=None) -> list[str]:
        listed.append(p.virtual)
        return await readdir(p)

    out, _ = await ls(
        [_spec("/dir")],
        readdir=tracked,
        stat=stat,
        flags=LsFlags(recursive=True),
    )
    assert await anext(out) == b"/dir:\na\nb\n"
    assert listed == ["/dir"]
    assert await materialize(out) == b"\n/dir/a:\nx\n\n/dir/b:\ny\n"
    assert listed == ["/dir", "/dir/a", "/dir/b"]


@pytest.mark.asyncio
async def test_recursive_ls_asks_the_batch_for_its_operands_alone():
    # Each ask goes through the dispatcher, and a folder the walk opens is
    # known to be one.
    tree = {"/dir": _dir("dir"), "/dir/a": _dir("a"), "/dir/a/x": _file("x")}
    readdir, stat = _make_fs_backend(tree)
    asked: list[str] = []

    async def batch_stat(p: PathSpec) -> FileStat | None:
        asked.append(p.virtual)
        return None

    out, _ = await ls(
        [_spec("/dir")],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(recursive=True),
        batch_stat=batch_stat,
    )
    assert await materialize(out) == b"/dir:\na\n\n/dir/a:\nx\n"
    assert asked == ["/dir"]


@pytest.mark.asyncio
async def test_recursive_ls_closed_early_reports_an_operand_it_never_reached():
    tree = {
        "/a": _dir("a"),
        "/a/x": _file("x"),
        "/z": _dir("z"),
        "/z/y": _file("y"),
    }
    readdir, stat = _make_fs_backend(tree)
    denying = partial(_readdir_denying, readdir=readdir, blocked="/z")
    out, io = await ls(
        [_spec("/a"), _spec("/z")],
        readdir=denying,
        stat=stat,
        flags=LsFlags(recursive=True),
    )
    assert await anext(out) == b"/a:\nx\n"
    await out.aclose()
    assert io.stderr == b"ls: cannot open directory '/z': Permission denied\n"
    assert io.exit_code == LS_FAILURE


def test_exit_status_for_ratchets_like_gnu():
    minor = LsWarning("ls: cannot access 'x': Permission denied", False)
    serious = LsWarning("ls: cannot access '/nope': No such file", True)
    assert exit_status_for([]) == LS_OK
    assert exit_status_for([minor]) == LS_MINOR_PROBLEM
    assert exit_status_for([serious]) == LS_FAILURE
    assert exit_status_for([minor, serious]) == LS_FAILURE
    assert exit_status_for([serious, minor]) == LS_FAILURE


def _mount_view(*roots: str) -> MountView:
    """A mount table holding exactly ``roots``.

    Only ``is_root`` is exercised: it is what tells a nested mount's root
    (whose listing belongs to another backend) from a directory the
    namespace merely owes children, which -R must still descend.
    """
    return MountView(
        descendants=lambda p: [
            r for r in roots if r.startswith(p.rstrip("/") + "/")
        ],
        visible_descendants=lambda p: [
            r for r in roots if r.startswith(p.rstrip("/") + "/")
        ],
        is_root=lambda p: p.rstrip("/") in roots,
        root_of=lambda p: "/",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kept", "beside"), [(True, ["/dir"]), (False, ["/dir", "/dir/a"])]
)
async def test_ls_asks_for_dot_rows_beside_a_listing_unless_the_walk_has_them(
    kept, beside
):
    tree = {
        "/": _dir("/"),
        "/dir": _dir("dir"),
        "/dir/a": _dir("a"),
        "/dir/a/x": _file("x"),
    }
    readdir, stat = _make_fs_backend(tree)
    events: list[tuple[str, str]] = []

    async def slow(p: PathSpec, index=None) -> list[str]:
        for _ in range(5):
            await asyncio.sleep(0)
        events.append(("listed", p.virtual))
        return await readdir(p)

    async def stat_path(virtual: str) -> FileStat:
        events.append(("stat", virtual))
        return await stat(_spec(virtual))

    out, io = await ls(
        [_spec("/dir")],
        readdir=slow,
        stat=stat,
        flags=LsFlags(
            recursive=True, show_dot_entries=True, layout=LsFormat.VERBOSE
        ),
        mounts=replace(
            _mount_view(),
            concurrent_reads=lambda _: 8,
            keeps_listings=lambda _: kept,
        ),
        stat_path=stat_path,
    )
    rows = (await materialize(out)).decode().splitlines()
    assert [row.rpartition(" ")[2] for row in rows if row.startswith("d")] == [
        ".",
        "..",
        "a",
        ".",
        "..",
    ]
    assert io.exit_code == LS_OK
    assert [
        directory
        for directory in ("/dir", "/dir/a")
        if events.index(("stat", directory))
        < events.index(("listed", directory))
    ] == beside


@pytest.mark.asyncio
async def test_structure_only_chain_descends_under_recursive():
    """A structure chain (a link's ancestors) continues below the first
    level, so -R descends it: only a mount root stops the walk."""

    async def readdir(p, index=None):
        raise FileNotFoundError(p.virtual)

    async def stat(p, index=None):
        raise FileNotFoundError(p.virtual)

    def child_mounts(parent: str) -> list[str]:
        if parent == "/ghost":
            return ["deep"]
        if parent == "/ghost/deep":
            return ["lnk"]
        return []

    out, io = await ls(
        [PathSpec.from_str_path("/ghost")],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(recursive=True),
        child_mounts=child_mounts,
        mounts=_mount_view("/ghost/deep/lnk"),
    )
    out = await materialize(out)
    assert io.exit_code == 0
    assert out.decode() == "/ghost:\ndeep\n\n/ghost/deep:\nlnk\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("list_dir", [False, True])
async def test_a_directory_with_an_io_error_lists_no_child_mounts(list_dir):
    _, base_stat = _make_fs_backend({"/dir": _dir("dir")})

    async def readdir(_path: PathSpec) -> list[str]:
        if list_dir:
            raise AssertionError("ls -d must not call readdir")
        raise OSError(errno.EIO, "Input/output error")

    async def stat(path: PathSpec) -> FileStat:
        if list_dir and path.virtual == "/dir":
            raise OSError(errno.EIO, "Input/output error")
        return await base_stat(path)

    out, io = await ls(
        [_spec("/dir")],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(list_dir=list_dir),
        child_mounts=lambda parent: ["child"] if parent == "/dir" else [],
        mounts=_mount_view("/dir/child"),
    )
    assert await materialize(out) == b""
    assert io.exit_code == LS_FAILURE
    assert io.stderr == b"ls: cannot access '/dir': Input/output error\n"


@pytest.mark.asyncio
async def test_a_directory_it_may_not_open_lists_nothing_owed_to_it():
    """A directory whose listing is refused is refused whole: a name the
    namespace owes it (a link in it) is as much its listing as the
    backend's, so -R reports it as GNU reports an unreadable directory
    below an operand (exit 1) and lists none of it."""
    tree = {
        "/base": _dir("base"),
        "/base/sealed": _dir("sealed"),
        "/base/x": _file("x"),
    }
    readdir, stat = _make_fs_backend(tree)

    async def guarded(p: PathSpec, index=None) -> list[str]:
        if p.virtual == "/base/sealed":
            raise PermissionError(errno.EACCES, "Permission denied")
        return await readdir(p)

    out, io = await ls(
        [PathSpec.from_str_path("/base")],
        readdir=guarded,
        stat=stat,
        flags=LsFlags(recursive=True),
        child_mounts=lambda d: ["il"] if d == "/base/sealed" else [],
    )
    out = await materialize(out)
    assert io.exit_code == LS_MINOR_PROBLEM
    assert (await materialize(out)).decode() == "/base:\nsealed\nx\n"
    assert io.stderr == (
        b"ls: cannot open directory '/base/sealed': Permission denied\n"
    )


async def _merged(out, io: IOResult) -> bytes:
    merged = b""
    said = 0
    async for chunk in out:
        err = io.stderr or b""
        merged += err[said:] + chunk
        said = len(err)
    return merged + (io.stderr or b"")[said:]


# GNU 9.7 (ls -1 z missing m a, then ls -1R, m mode 000): a missing
# operand is reported first, a directory that will not open where its
# listing would have printed, with no blank line before it.
@pytest.mark.asyncio
async def test_a_directory_it_cannot_open_is_reported_in_its_place():
    tree = {
        "/t": _dir("t"),
        "/t/a": _dir("a"),
        "/t/a/f1": _file("f1"),
        "/t/m": _dir("m"),
        "/t/z": _dir("z"),
        "/t/z/f2": _file("f2"),
    }
    readdir, stat = _make_fs_backend(tree)

    async def guarded(p: PathSpec, index=None) -> list[str]:
        if p.virtual == "/t/m":
            raise PermissionError(errno.EACCES, "Permission denied")
        return await readdir(p)

    out, io = await ls(
        [_spec("/t/z"), _spec("/t/missing"), _spec("/t/m"), _spec("/t/a")],
        readdir=guarded,
        stat=stat,
    )
    assert await _merged(out, io) == (
        b"ls: cannot access '/t/missing': No such file or directory\n"
        b"/t/a:\nf1\n"
        b"ls: cannot open directory '/t/m': Permission denied\n"
        b"\n/t/z:\nf2\n"
    )
    assert io.exit_code == LS_FAILURE

    out, io = await ls(
        [_spec("/t")],
        readdir=guarded,
        stat=stat,
        flags=LsFlags(recursive=True),
    )
    assert await _merged(out, io) == (
        b"/t:\na\nm\nz\n\n/t/a:\nf1\n"
        b"ls: cannot open directory '/t/m': Permission denied\n"
        b"\n/t/z:\nf2\n"
    )
    assert io.exit_code == LS_MINOR_PROBLEM


_SEALED_DOC = {
    "commands": {
        "*": {
            "decision": "deny",
            "reason": "sealed",
            "paths": ["/s/d/hdir", "/s/d/hdir/*", "/v/ax/hl"],
        }
    }
}
_SEALED_SEED = (
    "mkdir -p /s/d/hdir /v/ax/empty && echo i > /s/d/hdir/inner && "
    "echo o > /s/d/ok && echo k > /v/ax/empty/k && echo p > /v/ax/p && "
    "echo h > /v/ax/hl && ln -s /s/d/ok /s/d/hdir/il && "
    "ln -s /s/d/hdir /v/ax/dl"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,err",
    [
        (
            "ls -R /s/d",
            "/s/d:\nhdir\nok\n",
            "ls: cannot open directory '/s/d/hdir': Permission denied\n",
        ),
        # Two operands on two mounts: the relay lists them, the same way.
        (
            "ls -R /s/d /v/ax",
            "/s/d:\nhdir\nok\n\n/v/ax:\ndl\nempty\nhl\np\n\n/v/ax/empty:\nk\n",
            "ls: cannot open directory '/s/d/hdir': Permission denied\n",
        ),
        # -L opens what the link leads to, which the rule refuses.
        (
            "ls -RL /v/ax",
            "/v/ax:\ndl\nempty\nhl\np\n\n/v/ax/empty:\nk\n",
            "ls: cannot open directory '/v/ax/dl': Permission denied\n",
        ),
    ],
)
async def test_recursive_ls_reports_a_directory_a_rule_refuses(line, out, err):
    # The rule refuses to list /s/d/hdir, which holds a link (il) only
    # the namespace knows: the refusal wins over that name, and the
    # directory is reported after its parent's group, GNU's unreadable
    # subdirectory, with the exit 1 of a problem below an operand.
    ws = Workspace(
        {"/s": (RAMVFS(), MountMode.WRITE), "/v": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={"sealed": _SEALED_DOC},
    )
    ws.create_session("g", profile="sealed")
    try:
        await ws.shell(_SEALED_SEED)
        r = await ws.shell(line, session_id="g")
        assert (r.exit_code, await r.stdout_str(), await r.stderr_str()) == (
            1,
            out,
            err,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_child_mount_row_falls_back_to_directory_with_no_dispatcher():
    """Absence of the dispatcher can only mean "nobody can answer", so the row
    keeps the shape every caller outside a workspace already saw."""
    tree = {"/base": _dir("base")}
    readdir, stat = _make_fs_backend(tree)
    out, io = await ls(
        [PathSpec.from_str_path("/base")],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(indicator=LsIndicator.CLASSIFY),
        child_mounts=lambda d: ["hist"] if d == "/base" else [],
    )
    assert io.exit_code == 0
    assert out.decode() == "hist/\n"


# ── the flag set beyond -l: sort orders, columns, time styles ──────────


def _by_version(*names: str) -> list[str]:
    return [names[i] for i in sort_by_version(names)]


@pytest.mark.parametrize(
    "first,second",
    [
        ("file2.txt", "file10.txt"),
        ("a.tar.gz", "a.txt"),
        ("", "a"),
        (".", ".."),
        (".hidden", "a"),
        ("1.0~rc1", "1.0"),
    ],
)
def test_sort_by_version_pins_gnu_corner_cases(first: str, second: str):
    assert _by_version(second, first) == [first, second]
    assert _by_version(first, second) == [first, second]


def test_sort_by_version_keeps_equal_names_in_input_order():
    assert sort_by_version(["abc", "abc"]) == [0, 1]
    assert sort_by_version([]) == []


def test_sort_by_version_breaks_ties_by_bytes():
    # GNU 9.7 `ls -v`: names a version reading cannot tell apart list in
    # byte order, `a001 a01 a1`, as `sort -V` prints them.
    assert _by_version("a1", "a01", "a001") == ["a001", "a01", "a1"]


def test_sort_by_version_orders_bytes_past_the_letters():
    # Pinned on coreutils 9.7 under LC_ALL=C: `_ { é ÿ Ā €` and
    # `a- a{ aé`, since the order classifies bytes, not code points.
    assert _by_version("€", "Ā", "ÿ", "é", "{", "_") == [
        "_",
        "{",
        "é",
        "ÿ",
        "Ā",
        "€",
    ]
    assert _by_version("aé", "a{", "a-") == ["a-", "a{", "aé"]
    assert _by_version("\U0001d11e", "\uffff") == ["\uffff", "\U0001d11e"]


def test_sort_by_version_keeps_a_leading_bom():
    # GNU 9.7 `ls -v` over a, b, U+FEFF, aU+FEFF and U+FEFFa: the mark's
    # bytes sort past the letters wherever they sit, and every name lists
    # once.
    assert _by_version("a", "\ufeffa", "b", "\ufeff", "a\ufeff") == [
        "a",
        "a\ufeff",
        "b",
        "\ufeff",
        "\ufeffa",
    ]
    assert sort_by_version(["\ufeffa", "a"]) == [1, 0]


@pytest.mark.asyncio
async def test_access_time_sorts_and_shows_under_u():
    tree = {
        "/t": _dir("t"),
        "/t/old.txt": FileStat(
            name="old.txt",
            size=1,
            modified="2025-01-01T00:00:00Z",
            atime="2025-06-01T00:00:00Z",
            type=FileType.FILE,
        ),
        "/t/new.txt": FileStat(
            name="new.txt",
            size=1,
            modified="2025-03-01T00:00:00Z",
            atime="2025-02-01T00:00:00Z",
            type=FileType.FILE,
        ),
    }
    readdir, stat = _make_fs_backend(tree)
    output, _ = await ls(
        [_spec("/t")],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(sort_by=LsSortBy.TIME, time_kind=LsTimeKind.ATIME),
    )
    assert output.decode().split() == ["old.txt", "new.txt"]
    output, _ = await ls(
        [_spec("/t")],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(
            layout=LsFormat.VERBOSE,
            columns=LsColumns(
                owner=False,
                group=False,
                time_kind=LsTimeKind.ATIME,
                time_style="long-iso",
            ),
        ),
    )
    assert output.decode().splitlines() == [
        "total 8",
        "-rw-r--r-- 1 1 2025-02-01 00:00 new.txt",
        "-rw-r--r-- 1 1 2025-06-01 00:00 old.txt",
    ]


@pytest.mark.parametrize(
    "flags,sort_by,time_kind",
    [
        ({"t": True, "S": True}, LsSortBy.SIZE, LsTimeKind.MTIME),
        ({"S": True, "sort": "version"}, LsSortBy.VERSION, LsTimeKind.MTIME),
        ({"u": True}, LsSortBy.TIME, LsTimeKind.ATIME),
        ({"u": True, "args_l": True}, LsSortBy.NAME, LsTimeKind.ATIME),
        (
            {"c": True, "u": True, "time": "status"},
            LsSortBy.TIME,
            LsTimeKind.CTIME,
        ),
        ({"X": True, "U": True}, LsSortBy.NONE, LsTimeKind.MTIME),
    ],
)
def test_parse_flags_last_sort_and_time_spelling_win(
    flags, sort_by, time_kind
):
    parsed = parse_flags(flags)
    assert parsed.sort_by is sort_by
    assert parsed.time_kind is time_kind


# A choice word may be any unambiguous prefix, and it answers the
# canonical word of the value it matched. Every row measured on coreutils
# 9.7 (`ls --sort=non`, `-l --time=acc`, `--hyperlink=n`,
# `-l --time-style=full`).
@pytest.mark.parametrize(
    "flags,attr,expected",
    [
        ({"sort": "non"}, "sort_by", LsSortBy.NONE),
        ({"sort": "si"}, "sort_by", LsSortBy.SIZE),
        ({"time": "a"}, "time_kind", LsTimeKind.ATIME),
        ({"time": "acc"}, "time_kind", LsTimeKind.ATIME),
        ({"time": "u"}, "time_kind", LsTimeKind.ATIME),
        ({"time": "m"}, "time_kind", LsTimeKind.MTIME),
        ({"time": "s"}, "time_kind", LsTimeKind.CTIME),
        ({"time": "b"}, "time_kind", LsTimeKind.BIRTH),
        ({"hyperlink": "al"}, "hyperlink", True),
        ({"hyperlink": "y"}, "hyperlink", True),
        ({"hyperlink": "f"}, "hyperlink", True),
        ({"hyperlink": "n"}, "hyperlink", False),
        ({"hyperlink": "au"}, "hyperlink", False),
        ({"hyperlink": "i"}, "hyperlink", False),
        ({"time_style": "full"}, "columns.time_style", "full-iso"),
        ({"time_style": "long"}, "columns.time_style", "long-iso"),
        ({"time_style": "i"}, "columns.time_style", "iso"),
        ({"time_style": "loc"}, "columns.time_style", "locale"),
        ({"time_style": "posix-full"}, "columns.time_style", "locale"),
    ],
)
def test_parse_flags_accepts_an_unambiguous_prefix(flags, attr, expected):
    assert attrgetter(attr)(parse_flags(flags)) == expected


@pytest.mark.parametrize(
    "flags,indicator",
    [
        ({"classify": True}, LsIndicator.CLASSIFY),
        ({"classify": "never"}, LsIndicator.NONE),
        ({"classify": "always", "p": True}, LsIndicator.SLASH),
        ({"p": True, "indicator_style": "c"}, LsIndicator.CLASSIFY),
        ({"file_type": True, "classify": "no"}, LsIndicator.FILE_TYPE),
        ({"p": True, "classify": "auto"}, LsIndicator.SLASH),
    ],
)
def test_parse_flags_the_last_indicator_spelling_wins(flags, indicator):
    assert parse_flags(flags).indicator is indicator


@pytest.mark.parametrize(
    "flags,hyperlink",
    [
        ({"hyperlink": True}, True),
        ({"hyperlink": "never"}, False),
        ({"color": True}, False),
        ({"color": "never"}, False),
    ],
)
def test_parse_flags_reads_a_bare_when_option_as_always(flags, hyperlink):
    assert parse_flags(flags).hyperlink is hyperlink


@pytest.mark.parametrize(
    "flags,block",
    [
        ({"block_size": "K"}, BlockSize(1024, "K")),
        ({"block_size": "KB"}, BlockSize(1000, "kB")),
        ({"block_size": "2K"}, BlockSize(2048, "")),
        ({"block_size": "human-readable"}, BlockSize(1024, "", 1024)),
        ({"block_size": "si"}, BlockSize(1000, "", 1000)),
        (
            {"block_size": "18446744073709551615"},
            BlockSize(18446744073709551615, ""),
        ),
        ({"block_size": "K", "human_readable": True}, None),
        ({"human_readable": True, "block_size": "K"}, BlockSize(1024, "K")),
    ],
)
def test_parse_flags_the_later_of_h_and_block_size_wins(flags, block):
    assert parse_flags(flags).columns.block_size == block


@pytest.mark.parametrize(
    "flags,message,status",
    [
        ({"block_size": "x"}, "ls: invalid --block-size argument 'x'", 2),
        (
            {"block_size": "1x"},
            "ls: invalid suffix in --block-size argument '1x'",
            2,
        ),
        (
            {"block_size": "16E"},
            "ls: --block-size argument '16E' too large",
            2,
        ),
        (
            {"block_size": "x", "human_readable": True},
            "ls: invalid --block-size argument 'x'",
            2,
        ),
        (
            {"sort": "n"},
            "ls: ambiguous argument 'n' for '--sort'\nValid arguments are:\n"
            "  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n"
            "  - 'extension'\n  - 'name'\n  - 'width'\n"
            "Try 'ls --help' for more information.",
            1,
        ),
        (
            {"time": "x", "sort": "y"},
            "ls: invalid argument 'x' for '--time'",
            1,
        ),
        ({"color": "x"}, "ls: invalid argument 'x' for '--color'", 1),
        (
            {"classify": ""},
            "ls: ambiguous argument '' for '--classify'",
            1,
        ),
        (
            {"time_style": "x"},
            "ls: invalid argument 'x' for 'time style'",
            2,
        ),
    ],
)
def test_parse_flags_refuses_what_gnu_refuses(flags, message, status):
    with pytest.raises(UsageError) as refusal:
        parse_flags(flags)
    assert str(refusal.value).startswith(message)
    assert refusal.value.exit_code == status


def test_parse_flags_keeps_a_time_style_format_byte_for_byte():
    style = "+%Y\udcff\u00e9"
    assert parse_flags({"time_style": style}).columns.time_style == style


@pytest.mark.parametrize(
    "flags,mode",
    [
        ({"classify": True}, LsLinkMode.NONE),
        ({"classify": "x"}, LsLinkMode.DIRECTORY),
        ({"sort": "x", "classify": True}, LsLinkMode.NONE),
        ({"indicator_style": "classify"}, LsLinkMode.NONE),
        ({"classify": True, "dereference": True}, LsLinkMode.ALL),
    ],
)
def test_link_mode_leaves_a_refused_indicator_unclassified(flags, mode):
    assert link_mode(FlagView(flags, spec=SPECS["ls"])) is mode


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["", "/data", "/nested/data"])
@pytest.mark.parametrize("subdir", [False, True])
@pytest.mark.parametrize("namespace", [False, True])
async def test_dot_entries_respect_mount_boundary(prefix, subdir, namespace):
    root = prefix or "/"
    directory = f"{prefix}/sub" if subdir else root
    tree = {
        root: FileStat(name="root", type=FileType.DIRECTORY, mode=0o751),
        f"{prefix}/sub": FileStat(
            name="sub", type=FileType.DIRECTORY, mode=0o750
        ),
    }
    readdir, backend_stat = _make_fs_backend(tree)
    calls = []
    namespace_calls = []

    async def stat(path, index=None):
        calls.append((path.virtual, path.vfs_path))
        assert path.virtual in tree
        assert path.vfs_path == path.virtual[len(prefix) :].strip("/")
        return await backend_stat(path, index)

    async def stat_path(path):
        namespace_calls.append(path)
        return tree.get(
            path, FileStat(name="parent", type=FileType.DIRECTORY, mode=0o700)
        )

    output, io = await ls(
        [
            PathSpec(
                virtual=directory,
                directory=directory,
                vfs_path="sub" if subdir else "",
            )
        ],
        readdir=readdir,
        stat=stat,
        flags=LsFlags(
            layout=LsFormat.VERBOSE, all_files=True, show_dot_entries=True
        ),
        stat_path=stat_path if namespace else None,
    )
    assert io.exit_code == 0
    assert not io.stderr
    dot_mode = "drwxr-x---" if subdir else "drwxr-x--x"
    parent_mode = (
        "drwxr-x--x"
        if subdir or not prefix
        else "drwx------"
        if namespace
        else "drwxr-xr-x"
    )
    assert f"{dot_mode} 1 root root 4096 - .\n" in output.decode()
    assert f"{parent_mode} 1 root root 4096 - ..\n" in output.decode()
    if namespace:
        parent = (
            prefix if subdir and prefix else (root.rsplit("/", 1)[0] or "/")
        )
        assert namespace_calls[-2:] == [directory, parent]
    else:
        assert calls


@pytest.mark.parametrize(
    "kind,mode,marks",
    [
        (FileType.DIRECTORY, None, ("", "/", "/", "/")),
        (FileType.SYMLINK, None, ("", "", "@", "@")),
        (FileType.FIFO, None, ("", "", "|", "|")),
        (FileType.FILE, 0o755, ("", "", "", "*")),
        (FileType.FILE, 0o644, ("", "", "", "")),
    ],
)
def test_type_indicator_marks_by_style(kind, mode, marks):
    # GNU 9.7's ls: slash marks only directories, and only classify
    # marks an executable.
    entry = FileStat(name="x", type=kind, mode=mode)
    styles = (
        LsIndicator.NONE,
        LsIndicator.SLASH,
        LsIndicator.FILE_TYPE,
        LsIndicator.CLASSIFY,
    )
    assert tuple(type_indicator(entry, s) for s in styles) == marks


def test_type_indicator_marks_nothing_it_could_not_stat():
    assert type_indicator(None, LsIndicator.CLASSIFY) == ""


def _listing(*names: str) -> dict[str, FileStat]:
    tree = {"/q": FileStat(name="q", type=FileType.DIRECTORY)}
    for name in names:
        tree[f"/q/{name}"] = _file(name, modified="2025-01-15T10:30:00Z")
    return tree


async def _ls_lines(tree: dict[str, FileStat], flags, env=None) -> str:
    readdir, stat = _make_fs_backend(tree)
    out, io = await ls(
        [_spec("/q")],
        readdir=readdir,
        stat=stat,
        flags=parse_flags(flags, env),
    )
    assert io.exit_code == 0
    return out.decode()


# The last of each spelling wins, each measured on coreutils 9.7: -f is
# -a and -U, -1 leaves a long format long, -G drops the group as -o does,
# and the environment stands in only where no option gave a value.
@pytest.mark.parametrize(
    "flags,env,attr,expected",
    [
        ({"C": True}, None, "layout", LsFormat.VERTICAL),
        ({"args_l": True, "args_1": True}, None, "layout", LsFormat.VERBOSE),
        ({"args_l": True, "m": True}, None, "layout", LsFormat.COMMAS),
        ({"full_time": True}, None, "layout", LsFormat.VERBOSE),
        ({"format": "across"}, None, "layout", LsFormat.HORIZONTAL),
        ({"f": True}, None, "sort_by", LsSortBy.NONE),
        ({"f": True}, None, "show_dot_entries", True),
        ({"no_group": True}, None, "columns.group", False),
        ({"size": True}, None, "columns.blocks", True),
        ({"quote_name": True}, None, "quoting", "c"),
        ({"quote_name": True, "literal": True}, None, "quoting", "literal"),
        ({}, {"QUOTING_STYLE": "shell-a"}, "quoting", "shell-always"),
        ({"escape": True}, {"QUOTING_STYLE": "c"}, "quoting", "escape"),
        ({"hide_control_chars": True}, None, "hide_control", True),
        ({"width": "0x10"}, None, "width", 16),
        ({"width": "0"}, None, "width", None),
        ({"C": True}, {"COLUMNS": "30"}, "width", 30),
        ({}, {"COLUMNS": "30"}, "width", 80),
        ({"tabsize": "0"}, None, "tabsize", 0),
    ],
)
def test_parse_flags_reads_the_format_quoting_and_width(
    flags, env, attr, expected
):
    assert attrgetter(attr)(parse_flags(flags, env)) == expected


@pytest.mark.parametrize(
    "order,dots,shown",
    [
        (("all", "f"), True, True),
        (("f", "almost_all"), False, True),
        (("almost_all", "f"), True, True),
    ],
)
def test_the_last_of_a_A_and_f_says_which_dot_entries_show(order, dots, shown):
    parsed = parse_flags({dest: True for dest in order})
    assert (parsed.show_dot_entries, parsed.all_files) == (dots, shown)


def test_ignore_patterns_gather_i_b_and_a_hide_that_a_overrides():
    flags = {"ignore": ["v"], "ignore_backups": True, "hide": ["d"]}
    assert parse_flags(flags).ignore == ("v", "*~", ".*~", "d")
    assert parse_flags({**flags, "all": True}).ignore == ("v", "*~", ".*~")


def test_a_bad_environment_value_is_a_notice_not_a_refusal():
    parsed = parse_flags({"C": True}, {"QUOTING_STYLE": "x", "COLUMNS": "-5"})
    assert parsed.notices == (
        "ls: ignoring invalid value of environment variable "
        "QUOTING_STYLE: 'x'",
        "ls: ignoring invalid width in environment variable COLUMNS: '-5'",
    )


def test_a_pattern_skips_a_leading_dot_only_where_it_spells_one():
    assert ignored(("*",), "v")
    assert not ignored(("*",), ".h")
    assert ignored((".*",), ".")
    assert ignored((".*~",), ".y~")
    assert not ignored(("*~",), ".y~")


def test_rows_lay_out_in_columns_across_or_with_commas():
    rows = [("", name, "") for name in ("aaaa", "bbbb", "cccc", "dddd")]
    assert laid_out(rows, LsFormat.VERTICAL, 22, 8) == [
        "aaaa  cccc",
        "bbbb  dddd",
    ]
    assert laid_out(rows, LsFormat.HORIZONTAL, 22, 8) == [
        "aaaa  bbbb  cccc",
        "dddd",
    ]
    assert laid_out(rows, LsFormat.COMMAS, 17, 8) == [
        "aaaa, bbbb, cccc,",
        "dddd",
    ]
    marked = [("4 ", "a", "/"), ("8 ", "b", "")]
    assert laid_out(marked, LsFormat.SINGLE_COLUMN, 22, 8) == ["4 a/", "8 b"]
    assert laid_out([("", "a\udcffb", "")], LsFormat.VERTICAL, None, 8) == [
        "a\udcffb"
    ]


def test_a_name_the_locale_cannot_print_counts_as_ls_counts_it():
    # coreutils 9.7: -1 in UTF-8, its printable ASCII elsewhere.
    names = ["größe λ", "tab\tname", "a\udcffb"]
    assert name_widths(names) == [7, -1, -1]
    assert name_widths(names, utf8=False) == [4, 7, 2]
    assert name_widths(["a b", "c"], lambda name: f"'{name}'") == [5, 3]
    rows = [("", name, "") for name in ("sub", "tab\tname", "with space")]
    wide = [("", "x" * 20, ""), *rows]
    # The second column is too wide before the name that counts as -1.
    assert laid_out(wide, LsFormat.VERTICAL, 24, 8) == [
        "".join(row) for row in wide
    ]


@pytest.mark.asyncio
async def test_a_bare_name_lines_up_with_quoted_ones_in_columns_and_long():
    tree = _listing("a b", "c", "it's", "x~")
    assert (
        await _ls_lines(tree, {"C": True, "quoting_style": "shell"})
        == "'a b'   c  \"it's\"   x~\n"
    )
    assert (
        await _ls_lines(tree, {"args_1": True, "quoting_style": "shell"})
        == "'a b'\nc\n\"it's\"\nx~\n"
    )
    assert (
        await _ls_lines(tree, {"m": True, "quoting_style": "shell"})
        == "'a b', c, \"it's\", x~\n"
    )
    long = await _ls_lines(
        tree,
        {"args_l": True, "g": True, "o": True, "time_style": "+T"}
        | {"quoting_style": "shell"},
    )
    assert [row.split(" T ", 1)[1] for row in long.splitlines()[1:]] == [
        "'a b'",
        " c",
        '"it\'s"',
        " x~",
    ]
    assert (
        await _ls_lines(tree, {"C": True, "quoting_style": "c-maybe"})
        == "a b  c\tit's  x~\n"
    )


@pytest.mark.asyncio
async def test_ignored_names_and_dot_entries_are_left_out():
    tree = _listing(".h", ".y~", "v", "w~")
    assert (
        await _ls_lines(tree, {"almost_all": True, "ignore_backups": True})
        == ".h\nv\n"
    )
    assert await _ls_lines(tree, {"all": True, "ignore": [".*"]}) == "v\nw~\n"
    assert await _ls_lines(tree, {"hide": ["v"]}) == "w~\n"
    assert await _ls_lines(tree, {"all": True, "hide": ["v"]}) == (
        ".\n..\n.h\n.y~\nv\nw~\n"
    )


@pytest.mark.asyncio
async def test_s_leads_each_row_with_its_blocks_and_a_total():
    tree = _listing("a", "b")
    tree["/q/a"] = replace(tree["/q/a"], size=5)
    tree["/q/b"] = replace(tree["/q/b"], size=5000)
    assert await _ls_lines(tree, {"size": True}) == "total 12\n4 a\n8 b\n"
    assert await _ls_lines(tree, {"size": True, "inode": True}) == (
        "total 12\n? 4 a\n? 8 b\n"
    )
    assert await _ls_lines(tree, {"size": True, "human_readable": True}) == (
        "total 12K\n4.0K a\n8.0K b\n"
    )
    assert await _ls_lines(tree, {"size": True, "block_size": "512"}) == (
        "total 24\n 8 a\n16 b\n"
    )
    long = await _ls_lines(
        tree, {"size": True, "args_l": True, "g": True, "o": True}
    )
    assert long.splitlines()[1].startswith("4 -rw-r--r-- 1    5 ")
    tree["/q/b"] = replace(tree["/q/b"], size=None)
    assert await _ls_lines(tree, {"size": True}) == "total ?\n4 a\n? b\n"


@pytest.mark.asyncio
async def test_columns_come_from_the_environment_and_notices_lead_stderr():
    tree = _listing("aaaa", "bbbb", "cccc", "dddd")
    assert (
        await _ls_lines(tree, {"C": True}, {"COLUMNS": "22"})
        == "aaaa  cccc\nbbbb  dddd\n"
    )
    readdir, stat = _make_fs_backend(tree)
    out, io = await ls(
        [_spec("/q"), _spec("/nope")],
        readdir=readdir,
        stat=stat,
        flags=parse_flags({}, {"QUOTING_STYLE": "bogus"}),
    )
    await materialize(out)
    assert io.exit_code == LS_FAILURE
    assert io.stderr == (
        b"ls: ignoring invalid value of environment variable "
        b"QUOTING_STYLE: 'bogus'\n"
        b"ls: cannot access '/nope': No such file or directory\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "touch -d '2024-03-05 06:07:08' /d/a; ls -lD /d/a",
            "  -rw-r--r-- 1 root root 0 Mar  5  2024 /d/a\n//DIRED// 40 44\n"
            "//DIRED-OPTIONS// --quoting-style=literal\n",
        ),
        (
            "mkdir /d/e; ls --dired -l /d/e",
            "  total 0\n//DIRED-OPTIONS// --quoting-style=literal\n",
        ),
        (
            "mkdir /d/e /d/f; ls -lD /d/e /d/f",
            "  /d/e:\n  total 0\n\n  /d/f:\n  total 0\n//SUBDIRED// 2 6 21 25\n"
            "//DIRED-OPTIONS// --quoting-style=literal\n",
        ),
        (
            "touch -d '2024-03-05 06:07:08' '/d/b c'; ls -lDQ '/d/b c'",
            '  -rw-r--r-- 1 root root 0 Mar  5  2024 "/d/b c"\n//DIRED// 40 48\n'
            "//DIRED-OPTIONS// --quoting-style=c\n",
        ),
        (
            "touch -d '2024-03-05 06:07:08' /d/a; ls -l --author /d/a",
            "-rw-r--r-- 1 root root root 0 Mar  5  2024 /d/a\n",
        ),
        (
            "touch -d '2024-03-05 06:07:08' /d/a; ls -lg --author /d/a",
            "-rw-r--r-- 1 root root 0 Mar  5  2024 /d/a\n",
        ),
        ("touch /d/a; ls -D -C /d/a", "/d/a\n"),
    ],
)
async def test_ls_host_flags(line, stdout):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == ""


def test_ls_a_shows_hidden(env):
    env.create_file(".hidden", b"h")
    env.create_file("visible.txt", b"v")
    m_names = set(env.run("ls -a /data/").strip().split("\n"))
    assert ".hidden" in m_names
    assert "visible.txt" in m_names


def test_ls_r_reverse(env):
    env.create_file("a.txt", b"a")
    env.create_file("b.txt", b"b")
    env.create_file("c.txt", b"c")
    assert env.run("ls -r /data/").split() == ["c.txt", "b.txt", "a.txt"]


def test_ls_l(env):
    env.create_file("f.txt", b"hello")
    result = env.run("ls -l /data")
    assert "f.txt" in result


def test_ls_a(env):
    env.create_file("f.txt", b"hello")
    result = env.run("ls -a /data")
    assert "f.txt" in result


def test_ls_F(env):
    if env.resource_type == "s3":
        pytest.skip("S3 cannot stat virtual directories")
    env.create_file("sub/a.txt", b"hi")
    result = env.run("ls -F /data")
    assert "sub/" in result


def test_ls_A(env):
    env.create_file("f.txt", b"hi")
    result = env.run("ls -A /data")
    assert "f.txt" in result


def test_ls_h(env):
    env.create_file("f.txt", b"x" * 1024)
    result = env.run("ls -l -h /data")
    assert "K" in result or "f.txt" in result


def test_ls_t(env):
    env.create_file("a.txt", b"a")
    env.create_file("b.txt", b"b")
    result = env.run("ls -t /data")
    assert "a.txt" in result and "b.txt" in result


def test_ls_S(env):
    env.create_file("big.txt", b"x" * 100)
    env.create_file("small.txt", b"x")
    result = env.run("ls -S /data")
    lines = result.strip().splitlines()
    assert len(lines) >= 2


def test_ls_1(env):
    env.create_file("a.txt", b"a")
    env.create_file("b.txt", b"b")
    result = env.run("ls -1 /data")
    assert "\n" in result


def test_ls_1_keeps_l(env):
    env.create_file("a.txt", b"hello")
    env.create_file("b.txt", b"world")
    long = env.run("ls -l /data").strip()
    assert env.run("ls -l -1 /data").strip() == long
    assert env.run("ls -1 -l /data").strip() == long


def test_ls_R(env):
    if env.resource_type == "s3":
        pytest.skip("not supported on S3")
    env.create_file("sub/a.txt", b"hi")
    result = env.run("ls -R /data")
    assert "sub" in result and "a.txt" in result


def test_ls_d(env):
    if env.resource_type == "s3":
        pytest.skip("not supported on S3")
    result = env.run("ls -d /data")
    assert len(result.strip()) > 0


GNU_LS = [
    (
        "mkdir d; touch b a .h; ls",
        "a\nb\nd\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -a",
        ".\n..\n.h\na\nb\nd\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -A",
        ".h\na\nb\nd\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -F",
        "a\nb\nd/\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -p",
        "a\nb\nd/\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -r",
        "d\nb\na\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -1",
        "a\nb\nd\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -m",
        "a, b, d\n",
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -Q",
        '"a"\n"b"\n"d"\n',
        "",
        0,
    ),
    (
        "mkdir d; touch b a .h; ls -d d",
        "d\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f; ls -R d",
        "d:\ne\nf\n\nd/e:\n",
        "",
        0,
    ),
    (
        "printf 123 > b; printf 1 > a; ls -S",
        "b\na\n",
        "",
        0,
    ),
    (
        "touch a.z b.y c.x; ls -X",
        "c.x\nb.y\na.z\n",
        "",
        0,
    ),
    (
        "touch f10 f9 f1; ls -v",
        "f1\nf9\nf10\n",
        "",
        0,
    ),
    (
        "touch a b~ c; ls -B",
        "a\nc\n",
        "",
        0,
    ),
    (
        "touch a b c; ls -I b",
        "a\nc\n",
        "",
        0,
    ),
    (
        "touch a b c; ls --hide=b",
        "a\nc\n",
        "",
        0,
    ),
    (
        "mkdir d; touch a; ls --group-directories-first",
        "d\na\n",
        "",
        0,
    ),
    (
        "ls nope; echo rc=$?",
        "rc=2\n",
        "ls: cannot access 'nope': No such file or directory\n",
        0,
    ),
    (
        "touch a; ls a nope; echo rc=$?",
        "a\nrc=2\n",
        "ls: cannot access 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf 12 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --time-style=long-iso f",
        "-rw-r--r-- 1 root root 2 2000-01-02 03:04 f\n",
        "",
        0,
    ),
    (
        "printf 12 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -lgo --time-style=long-iso f",
        "-rw-r--r-- 1 2 2000-01-02 03:04 f\n",
        "",
        0,
    ),
    (
        "printf 12 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -ln --time-style=long-iso f",
        "-rw-r--r-- 1 0 0 2 2000-01-02 03:04 f\n",
        "",
        0,
    ),
    (
        "printf 12 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --time-style=+%Y f",
        "-rw-r--r-- 1 root root 2 2000 f\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/a d/b; ls -x d",
        "a  b\n",
        "",
        0,
    ),
    (
        "touch a; ln -s a l; ls -F l",
        "l@\n",
        "",
        0,
    ),
    (
        "touch a; ln -s a l; ls -l --time-style=+X l | cut -d' ' -f1,8-",
        "lrwxrwxrwx -> a\n",
        "",
        0,
    ),
    (
        "touch a; ln -s gone l; ls -L l; echo rc=$?",
        "rc=2\n",
        "ls: cannot access 'l': No such file or directory\n",
        0,
    ),
    (
        "touch 'a b'; ls --quoting-style=shell",
        "'a b'\n",
        "",
        0,
    ),
    (
        "touch 'a b'; ls -b",
        "a\\ b\n",
        "",
        0,
    ),
    (
        "touch a; ls --format=commas",
        "a\n",
        "",
        0,
    ),
    (
        "touch a b; ls -w 1",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a; ls --bogus; echo rc=$?",
        "rc=2\n",
        "ls: unrecognized option '--bogus'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/sub; "
        "touch d/f; "
        "printf x > d/x; "
        "chmod +x d/x; "
        "ln -s sub d/ld; "
        "ln -s nowhere d/dang; "
        "ln -s f d/lf; "
        "ls -lF --time-style=+X d | sed -E '1d; "
        "s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
        "lrwxrwxrwx dang -> nowhere\n"
        "-rw-r--r-- f\n"
        "lrwxrwxrwx ld -> sub/\n"
        "lrwxrwxrwx lf -> f\n"
        "drwxr-xr-x sub/\n"
        "-rwxr-xr-x x*\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; "
        "touch d/f; "
        "printf x > d/x; "
        "chmod +x d/x; "
        "ln -s sub d/ld; "
        "ln -s nowhere d/dang; "
        "ln -s f d/lf; "
        "ls -l --indicator-style=file-type --time-style=+X d | sed -E '1d; "
        "s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
        "lrwxrwxrwx dang -> nowhere\n"
        "-rw-r--r-- f\n"
        "lrwxrwxrwx ld -> sub/\n"
        "lrwxrwxrwx lf -> f\n"
        "drwxr-xr-x sub/\n"
        "-rwxr-xr-x x\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; "
        "touch d/f; "
        "printf x > d/x; "
        "chmod +x d/x; "
        "ln -s sub d/ld; "
        "ln -s nowhere d/dang; "
        "ln -s f d/lf; "
        "ls -lp --time-style=+X d | sed -E '1d; "
        "s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
        "lrwxrwxrwx dang -> nowhere\n"
        "-rw-r--r-- f\n"
        "lrwxrwxrwx ld -> sub\n"
        "lrwxrwxrwx lf -> f\n"
        "drwxr-xr-x sub/\n"
        "-rwxr-xr-x x\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; "
        "touch d/f; "
        "printf x > d/x; "
        "chmod +x d/x; "
        "ln -s sub d/ld; "
        "ln -s nowhere d/dang; "
        "ln -s f d/lf; "
        "ls -F d",
        "dang@\nf\nld@\nlf@\nsub/\nx*\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; "
        "touch d/f; "
        "printf x > d/x; "
        "chmod +x d/x; "
        "ln -s sub d/ld; "
        "ln -s nowhere d/dang; "
        "ln -s f d/lf; "
        "ls --indicator-style=classify -1 d",
        "dang@\nf\nld@\nlf@\nsub/\nx*\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; "
        "touch d/f; "
        "printf x > d/x; "
        "chmod +x d/x; "
        "ln -s sub d/ld; "
        "ln -s nowhere d/dang; "
        "ln -s f d/lf; "
        "ls -1 --file-type d",
        "dang@\nf\nld@\nlf@\nsub/\nx\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls -dF d/ld d/ld/",
        "d/ld@\nd/ld//\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls -LF d",
        "f\nld/\nsub/\n",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls -H d/ld",
        "",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls d/ld",
        "",
        "",
        0,
    ),
    (
        "mkdir -p d/sub; touch d/f d/sub/z; ls -R --indicator-style=slash d",
        "d:\nf\nsub/\n\nd/sub:\nz\n",
        "",
        0,
    ),
    (
        "mkdir -p a b; touch a/1 b/2; ls a b",
        "a:\n1\n\nb:\n2\n",
        "",
        0,
    ),
    (
        "mkdir -p a; touch f a/1; ls f a",
        "f\n\na:\n1\n",
        "",
        0,
    ),
    (
        "touch f; "
        "ls -l --time-style=+X f nope 2>&1 | sed -E "
        "'s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
        "ls: cannot access 'nope': No such file or directory\n-rw-r--r-- f\n",
        "",
        0,
    ),
    (
        "touch b a c; ls -U | sort",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "touch b a c; ls --sort=none | sort",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "touch bb a ccc; ls --sort=width",
        "a\nbb\nccc\n",
        "",
        0,
    ),
    (
        "touch bb a ccc; ls --sort=width -r",
        "ccc\nbb\na\n",
        "",
        0,
    ),
    (
        "touch b a; ls --sort=bogus; echo rc=$?",
        "rc=1\n",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "touch a.z b.a c; ls -X",
        "c\nb.a\na.z\n",
        "",
        0,
    ),
    (
        "touch a.z b.a c; ls --sort=extension -r",
        "a.z\nb.a\nc\n",
        "",
        0,
    ),
    (
        "printf 333 > b; printf 1 > a; printf 22 > c; ls -S",
        "b\nc\na\n",
        "",
        0,
    ),
    (
        "printf 333 > b; printf 1 > a; printf 22 > c; ls -Sr",
        "a\nc\nb\n",
        "",
        0,
    ),
    (
        "touch -d 2000-01-01 b; "
        "touch -d 2001-01-01 a; "
        "touch -d 1999-01-01 c; "
        "ls -t",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "touch -d 2000-01-01 b; "
        "touch -d 2001-01-01 a; "
        "touch -d 1999-01-01 c; "
        "ls -tr",
        "c\nb\na\n",
        "",
        0,
    ),
    (
        "touch f10 f9 f1; ls --sort=version -r",
        "f10\nf9\nf1\n",
        "",
        0,
    ),
    (
        "touch a b; ls --zero | od -c | head -1",
        "0000000   a  \\0   b  \\0\n",
        "",
        0,
    ),
    (
        "touch a b; ls --dired --zero; echo rc=$?",
        "rc=2\n",
        "ls: --dired and --zero are incompatible\n",
        0,
    ),
    (
        "touch a b; ls -l --dired | tail -2",
        "//DIRED// 50 51 92 93\n//DIRED-OPTIONS// --quoting-style=literal\n",
        "",
        0,
    ),
    (
        "touch a b~ .h; ls -B",
        "a\n",
        "",
        0,
    ),
    (
        "touch a b~ .h; ls -A",
        ".h\na\nb~\n",
        "",
        0,
    ),
    (
        "touch a b .h; ls -a",
        ".\n..\n.h\na\nb\n",
        "",
        0,
    ),
    (
        "touch a b c; ls -a --hide=b",
        ".\n..\na\nb\nc\n",
        "",
        0,
    ),
    (
        "touch a b c; ls -m",
        "a, b, c\n",
        "",
        0,
    ),
    (
        "touch aaaa bbbb cccc dddd; ls -C -w 12",
        "aaaa  cccc\nbbbb  dddd\n",
        "",
        0,
    ),
    (
        "touch aaaa bbbb cccc dddd; ls -C -w 12 -T 1",
        "aaaa\t cccc\nbbbb\t dddd\n",
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls -Q",
        '"a b"\n"c\\"d"\n',
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls --quoting-style=shell",
        "'a b'\n'c\"d'\n",
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls --quoting-style=shell-always",
        "'a b'\n'c\"d'\n",
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls --quoting-style=c",
        '"a b"\n"c\\"d"\n',
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls --quoting-style=escape",
        'a\\ b\nc"d\n',
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls --quoting-style=literal",
        'a b\nc"d\n',
        "",
        0,
    ),
    (
        "touch 'a b' 'c\"d'; ls --quoting-style=bogus; echo rc=$?",
        "rc=1\n",
        "ls: invalid argument 'bogus' for '--quoting-style'\n"
        "Valid arguments are:\n"
        "  - 'literal'\n"
        "  - 'shell'\n"
        "  - 'shell-always'\n"
        "  - 'shell-escape'\n"
        "  - 'shell-escape-always'\n"
        "  - 'c'\n"
        "  - 'c-maybe'\n"
        "  - 'escape'\n"
        "  - 'locale'\n"
        "  - 'clocale'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "touch \"$(printf 'a\\tb')\"; ls -b",
        "a\\tb\n",
        "",
        0,
    ),
    (
        "touch \"$(printf 'a\\tb')\"; ls -N | od -c | head -1",
        "0000000   a  \\t   b  \\n\n",
        "",
        0,
    ),
    (
        "touch \"$(printf 'a\\tb')\"; ls -q",
        "a?b\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; chmod +x f; ln -s f l; ls -F",
        "d/\nf*\nl@\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; chmod +x f; ln -s f l; ls --indicator-style=slash",
        "d/\nf\nl\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "touch f; "
        "chmod +x f; "
        "ln -s f l; "
        "ls --indicator-style=file-type",
        "d/\nf\nl@\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "touch f; "
        "chmod +x f; "
        "ln -s f l; "
        "ls --indicator-style=classify",
        "d/\nf*\nl@\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; ls --indicator-style=bogus; echo rc=$?",
        "rc=1\n",
        "ls: invalid argument 'bogus' for '--indicator-style'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'slash'\n"
        "  - 'file-type'\n"
        "  - 'classify'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; touch f; ls -p",
        "d/\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; ls --classify=always",
        "d/\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; ls --classify=never",
        "d\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; ls --file-type",
        "d/\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; ls --group-directories-first",
        "d\nf\n",
        "",
        0,
    ),
    (
        "mkdir d e; touch a f; ls --group-directories-first -r",
        "e\nd\nf\na\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -n f",
        "-rw-r--r-- 1 0 0 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -g f",
        "-rw-r--r-- 1 root 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -o f",
        "-rw-r--r-- 1 root 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "TZ=UTC ls --full-time f",
        "-rw-r--r-- 1 root root 5 2000-01-02 03:04:05.000000000 +0000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --time-style=+%Y f",
        "-rw-r--r-- 1 root root 5 2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --time-style=iso f",
        "-rw-r--r-- 1 root root 5 2000-01-02  f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --time-style=long-iso f",
        "-rw-r--r-- 1 root root 5 2000-01-02 03:04 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --time-style=locale f",
        "-rw-r--r-- 1 root root 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; ls -l --time-style=bogus f; echo rc=$?",
        "rc=2\n",
        "ls: invalid argument 'bogus' for 'time style'\n"
        "Valid arguments are:\n"
        "  - [posix-]full-iso\n"
        "  - [posix-]long-iso\n"
        "  - [posix-]iso\n"
        "  - [posix-]locale\n"
        "  - +FORMAT (e.g., +%H:%M) for a 'date'-style format\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -lh f",
        "-rw-r--r-- 1 root root 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --si f",
        "-rw-r--r-- 1 root root 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; "
        "touch -d '2000-01-02 03:04' f; "
        "ls -l --block-size=K f",
        "-rw-r--r-- 1 root root 1K Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; ls -s --block-size=1 --apparent-size f; echo rc=$?",
        "rc=2\n",
        "ls: unrecognized option '--apparent-size'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "printf 12345 > f; ls -l --block-size=x f; echo rc=$?",
        "rc=2\n",
        "ls: invalid --block-size argument 'x'\n",
        0,
    ),
    (
        "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --author f",
        "-rw-r--r-- 1 root root root 5 Jan  2  2000 f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f d/e/g; ls -R d",
        "d:\ne\nf\n\nd/e:\ng\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f d/e/g; ls -R1 d",
        "d:\ne\nf\n\nd/e:\ng\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f d/e/g; ls -d d d/e",
        "d\nd/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f d/e/g; ls -d */",
        "d/\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f; ln -s d l; ls -L l",
        "e\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f; ln -s d l; ls -H l",
        "e\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f; ln -s d l; ls l",
        "e\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch d/f; ln -s d l; ls -l l | cut -c1,45-",
        "l\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls nope d; echo rc=$?",
        "d:\nf\nrc=2\n",
        "ls: cannot access 'nope': No such file or directory\n",
        0,
    ),
    (
        "touch f; ls f nope; echo rc=$?",
        "f\nrc=2\n",
        "ls: cannot access 'nope': No such file or directory\n",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --format=commas d",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --format=single-column d",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --format=across d",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --format=bogus d; echo rc=$?",
        "rc=1\n",
        "ls: invalid argument 'bogus' for '--format'\n"
        "Valid arguments are:\n"
        "  - 'verbose', 'long'\n"
        "  - 'commas'\n"
        "  - 'horizontal', 'across'\n"
        "  - 'vertical'\n"
        "  - 'single-column'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --color=never d",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --color=bogus d; echo rc=$?",
        "rc=1\n",
        "ls: invalid argument 'bogus' for '--color'\n"
        "Valid arguments are:\n"
        "  - 'always', 'yes', 'force'\n"
        "  - 'never', 'no', 'none'\n"
        "  - 'auto', 'tty', 'if-tty'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; touch d/f; ls -Z d",
        "? f\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls -k -s d | head -1",
        "total 0\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --width=x d; echo rc=$?",
        "rc=2\n",
        "ls: invalid line width: 'x'\n",
        0,
    ),
    (
        "mkdir d; touch d/f; ls --tabsize=x d; echo rc=$?",
        "rc=2\n",
        "ls: invalid tab size: 'x'\n",
        0,
    ),
    (
        "mkdir d; touch d/f; ls -w 0 d",
        "f\n",
        "",
        0,
    ),
    (
        "touch a b; ls -1 a b",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --literal",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --escape",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --directory .",
        ".\n",
        "",
        0,
    ),
    (
        "touch a b; ls --ignore-backups",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --reverse",
        "b\na\n",
        "",
        0,
    ),
    (
        "touch a b; ls --almost-all",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --dereference-command-line-symlink-to-dir",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --time=atime --sort=time | sort",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls --time=bogus; echo rc=$?",
        "rc=1\n",
        "ls: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "  - 'mtime', 'modification'\n"
        "  - 'birth', 'creation'\n"
        "Try 'ls --help' for more information.\n",
        0,
    ),
    (
        "touch a b; ls -c | sort",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch a b; ls -u | sort",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ls --hyperlink=always f | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/f\u0007f\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ls -1 --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/f\u0007f\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "ls --hyperlink=always d | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/d/f\u0007f\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > 'a b'; "
        "ls --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/a%20b\u0007a b\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > 'a b'; "
        "ls -Q --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
        '\u001b]8;;file:///data/a%20b\u0007"a b"\u001b]8;;\u0007\n',
        "",
        0,
    ),
    (
        "printf a > 'a b'; "
        "ls --quoting-style=shell --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/a%20b\u0007'a b'\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > '\u00e9#%'; "
        "ls --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/%c3%a9%23%25\u0007\u00e9#%\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "ls -R --hyperlink=always | sed 's|file://[^/]*/|file:///|g'",
        "\u001b]8;;file:///data\u0007.\u001b]8;;\u0007:\n"
        "\u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007\n"
        "\n"
        "\u001b]8;;file:///data/d\u0007./d\u001b]8;;\u0007:\n"
        "\u001b]8;;file:///data/d/f\u0007f\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ls -F --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
        "\u001b]8;;file:///data/f\u0007f\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "touch aaa b cc; ls --sort=width",
        "b\ncc\naaa\n",
        "",
        0,
    ),
    (
        "touch aaa b cc; ls --sort=width -r",
        "aaa\ncc\nb\n",
        "",
        0,
    ),
    (
        "touch aaa b cc dd; ls --sort=width -1",
        "b\ncc\ndd\naaa\n",
        "",
        0,
    ),
    (
        "touch a.x b.x c.y a b.y; ls -X",
        "a\na.x\nb.x\nb.y\nc.y\n",
        "",
        0,
    ),
    (
        "touch a.x b.x c.y a b.y; ls -X -r",
        "c.y\nb.y\nb.x\na.x\na\n",
        "",
        0,
    ),
    (
        "ln -s l l; ls -L l; echo rc=$?",
        "rc=2\n",
        "ls: cannot access 'l': Too many levels of symbolic links\n",
        0,
    ),
    (
        "ln -s l l; ls -lL l; echo rc=$?",
        "rc=2\n",
        "ls: cannot access 'l': Too many levels of symbolic links\n",
        0,
    ),
    (
        "mkdir d; ln -s .. d/up; ls -LR d 2>&1 | head -5; echo rc=$?",
        "d:\nup\n\nd/up:\nd\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; ln -s .. d/e/up; ls -LR d; echo rc=$?",
        "d:\ne\n\nd/e:\nup\nrc=2\n",
        "ls: d/e/up: not listing already-listed directory\n",
        0,
    ),
    (
        "touch b a; ls -U | sort",
        "a\nb\n",
        "",
        0,
    ),
    (
        "touch b a; ls -f | sort",
        ".\n..\na\nb\n",
        "",
        0,
    ),
    (
        "touch b a .h; ls -A",
        ".h\na\nb\n",
        "",
        0,
    ),
    (
        "touch b a .h; ls -a",
        ".\n..\n.h\na\nb\n",
        "",
        0,
    ),
    (
        "touch b a .h; ls -aA",
        ".h\na\nb\n",
        "",
        0,
    ),
    (
        "touch b a .h; ls -Aa",
        ".\n..\n.h\na\nb\n",
        "",
        0,
    ),
    (
        "ln -s nowhere l; "
        "ls -l --hyperlink=always l | sed 's|file://[^/]*/|file:///|g; "
        "s/^.*[0-9]:[0-9][0-9] //'",
        "\u001b]8;;file:///data/nowhere\u0007l\u001b]8;;\u0007 -> \u001b]8;;file:///data/nowhere\u0007nowhere\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "ln -s d l; "
        "ls -l --hyperlink=always l | sed 's|file://[^/]*/|file:///|g; "
        "s/^.*[0-9]:[0-9][0-9] //'",
        "\u001b]8;;file:///data/d\u0007l\u001b]8;;\u0007 -> \u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s f l; "
        "ls --hyperlink=always l | sed 's|file://[^/]*/|file:///|g'",
        "\u001b]8;;file:///data/f\u0007l\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s f l; "
        "ls -L --hyperlink=always l | sed 's|file://[^/]*/|file:///|g'",
        "\u001b]8;;file:///data/f\u0007l\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf a > d/f; "
        "ls --hyperlink=always d e | sed 's|file://[^/]*/|file:///|g'",
        "\u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007:\n"
        "\u001b]8;;file:///data/d/f\u0007f\u001b]8;;\u0007\n"
        "\n"
        "\u001b]8;;file:///data/e\u0007e\u001b]8;;\u0007:\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "ls -R --hyperlink=always d | sed 's|file://[^/]*/|file:///|g'",
        "\u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007:\n"
        "\u001b]8;;file:///data/d/e\u0007e\u001b]8;;\u0007\n"
        "\n"
        "\u001b]8;;file:///data/d/e\u0007d/e\u001b]8;;\u0007:\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "ln -s d l; "
        "ls --hyperlink=always l/ | sed 's|file://[^/]*/|file:///|g'",
        "\u001b]8;;file:///data/d/e\u0007e\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s ../data/f l; "
        "ls -l --hyperlink=always l | sed 's|file://[^/]*/|file:///|g; "
        "s/^.*[0-9]:[0-9][0-9] //'",
        "\u001b]8;;file:///data/f\u0007l\u001b]8;;\u0007 -> \u001b]8;;file:///data/f\u0007../data/f\u001b]8;;\u0007\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 3",
        "a\nb\nc\ndd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 3",
        "a\nb\nc\ndd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 4",
        "a  dd\nb  ee\nc\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 4",
        "a\nb\nc\ndd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 6",
        "a  dd\nb  ee\nc\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 6",
        "a\nb\nc\ndd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 7",
        "a  dd\nb  ee\nc\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 7",
        "a\nb\nc\ndd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 8",
        "a  dd\nb  ee\nc\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 8",
        "a   b\nc   dd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 10",
        "a  dd\nb  ee\nc\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 10",
        "a   b\nc   dd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -C -w 11",
        "a  c   ee\nb  dd\n",
        "",
        0,
    ),
    (
        "touch a b c dd ee; ls -x -w 11",
        "a   b\nc   dd\nee\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 3",
        "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 3",
        "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 4",
        "a  f\nb  g\nc  h\nd  i\ne  j\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 4",
        "a  b\nc  d\ne  f\ng  h\ni  j\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 6",
        "a  f\nb  g\nc  h\nd  i\ne  j\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 6",
        "a  b\nc  d\ne  f\ng  h\ni  j\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 7",
        "a  e  i\nb  f  j\nc  g\nd  h\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 7",
        "a  b  c\nd  e  f\ng  h  i\nj\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 8",
        "a  e  i\nb  f  j\nc  g\nd  h\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 8",
        "a  b  c\nd  e  f\ng  h  i\nj\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 10",
        "a  d  g  j\nb  e  h\nc  f  i\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 10",
        "a  b  c  d\ne  f  g  h\ni  j\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -C -w 11",
        "a  d  g  j\nb  e  h\nc  f  i\n",
        "",
        0,
    ),
    (
        "touch a b c d e f g h i j; ls -x -w 11",
        "a  b  c  d\ne  f  g  h\ni  j\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 3",
        "a\nbb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 3",
        "a\nbb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 4",
        "a\nbb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 4",
        "a  bb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 6",
        "a\nbb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 6",
        "a  bb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 7",
        "a\nbb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 7",
        "a  bb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 8",
        "a   c\nbb\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 8",
        "a  bb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 10",
        "a   c\nbb\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 10",
        "a  bb\nc\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -C -w 11",
        "a  bb  c\n",
        "",
        0,
    ),
    (
        "touch a bb c; ls -x -w 11",
        "a  bb  c\n",
        "",
        0,
    ),
    # GNU's option loop checks each value as it takes it and stops at the
    # first word getopt refuses, so a bad value typed before that word is
    # the one refused; typed after it, or valid, the word is.
    (
        "ls --block-size=x --nope",
        "",
        "ls: invalid --block-size argument 'x'\n",
        2,
    ),
    (
        "ls --color=bogus --color",
        "",
        "ls: invalid argument 'bogus' for '--color'\n"
        "Valid arguments are:\n"
        "  - 'always', 'yes', 'force'\n"
        "  - 'never', 'no', 'none'\n"
        "  - 'auto', 'tty', 'if-tty'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --color=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--color'\n"
        "Valid arguments are:\n"
        "  - 'always', 'yes', 'force'\n"
        "  - 'never', 'no', 'none'\n"
        "  - 'auto', 'tty', 'if-tty'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --format=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--format'\n"
        "Valid arguments are:\n"
        "  - 'verbose', 'long'\n"
        "  - 'commas'\n"
        "  - 'horizontal', 'across'\n"
        "  - 'vertical'\n"
        "  - 'single-column'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --hyperlink=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--hyperlink'\n"
        "Valid arguments are:\n"
        "  - 'always', 'yes', 'force'\n"
        "  - 'never', 'no', 'none'\n"
        "  - 'auto', 'tty', 'if-tty'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --indicator-style=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--indicator-style'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'slash'\n"
        "  - 'file-type'\n"
        "  - 'classify'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --nope --sort=bogus",
        "",
        "ls: unrecognized option '--nope'\n"
        "Try 'ls --help' for more information.\n",
        2,
    ),
    (
        "ls --quoting-style=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--quoting-style'\n"
        "Valid arguments are:\n"
        "  - 'literal'\n"
        "  - 'shell'\n"
        "  - 'shell-always'\n"
        "  - 'shell-escape'\n"
        "  - 'shell-escape-always'\n"
        "  - 'c'\n"
        "  - 'c-maybe'\n"
        "  - 'escape'\n"
        "  - 'locale'\n"
        "  - 'clocale'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus --all=x",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus --sort",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus --sort=size --nope",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus -I",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus -w x",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=bogus -y",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --sort=s --nope",
        "",
        "ls: unrecognized option '--nope'\n"
        "Try 'ls --help' for more information.\n",
        2,
    ),
    (
        "ls --sort=size --nope",
        "",
        "ls: unrecognized option '--nope'\n"
        "Try 'ls --help' for more information.\n",
        2,
    ),
    (
        "ls --sort=size --sort=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --time-style=bogus --nope",
        "",
        "ls: unrecognized option '--nope'\n"
        "Try 'ls --help' for more information.\n",
        2,
    ),
    (
        "ls --time-style=bogus --sort=bogus",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls --time=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "  - 'mtime', 'modification'\n"
        "  - 'birth', 'creation'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls -I",
        "",
        "ls: option requires an argument -- 'I'\n"
        "Try 'ls --help' for more information.\n",
        2,
    ),
    (
        "ls -I x --sort=bogus --nope",
        "",
        "ls: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'size'\n"
        "  - 'time'\n"
        "  - 'version'\n"
        "  - 'extension'\n"
        "  - 'name'\n"
        "  - 'width'\n"
        "Try 'ls --help' for more information.\n",
        1,
    ),
    (
        "ls -T x --nope",
        "",
        "ls: invalid tab size: 'x'\n",
        2,
    ),
    (
        "ls -T x -w y --nope",
        "",
        "ls: invalid tab size: 'x'\n",
        2,
    ),
    (
        "ls -w x --nope",
        "",
        "ls: invalid line width: 'x'\n",
        2,
    ),
    (
        "ls -w x --sort=bogus",
        "",
        "ls: invalid line width: 'x'\n",
        2,
    ),
    (
        "touch 'a b' c; ls -C --zero | tr '\\0' @; echo; ls --zero -C | tr "
        "'\\0' @; ls -Q --zero | tr '\\0' @; echo; ls --zero -Q | tr '\\0' @",
        'a b@c@\na b  c@a b@c@\n"a b"@"c"@',
        "",
        0,
    ),
    (
        "touch a b; ls -q --zero -m | tr '\\0' @; ls -l --zero | wc -l",
        "a, b@0\n",
        "",
        0,
    ),
    (
        "mkdir d; touch f; ls -p --classify=never; ls --file-type "
        "--classify=auto; ls -p -F",
        "d/\nf\nd/\nf\nd/\nf\n",
        "",
        0,
    ),
    (
        "touch $'t\\tb' c x~; LC_ALL=C.UTF-8 ls -C -w 40; LC_ALL=C ls -C -w "
        "40; ls -C -w 40",
        "c  t\tb    x~\nc  t\tb  x~\nc  t\tb  x~\n",
        "",
        0,
    ),
    (
        "touch $'t\\tab' a größe; LC_ALL=C.UTF-8 ls --sort=width; LC_ALL=C "
        "ls --sort=width",
        "t\tab\na\ngröße\na\ngröße\nt\tab\n",
        "",
        0,
    ),
    (
        "touch aaaa bb cccc d; ls -s -m | tail -n 1 | tr -d 0-9; ls -C -w 12 "
        "-F; ls -x -w 12",
        " aaaa,  bb,  cccc,  d\naaaa  cccc\nbb    d\naaaa  bb\ncccc  d\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_LS)
async def test_ls_answers_as_gnu_coreutils_does(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


GNU_LS_REFUSALS = [
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; ls d; echo rc=$?",
        "rc=2\n",
        "ls: cannot open directory 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; ls -R; echo rc=$?",
        ".:\nd\nrc=1\n",
        "ls: cannot open directory './d': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; ls -R d; echo rc=$?",
        "d:\ne\nrc=1\n",
        "ls: cannot open directory 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; ls -R /data/d; echo rc=$?",
        "/data/d:\ne\nrc=1\n",
        "ls: cannot open directory '/data/d/e': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; ls -R ./d/; echo rc=$?",
        "./d/:\ne\nrc=1\n",
        "ls: cannot open directory './d/e': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; ls d/f; echo rc=$?",
        "rc=2\n",
        "ls: cannot access 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; ls -l d; echo rc=$?",
        "rc=2\n",
        "ls: cannot open directory 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; ls -a d; echo rc=$?",
        "rc=2\n",
        "ls: cannot open directory 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
            ("read_tree", "/d/e", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir -p d/e; printf a > d/f; test -e .arm; ls -R1 d; echo rc=$?",
        "d:\ne\nf\nrc=1\n",
        "ls: cannot open directory 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; ls -d d/e; echo rc=$?",
        "rc=2\n",
        "ls: cannot access 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_LS_REFUSALS
)
async def test_ls_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


GNU_STDIN_LINKS = [
    (
        "ls -l /dev/stdin | cut -c1-10; ls -l /dev/stdin | sed 's/.* \\/dev/\\/dev/'",
        "lrwxrwxrwx\n/dev/stdin -> /proc/self/fd/0\n",
        "",
        0,
    ),
    (
        "ls -l /dev/fd/0 < /dev/null | cut -c1-10; "
        "ls -l /dev/fd/0 < /dev/null | sed 's/.* \\/dev/\\/dev/'",
        "lr-x------\n/dev/null\n",
        "",
        0,
    ),
    (
        "echo hi > f; ls -l /dev/fd/0 < f | sed 's/.* \\/dev/\\/dev/'",
        "/dev/fd/0 -> /data/f\n",
        "",
        0,
    ),
    (
        "ls -lL /dev/fd/0 < /dev/null | cut -c1-10",
        "crw-rw-rw-\n",
        "",
        0,
    ),
    (
        "ls /dev/fd/0 <&-; echo rc=$?",
        "rc=2\n",
        "ls: cannot access '/dev/fd/0': No such file or directory\n",
        0,
    ),
    (
        "ls -l /dev/fd/0 <&-; echo rc=$?",
        "rc=2\n",
        "ls: cannot access '/dev/fd/0': No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDIN_LINKS
)
async def test_ls_sees_the_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin is root's link to /proc/self/fd/0, and
    # /dev/fd/0 the owner's link to what the descriptor has open, gone
    # with none open.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_ls_cross_mount_parent_keeps_listing_on_its_mount():
    machine = ScriptedMachine("box", FakeFiles().answer)
    ws = Workspace(
        {
            "/": MachineVFS(MachineVFSConfig(root="/")),
            "/workspace": RAMVFS(),
        },
        mode=MountMode.WRITE,
        machines={"box": machine},
        env={"PATH": "/usr/bin"},
    )
    try:
        result = await ws.shell("ls -la", cwd="/workspace")
        out = await result.stdout_str()
        assert (result.exit_code, await result.stderr_str()) == (0, "")
        assert machine.exec_calls == 0, machine.lines
        assert "drwxr-xr-x 1 root root 4096 - .." in out.splitlines()

        assert await run(ws, "mkdir /workspace/sub") == (0, "", "")
        code, out, err = await run(
            ws, "ls -la --time-style=+STAMP /workspace/sub"
        )
        assert (code, err) == (0, "")
        assert "drwxr-xr-x 3 root root 4096 STAMP .." in out.splitlines()
    finally:
        await ws.close()
