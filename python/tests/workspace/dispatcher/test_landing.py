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
import errno
import inspect
from dataclasses import replace
from functools import partial
from unittest.mock import patch

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.staged.stage import Stage
from mirage.context import Caller, current_caller
from mirage.errors.types import InvalidNameError, QuotaExceededError
from mirage.types import MountMode, PathSpec
from mirage.utils.stat_view import ident
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.dispatcher import Dispatcher
from tests.fixtures.dispatched_ops import path_of


def _staged() -> tuple[Workspace, RAMVFS]:
    ram = RAMVFS()
    return (
        Workspace({"/data": ram}, mode=MountMode.WRITE, write="staged"),
        ram,
    )


def _unit(ws: Workspace) -> tuple[Stage, Caller]:
    stage = ws._registry.open_stage()
    assert stage is not None
    return stage, current_caller().changed({"stage": stage})


@pytest.mark.asyncio
async def test_a_staged_unit_holds_its_writes_and_alone_reads_them():
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    outside = current_caller()
    try:
        await dispatch("write", path_of("/data/a"), caller=unit, data=b"held")
        with pytest.raises(FileNotFoundError):
            await dispatch("read", path_of("/data/a"), caller=outside)
        listing, _ = await dispatch(
            "readdir", path_of("/data"), caller=outside
        )
        assert listing == []
        got, _ = await dispatch("read", path_of("/data/a"), caller=unit)
        listing, _ = await dispatch("readdir", path_of("/data"), caller=unit)
        row, _ = await dispatch("stat", path_of("/data/a"), caller=unit)
        assert (got, listing, row.size) == (b"held", ["/data/a"], 4)
        await ws._registry.write_out(stage, unit)
        got, _ = await dispatch("read", path_of("/data/a"), caller=outside)
        assert got == b"held"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_two_units_appending_to_one_file_both_keep_their_bytes():
    # An append holds only what it adds, so it lands as an append: the
    # later landing keeps the earlier one's line instead of writing back
    # the file as it read it.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.write("/data/log", b"0\n")
    first, one = _unit(ws)
    second, two = _unit(ws)
    try:
        await dispatch("append", path_of("/data/log"), caller=one, data=b"1\n")
        await dispatch("append", path_of("/data/log"), caller=two, data=b"2\n")
        seen, _ = await dispatch("read", path_of("/data/log"), caller=one)
        row, _ = await dispatch("stat", path_of("/data/log"), caller=one)
        assert (seen, row.size) == (b"0\n1\n", 4)
        await ws._registry.write_out(second, two)
        await ws._registry.write_out(first, one)
        assert await ws.vfs.read("/data/log") == b"0\n2\n1\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_folder_change_lands_the_held_files_it_touches_first():
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.mkdir("/data/d")
    stage, unit = _unit(ws)
    try:
        await dispatch("write", path_of("/data/d/f"), caller=unit, data=b"x")
        await dispatch("write", path_of("/data/g"), caller=unit, data=b"y")
        await dispatch(
            "rename", path_of("/data/d"), caller=unit, dst=path_of("/data/e")
        )
        assert [held.path.virtual for held in stage.files()] == ["/data/g"]
        assert await ws.vfs.read("/data/e/f") == b"x"
        assert not await ws.vfs.exists("/data/g")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_write_is_refused_as_the_store_would_refuse_it():
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.mkdir("/data/d")
    await ws.vfs.write("/data/f", b"file")
    stage, unit = _unit(ws)
    try:
        with pytest.raises(IsADirectoryError):
            await dispatch("write", path_of("/data/d"), caller=unit, data=b"x")
        with pytest.raises(FileNotFoundError):
            await dispatch(
                "write", path_of("/data/none/f"), caller=unit, data=b"x"
            )
        with pytest.raises(NotADirectoryError):
            await dispatch(
                "write", path_of("/data/f/g"), caller=unit, data=b"x"
            )
        with pytest.raises(FileNotFoundError):
            await dispatch(
                "truncate",
                path_of("/data/gone"),
                caller=unit,
                length=0,
                no_create=True,
            )
        assert not stage
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_unit_rewrites_what_the_store_holds_as_the_syscall_would():
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.write("/data/f", b"abcdef")
    stage, unit = _unit(ws)
    try:
        await dispatch(
            "pwrite", path_of("/data/f"), caller=unit, data=b"XY", offset=2
        )
        await dispatch("truncate", path_of("/data/f"), caller=unit, length=5)
        await dispatch("append", path_of("/data/f"), caller=unit, data=b"!")
        await dispatch("create", path_of("/data/f"), caller=unit)
        got, _ = await dispatch("read", path_of("/data/f"), caller=unit)
        assert got == b"abXYe!"
        assert await ws.vfs.read("/data/f") == b"abcdef"
        await ws._registry.write_out(stage, unit)
        assert await ws.vfs.read("/data/f") == b"abXYe!"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_store_shortcut_read_gives_way_to_what_a_unit_holds():
    # The store's own first_lines would answer from the bytes it has, not
    # the ones the unit holds, so it answers None and the caller reads.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.write("/data/a", b"old\n")
    _, unit = _unit(ws)
    try:
        await dispatch(
            "write", path_of("/data/a"), caller=unit, data=b"1\n2\n"
        )
        first, _ = await dispatch(
            "first_lines", path_of("/data/a"), caller=unit, n=1
        )
        assert first is None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_unit_lands_its_files_in_one_batch_on_a_store_that_takes_one():
    ws, ram = _staged()
    dispatch = ws._dispatcher.dispatch
    requests: list[list[str]] = []
    batch_write = ram.batch_write

    async def counted(files: list[tuple[PathSpec, bytes]]) -> None:
        requests.append([p.virtual for p, _ in files])
        await batch_write(files)

    ram.batch_write = counted  # type: ignore[method-assign]
    stage, unit = _unit(ws)
    try:
        for name in ("a", "b", "c"):
            await dispatch(
                "write", path_of(f"/data/{name}"), caller=unit, data=b"x"
            )
        await ws._registry.write_out(stage, unit)
        assert [sorted(r) for r in requests] == [
            ["/data/a", "/data/b", "/data/c"]
        ]
        assert sorted(await ws.vfs.readdir("/data")) == [
            "/data/a",
            "/data/b",
            "/data/c",
        ]
    finally:
        await ws.close()


