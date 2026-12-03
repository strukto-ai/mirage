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

import pytest

from mirage.errors.fs import eacces
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


class _Unattributed(RAMVFS):
    """A RAM store with no setattr and no directory times, as an object
    store is: a mode and a made directory's time land in the overlay."""

    setattr = BaseVFS.setattr

    async def stat(self, path: PathSpec) -> FileStat:
        row = await super().stat(path)
        if row.type is FileType.DIRECTORY:
            return replace(row, modified=None)
        return row


class _Unkept(_Unattributed):
    """A store that keeps no empty directory, as hf does: mkdir succeeds
    and makes nothing until a key lands below."""

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        return None


class _Halting(_Unattributed):
    """A store whose ``-p`` chain stops after its first directory, as
    one whose second marker write is refused does."""

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        if not parents:
            return await super().mkdir(path, parents)
        self._store.dirs.add("/p")
        raise eacces(path)


class _Unanswering(_Halting):
    """A store that stops answering stat once its chain has failed."""

    failed = False

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        try:
            return await super().mkdir(path, parents)
        finally:
            self.failed = parents

    async def stat(self, path: PathSpec) -> FileStat:
        if self.failed:
            raise RuntimeError("stat stopped answering")
        return await super().stat(path)


@pytest.mark.asyncio
async def test_a_mode_lands_where_a_chmod_would():
    ws = Workspace({"/d": _Unattributed()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "mkdir -p -m 700 /d/a/kid && (umask 077; mkdir /d/m) && "
            "stat -c '%n %a' /d/a /d/a/kid /d/m"
        )
        assert (result.exit_code, result.stdout) == (
            0,
            b"/d/a 755\n/d/a/kid 700\n/d/m 700\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_every_directory_parents_makes_takes_its_time():
    ws = Workspace({"/d": _Unattributed()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "touch -d 2000-01-01 /d/ref && mkdir -p /d/p/a/b && "
            "find /d/p -newer /d/ref | sort"
        )
        assert (result.exit_code, result.stdout) == (
            0,
            b"/d/p\n/d/p/a\n/d/p/a/b\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("vfs", [RAMVFS, _Unattributed])
async def test_parents_leaves_an_existing_directory_its_mode(vfs):
    ws = Workspace({"/d": vfs()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "mkdir /d/e && chmod 750 /d/e && (umask 077; mkdir -p /d/e) && "
            "mkdir -p -m 700 /d/e && stat -c %a /d/e"
        )
        assert (result.exit_code, result.stdout) == (0, b"750\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_store_keeping_no_empty_directory_takes_a_mask():
    ws = Workspace({"/d": _Unkept()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "(umask 077; mkdir -p /d/new) && mkdir -m 700 /d/other && echo ok"
        )
        assert (result.exit_code, result.stdout) == (0, b"ok\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_chain_that_fails_partway_times_what_it_made():
    ws = Workspace({"/d": _Halting()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(
            "touch -d 2000-01-01 /d/ref; mkdir -p /d/p/a/b; echo rc=$?; "
            "find /d/p -newer /d/ref"
        )
        assert result.stdout == b"rc=1\n/d/p\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["mkdir -p -m 700 {}", "(umask 077; mkdir -p {})"]
)
async def test_a_bad_operand_leaves_the_next_one_made(line):
    ws = Workspace({"/d": _Unattributed()}, mode=MountMode.WRITE)
    try:
        await ws.shell("touch /d/file")
        result = await ws.shell(line.format("/d/file/sub /d/good"))
        assert (result.exit_code, result.stderr) == (
            1,
            b"mkdir: cannot create directory '/d/file': Not a directory\n",
        )
        mode = await ws.shell("stat -c %a /d/good")
        assert mode.stdout == b"700\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_create_error_outlives_timing_cleanup():
    ws = Workspace({"/d": _Unanswering()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell("mkdir -p /d/p/a/b")
        assert (result.exit_code, result.stderr) == (
            1,
            b"mkdir: cannot create directory '/d/p/a/b': Permission denied\n",
        )
    finally:
        await ws.close()


def test_mkdir_v(env):
    result = env.run("mkdir -v /data/newdir")
    assert "newdir" in result


def test_mkdir_p(env):
    if env.resource_type == "s3":
        pytest.skip("S3 virtual directories not listable after mkdir -p")
    env.run("mkdir -p /data/a/b/c")
    result = env.run("ls /data/a/b")
    assert "c" in result


GNU_MKDIR = [
    (
        "mkdir -pv a/b/c",
        "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\n"
        "mkdir: created directory 'a/b/c'\n",
        "",
        0,
    ),
    (
        "mkdir -pv nope/../m",
        "mkdir: created directory 'nope'\n"
        "mkdir: created directory 'nope/../m'\n",
        "",
        0,
    ),
    (
        "touch f; mkdir -p f/x",
        "",
        "mkdir: cannot create directory 'f': Not a directory\n",
        1,
    ),
    (
        "touch f; mkdir -p f/../y",
        "",
        "mkdir: cannot create directory 'f': Not a directory\n",
        1,
    ),
    (
        "ln -s gone dl; mkdir -p dl/x",
        "",
        "mkdir: cannot create directory 'dl': File exists\n",
        1,
    ),
    (
        "ln -s lp lp; mkdir -p lp/x",
        "",
        "mkdir: cannot create directory 'lp': Too many levels of symbolic"
        " links\n",
        1,
    ),
    (
        "mkdir d; ln -s d dlink; mkdir -pv dlink/../z",
        "mkdir: created directory 'dlink/../z'\n",
        "",
        0,
    ),
    (
        "ln -s f3 fl; touch f3; mkdir -p fl/x",
        "",
        "mkdir: cannot create directory 'fl': Not a directory\n",
        1,
    ),
    ("mkdir -m 0700 d2; ls -ld d2 | cut -c1-10", "drwx------\n", "", 0),
    ("mkdir -m bogus d3", "", "mkdir: invalid mode 'bogus'\n", 1),
    (
        "mkdir",
        "",
        "mkdir: missing operand\nTry 'mkdir --help' for more information.\n",
        1,
    ),
    ("mkdir a; mkdir -pv a", "", "", 0),
    (
        "mkdir a; mkdir a",
        "",
        "mkdir: cannot create directory 'a': File exists\n",
        1,
    ),
    ("mkdir -p ex/../ex/../q", "", "", 0),
    (
        "ln -s a b; ln -s b a; mkdir -p a/x; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'a': Too many levels of symbolic links\n",
        0,
    ),
    (
        "ln -s a b; ln -s b a; mkdir a; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'a': File exists\n",
        0,
    ),
    (
        "ln -s l l; mkdir -p l/x/y; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'l': Too many levels of symbolic links\n",
        0,
    ),
    (
        "mkdir d d; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'd': File exists\n",
        0,
    ),
    (
        "mkdir -p d/ d; echo rc=$?; ls -d d",
        "rc=0\nd\n",
        "",
        0,
    ),
    (
        "mkdir -pv a/b/c",
        "mkdir: created directory 'a'\n"
        "mkdir: created directory 'a/b'\n"
        "mkdir: created directory 'a/b/c'\n",
        "",
        0,
    ),
    (
        "mkdir -pv a/b/c a/b/d",
        "mkdir: created directory 'a'\n"
        "mkdir: created directory 'a/b'\n"
        "mkdir: created directory 'a/b/c'\n"
        "mkdir: created directory 'a/b/d'\n",
        "",
        0,
    ),
    (
        "mkdir -m 700 d; stat -c %a d",
        "700\n",
        "",
        0,
    ),
    (
        "mkdir -m 700 -p a/b; stat -c '%a %n' a a/b",
        "755 a\n700 a/b\n",
        "",
        0,
    ),
    (
        "mkdir -m x d; echo rc=$?",
        "rc=1\n",
        "mkdir: invalid mode 'x'\n",
        0,
    ),
    (
        "mkdir -m u+rwx,go= d; stat -c %a d",
        "700\n",
        "",
        0,
    ),
    (
        "printf x > f; mkdir -p f/x; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'f': Not a directory\n",
        0,
    ),
    (
        "printf x > f; mkdir f/x; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'f/x': Not a directory\n",
        0,
    ),
    (
        "printf x > f; mkdir f; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'f': File exists\n",
        0,
    ),
    (
        "printf x > f; mkdir -p f; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'f': File exists\n",
        0,
    ),
    (
        "mkdir ''; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory '': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p ''; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory '': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p ./x/../y; ls",
        "x\ny\n",
        "",
        0,
    ),
    (
        "mkdir -p x/./y; ls -R",
        ".:\nx\n\n./x:\ny\n\n./x/y:\n",
        "",
        0,
    ),
    (
        "mkdir x/../y; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'x/../y': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/../d/e; ls -R d",
        "d:\ne\n\nd/e:\n",
        "",
        0,
    ),
    (
        "mkdir nope/x; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'nope/x': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p a//b///c; ls -R a",
        "a:\nb\n\na/b:\nc\n\na/b/c:\n",
        "",
        0,
    ),
    (
        "mkdir -v d; mkdir -v d; echo rc=$?",
        "mkdir: created directory 'd'\nrc=1\n",
        "mkdir: cannot create directory 'd': File exists\n",
        0,
    ),
    (
        "mkdir --parents --verbose a/b",
        "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\n",
        "",
        0,
    ),
    (
        "mkdir --mode=755 d; stat -c %a d",
        "755\n",
        "",
        0,
    ),
    (
        "mkdir -Z d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir --bogus d; echo rc=$?",
        "rc=1\n",
        "mkdir: unrecognized option '--bogus'\n"
        "Try 'mkdir --help' for more information.\n",
        0,
    ),
    (
        "mkdir; echo rc=$?",
        "rc=1\n",
        "mkdir: missing operand\nTry 'mkdir --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p /data/abs/x; ls /data/abs",
        "x\n",
        "",
        0,
    ),
    (
        "ln -s nope dl; mkdir dl; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'dl': File exists\n",
        0,
    ),
    (
        "ln -s nope dl; mkdir -p dl; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'dl': File exists\n",
        0,
    ),
    (
        "mkdir t; ln -s t lt; mkdir -p lt/x; ls t",
        "x\n",
        "",
        0,
    ),
    (
        "mkdir t; ln -s t lt; mkdir lt; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'lt': File exists\n",
        0,
    ),
    (
        "mkdir t; ln -s t lt; mkdir -p lt; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_MKDIR)
async def test_mkdir_answers_as_gnu_coreutils(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: -p enters every typed name, a dangling link there
    # existing (EEXIST), a looping one ELOOP, a file ENOTDIR; -v names
    # each directory it made as typed; -m sets the mode of the named one.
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


GNU_MKDIR_REFUSALS = [
    (
        [
            ("mkdir", "/d/e", "EACCES"),
        ],
        "mkdir d; mkdir d/e; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("mkdir", "/d/e", "EACCES"),
        ],
        "mkdir d; mkdir -p d/e/f; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'd/e': Permission denied\n",
        0,
    ),
    (
        [
            ("mkdir", "/d/e/f", "EACCES"),
        ],
        "mkdir -p d/e; mkdir -pv d/e/f/g d/h; echo rc=$?; ls d",
        "mkdir: created directory 'd/h'\nrc=1\ne\nh\n",
        "mkdir: cannot create directory 'd/e/f': Permission denied\n",
        0,
    ),
    (
        [
            ("mkdir", "/d/e", "EACCES"),
        ],
        "mkdir d; mkdir -pv d/e/f; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_MKDIR_REFUSALS
)
async def test_mkdir_refusals_answer_as_gnu_does(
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
