from dataclasses import asdict, replace
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest

from mirage.commands.builtin.generic.find import (
    find_generic as stream_walk_find,
)
from mirage.commands.builtin.generic.find import parse_find_args
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.core.generic.find import walk_find
from mirage.core.generic.types import FindArgs, Mtime, Name, Not, Or
from mirage.errors.types import CommandTimeoutError
from mirage.io.types import IOResult, materialize
from mirage.types import (
    ContentType,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.vfs_io import BatchedRAM


async def _rows(*args, **kwargs):
    return [row async for run in walk_find(*args, **kwargs) for row in run]


async def find_generic(*args, **kwargs):
    out, io = await stream_walk_find(*args, **kwargs)
    return await materialize(out), io


def _defaults() -> dict:
    return asdict(FindArgs())


def test_parse_find_args_empty_returns_defaults():
    args = parse_find_args(())
    assert asdict(args) == _defaults()


@pytest.mark.parametrize(
    "kwargs,expected,filled",
    [
        ({"name": "*.txt"}, {"name": "*.txt", "or_names": None}, ()),
        (
            {"iname": "HELLO.*", "path": "**/sub/*"},
            {"iname": "HELLO.*", "path_pattern": "**/sub/*"},
            (),
        ),
        (
            {"maxdepth": "3", "mindepth": "1"},
            {"maxdepth": 3, "mindepth": 1},
            (),
        ),
        ({"size": "+500c"}, {"min_size": 501, "max_size": None}, ()),
        ({"size": "-1k"}, {"min_size": None, "max_size": 0}, ()),
        ({"size": "1k"}, {"min_size": 1, "max_size": 1024}, ()),
        ({"mtime": "-1"}, {"mtime_max": None}, ("mtime_min",)),
        ({"mtime": "+7"}, {"mtime_min": None}, ("mtime_max",)),
        ({"type": "d"}, {"type": "d"}, ()),
        ({"type": "f"}, {"type": "f"}, ()),
        ({"type": "symlink"}, {"type": "symlink"}, ()),
    ],
)
def test_parse_find_args_reads_each_flag(kwargs, expected, filled):
    args = parse_find_args((), **kwargs)
    got = {field: getattr(args, field) for field in expected}
    assert got == expected
    assert [type(v) for v in got.values()] == [
        type(v) for v in expected.values()
    ]
    assert all(getattr(args, field) is not None for field in filled)


def test_parse_find_args_unknown_predicate_raises():
    with pytest.raises(UsageError, match="find: unknown predicate `-bogus'"):
        parse_find_args(("-bogus",))


def test_parse_find_args_negation_builds_not_tree():
    args = parse_find_args(("-not", "-name", "*.pyc"))
    assert args.tree == Not(Name("*.pyc"))


def test_parse_find_args_or_builds_or_tree():
    args = parse_find_args(("-name", "*.txt", "-o", "-name", "*.py"))
    assert args.tree == Or([Name("*.txt"), Name("*.py")])


def _root_spec() -> PathSpec:
    return PathSpec(vfs_path="", virtual="/", directory="/", resolved=False)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "readdir,args,expected",
    [
        pytest.param(
            AsyncMock(side_effect=FileNotFoundError("/")),
            FindArgs(),
            [],
            id="readdir",
        ),
        pytest.param(
            AsyncMock(return_value=["/mystery"]),
            FindArgs(type="f"),
            ["/mystery"],
            id="type-stat-falls-back-to-file",
        ),
        pytest.param(
            AsyncMock(return_value=["/a.json"]),
            FindArgs(min_size=1),
            [],
            id="size-stat-drops-the-entry",
        ),
    ],
)
async def test_walk_find_tolerates_not_found(readdir, args, expected):
    stat = AsyncMock(side_effect=FileNotFoundError("gone"))
    results = await _rows(_root_spec(), readdir=readdir, stat=stat, args=args)
    assert results == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "readdir,stat,args,match",
    [
        pytest.param(
            AsyncMock(side_effect=ValueError("bad page token")),
            AsyncMock(
                return_value=FileStat(name="/", type=FileType.DIRECTORY)
            ),
            FindArgs(),
            "bad page token",
            id="readdir",
        ),
        pytest.param(
            AsyncMock(return_value=["/mystery"]),
            AsyncMock(side_effect=ValueError("rate limited")),
            FindArgs(),
            "rate limited",
            id="stat",
        ),
        pytest.param(
            AsyncMock(return_value=["/a.json"]),
            AsyncMock(side_effect=ValueError("rate limited")),
            FindArgs(min_size=1),
            "rate limited",
            id="size-stat",
        ),
    ],
)
async def test_walk_find_propagates_any_other_error(
    readdir, stat, args, match
):
    with pytest.raises(ValueError, match=match):
        await _rows(_root_spec(), readdir=readdir, stat=stat, args=args)


@pytest.mark.asyncio
async def test_walk_find_emits_start_path_at_depth_zero():
    readdir = AsyncMock(return_value=["/child.txt"])
    stat = AsyncMock(return_value=FileStat(name="/", type=FileType.DIRECTORY))
    results = await _rows(
        _root_spec(),
        readdir=readdir,
        stat=stat,
        args=FindArgs(maxdepth=0),
    )
    assert results == ["/"]
    readdir.assert_not_awaited()


def _flaky(exc: Exception, calls: list[str] | None = None):
    """A readdir/stat pair whose one entry fails its stat like a dropped
    request, every other entry answering.

    Args:
        exc (Exception): what the failing entry's stat raises.
        calls (list[str] | None): records every path statted.
    """
    stats = {
        "/": FileStat(name="/", type=FileType.DIRECTORY),
        **{
            f"/{n}.json": FileStat(
                name=f"{n}.json", size=1, type=FileType.FILE
            )
            for n in "abc"
        },
    }

    async def readdir(spec: PathSpec):
        return ["/a.json", "/b.json", "/c.json"]

    async def stat(spec: PathSpec):
        if calls is not None:
            calls.append(spec.virtual)
        if spec.virtual == "/b.json":
            raise exc
        return stats[spec.virtual]

    return readdir, stat


@pytest.mark.asyncio
async def test_walk_find_records_an_entry_whose_stat_fails_and_walks_on():
    exc = RuntimeError("upstream 502 Bad Gateway")
    readdir, stat = _flaky(exc)
    unstatted: dict[str, Exception] = {}
    results = await _rows(
        _root_spec(),
        readdir=readdir,
        stat=stat,
        args=FindArgs(type="f"),
        unstatted=unstatted,
    )
    assert results == ["/a.json", "/b.json", "/c.json"]
    assert unstatted == {"/b.json": exc}


@pytest.mark.asyncio
async def test_walk_find_fails_a_stat_test_without_asking_again():
    calls: list[str] = []
    readdir, stat = _flaky(RuntimeError("upstream 502 Bad Gateway"), calls)
    results = await _rows(
        _root_spec(),
        readdir=readdir,
        stat=stat,
        args=FindArgs(min_size=1),
        unstatted={},
    )
    assert results == ["/", "/a.json", "/c.json"]
    assert calls.count("/b.json") == 1


@pytest.mark.asyncio
async def test_walk_find_keeps_an_unstatted_entry_another_or_arm_matches():
    exc = RuntimeError("upstream 502 Bad Gateway")
    readdir, stat = _flaky(exc)
    unstatted: dict[str, Exception] = {}
    results = await _rows(
        _root_spec(),
        readdir=readdir,
        stat=stat,
        args=FindArgs(tree=Or([Name("b.json"), Mtime(None, 0.0)])),
        unstatted=unstatted,
    )
    assert results == ["/b.json"]
    assert unstatted == {"/b.json": exc}


@pytest.mark.asyncio
async def test_walk_find_propagates_an_entry_failure_it_does_not_collect():
    readdir, stat = _flaky(RuntimeError("upstream 502 Bad Gateway"))
    with pytest.raises(RuntimeError, match="502"):
        await _rows(
            _root_spec(),
            readdir=readdir,
            stat=stat,
            args=FindArgs(),
        )


