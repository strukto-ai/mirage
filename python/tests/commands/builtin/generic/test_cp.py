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
import sqlite3
from collections.abc import AsyncIterator
from contextlib import closing
from dataclasses import replace

import pytest

from mirage.commands.builtin.generic.cp import (
    CpFlags,
    TransferLinks,
    TransferPolicy,
    cp_generic,
    dest_kind,
    overwrite_gate,
    parse_flags,
    source_kind,
    target_dir_error,
    transfer_file,
    update_mode,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.fs import eacces, enoent, enotsup, fs_error, walk_declined
from mirage.errors.types import FsCondition
from mirage.io.stream import ensure_stream
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.types import (
    LINK_TARGET_KEY,
    ContentType,
    CopyDeref,
    FileStat,
    FileType,
    MountMode,
    NativeCopy,
    PathSpec,
    PrimitiveCopy,
)
from mirage.utils.abort import MirageAbortError
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sql import SqlVFS
from mirage.view.types import LinkView
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


def _spec(path: str) -> PathSpec:
    return PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))


def _key(p) -> str:
    return (p.virtual if isinstance(p, PathSpec) else p).rstrip("/")


def _make_backend(
    files: dict[str, bytes],
    dirs: set[str],
    mtimes: dict[str, str] | None = None,
):
    stamps = mtimes or {}

    async def stat(p) -> FileStat:
        k = _key(p)
        if k in dirs:
            return FileStat(name=k.rsplit("/", 1)[-1], type=FileType.DIRECTORY)
        if k in files:
            return FileStat(
                name=k.rsplit("/", 1)[-1],
                type=FileType.FILE,
                content=ContentType.TEXT,
                modified=stamps.get(k),
            )
        raise FileNotFoundError(k)

    async def copy(src, dst) -> None:
        files[_key(dst)] = files[_key(src)]

    async def find(p, type=None, unreadable=None) -> list[str]:
        base = _key(p) + "/"
        return sorted(k for k in files if k.startswith(base))

    return stat, copy, find


async def _run(files, dirs, paths, *, mtimes=None, readdir=None, **kw):
    stat, copy, find = _make_backend(files, dirs, mtimes)
    flags = kw.pop("flags", None) or CpFlags(
        recursive=kw.get("recursive", False),
        no_clobber=kw.get("no_clobber", False),
        verbose=kw.get("verbose", False),
    )
    return await cp_generic(
        [_spec(p) for p in paths],
        strategy=NativeCopy(copy=copy, find=find),
        stat=stat,
        flags=flags,
        readdir=readdir,
    )


@pytest.mark.asyncio
async def test_multiple_sources_nondir_raises():
    files = {"/a.txt": b"AAA", "/b.txt": b"BBB", "/dst.txt": b"DST"}
    with pytest.raises(NotADirectoryError):
        await _run(files, set(), ["/a.txt", "/b.txt", "/dst.txt"])
    assert files["/dst.txt"] == b"DST"


@pytest.mark.asyncio
async def test_no_clobber_duplicate_basenames_first_wins():
    files = {"/x/a.txt": b"FIRST", "/y/a.txt": b"SECOND", "/d/keep": b"K"}
    await _run(files, {"/d"}, ["/x/a.txt", "/y/a.txt", "/d"], no_clobber=True)
    assert files["/d/a.txt"] == b"FIRST"


@pytest.mark.asyncio
async def test_duplicate_basenames_keep_the_first_copy():
    files = {"/x/a.txt": b"FIRST", "/y/a.txt": b"SECOND", "/d/keep": b"K"}
    _, io = await _run(files, {"/d"}, ["/x/a.txt", "/y/a.txt", "/d"])
    assert files["/d/a.txt"] == b"FIRST"
    assert (io.exit_code, io.stderr) == (
        1,
        b"cp: will not overwrite just-created '/d/a.txt' with '/y/a.txt'\n",
    )


@pytest.mark.asyncio
async def test_same_file_via_directory_target_errors():
    files = {"/d/a.txt": b"AAA", "/d/keep": b"K"}
    _, io = await _run(files, {"/d"}, ["/d/a.txt", "/d"])
    assert io.exit_code == 1
    assert b"are the same file" in io.stderr
    assert files["/d/a.txt"] == b"AAA"


@pytest.mark.asyncio
async def test_recursive_into_nested_subtree_refused():
    files = {"/d/a.txt": b"AAA"}
    _, io = await _run(
        files, {"/d", "/d/sub"}, ["/d", "/d/sub"], recursive=True
    )
    assert io.exit_code == 1
    assert b"into itself" in io.stderr
    assert set(files) == {"/d/a.txt", "/d/sub/d/a.txt"}


def _make_primitive(
    files: dict[str, bytes],
    dirs: set[str],
    *,
    read_fails: dict | None = None,
    write_fails: dict | None = None,
    readdir_fails: dict | None = None,
    stat_fails: dict | None = None,
):
    backend_stat, _, _ = _make_backend(files, dirs)
    stat_err = stat_fails or {}

    async def stat(p) -> FileStat:
        if _key(p) in stat_err:
            raise stat_err[_key(p)]
        return await backend_stat(p)

    read_err = read_fails or {}
    write_err = write_fails or {}
    readdir_err = readdir_fails or {}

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
        if _key(p) in readdir_err:
            raise readdir_err[_key(p)]
        base = _key(p) + "/"
        children = {
            base + k[len(base) :].split("/", 1)[0]
            for k in set(files) | dirs
            if k.startswith(base)
        }
        return sorted(children)

    strategy = PrimitiveCopy(
        read=read, write=write, mkdir=mkdir, readdir=readdir
    )
    return stat, strategy


async def _run_primitive(
    files, dirs, paths, *, recursive=False, flags=None, **fail_kw
):
    stat, strategy = _make_primitive(files, dirs, **fail_kw)
    return await cp_generic(
        [_spec(p) for p in paths],
        strategy=strategy,
        stat=stat,
        flags=flags or CpFlags(recursive=recursive),
    )


async def _symbolic_copy_with_stat_failure(
    failure: Exception, links: dict[str, str]
) -> IOResult:
    files = {"/src/a-good": b"", "/src/z-bad": b""}
    dirs = {"/src"}
    stat, strategy = _make_primitive(
        files,
        dirs,
        stat_fails={"/src/z-bad": failure},
    )

    async def dispatch(op, path, **kwargs):
        if op == "mkdir":
            dirs.add(path.virtual)
        elif op == "symlink":
            links[path.virtual] = kwargs["target"]
        else:
            pytest.fail(f"unexpected op: {op}")
        return None, IOResult()

    _, io = await cp_generic(
        [_spec("/src"), _spec("/out")],
        stat=stat,
        strategy=strategy,
        flags=CpFlags(recursive=True, link="symbolic"),
        readdir=strategy.readdir,
        dispatch=dispatch,
    )
    return io


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,message",
    [
        (eacces("/src/z-bad"), "Permission denied"),
        (ValueError("malformed metadata"), "malformed metadata"),
    ],
)
async def test_recursive_symbolic_copy_continues_after_child_stat_failure(
    failure, message
):
    links = {}
    io = await _symbolic_copy_with_stat_failure(failure, links)
    assert io.exit_code == 1
    assert io.stderr == f"cp: cannot stat '/src/z-bad': {message}\n".encode()
    assert links == {"/out/a-good": "/src/a-good"}


@pytest.mark.asyncio
async def test_recursive_symbolic_copy_stops_linking_on_abort():
    links = {}
    with pytest.raises(MirageAbortError):
        await _symbolic_copy_with_stat_failure(MirageAbortError(), links)
    assert links == {}


