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

from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.answers import Answers, run_generic
from tests.fixtures.fault_ram import FaultRAM

TREE = {"/m": ["/m/empty", "/m/locked"], "/m/empty": [], "/m/locked": []}


async def _readdir(path: PathSpec) -> list[str]:
    return TREE.get(path.virtual, [])


async def _stat(path: PathSpec) -> FileStat:
    if path.virtual.startswith("/m/locked/"):
        raise PermissionError(path.virtual)
    if path.virtual in TREE:
        return FileStat(name=path.virtual, type=FileType.DIRECTORY)
    raise FileNotFoundError(path.virtual)


def _mount(removed: list[str] | None = None) -> Answers:
    async def remove(path: PathSpec) -> None:
        assert removed is not None
        removed.append(path.virtual)

    if removed is None:
        return Answers("/m/", readdir=_readdir, stat=_stat)
    return Answers("/m/", readdir=_readdir, stat=_stat, rmdir=remove)


def _spec(virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual,
        vfs_path=virtual.lstrip("/"),
        resolved=True,
    )


async def _rmdir(mount: Answers, *paths: str) -> tuple[int, str]:
    _, io = await run_generic("rmdir", mount, [_spec(p) for p in paths])
    return io.exit_code, io.stderr.decode() if io.stderr else ""


@pytest.mark.asyncio
async def test_rmdir_stats_its_operand_through_the_dispatcher():
    removed: list[str] = []
    assert await _rmdir(_mount(removed), "/m/empty") == (0, "")
    assert removed == ["/m/empty"]


@pytest.mark.asyncio
async def test_rmdir_reports_an_existing_directory_it_cannot_remove():
    assert await _rmdir(_mount(), "/m/empty") == (
        1,
        "rmdir: failed to remove '/m/empty': Operation not supported\n",
    )


@pytest.mark.asyncio
async def test_rmdir_reports_a_refused_stat_and_removes_the_rest():
    removed: list[str] = []
    assert await _rmdir(_mount(removed), "/m/locked/sub", "/m/empty") == (
        1,
        "rmdir: failed to remove '/m/locked/sub': Permission denied\n",
    )
    assert removed == ["/m/empty"]


def test_rmdir_removes_empty_dir(env):
    env.run("mkdir /data/d")
    assert "d" in env.run("ls /data")
    out = env.run("rmdir /data/d")
    assert out == ""
    assert "d" not in env.run("ls /data").split()


def test_rmdir_verbose(env):
    env.run("mkdir /data/dv")
    out = env.run("rmdir -v /data/dv")
    assert out == "rmdir: removing directory, '/data/dv'\n"


def test_unlink_removes_file(env):
    env.create_file("f.txt", b"bytes\n")
    assert "f.txt" in env.run("ls /data").split()
    out = env.run("unlink /data/f.txt")
    assert out == ""
    assert "f.txt" not in env.run("ls /data").split()


GNU_RMDIR = [
    (
        "mkdir -p a/b/c; rmdir -pv a/b/c; ls",
        "rmdir: removing directory, 'a/b/c'\n"
        "rmdir: removing directory, 'a/b'\n"
        "rmdir: removing directory, 'a'\n",
        "",
        0,
    ),
    (
        "mkdir -p a/b/c; touch a/f; rmdir -p a/b/c; echo rc=$?; ls a",
        "rc=1\nf\n",
        "rmdir: failed to remove directory 'a': Directory not empty\n",
        0,
    ),
    (
        "mkdir -p a/b/c; "
        "touch a/f; "
        "rmdir -p --ignore-fail-on-non-empty a/b/c; "
        "echo rc=$?; "
        "ls a",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "mkdir a; touch a/f; rmdir a",
        "",
        "rmdir: failed to remove 'a': Directory not empty\n",
        1,
    ),
    (
        "mkdir a; touch a/f; rmdir --ignore-fail-on-non-empty a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "touch f; rmdir f",
        "",
        "rmdir: failed to remove 'f': Not a directory\n",
        1,
    ),
    (
        "rmdir nope",
        "",
        "rmdir: failed to remove 'nope': No such file or directory\n",
        1,
    ),
    (
        "mkdir d; ln -s d l; rmdir l",
        "",
        "rmdir: failed to remove 'l': Not a directory\n",
        1,
    ),
    (
        "mkdir d; rmdir -v d",
        "rmdir: removing directory, 'd'\n",
        "",
        0,
    ),
    (
        "rmdir",
        "",
        "rmdir: missing operand\nTry 'rmdir --help' for more information.\n",
        1,
    ),
    (
        "mkdir -p x/y; rmdir x/y/",
        "",
        "",
        0,
    ),
    (
        "mkdir -p x/y; rmdir -p x/y/",
        "",
        "",
        0,
    ),
    (
        "mkdir d; rmdir d/.",
        "",
        "rmdir: failed to remove 'd/.': Invalid argument\n",
        1,
    ),
    (
        "mkdir a b; touch a/f; rmdir a b; echo rc=$?; ls",
        "rc=1\na\n",
        "rmdir: failed to remove 'a': Directory not empty\n",
        0,
    ),
    (
        "mkdir w; cd w; mkdir d; rmdir d/..",
        "",
        "rmdir: failed to remove 'd/..': Directory not empty\n",
        1,
    ),
    (
        "mkdir w; cd w; mkdir d; rmdir d/.",
        "",
        "rmdir: failed to remove 'd/.': Invalid argument\n",
        1,
    ),
    (
        "mkdir w; cd w; mkdir d; rmdir -p d/.",
        "",
        "rmdir: failed to remove 'd/.': Invalid argument\n",
        1,
    ),
    (
        "mkdir w; cd w; mkdir d; rmdir ./d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir w; cd w; mkdir -p d/e; rmdir d/e/..",
        "",
        "rmdir: failed to remove 'd/e/..': Directory not empty\n",
        1,
    ),
    (
        "rmdir missing/.; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'missing/.': No such file or directory\n",
        0,
    ),
    (
        "rmdir missing/..; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'missing/..': No such file or directory\n",
        0,
    ),
    (
        "printf a > f; rmdir f/.; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'f/.': Not a directory\n",
        0,
    ),
    (
        "mkdir d; rmdir d/.; echo rc=$?; rmdir d/..; echo rc=$?; ls",
        "rc=1\nrc=1\nd\n",
        "rmdir: failed to remove 'd/.': Invalid argument\nrmdir: failed to remove "
        "'d/..': Directory not empty\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_RMDIR)
async def test_rmdir_answers_as_gnu_coreutils(line, stdout, stderr, status):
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


GNU_RMDIR_REFUSALS = [
    (
        [
            ("rmdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; rmdir d/e; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("rmdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e/f; rmdir -p d/e/f; echo rc=$?; ls d",
        "rc=1\ne\n",
        "rmdir: failed to remove directory 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("rmdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; rmdir -v d/e; echo rc=$?",
        "rmdir: removing directory, 'd/e'\nrc=1\n",
        "rmdir: failed to remove 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; rmdir d/e; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_RMDIR_REFUSALS
)
async def test_rmdir_refusals_answer_as_gnu_does(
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