@pytest.mark.asyncio
async def test_walk_find_propagates_a_timeout_even_when_collecting():
    readdir, stat = _flaky(CommandTimeoutError("stat", 5))
    with pytest.raises(CommandTimeoutError):
        await _rows(
            _root_spec(),
            readdir=readdir,
            stat=stat,
            args=FindArgs(),
            unstatted={},
        )


@pytest.mark.asyncio
async def test_walk_find_empty_matches_empty_files_and_dirs():
    async def readdir(spec: PathSpec):
        table = {
            "/": ["/empty.txt", "/full.txt", "/empty-dir", "/full-dir"],
            "/empty-dir": [],
            "/full-dir": ["/full-dir/a.txt"],
        }
        return table[spec.virtual]

    async def stat(spec: PathSpec):
        stats = {
            "/": FileStat(name="/", type=FileType.DIRECTORY),
            "/empty.txt": FileStat(
                name="empty.txt",
                size=0,
                type=FileType.FILE,
                content=ContentType.TEXT,
            ),
            "/full.txt": FileStat(
                name="full.txt",
                size=1,
                type=FileType.FILE,
                content=ContentType.TEXT,
            ),
            "/empty-dir": FileStat(name="empty-dir", type=FileType.DIRECTORY),
            "/full-dir": FileStat(name="full-dir", type=FileType.DIRECTORY),
            "/full-dir/a.txt": FileStat(
                name="a.txt",
                size=1,
                type=FileType.FILE,
                content=ContentType.TEXT,
            ),
        }
        return stats[spec.virtual]

    results = await _rows(
        _root_spec(),
        readdir=readdir,
        stat=stat,
        args=parse_find_args(("-empty",)),
    )
    assert results == ["/empty-dir", "/empty.txt"]


@pytest.mark.asyncio
async def test_walk_find_time_test_before_prune_gates_it():
    now = "2026-01-01T00:00:00Z"

    async def readdir(spec: PathSpec):
        table = {
            "/": ["/old", "/new"],
            "/old": ["/old/f.txt"],
            "/new": ["/new/g.txt"],
        }
        return table[spec.virtual]

    async def stat(spec: PathSpec):
        stamps = {
            "/": now,
            "/old": "2000-01-01T00:00:00Z",
            "/new": now,
            "/old/f.txt": now,
            "/new/g.txt": now,
        }
        name = spec.virtual.rsplit("/", 1)[-1] or "/"
        kind = FileType.FILE if "." in name else FileType.DIRECTORY
        return FileStat(name=name, type=kind, modified=stamps[spec.virtual])

    gated = parse_find_args(
        ("-mindepth", "1", "-newermt", "2010-01-01", "-prune")
    )
    assert await _rows(
        _root_spec(), readdir=readdir, stat=stat, args=gated
    ) == ["/new", "/old/f.txt"]
    firm = parse_find_args(
        ("-mindepth", "1", "-prune", "-newermt", "2010-01-01")
    )
    assert await _rows(
        _root_spec(), readdir=readdir, stat=stat, args=firm
    ) == ["/new"]


@pytest.mark.parametrize(
    "kwargs,message",
    [
        (
            {"maxdepth": "abc"},
            "find: Expected a positive decimal integer argument to "
            "-maxdepth, but got 'abc'",
        ),
        (
            {"mindepth": "xx"},
            "find: Expected a positive decimal integer argument to "
            "-mindepth, but got 'xx'",
        ),
        ({"size": ""}, "find: invalid null argument to -size"),
        ({"size": "abc"}, "find: Invalid argument `abc' to -size"),
        ({"size": "5x"}, "find: invalid -size type `x'"),
        ({"mtime": "abc"}, "find: invalid argument `abc' to `-mtime'"),
    ],
)
def test_parse_find_args_invalid_numeric_raises_find_parse_error(
    kwargs, message
):
    with pytest.raises(UsageError) as exc:
        parse_find_args((), **kwargs)
    assert str(exc.value) == message


# ── Issue #312 parse-level regression tests ────────────────


def test_parse_find_args_maxdepth_zero():
    args = parse_find_args(("-maxdepth", "0"))
    assert args.maxdepth == 0


def test_parse_find_args_empty_predicate():
    args = parse_find_args(("-empty",))
    assert args.empty is True


def _file_spec(virtual: str = "/mnt/a.txt", key: str = "a.txt") -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual[: virtual.rfind("/") + 1],
        vfs_path=key,
    )


def _files(stat_path) -> Files | None:
    """Files that stat through ``stat_path`` and miss everything else."""
    if stat_path is None:
        return None

    async def dispatch(name: str, path: PathSpec, /, **_kw):
        if name == "stat":
            found = await stat_path(path)
            if found is not None:
                return found, IOResult()
        raise FileNotFoundError(path.virtual)

    return Files(dispatch, log_ops=False)


def _stat_path(stat: FileStat | None):
    async def fn(_virtual: str) -> FileStat | None:
        return stat

    return fn


async def _unreached(*_a, **_kw):
    raise AssertionError("a start point find will not walk was walked")


async def _walk(
    paths: list[PathSpec],
    texts: tuple[str, ...] = (),
    stat_path=None,
    readdir=_unreached,
    stat=_unreached,
    **flags,
):
    return await find_generic(
        paths,
        list(texts),
        Context(flags=flags, vfs=_files(stat_path)),
        readdir=readdir,
        stat=stat,
    )


def _stats(stats: dict[str, FileStat]) -> AsyncMock:
    return AsyncMock(side_effect=lambda path, *_: stats[path.virtual])


# GNU findutils 4.10.0, pinned on debian:stable-slim:
#   find <file>             -> <file>   find <file> -type d -> (empty)
#   find <file> -type f     -> <file>   find <file> -type l -> (empty)
#   find <file> -maxdepth 0 -> <file>   find <file> -mindepth 1 -> (empty)
#   find <missing>          -> exit 1, and the GNU diagnostic below


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "texts,flags,expected",
    [
        ((), {}, b"/mnt/a.txt\n"),
        (("-type", "f"), {}, b"/mnt/a.txt\n"),
        (("-type", "d"), {}, b""),
        (("-type", "l"), {}, b""),
        ((), {"maxdepth": "0"}, b"/mnt/a.txt\n"),
        ((), {"mindepth": "1"}, b""),
        ((), {"size": "+1c"}, b"/mnt/a.txt\n"),
        ((), {"size": "+99c"}, b""),
        ((), {"name": "a.txt"}, b"/mnt/a.txt\n"),
        ((), {"name": "nope"}, b""),
        ((), {"type": "f"}, b"/mnt/a.txt\n"),
        ((), {"type": "d"}, b""),
        ((), {"type": "l"}, b""),
    ],
)
async def test_find_file_start_point_is_tested_not_walked(
    texts, flags, expected
):
    """A start point that is not a directory never reaches the backend.

    Every backend answered a walk of one differently: an object store
    listed the key as a prefix and returned nothing, Graph 404'd on the
    children of a file, and Box raised ENOTDIR. The flag form passes the
    value through, so `-type l` (a namespace symlink, which no backend
    entry ever is) filters instead of reading as "no filter".
    """
    stdout, io = await _walk(
        [_file_spec()],
        texts,
        _stat_path(
            FileStat(
                name="a.txt",
                size=6,
                type=FileType.FILE,
                content=ContentType.TEXT,
            )
        ),
        **flags,
    )
    assert io.exit_code == 0
    assert stdout == expected


@pytest.mark.asyncio
async def test_find_file_start_point_respells_the_operand():
    """The row is printed as the operand was typed.

    That is what makes `find -L <link>` name the link rather than the
    target the router resolved it to.
    """
    spec = PathSpec(
        virtual="/mnt/a.txt",
        directory="/mnt/",
        vfs_path="a.txt",
        raw_path="/other/link.txt",
    )
    stdout, _ = await _walk(
        [spec],
        stat_path=_stat_path(
            FileStat(
                name="a.txt",
                size=6,
                type=FileType.FILE,
                content=ContentType.TEXT,
            )
        ),
    )
    assert stdout == b"/other/link.txt\n"


