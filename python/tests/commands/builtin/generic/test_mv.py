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

import pytest

from mirage.commands.builtin.generic.mv import MvFlags, mv_generic
from mirage.errors.fs import enoent, enotdir, enotsup
from mirage.io.types import ByteSource, materialize
from mirage.types import (
    ContentType,
    FileStat,
    FileType,
    MountMode,
    NativeMove,
    PathSpec,
    PrimitiveMove,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


def _spec(path: str) -> PathSpec:
    return PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))


def _key(p) -> str:
    return (p.virtual if isinstance(p, PathSpec) else p).rstrip("/")


def _slashed(path: str) -> PathSpec:
    return PathSpec(
        virtual=path,
        directory=path.rsplit("/", 1)[0] or "/",
        vfs_path=path.strip("/"),
        raw_path=path + "/",
    )


def _make_backend(files: dict[str, bytes], dirs: set[str]):
    async def stat(p) -> FileStat:
        k = _key(p)
        if k in dirs:
            return FileStat(name=k.rsplit("/", 1)[-1], type=FileType.DIRECTORY)
        if k in files:
            return FileStat(
                name=k.rsplit("/", 1)[-1],
                type=FileType.FILE,
                content=ContentType.TEXT,
            )
        raise FileNotFoundError(k)

    async def rename(src, dst) -> None:
        files[_key(dst)] = files.pop(_key(src))

    return stat, rename


async def _run(files, dirs, paths, *, readdir=None, **kw):
    stat, rename = _make_backend(files, dirs)
    flags = kw.pop("flags", None) or MvFlags(
        no_clobber=kw.get("no_clobber", False),
        verbose=kw.get("verbose", False),
    )
    return await mv_generic(
        [_spec(p) for p in paths],
        strategy=NativeMove(rename=rename),
        stat=stat,
        flags=flags,
        readdir=readdir,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "target, error, match",
    [
        (_spec("/dst.txt"), NotADirectoryError, "target '/dst.txt'"),
        (_slashed("/missing"), FileNotFoundError, "target '/missing/'"),
    ],
)
async def test_many_sources_need_a_directory_target(target, error, match):
    files = {
        "/a.txt": b"AAA",
        "/b.txt": b"BBB",
        "/dst.txt": b"D",
        "/reg": b"R",
    }
    before = dict(files)
    stat, rename = _make_backend(files, set())
    with pytest.raises(error, match=match):
        await mv_generic(
            [_spec("/a.txt"), _spec("/b.txt"), target],
            strategy=NativeMove(rename=rename),
            stat=stat,
            flags=MvFlags(),
        )
    assert files == before


@pytest.mark.asyncio
async def test_rename_onto_nondir_parent_reports_not_a_directory():
    files = {"/a.txt": b"AAA"}
    stat, _ = _make_backend(files, set())

    async def rename(src, dst) -> None:
        raise enotdir(dst)

    _, io = await mv_generic(
        [_spec(p) for p in ["/a.txt", "/plain/c.txt"]],
        strategy=NativeMove(rename=rename),
        stat=stat,
        flags=MvFlags(),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"mv: cannot move '/a.txt' to '/plain/c.txt': Not a directory\n"
    )


async def _missing_destination(src: PathSpec, dst: PathSpec) -> None:
    raise enoent(dst)


@pytest.mark.asyncio
async def test_a_failed_operand_is_named_as_typed():
    # GNU (coreutils 9.7) keeps the trailing slash when the operand itself
    # failed: mv: cannot move 'd/' to 'nonexist/sub/'.
    files = {"/d/a.txt": b"A"}
    stat, _ = _make_backend(files, {"/d"})
    _, io = await mv_generic(
        [_spec(p) for p in ["/d/", "/gone/x/"]],
        strategy=NativeMove(rename=_missing_destination),
        stat=stat,
        flags=MvFlags(),
    )
    assert io.stderr == (
        b"mv: cannot move '/d/' to '/gone/x/': No such file or directory\n"
    )


@pytest.mark.asyncio
async def test_rename_failure_keeps_moving_remaining_sources():
    files = {"/a.txt": b"AAA", "/b.txt": b"BBB"}
    stat, real_rename = _make_backend(files, {"/d"})

    async def rename(src, dst) -> None:
        if src.virtual == "/a.txt":
            raise enoent(dst)
        await real_rename(src, dst)

    _, io = await mv_generic(
        [_spec(p) for p in ["/a.txt", "/b.txt", "/d"]],
        strategy=NativeMove(rename=rename),
        stat=stat,
        flags=MvFlags(),
    )
    assert io.exit_code == 1
    assert b"mv: cannot move '/a.txt' to '/d/a.txt'" in io.stderr
    assert files["/d/b.txt"] == b"BBB"
    assert files["/a.txt"] == b"AAA"


