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
import io
import struct

import pytest

pytest.importorskip("wasmtime")

import wasmtime

from mirage import MountMode, Workspace
from mirage.context import reset_caller, set_current_session
from mirage.policy import Deny, Policy
from mirage.runtime.files import Descriptor, RuntimeFiles
from mirage.runtime.handles.chunked import ChunkedHandle
from mirage.runtime.handles.mode import OpenMode
from mirage.runtime.resolver import PrefixResolver
from mirage.runtime.wasm import fs
from mirage.runtime.wasm.constants import (
    FST_ATIM,
    FST_ATIM_NOW,
    FST_MTIM,
    FST_MTIM_NOW,
    LOOKUP_SYMLINK_FOLLOW,
    RIGHT_FD_READ,
)
from mirage.runtime.wasm.errors import EINVAL, EIO, ENOENT
from mirage.runtime.wasm.execution import epoch_engine
from mirage.runtime.wasm.files import WasiFiles
from mirage.runtime.wasm.fs import (
    FdEntry,
    WasiFs,
    _call_guarded,
    _spec,
    _stamp,
    install_wasi_fs,
    unpack_iovs,
)
from mirage.utils.stat_view import ident, mtime_ns
from mirage.vfs.ram import RAMVFS

# End-to-end host-function behavior (path_open buffering, fd table,
# errno answers inside a real guest) is covered by the live wasi and
# quickjs batteries; this file guards the ABI table itself.


def test_spec_names_all_resolve_to_methods_with_matching_arity():
    for name, (params, results) in _spec().items():
        method = getattr(WasiFs, name)
        # self + caller + one parameter per wasm value type.
        arity = len(inspect.signature(method).parameters)
        assert arity == len(params) + 2, name
        assert len(results) == (0 if name == "proc_exit" else 1), name


def test_spec_covers_every_fs_import_of_the_shipped_guests():
    # python.wasm imports 28 preview1 fs functions; qjs-wasi.wasm a
    # 16-function subset. fd_renumber is shadowed too (dup2 support).
    assert len(_spec()) == 33


def _dropped(data: bytes) -> None:
    pass


def _raising(exc):
    """A host function double that fails with `exc`.

    Args:
        exc (BaseException): what the call raises.
    """

    def fn(caller, *args):
        raise exc

    return fn


def test_guarded_call_maps_an_fs_error_to_its_errno():
    assert _call_guarded(_raising(FileNotFoundError("x")), None) == ENOENT
    assert _call_guarded(_raising(ValueError("row too large")), None) == EINVAL


def test_guarded_call_answers_eio_for_an_upstream_failure():
    # One record a remote API refuses must fail the guest's call on it,
    # not trap the whole run the guest could have finished without it.
    upstream = RuntimeError("upstream 502 Bad Gateway")
    assert _call_guarded(_raising(upstream), None) == EIO


def test_stamp_omits_a_field_no_flag_selected():
    # Neither bit set is utimensat's UTIME_OMIT: leave that stamp alone.
    assert _stamp(0, FST_MTIM, FST_MTIM_NOW, 5_000_000_000, 1.0) is None


def test_stamp_reads_the_argument_as_nanoseconds():
    assert (
        _stamp(FST_MTIM, FST_MTIM, FST_MTIM_NOW, 200_123_456_789, 1.0)
        == "1970-01-01T00:03:20.123456789Z"
    )


def test_stamp_now_wins_over_the_argument():
    # preview1 has both bits, and *_NOW means ignore the value entirely.
    both = FST_ATIM | FST_ATIM_NOW
    assert (
        _stamp(both, FST_ATIM, FST_ATIM_NOW, 200_000_000_000, 100.0)
        == "1970-01-01T00:01:40.000000000Z"
    )


def test_stamp_reads_only_its_own_half_of_the_flags():
    assert _stamp(FST_ATIM, FST_MTIM, FST_MTIM_NOW, 1, 1.0) is None
    assert _stamp(FST_MTIM, FST_ATIM, FST_ATIM_NOW, 1, 1.0) is None


def test_install_wasi_fs_locks_the_callback_slab_before_its_funcs(monkeypatch):
    engine = epoch_engine()
    linker = wasmtime.Linker(engine)
    linker.define_wasi()
    store = wasmtime.Store(engine)
    order: list[str] = []
    monkeypatch.setattr(fs, "install_slab_lock", lambda: order.append("lock"))
    real_func = fs.Func

    def counting_func(*args, **kwargs):
        order.append("func")
        return real_func(*args, **kwargs)

    monkeypatch.setattr(fs, "Func", counting_func)
    install_wasi_fs(
        linker,
        store,
        WasiFs(WasiFiles(), None, output=_dropped, errors=_dropped),
    )
    assert order[0] == "lock"
    assert order.count("lock") == 1
    assert order.count("func") == len(_spec())