@pytest.mark.asyncio
async def test_find_implicit_directory_start_point_is_walked():
    """A directory that exists only as its children is still walked.

    On a prefix store a directory is not an object, so the probe answers
    for it through readdir instead (``resolve_path_stat``). Reporting it
    as a non-directory row would make `find <dir>` print the directory
    and nothing under it on every such backend.
    """
    stdout, io = await _walk(
        [_file_spec(virtual="/mnt/logs", key="logs")],
        stat_path=_stat_path(FileStat(name="logs", type=FileType.DIRECTORY)),
        readdir=AsyncMock(return_value=["/mnt/logs/child.txt"]),
        stat=_stats({"/mnt/logs/child.txt": _FILE_STAT}),
    )
    assert io.exit_code == 0
    assert stdout == b"/mnt/logs\n/mnt/logs/child.txt\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "expression,stdout,trees,levels",
    [
        ("-quit", "", [], []),
        ("-type f -print -quit", "/mnt/a\n", [], ["/mnt"]),
        ("-name b -print -quit", "/mnt/b\n", [], ["/mnt"]),
        (
            "-name c -print -quit",
            "/mnt/secret/c\n",
            ["/mnt/secret"],
            ["/mnt"],
        ),
        (
            "-name secret -prune -o -type f -print",
            "/mnt/a\n/mnt/b\n",
            [],
            ["/mnt"],
        ),
        (
            "-depth -name secret -prune -o -type f -print",
            "/mnt/a\n/mnt/b\n/mnt/secret/c\n",
            ["/mnt"],
            [],
        ),
        ("-depth -type f -print -quit", "/mnt/a\n", ["/mnt"], []),
        ("-name -quit", "", ["/mnt"], []),
        ("-name b", "/mnt/b\n", ["/mnt"], []),
    ],
)
async def test_find_fetches_only_the_levels_an_early_stop_reaches(
    expression, stdout, trees, levels
):
    recursive = []
    listed = []

    class RecordingRAM(BatchedRAM):
        index_ttl = 60

        async def read_tree(self, path, limit=None):
            recursive.append(path.virtual)
            return await super().read_tree(path, limit)

        async def readdir(self, path):
            listed.append(path.virtual)
            return await super().readdir(path)

    ws = Workspace({"/mnt": RecordingRAM()})
    try:
        io = await ws.shell(f"find /mnt {expression}")
        assert await io.stdout_str() == stdout
        assert await io.stderr_str() == ""
        assert io.exit_code == 0
        assert recursive == trees
        assert listed == levels
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_directory_start_does_not_probe_cached_bytes():
    ws = Workspace({"/mnt": BatchedRAM()})
    try:
        get = AsyncMock(wraps=ws.cache.get)
        ws.cache.get = get
        previous = bind_caller(
            replace(
                current_caller(), cache_manager=ws.mount("/mnt").cache_manager
            )
        )
        try:
            stdout, io = await _walk(
                [_file_spec(virtual="/mnt/logs", key="logs")],
                stat_path=_stat_path(
                    FileStat(name="logs", type=FileType.DIRECTORY)
                ),
                readdir=AsyncMock(return_value=[]),
            )
        finally:
            reset_caller(previous)
        assert io.exit_code == 0
        assert stdout == b"/mnt/logs\n"
        assert get.call_args_list == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_missing_start_point_is_gnu_error():
    """GNU names a start point that is not there and exits 1.

    The probe answers on both channels a backend can offer, so None means
    nothing is there rather than "this backend's stat could not see it".
    That is what makes the diagnostic uniform instead of arriving only on
    the backends that wire a stat into find.
    """
    stdout, io = await _walk(
        [_file_spec(virtual="/mnt/nope", key="nope")],
        stat_path=_stat_path(None),
        stat=AsyncMock(side_effect=FileNotFoundError("/mnt/nope")),
    )
    assert io.exit_code == 1
    assert stdout == b""
    assert io.stderr == b"find: '/mnt/nope': No such file or directory\n"


def _stat_map(stats: dict[str, FileStat | None]):
    async def fn(path: str | PathSpec) -> FileStat | None:
        return stats.get(path.virtual if isinstance(path, PathSpec) else path)

    return fn


_DIR_STAT = FileStat(name="d", type=FileType.DIRECTORY)
_FILE_STAT = FileStat(
    name="f", size=6, type=FileType.FILE, content=ContentType.TEXT
)

# GNU findutils 4.10.0, pinned on debian:stable-slim:
#   find A B           -> A's rows, then B's rows (operand order, never
#                         re-sorted across operands)


@pytest.mark.asyncio
async def test_find_walks_every_start_point_in_operand_order():
    calls: list[str] = []

    async def readdir(path: PathSpec) -> list[str]:
        calls.append(path.virtual)
        return ["/mnt/sub/z.txt"]

    stdout, io = await _walk(
        [
            _file_spec(virtual="/mnt/sub", key="sub"),
            _file_spec(virtual="/mnt/a.txt", key="a.txt"),
        ],
        stat_path=_stat_map({"/mnt/sub": _DIR_STAT, "/mnt/a.txt": _FILE_STAT}),
        readdir=readdir,
        stat=_stats({"/mnt/sub/z.txt": _FILE_STAT}),
    )
    assert io.exit_code == 0
    # /mnt/a.txt sorts before /mnt/sub; operand order must win anyway.
    assert stdout == b"/mnt/sub\n/mnt/sub/z.txt\n/mnt/a.txt\n"
    # The file start point is reported, never walked.
    assert calls == ["/mnt/sub"]


@pytest.mark.asyncio
async def test_find_stats_each_start_point_once():
    """Streaming a start point's own row early must not stat it again.

    Each stat of a start point is a HEAD and a probe listing on an
    object store, so a second one doubles what find costs before its walk.
    """
    asked: list[str] = []
    stats = _stat_map({"/mnt/sub": _DIR_STAT, "/mnt/a.txt": _FILE_STAT})

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        asked.append(path.virtual if isinstance(path, PathSpec) else path)
        return await stats(path)

    backend: list[str] = []

    async def backend_stat(path: PathSpec) -> FileStat:
        backend.append(path.virtual)
        found = await stats(path)
        if found is None:
            raise FileNotFoundError(path.virtual)
        return found

    specs = [
        _file_spec(virtual="/mnt/sub", key="sub"),
        _file_spec(virtual="/mnt/a.txt", key="a.txt"),
        _file_spec(virtual="/mnt/gone", key="gone"),
    ]
    _, io = await _walk(
        specs,
        stat_path=stat_path,
        readdir=AsyncMock(return_value=[]),
        stat=backend_stat,
    )
    assert io.exit_code == 1
    assert asked == ["/mnt/sub", "/mnt/a.txt", "/mnt/gone"]
    assert backend == ["/mnt/gone"]


@pytest.mark.asyncio
async def test_find_no_operands_defaults_to_the_mount_root():
    async def readdir(path: PathSpec) -> list[str]:
        assert path.virtual == "/"
        return ["/a.txt"]

    stdout, io = await _walk(
        [],
        stat_path=_stat_path(FileStat(name="/", type=FileType.DIRECTORY)),
        readdir=readdir,
        stat=_stats({"/a.txt": _FILE_STAT}),
    )
    assert io.exit_code == 0
    assert stdout == b"/\n/a.txt\n"


