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

import sqlite3
from contextlib import closing

import pytest

from mirage.commands.builtin.generic.cp.overwrite import overwrite_gate
from mirage.commands.builtin.generic.cp.types import CpFlags, TransferPolicy
from mirage.errors.fs import eacces
from mirage.types import (
    FileStat,
    MountMode,
    PathSpec,
)
from mirage.utils.errors import MirageAbortError
from mirage.vfs.sql import SqlVFS
from mirage.workspace import Workspace
from tests.fixtures.copy_strategies import run, run_primitive, spec


@pytest.mark.asyncio
async def test_no_clobber_duplicate_basenames_first_wins():
    files = {"/x/a.txt": b"FIRST", "/y/a.txt": b"SECOND", "/d/keep": b"K"}
    await run(files, {"/d"}, ["/x/a.txt", "/y/a.txt", "/d"], no_clobber=True)
    assert files["/d/a.txt"] == b"FIRST"


@pytest.mark.asyncio
async def test_duplicate_basenames_keep_the_first_copy():
    files = {"/x/a.txt": b"FIRST", "/y/a.txt": b"SECOND", "/d/keep": b"K"}
    _, io = await run(files, {"/d"}, ["/x/a.txt", "/y/a.txt", "/d"])
    assert files["/d/a.txt"] == b"FIRST"
    assert (io.exit_code, io.stderr) == (
        1,
        b"cp: will not overwrite just-created '/d/a.txt' with '/y/a.txt'\n",
    )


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
    _, io = await run_primitive(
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
            spec("/src"),
            spec("/dst"),
            errors,
        )
    assert raised.value is abort
    assert errors == []


_OLD = "2020-01-01T00:00:00+00:00"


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
    _, io = await run(
        files,
        set(),
        ["/a.txt", "/b.txt"],
        mtimes=mtimes,
        flags=CpFlags(update=update),
    )
    assert (io.exit_code, io.stderr) == (0, None)
    assert files["/b.txt"] == kept


@pytest.mark.asyncio
async def test_overwrite_nondir_with_dir_refused():
    files = {"/f.txt": b"F", "/d/x.txt": b"X"}
    _, io = await run(files, {"/d"}, ["/d", "/f.txt"], recursive=True)
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot overwrite non-directory '/f.txt' with directory '/d'\n"
    )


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
