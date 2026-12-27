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

from dataclasses import replace
from typing import Any

import pytest

from mirage import MountMode, Workspace
from mirage.errors.fs import walk_declined, walk_refusal
from mirage.types import FileStat, FileType, PathSpec
from tests.fixtures.answers import Answers, run_generic
from tests.fixtures.fault_ram import FaultRAM

TREE = {
    "/m": ["/m/a.txt", "/m/d", "/m/locked"],
    "/m/d": ["/m/d/x.txt"],
    "/m/locked": ["/m/locked/f.txt"],
}
FILES = {"/m/a.txt", "/m/d/x.txt", "/m/locked/f.txt"}


async def _readdir(path: PathSpec) -> list[str]:
    return TREE.get(path.virtual, [])


async def _stat(path: PathSpec) -> FileStat:
    if path.virtual.startswith("/m/locked/"):
        raise PermissionError(path.virtual)
    if path.virtual in TREE:
        return FileStat(name=path.virtual, type=FileType.DIRECTORY)
    if path.virtual in FILES:
        return FileStat(name=path.virtual, type=FileType.FILE)
    raise FileNotFoundError(path.virtual)


def _mount(removed: list[str] | None = None) -> Answers:
    async def remove(path: PathSpec) -> None:
        assert removed is not None
        removed.append(path.virtual)

    writes: dict[str, Any] = (
        {} if removed is None else {"unlink": remove, "rm_r": remove}
    )
    return Answers("/m/", readdir=_readdir, stat=_stat, **writes)


def _spec(virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual,
        vfs_path=virtual.lstrip("/"),
        resolved=True,
    )


async def _rm(
    mount: Answers, *paths: str, **flags: bool
) -> tuple[int, str, str]:
    out, io = await run_generic(
        "rm", mount, [_spec(p) for p in paths], **flags
    )
    stderr = io.stderr.decode() if io.stderr else ""
    return io.exit_code, out.decode(), stderr


@pytest.mark.asyncio
async def test_rm_stats_its_operand_through_the_dispatcher():
    removed: list[str] = []
    mount = _mount(removed)
    assert await _rm(mount, "/m/a.txt") == (0, "", "")
    assert removed == ["/m/a.txt"]
    assert [name for name, _, _ in mount.calls] == ["stat", "unlink"]


@pytest.mark.asyncio
async def test_rm_v_walks_the_tree_through_the_dispatcher():
    removed: list[str] = []
    listing = "removed '/m/d/x.txt'\nremoved directory '/m/d'\n"
    result = await _rm(_mount(removed), "/m/d", recursive=True, verbose=True)
    assert result == (0, listing, "")
    assert removed == ["/m/d"]


@pytest.mark.asyncio
async def test_rm_f_reports_an_existing_file_it_cannot_remove():
    # GNU's `ignorable_missing` spares ENOENT and ENOTDIR alone: a file
    # that exists on a filesystem refusing the unlink fails under -f too.
    refusal = "rm: cannot remove '/m/a.txt': Operation not supported\n"
    result = await _rm(_mount(), "/m/a.txt", "/m/nope", force=True)
    assert result == (1, "", refusal)


@pytest.mark.asyncio
async def test_rm_reports_a_refused_stat_and_removes_the_rest():
    removed: list[str] = []
    refusal = "rm: cannot remove '/m/locked/f.txt': Permission denied\n"
    result = await _rm(
        _mount(removed), "/m/locked/f.txt", "/m/a.txt", force=True
    )
    assert result == (1, "", refusal)
    assert removed == ["/m/a.txt"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "force,refusal,raw,code,stderr",
    [
        (
            False,
            "ELOOP",
            "loop/child",
            1,
            b"rm: cannot remove 'loop/child': "
            b"Too many levels of symbolic links\n",
        ),
        (True, "ENOENT", "", 0, None),
    ],
)
async def test_rm_refused_operand_keeps_spelling_and_continues(
    force, refusal, raw, code, stderr
):
    stats: list[str] = []
    unlinked: list[PathSpec] = []

    async def stat(path: PathSpec) -> FileStat:
        stats.append(path.virtual)
        if path.walk_error is not None:
            raise walk_refusal(path)
        return FileStat(name="ok", type=FileType.FILE)

    async def unlink(path: PathSpec) -> None:
        unlinked.append(path)

    mount = Answers("/data/", stat=stat, unlink=unlink)
    refused = replace(
        PathSpec.from_str_path("/data"), raw_path=raw, walk_error=refusal
    )
    valid = PathSpec.from_str_path("/data/ok")
    _, result = await run_generic("rm", mount, [refused, valid], force=force)
    assert (result.exit_code, result.stderr) == (code, stderr)
    assert len(stats) == 2
    assert unlinked == [valid]