def test_the_host_descriptor_keeps_no_more_than_its_room():
    asked: list[bytes] = []

    def ask(line: bytes) -> bytes:
        asked.append(line)
        return b"ok"

    host = WasiFs(
        WasiFiles(), None, output=_dropped, errors=_dropped, ask=ask, room=10
    )
    host._asked(b"abc\n")
    with pytest.raises(OSError) as full:
        host._asked(b"x" * 8)
    assert full.value.errno == errno.EFBIG
    host._asked(b"d\n")
    assert asked == [b"abc", b"d"]
    assert host._answered(100) == b"ok\nok\n"


def test_an_answer_past_the_room_is_refused_with_the_lines_after_it():
    asked: list[bytes] = []

    def ask(line: bytes) -> bytes:
        asked.append(line)
        return b"x" * 9 if line == b"big" else b"ok"

    host = WasiFs(
        WasiFiles(), None, output=_dropped, errors=_dropped, ask=ask, room=10
    )
    with pytest.raises(OSError) as full:
        host._asked(b"a\nbig\nc\n")
    assert full.value.errno == errno.EFBIG
    assert asked == [b"a", b"big"]
    assert host._answered(100) == b"ok\n"


def test_a_full_host_descriptor_reclaims_partial_reads_and_keeps_utf8_bytes():
    chunk = 64 * 1024
    reply = b"x" * (chunk - 1) + "🌐".encode() + b"y" * (chunk - 4)
    host = WasiFs(
        WasiFiles(),
        None,
        output=_dropped,
        errors=_dropped,
        ask=lambda line: reply if line == b"large" else line,
        room=2 * chunk,
    )
    host._asked(b"large\n")
    assert host._answered(0) == b""
    with pytest.raises(OSError) as full:
        host._asked(b"more\n")
    assert full.value.errno == errno.EFBIG
    first = host._answered(chunk)
    assert isinstance(first, bytes)
    assert first == reply[:chunk]
    host._asked(b"more\n")
    assert host._answered(chunk) == reply[chunk:] + b"\n"
    assert host._answered(chunk) == b"more\n"
    assert host._answered(chunk) == b""
    host._asked(b"large\n")
    assert host._answered(2 * chunk) == reply + b"\n"


def test_unpack_iovs_decodes_pointer_length_pairs():
    raw = struct.pack("<IIII", 16, 128, 4096, 64)
    assert unpack_iovs(raw, 2) == [(16, 128), (4096, 64)]


@pytest.mark.parametrize("positioned", [False, True], ids=["read", "pread"])
def test_short_read_across_guest_buffers(monkeypatch, positioned):
    body = b"abcdef"
    local = ChunkedHandle(
        "/f", len(body), lambda offset, size: body[offset : offset + size]
    )
    wasi = WasiFs(WasiFiles(), None, output=_dropped, errors=_dropped)
    entry = FdEntry(kind="file", local=local, pos=1 if positioned else 2)
    fd = wasi._fds.add(entry)
    vectors = [(16, 2), (32, 0), (48, 3), (64, 1)]
    writes = {}
    monkeypatch.setattr(wasi, "_iovs", lambda *args: vectors)
    monkeypatch.setattr(
        wasi, "_store", lambda caller, at, data: writes.__setitem__(at, data)
    )

    if positioned:
        assert wasi.fd_pread(None, fd, 0, len(vectors), 2, 8) == 0
        assert entry.position == 1
    else:
        assert wasi.fd_read(None, fd, 0, len(vectors), 8) == 0
        assert entry.position == len(body)
    assert writes == {16: b"cd", 48: b"ef", 8: struct.pack("<I", 4)}


class _RefusingRAM(RAMVFS):
    """A mount that takes no write once ``refused`` is set."""

    refused = False

    async def pwrite(self, *args, **kwargs):
        if self.refused:
            raise NotImplementedError("pwrite is not supported")
        return await super().pwrite(*args, **kwargs)


_READ_WRITE = OpenMode(
    readable=True,
    writable=True,
    truncate=False,
    append=False,
    create=False,
    exclusive=False,
    binary=True,
)


def _wasi_over_ram(
    vfs: RAMVFS | None = None, body: bytes = b""
) -> tuple[Workspace, WasiFs, int, Descriptor]:
    ws = Workspace({"/data/": vfs or RAMVFS()}, mode=MountMode.WRITE)
    asyncio.run(ws.vfs.write("/data/f.txt", body))
    files = RuntimeFiles(
        ws.vfs.dispatch, asyncio.new_event_loop(), files=ws.vfs
    )
    view = WasiFiles(files=files)
    wasi_fs = WasiFs(view, b"", output=_dropped, errors=_dropped)
    desc = view.open("/data/f.txt", _READ_WRITE)
    assert desc is not None
    fd = wasi_fs._fds.add(
        FdEntry(kind="file", file=desc, opened="/data/f.txt")
    )
    return ws, wasi_fs, fd, desc


