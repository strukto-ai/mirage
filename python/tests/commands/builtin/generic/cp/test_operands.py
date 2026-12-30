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

import pytest

from mirage.commands.builtin.generic.cp.cp import cp_generic
from mirage.commands.builtin.generic.cp.operands import (
    dest_kind,
    source_kind,
    target_dir_error,
)
from mirage.commands.builtin.generic.cp.types import CpFlags
from mirage.commands.errors import UsageError
from mirage.errors.fs import enoent, fs_error
from mirage.errors.types import FsCondition
from mirage.types import FileStat, NativeCopy, PathSpec
from tests.fixtures.copy_strategies import make_backend, run, spec


@pytest.mark.asyncio
async def test_multiple_sources_nondir_raises():
    files = {"/a.txt": b"AAA", "/b.txt": b"BBB", "/dst.txt": b"DST"}
    with pytest.raises(NotADirectoryError):
        await run(files, set(), ["/a.txt", "/b.txt", "/dst.txt"])
    assert files["/dst.txt"] == b"DST"


@pytest.mark.asyncio
async def test_target_dir_not_a_directory():
    files = {"/a.txt": b"AAA", "/f.txt": b"F"}
    _, io = await run(
        files,
        set(),
        ["/a.txt"],
        flags=CpFlags(target_dir=PathSpec.from_str_path("/f.txt")),
    )
    assert io.exit_code == 1
    assert io.stderr == b"cp: target directory '/f.txt': Not a directory\n"


@pytest.mark.asyncio
async def test_missing_operands_raise_usage_errors():

    with pytest.raises(UsageError) as exc:
        await run({}, set(), [])
    assert "cp: missing file operand" in str(exc.value)
    with pytest.raises(UsageError) as exc:
        await run({"/a.txt": b"A"}, set(), ["/a.txt"])
    assert "missing destination file operand after '/a.txt'" in str(exc.value)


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
    stat, copy, find = make_backend(files, set())
    with pytest.raises(NotADirectoryError, match="target '/reg/'"):
        await cp_generic(
            [spec("/a.txt"), spec("/b.txt"), _slashed("/reg")],
            strategy=NativeCopy(copy=copy, find=find),
            stat=stat,
            flags=CpFlags(),
        )
    with pytest.raises(FileNotFoundError, match="target '/missing/'"):
        await cp_generic(
            [spec("/a.txt"), spec("/b.txt"), _slashed("/missing")],
            strategy=NativeCopy(copy=copy, find=find),
            stat=stat,
            flags=CpFlags(),
        )
    assert files == {"/a.txt": b"AAA", "/b.txt": b"BBB", "/reg": b"R"}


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
        await target_dir_error("cp", refused, spec("/d"))
        == "cp: target directory '/d': Permission denied"
    )
    for stat in (refused, above):
        assert await dest_kind(stat, spec("/d/x")) == (
            False,
            False,
            FsCondition.EACCES,
        )
        assert await source_kind(stat, spec("/d/x")) == (
            None,
            FsCondition.EACCES,
        )