async def _declined_rm_r(path: PathSpec) -> None:
    raise walk_declined("s3", "rm_r", path)


@pytest.mark.asyncio
async def test_rm_r_names_a_mount_below_and_fails():
    tree = {"/data": ["/data/a.txt", "/data/inner"]}
    unlinked: list[str] = []
    rmdirs: list[str] = []

    async def readdir(path: PathSpec) -> list[str]:
        return tree.get(path.virtual, [])

    async def stat(path: PathSpec) -> FileStat:
        kind = FileType.DIRECTORY if path.virtual in tree else FileType.FILE
        return FileStat(name=path.virtual, type=kind)

    async def unlink(path: PathSpec) -> None:
        unlinked.append(path.virtual)

    async def rmdir(path: PathSpec) -> None:
        rmdirs.append(path.virtual)

    mount = Answers(
        "/data/",
        below=("/data/inner/",),
        readdir=readdir,
        stat=stat,
        unlink=unlink,
        rmdir=rmdir,
        rm_r=_declined_rm_r,
    )
    _, result = await run_generic(
        "rm", mount, [PathSpec.from_str_path("/data")], recursive=True
    )
    assert result.exit_code == 1
    assert result.stderr == (
        b"rm: skipping '/data/inner', since it's on a different device\n"
    )
    assert unlinked == ["/data/a.txt"]
    assert rmdirs == []


GNU_RM_REFUSALS = [
    (
        [
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; rm d/f; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; rm -f d/f; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/e/f", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; rm -r d; echo rc=$?; ls d/e",
        "rc=1\nf\n",
        "rm: cannot remove 'd/e/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/e/f", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; rm -rv d; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/e/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/e/f", "EACCES"),
        ],
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "printf b > d/i; "
        "rm -rv d; "
        "echo rc=$?; "
        "find d",
        "removed 'd/i'\nrc=1\nd\nd/e\nd/e/f\n",
        "rm: cannot remove 'd/e/f': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/e/f", "EACCES"),
        ],
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "printf b > d/i; "
        "rm -rf d; "
        "echo rc=$?; "
        "find d",
        "rc=1\nd\nd/e\nd/e/f\n",
        "rm: cannot remove 'd/e/f': Permission denied\n",
        0,
    ),
    (
        [
            ("rmdir", "/d", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; rm -r d; echo rc=$?; find d",
        "rc=1\nd\n",
        "rm: cannot remove 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("rmdir", "/d", "EACCES"),
        ],
        "mkdir -p d/e; printf a > d/e/f; rm -rv d; echo rc=$?",
        "removed 'd/e/f'\nremoved directory 'd/e'\nrc=1\n",
        "rm: cannot remove 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/e/f", "EACCES"),
            ("unlink", "/d/g/h", "EACCES"),
        ],
        "mkdir -p d/e d/g; "
        "printf a > d/e/f; "
        "printf b > d/g/h; "
        "rm -r d 2>&1 | sort; "
        "find d | sort",
        "rm: cannot remove 'd/e/f': Permission denied\n"
        "rm: cannot remove 'd/g/h': Permission denied\n"
        "d\n"
        "d/e\n"
        "d/e/f\n"
        "d/g\n"
        "d/g/h\n",
        "",
        0,
    ),
    (
        [
            ("rmdir", "/d/m", "EBUSY"),
        ],
        "mkdir -p d/m; "
        "printf a > d/i; "
        "printf b > x; "
        "rm -rv d x; "
        "echo rc=$?; "
        "find d",
        "removed 'd/i'\nremoved 'x'\nrc=1\nd\nd/m\n",
        "rm: cannot remove 'd/m': Device or resource busy\n",
        0,
    ),
    (
        [
            ("rmdir", "/d/b", "EBUSY"),
            ("unlink", "/d/e/f", "EACCES"),
        ],
        "mkdir -p d/b d/e; "
        "printf a > d/e/f; "
        "rm -r d 2>&1 | sort; "
        "find d | sort",
        "rm: cannot remove 'd/b': Device or resource busy\n"
        "rm: cannot remove 'd/e/f': Permission denied\n"
        "d\n"
        "d/b\n"
        "d/e\n"
        "d/e/f\n",
        "",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; rm -r d; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; rm -v d/f; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("rmdir", "/d/e", "EACCES"),
            ("rm_r", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; rm -d d/e; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("rmdir", "/d/e", "EACCES"),
            ("rm_r", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; rm -r d/e; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/d/f", "EACCES"),
            ("unlink", "/d/g", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; rm -f d/f d/g; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/f': Permission denied\n"
        "rm: cannot remove 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; rm -r d/e; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_RM_REFUSALS
)
async def test_rm_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from coreutils 9.7 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals, or a mount for a busy folder; here the mount refuses the
    # same calls instead.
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