@pytest.mark.asyncio
async def test_walk_find_reports_a_directory_it_may_not_open():
    # The guarded readdir refuses a directory a rule holds: the walk
    # keeps its row, names it to the caller that collects such
    # directories, and goes on; a caller that does not collect them is
    # not left with a silent gap.
    tree = {"/": ["/open", "/sealed"], "/open": ["/open/o"]}
    kinds = {
        "/": FileType.DIRECTORY,
        "/open": FileType.DIRECTORY,
        "/sealed": FileType.DIRECTORY,
        "/open/o": FileType.FILE,
    }

    async def readdir(spec):
        if spec.virtual == "/sealed":
            raise PermissionError("/sealed")
        return tree[spec.virtual]

    async def stat(spec):
        return FileStat(name=spec.virtual, type=kinds[spec.virtual])

    unreadable: list[str] = []
    results = await _rows(
        _root_spec(),
        readdir=readdir,
        stat=stat,
        args=FindArgs(),
        unreadable=unreadable,
    )
    assert results == ["/", "/open", "/open/o", "/sealed"]
    assert unreadable == ["/sealed"]
    with pytest.raises(PermissionError):
        await _rows(
            _root_spec(),
            readdir=readdir,
            stat=stat,
            args=FindArgs(),
        )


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
async def test_find_follow_reports_a_linked_directory_a_rule_refuses():
    # -L opens what a link leads to, so a link onto a directory a rule
    # refuses to list is named as that directory would be, keeps its
    # row, and the walk goes on with the rest (exit 1). The rule on
    # /v/ax/hl makes the dispatcher decline /v/ax's subtree read, so
    # each directory is opened on its own and dl is reached through
    # the link rather than from an answer that covers it.
    ws = Workspace(
        {"/s": (RAMVFS(), MountMode.WRITE), "/v": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={"sealed": _SEALED_DOC},
    )
    ws.create_session("g", profile="sealed")
    try:
        await ws.shell(_SEALED_SEED)
        r = await ws.shell("find -L /v/ax", session_id="g")
        assert r.exit_code == 1
        assert await r.stdout_str() == (
            "/v/ax\n/v/ax/dl\n/v/ax/empty\n/v/ax/empty/k\n/v/ax/hl\n/v/ax/p\n"
        )
        assert await r.stderr_str() == "find: '/v/ax/dl': Permission denied\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_walk_selection_preserves_newlines_before_rendering():
    stats = {"/mnt": _DIR_STAT, "/mnt/a\nb": _FILE_STAT}
    _, io = await find_generic(
        [_file_spec(virtual="/mnt", key="")],
        ["-type", "f"],
        Context(vfs=_files(_stat_map(stats))),
        readdir=AsyncMock(return_value=["/mnt/a\nb"]),
        stat=AsyncMock(side_effect=lambda path, *_: stats[path.virtual]),
    )
    assert io.records is not None
    assert [r.path.virtual for r in io.records] == ["/mnt/a\nb"]


@pytest.mark.asyncio
async def test_start_point_streams_before_the_walk():
    root = PathSpec.from_str_path("/remote")
    readdir = AsyncMock(side_effect=AssertionError("must not list"))
    probe = AsyncMock(
        return_value=FileStat(name="remote", type=FileType.DIRECTORY)
    )
    out, _ = await stream_walk_find(
        [root], [], Context(vfs=_files(probe)), readdir=readdir, stat=readdir
    )
    assert await anext(out) == b"/remote\n"
    await out.aclose()
    readdir.assert_not_awaited()


@pytest.mark.asyncio
async def test_start_point_with_a_known_mtime_streams_before_the_walk():
    root = PathSpec.from_str_path("/remote")
    readdir = AsyncMock(side_effect=AssertionError("must not list"))
    now = datetime.now(timezone.utc).isoformat()
    probe = AsyncMock(
        return_value=FileStat(
            name="remote", type=FileType.DIRECTORY, modified=now
        )
    )
    out, _ = await stream_walk_find(
        [root],
        ["-mtime", "+0", "-o", "-mtime", "-1"],
        Context(vfs=_files(probe)),
        readdir=readdir,
        stat=readdir,
    )
    assert await anext(out) == b"/remote\n"
    await out.aclose()
    readdir.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "size, expected", [(None, b""), (0, b"/mnt/a.txt\n"), (1, b"")]
)
async def test_empty_file_start_requires_known_zero_size(size, expected):
    stdout, _ = await _walk(
        [PathSpec.from_str_path("/mnt/a.txt", "a.txt")],
        stat_path=_stat_path(
            FileStat(name="a.txt", type=FileType.FILE, size=size)
        ),
        empty=True,
    )
    assert stdout == expected


@pytest.mark.asyncio
async def test_empty_walk_does_not_treat_unknown_size_as_zero():
    stat = AsyncMock(
        return_value=FileStat(
            name="records.jsonl", type=FileType.FILE, size=None
        )
    )
    readdir = AsyncMock(return_value=[])
    result = await _rows(
        PathSpec.from_str_path("/records.jsonl", "records.jsonl"),
        readdir=readdir,
        stat=stat,
        args=FindArgs(empty=True),
    )
    assert result == []


async def _tested_ws() -> Workspace:
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    ws.create_session("s")
    await ws.shell(
        "mkdir -p /w/d/sub; printf 'a\\n' > /w/d/a.txt; "
        "printf 'bb\\n' > /w/d/b.txt; printf x > /w/d/sub/c.txt; cd /w",
        session_id="s",
    )
    return ws


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        ("find d -regex '.*/[ab]\\.txt'", "d/a.txt\nd/b.txt\n"),
        ("find d -iregex '.*/A\\.TXT'", "d/a.txt\n"),
        (
            "find d -regextype posix-extended -regex 'd/(a|sub)(/.*)?'",
            "d/sub\nd/sub/c.txt\n",
        ),
        ("find d -iwholename 'D/SUB*'", "d/sub\nd/sub/c.txt\n"),
        ("find d -ipath 'D/S*' -type d", "d/sub\n"),
        ("find d -type f -perm 644", "d/a.txt\nd/b.txt\nd/sub/c.txt\n"),
        ("chmod 755 d/b.txt; find d -type f -perm -u=x", "d/b.txt\n"),
        ("chmod 755 d/b.txt; find d -type f -perm /o=x", "d/b.txt\n"),
        ("find d -mmin -5 -name a.txt", "d/a.txt\n"),
        ("find d -mmin +5 -name a.txt", ""),
        ("find d -amin -5 -name a.txt", "d/a.txt\n"),
        ("find d -ctime -1 -name a.txt", "d/a.txt\n"),
        ("find d -daystart -mtime 0 -name a.txt", "d/a.txt\n"),
        ("ln -s a.txt d/l; find d -xtype f -name l", "d/l\n"),
        ("ln -s a.txt d/l; find d -lname 'A*'", ""),
        ("ln -s a.txt d/l; find d -ilname 'A*'", "d/l\n"),
        ("ln -s gone d/l; find d -xtype l; find -L d -xtype l", "d/l\nd/l\n"),
        (
            "find d -links 1 -name a.txt; find d -links +1",
            "d/a.txt\nd\nd/sub\n",
        ),
        ("find d -name a.txt -readable -writable ! -executable", "d/a.txt\n"),
        ("find d -true -name a.txt; find d -false", "d/a.txt\n"),
        (
            "chown 7 d/a.txt; find d -nouser; find d -uid 7",
            "d/a.txt\nd/a.txt\n",
        ),
        (
            "chown 7 d/a.txt; find d -user 007; find d -uid +6;"
            " find d -uid 0 -name b.txt",
            "d/a.txt\nd/a.txt\nd/b.txt\n",
        ),
        (
            "chown nobody d/a.txt; find d -user nobody; find d -nouser;"
            " find d -user root -name b.txt",
            "d/a.txt\nd/b.txt\n",
        ),
        ("find d -name a.txt -follow -type f", "d/a.txt\n"),
    ],
)
async def test_find_tests_read_the_entry(line, stdout):
    ws = await _tested_ws()
    result = await ws.shell(line, session_id="s")
    assert (await result.stdout_str(), await result.stderr_str()) == (
        stdout,
        "",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        ("touch /d/a; find /d/a -used -1", "/d/a\n"),
        ("touch /d/a; find /d/a -used 0", ""),
        ("touch /d/a; find /d/a -used +0", ""),
        ("touch /d/a; find /d/a -fstype ram", "/d/a\n"),
        ("touch /d/a; find /d/a -fstype ext4", ""),
        ("touch /d/a; find /d/a -inum 1", ""),
        (
            "touch -d 2020-01-01 /d/r; touch /d/a; find /d/a -anewer /d/r",
            "/d/a\n",
        ),
        (
            "touch -d 2020-01-01 /d/r; touch /d/a; find /d/a -cnewer /d/r",
            "/d/a\n",
        ),
        ("touch /d/r; touch -d 2020-01-01 /d/a; find /d/a -anewer /d/r", ""),
        (
            "touch -d '2024-03-05 06:07:08' /d/a; find /d/a -fls /d/o; "
            "cat /d/o",
            "        ?      0 -rw-r--r--   1 root     root            0 "
            "Mar  5  2024 /d/a\n",
        ),
    ],
)
async def test_find_host_flags(line, stdout):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == ""