def test_close_all_reports_a_landing_the_mount_cannot_take():
    vfs = _RefusingRAM()
    _, wasi_fs, _, desc = _wasi_over_ram(vfs)
    desc.write(b"kept")
    vfs.refused = True
    (failure,) = wasi_fs.close_all()
    assert failure.startswith("/data/f.txt: ")


def _refuse_read(*args, **kwargs):
    raise PermissionError(errno.EACCES, "no read")


def test_a_read_that_fails_as_a_name_goes_fails_the_reads_after(monkeypatch):
    # The removal goes ahead, but the bytes it could not keep are not an
    # empty file, nor the next file the name is given: every read after
    # it reports why.
    ws, wasi_fs, fd, desc = _wasi_over_ram(body=b"body")
    monkeypatch.setattr(ws.vfs, "read", _refuse_read)
    wasi_fs._fs.unlink("/data/f.txt")
    monkeypatch.undo()
    asyncio.run(ws.vfs.write("/data/f.txt", b"other"))
    with pytest.raises(PermissionError):
        desc.read(4)


def test_fd_sync_lands_what_a_file_owes_before_its_close():
    ws, wasi_fs, fd, handle = _wasi_over_ram()
    handle.write(b"synced")
    assert wasi_fs.fd_sync(None, fd) == 0
    assert asyncio.run(ws.vfs.read("/data/f.txt")) == b"synced"
    handle.write(b"!")
    assert wasi_fs.fd_close(None, fd) == 0
    assert asyncio.run(ws.vfs.read("/data/f.txt")) == b"synced!"


def test_fd_filestat_set_times_stamps_after_the_writes_land():
    ws, wasi_fs, fd, handle = _wasi_over_ram()
    handle.write(b"body")
    stamp = 981173107 * 1_000_000_000
    assert wasi_fs.fd_filestat_set_times(None, fd, 0, stamp, FST_MTIM) == 0
    assert wasi_fs.fd_close(None, fd) == 0
    assert asyncio.run(ws.vfs.read("/data/f.txt")) == b"body"
    assert mtime_ns(asyncio.run(ws.vfs.stat("/data/f.txt"))) == stamp


def test_set_times_lands_every_fd_on_the_file_first():
    ws, wasi_fs, fd, handle = _wasi_over_ram()
    other = wasi_fs._fs.open("/data/f.txt", _READ_WRITE)
    assert other is not None
    other.write(b"other")
    other_fd = wasi_fs._fds.add(
        FdEntry(kind="file", file=other, opened="/data/f.txt")
    )
    stamp = 981173107 * 1_000_000_000
    assert wasi_fs.fd_filestat_set_times(None, fd, 0, stamp, FST_MTIM) == 0
    assert wasi_fs.fd_close(None, other_fd) == 0
    assert mtime_ns(asyncio.run(ws.vfs.stat("/data/f.txt"))) == stamp


def test_two_fds_land_in_the_order_they_wrote():
    ws, wasi_fs, fd, first = _wasi_over_ram(body=b"0000")
    second = wasi_fs._fs.open("/data/f.txt", _READ_WRITE)
    assert second is not None
    later = wasi_fs._fds.add(
        FdEntry(kind="file", file=second, opened="/data/f.txt")
    )
    first.write(b"AAAA")
    second.write(b"BB")
    assert wasi_fs.fd_close(None, later) == 0
    assert wasi_fs.fd_close(None, fd) == 0
    assert asyncio.run(ws.vfs.read("/data/f.txt")) == b"BBAA"


class _RetainedPolicy(Policy):
    def __init__(self):
        self.stage = None
        self.reads = []

    async def pre_vfs(self, ctx):
        if ctx.call.name == "read":
            self.reads.append(("pre", None))
            if self.stage == "pre":
                return Deny("read sealed")
        return None

    async def post_vfs(self, ctx):
        if ctx.call.name == "read":
            self.reads.append(("post", ctx.result))
            if self.stage == "post":
                return Deny("result sealed")
        return None


