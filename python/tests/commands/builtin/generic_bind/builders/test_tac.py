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

import errno
import logging
from dataclasses import replace

import pytest

from mirage.commands.builtin.generic_bind.builders.tac import _Ranged, _Unread
from mirage.io.spool import ByteSpool
from mirage.io.types import materialize
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


def test_tac_stdin(env):
    assert env.run("tac", stdin=b"a\nb\nc\n") == "c\nb\na\n"


def test_tac_file(env):
    env.create_file("f.txt", b"1\n2\n3\n")
    assert env.run("tac /data/f.txt") == "3\n2\n1\n"


def test_tac_reads_a_long_file_back_in_windows(env):
    env.create_file(
        "long.txt", "".join(f"{n}\n" for n in range(1, 30001)).encode()
    )
    out = env.run(
        "tac /data/long.txt | head -n 2; tac /data/long.txt | tail -n 1"
    )
    assert out == "30000\n29999\n1\n"


class _Counted(RAMVFS):
    """A RAM mount that keeps the range of every read of ``big``."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[tuple[int, int | None]] = []

    def read(self, path, offset=0, size=None):
        if path.virtual.endswith("/big"):
            self.asked.append((offset, size))
        return super().read(path, offset, size)


# tac reads an 8 MiB file back a window at a time, each window in one
# request that ends where the last began, 64 KiB twice and then four times
# larger, so the whole reversal costs six reads. A reader that stops after
# the first line leaves the rest unread: the first window, or the second
# too when the pipe has asked for it already.
@pytest.mark.asyncio
async def test_tac_reads_each_window_of_a_large_file_in_one_request():
    kib = 1024
    mib = 1024 * kib
    windows = [
        (8 * mib - 64 * kib, 64 * kib),
        (8 * mib - 128 * kib, 64 * kib),
        (8 * mib - 384 * kib, 256 * kib),
        (8 * mib - 1408 * kib, mib),
        (8 * mib - 5504 * kib, 4 * mib),
        (0, 8 * mib - 5504 * kib),
    ]
    body = b"".join(b"%07d\n" % n for n in range(1, mib + 1))
    vfs = _Counted()
    await vfs.write(PathSpec.from_str_path("/big"), body)
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("tac /data/big | wc -c")
        assert await io.stdout_str() == f"{len(body)}\n"
        assert vfs.asked == windows
        vfs.asked.clear()
        io = await ws.shell("tac /data/big | head -n 1")
        assert await io.stdout_str() == "1048576\n"
        assert vfs.asked in (windows[:1], windows[:2])
    finally:
        await ws.close()


class _Pinned(RAMVFS):
    """A RAM mount whose stat names a version and whose read takes one,
    keeping the version each read of ``big`` was handed."""

    def __init__(self) -> None:
        super().__init__()
        self.pins: list[str | None] = []

    async def stat(self, path):
        info = await super().stat(path)
        return replace(info, fingerprint="v1")

    def read(self, path, offset=0, size=None, version=None):
        if path.virtual.endswith("/big"):
            self.pins.append(version)
        return super().read(path, offset, size)


# Each window tac reads is held to the version of the stat it sized the
# file by, so a store that checks one fails the read (EIO) rather than
# splice two versions of the file.
@pytest.mark.asyncio
async def test_tac_holds_each_window_to_the_version_it_sized_the_file_by():
    body = b"".join(b"%07d\n" % n for n in range(1, 40001))
    vfs = _Pinned()
    await vfs.write(PathSpec.from_str_path("/big"), body)
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("tac /data/big | wc -c")
        assert await io.stdout_str() == f"{len(body)}\n"
        assert vfs.pins == ["v1", "v1", "v1"]
    finally:
        await ws.close()


def test_tac_reports_a_missing_operand_and_goes_on(env):
    env.create_file("f.txt", b"1\n2\n")
    assert env.run("tac /data/nosuch /data/f.txt") == "2\n1\n"


# A file that shrank after tac measured it reads back short where tac emits
# a range it no longer holds, which fails the operand as a short read does,
# rather than writing fewer bytes and exiting 0.
@pytest.mark.asyncio
async def test_a_range_emitted_short_fails_its_operand():
    async with ByteSpool() as errors:
        ranged = _Ranged(
            _shrunk, PathSpec.from_str_path("/data/f"), 1000, errors
        )
        served = await ranged.serve(
            {"op": "emit", "offset": 0, "size": 1000}, b""
        )
        with pytest.raises(_Unread) as failed:
            await materialize(served.output)
    assert failed.value.error.errno == errno.EIO


async def _shrunk(path, offset=0, size=None):
    yield (b"x" * 990)[offset : offset + size]


class _ModedRAM(RAMVFS):
    """A RAM mount that reports permission bits, as a disk does, and
    refuses the read of ``locked``."""

    async def stat(self, path):
        info = await super().stat(path)
        return replace(info, mode=0o200)

    def read(self, path, offset=0, size=None):
        if path.virtual.endswith("/locked"):
            return _refused(path)
        return super().read(path, offset, size)


async def _refused(path):
    raise PermissionError(errno.EACCES, "Permission denied", path.virtual)
    yield b""


# An empty file on a store with permission bits may still refuse its read,
# and a disk's named pipe stats as an empty file: tac opens either and
# reads it through rather than reversing no bytes, as GNU's does.
@pytest.mark.asyncio
async def test_tac_opens_an_empty_file_a_store_may_refuse():
    vfs = _ModedRAM()
    await vfs.write(PathSpec.from_str_path("/locked"), b"")
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("tac /data/locked; echo rc=$?")
        assert await io.stdout_str() == "rc=1\n"
        assert await io.stderr_str() == (
            "tac: failed to open '/data/locked' for reading: "
            "Permission denied\n"
        )
    finally:
        await ws.close()


class _GoesAfterItsFirstStat(RAMVFS):
    """A RAM mount whose ``gone`` another writer removes right after its
    first stat."""

    async def stat(self, path):
        info = await super().stat(path)
        if path.virtual.endswith("/gone"):
            await super().unlink(path)
        return info


# tac checks its operands, then measures each it reads where the engine
# asks against a stat that asks the store now, which meets the removal of
# ``gone``: that operand fails in its turn, as a file that went before it
# was opened does, and the rest are still read.
@pytest.mark.asyncio
async def test_an_operand_removed_before_it_is_measured_fails_alone(caplog):
    vfs = _GoesAfterItsFirstStat()
    await vfs.write(PathSpec.from_str_path("/gone"), b"x\ny\n")
    await vfs.mkdir(PathSpec.from_str_path("/d"))
    for n in (1, 2):
        await vfs.write(PathSpec.from_str_path(f"/d/f{n}"), f"{n}\n".encode())
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    logger = "mirage.commands.builtin.generic_bind.builders.tac"
    try:
        with caplog.at_level(logging.DEBUG, logger=logger):
            io = await ws.shell("tac /data/gone /data/d/f1 /data/d/f2")
            assert await io.stdout_str() == "1\n2\n"
        assert await io.stderr_str() == (
            "tac: failed to open '/data/gone' for reading: "
            "No such file or directory\n"
        )
    finally:
        await ws.close()
    assert [
        record.levelno
        for record in caplog.records
        if record.name == logger
        and "went before it was measured" in (record.getMessage())
    ] == [logging.DEBUG]