@pytest.mark.asyncio
async def test_no_clobber_duplicate_basenames_keeps_skipped_source():
    files = {"/x/a.txt": b"FIRST", "/y/a.txt": b"SECOND", "/d/keep": b"K"}
    await _run(files, {"/d"}, ["/x/a.txt", "/y/a.txt", "/d"], no_clobber=True)
    assert files["/d/a.txt"] == b"FIRST"
    assert "/x/a.txt" not in files
    assert files["/y/a.txt"] == b"SECOND"


def _make_primitive(
    files: dict[str, bytes],
    dirs: set[str],
    *,
    read_fails: dict | None = None,
    write_fails: dict | None = None,
    unlink_fails: dict | None = None,
    rmdir_fails: dict | None = None,
):
    stat, _ = _make_backend(files, dirs)
    read_err = read_fails or {}
    write_err = write_fails or {}
    unlink_err = unlink_fails or {}
    rmdir_err = rmdir_fails or {}

    async def read(p) -> AsyncIterator[bytes]:
        if _key(p) in read_err:
            raise read_err[_key(p)]
        yield files[_key(p)]

    async def write(p, data: ByteSource) -> None:
        if _key(p) in write_err:
            raise write_err[_key(p)]
        files[_key(p)] = await materialize(data)

    async def mkdir(p) -> None:
        dirs.add(_key(p))

    async def readdir(p) -> list[str]:
        base = _key(p) + "/"
        children = {
            base + k[len(base) :].split("/", 1)[0]
            for k in set(files) | dirs
            if k.startswith(base)
        }
        return sorted(children)

    async def unlink(p) -> None:
        if _key(p) in unlink_err:
            raise unlink_err[_key(p)]
        del files[_key(p)]

    async def rmdir(p) -> None:
        if _key(p) in rmdir_err:
            raise rmdir_err[_key(p)]
        dirs.discard(_key(p))

    strategy = PrimitiveMove(
        read=read,
        write=write,
        mkdir=mkdir,
        readdir=readdir,
        unlink=unlink,
        rmdir=rmdir,
    )
    return stat, strategy


async def _run_primitive(
    files, dirs, paths, *, verbose=False, flags=None, **fail_kw
):
    stat, strategy = _make_primitive(files, dirs, **fail_kw)
    return await mv_generic(
        [_spec(p) for p in paths],
        strategy=strategy,
        stat=stat,
        flags=flags or MvFlags(verbose=verbose),
    )


_PERM = PermissionError("denied")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "run, files, dirs, paths, kw, exit_code",
    [
        (
            _run,
            {"/a.txt": b"AAA", "/d/keep": b"K"},
            {"/d"},
            ["/a.txt", "/d"],
            {},
            0,
        ),
        (
            _run_primitive,
            {"/src/a.txt": b"AAA", "/d/keep": b"K"},
            {"/src", "/d"},
            ["/src/a.txt", "/d"],
            {},
            0,
        ),
        (
            _run_primitive,
            {"/src/a.txt": b"AAA", "/d/keep": b"K"},
            {"/src", "/d"},
            ["/src/a.txt", "/d"],
            {
                "unlink_fails": {
                    "/src/a.txt": enotsup("email", "unlink", "a.txt")
                }
            },
            1,
        ),
        (
            _run_primitive,
            {"/src/a.txt": b"AAA", "/d/keep": b"K"},
            {"/src", "/d"},
            ["/src/a.txt", "/d"],
            {"read_fails": {"/src/a.txt": _PERM}},
            1,
        ),
        (
            _run,
            {"/a.txt": b"SRC", "/b.txt": b"DST"},
            set(),
            ["/a.txt", "/b.txt"],
            {"flags": MvFlags(backup="simple")},
            0,
        ),
        (
            _run,
            {"/a.txt": b"AAA", "/b.txt": b"BBB"},
            set(),
            ["/a.txt", "/b.txt"],
            {"flags": MvFlags(exchange=True)},
            0,
        ),
    ],
)
async def test_exit_code(run, files, dirs, paths, kw, exit_code):
    _, io = await run(files, dirs, paths, **kw)
    assert io.exit_code == exit_code


_TWO = {"/src/a.txt": b"AAA", "/src/b.txt": b"BBB", "/d/keep": b"K"}
_TWO_MOVED = {
    "/src/a.txt": b"AAA",
    "/d/keep": b"K",
    "/d/a.txt": b"AAA",
    "/d/b.txt": b"BBB",
}
_DENIED_A = b"mv: cannot remove '/src/a.txt': Permission denied\n"