_REGEX_TYPES = (
    "findutils-default",
    "ed",
    "emacs",
    "gnu-awk",
    "grep",
    "posix-awk",
    "awk",
    "posix-basic",
    "posix-egrep",
    "egrep",
    "posix-extended",
    "posix-minimal-basic",
    "sed",
)


def _types(open_: str, close: str) -> str:
    return ", ".join(f"{open_}{name}{close}" for name in _REGEX_TYPES)


# Pinned on debian:stable-slim findutils under LANG=C and LANG=C.UTF-8: a
# word gnulib's quote() names goes between curly quotes under UTF-8, while
# a quote the message itself spells (`-name', '-not') stays ASCII.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,c,utf8",
    [
        ("find nosuch", "'nosuch'", "‘nosuch’"),
        ('find "it\'s"', "'it\\'s'", "‘it's’"),
        ("find 'a\\b'", "'a\\\\b'", "‘a\\\\b’"),
        ("find é", "'\\303\\251'", "‘é’"),
    ],
)
async def test_a_missing_start_point_is_quoted_for_the_locale(line, c, utf8):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    for locale, quoted in (("C", c), ("C.UTF-8", utf8)):
        r = await ws.shell(f"export LANG={locale}; {line}")
        assert (await r.stderr_str(), r.exit_code) == (
            f"find: {quoted}: No such file or directory\n",
            1,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,c,utf8",
    [
        (
            "find . -maxdepth x",
            "find: Expected a positive decimal integer argument to "
            "-maxdepth, but got 'x'",
            "find: Expected a positive decimal integer argument to "
            "-maxdepth, but got ‘x’",
        ),
        (
            "find . -perm zz",
            "find: invalid mode 'zz'",
            "find: invalid mode ‘zz’",
        ),
        (
            "find . -links x",
            "find: non-numeric argument to -links: 'x'",
            "find: non-numeric argument to -links: ‘x’",
        ),
        (
            "find . -regextype bogus",
            "find: Unknown regular expression type 'bogus'; valid types "
            f"are {_types(chr(39), chr(39))}.",
            "find: Unknown regular expression type ‘bogus’; valid types "
            f"are {_types('‘', '’')}.",
        ),
        (
            "find . -newer nosuch",
            "find: 'nosuch': No such file or directory",
            "find: ‘nosuch’: No such file or directory",
        ),
        (
            "find . -newermt bogusdate",
            "find: I cannot figure out how to interpret 'bogusdate' as a "
            "date or time",
            "find: I cannot figure out how to interpret ‘bogusdate’ as a "
            "date or time",
        ),
        (
            "find . -maxdepth 0 -exec nosuchcmd \\;",
            "find: 'nosuchcmd': No such file or directory",
            "find: ‘nosuchcmd’: No such file or directory",
        ),
        (
            "find -files0-from nosuch",
            "find: cannot open 'nosuch' for reading: No such file or "
            "directory",
            "find: cannot open ‘nosuch’ for reading: No such file or "
            "directory",
        ),
        (
            "find . -fprint /nonexist/x",
            "find: '/nonexist/x': No such file or directory",
            "find: ‘/nonexist/x’: No such file or directory",
        ),
        (
            "find . -name",
            "find: missing argument to `-name'",
            "find: missing argument to `-name'",
        ),
        (
            "find -not",
            "find: expected an expression after '-not'",
            "find: expected an expression after '-not'",
        ),
    ],
)
async def test_find_quotes_a_word_as_the_locale_does(line, c, utf8):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    for prefix, said in (
        ("", c),
        ("export LANG=C.UTF-8; ", utf8),
        ("LANG=C.UTF-8 ", utf8),
        ("export LANG=C.UTF-8; LC_ALL=C ", c),
    ):
        r = await ws.shell(prefix + line)
        code = 0 if "-exec" in line else 1
        assert (await r.stderr_str(), r.exit_code) == (f"{said}\n", code), (
            prefix
        )


def test_find_iname(env):
    env.create_file("Hello.txt", b"hi")
    result = env.run("find /data -iname hello.txt")
    assert "Hello.txt" in result


def test_find_mindepth(env):
    env.create_file("a.txt", b"a")
    env.create_file("sub/b.txt", b"b")
    result_all = env.run("find /data -type f")
    result_md1 = env.run("find /data -mindepth 1 -type f")
    result_md2 = env.run("find /data -mindepth 2 -type f")
    assert "a.txt" in result_all
    assert "a.txt" in result_md1
    assert "b.txt" in result_md1
    assert "a.txt" not in result_md2
    assert "b.txt" in result_md2


def test_find_path(env):
    env.create_file("sub/hello.txt", b"hi")
    env.create_file("other/hello.txt", b"hi")
    result = env.run("find /data -path '*/sub/*'")
    assert "sub" in result
    assert "other" not in result


def test_find_name(env):
    env.create_file("hello.txt", b"hi")
    env.create_file("world.txt", b"hi")
    result = env.run("find /data -name hello.txt")
    assert "hello.txt" in result
    assert "world.txt" not in result


def test_find_maxdepth(env):
    env.create_file("a.txt", b"hi")
    env.create_file("sub/deep/c.txt", b"hi")
    result = env.run("find /data -maxdepth 1 -type f")
    assert "a.txt" in result
    assert "c.txt" not in result


def test_find_size(env):
    env.create_file("big.txt", b"x" * 1000)
    env.create_file("small.txt", b"x")
    result = env.run("find /data -size +500c -type f")
    assert "big.txt" in result
    assert "small.txt" not in result


def test_find_mtime(env):
    if env.resource_type == "redis":
        return
    env.create_file("f.txt", b"hello")
    result = env.run("find /data -mtime -1 -type f")
    assert "f.txt" in result


def test_find_printf_paths(env):
    env.create_file("a.txt", b"hello\n")
    env.create_file("sub/b.txt", b"hi\n")
    result = env.run("find /data -printf '%p\\n'")
    assert result == "/data\n/data/a.txt\n/data/sub\n/data/sub/b.txt\n"


def test_find_printf_stat_directives(env):
    env.create_file("a.txt", b"hello\n")
    result = env.run("find /data -name a.txt -printf '%f %s %y %d\\n'")
    assert result == "a.txt 6 f 1\n"


def test_find_printf_relative_and_dirname(env):
    env.create_file("sub/b.txt", b"hi\n")
    result = env.run("find /data -name b.txt -printf '%h|%P|%m|%M\\n'")
    assert result == "/data/sub|sub/b.txt|644|-rw-r--r--\n"


def test_find_printf_escapes(env):
    env.create_file("a.txt", b"x")
    result = env.run("find /data -name a.txt -printf 'A\\tB\\n'")
    assert result == "A\tB\n"


def test_find_printf_no_trailing_newline(env):
    env.create_file("a.txt", b"x")
    result = env.run("find /data -name a.txt -printf '%f'")
    assert result == "a.txt"


def test_find_printf_time_directives(env):
    env.create_file("a.txt", b"x")
    result = env.run("find /data -name a.txt -printf '%TY\\n'")
    assert len(result.strip()) == 4
    assert result.strip().isdigit()
    epoch = env.run("find /data -name a.txt -printf '%T@\\n'").strip()
    assert "." in epoch
    assert len(epoch.split(".")[1]) == 10