@pytest.mark.parametrize("restriction", ["hide", "pre", "post"])
@pytest.mark.parametrize("vectored", [False, True])
def test_wasi_open_wires_retained_read_checks(
    restriction, vectored, monkeypatch
):
    path = "/data/f"
    policy = _RetainedPolicy()
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[policy]
    )
    loop = asyncio.new_event_loop()
    loop.run_until_complete(ws.vfs.write(path, b"secret"))
    token = set_current_session(ws.create_session("reader"))
    prefixes = ["/data/"]
    files = RuntimeFiles(
        ws.vfs.dispatch,
        loop,
        PrefixResolver(lambda: prefixes),
        files=ws.vfs,
    )
    view = WasiFiles(files=files)
    wasi = WasiFs(
        view, io.BytesIO(b"stdin").read, output=_dropped, errors=_dropped
    )
    memory = {}
    monkeypatch.setattr(wasi, "_path_arg", lambda *args: path)
    monkeypatch.setattr(
        wasi, "_store", lambda caller, at, data: memory.__setitem__(at, data)
    )
    iovs = [(16, 1)]
    monkeypatch.setattr(wasi, "_iovs", lambda *args: iovs)
    try:
        assert (
            wasi.path_open(
                None, 3, LOOKUP_SYMLINK_FOLLOW, 0, 0, 0, RIGHT_FD_READ, 0, 0, 0
            )
            == 0
        )
        fd = struct.unpack("<I", memory[0])[0]
        assert wasi.fd_read(None, fd, 0, 1, 8) == 0
        assert memory[16] == b"s"
        assert policy.reads == [("pre", None), ("post", b"secret")]
        if restriction == "hide":
            loop.run_until_complete(
                ws.set_session_profile("reader", {"paths": {"hide": [path]}})
            )
        else:
            policy.stage = restriction
        memory.clear()
        iovs[:] = [(16, 1), (32, 1)] if vectored else [(16, 2)]
        with pytest.raises(OSError):
            wasi.fd_read(None, fd, 0, 1, 8)
        assert memory == {}
        assert wasi._fds.get(fd).file.pos == 1
        # stdin is a delivered input stream, not a mounted file.
        assert wasi.fd_read(None, 0, 0, 1, 8) == 0
        assert memory[16] == (b"s" if vectored else b"st")
        if vectored:
            assert memory[32] == b"t"
        policy.stage = None
        loop.run_until_complete(ws.set_session_profile("reader", {}))
        assert wasi.fd_read(None, fd, 0, 1, 8) == 0
        assert memory[16] == (b"e" if vectored else b"ec")
        if vectored:
            assert memory[32] == b"c"
        assert policy.reads[-1] == ("post", b"ec")
        assert wasi.fd_close(None, fd) == 0
    finally:
        wasi.close_all()
        reset_caller(token)
        loop.run_until_complete(ws.close())
        loop.close()


def test_a_stat_names_the_device_of_a_mount_added_mid_run(monkeypatch):
    path = "/data/sub/f"
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    loop = asyncio.new_event_loop()
    loop.run_until_complete(ws.vfs.mkdir("/data/sub"))
    loop.run_until_complete(ws.vfs.write(path, b"x"))
    token = set_current_session(ws.create_session("reader"))
    prefixes = ["/data/"]
    files = RuntimeFiles(
        ws.vfs.dispatch,
        loop,
        PrefixResolver(lambda: prefixes),
        files=ws.vfs,
    )
    wasi = WasiFs(
        WasiFiles(files=files),
        io.BytesIO().read,
        output=_dropped,
        errors=_dropped,
    )
    memory = {}
    monkeypatch.setattr(wasi, "_path_arg", lambda *args: path)
    monkeypatch.setattr(
        wasi, "_store", lambda caller, at, data: memory.__setitem__(at, data)
    )

    def device() -> int:
        assert (
            wasi.path_filestat_get(None, 3, LOOKUP_SYMLINK_FOLLOW, 0, 0, 0)
            == 0
        )
        return struct.unpack_from("<Q", memory[0])[0]

    try:
        assert device() == ident("/data/")
        prefixes.insert(0, "/data/sub/")
        assert device() == ident("/data/sub/")
    finally:
        reset_caller(token)
        loop.run_until_complete(ws.close())
        loop.close()


def test_a_name_crosses_to_a_guest_and_back_as_its_bytes(monkeypatch):
    ws, wasi, _, _ = _wasi_over_ram()
    asyncio.run(ws.vfs.write("/data/g\udcff", b"x"))
    asyncio.run(ws.shell("ln -s $'to\\xff' $'/data/l\\xff'"))
    memory = {0: b"data/g\xff", 32: b"data/l\xff", 64: b"data"}
    writes: dict[int, bytes] = {}
    monkeypatch.setattr(
        wasi, "_load", lambda caller, at, size: memory[at][:size]
    )
    monkeypatch.setattr(
        wasi, "_store", lambda caller, at, data: writes.update({at: data})
    )
    assert wasi.path_filestat_get(None, 3, 0, 0, 7, 96) == 0
    assert wasi.path_readlink(None, 3, 32, 7, 128, 64, 160) == 0
    assert writes[128] == b"to\xff"
    assert wasi.path_open(None, 3, 1, 64, 4, 2, 0, 0, 0, 192) == 0
    (listed,) = struct.unpack("<I", writes[192])
    assert wasi.fd_readdir(None, listed, 256, 1024, 0, 512) == 0
    assert b"g\xff" in writes[256]