def _unsup(op: str, *paths: str) -> dict[str, OSError]:
    return {p: enotsup("email", op, p) for p in paths}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "files, dirs, paths, kw, exit_code, out, err, after",
    [
        (
            _TWO,
            {"/src", "/d"},
            ["/src/a.txt", "/src/b.txt", "/d"],
            {"unlink_fails": {"/src/a.txt": _PERM}},
            1,
            None,
            _DENIED_A,
            _TWO_MOVED,
        ),
        (
            _TWO,
            {"/src", "/d"},
            ["/src/a.txt", "/src/b.txt", "/d"],
            {"verbose": True, "unlink_fails": {"/src/a.txt": _PERM}},
            1,
            b"copied '/src/a.txt' -> '/d/a.txt'\n"
            b"copied '/src/b.txt' -> '/d/b.txt'\n"
            b"removed '/src/b.txt'\n",
            _DENIED_A,
            _TWO_MOVED,
        ),
        (
            {"/src/a.txt": b"AAA", "/d/keep": b"K"},
            {"/src", "/d"},
            ["/src/a.txt", "/d"],
            {"read_fails": {"/src/a.txt": _PERM}},
            1,
            None,
            b"mv: cannot open '/src/a.txt' for reading: Permission denied\n",
            {"/src/a.txt": b"AAA", "/d/keep": b"K"},
        ),
        (
            {"/src/t/a.txt": b"A", "/src/t/sub/b.txt": b"B"},
            {"/src", "/src/t", "/src/t/sub", "/d"},
            ["/src/t", "/d/t"],
            {
                "unlink_fails": _unsup(
                    "unlink", "/src/t/a.txt", "/src/t/sub/b.txt"
                ),
                "rmdir_fails": _unsup("rmdir", "/src/t", "/src/t/sub"),
            },
            1,
            None,
            b"mv: cannot remove '/src/t/sub/b.txt': Operation not supported\n"
            b"mv: cannot remove '/src/t/a.txt': Operation not supported\n",
            {
                "/src/t/a.txt": b"A",
                "/src/t/sub/b.txt": b"B",
                "/d/t/a.txt": b"A",
                "/d/t/sub/b.txt": b"B",
            },
        ),
        (
            {"/src/t/a.txt": b"A", "/src/t/nr.txt": b"NR"},
            {"/src", "/src/t", "/d"},
            ["/src/t", "/d/t"],
            {"read_fails": {"/src/t/nr.txt": _PERM}},
            1,
            None,
            b"mv: cannot open '/src/t/nr.txt' for reading: Permission denied\n",
            {"/src/t/a.txt": b"A", "/src/t/nr.txt": b"NR", "/d/t/a.txt": b"A"},
        ),
        (
            {"/src/t/x.txt": b"X", "/d/keep": b"K"},
            {"/src", "/src/t", "/d"},
            ["/src/t", "/d"],
            {"rmdir_fails": _unsup("rmdir", "/src/t")},
            0,
            None,
            None,
            {"/d/keep": b"K", "/d/t/x.txt": b"X"},
        ),
        (
            {"/src/t/x.txt": b"X"},
            {"/src", "/src/t", "/d", "/d/t"},
            ["/src/t", "/d"],
            {"rmdir_fails": _unsup("rmdir", "/d/t")},
            1,
            None,
            b"mv: inter-device move failed: '/src/t' to '/d/t'; "
            b"unable to remove target: Operation not supported\n",
            {"/src/t/x.txt": b"X"},
        ),
    ],
    ids=[
        "unlink-failure-continues",
        "verbose-names-each-copy-and-removal",
        "read-failure",
        "tree-unlink-reports-files-not-dirs",
        "tree-copy-failure-keeps-source",
        "rmdir-unsupported-on-emptied-dir",
        "unremovable-empty-target-keeps-source",
    ],
)
async def test_primitive_faults(
    files, dirs, paths, kw, exit_code, out, err, after
):
    files = dict(files)
    stdout, io = await _run_primitive(files, set(dirs), paths, **kw)
    assert io.exit_code == exit_code
    assert stdout == out
    assert io.stderr == err
    assert files == after


def _dir_readdir(files, dirs):
    async def readdir(p) -> list[str]:
        base = _key(p) + "/" if _key(p) != "/" else "/"
        children = {
            base + k[len(base) :].split("/", 1)[0]
            for k in set(files) | dirs
            if k.startswith(base) and k != _key(p)
        }
        return sorted(children)

    return readdir


@pytest.mark.asyncio
async def test_no_target_dir_refuses_dir_dest_for_file():
    files = {"/a.txt": b"AAA", "/d/keep": b"K"}
    _, io = await _run(
        files, {"/d"}, ["/a.txt", "/d"], flags=MvFlags(no_target_dir=True)
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"mv: cannot overwrite directory '/d' with non-directory '/a.txt'\n"
    )