GNU_FIND = [
    (
        "mkdir -p d/e; printf a > d/f; find d -name '*' -prune -o -print",
        "",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -maxdepth 0",
        "d\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -mindepth 1 -maxdepth 1 | sort",
        "d/e\nd/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -type d",
        "d\nd/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -iname F",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -regex '.*/f'",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -path 'd/e*'",
        "d/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -size 1c",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -size +0 -type f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -empty",
        "d/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -not -type d",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d ! -name f -type d | sort",
        "d\nd/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/f; "
        "find d \\( -name f -o -name e \\) | sort",
        "d/e\nd/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -type f -printf '%f %s %y\\n'",
        "f 1 f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/f; "
        "find d -type f -print0 | od -c | head -1",
        "0000000   d   /   f  \\0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -type f -exec echo X {} \\;",
        "X d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -type f -exec echo X {} +",
        "X d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -name f -delete; ls d",
        "e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find nope; echo rc=$?",
        "rc=1\n",
        "find: 'nope': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -bogus; echo rc=$?",
        "rc=1\n",
        "find: unknown predicate `-bogus'\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -name; echo rc=$?",
        "rc=1\n",
        "find: missing argument to `-name'\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -type x; echo rc=$?",
        "rc=1\n",
        "find: Unknown argument to -type: x\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -maxdepth x; echo rc=$?",
        "rc=1\n",
        "find: Expected a positive decimal integer argument to -maxdepth, "
        "but got 'x'\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; ln -s f d/l; find d -type l",
        "d/l\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; ln -s f d/l; find -L d -type f | sort",
        "d/f\nd/l\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; ln -s nope d/l; find -L d -type l",
        "d/l\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -perm -u+r -type f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; chmod 640 d/f; find d -perm 640",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -quit; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -name f -print -quit",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -true -false; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; cd d; find . -name f",
        "./f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d/ -name f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/f; "
        "find d -name f -ls | awk '{print $3, $NF}'",
        "-rw-r--r-- d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -links 1 -type f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -user root -type f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -wholename 'd/f'",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -lname x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -readable -type f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -executable -type d | sort",
        "d\nd/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -newer nope; echo rc=$?",
        "rc=1\n",
        "find: 'nope': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -mtime -1 -type f",
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/f; find d -mmin +5; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find . -samefile a | sort; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find -L . -samefile a | sort; echo rc=$?",
        "./a\n./l\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find . -samefile l | sort; echo rc=$?",
        "./l\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -samefile missing; echo rc=$?",
        "rc=1\n",
        "find: 'missing': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; find . -samefile; echo rc=$?",
        "rc=1\n",
        "find: missing argument to `-samefile'\n",
        0,
    ),
    (
        "mkdir d; find . -samefile d | sort; echo rc=$?",
        "./d\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; cp a c; find . -samefile a | sort; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fprint out -name a; sort out; echo rc=$?",
        ".\n./a\n./out\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -name a -fprint out; sort out; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -print -name a | sort; echo rc=$?",
        ".\n./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; echo y > b; find . -print -name a -pri"
        "nt | sort; echo rc=$?",
        ".\n./a\n./a\n./b\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fprint out -type f -print | so"
        "rt; sort out; echo rc=$?",
        "./a\n./out\n.\n./a\n./out\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -name a -fprint o1 -o -fprint o"
        "2; sort o1; echo --; sort o2; echo rc=$?",
        "./a\n--\n.\n./o1\n./o2\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fprint out; sort out; echo rc=$?",
        ".\n./a\n./out\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fprint; echo rc=$?",
        "rc=1\n",
        "find: missing argument to `-fprint'\n",
        0,
    ),
    (
        "echo x > a; find . -fprint /nonexistent/out; echo rc=$?",
        "rc=1\n",
        "find: '/nonexistent/out': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; find . -fprint out -fprint out2; sort "
        "out; echo --; sort out2; echo rc=$?",
        ".\n./a\n./out\n./out2\n--\n.\n./a\n./out\n./out2\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -print0 -name a | tr '\\0' '\\n' "
        "| sort; echo rc=$?",
        ".\n./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fprint0 out -name a; tr '\\0' '"
        "\\n' < out | sort; echo rc=$?",
        ".\n./a\n./out\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fprintf out '%f\\n' -name a; so"
        "rt out; echo rc=$?",
        ".\na\nout\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -fls out -name a; wc -l < out; echo rc=$?",
        "3\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -ls -name a | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -exec echo {} \\; -name a | sort; echo rc=$?",
        ".\n./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; echo y > b; find . -type f -fprint out"
        " -name a -print | sort; sort out; echo rc=$?",
        "./a\n./a\n./b\n./out\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -printf '%f\\n' -name a | sort; echo rc=$?",
        ".\na\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -quit -name a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -prune -name a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -name a -print -name b; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -print -name e -printf 'E:%p\\n'; echo rc=$?",
        "d\nd/e\nE:d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name e -print -o -printf 'O:%p\\n'; echo rc=$?",
        "O:d\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d ! -print; echo rc=$?",
        "d\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d ! -name e -print -o -printf '"
        "X:%p\\n'; echo rc=$?",
        "d\nX:d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d \\( -name d -print \\) -printf "
        "'P:%p\\n'; echo rc=$?",
        "d\nP:d\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d \\( -name d -o -print \\) -prin"
        "tf 'P:%p\\n'; echo rc=$?",
        "P:d\nd/e\nP:d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -print -quit -print; echo rc=$?",
        "d\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name e -print -quit -o -prin"
        "tf 'O:%p\\n'; echo rc=$?",
        "O:d\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -print -prune -print; echo rc=$?",
        "d\nd\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -print -false -print; echo rc=$?",
        "d\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -false -print -o -print -name"
        " e -print; echo rc=$?",
        "d\nd/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -exec echo X {} \\; -name e -print; echo rc=$?",
        "X d\nX d/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -exec false \\; -name e -print; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -exec echo B {} + -name e -print; echo rc=$?",
        "d/e\nB d d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -print0 -name e -print | tr '"
        "\\0' '\\n'; echo rc=$?",
        "d\nd/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -fprint out -name e -fprint o"
        "ut2; cat out; echo --; cat out2; echo rc=$?",
        "d\nd/e\n--\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -depth -print -name e -print; echo rc=$?",
        "d/e\nd/e\nd\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -mindepth 1 -print -name e -print; echo rc=$?",
        "d/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -maxdepth 0 -print -name d -print; echo rc=$?",
        "d\nd\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name e -print -name e -print"
        " -name x -print; echo rc=$?",
        "d/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -print -print; echo rc=$?",
        "d\nd\nd/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d \\( -print -name e \\) -print; echo rc=$?",
        "d\nd/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d \\( -print -o -print \\) -name "
        "e -print; echo rc=$?",
        "d\nd/e\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name d -print -o -name e -pr"
        "int0 | tr '\\0' '\\n'; echo; echo rc=$?",
        "d\nd/e\n\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name d -printf 'A:%p\\n' -o -"
        "name e -printf 'B:%p\\n'; echo rc=$?",
        "A:d\nB:d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name d -fprint o1 -o -fprint"
        " o2; cat o1; echo --; cat o2; echo rc=$?",
        "d\n--\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d ! \\( -name e -print \\) -print"
        "f 'N:%p\\n'; echo rc=$?",
        "N:d\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name e -delete -print; ls d; echo rc=$?",
        "d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -delete -prune; echo rc=$?",
        "rc=1\n",
        "find: The -delete action automatically turns on -d"
        "epth, but -prune does nothing when -depth is in ef"
        "fect.  If you want to carry on anyway, just explic"
        "itly use the -depth option.\n",
        0,
    ),
    (
        "mkdir -p d/e; find d -print -name e -quit; echo rc=$?",
        "d\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -type d -print -name e -ls | wc -l; echo rc=$?",
        "3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; find f -print -size +1k; echo rc=$?",
        "f\nrc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; find f -size +1k -print -o -print; echo rc=$?",
        "f\nrc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; find f -size -1k -print -size +1k -print; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; mkdir g; printf abcdef > g/h; find"
        " f g -type f -print -size +4c -printf 'big %p\\n'; echo rc=$?",
        "f\ng/h\nbig g/h\nrc=0\n",
        "",
        0,
    ),
    (
        "touch -d '2001-01-01' old; find old -print -newerm"
        "t '2020-01-01'; echo rc=$?",
        "old\nrc=0\n",
        "",
        0,
    ),
    (
        "touch -d '2001-01-01' old; find old -newermt '2020"
        "-01-01' -print; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "touch -d '2001-01-01' old; find old -print -mtime "
        "-1 -print; echo rc=$?",
        "old\nrc=0\n",
        "",
        0,
    ),
    (
        "touch -d '2001-01-01' old; touch new; find old new"
        " -print -newer old -printf 'N:%p\\n'; echo rc=$?",
        "old\nnew\nN:new\nrc=0\n",
        "",
        0,
    ),
    (
        "touch -d '2001-01-01' old; touch new; find old new"
        " -print -mtime +1 -printf 'O:%p\\n'; echo rc=$?",
        "old\nO:old\nnew\nrc=0\n",
        "",
        0,
    ),
    (
        "touch -d '2001-01-01' old; find old -print -newer "
        "missing; echo rc=$?",
        "rc=1\n",
        "find: 'missing': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; ln -s a l; find -H . -samefile l | sort; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find -P . -samefile l | sort; echo rc=$?",
        "./l\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find . -follow -samefile a | sort; echo rc=$?",
        "./a\n./l\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; echo x > d/a; ln -s d dl; find . -samefil"
        "e dl/a | sort; echo rc=$?",
        "./d/a\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; echo x > d/a; ln -s d dl; find -L . -same"
        "file d/a | sort; echo rc=$?",
        "./d/a\n./dl/a\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; echo x > d/a; ln -s d dl; find dl/ -samef"
        "ile d/a | sort; echo rc=$?",
        "dl/a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; ln -s l l2; find -L . -same"
        "file l2 | sort; echo rc=$?",
        "./a\n./l\n./l2\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s nope dangling; find -L . -samefi"
        "le dangling | sort; echo rc=$?",
        "./dangling\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s nope dangling; find . -samefile "
        "dangling | sort; echo rc=$?",
        "./dangling\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -samefile a -samefile a; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -samefile ./a; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        'echo x > a; find . -samefile "$PWD/a"; echo rc=$?',
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find . -samefile a -o -same"
        "file l | sort; echo rc=$?",
        "./a\n./l\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find -L . -samefile missing; echo rc=$?",
        "rc=1\n",
        "find: 'missing': No such file or directory\n",
        0,
    ),
    (
        "ln -s loop loop; find -L . -samefile loop; echo rc=$?",
        "rc=1\n",
        "find: 'loop': Too many levels of symbolic links\n",
        0,
    ),
    (
        "ln -s loop loop; find . -samefile loop; echo rc=$?",
        "./loop\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find a -samefile a; echo rc=$?",
        "a\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; find d -maxdepth 0 -samefile d; echo rc=$?",
        "d\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; find . -samefile . ; echo rc=$?",
        ".\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -newer missing1 -samefile missing2; echo rc=$?",
        "rc=1\n",
        "find: 'missing1': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; find . -samefile missing2 -newer missing1; echo rc=$?",
        "rc=1\n",
        "find: 'missing2': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; find . -samefile a -print -name b; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -print -samefile a -printf 'S:%"
        "p\\n' | sort; echo rc=$?",
        ".\n./a\nS:./a\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -samefile ''; echo rc=$?",
        "rc=1\n",
        "find: '': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; find . -type f ! -samefile a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; find . -newer ''; echo rc=$?",
        "rc=1\n",
        "find: '': No such file or directory\n",
        0,
    ),
    (
        "echo x > a; find . -samefile a -newer '' ; echo rc=$?",
        "rc=1\n",
        "find: '': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; find d -name e -o -exec echo last {} \\; ; echo rc=$?",
        "last d\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name e -o -exec echo last {}"
        " \\; -print; echo rc=$?",
        "last d\nd\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -name d -print -o -name e -ex"
        "ec echo two {} \\; ; echo rc=$?",
        "d\ntwo d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d \\( -name d -o -name e \\) -exe"
        "c echo got {} \\; -printf 'P:%p\\n'; echo rc=$?",
        "got d\nP:d\ngot d/e\nP:d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -type f -dele"
        "te -print -o -type d -printf 'D:%p\\n'; ls d/e; echo rc=$?",
        "d/e/f\nD:d/e\nD:d\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d d -print -name e -printf 'E:%p\\n'; echo rc=$?",
        "d\nd/e\nE:d/e\nd\nd/e\nE:d/e\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; echo x > f; find f d -print -name f "
        "-printf 'F:%p\\n'; echo rc=$?",
        "f\nF:f\nd\nd/e\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s nope dangling; find -H . -samefi"
        "le dangling | sort; echo rc=$?",
        "./dangling\nrc=0\n",
        "",
        0,
    ),
    (
        "echo x > a; ln -s a l; find -H . -samefile a | sort; echo rc=$?",
        "./a\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'test {} = d/g' \\; -print -quit; echo rc=$?",
        "d/g\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'test {} = d/f' \\; -print -quit; echo rc=$?",
        "d/f\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec fa"
        "lse \\; -print -quit; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran' \\; -quit | wc -l; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran; false' \\; -quit | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -execdir"
        " sh -c 'echo ran; false' \\; -quit | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -execdir"
        " sh -c 'echo ran' \\; -quit | wc -l; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; : > d/h; find d -type f"
        " -exec sh -c 'echo ran; test {} = d/g' \\; -exec ec"
        "ho second {} \\; -quit | sort; echo rc=$?",
        "ran\nran\nsecond d/g\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran' \\; \\( -name f -o -name g \\) -quit |"
        " wc -l; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran' \\; -name nomatch -quit | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d d -type f -exec "
        "sh -c 'echo ran' \\; -quit | wc -l; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d e; : > d/f; : > e/g; find d e -type f -exe"
        "c sh -c 'echo ran; test {} = e/g' \\; -quit | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir e; : > e/f; find e -type f -ok true \\; -prin"
        "t -quit < /dev/null; echo rc=$?",
        "rc=0\n",
        "< true ... e/f > ? ",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; yes | find d -type f -o"
        "k sh -c 'echo ran' \\; -quit 2>/dev/null | wc -l; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec ec"
        "ho {} + -quit | wc -w; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -print -"
        "quit | wc -l; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran' \\; -print -quit -print | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran' \\; -exec echo batch {} + -quit | so"
        "rt | cut -c1-5; echo rc=$?",
        "batch\nran\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; find d -type f -exec true \\; -qu"
        "it; find d -type f -exec false \\; -quit; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -depth -type f -"
        "exec sh -c 'echo ran; false' \\; -quit | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; : > d/f; : > d/g; find d -type f -exec sh"
        " -c 'echo ran' \\; -fprint out -quit | wc -l; cat o"
        "ut | wc -l; echo rc=$?",
        "1\n1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; find d -maxdepth 0 -delete -o -print; echo rc=$?",
        "d\nrc=1\n",
        "find: cannot delete 'd': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d -mindepth 1 -maxdepth 1"
        " \\( -name a -delete -o -print \\) | sort; echo rc=$"
        "{PIPESTATUS[0]}; ls d",
        "d/a\nd/b\nrc=1\na\nb\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d -mindepth 1 -maxdepth 1"
        " ! -delete -print | sort; echo rc=${PIPESTATUS[0]}; ls d",
        "d/a\nrc=1\na\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/a d/b -maxdepth 0 \\( -n"
        "ame a -delete -o -name 'a*' -delete -o -print \\); echo rc=$?; ls d",
        "d/a\nd/b\nrc=1\na\nb\n",
        "find: cannot delete 'd/a': Directory not empty\n"
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/a d/b -maxdepth 0 -dele"
        "te -print; echo rc=$?; ls d",
        "d/b\nrc=1\na\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b d/c; find d/a d/b d/c -maxdepth"
        " 0 -delete -quit; echo rc=$?; ls d",
        "rc=1\na\nc\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/a d/b -maxdepth 0 \\( -d"
        "elete -o -print -quit \\); echo rc=$?; ls d",
        "d/a\nrc=1\na\nb\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x; find d/a -maxdepth 0 -delete -o -e"
        "xec echo E {} \\; ; echo rc=$?",
        "E d/a\nrc=1\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/a d/b -maxdepth 0 \\( -t"
        "ype d -delete -print -o -type d -printf 'D:%p\\n' \\); echo rc=$?",
        "D:d/a\nd/b\nrc=1\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x; find d/a -maxdepth 0 \\( -delete -o"
        " -name a \\) -print; echo rc=$?",
        "d/a\nrc=1\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/a d/b -maxdepth 0 \\( ! "
        "-delete -o -print \\); echo rc=$?; ls d",
        "d/b\nrc=1\na\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/a d/b -maxdepth 0 \\( -d"
        "elete -o -name a -delete -o -print \\) -printf 'P:%p\\n'; echo rc=$?",
        "d/a\nP:d/a\nP:d/b\nrc=1\n",
        "find: cannot delete 'd/a': Directory not empty\n"
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b; find d/b d/a -maxdepth 0 \\( -d"
        "elete -print -o -print0 \\) | tr '\\0' '!'; echo rc=${PIPESTATUS[0]}",
        "d/b\nd/a!rc=1\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x; find d/a -maxdepth 0 -delete -o -l"
        "s | wc -l; echo rc=${PIPESTATUS[0]}",
        "1\nrc=1\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/a/x d/b d/c; find d/b d/c d/a -maxdepth"
        " 0 \\( -delete -quit -o -print \\); echo rc=$?; ls d",
        "rc=0\na\nc\n",
        "",
        0,
    ),
    (
        "mkdir -p d/a/x d/b d/c; find d/a d/b d/c -maxdepth"
        " 0 \\( -delete -quit -o -print \\); echo rc=$?; ls d",
        "d/a\nrc=1\na\nc\n",
        "find: cannot delete 'd/a': Directory not empty\n",
        0,
    ),
    (
        "echo x > f; find f -delete ! -delete -print; echo $?; ls",
        "f\n1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete -delete; echo $?; ls",
        "1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete -delete -print; echo $?; ls",
        "1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete -o -delete; echo $?; ls",
        "0\n",
        "",
        0,
    ),
    (
        "echo x > f; find f \\( -delete -o -true \\) -delete "
        "-print; echo $?; ls",
        "1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f \\( -delete -o -true \\) ! -delet"
        "e -print; echo $?; ls",
        "f\n1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete -print ! -delete -print"
        "f 'again %p\\n'; echo $?; ls",
        "f\nagain f\n1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete \\( -delete -o -print \\); echo $?; ls",
        "f\n1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete \\( -delete -print -o -p"
        "rintf 'gone %p\\n' \\); echo $?; ls",
        "gone f\n1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f ! -delete -o ! -delete -print; echo $?; ls",
        "f\n1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "echo x > f; find f -delete -exec touch {} \\; -dele"
        "te -print; echo $?; ls",
        "f\n0\n",
        "",
        0,
    ),
    (
        "echo x > f; find f -delete ! -delete -quit; echo $?; ls",
        "1\n",
        "find: cannot delete 'f': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -delete ! -de"
        "lete -print; echo $?; ls",
        "d/e/f\nd/e\nd\n1\n",
        "find: cannot delete 'd/e/f': No such file or directory\n"
        "find: cannot delete 'd/e': No such file or directory\n"
        "find: cannot delete 'd': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -depth -type "
        "d \\( -delete -o -print \\) ! -delete -printf 'twice"
        " %p\\n'; echo $?; ls -R",
        "d/e\ntwice d/e\nd\ntwice d\n1\n.:\nd\n\n./d:\ne\n\n./d/e:\nf\n",
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -type d -dele"
        "te -o -type d ! -delete -print; echo $?; ls -R",
        "d/e\nd\n1\n.:\nd\n\n./d:\ne\n\n./d/e:\nf\n",
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -type d ! -de"
        "lete ! -delete -print; echo $?; ls -R",
        "d/e\nd\n1\n.:\nd\n\n./d:\ne\n\n./d/e:\nf\n",
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -type d ! -de"
        "lete -delete -print; echo $?; ls -R",
        "1\n.:\nd\n\n./d:\ne\n\n./d/e:\nf\n",
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d/e; echo x > d/e/f; find d -type d \\( -d"
        "elete -o -printf 'kept %p\\n' \\) \\( -delete -o -pri"
        "ntf 'still %p\\n' \\); echo $?; ls -R",
        "kept d/e\n"
        "still d/e\n"
        "kept d\n"
        "still d\n"
        "1\n"
        ".:\n"
        "d\n"
        "\n"
        "./d:\n"
        "e\n"
        "\n"
        "./d/e:\n"
        "f\n",
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd/e': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n",
        0,
    ),
    (
        "echo x > f; echo y > g; find f g -delete ! -delete"
        " -print; echo $?; ls",
        "f\ng\n1\n",
        "find: cannot delete 'f': No such file or directory\n"
        "find: cannot delete 'g': No such file or directory\n",
        0,
    ),
    (
        "find . -newermt not-a-date -samefile missing; echo rc=$?",
        "rc=1\n",
        "find: I cannot figure out how to interpret 'not-a-date' as a date or time\n",
        0,
    ),
    (
        "find . -samefile missing -newermt not-a-date; echo rc=$?",
        "rc=1\n",
        "find: 'missing': No such file or directory\n",
        0,
    ),
    (
        "find . -newermt not-a-date -anewer missing; echo rc=$?",
        "rc=1\n",
        "find: I cannot figure out how to interpret 'not-a-date' as a date or time\n",
        0,
    ),
    (
        "find . -anewer missing -newermt not-a-date; echo rc=$?",
        "rc=1\n",
        "find: 'missing': No such file or directory\n",
        0,
    ),
    (
        "find . -samefile missing -anewer missing2; echo rc=$?",
        "rc=1\n",
        "find: 'missing': No such file or directory\n",
        0,
    ),
    (
        "find . -anewer missing2 -samefile missing; echo rc=$?",
        "rc=1\n",
        "find: 'missing2': No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_FIND)
async def test_find_answers_as_gnu_findutils_does(
    line, stdout, stderr, status
):
    # Outputs from GNU findutils 4.10.0 (debian:stable-slim), each line in a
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


GNU_FIND_REFUSALS = [
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; find . ; echo rc=$?",
        ".\n./d\nrc=1\n",
        "find: './d': Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "find d -type f -exec cat {} \\;; "
        "echo rc=$?",
        "brc=0\n",
        "cat: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; find d; echo rc=$?",
        "d\nrc=1\n",
        "find: 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; find d -name f -delete; echo rc=$?",
        "rc=1\n",
        "find: cannot delete 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; find d -type f -exec rm {} \\;; echo rc=$?",
        "rc=0\n",
        "rm: cannot remove 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; find d -type f -exec rm {} +; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; find d/e; echo rc=$?",
        "rc=1\n",
        "find: 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_FIND_REFUSALS
)
async def test_find_refusals_answer_as_gnu_does(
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
        "find /dev/stdin -maxdepth 0 -type l; echo rc=$?",
        "/dev/stdin\nrc=0\n",
        "",
        0,
    ),
    (
        "find /dev/fd/0 -maxdepth 0 -type l < /dev/null; echo rc=$?",
        "/dev/fd/0\nrc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; find -L /dev/stdin -type f < f",
        "/dev/stdin\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec < f; find -L /dev/stdin",
        "/dev/stdin\n",
        "",
        0,
    ),
    (
        "printf abc > f; find -H /dev/stdin -type f < f",
        "/dev/stdin\n",
        "",
        0,
    ),
    (
        "find -L /dev/stdin -type c < /dev/null",
        "/dev/stdin\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDIN_LINKS
)
async def test_find_sees_the_stdin_names_as_linux_links(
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