class _TextNames(RAMVFS):
    byte_names = False


@pytest.mark.asyncio
async def test_a_unit_refuses_a_name_its_store_cannot_hold_as_it_writes():
    ws = Workspace(
        {"/data": _TextNames()}, mode=MountMode.WRITE, write="staged"
    )
    stage, unit = _unit(ws)
    write = partial(ws._dispatcher.dispatch, "write", caller=unit, data=b"x")
    try:
        with pytest.raises(InvalidNameError):
            await write(path_of("/data/n\udcff"))
        with pytest.raises(FileNotFoundError):
            await write(path_of("/data/d\udcff/n"))
        await write(path_of("/data/a"))
        await ws._registry.write_out(stage, unit)
        assert await ws.vfs.readdir("/data") == ["/data/a"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_name_its_store_cannot_hold_stays_out_of_a_batch_of_writes():
    # One file of the copy is refused by itself and the others still land.
    ws = Workspace({"/r": RAMVFS(), "/t": _TextNames()}, mode=MountMode.EXEC)
    try:
        io = await ws.shell(
            "mkdir /r/d; cd /r/d; touch a $'n\\xff' z; cp -r /r/d /t/d; ls /t/d"
        )
        assert await io.materialize_stdout() == b"a\nz\n"
        assert await io.materialize_stderr() == (
            b"cp: cannot create regular file '/t/d/n\xff': Invalid argument\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_made_after_its_unit_ended_lands_at_once():
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    try:
        stage.close()
        await dispatch("write", path_of("/data/late"), caller=unit, data=b"z")
        assert not stage
        assert await ws.vfs.read("/data/late") == b"z"
    finally:
        await ws.close()


def test_a_staged_mount_answers_no_copy_of_its_store():
    # cp then reads and writes, and the write is held like any other.
    ws, _ = _staged()
    mount = ws._registry.try_mount_for("/data/x")
    assert mount is not None
    assert {"copy", "dir_copy"}.isdisjoint(mount.calls)
    assert "write" in mount.calls


@pytest.mark.asyncio
async def test_two_appends_at_once_in_one_unit_both_keep_their_bytes(
    monkeypatch,
):
    # Each write of a held file builds on what the one before it left,
    # however the two interleave: the store's stat yields, as a remote
    # one's does, so the second starts before the first holds its bytes.
    holdable = Dispatcher._holdable

    async def slow(self, call, path):
        await asyncio.sleep(0)
        return await holdable(self, call, path)

    monkeypatch.setattr(Dispatcher, "_holdable", slow)
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    try:
        await asyncio.gather(
            dispatch("append", path_of("/data/log"), caller=unit, data=b"1\n"),
            dispatch("append", path_of("/data/log"), caller=unit, data=b"2\n"),
        )
        got, _ = await dispatch("read", path_of("/data/log"), caller=unit)
        assert sorted(got.splitlines()) == [b"1", b"2"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_write_at_a_negative_offset_is_einval():
    # The store refuses it, so the stage does too, rather than cut bytes
    # from the end.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.write("/data/f", b"abcdef")
    stage, unit = _unit(ws)
    try:
        for name, kwargs in (
            ("pwrite", {"data": b"XY", "offset": -2}),
            ("truncate", {"length": -1}),
        ):
            with pytest.raises(OSError) as raised:
                await dispatch(name, path_of("/data/f"), caller=unit, **kwargs)
            assert raised.value.errno == errno.EINVAL
        assert not stage
    finally:
        await ws.close()


class DrippedRAM(RAMVFS):
    """A RAM mount that streams a read a byte at a time and counts what it
    hands out, so a test can tell how far a read went."""

    def __init__(self) -> None:
        super().__init__()
        self.handed = 0

    def read(self, path, offset=0, size=None):
        source = super().read(path, offset, size)

        async def drip():
            data = await source if inspect.isawaitable(source) else source
            whole = (
                data
                if isinstance(data, bytes)
                else b"".join([chunk async for chunk in data])
            )
            for byte in whole:
                self.handed += 1
                yield bytes([byte])

        return drip()


@pytest.mark.asyncio
async def test_a_rewrite_reads_a_file_of_no_size_only_up_to_the_room():
    # The store answers no size, so the file is read, but no further than
    # the room: past it the pwrite is EDQUOT, the rest never pulled.
    vfs = DrippedRAM()
    vfs._store.files["/f"] = b"x" * 64
    ws = Workspace(
        {"/data": vfs},
        mode=MountMode.WRITE,
        write="staged",
        cache=CacheConfig(limit=0, staged_limit=8),
    )
    dispatch = ws._dispatcher.dispatch
    stored_stat = Dispatcher._stored_stat

    async def unsized(self, mount, path):
        row = await stored_stat(self, mount, path)
        return None if row is None else replace(row, size=None)

    stage, unit = _unit(ws)
    try:
        await dispatch("append", path_of("/data/f"), caller=unit, data=b"a")
        vfs.handed = 0
        with (
            patch.object(Dispatcher, "_stored_stat", unsized),
            pytest.raises(QuotaExceededError),
        ):
            await dispatch(
                "pwrite", path_of("/data/f"), caller=unit, data=b"X", offset=0
            )
        assert vfs.handed <= 9
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_append_lands_once_for_changes_at_once():
    # Two changes that touch a held append land it once, and an append
    # made while it lands builds on what the landing left: the file is
    # held for the landing from the moment it is chosen.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    serial = Dispatcher._serial_write
    landing = asyncio.Event()

    async def slow(self, call, mount):
        if call.names_held:
            landing.set()
            await asyncio.sleep(0.02)
        await serial(self, call, mount)

    try:
        await dispatch(
            "append", path_of("/data/log"), caller=unit, data=b"x\n"
        )
        with patch.object(Dispatcher, "_serial_write", slow):
            touches = [
                asyncio.create_task(
                    dispatch("setattr", path_of("/data/log"), caller=unit)
                )
                for _ in range(2)
            ]
            await landing.wait()
            await dispatch(
                "append", path_of("/data/log"), caller=unit, data=b"y\n"
            )
            await asyncio.gather(*touches)
        await ws._registry.write_out(stage, unit)
        got, _ = await dispatch("read", path_of("/data/log"))
        assert got == b"x\ny\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_write_keeps_each_chunk_as_it_came():
    # A producer that reuses its buffer does not change what is held.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    _, unit = _unit(ws)
    buffer = bytearray(b"A")

    async def body():
        yield buffer
        buffer[0] = ord("B")
        yield buffer

    try:
        await dispatch("write", path_of("/data/a"), caller=unit, data=body())
        got, _ = await dispatch("read", path_of("/data/a"), caller=unit)
        assert got == b"AB"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_write_its_unit_outlived_lands_at_once():
    # The unit ended while the stream was read: the write is late, so it
    # lands at once and holds nothing in the ended unit.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    pulled = asyncio.Event()
    gate = asyncio.Event()

    async def body():
        yield b"a"
        pulled.set()
        await gate.wait()
        yield b"b"

    try:
        writing = asyncio.create_task(
            dispatch("write", path_of("/data/a"), caller=unit, data=body())
        )
        await pulled.wait()
        stage.close()
        await ws._registry.write_out(stage, unit)
        gate.set()
        await writing
        got, _ = await dispatch("read", path_of("/data/a"))
        assert (got, bool(stage)) == (b"ab", False)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_two_landings_of_one_held_file_write_it_once():
    # Under its name a landing writes only a file the stage still holds,
    # and gives it up before the name, so the second finds it gone.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    try:
        await dispatch(
            "append", path_of("/data/log"), caller=unit, data=b"x\n"
        )
        files = stage.files()
        await asyncio.gather(
            ws._dispatcher.write_out(stage, unit, files),
            ws._dispatcher.write_out(stage, unit, files),
        )
        got, _ = await dispatch("read", path_of("/data/log"))
        assert got == b"x\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_landing_notes_each_file_it_writes():
    # A read-ahead batch built after the write was held still holds the
    # store's old bytes; the landing's note keeps it from handing them out.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    try:
        await dispatch("write", path_of("/data/a"), caller=unit, data=b"new")
        changes = ws._registry.changes
        count = changes.count
        assert not changes.reached_since(count, ["/data/a"])
        await ws._registry.write_out(stage, unit)
        assert changes.reached_since(count, ["/data/a"])
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_file_lands_only_on_the_mount_that_held_it():
    # The prefix was mounted again on another backend after the write was
    # held: the write was admitted for the first one, so it lands nowhere.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    stage, unit = _unit(ws)
    replacement = RAMVFS()
    try:
        await dispatch("write", path_of("/data/a"), caller=unit, data=b"held")
        await ws.unmount("/data")
        ws.add_mount("/data", replacement, MountMode.WRITE, write="staged")
        with pytest.raises(FileNotFoundError):
            await ws._registry.write_out(stage, unit)
        assert replacement._store.files == {}
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_file_stats_through_the_namespace():
    # A held file's stat gains what a stored one's does: the attributes
    # the namespace keeps for it and its mount's device.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.write("/data/f", b"abc")
    await ws.namespace.set_attrs("/data/f", uid=4242)
    _, unit = _unit(ws)
    try:
        await dispatch("write", path_of("/data/f"), caller=unit, data=b"held!")
        row, _ = await dispatch("stat", path_of("/data/f"), caller=unit)
        assert (row.size, row.uid, row.dev) == (5, 4242, ident("/data/"))
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_write_that_writes_its_own_file_does_not_wait():
    # The stream is read before the write waits its turn on the file, so
    # an append the stream makes to the same file goes first, not into a
    # wait on the write that pulls it.
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    _, unit = _unit(ws)

    async def body():
        await dispatch(
            "append", path_of("/data/f"), caller=unit, data=b"inner\n"
        )
        yield b"outer\n"

    try:
        await asyncio.wait_for(
            dispatch("append", path_of("/data/f"), caller=unit, data=body()),
            5,
        )
        got, _ = await dispatch("read", path_of("/data/f"), caller=unit)
        assert got == b"inner\nouter\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("sized", [True, False], ids=["sized", "unsized"])
async def test_a_pwrite_after_an_append_counts_the_stored_file(sized):
    # A unit that only appended holds the bytes it added, not the file:
    # the store's file counts too, so a pwrite past the room is refused
    # before its rewrite is made, from the store's size or, when the store
    # answers none, from the bytes read.
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        write="staged",
        cache=CacheConfig(limit=0, staged_limit=8),
    )
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.write("/data/f", b"01234567")
    stored_stat = Dispatcher._stored_stat

    async def unsized(self, mount, path):
        row = await stored_stat(self, mount, path)
        return None if row is None else replace(row, size=None)

    rewrite_base = Dispatcher._rewrite_base
    read: list[str] = []

    async def reading(self, held, row, mount, path, *args):
        read.append(path.virtual)
        return await rewrite_base(self, held, row, mount, path, *args)

    stage, unit = _unit(ws)
    try:
        await dispatch("append", path_of("/data/f"), caller=unit, data=b"a")
        with (
            patch.object(
                Dispatcher,
                "_stored_stat",
                stored_stat if sized else unsized,
            ),
            patch(
                "mirage.workspace.dispatcher.dispatcher.rewritten",
                side_effect=AssertionError("the rewrite was made"),
            ),
            patch.object(Dispatcher, "_rewrite_base", reading),
            pytest.raises(QuotaExceededError),
        ):
            await dispatch(
                "pwrite", path_of("/data/f"), caller=unit, data=b"X", offset=0
            )
        assert read == ([] if sized else ["/data/f"])
        held = stage.held("/data/f")
        assert held is not None
        assert (held.data, held.appended) == (b"a", True)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_unit_lists_its_held_files_under_the_link_it_lists():
    ws, _ = _staged()
    dispatch = ws._dispatcher.dispatch
    await ws.vfs.mkdir("/data/sub")
    await ws.vfs.write("/data/sub/old", b"o")
    await ws.vfs.symlink("/data/link", "/data/sub")
    _, unit = _unit(ws)
    try:
        await dispatch(
            "write", path_of("/data/sub/new"), caller=unit, data=b"n"
        )
        listing, _ = await dispatch(
            "readdir", path_of("/data/link"), caller=unit
        )
        assert sorted(listing) == ["/data/link/new", "/data/link/old"]
        listing, _ = await dispatch(
            "readdir", path_of("/data/sub"), caller=unit
        )
        assert sorted(listing) == ["/data/sub/new", "/data/sub/old"]
    finally:
        await ws.close()
