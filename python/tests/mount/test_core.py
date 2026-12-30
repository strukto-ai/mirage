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
import hashlib
import logging
import os
import stat
import tracemalloc
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from mirage.errors import FsCondition, posix_errno
from mirage.errors.fs import strerror_of
from mirage.errors.types import OperationNotSupportedError, ReadOnlyError
from mirage.io.constants import SPOOL_MEMORY_LIMIT
from mirage.io.spool import ByteSlice, ByteSpool
from mirage.mount import core as core_module
from mirage.mount.constants import LISTING_CONCURRENCY
from mirage.mount.core import MountCore
from mirage.policy import Deny, Policy
from mirage.runtime.handles.constants import READ_CHUNK
from mirage.runtime.handles.mode import OpenMode, open_mode, parse_mode
from mirage.types import ContentType, FileStat, FileType, MountMode, PathSpec
from mirage.utils.constants import DIR_SIZE
from mirage.utils.stat_view import mtime_ns
from mirage.vfs.base import VFS
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import render


@pytest_asyncio.fixture
async def seeded():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("tee /a.txt", stdin=b"hello world")
    await ws.shell("mkdir /sub")
    await ws.shell("tee /sub/b.txt", stdin=b"nested")
    return MountCore(ws.vfs)


def test_core_needs_no_fuse_module():
    # The whole point of the split: MountCore imports nothing from mfusepy,
    # so the mount layer is exercisable without the [fuse] extra or a kernel.
    import mirage.mount.core as core

    assert not hasattr(core, "fuse")
    assert "mfusepy" not in str(core.__dict__.keys())


@pytest.mark.asyncio
@pytest.mark.parametrize("with_hidden_file", [False, True])
async def test_rmdir_keeps_a_configured_disk_mount_root(
    tmp_path, with_hidden_file
):
    root = tmp_path / "root"
    root.mkdir()
    ws = Workspace({"/data": DiskVFS(root=str(root))}, mode=MountMode.WRITE)
    try:
        shell = await ws.shell("rmdir /data")
        assert shell.exit_code == 1
        assert (
            shell.stderr
            == b"rmdir: failed to remove '/data': Device or resource busy\n"
        )

        hidden = root / "hidden.txt"
        if with_hidden_file:
            hidden.write_bytes(b"keep this file")
        session = ws.create_session(
            "boxed", profile={"paths": {"hide": ["/data/hidden.txt"]}}
        )
        core = MountCore(ws.vfs, session=session)
        child = root / "empty"
        child.mkdir()
        await core.rmdir("/data/empty")
        assert not child.exists()
        assert await core.readdir("/data") == [".", ".."]

        with pytest.raises(OSError) as error:
            await core.rmdir("/data")
        assert error.value.errno == errno.EBUSY
        assert root.is_dir()
        if with_hidden_file:
            assert hidden.read_bytes() == b"keep this file"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_getattr_file(seeded):
    attrs = await seeded.getattr("/a.txt")
    assert attrs.mode & stat.S_IFREG
    assert attrs.size == len(b"hello world")


@pytest.mark.asyncio
async def test_getattr_dir(seeded):
    attrs = await seeded.getattr("/sub")
    assert attrs.mode & stat.S_IFDIR
    assert attrs.size == DIR_SIZE


@pytest.mark.asyncio
async def test_listing_answers_dotdot_with_the_directorys_own_attrs(seeded):
    # The parent's store may be the client itself; its stat would wait on this listing.
    asked = []
    getattr_ = seeded.getattr

    async def recording(path, follow=False, ctx=None):
        asked.append(path)
        return await getattr_(path, follow, ctx)

    seeded.getattr = recording
    rows = dict(await seeded.listing("/sub"))
    assert "/" not in asked
    assert rows[".."] == rows["."]


@pytest.mark.asyncio
async def test_getattr_missing_raises_native_exception(seeded):
    # Native exception, not FuseOSError: an adapter classifies it, the core
    # does not know what a FUSE error code is.
    with pytest.raises((FileNotFoundError, ValueError)):
        await seeded.getattr("/nope.txt")


@pytest.mark.asyncio
async def test_readdir_lists_children(seeded):
    entries = await seeded.readdir("/")
    assert entries[:2] == [".", ".."]
    assert "a.txt" in entries
    assert "sub" in entries


@pytest.mark.asyncio
async def test_read_slices(seeded):
    assert await seeded.read("/a.txt", 5, 0, None) == b"hello"
    assert await seeded.read("/a.txt", 100, 6, None) == b"world"


@pytest.mark.asyncio
async def test_open_release_tracks_handles(seeded):
    fh = await seeded.open("/a.txt")
    assert fh in seeded.handles
    await seeded.release(fh)
    assert fh not in seeded.handles