@pytest.mark.asyncio
async def test_target_dir_missing_fails_whole_command():
    files = {"/a.txt": b"AAA"}
    _, io = await _run(
        files,
        set(),
        ["/a.txt"],
        flags=MvFlags(target_dir=PathSpec.from_str_path("/nosuch")),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"mv: target directory '/nosuch': No such file or directory\n"
    )
    assert files["/a.txt"] == b"AAA"


def test_parse_mv_flags_conflicts_and_grammar():
    from mirage.commands.builtin.generic.mv import parse_flags
    from mirage.commands.errors import UsageError
    from mirage.commands.spec import SPECS
    from mirage.commands.spec.flag_view import FlagView

    def view(bag):
        return FlagView(bag, spec=SPECS["mv"])

    with pytest.raises(UsageError) as exc:
        parse_flags(view({"backup": True, "no_clobber": True}))
    assert (
        "mv: cannot combine --backup with --exchange, -n, or "
        "--update=none-fail" in str(exc.value)
    )
    parsed = parse_flags(view({"update": True, "exchange": True}))
    assert parsed.update == "older"
    assert parsed.exchange is True


@pytest.mark.asyncio
async def test_no_target_dir_backup_none_still_refuses_nonempty():
    # --backup=none displaces nothing, so the refusal must still apply.
    files = {"/d1/x.txt": b"X", "/d2/y.txt": b"Y"}
    dirs = {"/d1", "/d2"}
    _, io = await _run(
        files,
        dirs,
        ["/d1", "/d2"],
        readdir=_dir_readdir(files, dirs),
        flags=MvFlags(no_target_dir=True, backup="none"),
    )
    assert io.exit_code == 1
    assert io.stderr == b"mv: cannot overwrite '/d2': Directory not empty\n"


@pytest.mark.asyncio
async def test_no_target_dir_reports_failed_emptiness_probe():
    # Reading a failed listing as "empty" would clobber a directory whose
    # contents could not be verified.
    files = {"/d1/x.txt": b"X", "/d2/y.txt": b"Y"}
    dirs = {"/d1", "/d2"}

    async def failing_readdir(p) -> list[str]:
        raise enotsup("ram", "readdir", p)

    _, io = await _run(
        files,
        dirs,
        ["/d1", "/d2"],
        readdir=failing_readdir,
        flags=MvFlags(no_target_dir=True),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"mv: cannot overwrite '/d2': Operation not supported\n"
    )
    assert files["/d2/y.txt"] == b"Y"


@pytest.mark.asyncio
async def test_primitive_directory_target_backup_transfers_the_tree():
    # A cross-mount mv -b -T has a directory target: read_bytes cannot copy
    # it, so the backup walks the tree entry by entry.
    files = {"/src/x.txt": b"X", "/d/y.txt": b"Y", "/d/sub/z.txt": b"Z"}
    dirs = {"/src", "/d", "/d/sub"}
    _, io = await _run_primitive(
        files,
        dirs,
        ["/src", "/d"],
        flags=MvFlags(no_target_dir=True, backup="simple"),
    )
    assert io.exit_code == 0
    assert io.stderr is None
    assert files["/d~/y.txt"] == b"Y"
    assert files["/d~/sub/z.txt"] == b"Z"
    assert files["/d/x.txt"] == b"X"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failing_calls, err, after",
    [
        (
            {2},
            b"mv: cannot exchange '/a.txt' and '/b.txt': Permission denied\n",
            {"/a.txt": b"A", "/b.txt": b"B"},
        ),
        (
            range(2, 10),
            b"mv: cannot exchange '/a.txt' and '/b.txt': Permission denied\n"
            b"mv: '/a.txt' left at '/b.txt.~xchg~' after a failed exchange\n",
            {"/b.txt": b"B", "/b.txt.~xchg~": b"A"},
        ),
    ],
)
async def test_exchange_failure_rolls_back_or_reports_leftover(
    failing_calls, err, after
):
    files = {"/a.txt": b"A", "/b.txt": b"B"}
    stat, rename = _make_backend(files, set())
    calls = {"n": 0}

    async def flaky_rename(src, dst) -> None:
        calls["n"] += 1
        if calls["n"] in failing_calls:
            raise PermissionError("boom")
        await rename(src, dst)

    _, io = await mv_generic(
        [_spec(p) for p in ["/a.txt", "/b.txt"]],
        strategy=NativeMove(rename=flaky_rename),
        stat=stat,
        flags=MvFlags(exchange=True),
    )
    assert io.exit_code == 1
    assert io.stderr == err
    assert files == after


