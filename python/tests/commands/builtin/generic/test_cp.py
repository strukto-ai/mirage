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
import json
import sqlite3
from collections.abc import AsyncIterator
from contextlib import closing
from dataclasses import replace
from pathlib import Path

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
    walk,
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


@pytest.mark.asyncio
async def test_a_tree_wanted_cloned_is_copied_entry_by_entry():
    # No store clones a file, so a tree --reflink=always copies is never
    # the store's one-call copy: its directories are made and each file
    # is refused.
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
        flags=CpFlags(recursive=True, reflink="always"),
        dispatch=dispatch,
    )
    assert (used["dir_copy"], io.exit_code) == (False, 1)
    assert io.stderr == (
        b"cp: failed to clone '/c/f.txt' from '/t/f.txt': "
        b"Operation not supported\n"
    )
    assert "/c" in dirs and "/c/f.txt" not in files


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


COPY_CASES = json.loads(
    (
        Path(__file__).resolve().parents[5] / "integ/fixtures/commands/cp.json"
    ).read_text()
)


async def _check_copy_case(
    ws: Workspace, line: str, stdout: str, stderr: str, status: int
) -> None:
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
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPY_CASES["single_mount"]
)
async def test_cp_answers_as_gnu_coreutils(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    await _check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPY_CASES["cross_mount"]
)
async def test_cp_across_mounts_answers_as_gnu_coreutils(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
    # directory holding a directory m, which mirage mounts on its own; the
    # hard-link rows were pinned with a tmpfs mounted at m.
    ws = Workspace(
        {"/data": RAMVFS(), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
    await _check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), COPY_CASES["refusals"]
)
async def test_cp_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    await _check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"),
    COPY_CASES["cross_mount_refusals"],
)
async def test_cp_f_across_mounts_removes_a_refused_destination(
    faults, line, stdout, stderr, status
):
    # A copy from another mount goes through transfer_file. GNU's -f does
    # not depend on the device: these are the outputs coreutils 9.7 gives
    # an unprivileged user on one device, each refusal made there by a chmod
    # and here by the mount.
    ws = Workspace(
        {"/data": FaultRAM(faults), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
    await _check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPY_CASES["stdin_links"]
)
async def test_cp_sees_the_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin is root's link to /proc/self/fd/0, and
    # /dev/fd/0 the owner's link to what the descriptor has open, gone
    # with none open.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    await _check_copy_case(ws, line, stdout, stderr, status)


@pytest.mark.asyncio
async def test_a_walk_lists_no_more_together_than_each_folders_mount_reads():
    # /t/n is a mount below /t whose store reads one folder at a time.
    folders = {
        "/t": ["/t/a/", "/t/b/", "/t/c/", "/t/n/"],
        "/t/n": ["/t/n/x/", "/t/n/y/", "/t/n/z/"],
    }
    rounds: list[list[str]] = [[]]

    async def readdir(path: PathSpec) -> list[str]:
        rounds[-1].append(path.virtual)
        for _ in range(3):
            await asyncio.sleep(0)
        if rounds[-1]:
            rounds.append([])
        return folders.get(path.virtual, [])

    async def stat(path: PathSpec) -> FileStat:
        return FileStat(
            name=path.virtual.rpartition("/")[2], type=FileType.DIRECTORY
        )

    entries = await walk(
        readdir,
        stat,
        PathSpec.from_str_path("/t"),
        concurrent_reads=lambda path: 1 if path.startswith("/t/n") else 8,
    )
    assert len(entries) == 8
    assert rounds[:-1] == [
        ["/t"],
        ["/t/a", "/t/b", "/t/c"],
        ["/t/n"],
        ["/t/n/x"],
        ["/t/n/y"],
        ["/t/n/z"],
    ]


@pytest.mark.asyncio
async def test_a_walk_reports_a_failed_folder_without_waiting_for_later_ones():
    stalled: list[str] = []

    async def readdir(path: PathSpec) -> list[str]:
        if path.virtual == "/t":
            return ["/t/a/", "/t/b/", "/t/c/"]
        if path.virtual == "/t/a":
            raise OSError(5, "Input/output error")
        if path.virtual == "/t/b":
            raise OSError(5, "a later folder's error")
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            stalled.append(path.virtual)
            raise
        return []

    async def stat(path: PathSpec) -> FileStat:
        return FileStat(
            name=path.virtual.rpartition("/")[2], type=FileType.DIRECTORY
        )

    with pytest.raises(OSError, match="Input/output error"):
        await asyncio.wait_for(
            walk(
                readdir,
                stat,
                PathSpec.from_str_path("/t"),
                concurrent_reads=lambda _: 8,
            ),
            5,
        )
    assert stalled == ["/t/c"]


@pytest.mark.asyncio
async def test_a_walk_goes_on_past_a_refused_folder_in_order():
    async def readdir(path: PathSpec) -> list[str]:
        if path.virtual == "/t":
            return ["/t/a/", "/t/b/", "/t/c/"]
        if path.virtual == "/t/b":
            raise PermissionError(13, "Permission denied")
        return [f"{path.virtual}/f"] if path.virtual.count("/") == 2 else []

    async def stat(path: PathSpec) -> FileStat:
        kind = FileType.FILE if path.virtual[-1] == "f" else FileType.DIRECTORY
        return FileStat(name=path.virtual.rpartition("/")[2], type=kind)

    errors: list[str] = []
    entries = await walk(
        readdir,
        stat,
        PathSpec.from_str_path("/t"),
        errors=errors,
        concurrent_reads=lambda _: 8,
    )
    assert [path.virtual for path, _ in entries] == [
        "/t",
        "/t/a",
        "/t/b",
        "/t/c",
        "/t/a/f",
        "/t/c/f",
    ]
    assert errors == ["cp: cannot access '/t/b': Permission denied"]
