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

from mirage.commands.builtin.generic.du import du_generic, parse_flags
from mirage.commands.registry import command
from mirage.commands.spec import SPECS
from mirage.errors.fs import eacces
from mirage.io import IOResult
from mirage.io.types import PathRecord
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import install, replaces


async def _resolve(targets):
    return targets


async def _stat(path):
    return FileStat(name=path.virtual, type=FileType.DIRECTORY)


async def _entries(path):
    return [("/big", 1000)], 1000


async def _size(path):
    return 1000


@command("du", vfs="ram", spec=SPECS["du"])
async def _measured(client, paths, texts, opts):
    flags = parse_flags(opts)
    assert not isinstance(flags, IOResult)
    return await du_generic(
        flags, paths, opts, _resolve, _stat, _size, _entries
    )


@command("du", vfs="ram", spec=SPECS["du"])
async def _unmeasured(client, paths, texts, opts):
    return b"777\t" + paths[0].raw_path.encode() + b"\n", IOResult()


@command("du", vfs="ram", spec=SPECS["du"])
async def _partly_measured(client, paths, texts, opts):
    return b"", IOResult(
        stderr=b"du: cannot read directory '/a/d': Permission denied\n",
        exit_code=1,
        records=[
            PathRecord(paths[0]),
            PathRecord(PathSpec.from_str_path("/a/d/f"), size=5),
            PathRecord(PathSpec.from_str_path("/a/d")),
        ],
    )


@replaces("readdir")
async def _unlisted(client, path, **kwargs):
    raise eacces(path)


async def _workspace(fn) -> Workspace:
    outer, inner, other = RAMVFS(), RAMVFS(), RAMVFS()
    outer.load_state(
        {
            "files": {"/d/f": b"12345", "/n/shadowed": b"y" * 50},
            "dirs": ["/", "/d", "/n"],
        }
    )
    inner.load_state({"files": {"/g": b"123"}})
    other.load_state({"files": {"/h": b"22"}})
    ws = Workspace(
        {"/a": outer, "/a/n": inner, "/b": other}, mode=MountMode.WRITE
    )
    install(ws.mount("/a/n"), [fn])
    return ws


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("du -b /a", "5\t/a/d\n1000\t/a/n\n1005\t/a\n"),
        ("du -b -s /a", "1005\t/a\n"),
        ("du -b -c -d 0 /a /b", "1005\t/a\n2\t/b\n1007\ttotal\n"),
        ("du -b -a /a/n /b", "1000\t/a/n/big\n1000\t/a/n\n2\t/b/h\n2\t/b\n"),
    ],
)
async def test_each_mount_measures_its_own_part(line, expected):
    ws = await _workspace(_measured)
    try:
        result = await ws.shell(line)
        assert (await result.materialize_stdout()).decode() == expected
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["du -b -c /a", "du -b -c /a/n /b"])
async def test_a_du_without_a_measurement_keeps_the_one_walk(line):
    ws = await _workspace(_unmeasured)
    try:
        result = await ws.shell(line)
        rows = (await result.materialize_stdout()).decode()
        assert "777" not in rows
        assert "3\t/a/n\n" in rows
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fns,expected",
    [
        ([_partly_measured], "1005\t/a\n"),
        ([_partly_measured, _unlisted], "5\t/a\n"),
    ],
)
async def test_a_mount_below_a_failed_part_counts_where_the_walk_reaches(
    fns, expected
):
    ws = await _workspace(_measured)
    install(ws.mount("/a"), fns)
    try:
        result = await ws.shell("du -b -s /a")
        assert (await result.materialize_stdout()).decode() == expected
        assert result.exit_code == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("fn", [_measured, _unmeasured])
async def test_a_mount_under_an_excluded_path_is_not_measured(fn):
    ws = await _workspace(fn)
    try:
        result = await ws.shell("du -b --exclude=n /a")
        assert (await result.materialize_stdout()).decode() == (
            "5\t/a/d\n5\t/a\n"
        )
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_one_walk_keeps_the_patterns_read_from_stdin():
    ws = await _workspace(_unmeasured)
    try:
        result = await ws.shell("printf 'f\\n' | du -b -c -X - /a")
        rows = (await result.materialize_stdout()).decode()
        assert "777" not in rows
        assert "0\t/a/d\n" in rows
        assert rows.endswith("3\t/a\n3\ttotal\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_time_style_reaches_a_line_across_mounts():
    ws = await _workspace(_measured)
    try:
        result = await ws.shell(
            "export TIME_STYLE=+%Y; du -b --time -s /a/d /b"
        )
        rows = (await result.materialize_stdout()).decode().splitlines()
        assert [row.split("\t")[::2] for row in rows] == [
            ["5", "/a/d"],
            ["2", "/b"],
        ]
        assert all(len(row.split("\t")[1]) == 4 for row in rows)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        (
            "du -B1 /a/f /a /b/g",
            "4096\t/a/f\n8192\t/a/d/x\n12288\t/a/d\n4096\t/a/e\n"
            "20480\t/a\n4096\t/b/g\n",
        ),
        (
            "du -B1 /a/d /a /b",
            "8192\t/a/d/x\n12288\t/a/d\n4096\t/a/e\n12288\t/a\n"
            "4096\t/b/e\n12288\t/b\n",
        ),
        (
            "du -s -B1 /a/d/x /a/d /a /b/e /b",
            "8192\t/a/d/x\n4096\t/a/d\n12288\t/a\n4096\t/b/e\n8192\t/b\n",
        ),
        (
            "du --inodes /a/d /a /b",
            "2\t/a/d/x\n3\t/a/d\n1\t/a/e\n3\t/a\n1\t/b/e\n3\t/b\n",
        ),
        (
            "du -B1 /b/e /a/f",
            "4096\t/b/e\n4096\t/a/f\n",
        ),
        (
            "du -l -s -B1 /a/d /a /b",
            "12288\t/a/d\n24576\t/a\n12288\t/b\n",
        ),
    ],
)
async def test_a_file_or_folder_counts_once_over_operands_on_several_mounts(
    line, expected
):
    # Rows from GNU du 9.7 (debian:stable-slim) over the same tree.
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "mkdir -p /a/d/x /a/e /b/e; echo hi > /a/f; "
            "echo ho > /a/d/x/h; echo yo > /b/g"
        )
        io = await ws.shell(line)
        assert (io.exit_code, await io.stdout_str()) == (0, expected)
    finally:
        await ws.close()