def test_mv_v(env):
    env.create_file("mv_src.txt", b"hello")
    result = env.run("mv -v /data/mv_src.txt /data/mv_dst.txt")
    assert "->" in result


def test_mv_n(env):
    env.create_file("a.txt", b"aaa")
    env.create_file("b.txt", b"bbb")
    env.run("mv -n /data/a.txt /data/b.txt")
    result = env.run("cat /data/b.txt")
    assert "bbb" in result


def test_mv_f(env):
    env.create_file("a.txt", b"aaa")
    env.create_file("b.txt", b"bbb")
    env.run("mv -f /data/a.txt /data/b.txt")
    result = env.run("cat /data/b.txt")
    assert "aaa" in result


GNU_MV = [
    (
        "printf a > f; mv -v f g; cat g",
        "renamed 'f' -> 'g'\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -n f g; cat g f",
        "ba",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -b f g; cat g g~",
        "ab",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv --backup=numbered f g; ls",
        "g\ng.~1~\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir t; mv -t t f; ls t",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir t; mv -T f t; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 't' with non-directory 'f'\n",
        0,
    ),
    (
        "mkdir -p d/s; mv d d/s; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'd' to a subdirectory of itself, 'd/s/d'\n",
        0,
    ),
    (
        "mv nope x; echo rc=$?",
        "rc=1\n",
        "mv: cannot stat 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; mv f f; echo rc=$?",
        "rc=1\n",
        "mv: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; mkdir d; mv d f; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite non-directory 'f' with directory 'd'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p t/f; mv f t; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 't/f' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; mv f g h; echo rc=$?",
        "rc=1\n",
        "mv: target 'h': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -u f g; cat g",
        "b",
        "",
        0,
    ),
    (
        "printf new > f; touch -d 2000-01-01 g; mv -u f g; cat g",
        "new",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -f f g; cat g",
        "a",
        "",
        0,
    ),
    (
        "mkdir d; mv d/ e; ls",
        "e\n",
        "",
        0,
    ),
    (
        "printf a > f; mv f nope/g; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'f' to 'nope/g': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mv l m; readlink m",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/x; mv -v d e; ls e",
        "renamed 'd' -> 'e'\nx\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; echo n | mv -i f g; cat g",
        "b",
        "mv: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; echo y | mv -i f g; cat g",
        "a",
        "mv: overwrite 'g'? ",
        0,
    ),
    (
        "mv; echo rc=$?",
        "rc=1\n",
        "mv: missing file operand\nTry 'mv --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; mv f; echo rc=$?",
        "rc=1\n",
        "mv: missing destination file operand after 'f'\n"
        "Try 'mv --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; printf b > g; mv --backup=simple -S .old f g; ls",
        "g\ng.old\n",
        "",
        0,
    ),
    (
        "printf a > f; mv -v f g; echo rc=$?; cat g",
        "renamed 'f' -> 'g'\nrc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -n f g; echo rc=$?; cat f g",
        "rc=0\nab",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -u f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d 2000-01-01 f; "
        "printf b > g; "
        "mv -u f g; "
        "echo rc=$?; "
        "cat g; "
        "ls",
        "rc=0\nbf\ng\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -i f g; echo rc=$?; cat g",
        "rc=1\nb",
        "mv: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf 'y\\n' > ans; "
        "mv -i f g < ans; "
        "echo rc=$?; "
        "cat g; "
        "ls",
        "rc=0\naans\ng\n",
        "mv: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf 'n\\n' > ans; "
        "mv -iv f g < ans; "
        "echo rc=$?; "
        "cat g",
        "rc=1\nb",
        "mv: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -b f g; echo rc=$?; cat g g~",
        "rc=0\nab",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv --backup=numbered f g; echo rc=$?; ls",
        "rc=0\ng\ng.~1~\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -S .old -b f g; echo rc=$?; ls",
        "rc=0\ng\ng.old\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -bv f g; echo rc=$?",
        "renamed 'f' -> 'g' (backup: 'g~')\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > f; mv -t d f; echo rc=$?; ls d",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > f; mv -T f d; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 'd' with non-directory 'f'\n",
        0,
    ),
    (
        "mkdir d e; printf a > d/f; mv -T d e; echo rc=$?; ls e",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d e; printf a > d/f; printf b > e/g; mv -T d e; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite 'e': Directory not empty\n",
        0,
    ),
    (
        "mkdir d e; printf a > d/f; mv d e; echo rc=$?; find e | sort",
        "rc=0\ne\ne/d\ne/d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d e/d; printf a > d/f; printf b > e/d/g; mv d e; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite 'e/d': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p d e/d; printf a > d/f; mv d e; echo rc=$?; find e | sort",
        "rc=0\ne\ne/d\ne/d/f\n",
        "",
        0,
    ),
    (
        "mkdir d; printf z > e; mv d e; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite non-directory 'e' with directory 'd'\n",
        0,
    ),
    (
        "mkdir -p e/d; printf a > d; mv d e; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 'e/d' with non-directory 'd'\n",
        0,
    ),
    (
        "mkdir d; mv d d/x; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'd' to a subdirectory of itself, 'd/x'\n",
        0,
    ),
    (
        "mkdir -p d/x; mv d d/x; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'd' to a subdirectory of itself, 'd/x/d'\n",
        0,
    ),
    (
        "printf a > f; mv f f; echo rc=$?",
        "rc=1\n",
        "mv: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; mv f ./f; echo rc=$?",
        "rc=1\n",
        "mv: 'f' and './f' are the same file\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mv l m; echo rc=$?; readlink m",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; mv f l; echo rc=$?; cat l; ls",
        "rc=0\nal\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nowhere l; mv l m; echo rc=$?; readlink m",
        "rc=0\nnowhere\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; ln -s d l; mv f l; echo rc=$?; ls d",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; ln -s d l; mv f l/; echo rc=$?; ls d",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s d l; mv l/ m; echo rc=$?; ls",
        "rc=1\nd\nl\n",
        "mv: cannot move 'l/' to 'm': Not a directory\n",
        0,
    ),
    (
        "printf a > f; mv f g/; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'f' to 'g/': Not a directory\n",
        0,
    ),
    (
        "printf a > f; mv; echo rc=$?",
        "rc=1\n",
        "mv: missing file operand\nTry 'mv --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; mv f; echo rc=$?",
        "rc=1\n",
        "mv: missing destination file operand after 'f'\n"
        "Try 'mv --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; mv -t nope f; echo rc=$?",
        "rc=1\n",
        "mv: target directory 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; ln -s loop loop; mv -tloop/ f; echo rc=$?; cat f",
        "rc=1\na",
        "mv: target directory 'loop/': Too many levels of symbolic links\n",
        0,
    ),
    (
        "mkdir d; ln -s d dir; ln -s missing bad; touch x; "
        "mv -t dir dir/ bad/ x; echo rc=$?; readlink dir bad; ls d",
        "rc=1\nd\nmissing\nx\n",
        "mv: cannot move 'dir/' to 'dir/dir': Not a directory\n"
        "mv: cannot stat 'bad/': No such file or directory\n",
        0,
    ),
    (
        "mkdir d e; ln -s d dir; ln -s missing bad; touch x; "
        "mv -n bad/ x; echo rc=$?; mv -T dir/ e; mv -T dir/ d; readlink dir",
        "rc=0\nd\n",
        "mv: cannot move 'dir/' to 'e': Not a directory\n"
        "mv: 'dir/' and 'd' are the same file\n",
        0,
    ),
    (
        "mkdir d; ln -s loop loop; "
        "mv -vt d --strip-trailing-slashes loop/; readlink d/loop",
        "renamed 'loop' -> 'd/loop'\nloop\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -t g f; echo rc=$?",
        "rc=1\n",
        "mv: target directory 'g': Not a directory\n",
        0,
    ),
    (
        "printf a > f; mv nope g; echo rc=$?",
        "rc=1\n",
        "mv: cannot stat 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; printf b > g; mv --exchange f g; echo rc=$?; cat f g",
        "rc=0\nba",
        "",
        0,
    ),
    (
        "printf a > f; mv --no-copy f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "mkdir d; "
        "mv --strip-trailing-slashes f d/; "
        "echo rc=$?; "
        "ls d",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -f f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "mv --update=none f g; "
        "echo rc=$?; "
        "cat f g",
        "rc=0\nab",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "mv --update=none-fail f g; "
        "echo rc=$?; "
        "cat f g",
        "rc=1\nab",
        "mv: not replacing 'g'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; mv -n -b f g; echo rc=$?",
        "rc=1\n",
        "mv: cannot combine --backup with --exchange, -n, or --update=none-fail\n"
        "Try 'mv --help' for more information.\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_MV)
async def test_mv_answers_as_gnu_coreutils_does(line, stdout, stderr, status):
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


GNU_MV_ACROSS = [
    (
        "printf a > f; mv f m/g; ls; cat m/g",
        "m\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; mv -n f m/g; cat m/g; ls",
        "bf\nm\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; mv -b f m/g; ls m; cat m/g m/g~",
        "g\ng~\nab",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; mv -f f m/g; cat m/g; ls",
        "am\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; mv d m; ls -R m; ls",
        "m:\nd\n\nm/d:\ne\n\nm/d/e:\nf\nm\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "mv d m; "
        "echo rc=$?; "
        "ls m/d; "
        "ls",
        "rc=0\nf\nm\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf a > d/f; printf b > m/d; mv d m; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite non-directory 'm/d' with directory 'd'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p m/f; mv f m; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 'm/f' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > m/f; mv m/f g; cat g; ls m",
        "a",
        "",
        0,
    ),
    (
        "mkdir -p m/d; printf a > m/d/f; mv m/d e; ls e; ls m",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; mv f m/nope/g; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'f' to 'm/nope/g': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mv l m; readlink m/l",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir -p d; ln -s nope d/l; mv d m; readlink m/d/l",
        "nope\n",
        "",
        0,
    ),
    (
        "printf a > f; chmod 640 f; mv f m; ls -l m/f | cut -c1-10",
        "-rw-r-----\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; mv -u f m/g; cat m/g",
        "b",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; mv --backup=numbered f m/g; ls m",
        "g\ng.~1~\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/g; "
        "mv -i f m/g < /dev/null; "
        "echo rc=$?; "
        "cat m/g",
        "rc=1\nb",
        "mv: overwrite 'm/g'? ",
        0,
    ),
    (
        "printf a > f; mv -T f m; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 'm' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > f; mv -t m f; ls m",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; mv -v f m; echo rc=$?; ls; ls m",
        "copied 'f' -> 'm/f'\nremoved 'f'\nrc=0\nm\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; mv -v d m; echo rc=$?; ls -R m",
        "created directory 'm/d'\n"
        "copied 'd/f' -> 'm/d/f'\n"
        "removed 'd/f'\n"
        "removed directory 'd'\n"
        "rc=0\n"
        "m:\n"
        "d\n"
        "\n"
        "m/d:\n"
        "f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; mv -v d m/x; echo rc=$?",
        "created directory 'm/x'\n"
        "created directory 'm/x/e'\n"
        "copied 'd/e/f' -> 'm/x/e/f'\n"
        "removed 'd/e/f'\n"
        "removed directory 'd/e'\n"
        "removed directory 'd'\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/f; mv -v f m; echo rc=$?; cat m/f",
        "copied 'f' -> 'm/f'\nremoved 'f'\nrc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/f; mv -bv f m; echo rc=$?; ls m",
        "copied 'f' -> 'm/f' (backup: 'm/f~')\nremoved 'f'\nrc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "printf a > m/f; mv -v m/f g; echo rc=$?; cat g",
        "copied 'm/f' -> 'g'\nremoved 'm/f'\nrc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; mkdir -p m/d; mv d m; echo rc=$?; ls m/d",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/g; "
        "mv d m; "
        "echo rc=$?; "
        "ls m/d",
        "rc=1\ng\n",
        "mv: inter-device move failed: 'd' to 'm/d'; unable to remove target: "
        "Directory not empty\n",
        0,
    ),
    (
        "printf a > f; printf b > m/f; mv -n f m; echo rc=$?; cat m/f; ls",
        "rc=0\nbf\nm\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/f; mv -u f m; echo rc=$?; cat m/f",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf new > f; "
        "touch -d 2000-01-01 m/f; "
        "mv -u f m; "
        "echo rc=$?; "
        "cat m/f",
        "rc=0\nnew",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/f; "
        "mv -i f m < /dev/null; "
        "echo rc=$?; "
        "cat m/f",
        "rc=1\nb",
        "mv: overwrite 'm/f'? ",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/f; "
        "echo y | mv -i f m; "
        "echo rc=$?; "
        "cat m/f",
        "rc=0\na",
        "mv: overwrite 'm/f'? ",
        0,
    ),
    (
        "printf a > f; printf b > m/f; mv --backup=numbered f m; ls m",
        "f\nf.~1~\n",
        "",
        0,
    ),
    (
        "printf a > f; mv -T f m/g; echo rc=$?; cat m/g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; mv -T d m; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'd' to 'm': Device or resource busy\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mv -v l m; readlink m/l",
        "copied 'l' -> 'm/l'\nremoved 'l'\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "chmod 750 d/e; "
        "mv d m; "
        "stat -c '%a %n' m/d/e",
        "750 m/d/e\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 640 f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "mv f m; "
        "stat -c '%a %Y' m/f",
        "640 946782245\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/f; mv -f f m; cat m/f; ls",
        "am\n",
        "",
        0,
    ),
    (
        "printf a > m/f; printf b > g; mv -b g m/f; ls m",
        "f\nf~\n",
        "",
        0,
    ),
    (
        "mkdir -p m/d; printf a > m/d/f; mv m/d e; ls -R e; ls m",
        "e:\nf\n",
        "",
        0,
    ),
    (
        "printf a > m/f; mv m/f m/g; ls m",
        "g\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; printf b > m/d; mv -b d m; echo rc=$?; ls m",
        "rc=0\nd\nd~\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; printf b > m/d; mv d m; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite non-directory 'm/d' with directory 'd'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p m/f; mv f m; echo rc=$?",
        "rc=1\n",
        "mv: cannot overwrite directory 'm/f' with non-directory 'f'\n",
        0,
    ),
    (
        "mkdir -p d/x; mkdir -p m/d; printf a > m/d/x; mv d m; echo rc=$?",
        "rc=1\n",
        "mv: inter-device move failed: 'd' to 'm/d'; unable to remove target: "
        "Directory not empty\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_MV_ACROSS)
async def test_mv_across_mounts_answers_as_gnu_coreutils(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
    # directory holding a directory m, which mirage mounts on its own; the
    # -v rows were pinned with a tmpfs mounted at m.
    ws = Workspace(
        {"/data": RAMVFS(), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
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


GNU_MV_REFUSALS = [
    (
        [
            ("rename_to", "/d/f", "EACCES"),
            ("write", "/d/f", "EACCES"),
            ("copy_to", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > f; mv f d/; echo rc=$?; cat f",
        "rc=1\na",
        "mv: cannot move 'f' to 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/d/f", "EACCES"),
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; mv d/f g; echo rc=$?; cat d/f",
        "rc=1\na",
        "mv: cannot move 'd/f' to 'g': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/d/f", "EACCES"),
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d e; printf a > d/f; mv d/f e/; echo rc=$?; ls e",
        "rc=1\n",
        "mv: cannot move 'd/f' to 'e/f': Permission denied\n",
        0,
    ),
    (
        [
            ("rename_to", "/e/d", "EACCES"),
            ("mkdir", "/e/d", "EACCES"),
        ],
        "mkdir d e; printf a > d/f; mv d e/; echo rc=$?; ls",
        "rc=1\nd\ne\n",
        "mv: cannot move 'd' to 'e/d': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/d", "EACCES"),
            ("rmdir", "/d", "EACCES"),
            ("rm_r", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; mv d e; echo rc=$?; ls",
        "rc=1\nd\n",
        "mv: cannot move 'd' to 'e': Permission denied\n",
        0,
    ),
    (
        [
            ("rename_to", "/d/f", "EACCES"),
            ("write", "/d/f", "EACCES"),
            ("copy_to", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > f; mv -v f d/; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'f' to 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("rename_to", "/d/f", "EACCES"),
            ("write", "/d/f", "EACCES"),
            ("copy_to", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
            ("rename_to", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; printf a > f; printf b > g; mv f g d/; echo rc=$?; ls",
        "rc=1\nd\nf\ng\n",
        "mv: cannot move 'f' to 'd/f': Permission denied\n"
        "mv: cannot move 'g' to 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("rename_to", "/d/f", "EACCES"),
            ("write", "/d/f", "EACCES"),
            ("copy_to", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; "
        "printf a > f; "
        "printf b >> d/f; "
        "mv -f f d/; "
        "echo rc=$?; "
        "cat d/f",
        "rc=1\nb",
        "mv: cannot move 'f' to 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/f", "EACCES"),
            ("unlink", "/f", "EACCES"),
        ],
        "printf a > f; mv f g; echo rc=$?; ls",
        "rc=1\nf\n",
        "mv: cannot move 'f' to 'g': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/f", "EACCES"),
            ("unlink", "/f", "EACCES"),
        ],
        "mkdir d; printf a > f; mv f d/; echo rc=$?; ls",
        "rc=1\nd\nf\n",
        "mv: cannot move 'f' to 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("rename", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > d/f; test -e .arm; mv d/f g; echo rc=$?",
        "rc=1\n",
        "mv: cannot stat 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/g", "EACCES"),
            ("rename_to", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > f; test -e .arm; mv f d/g; echo rc=$?; ls f",
        "rc=1\nf\n",
        "mv: cannot stat 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/d/g", "EACCES"),
            ("rename_to", "/d/g~", "EACCES"),
            ("create", "/d/g~", "EACCES"),
            ("write", "/d/g~", "EACCES"),
            ("copy_to", "/d/g~", "EACCES"),
            ("unlink", "/d/g", "EACCES"),
            ("rename_to", "/d/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; "
        "printf a > f; "
        "printf b >> d/g; "
        "test -e .arm; "
        "mv -b f d/g; "
        "echo rc=$?; "
        "ls",
        "rc=1\nd\nf\n",
        "mv: cannot backup 'd/g': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_MV_REFUSALS
)
async def test_mv_refusals_answer_as_gnu_does(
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