@pytest.mark.asyncio
async def test_primitive_read_failure_reports_cannot_open():
    files = {"/src/a.txt": b"AAA", "/src/b.txt": b"BBB", "/d/keep": b"K"}
    _, io = await _run_primitive(
        files,
        {"/src", "/d"},
        ["/src/a.txt", "/src/b.txt", "/d"],
        read_fails={"/src/a.txt": PermissionError("/src/a.txt")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot open '/src/a.txt' for reading: Permission denied\n"
    )
    assert "/d/a.txt" not in files
    assert files["/d/b.txt"] == b"BBB"


@pytest.mark.asyncio
async def test_primitive_write_failure_reports_cannot_create():
    files = {"/src/a.txt": b"AAA", "/d/keep": b"K"}
    _, io = await _run_primitive(
        files,
        {"/src", "/d"},
        ["/src/a.txt", "/d"],
        write_fails={"/d/a.txt": enotsup("notion", "write", "/d/a.txt")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create regular file '/d/a.txt': Operation not supported\n"
    )
    assert files["/src/a.txt"] == b"AAA"


async def _no_copy(src: PathSpec, dst: PathSpec) -> None:
    raise enotsup("tidb_filesystem", "copy", dst)


@pytest.mark.asyncio
async def test_a_store_with_no_copy_moves_the_bytes():
    files = {"/src/a.txt": b"AAA"}
    _, strategy = _make_primitive(files, {"/src", "/d"})
    errors: list[str] = []
    copied = await transfer_file(
        PrimitiveCopy(
            read=strategy.read,
            write=strategy.write,
            mkdir=strategy.mkdir,
            readdir=strategy.readdir,
            copy=_no_copy,
        ),
        _spec("/src/a.txt"),
        _spec("/d/a.txt"),
        "cp",
        errors,
    )

    assert copied
    assert errors == []
    assert files["/d/a.txt"] == b"AAA"


async def _never_removed(path: PathSpec) -> None:
    raise AssertionError(f"nothing refused {path.virtual}")


@pytest.mark.asyncio
async def test_a_forced_copy_of_standard_input_writes_as_it_arrives():
    # The source sends its second piece only once the destination took
    # the first: a copy that read standard input to its end before its
    # first write would wait on it for good.
    files: dict[str, bytes] = {}
    _, strategy = _make_primitive(files, {"/d"})
    taken = asyncio.Event()

    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        yield b"one"
        await taken.wait()
        yield b"two"

    async def write(p: PathSpec, data: ByteSource) -> None:
        got = b""
        async for chunk in ensure_stream(data):
            got += chunk
            taken.set()
        files[_key(p)] = got

    errors: list[str] = []
    async with asyncio.timeout(10):
        copied = await transfer_file(
            replace(strategy, read=read, write=write),
            _spec("/dev/stdin"),
            _spec("/d/out"),
            "cp",
            errors,
            _never_removed,
        )

    assert copied
    assert errors == []
    assert files["/d/out"] == b"onetwo"


@pytest.mark.asyncio
async def test_a_forced_copy_gives_its_second_try_what_the_first_took():
    files: dict[str, bytes] = {}
    _, strategy = _make_primitive(files, {"/d"})
    opened: list[str] = []
    tries: list[bytes] = []
    removed: list[str] = []

    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        opened.append(_key(p))
        yield b"one"
        yield b"two"

    async def write(p: PathSpec, data: ByteSource) -> None:
        got = b""
        async for chunk in ensure_stream(data):
            got += chunk
            if not tries:
                tries.append(got)
                raise eacces(p)
        tries.append(got)
        files[_key(p)] = got

    async def remove(p: PathSpec) -> None:
        removed.append(_key(p))

    errors: list[str] = []
    copied = await transfer_file(
        replace(strategy, read=read, write=write),
        _spec("/dev/stdin"),
        _spec("/d/out"),
        "cp",
        errors,
        remove,
    )

    assert copied
    assert errors == []
    assert opened == ["/dev/stdin"], "standard input is read once"
    assert tries == [b"one", b"onetwo"]
    assert removed == ["/d/out"]
    assert files["/d/out"] == b"onetwo"


@pytest.mark.asyncio
async def test_primitive_recursive_read_failure_copies_rest():
    files = {"/src/t/a.txt": b"A", "/src/t/nr.txt": b"NR"}
    dirs = {"/src", "/src/t", "/d"}
    _, io = await _run_primitive(
        files,
        dirs,
        ["/src/t", "/d/t"],
        recursive=True,
        read_fails={"/src/t/nr.txt": PermissionError("/src/t/nr.txt")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot open '/src/t/nr.txt' for reading: Permission denied\n"
    )
    assert files["/d/t/a.txt"] == b"A"
    assert "/d/t/nr.txt" not in files


@pytest.mark.asyncio
async def test_primitive_refused_destination_probe_skips_only_its_tree():
    # A merge stats each destination it may find taken; one the backend
    # refuses is that directory's error, and the next source still copies.
    files = {"/src/t/sub/x": b"X", "/src/u/y": b"Y"}
    dirs = {"/src", "/src/t", "/src/t/sub", "/src/u", "/d", "/d/t"}
    _, io = await _run_primitive(
        files,
        dirs,
        ["/src/t", "/src/u", "/d"],
        recursive=True,
        stat_fails={"/d/t/sub": PermissionError("/d/t/sub")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create directory '/d/t/sub': Permission denied\n"
    )
    assert "/d/t/sub/x" not in files
    assert files["/d/u/y"] == b"Y"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,message",
    [
        (eacces("/dst/a"), "Permission denied"),
        (ValueError("malformed metadata"), "malformed metadata"),
    ],
)
async def test_recursive_no_clobber_reports_stat_error_and_copies_later_sibling(
    failure: Exception, message: str
):
    # POSIX cp step 3(c) continues after a destination open fails. Apply the
    # same per-file rule when -n cannot read the destination's metadata.
    files = {
        "/src/a": b"replacement",
        "/src/b": b"new",
        "/dst/a": b"original",
    }
    _, io = await _run_primitive(
        files,
        {"/src", "/dst"},
        ["/src", "/dst"],
        flags=CpFlags(recursive=True, no_clobber=True, no_target_dir=True),
        stat_fails={"/dst/a": failure},
    )
    assert io.exit_code == 1
    assert files["/dst/a"] == b"original"
    assert files.get("/dst/b") == b"new"
    assert io.stderr == f"cp: cannot stat '/dst/a': {message}\n".encode()


@pytest.mark.asyncio
async def test_destination_overwrite_probe_propagates_abort():
    abort = MirageAbortError()

    async def stat(_path: PathSpec) -> FileStat:
        raise abort

    errors: list[str] = []
    with pytest.raises(MirageAbortError) as raised:
        await overwrite_gate(
            TransferPolicy(cmd_name="cp", no_clobber=True),
            stat,
            _spec("/src"),
            _spec("/dst"),
            errors,
        )
    assert raised.value is abort
    assert errors == []


_OLD = "2020-01-01T00:00:00+00:00"


def _root_readdir(files, dirs):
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
@pytest.mark.parametrize(
    "update,mtimes,kept",
    [
        ("older", {"/a.txt": _OLD, "/b.txt": _OLD}, b"DST"),
        ("older", None, b"SRC"),
        ("none", None, b"DST"),
    ],
)
async def test_update_skips_only_a_destination_it_can_prove_fresh(
    update, mtimes, kept
):
    # Freshness cannot be proven without mtimes: the copy proceeds.
    files = {"/a.txt": b"SRC", "/b.txt": b"DST"}
    _, io = await _run(
        files,
        set(),
        ["/a.txt", "/b.txt"],
        mtimes=mtimes,
        flags=CpFlags(update=update),
    )
    assert (io.exit_code, io.stderr) == (0, None)
    assert files["/b.txt"] == kept


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before,backups",
    [
        ({}, {}),
        (
            {"/b.txt": b"DST", "/b.txt.~3~": b"V3"},
            {"/b.txt.~3~": b"V3", "/b.txt.~4~": b"DST"},
        ),
    ],
)
async def test_backup_existing_follows_the_numbered_versions(before, backups):
    files = {"/a.txt": b"SRC", **before}
    await _run(
        files,
        set(),
        ["/a.txt", "/b.txt"],
        readdir=_root_readdir(files, set()),
        flags=CpFlags(backup="existing"),
    )
    assert files == {"/a.txt": b"SRC", "/b.txt": b"SRC", **backups}


@pytest.mark.asyncio
async def test_recursive_merge_backs_up_per_entry():
    files = {"/src/f.txt": b"SRC", "/d/src/f.txt": b"DST"}
    dirs = {"/src", "/d", "/d/src"}
    out, _ = await _run_primitive(
        files,
        dirs,
        ["/src", "/d"],
        recursive=True,
        flags=CpFlags(recursive=True, verbose=True, backup="simple"),
    )
    assert files["/d/src/f.txt~"] == b"DST"
    assert files["/d/src/f.txt"] == b"SRC"


@pytest.mark.asyncio
async def test_target_dir_not_a_directory():
    files = {"/a.txt": b"AAA", "/f.txt": b"F"}
    _, io = await _run(
        files,
        set(),
        ["/a.txt"],
        flags=CpFlags(target_dir=PathSpec.from_str_path("/f.txt")),
    )
    assert io.exit_code == 1
    assert io.stderr == b"cp: target directory '/f.txt': Not a directory\n"


@pytest.mark.asyncio
async def test_overwrite_nondir_with_dir_refused():
    files = {"/f.txt": b"F", "/d/x.txt": b"X"}
    _, io = await _run(files, {"/d"}, ["/d", "/f.txt"], recursive=True)
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot overwrite non-directory '/f.txt' with directory '/d'\n"
    )


@pytest.mark.asyncio
async def test_missing_operands_raise_usage_errors():
    from mirage.commands.errors import UsageError

    with pytest.raises(UsageError) as exc:
        await _run({}, set(), [])
    assert "cp: missing file operand" in str(exc.value)
    with pytest.raises(UsageError) as exc:
        await _run({"/a.txt": b"A"}, set(), ["/a.txt"])
    assert "missing destination file operand after '/a.txt'" in str(exc.value)


def test_parse_cp_flags_conflicts_and_grammar():
    def view(bag):
        return FlagView(bag, spec=SPECS["cp"])

    with pytest.raises(UsageError) as exc:
        parse_flags(view({"backup": True, "update": "none-fail"}))
    assert "mutually exclusive" in str(exc.value)
    assert parse_flags(view({})).update is None
    assert parse_flags(view({"backup": "t"})).backup == "numbered"
    assert parse_flags(view({"backup": "nil"})).backup == "existing"


def _typed_backend(files: dict[str, bytes], dirs: set[str]):
    """Backend whose ``find`` honors ``type`` and whose ``mkdir`` records."""
    stat, copy, _ = _make_backend(files, dirs)

    async def find(p, type=None, unreadable=None) -> list[str]:
        base = _key(p) + "/"
        if type == "d":
            return sorted(k for k in dirs if k.startswith(base))
        return sorted(k for k in files if k.startswith(base))

    async def mkdir(p) -> None:
        dirs.add(_key(p))

    return stat, copy, find, mkdir


@pytest.mark.asyncio
async def test_a_folder_the_walk_may_not_open_is_named_and_the_rest_copies():
    # GNU (coreutils 9.7): `cp: cannot access 'src/locked': Permission
    # denied`, dst/locked is made, every other entry copies, exit 1.
    files = {"/t/locked/x.txt": b"x", "/t/open/y.txt": b"y", "/t/z.txt": b"z"}
    dirs = {"/t", "/t/locked", "/t/open"}
    stat, copy, _, mkdir = _typed_backend(files, dirs)

    async def find(p, type=None, unreadable=None) -> list[str]:
        unreadable.append("/t/locked")
        base = _key(p) + "/"
        pool = dirs if type == "d" else files
        return sorted(
            k
            for k in pool
            if k.startswith(base) and not k.startswith("/t/locked/")
        )

    _, io = await cp_generic(
        [_spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(copy=copy, find=find, mkdir=mkdir),
        stat=stat,
        flags=CpFlags(recursive=True),
    )
    assert io.exit_code == 1
    assert (io.stderr or b"").decode() == (
        "cp: cannot access '/t/locked': Permission denied\n"
    )
    assert {"/c", "/c/locked", "/c/open"} <= dirs
    assert set(files) >= {"/c/open/y.txt", "/c/z.txt"}
    assert "/c/locked/x.txt" not in files


@pytest.mark.asyncio
async def test_recursive_empty_tree_still_creates_destination():
    files: dict[str, bytes] = {}
    dirs = {"/t", "/t/a", "/t/a/b"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)
    _, io = await cp_generic(
        [_spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(copy=copy, find=find, mkdir=mkdir),
        stat=stat,
        flags=CpFlags(recursive=True, backup="simple"),
    )
    assert io.exit_code == 0
    assert {"/c", "/c/a", "/c/a/b"} <= dirs


@pytest.mark.asyncio
async def test_no_op_policy_modes_keep_the_native_dir_copy():
    # --update=all and --backup=none decide nothing per entry, so the fast
    # whole-tree dir_copy must still be used.
    for flags in (
        CpFlags(recursive=True, update="all"),
        CpFlags(recursive=True, backup="none"),
    ):
        files = {"/t/f.txt": b"F"}
        dirs = {"/t", "/t/empt"}
        stat, copy, find, mkdir = _typed_backend(files, dirs)
        used = {"dir_copy": False}

        async def dir_copy(src, dst) -> None:
            used["dir_copy"] = True
            dirs.add(_key(dst))

        _, io = await cp_generic(
            [_spec(p) for p in ["/t", "/c"]],
            strategy=NativeCopy(
                copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
            ),
            stat=stat,
            flags=flags,
        )
        assert io.exit_code == 0
        assert used["dir_copy"], flags


@pytest.mark.parametrize("umask, whole", [(0o022, True), (0o077, False)])
@pytest.mark.asyncio
async def test_a_set_umask_copies_a_tree_entry_by_entry(umask, whole):
    # A store's one-call tree copy makes each copy under its own umask, so
    # a session umask other than the default sends the copy entry by entry,
    # where each new copy takes its mode under the session's.
    files = {"/t/f.txt": b"F"}
    dirs = {"/t", "/t/empt"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)
    used = {"dir_copy": False}

    async def dir_copy(src, dst) -> None:
        used["dir_copy"] = True
        dirs.add(_key(dst))

    async def dispatch(op, path, **kwargs):
        return None, IOResult()

    _, io = await cp_generic(
        [_spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True),
        dispatch=dispatch,
        umask=umask,
    )
    assert io.exit_code == 0
    assert used["dir_copy"] is whole
    assert "/c" in dirs


@pytest.mark.parametrize("refuse", [walk_declined, enotsup])
@pytest.mark.asyncio
async def test_a_declined_dir_copy_copies_entry_by_entry(refuse):
    # The dispatcher may turn a one-call tree copy down (a link below the
    # destination), and a backend may be unable to make it in one call (an
    # SSH server that runs no commands); the copy then goes per entry,
    # directories included.
    files = {"/t/f.txt": b"F"}
    dirs = {"/t", "/t/empt"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)

    async def dir_copy(src, dst) -> None:
        raise refuse("ram", "dir_copy", dst)

    _, io = await cp_generic(
        [_spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True, verbose=True),
    )
    assert io.exit_code == 0
    assert files["/c/f.txt"] == b"F"
    assert {"/c", "/c/empt"} <= dirs


@pytest.mark.asyncio
async def test_a_refused_dir_copy_names_the_tree_and_goes_on():
    # A tree the backend copied in part is not copied again entry by
    # entry: its refusal is the operand's, and later sources still go.
    files = {"/t/f.txt": b"F", "/u/g.txt": b"G"}
    dirs = {"/t", "/u", "/c"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)

    async def dir_copy(src, dst) -> None:
        if _key(dst) == "/c/t":
            raise eacces(dst)
        dirs.add(_key(dst))

    _, io = await cp_generic(
        [_spec(p) for p in ["/t", "/u", "/c"]],
        strategy=NativeCopy(
            copy=copy, find=find, dir_copy=dir_copy, mkdir=mkdir
        ),
        stat=stat,
        flags=CpFlags(recursive=True),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create directory '/c/t': Permission denied\n"
    )
    assert "/c/u" in dirs
    assert "/c/t/f.txt" not in files


@pytest.mark.asyncio
async def test_a_refused_entry_copy_names_the_entry_and_goes_on():
    files = {"/t/a.txt": b"A", "/t/b.txt": b"B"}
    dirs = {"/t"}
    stat, copy, find, mkdir = _typed_backend(files, dirs)

    async def refusing_copy(src, dst) -> None:
        if _key(dst) == "/c/a.txt":
            raise eacces(dst)
        await copy(src, dst)

    _, io = await cp_generic(
        [_spec(p) for p in ["/t", "/c"]],
        strategy=NativeCopy(copy=refusing_copy, find=find, mkdir=mkdir),
        stat=stat,
        flags=CpFlags(recursive=True, backup="simple"),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create regular file '/c/a.txt': Permission denied\n"
    )
    assert files["/c/b.txt"] == b"B"


@pytest.mark.asyncio
async def test_backup_version_scan_failure_aborts_the_overwrite():
    # Reading a failed listing as "no numbered backups" would pick .~1~ and
    # overwrite backup history, so the transfer must abort instead.
    files = {"/a.txt": b"NEW", "/b.txt": b"OLD"}

    async def failing_readdir(p) -> list[str]:
        raise enotsup("ram", "readdir", p)

    _, io = await _run(
        files,
        set(),
        ["/a.txt", "/b.txt"],
        readdir=failing_readdir,
        flags=CpFlags(backup="numbered"),
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot backup '/b.txt': Operation not supported\n"
    )
    assert files["/b.txt"] == b"OLD"


# Both of cp's argument clauses name the refused word through gnulib's
# quote(), so a byte outside 0x20-0x7e comes back escaped rather than
# interpolated raw. Rows measured against GNU coreutils 9.4 under
# `LC_ALL=C` with a raw `bytes` argv (`cp --update=<w>`,
# `cp --backup=<w>`). Mirrored in cp.test.ts.
QUOTED_WORDS = [
    ("xé", r"x\303\251"),
    ("x\r", r"x\r"),
    ("x\x01", r"x\001"),
    ("x\x7f", r"x\177"),
    ("x'", r"x\'"),
    ("x\\", r"x\\"),
]


@pytest.mark.parametrize(
    "flag,clause", [("update", "--update"), ("backup", "backup type")]
)
@pytest.mark.parametrize("value,escaped", QUOTED_WORDS)
def test_argument_clause_quotes_the_word(flag, clause, value, escaped):
    with pytest.raises(UsageError) as exc:
        parse_flags(FlagView({flag: value}, spec=SPECS["cp"]))
    assert str(exc.value).startswith(
        f"cp: invalid argument '{escaped}' for '{clause}'\n"
    )
    assert exc.value.exit_code == 1


# Measured against GNU coreutils 9.7 on debian:stable-slim, LC_ALL=C.
@pytest.mark.parametrize(
    "command,value,mode",
    [
        ("cp", "older", "older"),
        ("cp", "a", "all"),
        ("cp", "o", "older"),
        ("cp", "old", "older"),
        ("mv", "all", "all"),
        ("mv", "older", "older"),
        ("mv", "a", "all"),
        ("mv", "al", "all"),
        ("mv", "o", "older"),
        ("mv", "old", "older"),
        ("mv", "none-", "none-fail"),
    ],
)
def test_update_accepts_a_mode_or_an_unambiguous_prefix(command, value, mode):
    assert (
        update_mode(command, FlagView({"update": value}, spec=SPECS[command]))
        == mode
    )


# `n` is a prefix of `none` and of `none-fail`, which are two values, so
# 9.7 refuses it rather than reading it as `none`.
@pytest.mark.parametrize("command", ["cp", "mv"])
@pytest.mark.parametrize("value", ["n", "no", "non"])
def test_update_refuses_a_prefix_spanning_two_values(command, value):
    with pytest.raises(UsageError) as exc:
        update_mode(command, FlagView({"update": value}, spec=SPECS[command]))
    assert str(exc.value).startswith(
        f"{command}: ambiguous argument '{value}' for '--update'\n"
    )
    assert exc.value.exit_code == 1


def _slashed(path: str) -> PathSpec:
    # The operand as the shell classifies `path/`: a normalized virtual
    # path with the typed spelling, slash included, kept in raw_path.
    return PathSpec(
        virtual=path,
        directory=path.rsplit("/", 1)[0] or "/",
        vfs_path=path.strip("/"),
        raw_path=path + "/",
    )


@pytest.mark.asyncio
async def test_many_sources_to_a_slashed_file_report_not_a_directory():
    # GNU 9.7: `cp a b reg/` is `target 'reg/': Not a directory`, the
    # destination probe's verdict, where only a genuinely absent target
    # is `No such file or directory`.
    files = {"/a.txt": b"AAA", "/b.txt": b"BBB", "/reg": b"R"}
    stat, copy, find = _make_backend(files, set())
    with pytest.raises(NotADirectoryError, match="target '/reg/'"):
        await cp_generic(
            [_spec("/a.txt"), _spec("/b.txt"), _slashed("/reg")],
            strategy=NativeCopy(copy=copy, find=find),
            stat=stat,
            flags=CpFlags(),
        )
    with pytest.raises(FileNotFoundError, match="target '/missing/'"):
        await cp_generic(
            [_spec("/a.txt"), _spec("/b.txt"), _slashed("/missing")],
            strategy=NativeCopy(copy=copy, find=find),
            stat=stat,
            flags=CpFlags(),
        )
    assert files == {"/a.txt": b"AAA", "/b.txt": b"BBB", "/reg": b"R"}


def _cp_flags(*argv: str) -> CpFlags:
    spec = SPECS["cp"]
    words = [*argv, "/data/a", "/data/b"]
    return parse_flags(
        FlagView(
            parse_to_kwargs(parse_command(spec, words, "/", "cp")), spec=spec
        )
    )


@pytest.mark.parametrize(
    "argv,deref",
    [
        (["-R"], CopyDeref.NEVER),
        (["-a"], CopyDeref.NEVER),
        (["-d"], CopyDeref.NEVER),
        (["-L", "-P"], CopyDeref.NEVER),
        (["-P", "-L"], CopyDeref.ALWAYS),
        (["-a", "-L"], CopyDeref.ALWAYS),
    ],
)
def test_the_last_link_option_wins_and_recursion_defaults_to_never(
    argv, deref
):
    # cp.c: -L, -P, -H, -d and -a each set the dereference policy, so the
    # last one wins; with none, a recursive copy copies links as links and
    # any other copy follows them.
    assert _cp_flags(*argv).dereference is deref


@pytest.mark.asyncio
async def test_a_link_reached_through_a_linked_directory_copies_as_a_link():
    # The table keys a link by its resolved directory, so `dl/al` stands
    # at `dir/al`; coreutils 9.7 copies the link itself.
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "cd /data && mkdir dir w && printf 'x\\n' > a.txt && "
        "ln -s ../a.txt dir/al && ln -s dir dl"
    )
    r = await ws.shell("cd /data && cp -P dl/al w/x && ls -F w")
    assert (r.exit_code, await r.materialize_stdout()) == (0, b"x@\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "after"),
    [("s/.", b"xsub\n"), ("s/sub", b"xf\nb\n")],
)
async def test_backup_moves_a_linked_destination_aside(source, after):
    # The router followed `dst` to `f`; GNU moves the link itself aside
    # (a dot source removes it) and leaves `f` alone (coreutils 9.7).
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "cd /data && mkdir -p s/sub && printf b > s/sub/b && "
        "printf x > f && ln -s f dst"
    )
    r = await ws.shell(f"cd /data && cp -rb {source} dst")
    assert (r.exit_code, await r.materialize_stderr()) == (0, b"")
    shown = "readlink dst~ && ls dst" if source == "s/sub" else "ls dst"
    rest = await ws.shell(f"cd /data && cat f && test ! -L dst && {shown}")
    assert await rest.materialize_stdout() == after


@pytest.mark.asyncio
async def test_backup_onto_a_link_keeps_the_source_mode(tmp_path):
    # The link's name is on the mount the copy runs on, so the mount's own
    # copy writes it and keeps the mode GNU gives a new file.
    ws = Workspace(
        {"/d": (DiskVFS(root=str(tmp_path)), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "printf x > /d/src && chmod 755 /d/src && printf o > /d/f && "
        "ln -s f /d/link"
    )
    r = await ws.shell("cp -b /d/src /d/link && readlink /d/link~")
    assert (r.exit_code, r.stdout) == (0, b"f\n")
    assert (tmp_path / "link").stat().st_mode & 0o777 == 0o755


@pytest.mark.asyncio
@pytest.mark.parametrize("native", [False, True])
@pytest.mark.parametrize("failure", ["read", "write", "partial-write"])
@pytest.mark.parametrize("referent", ["/safe", "/missing", "/dst~"])
async def test_failed_backup_restores_existing_link(native, failure, referent):
    files = {"/src": b"new", "/dst": b"old", "/safe": b"safe"}
    links = {"/dst~": referent}
    stat, _, find = _make_backend(files, set())

    async def read(path):
        if failure == "read" and path.virtual == "/dst":
            raise PermissionError("denied")
        yield files[path.virtual]

    async def write(path, data):
        if path.virtual == "/dst~":
            if failure == "partial-write":
                files[path.virtual] = b"partial"
            raise PermissionError("denied")
        files[path.virtual] = await materialize(data)

    async def copy(src, dst):
        await write(dst, read(src))

    async def dispatch(op, path, **kwargs):
        if op == "unlink":
            if path.virtual in links:
                del links[path.virtual]
            else:
                del files[path.virtual]
        elif op == "symlink":
            assert path.virtual not in files
            links[path.virtual] = kwargs["target"]
        else:
            raise AssertionError(op)
        return None, IOResult()

    async def readdir(path):
        return [p for p in (*files, *links) if p.startswith(path.virtual)]

    async def exists(path):
        return path in files

    async def target_stat(path):
        return await stat(_spec(links[path]))

    view = LinkView(
        stat_at=lambda path: (
            FileStat(
                name=path,
                type=FileType.SYMLINK,
                extra={LINK_TARGET_KEY: links[path]},
            )
            if path in links
            else None
        ),
        subtree=lambda path: [],
        resolve=lambda path: links.get(path, path),
        exists=exists,
        target_stat=target_stat,
    )
    primitive = PrimitiveCopy(
        read=read, write=write, mkdir=readdir, readdir=readdir
    )
    strategy = NativeCopy(copy=copy, find=find) if native else primitive
    _, io = await cp_generic(
        [_spec("/src"), _spec("/dst")],
        stat=stat,
        strategy=strategy,
        flags=CpFlags(backup="simple"),
        copies=TransferLinks(view, dispatch, "/", primitive, stat),
    )
    assert io.exit_code == 1
    assert io.stderr == b"cp: cannot backup '/dst': Permission denied\n"
    assert links == {"/dst~": referent}
    assert files == {"/src": b"new", "/dst": b"old", "/safe": b"safe"}


@pytest.mark.asyncio
async def test_recursive_copy_omits_hidden_links():
    ws = Workspace(
        {
            "/data": (RAMVFS(), MountMode.WRITE),
            "/other": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "mkdir -p /data/src/sec && echo visible > /data/src/a && "
        "ln -s a /data/src/public && ln -s /private/key /data/src/secret && "
        "ln -s /private/nested /data/src/sec/link"
    )
    ws.create_session(
        "agent",
        profile={"paths": {"hide": ["/data/src/secret", "/data/src/sec"]}},
    )
    result = await ws.shell("cp -rL /data/src /other/copy", session_id="agent")
    assert result.exit_code == 0
    assert await result.materialize_stderr() == b""
    copied = await ws.shell("ls -A /other/copy && cat /other/copy/public")
    assert await copied.materialize_stdout() == b"a\npublic\nvisible\n"
    assert not ws.namespace.is_link("/other/copy/secret")
    assert not ws.namespace.is_link("/other/copy/sec/link")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "why", [FsCondition.EACCES, FsCondition.EPERM, FsCondition.EROFS]
)
async def test_a_refused_probe_reads_as_permission_denied(why):
    # A probe refused in any way is GNU's Permission denied on the operand,
    # at the operand or above it. Mirrors cp.test.ts.
    async def refused(path: PathSpec) -> FileStat:
        raise fs_error(path, why)

    async def above(path: PathSpec) -> FileStat:
        if path.virtual == "/d/x":
            raise enoent(path)
        raise fs_error(path, why)

    assert (
        await target_dir_error("cp", refused, _spec("/d"))
        == "cp: target directory '/d': Permission denied"
    )
    for stat in (refused, above):
        assert await dest_kind(stat, _spec("/d/x")) == (
            False,
            False,
            FsCondition.EACCES,
        )
        assert await source_kind(stat, _spec("/d/x")) == (
            None,
            FsCondition.EACCES,
        )


@pytest.mark.parametrize(
    "argv,keep",
    [
        (["-p"], {"mode", "ownership", "timestamps"}),
        (["--preserve"], {"mode", "ownership", "timestamps"}),
        (["--preserve=mode,time"], {"mode", "timestamps"}),
        (["-p", "--no-preserve=mode"], {"ownership", "timestamps"}),
        (["--no-preserve=mode", "-p"], {"mode", "ownership", "timestamps"}),
        (["--preserve=context", "--no-preserve=context"], set()),
    ],
)
def test_preserve_options_read_in_the_order_typed(argv, keep):
    assert _cp_flags(*argv).preserve == frozenset(keep)


@pytest.mark.parametrize(
    "argv,message",
    [
        (
            ["--preserve=context"],
            "cp: cannot preserve security context without an SELinux-enabled"
            " kernel",
        ),
        (["-l", "-s"], "cp: cannot make both hard and symbolic links\n"),
    ],
)
def test_options_cp_cannot_honour_are_refused(argv, message):
    # Pinned on debian:stable-slim, which has no SELinux.
    with pytest.raises(UsageError) as exc:
        _cp_flags(*argv)
    assert str(exc.value).startswith(message)
    assert exc.value.exit_code == 1


_CP_SETUP = (
    "cd /d && printf abc > f && chmod 640 f && touch -d '2020-01-02 03:04:05'"
    " f && mkdir -p a/b dest && printf x > a/b/f; "
)


# Each line pinned on debian:stable-slim (coreutils 9.7). Mirrored in
# cp.test.ts.
@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["ram", "disk"])
@pytest.mark.parametrize(
    "line,out,err,code",
    [
        (
            "cp --parents a/b/f dest; find dest | sort",
            "dest\ndest/a\ndest/a/b\ndest/a/b/f\n",
            "",
            0,
        ),
        (
            "cp --parents a/b/f g",
            "",
            "cp: with --parents, the destination must be a directory\n"
            "Try 'cp --help' for more information.\n",
            1,
        ),
        ("cp -s f g; readlink g", "f\n", "", 0),
        (
            "cp -s f a/g",
            "",
            "cp: a/g: can make relative symbolic links only in current"
            " directory\n",
            1,
        ),
        (
            "ln -s t lnk; printf T > t; cp --remove-destination f lnk;"
            " test ! -L lnk && cat t lnk",
            "Tabc",
            "",
            0,
        ),
        (
            "printf zz > g; cp --attributes-only f g; cat g; stat -c '%s' g",
            "zz2\n",
            "",
            0,
        ),
        ("cp --attributes-only f h; stat -c '%s %a' h", "0 640\n", "", 0),
        (
            "printf zz > g; cp --attributes-only -b f g; cat g~; echo; cat g",
            "zz\n",
            "",
            0,
        ),
        ("cp -l f h; cat h", "abc", "", 0),
        (
            "ln -s f l; cp --remove-destination f l; test ! -L l && cat l",
            "abc",
            "",
            0,
        ),
        (
            "ln -s f l; cp -b f l; echo rc=$?; test -L l~ && cat l",
            "rc=0\nabc",
            "",
            0,
        ),
    ],
)
async def test_cp_link_parent_and_attribute_options(
    tmp_path, backend, line, out, err, code
):
    vfs = RAMVFS() if backend == "ram" else DiskVFS(root=str(tmp_path))
    ws = Workspace({"/d": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(_CP_SETUP + line)
        assert (await result.materialize_stdout()).decode() == out
        assert (await result.materialize_stderr()).decode() == err
        assert result.exit_code == code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["ram", "disk"])
async def test_cp_p_keeps_the_mode_and_times(tmp_path, backend):
    vfs = RAMVFS() if backend == "ram" else DiskVFS(root=str(tmp_path))
    ws = Workspace({"/d": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(_CP_SETUP + "cp -p f g; stat -c '%a %Y' f g")
        source, copy = (
            (await result.materialize_stdout()).decode().split("\n")[:2]
        )
        assert source == copy
        assert source.startswith("640 ")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["ram", "disk"])
@pytest.mark.parametrize(
    "line, out",
    [
        ("chmod 750 f; cp f g; stat -c '%a' g", "750\n"),
        ("chmod 4777 f; cp f g; stat -c '%a' g", "755\n"),
        ("chmod 750 f; umask 077; cp f g; stat -c '%a' g", "700\n"),
        (
            "printf x > g; chmod 600 g; chmod 755 f; cp f g; stat -c '%a' g",
            "600\n",
        ),
        (
            "mkdir -m 700 s; mkdir -m 750 s/t; cp -r s u; stat -c '%a' u u/t",
            "700\n750\n",
        ),
        (
            "mkdir -m 777 s u; mkdir -m 700 u/s; cp -r s u; stat -c '%a' u/s",
            "700\n",
        ),
        (
            "chmod 750 f; cp --attributes-only f h; stat -c '%a %s' h",
            "750 0\n",
        ),
    ],
)
async def test_cp_makes_a_new_copy_with_the_source_mode_under_the_umask(
    tmp_path, backend, line, out
):
    vfs = RAMVFS() if backend == "ram" else DiskVFS(root=str(tmp_path))
    ws = Workspace({"/d": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(_CP_SETUP + line)
        assert (await result.materialize_stdout()).decode() == out
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "cp -n /db/src/file /db/dst/file",
        "cp --update=none /db/src/file /db/dst/file",
        "cp --update=none-fail /db/src/file /db/dst/file",
        "cp -u /db/src/file /db/dst/file",
        "cp -i /db/src/file /db/dst/file",
        "cp -rnT /db/src /db/dst",
        "mv -n /db/src/file /db/dst/file",
    ],
)
async def test_unreadable_destination_mtime_preserves_both_files(
    tmp_path, command
):
    db = tmp_path / "fs.db"
    ws = Workspace({"/db": SqlVFS(str(db))}, mode=MountMode.WRITE)
    try:
        setup = await ws.shell(
            "mkdir /db/src /db/dst && printf new > /db/src/file "
            "&& printf old > /db/dst/file"
        )
        assert setup.exit_code == 0
    finally:
        await ws.close()

    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "UPDATE fs_inode SET mtime = 300000000000 WHERE ino = ("
            "SELECT file.ino FROM fs_dentry file JOIN fs_dentry dir "
            "ON dir.ino = file.parent_ino "
            "WHERE dir.name = 'dst' AND file.name = 'file')"
        )
    ws = Workspace({"/db": SqlVFS(str(db))}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(command, stdin=b"n\n")
        assert result.exit_code == 1
        assert b"out of range" in await result.materialize_stderr()
        assert await ws.vfs.read("/db/src/file") == b"new"
        assert await ws.vfs.read("/db/dst/file") == b"old"
    finally:
        await ws.close()


def test_cp_basic(env):
    env.create_file("src.txt", b"hello")
    env.run("cp /data/src.txt /data/dst.txt")
    assert env.run("cat /data/dst.txt") == "hello"


def test_cp_a(env):
    env.create_file("src/a.txt", b"aaa")
    env.run("cp -a /data/src/ /data/dst/")
    assert env.run("cat /data/dst/a.txt") == "aaa"


def test_cp_n(env):
    env.create_file("src.txt", b"new")
    env.create_file("dst.txt", b"old")
    env.run("cp -n /data/src.txt /data/dst.txt")
    assert env.run("cat /data/dst.txt") == "old"


def test_cp_v(env):
    env.create_file("src.txt", b"hello")
    result = env.run("cp -v /data/src.txt /data/dst.txt")
    assert "src.txt" in result and "->" in result and "dst.txt" in result


def test_cp_f(env):
    env.create_file("src.txt", b"hello")
    env.create_file("dst.txt", b"old")
    env.run("cp -f /data/src.txt /data/dst.txt")
    assert env.run("cat /data/dst.txt") == "hello"


def test_cp_r(env):
    env.create_file("src/a.txt", b"hello")
    env.run("cp -r /data/src /data/dst")
    result = env.run("cat /data/dst/a.txt")
    assert "hello" in result


def test_cp_R(env):
    env.create_file("src/a.txt", b"hello")
    env.run("cp -R /data/src /data/dst2")
    result = env.run("cat /data/dst2/a.txt")
    assert "hello" in result


GNU_CP = [
    (
        "printf a > f; cp -v f g; cat g",
        "'f' -> 'g'\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -n f g; cat g",
        "b",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -i f g < /dev/null; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --backup f g; cat g g~",
        "ab",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -b -S .orig f g; cat g.orig",
        "b",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp --backup=numbered f g; "
        "cp --backup=numbered f g; "
        "ls",
        "f\ng\ng.~1~\ng.~2~\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; cp -r d d2; ls -R d2",
        "d2:\ne\n\nd2/e:\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; cp -rv d d2",
        "'d' -> 'd2'\n'd/e' -> 'd2/e'\n'd/e/f' -> 'd2/e/f'\n",
        "",
        0,
    ),
    (
        "mkdir d; cp d d2",
        "",
        "cp: -r not specified; omitting directory 'd'\n",
        1,
    ),
    (
        "printf a > f; cp f nope/g",
        "",
        "cp: cannot create regular file 'nope/g': No such file or directory\n",
        1,
    ),
    (
        "printf a > f; mkdir t; cp -t t f; ls t",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir t; cp -T f t",
        "",
        "cp: cannot overwrite directory 't' with non-directory 'f'\n",
        1,
    ),
    (
        "mkdir -p a/b; "
        "printf a > a/b/f; "
        "mkdir t; "
        "cp --parents a/b/f t; "
        "ls -R t",
        "t:\na\n\nt/a:\nb\n\nt/a/b:\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; cp f f",
        "",
        "cp: 'f' and 'f' are the same file\n",
        1,
    ),
    (
        "printf a > f; ln -s f l; cp -P l l2; ls -l l2 | cut -c1",
        "l\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp l l2; ls -l l2 | cut -c1",
        "-\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -d l l2; readlink l2",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -s f s; readlink s",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; chmod 600 f; cp -p f g; ls -l g | cut -c1-10",
        "-rw-------\n",
        "",
        0,
    ),
    (
        "printf a > f; chmod 600 f; cp f g; ls -l g | cut -c1-10",
        "-rw-------\n",
        "",
        0,
    ),
    (
        "cp",
        "",
        "cp: missing file operand\nTry 'cp --help' for more information.\n",
        1,
    ),
    (
        "printf a > f; cp f",
        "",
        "cp: missing destination file operand after 'f'\n"
        "Try 'cp --help' for more information.\n",
        1,
    ),
    (
        "printf a > f; printf b > g; cp f g h",
        "",
        "cp: target 'h': No such file or directory\n",
        1,
    ),
    (
        "mkdir d; printf a > f; cp -r f d d; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy a directory, 'd', into itself, 'd/d'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -u f g; cat g",
        "b",
        "",
        0,
    ),
    (
        "printf new > f; touch -d 2000-01-01 g; cp -u f g; cat g",
        "new",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; cp -a d d2; ls d2/e",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --attributes-only f g; wc -c < g",
        "0\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -rT d e; ls -d e",
        "e\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --remove-destination f g; cat g",
        "a",
        "",
        0,
    ),
    (
        "printf a > f; cp -f f g; cat g",
        "a",
        "",
        0,
    ),
    (
        "mkdir d; printf a > f; cp f d/f; cp d/f d; echo rc=$?",
        "rc=1\n",
        "cp: 'd/f' and 'd/f' are the same file\n",
        0,
    ),
    (
        "mkdir d; printf a > f; cp f f d; echo rc=$?; ls d",
        "rc=0\nf\n",
        "cp: warning: source file 'f' specified more than once\n",
        0,
    ),
    (
        "mkdir a b t; "
        "printf 1 > a/x; "
        "printf 2 > b/x; "
        "cp a/x b/x t; "
        "echo rc=$?; "
        "cat t/x",
        "rc=1\n1",
        "cp: will not overwrite just-created 't/x' with 'b/x'\n",
        0,
    ),
    (
        "mkdir -p t/d; printf a > d; cp d t; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 't/d' with non-directory 'd'\n",
        0,
    ),
    (
        "mkdir d t; touch t/d; cp -r d t; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 't/d' with directory 'd'\n",
        0,
    ),
    (
        "mkdir -p d/sub; cp -r d d/sub; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy a directory, 'd', into itself, 'd/sub/d'\n",
        0,
    ),
    (
        "printf a > f; cp -l f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -s f d/s; echo rc=$?",
        "rc=1\n",
        "cp: d/s: can make relative symbolic links only in current directory\n",
        0,
    ),
    (
        "printf a > f; echo y | cp -i f g; cat g",
        "a",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; echo y | cp -i f g; cat g",
        "a",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; echo n | cp -i f g; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "ln -s e/f d/l; "
        "cp -a d d2; "
        "readlink d2/l",
        "e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "ln -s e/f d/l; "
        "cp -rL d d2; "
        "ls -l d2/l | cut -c1; "
        "cat d2/l",
        "-\na",
        "",
        0,
    ),
    (
        "mkdir -p d; printf a > d/f; ln -s d ld; cp -rH ld x; ls x",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf c > g~; "
        "cp --backup=existing f g; "
        "ls",
        "f\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf c > g.~1~; "
        "cp --backup=existing f g; "
        "ls",
        "f\ng\ng.~1~\ng.~2~\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --backup=simple f g; ls",
        "f\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --backup=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for 'backup type'\n"
        "Valid arguments are:\n"
        "  - 'none', 'off'\n"
        "  - 'simple', 'never'\n"
        "  - 'existing', 'nil'\n"
        "  - 'numbered', 't'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rv d d2; cp -rnv d d2; echo rc=$?",
        "'d' -> 'd2'\n"
        "'d/f' -> 'd2/f'\n"
        "'d' -> 'd2/d'\n"
        "'d/f' -> 'd2/d/f'\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; cp -r d/ d3; ls d3",
        "e\n",
        "",
        0,
    ),
    (
        "printf a > f; cp f d/; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'd/': Not a directory\n",
        0,
    ),
    (
        "mkdir d; printf a > f; cp f d/; ls d",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -t nope f; echo rc=$?",
        "rc=1\n",
        "cp: target directory 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; cp --no-target-directory f d/; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'd/': Not a directory\n",
        0,
    ),
    (
        "mkdir d; touch d/f; cp -r d/. e; ls e",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -L l m; ls -l m | cut -c1",
        "-\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope dl; cp dl x; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'dl': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; ln -s nope dl; cp -P dl x; readlink x",
        "nope\n",
        "",
        0,
    ),
    (
        "mkdir s; ln -s s ls; cp -r ls t; ls -l t | cut -c1",
        "l\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -v f f.bak f.bak2; echo rc=$?",
        "rc=1\n",
        "cp: target 'f.bak2': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; cp --debug f g",
        "'f' -> 'g'\n"
        "copy offload: yes, reflink: unsupported, sparse detection: no\n",
        "",
        0,
    ),
    (
        "printf '' > f; cp --debug f g",
        "'f' -> 'g'\n"
        "copy offload: unknown, reflink: unsupported, sparse detection: no\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --debug -l f g; echo rc=$?",
        "'f' -> 'g'\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp --remove-destination f d; echo rc=$?; ls d",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir -p g; cp --remove-destination f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp f g; echo rc=$?; ls",
        "rc=1\nf\ng\n",
        "cp: not writing through dangling symlink 'g'\n",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -v f g; echo rc=$?",
        "'f' -> 'g'\nrc=1\n",
        "cp: not writing through dangling symlink 'g'\n",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -f f g; echo rc=$?; readlink g",
        "rc=1\nnope\n",
        "cp: not writing through dangling symlink 'g'\n",
        0,
    ),
    (
        "printf a > f; "
        "ln -s nope g; "
        "cp --remove-destination f g; "
        "echo rc=$?; "
        "cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; ln -s nope g; cp -r d g; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 'g' with directory 'd'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -bf f f; echo rc=$?; ls",
        "rc=0\nf\nf~\ng\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --backup f f; echo rc=$?; ls",
        "rc=1\nf\n",
        "cp: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; cp -b f ./f; echo rc=$?; ls",
        "rc=1\nf\n",
        "cp: 'f' and './f' are the same file\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -r d e; cp -rb d e; echo rc=$?; ls e",
        "rc=0\nd\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > e/d; "
        "cp -r d e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 'e/d' with directory 'd'\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; mkdir -p e/d; cp -rb d e; echo rc=$?; ls e",
        "rc=0\nd\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir -p e/f; cp -b f e; echo rc=$?; ls e",
        "rc=1\nf\n",
        "cp: cannot create regular file 'e/f': Is a directory\n",
        0,
    ),
    (
        "printf a > f; mkdir -p e/f; cp f e; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'e/f' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p d; cp -T f d; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'd' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -T f d x; echo rc=$?",
        "rc=1\n",
        "cp: extra operand 'x'\nTry 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -t d; echo rc=$?",
        "rc=1\n",
        "cp: missing file operand\nTry 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp -t f f; echo rc=$?",
        "rc=1\n",
        "cp: target directory 'f': Not a directory\n",
        0,
    ),
    (
        "printf a > f; cp --preserve=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for '--preserve'\n"
        "Valid arguments are:\n"
        "  - 'mode'\n"
        "  - 'timestamps'\n"
        "  - 'ownership'\n"
        "  - 'links'\n"
        "  - 'context'\n"
        "  - 'xattr'\n"
        "  - 'all'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp --preserve=all f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve=mode,timestamps f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --no-preserve=all f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve=xattr f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve=m f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve=t f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s . d/self; cp -rL d e; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy cyclic symbolic link 'd/self'\n",
        0,
    ),
    (
        "mkdir d; ln -s nope d/l; cp -rL d e; echo rc=$?; ls e",
        "rc=1\n",
        "cp: cannot stat 'd/l': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; cp f f f; echo rc=$?",
        "rc=1\n",
        "cp: target 'f': Not a directory\n",
        0,
    ),
    (
        "mkdir d; printf a > f; cp f f d; echo rc=$?",
        "rc=0\n",
        "cp: warning: source file 'f' specified more than once\n",
        0,
    ),
    (
        "mkdir d; printf a > f; cp -l f f d; echo rc=$?",
        "rc=0\n",
        "cp: warning: source file 'f' specified more than once\n",
        0,
    ),
    (
        "mkdir d; printf a > f; printf b > d/f; cp -l f d; echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'd/f' to 'f': File exists\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > f; "
        "printf b > d/f; "
        "cp -lf f d; "
        "echo rc=$?; "
        "cat d/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; cp -l d e; echo rc=$?",
        "rc=1\n",
        "cp: -r not specified; omitting directory 'd'\n",
        0,
    ),
    (
        "mkdir d; cp -rl d e; echo rc=$?; ls -d e",
        "rc=0\ne\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rl d e; echo rc=$?; cat e/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; cp -s f g; cp -s f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -sf f g; echo rc=$?; readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rs d e; echo rc=$?",
        "rc=1\n",
        "cp: e/f: can make relative symbolic links only in current directory\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cd d; cp -s ../f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "cp --attributes-only f g; "
        "cp --attributes-only f g; "
        "echo rc=$?; "
        "wc -c < g",
        "rc=0\n0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf bb > g; "
        "cp --attributes-only f g; "
        "echo rc=$?; "
        "cat g",
        "rc=0\nbb",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "cp -r --attributes-only d e; "
        "echo rc=$?; "
        "wc -c < e/f",
        "rc=0\n0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -n f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -n -v f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=none f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=all f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=older f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for '--update'\n"
        "Valid arguments are:\n"
        "  - 'all'\n"
        "  - 'none'\n"
        "  - 'none-fail'\n"
        "  - 'older'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp --update=none-fail f g; "
        "echo rc=$?; "
        "cat g",
        "rc=1\nb",
        "cp: not replacing 'g'\n",
        0,
    ),
    (
        "mkdir -p a/b; printf a > a/b/f; cp --parents a/b/f nope; echo rc=$?",
        "rc=1\n",
        "cp: with --parents, the destination must be a directory\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p a/b t; "
        "printf a > a/b/f; "
        "cp --parents -v a/b/f t; "
        "echo rc=$?",
        "a -> t/a\na/b -> t/a/b\n'a/b/f' -> 't/a/b/f'\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p a/b t; "
        "printf a > a/b/f; "
        "cp -r --parents a/b t; "
        "echo rc=$?; "
        "ls -R t",
        "rc=0\nt:\na\n\nt/a:\nb\n\nt/a/b:\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p a/b t; "
        "printf a > a/b/f; "
        "cp --parents a/b/f a/b/f t; "
        "echo rc=$?",
        "rc=0\n",
        "cp: warning: source file 'a/b/f' specified more than once\n",
        0,
    ),
    (
        "printf a > f; mkdir t; touch t/f; cp --parents f t; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --parents f g; echo rc=$?",
        "rc=1\n",
        "cp: with --parents, the destination must be a directory\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -r d d; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy a directory, 'd', into itself, 'd/d'\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -r d ./d/; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy a directory, 'd', into itself, './d/d'\n",
        0,
    ),
    (
        "mkdir d; cp -r d/ d/x; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy a directory, 'd/', into itself, 'd/x'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -i f g < /dev/null; echo rc=$?",
        "rc=1\n",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; printf 'n\\n' | cp -iv f g; echo rc=$?",
        "rc=1\n",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; "
        "mkdir d; "
        "printf b > d/f; "
        "printf 'y\\n' | cp -iv f d; "
        "echo rc=$?; "
        "cat d/f",
        "'f' -> 'd/f'\nrc=0\na",
        "cp: overwrite 'd/f'? ",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > e/f; "
        "printf 'n\\n' | cp -ri d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=1\nb",
        "cp: overwrite 'e/./f'? ",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > e/f; "
        "cp -rn d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; mkdir -p e/f; cp -r d/. e; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'e/./f' with non-directory 'd/./f'\n",
        0,
    ),
    (
        "mkdir -p d/f; mkdir e; printf b > e/f; cp -r d/. e; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 'e/./f' with directory 'd/./f'\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir -p e/f; "
        "cp -rb d/. e; "
        "echo rc=$?; "
        "ls e",
        "rc=1\nf\n",
        "cp: cannot create regular file 'e/./f': Is a directory\n",
        0,
    ),
    (
        "mkdir -p d/f; "
        "mkdir e; "
        "printf b > e/f; "
        "cp -rb d/. e; "
        "echo rc=$?; "
        "ls e",
        "rc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > e/f; "
        "cp -r --remove-destination d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -r d/. e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'e/./f'\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rv d/. e; "
        "echo rc=$?",
        "'d/./f' -> 'e/./f'\nrc=1\n",
        "cp: not writing through dangling symlink 'e/./f'\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > e/f; "
        "cp -rv --backup=numbered d/. e; "
        "echo rc=$?; "
        "ls e",
        "'d/./f' -> 'e/./f' (backup: 'e/./f.~1~')\nrc=0\nf\nf.~1~\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; ln -s d l; cp -r l/ m; echo rc=$?; ls m",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rv d/f d/g; echo rc=$?",
        "'d/f' -> 'd/g'\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -rv f g; echo rc=$?",
        "'f' -> 'g'\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -x f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; cp --one-file-system -r f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --strip-trailing-slashes f/ g; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'f/': Not a directory\n",
        0,
    ),
    (
        "printf a > f; cp --strip-trailing-slashes f g/; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'g/': Not a directory\n",
        0,
    ),
    (
        "printf a > f; cp -s f f; echo rc=$?",
        "rc=1\n",
        "cp: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; cp -s f g; cp -sf f g; echo rc=$?; readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -s f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -sv f g; echo rc=$?",
        "'f' -> 'g'\nrc=1\n",
        "cp: cannot create symbolic link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -sn f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -sb f g; echo rc=$?; ls; readlink g",
        "rc=0\nf\ng\ng~\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -s f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; cp -nv f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -i f f < /dev/null; echo rc=$?",
        "rc=1\n",
        "cp: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; cp -u f f; echo rc=$?",
        "rc=1\n",
        "cp: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; cp --update=none f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --update=none-fail f f; echo rc=$?",
        "rc=1\n",
        "cp: not replacing 'f'\n",
        0,
    ),
    (
        "printf a > f; cp -bf f f; echo rc=$?; ls; cat f~",
        "rc=0\nf\nf~\na",
        "",
        0,
    ),
    (
        "printf a > f; cp -b f f; echo rc=$?; ls",
        "rc=1\nf\n",
        "cp: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; cp -bf -S .x f f; echo rc=$?; ls",
        "rc=0\nf\nf.x\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -f --backup=numbered f f; echo rc=$?; ls",
        "rc=0\nf\nf.~1~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -bfv f f; echo rc=$?; ls",
        "'f' -> 'f~'\nrc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -bf f ./f; echo rc=$?; ls",
        "rc=1\nf\n",
        "cp: 'f' and './f' are the same file\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cd d; cp -bf ../f ../f; echo rc=$?; ls ..",
        "rc=0\nd\nf\nf~\n",
        "",
        0,
    ),
    (
        "mkdir d; cp -rbf d d; echo rc=$?; ls",
        "rc=1\nd\n",
        "cp: cannot copy a directory, 'd', into itself, 'd/d'\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -bf l f; echo rc=$?; ls",
        "rc=1\nf\nl\n",
        "cp: 'l' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -bf f l; echo rc=$?; ls",
        "rc=0\nf\nl\nl~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -bf --remove-destination f f; echo rc=$?; ls",
        "rc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -f --backup=none f f; echo rc=$?; ls",
        "rc=1\nf\n",
        "cp: 'f' and 'f' are the same file\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -l f g; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: cannot create hard link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -lf f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -ln f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -lb f g; echo rc=$?; ls; cat g",
        "rc=0\nf\ng\ng~\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp -l --remove-destination f g; "
        "echo rc=$?; "
        "cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -lv f g; echo rc=$?",
        "'f' -> 'g'\nrc=1\n",
        "cp: cannot create hard link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -l f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -l f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "mkdir d; printf a > f; printf b > d/f; cp -lv f d; echo rc=$?",
        "'f' -> 'd/f'\nrc=1\n",
        "cp: cannot create hard link 'd/f' to 'f': File exists\n",
        0,
    ),
    (
        "mkdir -p d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "cp -rl d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=1\nb",
        "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
        0,
    ),
    (
        "mkdir -p d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "cp -rlf d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir -p e/d; "
        "ln -s nope e/d/f; "
        "cp -r d e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'e/d/f'\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rf d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=1\n",
        "cp: not writing through dangling symlink 'e/./f'\n"
        "cat: e/f: No such file or directory\n",
        1,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rb d/. e; "
        "echo rc=$?; "
        "ls e",
        "rc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rn d/. e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'e/./f'\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -r --remove-destination d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir -p d/g; mkdir e; ln -s nope e/g; cp -r d/. e; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 'e/./g' with directory 'd/./g'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -lfv f g; echo rc=$?",
        "'f' -> 'g'\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -lf f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -lfv f g; echo rc=$?",
        "'f' -> 'g'\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -lf f g; echo rc=$?; ls -l g | cut -c1",
        "rc=0\n-\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -lb f g; echo rc=$?; ls",
        "rc=0\nf\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -ln f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s nope g; "
        "cp -l --remove-destination f g; "
        "echo rc=$?; "
        "cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -i f g < /dev/null; echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'g'\n",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -n f g; echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'g'\n",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -b f g; echo rc=$?; ls",
        "rc=0\nf\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -sv f nope/g; echo rc=$?",
        "'f' -> 'nope/g'\nrc=1\n",
        "cp: cannot create symbolic link 'nope/g' to 'f': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -sv f d; echo rc=$?",
        "'f' -> 'd/f'\nrc=1\n",
        "cp: d/f: can make relative symbolic links only in current directory\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rlf d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir -p d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "cp -rlv d/. e; "
        "echo rc=$?",
        "'d/./f' -> 'e/./f'\nrc=1\n",
        "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
        0,
    ),
    (
        "mkdir -p d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "cp -rlb d/. e; "
        "echo rc=$?; "
        "ls e; "
        "cat e/f",
        "rc=0\nf\nf~\na",
        "",
        0,
    ),
    (
        "mkdir -p d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "cp -rln d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "mkdir -p d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "cp -rl --remove-destination d/. e; "
        "echo rc=$?; "
        "cat e/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rl d/. e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rv --remove-destination d/. e; "
        "echo rc=$?",
        "removed 'e/./f'\n'd/./f' -> 'e/./f'\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -rbv d/. e; "
        "echo rc=$?",
        "'d/./f' -> 'e/./f' (backup: 'e/./f~')\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -ri d/. e < /dev/null; "
        "echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'e/./f'\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s nope e/f; "
        "cp -r --backup=numbered d/. e; "
        "echo rc=$?; "
        "ls e",
        "rc=0\nf\nf.~1~\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s ../d/f e/f; "
        "cp -r d/. e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: 'd/./f' and 'e/./f' are the same file\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -r d/. e; "
        "echo rc=$?; "
        "cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -rl d/. e; "
        "echo rc=$?; "
        "cat g",
        "rc=1\nb",
        "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
        0,
    ),
    (
        "printf a > f; printf b > g; ln -s g l; cp -l f l; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: cannot create hard link 'l' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s g l; "
        "cp -lf f l; "
        "echo rc=$?; "
        "cat g; "
        "ls -l l | cut -c1",
        "rc=0\nb-\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -rb d/. e; "
        "echo rc=$?; "
        "ls -l e | cut -c1 | tr -d '\\n'; "
        "echo; "
        "cat g",
        "rc=0\nt-l\nb",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -r --remove-destination d/. e; "
        "echo rc=$?; "
        "cat g; "
        "ls -l e/f | cut -c1",
        "rc=0\nb-\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -rn d/. e; "
        "echo rc=$?; "
        "cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -rlf d/. e; "
        "echo rc=$?; "
        "cat g; "
        "ls -l e/f | cut -c1",
        "rc=0\nb-\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -rlb d/. e; "
        "echo rc=$?; "
        "cat g; "
        "ls e",
        "rc=0\nbf\nf~\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "printf b > g; "
        "ln -s ../g e/f; "
        "cp -rln d/. e; "
        "echo rc=$?; "
        "cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s g l; "
        "cp -lb f l; "
        "echo rc=$?; "
        "ls; "
        "cat g",
        "rc=0\nf\ng\nl\nl~\nb",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; ln -s g l; cp -ln f l; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s g l; "
        "cp -l --remove-destination f l; "
        "echo rc=$?; "
        "cat g; "
        "ls -l l | cut -c1",
        "rc=0\nb-\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -s f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; ln -s nope g; cp -sf f g; echo rc=$?; readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s ../d/f e/f; "
        "cp -rv d/. e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: 'd/./f' and 'e/./f' are the same file\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s ../d/f e/f; "
        "cp -rl d/. e; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "mkdir e; "
        "ln -s ../d/f e/f; "
        "cp -rb d/. e; "
        "echo rc=$?; "
        "ls e",
        "rc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f g; cp -lb f g; echo rc=$?; ls",
        "rc=0\nf\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; ln -s ../f d/f; cp -l f d; echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'd/f' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp -li f g < /dev/null; "
        "echo rc=$?; "
        "cat g",
        "rc=1\nb",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; echo y | cp -li f g; echo rc=$?; cat g",
        "rc=0\na",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -t . -T f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot combine --target-directory (-t) and --no-target-directory (-T)\n",
        0,
    ),
    (
        "mkdir d; printf a > f; cp -T -t d f; echo rc=$?",
        "rc=1\n",
        "cp: cannot combine --target-directory (-t) and --no-target-directory (-T)\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -i f g; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; ln -s f l; mkdir d; cp -PT l d; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'd' with non-directory 'l'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; ln -s f l; cp -P l g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s f l; "
        "cp -P --remove-destination l g; "
        "echo rc=$?; "
        "readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s f l; "
        "cp -Pf l g; "
        "echo rc=$?; "
        "readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s f l; "
        "cp -Pb l g; "
        "echo rc=$?; "
        "readlink g; "
        "cat g~",
        "rc=0\nf\nb",
        "",
        0,
    ),
    (
        "mkdir -p d x; "
        "printf a > d/f; "
        "cp --parents d/f x; "
        "echo rc=$?; "
        "find x | sort",
        "rc=0\nx\nx/d\nx/d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e x; "
        "printf a > d/e/f; "
        "cp -r --parents d/e x; "
        "echo rc=$?; "
        "find x | sort",
        "rc=0\nx\nx/d\nx/d/e\nx/d/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d x; "
        "printf a > d/f; "
        "printf z > x/d; "
        "cp --parents d/f x; "
        "echo rc=$?",
        "rc=1\n",
        "cp: 'x/d' exists but is not a directory\n",
        0,
    ),
    (
        "printf a > f; cp -n f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --attributes-only f g; echo rc=$?; wc -c < g",
        "rc=0\n0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf bb > g; "
        "cp --attributes-only f g; "
        "echo rc=$?; "
        "cat g",
        "rc=0\nbb",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "ln -s f d/l; "
        "cp -r d x; "
        "echo rc=$?; "
        "readlink x/l",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "ln -s f d/l; "
        "mkdir -p x/d; "
        "ln -s nowhere x/d/l; "
        "cp -r d x; "
        "echo rc=$?; "
        "readlink x/d/l",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -i f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir d; printf a > f; cp -it d f; echo rc=$?; cat d/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf 'y\\n' > ans; "
        "cp -i f g < ans; "
        "echo rc=$?; "
        "cat g",
        "rc=0\na",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf 'n\\n' > ans; "
        "cp -iv f g < ans; "
        "echo rc=$?; "
        "cat g",
        "rc=1\nb",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf 'y\\n' > ans; "
        "cp -ib f g < ans; "
        "echo rc=$?; "
        "cat g g~",
        "rc=0\nab",
        "cp: overwrite 'g'? ",
        0,
    ),
    (
        "mkdir d e; "
        "printf a > d/f; "
        "printf b > e/f; "
        "printf 'n\\n' > ans; "
        "cp -ri d/. e < ans; "
        "echo rc=$?; "
        "cat e/f",
        "rc=1\nb",
        "cp: overwrite 'e/./f'? ",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -u f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d 2000-01-01 f; "
        "printf b > g; "
        "cp -u f g; "
        "echo rc=$?; "
        "cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp --update=none-fail f g; "
        "echo rc=$?; "
        "cat g",
        "rc=1\nb",
        "cp: not replacing 'g'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=older f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -T f d; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'd' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mkdir d; cp -PT l d; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'd' with non-directory 'l'\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mkdir d; cp -PTb l d; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'd': File exists\n",
        0,
    ),
    (
        "printf a > f; ln -s nowhere l; mkdir d; cp -PT l d; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'd' with non-directory 'l'\n",
        0,
    ),
    (
        "printf a > f; ln -s f l; mkdir -p x/l; cp -P l x; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'x/l' with non-directory 'l'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p x/f; cp f x; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'x/f' with non-directory 'f'\n",
        0,
    ),
    (
        "mkdir -p d/e x; "
        "printf a > d/e/f; "
        "printf z > x/d; "
        "cp --parents d/e/f x; "
        "echo rc=$?",
        "rc=1\n",
        "cp: 'x/d' exists but is not a directory\n",
        0,
    ),
    (
        "mkdir -p d/e x/d; "
        "printf a > d/e/f; "
        "printf z > x/d/e; "
        "cp --parents d/e/f x; "
        "echo rc=$?",
        "rc=1\n",
        "cp: 'x/d/e' exists but is not a directory\n",
        0,
    ),
    (
        "printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -r d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'x/d/l' with non-directory 'd/l'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -a d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'x/d/l' with non-directory 'd/l'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -rb d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'x/d/l': File exists\n",
        0,
    ),
    (
        "printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -rv d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'x/d/l' with non-directory 'd/l'\n",
        0,
    ),
    (
        "printf a > f; cp --debug f g; echo rc=$?",
        "'f' -> 'g'\n"
        "copy offload: yes, reflink: unsupported, sparse detection: no\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp --debug f d; echo rc=$?",
        "'f' -> 'd/f'\n"
        "copy offload: yes, reflink: unsupported, sparse detection: no\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "setfattr -n user.k -v v f; "
        "cp --preserve=xattr f g; "
        "echo rc=$?; "
        "getfattr -d --absolute-names g | tail -n +2",
        'rc=0\nuser.k="v"\n\n',
        "",
        0,
    ),
    (
        "printf a > f; "
        "setfattr -n user.k -v v f; "
        "cp -a f g; "
        "echo rc=$?; "
        "getfattr -d --absolute-names g | tail -n +2",
        'rc=0\nuser.k="v"\n\n',
        "",
        0,
    ),
    (
        "printf a > f; "
        "setfattr -n user.k -v v f; "
        "cp f g; "
        "echo rc=$?; "
        "getfattr -d --absolute-names g | wc -l",
        "rc=0\n0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d 2001-02-03 f; "
        "cp --attributes-only -p f g; "
        "echo rc=$?; "
        "wc -c < g; "
        "ls -l --time-style=+%F g | cut -d' ' -f6",
        "rc=0\n0\n2001-02-03\n",
        "",
        0,
    ),
    (
        "mkdir -p d x; "
        "printf a > d/f; "
        "cp --parents ./d/f x; "
        "echo rc=$?; "
        "find x | sort",
        "rc=0\nx\nx/d\nx/d/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "mkdir x; "
        "cp -r d/. x; "
        "echo rc=$?; "
        "find x | sort",
        "rc=0\nx\nx/e\nx/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "cp -r d/ x; "
        "echo rc=$?; "
        "find x | sort",
        "rc=0\nx\nx/e\nx/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e x; "
        "printf a > d/e/f; "
        "cp -rT d x; "
        "echo rc=$?; "
        "find x | sort",
        "rc=0\nx\nx/e\nx/e/f\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > f; cp -s f d/l; echo rc=$?",
        "rc=1\n",
        "cp: d/l: can make relative symbolic links only in current directory\n",
        0,
    ),
    (
        "mkdir d; printf a > f; cp -s /data/f d/l; echo rc=$?; readlink d/l",
        "rc=0\n/data/f\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -L l g; echo rc=$?; ls -l g | cut -c1",
        "rc=0\n-\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -H l g; echo rc=$?; ls -l g | cut -c1",
        "rc=0\n-\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; cp -P l g; echo rc=$?; readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "ln -s d l; "
        "cp -r l x; "
        "echo rc=$?; "
        "readlink x; "
        "ls x",
        "rc=0\nd\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; ln -s d l; cp -rL l x; echo rc=$?; ls x",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; ln -s d l; cp -rH l x; echo rc=$?; ls x",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 600 f; "
        "cp --no-preserve=mode f g; "
        "echo rc=$?; "
        "ls -l g | cut -c1-10",
        "rc=0\n-rw-r--r--\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 600 f; "
        "cp -p --no-preserve=mode f g; "
        "echo rc=$?; "
        "ls -l g | cut -c1-10",
        "rc=0\n-rw-r--r--\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 640 f; "
        "cp --preserve=mode f g; "
        "echo rc=$?; "
        "ls -l g | cut -c1-10",
        "rc=0\n-rw-r-----\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve=links f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; cp --preserve=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for '--preserve'\n"
        "Valid arguments are:\n"
        "  - 'mode'\n"
        "  - 'timestamps'\n"
        "  - 'ownership'\n"
        "  - 'links'\n"
        "  - 'context'\n"
        "  - 'xattr'\n"
        "  - 'all'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp --no-preserve=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for '--no-preserve'\n"
        "Valid arguments are:\n"
        "  - 'mode'\n"
        "  - 'timestamps'\n"
        "  - 'ownership'\n"
        "  - 'links'\n"
        "  - 'context'\n"
        "  - 'xattr'\n"
        "  - 'all'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -x f d; echo rc=$?; cat d/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; cp --strip-trailing-slashes f g/; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'g/': Not a directory\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > f; "
        "cp --strip-trailing-slashes f d/; "
        "echo rc=$?; "
        "cat d/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=all f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --update=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for '--update'\n"
        "Valid arguments are:\n"
        "  - 'all'\n"
        "  - 'none'\n"
        "  - 'none-fail'\n"
        "  - 'older'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp --backup=bogus f g; echo rc=$?",
        "rc=1\n",
        "cp: invalid argument 'bogus' for 'backup type'\n"
        "Valid arguments are:\n"
        "  - 'none', 'off'\n"
        "  - 'simple', 'never'\n"
        "  - 'existing', 'nil'\n"
        "  - 'numbered', 't'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp --backup=numbered f g; "
        "cp --backup=numbered f g; "
        "echo rc=$?; "
        "ls",
        "rc=0\nf\ng\ng.~1~\ng.~2~\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -S .bak -b f g; echo rc=$?; ls",
        "rc=0\nf\ng\ng.bak\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp --backup=existing f g; echo rc=$?; ls",
        "rc=0\nf\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf c > g.~1~; "
        "cp --backup=existing f g; "
        "echo rc=$?; "
        "ls",
        "rc=0\nf\ng\ng.~1~\ng.~2~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -r; echo rc=$?",
        "rc=1\n",
        "cp: missing file operand\nTry 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp f; echo rc=$?",
        "rc=1\n",
        "cp: missing destination file operand after 'f'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp -T f; echo rc=$?",
        "rc=1\n",
        "cp: missing destination file operand after 'f'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp -t; echo rc=$?",
        "rc=1\n",
        "cp: option requires an argument -- 't'\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
    (
        "printf a > f; cp -t nope f; echo rc=$?",
        "rc=1\n",
        "cp: target directory 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -t g f; echo rc=$?",
        "rc=1\n",
        "cp: target directory 'g': Not a directory\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -s /data/f d; echo rc=$?; readlink d/f",
        "rc=0\n/data/f\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -s f d; echo rc=$?",
        "rc=1\n",
        "cp: d/f: can make relative symbolic links only in current directory\n",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -sT /data/f d; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'd' with non-directory '/data/f'\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -s /data/f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create symbolic link 'g' to '/data/f': File exists\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -sf /data/f g; echo rc=$?; readlink g",
        "rc=0\n/data/f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp -sb /data/f g; "
        "echo rc=$?; "
        "readlink g; "
        "cat g~",
        "rc=0\n/data/f\nb",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "cp -s --remove-destination /data/f g; "
        "echo rc=$?; "
        "readlink g",
        "rc=0\n/data/f\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -sv /data/f g; echo rc=$?",
        "'/data/f' -> 'g'\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -s f g; echo rc=$?; readlink g",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp f f d; echo rc=$?; ls d",
        "rc=0\nf\n",
        "cp: warning: source file 'f' specified more than once\n",
        0,
    ),
    (
        "mkdir d x; printf a > d/f; cp -r d d x; echo rc=$?; find x | sort",
        "rc=0\nx\nx/d\nx/d/f\n",
        "cp: warning: source directory 'd' specified more than once\n",
        0,
    ),
    (
        "printf a > f; printf b > f~; cp -b f~ f; echo rc=$?",
        "rc=1\n",
        "cp: backing up 'f' might destroy source;  'f~' not copied\n",
        0,
    ),
    (
        "printf a > f; printf b > f.bak; cp -b -S .bak f.bak f; echo rc=$?",
        "rc=1\n",
        "cp: backing up 'f' might destroy source;  'f.bak' not copied\n",
        0,
    ),
    (
        "printf a > f; "
        "mkdir d; "
        "printf b > d/f; "
        "cp -b --backup=numbered d/f f; "
        "cp -b --backup=numbered d/f f; "
        "echo rc=$?; "
        "ls",
        "rc=0\nd\nf\nf.~1~\nf.~2~\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf z > e; "
        "cp -rbT d e; "
        "echo rc=$?; "
        "ls; "
        "cat e~",
        "rc=0\nd\ne\ne~\nz",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf a > d/f; "
        "printf b > e/g; "
        "cp -rbT d e; "
        "echo rc=$?; "
        "ls; "
        "find e | sort",
        "rc=0\nd\ne\ne\ne/f\ne/g\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir e; cp -bT f e; echo rc=$?; ls",
        "rc=1\ne\nf\n",
        "cp: cannot create regular file 'e': Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; ln -s . d/self; cp -rL d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot copy cyclic symbolic link 'd/self'\n",
        0,
    ),
    (
        "printf a > f; cp -l f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; mkdir d; cp -l f d; echo rc=$?; cat d/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -l f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -lf f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; cp -lb f g; echo rc=$?; cat g g~",
        "rc=0\nab",
        "",
        0,
    ),
    (
        "printf a > f; cp -l -s f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot make both hard and symbolic links\n"
        "Try 'cp --help' for more information.\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_CP)
async def test_cp_answers_as_gnu_coreutils(line, stdout, stderr, status):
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


GNU_CP_ACROSS = [
    (
        "printf a > f; cp -v f m/g; cat m/g",
        "'f' -> 'm/g'\na",
        "",
        0,
    ),
    (
        "printf a > f; cp f m; cat m/f",
        "a",
        "",
        0,
    ),
    (
        "printf a > m/f; cp m/f g; cat g",
        "a",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -n f m/g; cat m/g",
        "b",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/g; "
        "cp -i f m/g < /dev/null; "
        "echo rc=$?; "
        "cat m/g",
        "rc=1\nb",
        "cp: overwrite 'm/g'? ",
        0,
    ),
    (
        "printf a > f; printf b > m/g; echo y | cp -i f m/g; cat m/g",
        "a",
        "cp: overwrite 'm/g'? ",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp --backup f m/g; cat m/g m/g~",
        "ab",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/g; "
        "cp --backup=numbered f m/g; "
        "cp --backup=numbered f m/g; "
        "ls m",
        "g\ng.~1~\ng.~2~\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -bv f m/g; echo rc=$?",
        "'f' -> 'm/g' (backup: 'm/g~')\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -u f m/g; cat m/g",
        "b",
        "",
        0,
    ),
    (
        "printf new > f; touch -d 2000-01-01 m/g; cp -u f m/g; cat m/g",
        "new",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/g; "
        "cp --remove-destination -v f m/g; "
        "cat m/g",
        "removed 'm/g'\n'f' -> 'm/g'\na",
        "",
        0,
    ),
    (
        "printf a > f; chmod 600 f; cp -p f m/g; ls -l m/g | cut -c1-10",
        "-rw-------\n",
        "",
        0,
    ),
    (
        "printf a > f; chmod 640 f; cp f m/g; ls -l m/g | cut -c1-10",
        "-rw-r-----\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d 2001-02-03 f; "
        "cp -p f m/g; "
        "ls -l --time-style=+%F m/g | awk '{print $6}'",
        "2001-02-03\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; cp -r d m; ls -R m/d",
        "m/d:\ne\n\nm/d/e:\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; cp -rv d m/d2",
        "'d' -> 'm/d2'\n'd/e' -> 'm/d2/e'\n'd/e/f' -> 'm/d2/e/f'\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/f; cp -a d m/d2; ls -R m/d2",
        "m/d2:\ne\n\nm/d2/e:\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "ln -s e/f d/l; "
        "cp -a d m/d2; "
        "readlink m/d2/l",
        "e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "ln -s e/f d/l; "
        "cp -rL d m/d2; "
        "ls -l m/d2/l | cut -c1; "
        "cat m/d2/l",
        "-\na",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "ln -s e/f d/l; "
        "cp -r d m/d2; "
        "readlink m/d2/l",
        "e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "cp -rn d m; "
        "cat m/d/f",
        "b",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "cp -r d m; "
        "cat m/d/f",
        "a",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "cp -rb d m; "
        "ls m/d; "
        "cat m/d/f",
        "f\nf~\na",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "cp -rv --backup=numbered d m; "
        "ls m/d",
        "'d/f' -> 'm/d/f' (backup: 'm/d/f.~1~')\nf\nf.~1~\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "cp -ru d m; "
        "cat m/d/f",
        "b",
        "",
        0,
    ),
    (
        "mkdir -p d; printf a > d/f; mkdir -p m/d/f; cp -r d m; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'm/d/f' with non-directory 'd/f'\n",
        0,
    ),
    (
        "mkdir -p d/f; mkdir -p m/d; printf b > m/d/f; cp -r d m; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 'm/d/f' with directory 'd/f'\n",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "ln -s nope m/d/f; "
        "cp -r d m; "
        "echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'm/d/f'\n",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "ln -s nope m/d/f; "
        "cp -rb d m; "
        "echo rc=$?; "
        "ls m/d",
        "rc=0\nf\nf~\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "ln -s nope m/d/f; "
        "cp -r --remove-destination d m; "
        "echo rc=$?; "
        "cat m/d/f",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/g; "
        "ln -s ../g m/d/f; "
        "cp -r d m; "
        "echo rc=$?; "
        "cat m/g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/g; "
        "ln -s ../g m/d/f; "
        "cp -rb d m; "
        "echo rc=$?; "
        "cat m/g; "
        "ls m/d",
        "rc=0\nbf\nf~\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "printf 'n\\n' | cp -ri d m; "
        "echo rc=$?; "
        "cat m/d/f",
        "rc=1\nb",
        "cp: overwrite 'm/d/f'? ",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "mkdir -p m/d; "
        "printf b > m/d/f; "
        "printf 'y\\n' | cp -ri d m; "
        "echo rc=$?; "
        "cat m/d/f",
        "rc=0\na",
        "cp: overwrite 'm/d/f'? ",
        0,
    ),
    (
        "mkdir -p d; printf a > d/f; printf b > m/d; cp -r d m; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite non-directory 'm/d' with directory 'd'\n",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "printf b > m/d; "
        "cp -rb d m; "
        "echo rc=$?; "
        "ls m",
        "rc=0\nd\nd~\n",
        "",
        0,
    ),
    (
        "printf a > f; mkdir -p m/f; cp f m; echo rc=$?",
        "rc=1\n",
        "cp: cannot overwrite directory 'm/f' with non-directory 'f'\n",
        0,
    ),
    (
        "printf a > f; mkdir -p m/f; cp -b f m; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'm/f': Is a directory\n",
        0,
    ),
    (
        "printf a > f; ln -s nope m/g; cp f m/g; echo rc=$?",
        "rc=1\n",
        "cp: not writing through dangling symlink 'm/g'\n",
        0,
    ),
    (
        "printf a > f; ln -s nope m/g; cp -b f m/g; echo rc=$?; ls m",
        "rc=0\ng\ng~\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s nope m/g; "
        "cp --remove-destination f m/g; "
        "echo rc=$?; "
        "cat m/g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s ../g m/l; "
        "cp f m/l; "
        "echo rc=$?; "
        "cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "ln -s ../g m/l; "
        "cp -b f m/l; "
        "echo rc=$?; "
        "cat g; "
        "ls m",
        "rc=0\nbl\nl~\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -s /data/f m/s; readlink m/s; cat m/s",
        "/data/f\na",
        "",
        0,
    ),
    (
        "mkdir -p a/b; printf a > a/b/f; cp --parents a/b/f m; ls -R m",
        "m:\na\n\nm/a:\nb\n\nm/a/b:\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p a/b; printf a > a/b/f; cp -r --parents a/b m; ls -R m",
        "m:\na\n\nm/a:\nb\n\nm/a/b:\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --attributes-only f m/g; wc -c < m/g",
        "0\n",
        "",
        0,
    ),
    (
        "printf a > f; printf bb > m/g; cp --attributes-only f m/g; cat m/g",
        "bb",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf a > d/f; "
        "cp -r --attributes-only d m; "
        "wc -c < m/d/f",
        "0\n",
        "",
        0,
    ),
    (
        "printf a > f; cp f nope m; echo rc=$?; ls m",
        "rc=1\nf\n",
        "cp: cannot stat 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; cp f m/nope/g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'm/nope/g': No such file or directory\n",
        0,
    ),
    (
        "mkdir d; cp d m; echo rc=$?",
        "rc=1\n",
        "cp: -r not specified; omitting directory 'd'\n",
        0,
    ),
    (
        "mkdir -p d; cp -r d m/d/sub; echo rc=$?",
        "rc=1\n",
        "cp: cannot create directory 'm/d/sub': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; cp f f m; echo rc=$?; ls m",
        "rc=0\nf\n",
        "cp: warning: source file 'f' specified more than once\n",
        0,
    ),
    (
        "mkdir -p a b; "
        "printf 1 > a/x; "
        "printf 2 > b/x; "
        "cp a/x b/x m; "
        "echo rc=$?; "
        "cat m/x",
        "rc=1\n1",
        "cp: will not overwrite just-created 'm/x' with 'b/x'\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "ln -s . d/e/self; "
        "cp -rL d m/x; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot copy cyclic symbolic link 'd/e/self'\n",
        0,
    ),
    (
        "mkdir -p d; ln -s nope d/l; cp -rL d m/x; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'd/l': No such file or directory\n",
        0,
    ),
    (
        "printf a > m/f; ln -s m/f l; cp l g; cat g",
        "a",
        "",
        0,
    ),
    (
        "printf a > m/f; ln -s m/f l; cp -P l g; readlink g",
        "m/f\n",
        "",
        0,
    ),
    (
        "mkdir -p m/d; printf a > m/d/f; ln -s m/d ld; cp -rH ld x; ls x",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir -p m/d; "
        "printf a > m/d/f; "
        "ln -s m/d ld; "
        "cp -r ld x; "
        "ls -l x | cut -c1",
        "l\n",
        "",
        0,
    ),
    (
        "printf a > f; cp -l f m/g; echo rc=$?; ls m",
        "rc=1\n",
        "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
        0,
    ),
    (
        "printf a > f; cp -lv f m/g; echo rc=$?",
        "'f' -> 'm/g'\nrc=1\n",
        "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -l f m/g; echo rc=$?; cat m/g",
        "rc=1\nb",
        "cp: cannot create hard link 'm/g' to 'f': File exists\n",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -lf f m/g; echo rc=$?; cat m/g",
        "rc=1\nb",
        "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
        0,
    ),
    (
        "printf a > f; "
        "printf b > m/g; "
        "cp -l --remove-destination f m/g; "
        "echo rc=$?; "
        "ls m",
        "rc=1\n",
        "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -lb f m/g; echo rc=$?; ls m",
        "rc=1\ng\n",
        "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
        0,
    ),
    (
        "printf a > f; printf b > m/g; cp -ln f m/g; echo rc=$?; cat m/g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rl d m; echo rc=$?; ls -R m",
        "rc=1\nm:\nd\n\nm/d:\n",
        "cp: cannot create hard link 'm/d/f' to 'd/f': Invalid cross-device link\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rlv d m; echo rc=$?",
        "'d' -> 'm/d'\n'd/f' -> 'm/d/f'\nrc=1\n",
        "cp: cannot create hard link 'm/d/f' to 'd/f': Invalid cross-device link\n",
        0,
    ),
    (
        "printf a > m/f; cp -l m/f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create hard link 'g' to 'm/f': Invalid cross-device link\n",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -rx d m; echo rc=$?; ls -R m",
        "rc=0\nm:\nd\n\nm/d:\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 640 f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "cp -a f m/g; "
        "stat -c '%a %Y' m/g",
        "640 946782245\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 640 f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "cp -p f m/g; "
        "stat -c '%a %Y' m/g",
        "640 946782245\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 640 f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "cp --preserve=mode f m/g; "
        "stat -c '%a' m/g",
        "640\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "chmod 640 f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "cp --preserve=timestamps f m/g; "
        "stat -c '%Y' m/g",
        "946782245\n",
        "",
        0,
    ),
    (
        "printf a > f; chmod 640 f; cp --preserve=all f m/g; stat -c '%a' m/g",
        "640\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "chmod 750 d/e; "
        "touch -d '2000-01-02 03:04:05' d/e/f d/e d; "
        "cp -a d m; "
        "stat -c '%a %Y %n' m/d m/d/e m/d/e/f",
        "755 946782245 m/d\n750 946782245 m/d/e\n644 946782245 m/d/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "chmod 700 d/e; "
        "cp -r d m; "
        "stat -c '%a %n' m/d/e",
        "700 m/d/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "chmod 700 d/e; "
        "cp -rp d m; "
        "stat -c '%a %n' m/d/e",
        "700 m/d/e\n",
        "",
        0,
    ),
    (
        "printf a > f; cp --attributes-only -p f m/g; stat -c '%s' m/g",
        "0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf bb > m/g; "
        "cp -p --attributes-only f m/g; "
        "cat m/g",
        "bb",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; cp -a --attributes-only d m; wc -c < m/d/f",
        "0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; printf a > d/s/f; cp -r --parents d/s m; ls -R m",
        "m:\nd\n\nm/d:\ns\n\nm/d/s:\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "cp -v --backup=simple f m/g; "
        "cp -v --backup=simple f m/g; "
        "ls m",
        "'f' -> 'm/g'\n'f' -> 'm/g' (backup: 'm/g~')\ng\ng~\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; printf b > m/d; cp -rb d m; ls m",
        "d\nd~\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_CP_ACROSS)
async def test_cp_across_mounts_answers_as_gnu_coreutils(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
    # directory holding a directory m, which mirage mounts on its own; the
    # hard-link rows were pinned with a tmpfs mounted at m.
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


GNU_CP_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
            ("copy", "/f", "EACCES"),
        ],
        "printf a > f; cp f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
            ("copy", "/f", "EACCES"),
        ],
        "printf a > f; cp -v f g; echo rc=$?",
        "'f' -> 'g'\nrc=1\n",
        "cp: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
            ("copy", "/f", "EACCES"),
        ],
        "printf a > f; "
        "printf b > h; "
        "cp f h g 2>&1; "
        "mkdir g; "
        "cp f h g; "
        "echo rc=$?; "
        "cat g/h",
        "cp: target 'g': No such file or directory\nrc=1\nb",
        "cp: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
        ],
        "mkdir d; printf a > f; cp f d/g; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > f; printf b > h; mv h g; cp f g; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: cannot create regular file 'g': Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "printf b > d/g; "
        "cp -r d x; "
        "echo rc=$?; "
        "cat x/g",
        "rc=1\nb",
        "cp: cannot access 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("mkdir", "/x/e", "EACCES"),
        ],
        "mkdir -p d/e x; printf a > d/e/f; cp -r d/e x; echo rc=$?",
        "rc=1\n",
        "cp: cannot create directory 'x/e': Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
            ("copy", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; cp -r d x; echo rc=$?; ls x",
        "rc=1\ng\n",
        "cp: cannot open 'd/f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
            ("copy", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; cp -rv d x; echo rc=$?",
        "'d' -> 'x'\n'd/f' -> 'x/f'\n'd/g' -> 'x/g'\nrc=1\n",
        "cp: cannot open 'd/f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
            ("copy", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; cp -a d x; echo rc=$?; ls x",
        "rc=1\n",
        "cp: cannot open 'd/f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/x/f", "EACCES"),
            ("copy_to", "/x/f", "EACCES"),
            ("create", "/x/f", "EACCES"),
        ],
        "mkdir d x; printf a > d/f; cp d/f x/; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'x/f': Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/x/d/f", "EACCES"),
            ("copy_to", "/x/d/f", "EACCES"),
            ("create", "/x/d/f", "EACCES"),
        ],
        "mkdir -p d x/d; printf a > d/f; cp -r d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'x/d/f': Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > f; printf b > h; mv h g; cp -f f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > f; printf b > h; mv h g; cp -u f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > f; printf b > h; mv h g; cp -n f g; echo rc=$?; cat g",
        "rc=0\nb",
        "",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > f; printf b > h; mv h g; cp -b f g; echo rc=$?; cat g; ls",
        "rc=0\naf\ng\ng~\n",
        "",
        0,
    ),
    (
        [
            ("write", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("truncate", "/d/g", "EACCES"),
            ("unlink", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; "
        "printf a > f; "
        "printf b > h; "
        "mv h d/g; "
        "cp -f f d/g; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot remove 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
            ("copy", "/f", "EACCES"),
        ],
        "printf a > f; "
        "printf b > g; "
        "cp -v f g h 2>&1; "
        "mkdir x; "
        "cp -v f g x; "
        "echo rc=$?",
        "cp: target 'h': No such file or directory\n"
        "'f' -> 'x/f'\n"
        "'g' -> 'x/g'\n"
        "rc=1\n",
        "cp: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
            ("copy", "/f", "EACCES"),
        ],
        "printf a > f; cp -p f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
            ("copy", "/f", "EACCES"),
        ],
        "printf a > f; cp --preserve=all f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("copy", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > d/f; test -e .arm; cp d/f g; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > f; test -e .arm; cp f d/g; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > f; test -e .arm; cp -u f d/g; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > f; test -e .arm; cp -n f d/g; echo rc=$?",
        "rc=1\n",
        "cp: cannot stat 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; printf a > d/f; test -e .arm; cp -r d x; echo rc=$?",
        "rc=1\n",
        "cp: cannot access 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("truncate", "/d/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; "
        "printf a > f; "
        "printf b >> d/g; "
        "test -e .arm; "
        "cp --remove-destination f d/g; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot remove 'd/g': Permission denied\n",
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
            ("write", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("truncate", "/d/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; "
        "printf a > f; "
        "printf b >> d/g; "
        "test -e .arm; "
        "cp -b f d/g; "
        "echo rc=$?; "
        "ls d",
        "rc=1\ng\n",
        "cp: cannot backup 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("rename", "/g", "ENOTSUP"),
        ],
        "printf a > f; printf b > g; cp -b f g; echo rc=$?; cat g g~",
        "rc=0\nab",
        "",
        0,
    ),
    (
        [
            ("rename", "/g", "ENOTSUP"),
        ],
        "printf a > f; printf b > g; cp -bv f g; echo rc=$?; cat g g~",
        "'f' -> 'g' (backup: 'g~')\nrc=0\nab",
        "",
        0,
    ),
    (
        [
            ("mkdir", "/x/d", "EACCES"),
            ("create", "/x/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir -p d x; "
        "printf a > d/f; "
        "test -e .arm; "
        "cp --parents d/f x; "
        "echo rc=$?",
        "rc=1\n",
        "cp: cannot make directory 'x/d': Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf b >> g; printf new | cp -f /dev/stdin g; echo rc=$?; cat g",
        "rc=0\nnew",
        "",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf b >> g; printf new | cp /dev/stdin g; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: cannot create regular file 'g': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_CP_REFUSALS
)
async def test_cp_refusals_answer_as_gnu_does(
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


GNU_CP_ACROSS_REFUSALS = [
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > m/f; printf b >> g; cp -f m/f g; echo rc=$?; cat g",
        "rc=0\na",
        "",
        0,
    ),
    (
        [
            ("write", "/g", "EACCES"),
            ("copy_to", "/g", "EACCES"),
            ("truncate", "/g", "EACCES"),
        ],
        "printf a > m/f; printf b >> g; cp m/f g; echo rc=$?; cat g",
        "rc=1\nb",
        "cp: cannot create regular file 'g': Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/d/g", "EACCES"),
            ("copy_to", "/d/g", "EACCES"),
            ("truncate", "/d/g", "EACCES"),
            ("unlink", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; printf a > m/f; printf b >> d/g; cp -f m/f d/g; echo rc=$?",
        "rc=1\n",
        "cp: cannot remove 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/d/n", "EACCES"),
            ("copy_to", "/d/n", "EACCES"),
            ("create", "/d/n", "EACCES"),
        ],
        "mkdir d; printf a > m/f; cp -f m/f d/n; echo rc=$?",
        "rc=1\n",
        "cp: cannot create regular file 'd/n': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_CP_ACROSS_REFUSALS
)
async def test_cp_f_across_mounts_removes_a_refused_destination(
    faults, line, stdout, stderr, status
):
    # A copy from another mount goes through transfer_file. GNU's -f does
    # not depend on the device: these are the outputs coreutils 9.7 gives
    # an unprivileged user on one device (GNU_CP_REFUSALS), each refusal
    # made there by a chmod and here by the mount.
    ws = Workspace(
        {"/data": FaultRAM(faults), "/data/m": RAMVFS()}, mode=MountMode.WRITE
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


GNU_STDIN_LINKS = [
    (
        "echo hi > f; cp -P /dev/fd/0 y < f; echo rc=$?; readlink y",
        "rc=0\n/data/f\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDIN_LINKS
)
async def test_cp_sees_the_stdin_names_as_linux_links(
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