@pytest.mark.asyncio
async def test_release_flushes_buffered_writes(seeded):
    # The macFUSE FSKit shim issues WRITE then RELEASE with no FLUSH in
    # between (the kext always flushes on close); dropping the buffer at
    # release silently lost data written through an fskit mount.
    fh = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    await seeded.write("/a.txt", b"hello world, appended", 0, fh)
    await seeded.release(fh)
    assert (
        await seeded.read("/a.txt", 100, 0, None) == b"hello world, appended"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("land", ["sync", "release"])
async def test_two_handles_writes_land_in_the_order_they_were_made(
    seeded, land
):
    # The handle opened first writes inside bytes the other holds, and
    # lands first: the later write still wins, however the handles land,
    # and nothing lands before they do, though a read sees both at once.
    first = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    second = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    await seeded.write("/a.txt", b"oldold", 0, second)
    await seeded.write("/a.txt", b"new", 2, first)
    assert await seeded.files.read("/a.txt") == b"hello world"
    assert await seeded.read("/a.txt", 100, 0, None) == b"olnewdworld"
    if land == "sync":
        await seeded.sync()
    else:
        await seeded.release(first)
        await seeded.release(second)
    assert await seeded.read("/a.txt", 100, 0, None) == b"olnewdworld"


@pytest.mark.asyncio
async def test_a_sync_hands_back_each_landing_that_failed():
    # Its caller reports them: an sshfs client's close(2) has returned
    # before they land. The other handles still land, and the failed one
    # keeps its bytes for its release, which fails the same way.
    ws = Workspace({"/": RAMVFS(capacity=20)}, mode=MountMode.WRITE)
    core = MountCore(ws.vfs)
    creating = open_mode(os.O_WRONLY | os.O_CREAT)
    big = await core.open("/big.bin", creating)
    small = await core.open("/small.txt", creating)
    await core.write("/big.bin", b"x" * 50, 0, big)
    await core.write("/small.txt", b"ok", 0, small)
    ((path, err),) = await core.sync()
    assert (path, strerror_of(err)) == ("/big.bin", "Disk quota exceeded")
    assert await ws.vfs.read("/small.txt") == b"ok"
    with pytest.raises(OSError):
        await core.release(big)
    # A release's failure its caller keeps is told once, and not again for
    # a handle a sync already named.
    core.lose(big, path, err)
    core.lose(small, "/small.txt", err)
    assert await core.sync() == [("/small.txt", err)]
    assert await core.sync() == []


@pytest.mark.asyncio
async def test_a_write_through_an_unlinked_handle_leaves_its_replacement(
    seeded,
):
    # The old handle's file has no name left: the one now at that name is
    # another file, and its writes stay.
    old = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    await seeded.unlink("/a.txt")
    new = await seeded.create("/a.txt")
    await seeded.write("/a.txt", b"new", 0, new)
    await seeded.write("/a.txt", b"old", 0, old)
    await seeded.release(new)
    await seeded.release(old)
    assert await seeded.read("/a.txt", 100, 0, None) == b"new"


@pytest.mark.asyncio
async def test_open_with_o_trunc_drops_the_old_body(seeded):
    # libfuse 3 negotiates atomic O_TRUNC, so the kernel never sends a
    # separate truncate before an O_TRUNC open; the flag on the open has
    # to do it. Ignoring it left `printf BB > f` holding BB plus the tail
    # of the longer body it replaced (#1032).
    fh = await seeded.open("/a.txt", open_mode(os.O_WRONLY | os.O_TRUNC))
    assert (await seeded.fgetattr("/a.txt", fh)).size == 0
    await seeded.write("/a.txt", b"BB\n", 0, fh)
    await seeded.release(fh)
    assert await seeded.read("/a.txt", 100, 0, None) == b"BB\n"


@pytest.mark.asyncio
async def test_o_trunc_open_through_a_link_settles_the_targets_handle():
    # The dispatcher follows both paths to one file, so a handle opened on
    # the target and an O_TRUNC open through a link to it are the same
    # file: the queued write lands first and the truncation wins.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("tee /a.txt", stdin=b"hello world")
    await ws.shell("ln -s a.txt /lk")
    core = MountCore(ws.vfs)
    first = await core.open("/a.txt", open_mode(os.O_WRONLY))
    await core.write("/a.txt", b"QUEUED", 0, first)
    second = await core.open("/lk", open_mode(os.O_WRONLY | os.O_TRUNC))
    await core.write("/lk", b"BB\n", 0, second)
    await core.release(second)
    await core.release(first)
    assert await core.read("/a.txt", 100, 0, None) == b"BB\n"


class _LandingRefused:
    """Files whose writes are refused once a handle has opened: the open
    is admitted, and the landing is what fails."""

    def __init__(self, ops):
        self._inner = ops

    def __getattr__(self, name):
        return getattr(self._inner, name)

    async def pwrite(self, path, data, offset):
        raise ReadOnlyError(errno.EROFS, "Read-only file system", path)

    async def truncate(self, path, length):
        raise ReadOnlyError(errno.EROFS, "Read-only file system", path)


@pytest.mark.asyncio
async def test_failed_settlement_keeps_the_other_handles_buffer():
    # When the settling flush is refused, the acknowledged bytes must stay
    # buffered on their handle so its own flush reports the refusal rather
    # than silently succeeding over an empty buffer.
    seed = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await seed.shell("tee /a.txt", stdin=b"seed")
    core = MountCore(_LandingRefused(seed.vfs))
    first = await core.open("/a.txt", open_mode(os.O_WRONLY))
    await core.write("/a.txt", b"QUEUED", 0, first)
    with pytest.raises(OSError):
        await core.open("/a.txt", open_mode(os.O_WRONLY | os.O_TRUNC))
    with pytest.raises(OSError):
        await core.flush("/a.txt", first)
    assert await seed.vfs.read("/a.txt") == b"seed"


@pytest.mark.asyncio
async def test_a_release_whose_landing_is_refused_still_lets_the_handle_go():
    # As close(2): the refusal is reported and the handle is gone, rather
    # than kept open with bytes nothing will ever land.
    seed = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await seed.shell("tee /a.txt", stdin=b"seed")
    core = MountCore(_LandingRefused(seed.vfs))
    fh = await core.open("/a.txt", open_mode(os.O_WRONLY))
    await core.write("/a.txt", b"REFUSED", 0, fh)
    with pytest.raises(OSError):
        await core.release(fh)
    assert fh not in core.handles
    assert await seed.vfs.read("/a.txt") == b"seed"


@pytest.mark.asyncio
async def test_open_without_o_trunc_keeps_the_body(seeded):
    fh = await seeded.open("/a.txt", open_mode(os.O_RDWR))
    await seeded.write("/a.txt", b"J", 0, fh)
    await seeded.release(fh)
    assert await seeded.read("/a.txt", 100, 0, None) == b"Jello world"


class _NoTruncateRAM(RAMVFS):
    truncate = VFS.truncate


@pytest.mark.asyncio
async def test_a_truncating_open_replaces_a_file_the_store_cannot_truncate():
    ws = Workspace({"/d": _NoTruncateRAM()}, mode=MountMode.WRITE)
    await ws.shell("echo hello > /d/f")
    core = MountCore(ws.vfs)
    fh = await core.open("/d/f", open_mode(os.O_WRONLY | os.O_TRUNC))
    await core.write("/d/f", b"new", 0, fh)
    await core.release(fh)
    assert await ws.vfs.read("/d/f") == b"new"
    await core.truncate("/d/f", 1)
    assert await ws.vfs.read("/d/f") == b"n"


@pytest.mark.asyncio
async def test_a_handle_opened_through_a_link_stats_its_target(seeded):
    await seeded.files.symlink("/lnk", "a.txt")
    fh = await seeded.open("/lnk", open_mode(os.O_RDONLY))
    attrs = await seeded.fgetattr("/lnk", fh)
    assert stat.S_ISREG(attrs.mode)
    assert attrs.size == len(b"hello world")


@pytest.mark.asyncio
async def test_metadata_through_a_link_path_lands_on_the_link(seeded):
    await seeded.files.symlink("/lnk", "a.txt")
    await seeded.files.symlink("/gone", "missing.txt")
    await seeded.setattr("/lnk", uid=1234)
    await seeded.setattr("/gone", uid=4321)
    assert (await seeded.getattr("/lnk")).uid == 1234
    assert (await seeded.getattr("/gone")).uid == 4321
    assert (await seeded.getattr("/a.txt")).uid != 1234


@pytest.mark.asyncio
async def test_a_scoped_mount_root_shows_its_own_mode():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    core = MountCore(ws.vfs, root_prefix="/data")
    await core.setattr("/", mode=0o700)
    assert stat.S_IMODE((await core.getattr("/")).mode) == 0o700
    assert stat.S_ISDIR((await MountCore(ws.vfs).getattr("/")).mode)


@pytest.mark.asyncio
async def test_a_handle_reads_its_own_unflushed_writes(seeded):
    fh = await seeded.open("/a.txt", open_mode(os.O_RDWR))
    assert await seeded.read("/a.txt", 100, 0, fh) == b"hello world"
    await seeded.write("/a.txt", b"HELLO", 0, fh)
    await seeded.write("/a.txt", b"!", 13, fh)
    assert await seeded.read("/a.txt", 100, 0, fh) == b"HELLO world\x00\x00!"
    assert (await seeded.fgetattr("/a.txt", fh)).size == 14
    await seeded.release(fh)
    assert await seeded.read("/a.txt", 100, 0, None) == b"HELLO world\x00\x00!"


@pytest.mark.asyncio
async def test_readlink_on_non_link_raises_einval(seeded):
    with pytest.raises(OSError) as exc:
        await seeded.readlink("/a.txt")
    assert exc.value.errno == errno.EINVAL


@pytest.mark.asyncio
async def test_a_host_link_on_a_disk_mount_reads_back_as_a_link(tmp_path):
    (tmp_path / "a.txt").write_text("hello")
    (tmp_path / "link").symlink_to("a.txt")
    core = MountCore(Workspace({"/": DiskVFS(str(tmp_path))}).vfs)
    assert stat.S_ISLNK((await core.getattr("/link")).mode)
    assert await core.readlink("/link") == "a.txt"


@pytest.mark.asyncio
async def test_getattr_of_a_link_reports_the_nodes_own_row():
    # A link has no backend inode, so the node table is the only place
    # its stamps live. Built from the target string alone, getattr
    # answered the mount's construction time for every link, so a
    # `touch -h` through the mount was invisible right after it landed.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("tee /a.txt", stdin=b"hello")
    await ws.shell("ln -s a.txt /link")
    core = MountCore(ws.vfs)
    await ws.dispatch(
        "setattr",
        PathSpec.from_str_path("/link"),
        mode=None,
        uid=None,
        gid=None,
        atime=None,
        mtime="2020-01-02T03:04:05Z",
        nofollow=True,
    )
    attrs = await core.getattr("/link")
    assert attrs.mode == stat.S_IFLNK | 0o777
    assert attrs.size == len("a.txt")
    assert attrs.mtime == mtime_ns(
        FileStat(
            name="link", type=FileType.SYMLINK, modified="2020-01-02T03:04:05Z"
        )
    )


@pytest.mark.asyncio
async def test_scoped_mount_may_not_touch_a_link_on_hidden_turf():
    # Both halves of one hole: a session-scoped kernel mount could
    # write the namespace table directly, at a layer no session view
    # covers. Creation was closed by routing through the dispatcher;
    # removal stayed open until unlink stopped calling the table too.
    # Both refuse as ENOENT: symlink is a create, and a create under a
    # hidden directory answers as every read of that directory does
    # (only a hidden name under a visible directory keeps EACCES),
    # while every other op on a hidden path is ENOENT under the
    # no-name-leak rule.
    ws = Workspace(
        {"/data/": RAMVFS(), "/extra/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell("tee /data/greeting.txt", stdin=b"hello")
    await ws.shell("tee /extra/secret.txt", stdin=b"classified")
    await ws.shell("ln -s secret.txt /extra/lk")
    sess = ws.create_session("agent", profile={"paths": {"hide": ["/extra"]}})
    core = MountCore(ws.vfs, session=sess)

    with pytest.raises(OSError) as created:
        await core.symlink("/extra/lk2", "/data/greeting.txt")
    assert created.value.errno == errno.ENOENT
    with pytest.raises(OSError) as removed:
        await core.unlink("/extra/lk")
    assert removed.value.errno == errno.ENOENT
    assert ws.namespace.is_link("/extra/lk")


@pytest.mark.asyncio
async def test_unlink_removes_a_link_and_keeps_its_target():
    # The other side of routing removal through the dispatcher: an unscoped
    # mount still drops the link entry, and only that, the way
    # unlink(2) on a symlink leaves the pointee alone.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("tee /f.txt", stdin=b"body")
    await ws.shell("ln -s f.txt /lk")
    core = MountCore(ws.vfs)
    await core.unlink("/lk")
    assert not ws.namespace.is_link("/lk")
    assert (await ws.shell("cat /f.txt")).stdout == b"body"


@pytest.mark.asyncio
async def test_xattrs_round_trip(seeded):
    await seeded.setxattr("/a.txt", "user.tag", b"v1")
    assert await seeded.getxattr("/a.txt", "user.tag") == b"v1"
    assert "user.tag" in await seeded.listxattr("/a.txt")
    await seeded.removexattr("/a.txt", "user.tag")
    assert await seeded.listxattr("/a.txt") == []


@pytest.mark.asyncio
async def test_getxattr_missing_raises_no_xattr(seeded):
    with pytest.raises(OSError) as exc:
        await seeded.getxattr("/a.txt", "user.absent")
    assert exc.value.errno == posix_errno(FsCondition.NO_XATTR)


@pytest.mark.asyncio
async def test_rename_across_mounts_reports_exdev():
    # A whole-workspace mount spans several backends; the kernel probes
    # rename first and falls back to copy+unlink only on EXDEV, so the
    # facade's refusal is what keeps `mv` between two backends working.
    ws = Workspace(
        {"/data/": RAMVFS(), "/other/": RAMVFS()}, mode=MountMode.WRITE
    )
    core = MountCore(ws.vfs)
    await core.write("/data/x.txt", b"body", 0, None)
    with pytest.raises(OSError) as exc:
        await core.rename("/data/x.txt", "/other/x.txt")
    assert exc.value.errno == errno.EXDEV
    assert await core.read("/data/x.txt", 100, 0, None) == b"body"


async def _read_tally(client, path: PathSpec, **kwargs) -> bytes:
    return b"RENDERED-AND-MUCH-LONGER"


class _Sizeless:
    def __init__(self, ops):
        self._inner = ops

    def __getattr__(self, name):
        return getattr(self._inner, name)

    async def stat(self, path, nofollow=False):
        s = await self._inner.stat(path, nofollow=nofollow)
        return replace(s, size=None)


@pytest.mark.asyncio
async def test_a_size_unknown_file_is_sized_only_while_a_handle_holds_it():
    # Its 0 is a stand-in, marked so a client asks again; an open reads it
    # whole, and its length answers by handle and by path until release.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("tee /data/a.txt", stdin=b"0123456789")
    core = MountCore(_Sizeless(ws.vfs))
    before = await core.getattr("/data/a.txt")
    assert (before.size, before.sized) == (0, False)
    fh = await core.open("/data/a.txt")
    held = await core.fgetattr("/data/a.txt", fh)
    by_path = await core.getattr("/data/a.txt")
    assert (held.size, held.sized) == (10, True)
    assert (by_path.size, by_path.sized) == (10, True)
    await core.release(fh)
    after = await core.getattr("/data/a.txt")
    assert (after.size, after.sized) == (0, False)
    assert (await core.getattr("/data")).sized


@pytest.mark.asyncio
async def test_o_trunc_open_hydrates_through_the_renderer():
    # An O_TRUNC open of a size-unknown file whose extension renders must
    # serve the rendered body of the now-empty file, not raw emptiness.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    render(ws.mount("/data/").vfs, ".tally", _read_tally)
    await ws.shell("tee /data/books.tally", stdin=b"0123456789")
    core = MountCore(_Sizeless(ws.vfs))
    fh = await core.open(
        "/data/books.tally", open_mode(os.O_WRONLY | os.O_TRUNC)
    )
    assert await core._files.read("/data/books.tally", raw=True) == b""
    reader = await core.open("/data/books.tally")
    rendered = b"RENDERED-AND-MUCH-LONGER"
    attrs = await core.fgetattr("/data/books.tally", reader)
    assert attrs.size == len(rendered)
    assert await core.read("/data/books.tally", 100, 0, reader) == rendered
    await core.release(reader)
    await core.release(fh)


def _tally_core() -> MountCore:
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    render(ws.mount("/data/").vfs, ".tally", _read_tally)
    return MountCore(ws.vfs)


@pytest.mark.asyncio
async def test_read_still_renders_after_a_partial_write():
    # A partial write lands in the stored bytes; a read still renders.
    core = _tally_core()
    await core.write("/data/books.tally", b"0123456789", 0, None)
    await core.write("/data/books.tally", b"XY", 4, None)
    body = await core.read("/data/books.tally", 100, 0, None)
    assert body == b"RENDERED-AND-MUCH-LONGER"


class _NoReads(Policy):
    async def pre_vfs(self, ctx):
        return Deny("write-only") if ctx.call.name == "read" else None


@pytest.mark.asyncio
async def test_a_write_lands_on_a_file_the_session_may_not_read():
    # Writing at an offset is one write at the dispatcher, so a policy that
    # refuses reads leaves FUSE writes alone, as a write-only descriptor
    # takes pwrite(2). The flush used to read the file first and fail.
    vfs = RAMVFS()
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    await ws.shell("printf 'line1\\n' > /log")
    ws.policies.add(_NoReads())
    core = MountCore(ws.vfs)
    await core.write("/log", b"more\n", 6, None)
    fh = await core.open("/log", open_mode(os.O_WRONLY))
    await core.write("/log", b"a", 11, fh)
    await core.write("/log", b"b\n", 12, fh)
    await core.release(fh)
    assert vfs._store.files["/log"] == b"line1\nmore\nab\n"


class _SecondPwriteFails:
    def __init__(self, ops):
        self._inner = ops
        self.calls = 0

    def __getattr__(self, name):
        return getattr(self._inner, name)

    async def pwrite(self, path, data, offset):
        self.calls += 1
        if self.calls == 2:
            raise PermissionError(errno.EACCES, "denied", path)
        await self._inner.pwrite(path, data, offset)


@pytest.mark.asyncio
async def test_a_flush_that_fails_after_a_run_landed_still_refreshes():
    vfs = RAMVFS()
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    await ws.shell("printf abcdefgh > /f")
    core = MountCore(_SecondPwriteFails(ws.vfs))
    reader = await core.open("/f", open_mode(os.O_RDONLY))
    assert await core.read("/f", 8, 0, reader) == b"abcdefgh"
    fh = await core.open("/f", open_mode(os.O_WRONLY))
    await core.write("/f", b"X", 0, fh)
    await core.write("/f", b"Y", 5, fh)
    with pytest.raises(PermissionError):
        await core.flush("/f", fh)
    # The run that landed is the file's; the one that failed is still the
    # writer's, which a read sees until it lands or the handle goes.
    assert await ws.vfs.read("/f") == b"Xbcdefgh"
    assert await core.read("/f", 8, 0, reader) == b"XbcdeYgh"


@pytest.mark.asyncio
async def test_a_flush_retry_lands_only_the_runs_that_failed():
    vfs = RAMVFS()
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    await ws.shell("printf abcdefgh > /f")
    failing = _SecondPwriteFails(ws.vfs)
    core = MountCore(failing)
    fh = await core.open("/f", open_mode(os.O_WRONLY))
    await core.write("/f", b"Y", 5, fh)
    await core.write("/f", b"X", 0, fh)
    with pytest.raises(PermissionError):
        await core.flush("/f", fh)
    await ws.vfs.pwrite("/f", b"W", 5)
    await core.flush("/f", fh)
    assert vfs._store.files["/f"] == b"XbcdeWgh"
    assert failing.calls == 3


@pytest.mark.asyncio
async def test_a_failed_direct_write_keeps_its_errno():
    vfs = RAMVFS()
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    await ws.shell("printf abcdefgh > /f")
    core = MountCore(_SecondPwriteFails(ws.vfs))
    await core.write("/f", b"X", 0, None)
    with pytest.raises(PermissionError) as raised:
        await core.write("/f", b"Y", 5, None)
    assert raised.value.errno == errno.EACCES


@pytest.mark.asyncio
async def test_buffered_write_flush_lands_in_the_stored_bytes():
    # A mount that renders this extension must not get the rendering
    # written over the file on a partial write.
    core = _tally_core()
    await core.write("/data/books.tally", b"0123456789", 0, None)
    fh = await core.open("/data/books.tally", open_mode(os.O_WRONLY))
    await core.write("/data/books.tally", b"XY", 4, fh)
    await core.release(fh)
    stored = await core._files.read("/data/books.tally", raw=True)
    assert stored == b"0123XY6789"


@pytest.mark.asyncio
async def test_epoch_zero_mtime_lands_instead_of_reading_as_unknown(seeded):
    # 1970-01-01T00:00:00Z is a real answer, not a missing stamp: the
    # translator keys on None, so epoch zero replaces the mount's start
    # time instead of reading as unknown.
    epoch = FileStat(
        name="f",
        type=FileType.FILE,
        content=ContentType.TEXT,
        modified="1970-01-01T00:00:00Z",
    )
    got = seeded.attrs(epoch)
    assert got.mtime == 0
    assert got.ctime == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("directory", [False, True])
async def test_rename_keeps_open_handles_on_the_moved_file(seeded, directory):
    fh = await seeded.open("/sub/b.txt", open_mode(os.O_WRONLY))
    await seeded.write("/sub/b.txt", b"BEFORE", 0, fh)
    await seeded.rename("/sub" if directory else "/sub/b.txt", "/moved")
    await seeded.write("/sub/b.txt", b"AFTER", 6, fh)
    await seeded.release(fh)
    target = "/moved/b.txt" if directory else "/moved"
    assert await seeded.read(target, 100, 0, None) == b"BEFOREAFTER"
    with pytest.raises(FileNotFoundError):
        await seeded.getattr("/sub/b.txt")


@pytest.mark.asyncio
async def test_a_large_file_reads_a_chunk_at_a_time():
    # The kernel asks in small pieces; hydrating the whole file on the
    # first one moved all of it to answer a `head`.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/big.bin", b"\x01" * (3 * READ_CHUNK))
    core = MountCore(ws.vfs)
    fh = await core.open("/big.bin")
    before = len(ws.vfs.records)
    assert await core.read("/big.bin", 4096, 0, fh) == b"\x01" * 4096
    assert await core.read("/big.bin", 4096, 4096, fh) == b"\x01" * 4096
    tail = await core.read("/big.bin", 4096, 3 * READ_CHUNK - 2, fh)
    assert tail == b"\x01\x01"
    moved = [r.bytes for r in ws.vfs.records[before:] if r.op == "read"]
    assert moved == [READ_CHUNK, 2]
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_warm_chunk_obeys_session_revocation(monkeypatch):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/big.bin", b"x" * (2 * READ_CHUNK))
    core = MountCore(ws.vfs, session=ws.create_session("reader"))
    fh = await core.open("/big.bin")
    try:
        assert await core.read("/big.bin", 8, 0, fh) == b"x" * 8
        before = len(ws.vfs.records)
        fetch = AsyncMock(side_effect=AssertionError("unexpected fetch"))
        monkeypatch.setattr(ws.vfs, "read", fetch)
        await ws.set_session_profile(
            "reader", {"paths": {"hide": ["/big.bin"]}}
        )
        with pytest.raises(OSError) as failure:
            await core.read("/big.bin", 8, 1, fh)
        assert failure.value.errno == errno.ENOENT
        await ws.set_session_profile("reader", {})
        assert await core.read("/big.bin", 8, 1, fh) == b"x" * 8
        fetch.assert_not_called()
        assert not [r for r in ws.vfs.records[before:] if r.op == "read"]
    finally:
        await core.release(fh)
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_drops_the_chunk_an_open_handle_kept():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/f.txt", b"old" * READ_CHUNK)
    core = MountCore(ws.vfs)
    reader = await core.open("/f.txt")
    assert await core.read("/f.txt", 3, 0, reader) == b"old"
    writer = await core.open("/f.txt", open_mode(os.O_WRONLY))
    await core.write("/f.txt", b"new", 0, writer)
    await core.release(writer)
    assert await core.read("/f.txt", 3, 0, reader) == b"new"
    await core.release(reader)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["rename", "unlink"])
async def test_an_open_chunked_handle_outlives_a_rename_or_unlink(change):
    # POSIX keeps an open descriptor on its file: a rename moves it and an
    # unlink leaves its bytes readable, chunks it has not fetched included.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    body = bytes(i % 251 for i in range(3 * READ_CHUNK))
    await ws.vfs.write("/big.bin", body)
    core = MountCore(ws.vfs)
    fh = await core.open("/big.bin")
    assert await core.read("/big.bin", 3, 0, fh) == body[:3]
    if change == "rename":
        await core.rename("/big.bin", "/moved.bin")
    else:
        await core.unlink("/big.bin")
    far = 2 * READ_CHUNK + 5
    assert await core.read("/big.bin", 4, far, fh) == body[far : far + 4]
    await core.release(fh)


@pytest.mark.asyncio
async def test_holding_reads_once_and_never_blocks_the_removal(monkeypatch):
    # One read serves every open handle; a read a policy refuses leaves
    # them chunked rather than refusing the unlink it allows.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    for name in ("/a.bin", "/b.bin"):
        await ws.vfs.write(name, b"x" * (2 * READ_CHUNK))
    core = MountCore(ws.vfs)
    shared = [await core.open("/a.bin") for _ in range(2)]
    for fh in shared:
        await core.read("/a.bin", 1, 0, fh)
    before = len(ws.vfs.records)
    await core.unlink("/a.bin")
    assert [r.op for r in ws.vfs.records[before:]].count("read") == 1
    refused = await core.open("/b.bin")
    await core.read("/b.bin", 1, 0, refused)

    async def refuse(*args, **kwargs):
        raise PermissionError(errno.EACCES, os.strerror(errno.EACCES))

    monkeypatch.setattr(ws.vfs, "read", refuse)
    await core.unlink("/b.bin")
    monkeypatch.undo()
    with pytest.raises(FileNotFoundError):
        await ws.vfs.stat("/b.bin")


@pytest.mark.asyncio
async def test_removing_a_link_leaves_its_targets_handles_alone():
    # unlink(2) on a link takes the link entry, never the pointee's bytes,
    # so nothing is read to hold an open handle on the target.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/real.bin", b"x" * (2 * READ_CHUNK))
    await ws.shell("ln -s real.bin /alias")
    core = MountCore(ws.vfs)
    fh = await core.open("/real.bin")
    await core.read("/real.bin", 1, 0, fh)
    before = len(ws.vfs.records)
    await core.unlink("/alias")
    assert "read" not in [r.op for r in ws.vfs.records[before:]]
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_session_is_told_the_command_trees_fuse_skips(
    caplog,
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    ruled = ws.create_session(
        "agent",
        profile={
            "commands": {"rm": "deny"},
            "mounts": {"/data": {"commands": {"cp": "deny"}}},
        },
    )
    with caplog.at_level(logging.WARNING, logger="mirage.mount.core"):
        MountCore(ws.vfs, session=ruled)
    assert "cannot apply commands; mounts./data.commands" in caplog.text
    caplog.clear()
    hidden = ws.create_session(
        "hidden", profile={"paths": {"hide": ["/data/*.key"]}}
    )
    with caplog.at_level(logging.WARNING, logger="mirage.mount.core"):
        MountCore(ws.vfs, session=hidden)
    assert caplog.text == ""


@pytest.mark.asyncio
async def test_generated_documents_refresh_even_on_an_open_handle():
    ws = Workspace({"/": RAMVFS(), "/secret": RAMVFS()}, mode=MountMode.WRITE)
    session = ws.create_session("reader")
    await ws.skill_md("/SKILL.md", session_id="reader")
    await ws.vfs_md("/VFS.md")
    core = MountCore(ws.vfs, session=session)
    skill = await core.open("/SKILL.md")
    assert b"name: workspace-commands" in await core.read(
        "/SKILL.md", 100000, 0, skill
    )
    await core.release(skill)
    handle = await core.open("/VFS.md")
    assert b"/secret" in await core.read("/VFS.md", 100000, 0, handle)
    await ws.set_session_profile("reader", {"paths": {"hide": ["/secret"]}})
    changed = await core.read("/VFS.md", 100000, 0, handle)
    assert b"/secret" not in changed
    assert changed == (await ws.vfs_md(session_id="reader")).encode()
    assert (await core.fgetattr("/VFS.md", handle)).size == len(changed)
    await ws.set_session_profile("reader", {"paths": {"hide": ["/VFS.md"]}})
    with pytest.raises(FileNotFoundError):
        await core.read("/VFS.md", 100000, 0, handle)
    await core.release(handle)
    await ws.close()


class _Held:
    """Files double whose first call of one op waits until let go: before
    it reaches the store, or with ``answered`` after, its answer in
    flight."""

    def __init__(self, ops, op, answered=False):
        self._inner = ops
        self._op = op
        self._answered = answered
        self.out = asyncio.Event()
        self.go = asyncio.Event()
        self.calls = 0

    def __getattr__(self, name):
        attr = getattr(self._inner, name)
        if name != self._op:
            return attr

        async def held(*args, **kwargs):
            self.calls += 1
            if self.calls > 1:
                return await attr(*args, **kwargs)
            if self._answered:
                answer = await attr(*args, **kwargs)
            self.out.set()
            await self.go.wait()
            return answer if self._answered else await attr(*args, **kwargs)

        return held


@pytest.mark.asyncio
async def test_a_renamed_handle_follows_the_link_the_rename_ran_through():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /a /b && printf hello > /f && ln -s a /lk")
    files = _Held(ws.vfs, "pwrite")
    core = MountCore(files)
    fh = await core.open("/f", open_mode(os.O_RDWR))
    await core.write("/f", b"H", 0, fh)
    flushing = asyncio.create_task(core.flush("/f", fh))
    await files.out.wait()
    renaming = asyncio.create_task(core.rename("/f", "/lk/f"))
    await ws.shell("rm /lk && ln -s b /lk")
    files.go.set()
    await flushing
    await renaming
    await core.write("/f", b"J", 1, fh)
    await core.release(fh)
    assert await ws.vfs.read("/b/f") == b"HJllo"
    with pytest.raises(FileNotFoundError):
        await ws.vfs.stat("/a/f")


@pytest.mark.asyncio
async def test_a_hydration_out_across_a_truncate_reads_again():
    # The first open's read was out when the O_TRUNC open landed; what it
    # fetched is the old body, and installing it would let that handle
    # serve pre-truncation content.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/data/api.json", b"hydrated bytes")
    files = _Held(_Sizeless(ws.vfs), "read", answered=True)
    core = MountCore(files)
    reading = asyncio.create_task(core.open("/data/api.json"))
    await files.out.wait()
    truncating = asyncio.create_task(
        core.open("/data/api.json", open_mode(os.O_WRONLY | os.O_TRUNC))
    )
    while await ws.vfs.read("/data/api.json") != b"":
        await asyncio.sleep(0)
    files.go.set()
    writer = await truncating
    reader = await reading
    assert (await core.fgetattr("/data/api.json", reader)).size == 0
    await core.release(writer)
    await core.release(reader)


@pytest.mark.asyncio
async def test_an_o_trunc_open_waits_for_a_flush_still_landing():
    # Truncating while the flush's write is out would let the flush land
    # afterwards and put the old body back over the truncation.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo 'hello world' > /data/greeting.txt")
    files = _Held(ws.vfs, "pwrite")
    core = MountCore(files)
    first = await core.open("/data/greeting.txt", open_mode(os.O_WRONLY))
    await core.write("/data/greeting.txt", b"QUEUED", 0, first)
    flushing = asyncio.create_task(core.flush("/data/greeting.txt", first))
    await files.out.wait()
    opening = asyncio.create_task(
        core.open("/data/greeting.txt", open_mode(os.O_WRONLY | os.O_TRUNC))
    )
    await asyncio.sleep(0.01)
    files.go.set()
    await flushing
    second = await opening
    await core.write("/data/greeting.txt", b"BB\n", 0, second)
    await core.release(second)
    await core.release(first)
    assert await ws.vfs.read("/data/greeting.txt") == b"BB\n"


@pytest.mark.asyncio
async def test_a_read_sees_what_its_flush_still_landing_wrote():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo 'hello world' > /data/f")
    files = _Held(ws.vfs, "pwrite")
    core = MountCore(files)
    fh = await core.open("/data/f", open_mode(os.O_RDWR))
    await core.read("/data/f", 100, 0, fh)
    await core.write("/data/f", b"HELLO", 0, fh)
    flushing = asyncio.create_task(core.flush("/data/f", fh))
    await files.out.wait()
    reading = asyncio.create_task(core.read("/data/f", 100, 0, fh))
    await asyncio.sleep(0.01)
    files.go.set()
    await flushing
    assert await reading == b"HELLO world\n"


@pytest.mark.asyncio
async def test_an_open_waits_out_the_removal_it_raced():
    # An open that arrives while an unlink holds the file waits for it,
    # as the kernel orders an open and an unlink of one name, and then
    # finds the file gone; the early descriptor keeps its bytes.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    body = bytes(i % 251 for i in range(3 * READ_CHUNK))
    await ws.vfs.write("/data/a.bin", body)
    core = MountCore(ws.vfs)
    early = await core.open("/data/a.bin")
    await core.read("/data/a.bin", 1, 0, early)
    real = ws.vfs.read
    late: list[asyncio.Task[int]] = []

    async def read(path, offset=0, size=None, **kwargs):
        if size is None and not late:
            late.append(asyncio.create_task(core.open("/data/a.bin")))
            await asyncio.sleep(0.01)
        return await real(path, offset, size, **kwargs)

    ws.vfs.read = read
    try:
        await core.unlink("/data/a.bin")
    finally:
        del ws.vfs.read
    assert len(late) == 1
    with pytest.raises(FileNotFoundError):
        await late[0]
    far = 2 * READ_CHUNK + 5
    assert await core.read("/data/a.bin", 4, far, early) == body[far : far + 4]


@pytest.mark.asyncio
async def test_create_and_mkdir_store_a_mode_that_is_not_the_default(seeded):
    fh = await seeded.create("/secret", stat.S_IFREG | 0o600)
    await seeded.release(fh)
    await seeded.mkdir("/private", 0o700)
    await seeded.mkdir("/plain", 0o755)
    assert stat.S_IMODE((await seeded.getattr("/secret")).mode) == 0o600
    assert stat.S_IMODE((await seeded.getattr("/private")).mode) == 0o700
    assert stat.S_IMODE((await seeded.getattr("/plain")).mode) == 0o755


@pytest.mark.asyncio
async def test_times_set_on_an_open_file_outlast_its_buffered_writes(seeded):
    # cp -p writes the copy, sets its times on the file it still holds
    # open, then closes it: the writes precede the times in POSIX order.
    fh = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    await seeded.write("/a.txt", b"copied", 0, fh)
    await seeded.setattr("/a.txt", mtime=10**18)
    await seeded.release(fh)
    assert (await seeded.getattr("/a.txt")).mtime == 10**18
    assert await seeded.read("/a.txt", 100, 0, None) == b"copiedworld"


@pytest.mark.asyncio
async def test_a_link_that_loops_can_still_be_renamed_and_removed():
    # unlink(2) and rename(2) act on the name, never on what it points at.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    core = MountCore(ws.vfs)
    await core.symlink("/loop", "loop")
    await core.rename("/loop", "/spin")
    await core.symlink("/loop", "loop")
    await core.unlink("/loop")
    assert not ws.namespace.is_link("/loop")
    assert ws.namespace.is_link("/spin")


@pytest.mark.asyncio
async def test_an_unlinked_files_handle_stats_what_it_wrote(seeded):
    fh = await seeded.open("/a.txt", open_mode(os.O_RDWR))
    await seeded.read("/a.txt", 100, 0, fh)
    await seeded.write("/a.txt", b"a longer replacement", 0, fh)
    await seeded.unlink("/a.txt")
    assert (await seeded.fgetattr("/a.txt", fh)).size == 20
    assert await seeded.read("/a.txt", 100, 0, fh) == b"a longer replacement"


@pytest.mark.asyncio
async def test_setattr_that_follows_changes_the_target_not_the_link(seeded):
    await seeded.symlink("/lnk", "a.txt")
    await seeded.setattr("/lnk", uid=1234, mtime=10**18, follow=True)
    target = await seeded.getattr("/a.txt")
    assert (target.uid, target.mtime) == (1234, 10**18)
    assert (await seeded.getattr("/lnk")).uid != 1234


@pytest.mark.asyncio
async def test_an_open_while_writes_land_before_a_truncate_breaks_nothing():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo 'hello world' > /data/f; echo other > /data/g")
    files = _Held(ws.vfs, "pwrite")
    core = MountCore(files)
    fh = await core.open("/data/f", open_mode(os.O_WRONLY))
    await core.write("/data/f", b"HELLO", 0, fh)
    truncating = asyncio.create_task(core.truncate("/data/f", 5))
    await files.out.wait()
    other = await core.open("/data/g")
    files.go.set()
    await truncating
    assert await ws.vfs.read("/data/f") == b"HELLO"
    await core.release(other)
    await core.release(fh)


@pytest.mark.asyncio
async def test_cancelling_one_open_leaves_another_sharing_its_read():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/data/api.json", b"hydrated bytes")
    files = _Held(_Sizeless(ws.vfs), "read")
    core = MountCore(files)
    first = asyncio.create_task(core.open("/data/api.json"))
    await files.out.wait()
    second = asyncio.create_task(core.open("/data/api.json"))
    for _ in range(10):
        await asyncio.sleep(0)
    first.cancel()
    files.go.set()
    fh = await second
    assert await core.read("/data/api.json", 100, 0, fh) == b"hydrated bytes"
    assert files.calls == 1


class _UmaskRAM(RAMVFS):
    """A store that makes entries the way a disk mount under umask 077 does."""

    async def stat(self, path):
        row = await super().stat(path)
        if row.mode is not None:
            return row
        mode = 0o700 if row.type == FileType.DIRECTORY else 0o600
        return replace(row, mode=mode)


@pytest.mark.asyncio
async def test_a_create_keeps_its_mode_over_the_stores_own_umask():
    core = MountCore(Workspace({"/": _UmaskRAM()}, mode=MountMode.WRITE).vfs)
    fh = await core.create("/f", stat.S_IFREG | 0o644)
    await core.release(fh)
    await core.mkdir("/d", 0o755)
    assert stat.S_IMODE((await core.getattr("/f")).mode) == 0o644
    assert stat.S_IMODE((await core.getattr("/d")).mode) == 0o755


class _NoStats(Policy):
    async def pre_vfs(self, ctx):
        return Deny("no stat") if ctx.call.name == "stat" else None


@pytest.mark.asyncio
async def test_a_create_a_policy_refuses_to_stat_still_lands():
    # The entry exists once the create returns: failing it then would make
    # a retry find it there.
    vfs = RAMVFS()
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    ws.policies.add(_NoStats())
    core = MountCore(ws.vfs)
    await core.mkdir("/d", 0o700)
    await core.release(await core.create("/f", stat.S_IFREG | 0o600))
    assert "/d" in vfs._store.dirs
    assert "/f" in vfs._store.files


@pytest.mark.asyncio
async def test_an_open_through_a_link_waits_out_the_links_removal():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo body > /a.txt; ln -s a.txt /lk")
    files = _Held(ws.vfs, "unlink")
    core = MountCore(files)
    removing = asyncio.create_task(core.unlink("/lk"))
    await files.out.wait()
    opening = asyncio.create_task(core.open("/lk"))
    await asyncio.sleep(0.01)
    assert not opening.done()
    files.go.set()
    await removing
    with pytest.raises(FileNotFoundError):
        await opening


@pytest.mark.asyncio
async def test_a_direct_write_still_out_lands_before_a_truncate():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf abc > /f")
    files = _Held(ws.vfs, "pwrite")
    core = MountCore(files)
    writing = asyncio.create_task(core.write("/f", b"0123456789", 0, None))
    await files.out.wait()
    truncating = asyncio.create_task(core.truncate("/f", 0))
    await asyncio.sleep(0.01)
    files.go.set()
    await writing
    await truncating
    assert await ws.vfs.read("/f") == b""


@pytest.mark.asyncio
async def test_a_first_read_a_change_raced_keeps_nothing():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf 'old bytes' > /f")
    files = _Held(ws.vfs, "read", answered=True)
    core = MountCore(files)
    fh = await core.open("/f", open_mode(os.O_RDWR))
    reading = asyncio.create_task(core.read("/f", 100, 0, fh))
    await files.out.wait()
    await core.truncate("/f", 0)
    files.go.set()
    assert await reading == b"old bytes"
    assert await core.read("/f", 100, 0, fh) == b""


@pytest.mark.asyncio
async def test_a_flush_waits_for_the_one_still_landing():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf abc > /f")
    files = _Held(ws.vfs, "pwrite")
    core = MountCore(files)
    fh = await core.open("/f", open_mode(os.O_WRONLY))
    await core.write("/f", b"X", 0, fh)
    first = asyncio.create_task(core.flush("/f", fh))
    await files.out.wait()
    releasing = asyncio.create_task(core.release(fh))
    await asyncio.sleep(0.01)
    assert not releasing.done()
    files.go.set()
    await first
    await releasing
    assert fh not in core.handles
    assert await ws.vfs.read("/f") == b"Xbc"


@pytest.mark.asyncio
async def test_unlink_and_rename_detach_the_handles_on_the_name(seeded):
    gone = await seeded.open("/a.txt")
    linked = await seeded.open("/sub/b.txt")
    await seeded.symlink("/lk", "sub/b.txt")
    await seeded.unlink("/a.txt")
    await seeded.unlink("/lk")
    await seeded.write("/c.txt", b"new", 0, None)
    replaced = await seeded.open("/c.txt")
    await seeded.rename("/sub/b.txt", "/c.txt")
    assert seeded.handles.get(gone).detached
    assert seeded.handles.get(replaced).detached
    assert not seeded.handles.get(linked).detached


@pytest.mark.asyncio
async def test_a_flush_a_rename_moved_queues_under_the_new_name():
    # Queued under /a, the flush would write /b outside /b's queue, and a
    # truncate of /b could finish under it and be undone.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf abc > /a")
    writes = _Held(ws.vfs, "pwrite")
    files = _Held(writes, "rename")
    core = MountCore(files)
    fh = await core.open("/a", open_mode(os.O_WRONLY))
    await core.write("/a", b"0123456789", 0, fh)
    renaming = asyncio.create_task(core.rename("/a", "/b"))
    await files.out.wait()
    flushing = asyncio.create_task(core.flush("/a", fh))
    await asyncio.sleep(0)
    files.go.set()
    await renaming
    await writes.out.wait()
    truncating = asyncio.create_task(core.truncate("/b", 0))
    await asyncio.sleep(0.01)
    writes.go.set()
    await flushing
    await truncating
    assert await ws.vfs.read("/b") == b""


@pytest.mark.asyncio
async def test_a_detached_handle_never_touches_the_file_at_its_old_name():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf fresh > /a; printf stale-file > /b")
    core = MountCore(ws.vfs)
    fh = await core.open("/b", open_mode(os.O_RDWR))
    await core.read("/b", 100, 0, fh)
    await core.write("/b", b"STALE", 0, fh)
    await core.rename("/a", "/b")
    await core.setattr("/b", mtime=10**18)
    assert (await core.fgetattr("/b", fh)).mtime != 10**18
    assert await core.read("/b", 100, 0, fh) == b"STALE-file"
    await core.release(fh)
    assert await ws.vfs.read("/b") == b"fresh"


@pytest.mark.asyncio
async def test_a_detached_handle_that_never_read_keeps_its_file():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf fresh > /a; printf stale-file > /b; chmod 600 /b")
    core = MountCore(ws.vfs)
    fh = await core.open("/b")
    await core.rename("/a", "/b")
    attrs = await core.fgetattr("/b", fh)
    assert (attrs.size, stat.S_IMODE(attrs.mode)) == (10, 0o600)
    assert await core.read("/b", 100, 0, fh) == b"stale-file"


@pytest.mark.asyncio
async def test_a_read_waits_for_a_flush_a_rename_moved():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf abc > /a")
    writes = _Held(ws.vfs, "pwrite")
    files = _Held(writes, "rename")
    core = MountCore(files)
    fh = await core.open("/a", open_mode(os.O_RDWR))
    await core.read("/a", 100, 0, fh)
    await core.write("/a", b"XYZW", 0, fh)
    renaming = asyncio.create_task(core.rename("/a", "/b"))
    await files.out.wait()
    flushing = asyncio.create_task(core.flush("/a", fh))
    await asyncio.sleep(0)
    reading = asyncio.create_task(core.read("/b", 100, 0, fh))
    await asyncio.sleep(0)
    files.go.set()
    await renaming
    await writes.out.wait()
    writes.go.set()
    await flushing
    assert await reading == b"XYZW"


@pytest.mark.asyncio
async def test_a_removal_holds_the_bytes_when_only_the_stat_is_refused():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    body = bytes(i % 251 for i in range(3 * READ_CHUNK))
    await ws.vfs.write("/big.bin", body)
    core = MountCore(ws.vfs)
    fh = await core.open("/big.bin")
    await core.read("/big.bin", 3, 0, fh)
    ws.policies.add(_NoStats())
    await core.unlink("/big.bin")
    far = 2 * READ_CHUNK + 5
    assert await core.read("/big.bin", 4, far, fh) == body[far : far + 4]


@pytest.mark.asyncio
async def test_a_rename_waits_for_an_open_already_out():
    # The open has truncated and is reading the file back when a rename
    # onto its name starts: the rename takes the file the open made, and
    # an open replayed after it would truncate the file it put there.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf fresh > /a; printf old > /b")
    files = _Held(_Sizeless(ws.vfs), "read", answered=True)
    core = MountCore(files)
    opening = asyncio.create_task(
        core.open("/b", open_mode(os.O_RDWR | os.O_TRUNC))
    )
    await files.out.wait()
    renaming = asyncio.create_task(core.rename("/a", "/b"))
    await asyncio.sleep(0.01)
    assert not renaming.done()
    files.go.set()
    fh = await opening
    await renaming
    assert await ws.vfs.read("/b") == b"fresh"
    assert await core.read("/b", 100, 0, fh) == b""


@pytest.mark.asyncio
async def test_a_rename_waits_for_an_open_of_its_source_already_out():
    # Registered after the rename moved the handles on its name, the open
    # would be left on a name that is gone.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf body > /a")
    files = _Held(ws.vfs, "stat", answered=True)
    core = MountCore(files)
    opening = asyncio.create_task(core.open("/a"))
    await files.out.wait()
    renaming = asyncio.create_task(core.rename("/a", "/b"))
    await asyncio.sleep(0.01)
    assert not renaming.done()
    files.go.set()
    fh = await opening
    await renaming
    assert await core.read("/b", 100, 0, fh) == b"body"


@pytest.mark.asyncio
async def test_a_flush_onto_a_name_a_rename_replaces_waits_for_it():
    # Landing under the rename's hold would make what it read stale, and
    # reading again for as long as the file kept being written never ends.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf fresh > /a; printf old-body > /b")
    files = _Held(ws.vfs, "read", answered=True)
    core = MountCore(files)
    reader = await core.open("/b")
    writer = await core.open("/b", open_mode(os.O_RDWR))
    await core.write("/b", b"NEW", 0, writer)
    renaming = asyncio.create_task(core.rename("/a", "/b"))
    await files.out.wait()
    flushing = asyncio.create_task(core.flush("/b", writer))
    await asyncio.sleep(0.01)
    assert not flushing.done()
    files.go.set()
    await renaming
    await flushing
    # One read of each view the handles hold: the stored bytes for the
    # writer, the rendering for the reader.
    assert files.calls == 2
    # Both handles are on the file the rename took the name from, which
    # the writer's flush landed on, as POSIX keeps one inode for them.
    assert await core.read("/b", 100, 0, reader) == b"NEW-body"
    assert await core.read("/b", 100, 0, writer) == b"NEW-body"
    assert await ws.vfs.read("/b") == b"fresh"


@pytest.mark.asyncio
async def test_a_sessions_handles_meet_through_a_link_the_default_hides():
    # Handle keys are resolved outside the op, where the facade would judge
    # links by the default profile: one hiding the link must not split a
    # handle opened through it from one on its target, under a session
    # that sees both.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("tee /a.txt", stdin=b"hello world")
    await ws.shell("ln -s a.txt /lk")
    await ws.set_session_profile(
        ws.default_session_id, {"paths": {"hide": ["/lk"]}}
    )
    core = MountCore(ws.vfs, session=ws.create_session("agent", profile={}))
    assert core.identity("/lk") == core.identity("/a.txt")
    first = await core.open("/a.txt", open_mode(os.O_WRONLY))
    await core.write("/a.txt", b"QUEUED", 0, first)
    second = await core.open("/lk", open_mode(os.O_WRONLY | os.O_TRUNC))
    await core.write("/lk", b"BB\n", 0, second)
    await core.release(second)
    await core.release(first)
    assert await core.read("/a.txt", 100, 0, None) == b"BB\n"


# The folder a mount below it needs has no row of its own, a link out of the
# root leads nowhere a client may go, and one to a hidden file is answered
# by its own name, never the hidden one.
@pytest.mark.asyncio
async def test_a_client_path_stays_where_its_session_may_look():
    ws = Workspace(
        {"/m": RAMVFS(), "/m/virtual/tools": RAMVFS(), "/other": RAMVFS()},
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "echo s > /m/.env; mkdir /other/deep; ln -s .env /m/alias; "
        "ln -s /other/deep /m/out"
    )
    session = ws.create_session(
        "reader", profile={"paths": {"hide": ["/m/.env"]}}
    )
    core = MountCore(ws.vfs, root_prefix="/m", session=session)
    for name in ("/", "/virtual", "/alias"):
        assert await core.canonical_client_path(name) == name
    assert await core.client_path("/virtual/../marker") == "/marker"
    for path in ("/out/../marker", "/alias/../marker"):
        with pytest.raises(FileNotFoundError):
            await core.client_path(path)
    with pytest.raises(FileNotFoundError):
        await core.canonical_client_path("/out")
    await ws.close()


@pytest.mark.asyncio
async def test_hidden_mount_root_does_not_fall_back_to_synthetic_attrs():
    ws = Workspace({"/data": RAMVFS()})
    session = ws.create_session(
        "reader", profile={"paths": {"hide": ["/data"]}}
    )
    core = MountCore(ws.vfs, root_prefix="/data", session=session)
    try:
        with pytest.raises(FileNotFoundError):
            await core.getattr("/")
        await ws.set_session_profile("reader", {})
        assert stat.S_ISDIR((await core.getattr("/")).mode)
    finally:
        await ws.close()


class _CountsStats(Policy):
    def __init__(self) -> None:
        self.stats = 0

    async def pre_vfs(self, ctx):
        if ctx.call.name == "stat":
            self.stats += 1
        return None


@pytest.mark.asyncio
async def test_a_buffered_size_judges_the_fetched_row_once():
    # The stat that fetched the row judged it; the size the handle's
    # buffered write adds is the handle's own, not a second stat.
    policy = _CountsStats()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, policies=[policy])
    await ws.vfs.write("/a.txt", b"ab")
    core = MountCore(ws.vfs)
    fh = await core.open("/a.txt", open_mode(os.O_WRONLY))
    try:
        await core.write("/a.txt", b"longer", 0, fh)
        policy.stats = 0
        assert (await core.fgetattr("/a.txt", fh)).size == 6
        assert policy.stats == 1
    finally:
        await core.release(fh)
        await ws.close()


class _CountsBackendStats(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.stats = 0

    async def stat(self, path: PathSpec) -> FileStat:
        self.stats += 1
        return await super().stat(path)


@pytest.mark.asyncio
async def test_an_fstat_right_after_its_open_takes_the_row_the_open_fetched():
    # CPython stats a descriptor again right after opening it; the open's
    # row answers without a fetch, as a kernel's attr_timeout would, still
    # judged as a stat, where fgetattr fetches.
    ram = _CountsBackendStats()
    policy = _CountsStats()
    ws = Workspace({"/": ram}, mode=MountMode.WRITE, policies=[policy])
    await ws.vfs.write("/a.txt", b"abc")
    core = MountCore(ws.vfs)
    ram.stats = policy.stats = 0
    fh = await core.open("/a.txt", open_mode(os.O_RDONLY))
    try:
        assert (await core.fstat(fh)).size == 3
        assert (await core.fstat(fh)).size == 3
        assert (ram.stats, policy.stats) == (1, 3)
        assert (await core.fgetattr("/a.txt", fh)).size == 3
        assert ram.stats == 2
    finally:
        await core.release(fh)
        await ws.close()


@pytest.mark.asyncio
async def test_an_fstat_sees_a_change_through_the_core_at_once_and_one_past_it_later(
    monkeypatch,
):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/a.txt", b"abc")
    core = MountCore(ws.vfs)
    reader = await core.open("/a.txt", open_mode(os.O_RDONLY))
    writer = await core.open("/a.txt", open_mode(os.O_WRONLY))
    try:
        await core.write("/a.txt", b"abcdef", 0, writer)
        await core.flush("/a.txt", writer)
        assert (await core.fstat(reader)).size == 6
        stamp = 981173106 * 10**9
        await core.setattr("/a.txt", atime=stamp, mtime=stamp)
        assert (await core.fstat(reader)).modified == (
            await ws.vfs.stat("/a.txt")
        ).modified
        await ws.vfs.write("/a.txt", b"x")
        assert (await core.fstat(reader)).size == 6
        monkeypatch.setattr(core_module, "FSTAT_ROW_SECONDS", 0)
        assert (await core.fstat(reader)).size == 1
    finally:
        await core.release(writer)
        await core.release(reader)
        await ws.close()


class _HeldStat(RAMVFS):
    """A RAM mount whose next stat, once armed, answers the row it read
    only when the gate opens."""

    def __init__(self) -> None:
        super().__init__()
        self.armed: asyncio.Future[None] | None = None
        self.entered = asyncio.Event()

    async def stat(self, path: PathSpec) -> FileStat:
        row = await super().stat(path)
        gate, self.armed = self.armed, None
        if gate is not None:
            self.entered.set()
            await gate
        return row


@pytest.mark.asyncio
async def test_a_stat_out_across_a_change_does_not_keep_its_row():
    ram = _HeldStat()
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)
    await ws.vfs.write("/a.txt", b"abc")
    core = MountCore(ws.vfs)
    reader = await core.open("/a.txt", open_mode(os.O_RDONLY))
    writer = await core.open("/a.txt", open_mode(os.O_WRONLY))
    try:
        gate = ram.armed = asyncio.get_running_loop().create_future()
        late = asyncio.create_task(core.fgetattr("/a.txt", reader))
        await ram.entered.wait()
        await core.write("/a.txt", b"abcdef", 0, writer)
        await core.flush("/a.txt", writer)
        gate.set_result(None)
        await late
        assert (await core.fstat(reader)).size == 6
    finally:
        await core.release(writer)
        await core.release(reader)
        await ws.close()


class _ListingCore(MountCore):
    """Hold the first batch of stats until the cap is full. Its listing
    reads only ``readdir`` and ``getattr``, so no files are needed."""

    def __init__(self, names, refuse=None):
        self.names = names
        self.refuse = refuse
        self.started = asyncio.Barrier(LISTING_CONCURRENCY)
        self.in_flight = 0
        self.peak = 0
        self.calls = 0
        self.tasks = 0

    async def readdir(self, path):
        return [".", ".."] + self.names

    async def getattr(self, path, follow=False, ctx=None):
        self.calls += 1
        self.in_flight += 1
        self.peak = max(self.peak, self.in_flight)
        self.tasks = max(self.tasks, len(asyncio.all_tasks()))
        try:
            if self.calls <= LISTING_CONCURRENCY:
                async with asyncio.timeout(5):
                    await self.started.wait()
            else:
                await asyncio.sleep(0)
        finally:
            self.in_flight -= 1
        if path.endswith("gone"):
            raise FileNotFoundError(path)
        if self.refuse is not None and path.endswith(self.refuse):
            raise PermissionError(path)
        return {"st_size": len(path)}


@pytest.mark.asyncio
async def test_listing_stats_entries_together_under_the_cap():
    # Each stat is, on an unindexed mount, a backend request: a wide
    # directory must not pay them one after another, nor put them all on
    # the wire at once.
    names = [f"f{i}" for i in range(40)] + ["gone"]
    core = _ListingCore(names)
    rows = await core.listing("/d")
    assert [name for name, _ in rows] == [".", ".."] + names[:-1]
    assert rows[2] == ("f0", {"st_size": len("/d/f0")})
    assert core.peak == LISTING_CONCURRENCY
    assert core.tasks <= LISTING_CONCURRENCY + 1


@pytest.mark.asyncio
async def test_listings_at_once_share_one_cap():
    # Two listings together on one workspace share the cap rather than
    # each bringing one of its own.
    core = _ListingCore([f"f{i}" for i in range(40)])
    await asyncio.gather(core.listing("/d"), core.listing("/d"))
    assert core.peak == LISTING_CONCURRENCY


@pytest.mark.asyncio
async def test_a_refused_stat_ends_the_listing_without_statting_the_rest():
    core = _ListingCore([f"f{i}" for i in range(100)], refuse="/d/f2")
    with pytest.raises(PermissionError):
        await core.listing("/d")
    assert core.in_flight == 0
    assert core.calls < 3 * LISTING_CONCURRENCY


@pytest.mark.asyncio
async def test_two_writers_land_in_the_order_they_wrote(seeded):
    first = await seeded.open("/a.txt", open_mode(os.O_WRONLY | os.O_TRUNC))
    await seeded.write("/a.txt", b"0000", 0, first)
    await seeded.release(first)
    a = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    b = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    await seeded.write("/a.txt", b"AAAA", 0, a)
    await seeded.write("/a.txt", b"BB", 0, b)
    await seeded.release(b)
    await seeded.release(a)
    assert await seeded.read("/a.txt", 100, 0, None) == b"BBAA"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,path,error",
    [
        (os.O_WRONLY | os.O_CREAT | os.O_EXCL, "/a.txt", FileExistsError),
        (os.O_RDONLY, "/missing", FileNotFoundError),
        (os.O_WRONLY, "/sub", IsADirectoryError),
        (os.O_RDONLY, "/a.txt/", NotADirectoryError),
    ],
)
async def test_an_open_refuses_as_posix_does(seeded, flags, path, error):
    with pytest.raises(error):
        await seeded.open(path, open_mode(flags))


@pytest.mark.asyncio
async def test_an_open_that_creates_lands_the_file_with_its_mode(seeded):
    fh = await seeded.open(
        "/new.txt", open_mode(os.O_WRONLY | os.O_CREAT), 0o600
    )
    await seeded.write("/new.txt", b"made", 0, fh)
    await seeded.release(fh)
    attrs = await seeded.getattr("/new.txt")
    assert (attrs.mode & 0o777, attrs.size) == (0o600, 4)


@pytest.mark.asyncio
async def test_a_directory_opens_for_a_read(seeded):
    with pytest.raises(IsADirectoryError):
        await seeded.open("/sub")
    fh = await seeded.open(
        "/sub", replace(open_mode(os.O_RDONLY), directory=True)
    )
    assert stat.S_ISDIR((await seeded.fgetattr("/sub", fh)).mode)
    await seeded.release(fh)


@pytest.mark.asyncio
async def test_a_writable_open_is_admitted_before_its_first_write():
    seed = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await seed.shell("tee /a.txt", stdin=b"seed")
    core = MountCore(
        Workspace({"/": seed.mount("/").vfs}, mode=MountMode.READ).vfs
    )
    with pytest.raises(OSError) as refused:
        await core.open("/a.txt", open_mode(os.O_WRONLY))
    assert refused.value.errno == errno.EROFS
    fh = await core.open("/a.txt")
    assert await core.read("/a.txt", 100, 0, fh) == b"seed"
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_handle_refuses_the_access_its_open_did_not_ask_for(seeded):
    reader = await seeded.open("/a.txt")
    writer = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    with pytest.raises(OSError) as wrote:
        await seeded.write("/a.txt", b"x", 0, reader)
    with pytest.raises(OSError) as read:
        await seeded.read("/a.txt", 1, 0, writer)
    assert (wrote.value.errno, read.value.errno) == (errno.EBADF, errno.EBADF)
    await seeded.release(reader)
    await seeded.release(writer)


@pytest.mark.asyncio
async def test_a_writer_reads_the_stored_bytes_a_reader_the_rendering():
    core = _tally_core()
    await core.write("/data/books.tally", b"0123456789", 0, None)
    reader = await core.open("/data/books.tally")
    writer = await core.open("/data/books.tally", open_mode(os.O_RDWR))
    assert (
        await core.read("/data/books.tally", 100, 0, reader)
        == b"RENDERED-AND-MUCH-LONGER"
    )
    assert await core.read("/data/books.tally", 100, 0, writer) == (
        b"0123456789"
    )
    await core.release(reader)
    await core.release(writer)


class _NoAppend:
    def __init__(self, ops):
        self._inner = ops
        self.appends = 0

    def __getattr__(self, name):
        return getattr(self._inner, name)

    async def append(self, path, data):
        self.appends += 1
        raise OperationNotSupportedError("append")


@pytest.mark.asyncio
@pytest.mark.parametrize("native", [True, False])
async def test_an_appending_handle_lands_after_what_others_appended(native):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/log", b"one\n")
    files = ws.vfs if native else _NoAppend(ws.vfs)
    core = MountCore(files)
    fh = await core.open("/log", open_mode(os.O_RDWR | os.O_APPEND))
    await core.write("/log", b"two\n", 0, fh)
    assert await core.read("/log", 100, 0, fh) == b"one\ntwo\n"
    await ws.vfs.append("/log", b"other\n")
    await core.write("/log", b"three\n", 0, fh)
    await core.release(fh)
    assert await ws.vfs.read("/log") == b"one\nother\ntwo\nthree\n"
    again = await core.open("/log", open_mode(os.O_WRONLY | os.O_APPEND))
    await core.write("/log", b"four\n", 0, again)
    await core.release(again)
    assert await ws.vfs.read("/log") == b"one\nother\ntwo\nthree\nfour\n"
    if not native:
        assert files.appends == 1


class _StreamedNoAppend(_NoAppend):
    """A mount with no append that records how the rewrite reads the base
    and what body it writes back."""

    def __init__(self, ops):
        super().__init__(ops)
        self.reads = []
        self.streamed = []

    async def dispatch(self, name, path, **kwargs):
        if name == "read":
            self.reads.append(kwargs)
        return await self._inner.dispatch(name, path, **kwargs)

    async def write(self, path, data):
        self.streamed.append(not isinstance(data, bytes))
        await self._inner.write(path, data)


@pytest.mark.asyncio
async def test_an_append_with_no_native_append_streams_a_staged_base():
    # The rewrite reads the base as a stream past the file cache, stages it
    # (RAM's write empties the key before it pulls the body) and writes it
    # back as a stream with the new bytes after it, never joined.
    base = b"x" * (2 * SPOOL_MEMORY_LIMIT + 1)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/log", base)
    files = _StreamedNoAppend(ws.vfs)
    core = MountCore(files)
    fh = await core.open("/log", open_mode(os.O_WRONLY | os.O_APPEND))
    await core.write("/log", b"tail\n", 0, fh)
    await core.release(fh)
    assert await ws.vfs.read("/log") == base + b"tail\n"
    assert files.appends == 1
    assert files.streamed == [True]
    assert [r for r in files.reads if r.get("direct")] == [
        {"filetype": None, "direct": True, "stream": True}
    ]


@pytest.mark.asyncio
async def test_an_appending_handle_appends_past_its_own_landed_writes():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/log", b"abc")
    core = MountCore(ws.vfs)
    fh = await core.open("/log", open_mode(os.O_RDWR | os.O_APPEND))
    await core.write("/log", b"D", 0, fh)
    await core.flush("/log", fh)
    await core.write("/log", b"E", 0, fh)
    assert await core.read("/log", 100, 0, fh) == b"abcDE"
    assert (await core.fstat(fh)).size == 5
    await core.release(fh)
    assert await ws.vfs.read("/log") == b"abcDE"


@pytest.mark.asyncio
async def test_an_open_through_a_link_keeps_its_file_when_the_link_is_replaced():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/a", b"aaaa")
    await ws.vfs.write("/b", b"bbbb")
    await ws.shell("ln -s a /lk")
    core = MountCore(ws.vfs)
    fh = await core.open("/lk", open_mode(os.O_RDWR))
    await core.unlink("/lk")
    await ws.shell("ln -s b /lk")
    await core.write("/lk", b"A", 0, fh)
    assert await core.read("/lk", 100, 0, fh) == b"Aaaa"
    await core.release(fh)
    assert await ws.vfs.read("/a") == b"Aaaa"
    assert await ws.vfs.read("/b") == b"bbbb"


@pytest.mark.asyncio
async def test_a_rename_through_a_link_it_moves_carries_the_handle_along():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /src /other && printf hello > /src/f")
    await ws.shell("ln -s /other /src/out")
    core = MountCore(ws.vfs)
    fh = await core.open("/src/f", open_mode(os.O_RDWR))
    await core.rename("/src", "/src/out/moved")
    await core.write("/src/f", b"X", 0, fh)
    await core.release(fh)
    assert await ws.vfs.read("/other/moved/f") == b"Xello"


@pytest.mark.asyncio
async def test_a_read_without_a_handle_lays_others_writes_over_its_range():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/f", b"ABCDEFGH")
    core = MountCore(ws.vfs)
    fh = await core.open("/f", open_mode(os.O_RDWR))
    await core.write("/f", b"xy", 0, fh)
    assert await core.read("/f", 3, 0, None) == b"xyC"
    assert await core.read("/f", 2, 3, None) == b"DE"
    assert await core.read("/f", 10, 6, None) == b"GH"
    assert await core.read("/f", 10, 9, None) == b""
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_stream_of_writes_folds_into_one_run_another_handle_cuts():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/f", b"")
    core = MountCore(ws.vfs)
    a = await core.open("/f", open_mode(os.O_RDWR))
    b = await core.open("/f", open_mode(os.O_RDWR))
    for i in range(200):
        await core.write("/f", b"a", i, a)
    assert len(core.handles.get(a).write_buf) == 1
    await core.write("/f", b"X", 1, a)
    await core.write("/f", b"Z", 2, b)
    await core.write("/f", b"cc", 200, a)
    written = b"aXZ" + b"a" * 197 + b"cc"
    assert await core.read("/f", 300, 0, a) == written
    await core.release(a)
    await core.release(b)
    assert await ws.vfs.read("/f") == written


@pytest.mark.asyncio
async def test_handles_on_an_unlinked_file_share_what_it_holds(seeded):
    reader = await seeded.open("/a.txt")
    writer = await seeded.open("/a.txt", open_mode(os.O_RDWR))
    await seeded.unlink("/a.txt")
    await seeded.write("/a.txt", b"HELLO", 0, writer)
    await seeded.flush("/a.txt", writer)
    assert await seeded.read("/a.txt", 100, 0, reader) == b"HELLO world"
    await seeded.ftruncate(writer, 5)
    assert await seeded.read("/a.txt", 100, 0, reader) == b"HELLO"
    assert (await seeded.fstat(reader)).size == 5
    fresh = await seeded.open("/a.txt", open_mode(os.O_RDWR | os.O_CREAT))
    assert await seeded.read("/a.txt", 100, 0, fresh) == b""
    for fh in (reader, writer, fresh):
        await seeded.release(fh)


@pytest.mark.asyncio
async def test_fstat_counts_what_a_handle_wrote_and_has_not_landed(seeded):
    fh = await seeded.open("/a.txt", open_mode(os.O_WRONLY))
    await seeded.write("/a.txt", b"!", 20, fh)
    row = await seeded.fstat(fh)
    assert (row.size, row.type) == (21, FileType.FILE)
    # A stat by path sees it too, as write(2) is seen at once; nothing
    # landed yet.
    assert (await seeded.getattr("/a.txt")).size == 21
    assert len(await seeded.files.read("/a.txt")) == 11
    await seeded.ftruncate(fh, 3)
    assert (await seeded.fstat(fh)).size == 3
    await seeded.release(fh)
    assert await seeded.read("/a.txt", 100, 0, None) == b"hel"
    with pytest.raises(OSError) as gone:
        await seeded.fstat(fh)
    assert gone.value.errno == errno.EBADF


# C fopen's "wx", what a QuickJS or WASI guest opens with: exclusive
# creation that also carries the truncate fact, which exclusivity must
# outrank so a refused open leaves the content alone.
_WX = OpenMode(
    readable=False,
    writable=True,
    truncate=True,
    append=False,
    create=True,
    exclusive=True,
    binary=False,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode, world, effects, kept, refusal",
    [
        ("r", "file", [], True, None),
        ("r", "none", [], False, FileNotFoundError),
        ("r", "dir", [], False, IsADirectoryError),
        ("r", "implied", [], False, IsADirectoryError),
        ("r", "link", [], False, FileNotFoundError),
        ("w", "file", ["truncate"], False, None),
        ("w", "none", ["create"], False, None),
        ("w", "implied", [], False, IsADirectoryError),
        ("a", "file", [], True, None),
        ("a", "none", ["create"], False, None),
        ("a", "implied", [], False, IsADirectoryError),
        (_WX, "file", [], True, FileExistsError),
        (_WX, "link", [], False, FileExistsError),
        (_WX, "implied", [], False, FileExistsError),
        (_WX, "none", ["create"], False, None),
    ],
)
async def test_an_open_lands_its_modes_effect_before_any_byte_moves(
    mode, world, effects, kept, refusal
):
    ws = Workspace(
        {"/data/": RAMVFS(), "/data/f/inner/": RAMVFS()}
        if world == "implied"
        else {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    if world == "file":
        await ws.vfs.write("/data/f", b"body")
    elif world == "dir":
        await ws.vfs.mkdir("/data/f")
    elif world == "link":
        await ws.vfs.symlink("/data/f", "/data/missing")
    core = MountCore(ws.vfs)
    facts = parse_mode(mode) if isinstance(mode, str) else mode
    before = len(ws.vfs.records)
    if refusal is None:
        await core.release(await core.open("/data/f", facts))
    else:
        with pytest.raises(refusal):
            await core.open("/data/f", facts)
    landed = [
        r.op for r in ws.vfs.records[before:] if r.op in ("create", "truncate")
    ]
    assert landed == effects
    if world == "file":
        assert (await ws.vfs.read("/data/f") == b"body") == kept


class _StreamedRAM(RAMVFS):
    """A store with no pwrite, as S3, that keeps which kind of body each
    write came with."""

    pwrite = VFS.pwrite

    def __init__(self):
        super().__init__()
        self.bodies: list[str] = []

    async def write(self, path, data, *, atomic=False):
        self.bodies.append("bytes" if isinstance(data, bytes) else "stream")
        await super().write(path, data, atomic=atomic)


def _streamed_core() -> tuple[MountCore, _StreamedRAM]:
    store = _StreamedRAM()
    ws = Workspace({"/": store}, mode=MountMode.WRITE)
    return MountCore(ws.vfs), store


BLOCK = bytes(range(256)) * 256


@pytest.mark.asyncio
async def test_repeated_full_overwrites_read_only_the_last_spooled_run(
    monkeypatch,
):
    core, store = _streamed_core()
    fh = await core.create("/f")
    size = SPOOL_MEMORY_LIMIT + 1
    for byte in b"abc":
        await core.write("/f", bytes([byte]) * size, 0, fh)
    await core.write("/f", b"head", 0, fh)
    spool = core.handles.get(fh).spool
    assert spool.size == size
    reads = []
    read = spool.read

    async def counted(offset, length):
        reads.append(length)
        return await read(offset, length)

    monkeypatch.setattr(spool, "read", counted)
    assert await core.read("/f", 6, 0, None) == b"headcc"
    assert reads == [6]
    await core.release(fh)
    assert store._store.files["/f"] == b"head" + b"c" * (size - 4)


@pytest.mark.asyncio
async def test_a_full_overwrite_keeps_a_read_of_the_old_spool_alive():
    core, _ = _streamed_core()
    fh = await core.create("/f")
    size = SPOOL_MEMORY_LIMIT + 1
    await core.write("/f", b"a" * size, 0, fh)
    old = core.handles.get(fh).spool
    reading, go = _held_up(old)
    pending = asyncio.create_task(core.read("/f", 2, 0, None))
    await reading.wait()
    try:
        await core.write("/f", b"b" * (size + 1), 0, fh)
    finally:
        go.set()
    assert await pending == b"aa"
    assert old.closed
    assert await core.read("/f", 2, size - 1, None) == b"bb"
    await core.release(fh)


@pytest.mark.asyncio
@pytest.mark.parametrize("pending", [b"", b"!"])
async def test_flush_closes_a_spool_fully_superseded_by_a_peer(pending):
    core, store = _streamed_core()
    first = await core.create("/f")
    peer = await core.open("/f", open_mode(os.O_WRONLY))
    body = b"x" * (SPOOL_MEMORY_LIMIT + 1)
    await core.write("/f", body, 0, first)
    spool = core.handles.get(first).spool
    await core.write("/f", body, 0, peer)
    if pending:
        await core.write("/f", pending, len(body), first)
    await core.flush("/f", first)
    assert spool.closed
    await core.release(peer)
    await core.release(first)
    assert store._store.files["/f"] == body + pending


@pytest.mark.asyncio
async def test_path_read_with_a_pending_write_copies_only_its_window():
    core, store = _streamed_core()
    store._store.files["/f"] = b"x" * (8 << 20)
    writer = await core.open("/f", open_mode(os.O_WRONLY))
    await core.write("/f", b"y", 32, writer)
    tracemalloc.start()
    try:
        assert await core.read("/f", 4, 31, None) == b"xyxx"
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
        await core.release(writer)
    assert peak < 1 << 20


@pytest.mark.asyncio
async def test_spill_counts_restored_writes_and_the_bytes_a_peer_cut(
    monkeypatch,
):
    store = RAMVFS()
    ws = Workspace({"/": store}, mode=MountMode.WRITE)
    core = MountCore(ws.vfs)
    first = await core.create("/f")
    peer = await core.open("/f", open_mode(os.O_WRONLY))
    await core.write("/f", bytes(SPOOL_MEMORY_LIMIT), 0, first)
    with monkeypatch.context() as patch:
        patch.setattr(
            store,
            "pwrite",
            AsyncMock(side_effect=PermissionError(errno.EACCES, "denied")),
        )
        with pytest.raises(PermissionError):
            await core.flush("/f", first)
    await core.write("/f", b"x", 0, peer)
    await core.write("/f", b"y", SPOOL_MEMORY_LIMIT, first)
    ctx = core.handles.get(first)
    assert ctx.spool is None
    await core.write("/f", b"z", SPOOL_MEMORY_LIMIT + 1, first)
    assert ctx.spool is not None
    await core.release(first)
    await core.release(peer)
    assert (
        store._store.files["/f"]
        == b"x" + bytes(SPOOL_MEMORY_LIMIT - 1) + b"yz"
    )


@pytest.mark.asyncio
async def test_a_write_past_the_memory_limit_waits_in_a_spool_and_streams():
    core, store = _streamed_core()
    fh = await core.open(
        "/f", open_mode(os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    )
    for i in range(48):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    await core.write("/f", b"HEAD", 0, fh)
    ctx = core.handles.get(fh)
    held = [run for _, run in ctx.write_buf if isinstance(run, bytearray)]
    assert isinstance(ctx.write_buf[0][1], ByteSlice)
    assert sum(len(run) for run in held) <= SPOOL_MEMORY_LIMIT
    reader = await core.open("/f", open_mode(os.O_RDONLY))
    assert await core.read("/f", 8, 2 * 1024 * 1024, reader) == BLOCK[:8]
    assert await core.read("/f", 6, 0, reader) == b"HEAD" + BLOCK[4:6]
    store.bodies.clear()
    await core.release(fh)
    assert store.bodies == ["stream"]
    assert ctx.spool is None
    assert store._store.files["/f"] == b"HEAD" + (BLOCK * 48)[4:]


@pytest.mark.asyncio
async def test_a_spooled_write_into_a_longer_file_keeps_its_tail():
    core, store = _streamed_core()
    store._store.files["/f"] = b"a" * (4 * 1024 * 1024)
    fh = await core.open("/f", open_mode(os.O_WRONLY))
    for i in range(32):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    await core.release(fh)
    assert store._store.files["/f"] == BLOCK * 32 + b"a" * (2 * 1024 * 1024)


@pytest.mark.asyncio
async def test_an_appending_handle_lands_its_spooled_writes_at_the_end():
    core, store = _streamed_core()
    store._store.files["/f"] = b"head"
    fh = await core.open("/f", open_mode(os.O_WRONLY | os.O_APPEND))
    for _ in range(24):
        await core.write("/f", BLOCK, 0, fh)
    await core.release(fh)
    assert store._store.files["/f"] == b"head" + BLOCK * 24


@pytest.mark.asyncio
async def test_a_spooled_landing_that_fails_keeps_its_writes_for_the_retry():
    core, store = _streamed_core()
    fh = await core.open("/f", open_mode(os.O_WRONLY | os.O_CREAT))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    real = store.write

    async def refused(path, data, *, atomic=False):
        raise PermissionError(errno.EACCES, "denied", path)

    store.write = refused
    with pytest.raises(PermissionError):
        await core.flush("/f", fh)
    store.write = real
    await core.release(fh)
    assert store._store.files["/f"] == BLOCK * 24


@pytest.mark.asyncio
async def test_a_sync_beside_a_failing_release_leaves_its_writes_gone():
    # The sync lists the handle while its release is still landing, and
    # settles it once the release has failed and let it go. The release
    # reported its failure and its writes went with the handle, as
    # close(2)'s do, so the sync has nothing to land: retrying them read
    # the spool the release had closed and reported "spool is closed"
    # for the handle, in place of the release's own error.
    core, store = _streamed_core()
    fh = await core.open("/f", open_mode(os.O_WRONLY | os.O_CREAT))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    asked = asyncio.Event()
    answer = asyncio.Event()

    async def refused(path, data, *, atomic=False):
        async for _ in data:
            pass
        asked.set()
        await answer.wait()
        raise PermissionError(errno.EACCES, "denied", path)

    store.write = refused
    releasing = asyncio.create_task(core.release(fh))
    await asyncio.wait_for(asked.wait(), 5)
    syncing = asyncio.create_task(core.sync())
    for _ in range(5):
        await asyncio.sleep(0)
    answer.set()
    with pytest.raises(PermissionError):
        await releasing
    assert await syncing == []
    assert fh not in core.handles
    assert "/f" not in store._store.files or store._store.files["/f"] == b""


@pytest.mark.asyncio
async def test_another_handles_write_cuts_what_one_holds_in_its_spool():
    core, store = _streamed_core()
    first = await core.open(
        "/f", open_mode(os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    )
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), first)
    second = await core.open("/f", open_mode(os.O_WRONLY))
    await core.write("/f", b"SECOND", 1024 * 1024, second)
    await core.release(second)
    await core.release(first)
    want = bytearray(BLOCK * 24)
    want[1024 * 1024 : 1024 * 1024 + 6] = b"SECOND"
    assert store._store.files["/f"] == want


@pytest.mark.asyncio
async def test_a_read_ready_before_a_spill_waits_for_the_spilled_bytes():
    core, store = _streamed_core()
    fh = await core.open("/f", open_mode(os.O_RDWR | os.O_CREAT | os.O_TRUNC))
    reader = await core.open("/f", open_mode(os.O_RDONLY))
    assert await core.read("/f", 8, 0, reader) == b""
    for i in range(16):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    read = asyncio.create_task(core.read("/f", 8, 0, reader))
    await core.write("/f", BLOCK, 16 * len(BLOCK), fh)
    assert await read == BLOCK[:8]
    await core.release(reader)
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_write_while_an_unlinked_handle_lands_its_spool_stays():
    core, store = _streamed_core()
    fh = await core.open("/f", open_mode(os.O_RDWR | os.O_CREAT | os.O_TRUNC))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    await core.unlink("/f")
    spool = core.handles.get(fh).spool
    reading, go = asyncio.Event(), asyncio.Event()
    read = spool.read

    async def held_up(offset: int, size: int) -> bytes:
        reading.set()
        await go.wait()
        return await read(offset, size)

    spool.read = held_up
    landing = asyncio.create_task(core.flush("/f", fh))
    await reading.wait()
    await core.write("/f", b"LATE", 0, fh)
    go.set()
    await landing
    assert spool.closed
    assert await core.read("/f", 6, 0, fh) == b"LATE" + BLOCK[4:6]
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_covering_landing_keeps_an_append_already_under_way(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core, store = _streamed_core()
    end = 24 * len(BLOCK)
    store._store.files["/f"] = b"a" * end
    fh = await core.open("/f", open_mode(os.O_WRONLY))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    entered, go, statted = asyncio.Event(), asyncio.Event(), asyncio.Event()
    append, stat = store.append, core._files.stat

    async def held_up(path: PathSpec, data: bytes) -> None:
        entered.set()
        await go.wait()
        await append(path, data)

    async def watched(
        path: str | PathSpec, *, nofollow: bool = False, fresh: bool = False
    ) -> FileStat:
        statted.set()
        return await stat(path, nofollow=nofollow, fresh=fresh)

    monkeypatch.setattr(store, "append", held_up)
    appending = asyncio.create_task(core._files.append("/f", b"TAIL"))
    await entered.wait()
    monkeypatch.setattr(core._files, "stat", watched)
    releasing = asyncio.create_task(core.release(fh))
    await statted.wait()
    go.set()
    await appending
    await releasing
    assert store._store.files["/f"] == BLOCK * 24 + b"TAIL"


def _held_up(spool: ByteSpool) -> tuple[asyncio.Event, asyncio.Event]:
    """Hold every read of ``spool`` until the second event is set; the
    first is set once a read is waiting."""
    reading, go = asyncio.Event(), asyncio.Event()
    read = spool.read

    async def held_up(offset: int, size: int) -> bytes:
        reading.set()
        await go.wait()
        return await read(offset, size)

    spool.read = held_up  # type: ignore[method-assign]
    return reading, go


@pytest.mark.asyncio
async def test_a_spooled_landing_a_policy_refuses_to_stat_lands_as_a_pwrite():
    store = _StreamedRAM()
    ws = Workspace({"/": store}, mode=MountMode.WRITE)
    ws.policies.add(_NoStats())
    core = MountCore(ws.vfs)
    fh = await core.create("/f", stat.S_IFREG | 0o644)
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    await core.release(fh)
    assert store._store.files["/f"] == BLOCK * 24


@pytest.mark.asyncio
async def test_an_append_while_an_unlinked_handle_lands_goes_past_its_writes():
    core, store = _streamed_core()
    fh = await core.open(
        "/f", open_mode(os.O_WRONLY | os.O_CREAT | os.O_APPEND)
    )
    for _ in range(24):
        await core.write("/f", BLOCK, 0, fh)
    await core.unlink("/f")
    ctx = core.handles.get(fh)
    reading, go = _held_up(ctx.spool)
    landing = asyncio.create_task(core.flush("/f", fh))
    await reading.wait()
    await core.write("/f", b"LATE", 0, fh)
    go.set()
    await landing
    await core.flush("/f", fh)
    assert ctx.data == BLOCK * 24 + b"LATE"
    await core.release(fh)


@pytest.mark.asyncio
async def test_a_spill_while_an_unlinked_handle_lands_stays_in_its_spool():
    core, store = _streamed_core()
    fh = await core.open("/f", open_mode(os.O_RDWR | os.O_CREAT | os.O_TRUNC))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    await core.unlink("/f")
    spool = core.handles.get(fh).spool
    reading, go = _held_up(spool)
    landing = asyncio.create_task(core.flush("/f", fh))
    await reading.wait()
    for i in range(24, 48):
        await core.write("/f", BLOCK, i * len(BLOCK), fh)
    assert core.handles.get(fh).spool is spool
    go.set()
    await landing
    assert not spool.closed
    assert await core.read("/f", 8, 47 * len(BLOCK), fh) == BLOCK[:8]
    await core.release(fh)
    assert spool.closed


@pytest.mark.asyncio
async def test_a_failed_unlinked_landing_gives_back_no_bytes_written_over():
    core, store = _streamed_core()
    store._store.files["/f"] = b"stored"
    first = await core.open("/f", open_mode(os.O_RDWR))
    second = await core.open("/f", open_mode(os.O_RDWR))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), first)
    await core.unlink("/f")
    spool = core.handles.get(first).spool
    reading, go = asyncio.Event(), asyncio.Event()
    read = spool.read

    async def failing(offset: int, size: int) -> bytes:
        reading.set()
        await go.wait()
        raise OSError(errno.EIO, "spool")

    spool.read = failing
    landing = asyncio.create_task(core.flush("/f", first))
    await reading.wait()
    await core.write("/f", b"NEWER", 0, second)
    go.set()
    with pytest.raises(OSError):
        await landing
    spool.read = read
    await core.flush("/f", second)
    await core.flush("/f", first)
    for fh in (first, second):
        assert await core.read("/f", 8, 0, fh) == b"NEWER" + BLOCK[5:8]
        await core.release(fh)


@pytest.mark.asyncio
async def test_a_failed_landing_gives_back_no_bytes_written_over_meanwhile():
    core, store = _streamed_core()
    first = await core.open(
        "/f", open_mode(os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    )
    second = await core.open("/f", open_mode(os.O_WRONLY))
    for i in range(24):
        await core.write("/f", BLOCK, i * len(BLOCK), first)
    entered, go = asyncio.Event(), asyncio.Event()
    real = store.write

    async def refused(path, data, *, atomic=False):
        entered.set()
        await go.wait()
        raise PermissionError(errno.EACCES, "denied", path)

    store.write = refused
    landing = asyncio.create_task(core.flush("/f", first))
    await entered.wait()
    await core.write("/f", b"NEWER", 0, second)
    go.set()
    with pytest.raises(PermissionError):
        await landing
    store.write = real
    await core.release(second)
    await core.release(first)
    assert store._store.files["/f"] == b"NEWER" + (BLOCK * 24)[5:]


class _DigestRAM(_StreamedRAM):
    """Keeps a written stream's digest rather than its bytes."""

    digest = ""

    async def write(self, path, data, *, atomic=False):
        if isinstance(data, bytes):
            return await super().write(path, data, atomic=atomic)
        digest = hashlib.sha256()
        async for part in data:
            digest.update(part)
        self.digest = digest.hexdigest()
        await super().write(path, b"", atomic=atomic)


@pytest.mark.asyncio
async def test_a_large_write_holds_a_bounded_amount_of_memory():
    store = _DigestRAM()
    core = MountCore(Workspace({"/": store}, mode=MountMode.WRITE).vfs)
    block = BLOCK * 4
    fh = await core.open(
        "/f", open_mode(os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    )
    tracemalloc.start()
    try:
        for i in range(64):
            await core.write("/f", block, i * len(block), fh)
        await core.release(fh)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert store.digest == hashlib.sha256(block * 64).hexdigest()
    assert peak < 8 * 1024 * 1024


@pytest.mark.asyncio
@pytest.mark.parametrize("store", ["no_pwrite", "disk"])
async def test_a_large_write_inside_a_longer_file_holds_a_bounded_amount(
    store, tmp_path
):
    mib = 1024 * 1024
    stored = bytes(range(251)) * (32 * mib // 251 + 1)
    stored = stored[: 32 * mib]
    if store == "disk":
        (tmp_path / "f").write_bytes(stored)
        vfs: VFS = DiskVFS(str(tmp_path))
    else:
        vfs = _DigestRAM()
        vfs._store.files["/f"] = stored
    core = MountCore(Workspace({"/": vfs}, mode=MountMode.WRITE).vfs)
    block = BLOCK * 4
    fh = await core.open("/f", open_mode(os.O_WRONLY))
    tracemalloc.start()
    try:
        for i in range(64):
            await core.write("/f", block, mib + i * len(block), fh)
        await core.release(fh)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    want = stored[:mib] + block * 64 + stored[17 * mib :]
    if store == "disk":
        assert (tmp_path / "f").read_bytes() == want
    else:
        assert vfs.digest == hashlib.sha256(want).hexdigest()
    assert peak < 8 * mib
