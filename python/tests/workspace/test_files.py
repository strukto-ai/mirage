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
import tracemalloc
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest

from mirage import Workspace
from mirage.cache.file.config import CacheConfig
from mirage.cache.index.scope import command_scope
from mirage.commands.config import command
from mirage.commands.spec.types import CommandSpec
from mirage.context import reset_caller, set_current_session
from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.policy import (
    Action,
    Deny,
    Policy,
    PolicyDenied,
    VfsContext,
    VfsResultContext,
)
from mirage.types import (
    FileStat,
    FileType,
    HiddenPaths,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.ram.store import RAMStore
from mirage.workspace import Session
from mirage.workspace.files import Files, WorkspaceFiles
from mirage.workspace.session import SessionState
from tests.fixtures.vfs_io import render


def run(coro):
    return asyncio.run(coro)


def make_ops(mode=MountMode.WRITE) -> tuple[WorkspaceFiles, RAMStore]:
    vfs = RAMVFS()
    ws = Workspace({"/data/": vfs}, mode=mode)
    return ws.vfs, vfs._store


class TestMountPrefixes:
    def test_mount_prefixes_returns_prefixes(self):
        ops, _ = make_ops()
        assert "/data/" in ops.mount_prefixes()

    def test_mount_prefixes_reflects_unmount(self):
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        run(ws.unmount("/data/"))
        assert "/data/" not in ws.vfs.mount_prefixes()

    def test_a_derived_facade_sees_an_unmount(self):
        # Every facade reads the one mount table the namespace owns, so an
        # unmount reaches a derived facade with nothing to keep in step.
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        derived = ws.vfs._for_session("agent")
        run(ws.unmount("/data/"))
        assert "/data/" not in derived.mount_prefixes()
        assert derived.mount_of("/data/x") != "/data"


class TestReadWrite:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "options",
        [
            {"offset": -1},
            {"size": -1},
            {"size": "4"},
            {"offset": False},
            {"size": 1.5},
            {"offset": 2**53},
            {"offset": 2**53 - 1, "size": 2},
        ],
    )
    async def test_invalid_window_never_opens_a_read(self, options):
        mount = RAMVFS()
        mount.read = AsyncMock()
        mount.stat = AsyncMock()
        with Workspace({"/data": mount}) as ws:
            path = PathSpec.from_str_path("/data/file")
            with pytest.raises(OSError) as error:
                await ws.vfs.read(path, stream=True, **options)
            assert error.value.errno == errno.EINVAL
            with pytest.raises(OSError) as error:
                await ws.dispatch("read", path, **options)
            assert error.value.errno == errno.EINVAL
            mount.read.assert_not_called()
            mount.stat.assert_not_called()

    @pytest.mark.asyncio
    async def test_unknown_window_option_does_not_read_the_file(self):
        mount = RAMVFS()
        mount.read = AsyncMock()
        with Workspace({"/data": mount}) as ws:
            path = PathSpec.from_str_path("/data/file")
            with pytest.raises(TypeError, match="szie"):
                await ws.vfs.read(path, stream=True, szie=2)
            with pytest.raises(TypeError, match="szie"):
                await ws.dispatch("read", path, stream=True, szie=2)
            mount.read.assert_not_called()

    @pytest.mark.asyncio
    async def test_streamed_window_can_read_stored_bytes_behind_a_renderer(
        self,
    ):
        mount = RAMVFS()
        mount.caches_reads = True
        rendered = b"rendered"

        async def tally(accessor, path: PathSpec, **kwargs) -> bytes:
            return rendered

        render(mount, ".tally", tally)
        with Workspace(
            {"/data": mount}, mode=MountMode.WRITE, cache=CacheConfig()
        ) as ws:
            path = "/data/file.tally"
            await ws.vfs.write(path, b"012345")
            assert await ws.vfs.read(path) == rendered
            result = await ws.vfs.read(
                path,
                offset=2,
                size=2,
                raw=True,
                stream=True,
            )
            assert await materialize(result) == b"23"

    def test_write_and_read(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/file.txt", b"hello"))
        assert run(ops.read("/data/dir/file.txt")) == b"hello"

    def test_read_nonexistent(self):
        ops, _ = make_ops()
        with pytest.raises(FileNotFoundError):
            run(ops.read("/data/nope.txt"))

    def test_write_read_only(self):
        ops, _ = make_ops(mode=MountMode.READ)
        with pytest.raises(PermissionError):
            run(ops.write("/data/file.txt", b"data"))

    def test_pwrite_read_only(self):
        ops, _ = make_ops(mode=MountMode.READ)
        with pytest.raises(PermissionError):
            run(ops.pwrite("/data/file.txt", b"data", 0))

    def test_pwrite_is_one_write_at_the_dispatcher(self):
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        run(ws.vfs.write("/data/f.txt", b"abc"))
        seen = _WriteOnly()
        ws.policies.add(seen)
        run(ws.vfs.pwrite("/data/f.txt", b"Z", 1))
        assert seen.calls == [("pwrite", True)]
        seen.calls.clear()
        with pytest.raises(PermissionError):
            run(ws.vfs.read("/data/f.txt"))


class TestStat:
    def test_stat_file(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello"))
        s = run(ops.stat("/data/dir/f.txt"))
        assert s.name == "f.txt"
        assert s.size == 5

    @pytest.mark.parametrize("fresh", [False, True])
    def test_stat_dir(self, fresh):
        ops, _ = make_ops()
        run(ops.mkdir("/data/mydir"))
        s = run(ops.stat("/data/mydir", fresh=fresh))
        assert s.type == FileType.DIRECTORY

    def test_stat_nonexistent(self):
        ops, _ = make_ops()
        with pytest.raises(FileNotFoundError):
            run(ops.stat("/data/nope"))

    @pytest.mark.parametrize("fresh", [False, True])
    def test_stat_reports_a_dangling_link_itself_under_nofollow(self, fresh):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.symlink("/data/dir/ghost", "missing.txt"))
        with pytest.raises(FileNotFoundError):
            run(ops.stat("/data/dir/ghost", fresh=fresh))
        row = run(ops.stat("/data/dir/ghost", nofollow=True, fresh=fresh))
        assert row.type == FileType.SYMLINK


class _ListedRAM(RAMVFS):
    index_ttl = 600


class _HeldRAM(RAMVFS):
    caches_reads = True

    def __init__(self) -> None:
        super().__init__()
        self.gate: asyncio.Event | None = None
        self.reading = asyncio.Event()

    async def read(self, path, offset=0, size=None):
        data = await super().read(path, offset, size)
        if self.gate is not None:
            self.reading.set()
            await self.gate.wait()
        return data


class _LateStatRAM(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.gate: asyncio.Event | None = None
        self.asked = asyncio.Event()

    async def stat(self, path):
        gate, self.gate = self.gate, None
        try:
            return await super().stat(path)
        finally:
            if gate is not None:
                self.asked.set()
                await gate.wait()


class TestFreshStat:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("fresh", [False, True])
    async def test_stat_sees_an_externally_created_file(self, fresh):
        vfs = RAMVFS()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        other = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.mount("/data").index.set_dir(
                "/data", [], datetime.now(timezone.utc) + timedelta(hours=1)
            )
            await other.vfs.write("/data/new.txt", b"created")
            row = await ws.vfs.stat("/data/new.txt", fresh=fresh)
            assert row.type is FileType.FILE
            assert row.size == 7
        finally:
            await other.close()
            await ws.close()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("fresh", [None, False, True])
    @pytest.mark.parametrize("replacement", [b"grown\n", None])
    async def test_stat_after_an_external_change(self, fresh, replacement):
        vfs = RAMVFS()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        other = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            listed = await ws.vfs.stat("/data/f.txt")
            await ws.mount("/data").index.set_dir(
                "/data",
                [("f.txt", listed)],
                datetime.now(timezone.utc) + timedelta(hours=1),
            )
            if replacement is None:
                await other.vfs.unlink("/data/f.txt")
                current = None
            else:
                await other.vfs.write("/data/f.txt", replacement)
                current = (await other.vfs.stat("/data/f.txt")).fingerprint
            options = {} if fresh is None else {"fresh": fresh}
            if fresh and replacement is None:
                with pytest.raises(FileNotFoundError):
                    await ws.vfs.stat("/data/f.txt", **options)
            else:
                row = await ws.vfs.stat("/data/f.txt", **options)
                assert row.name == "f.txt"
                assert row.type is FileType.FILE
                assert row.size == (6 if fresh else 3)
                # The fingerprint is the answering row's: the kept
                # listing's, or the backend's under fresh.
                assert row.fingerprint == (
                    current if fresh else listed.fingerprint
                )
                assert row.revision is None
        finally:
            await other.close()
            await ws.close()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("replacement", [b"grown\n", None])
    async def test_fresh_stat_reconciles_the_index(self, replacement):
        vfs = RAMVFS()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        other = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            listed = await ws.vfs.stat("/data/f.txt")
            await ws.mount("/data").index.set_dir(
                "/data",
                [("f.txt", listed)],
                datetime.now(timezone.utc) + timedelta(hours=1),
            )
            if replacement is None:
                await other.vfs.unlink("/data/f.txt")
                with pytest.raises(FileNotFoundError):
                    await ws.vfs.stat("/data/f.txt", fresh=True)
                with pytest.raises(FileNotFoundError):
                    await ws.vfs.stat("/data/f.txt")
                assert await ws.vfs.readdir("/data") == []
            else:
                await other.vfs.write("/data/f.txt", replacement)
                assert (await ws.vfs.stat("/data/f.txt", fresh=True)).size == 6
                assert (await ws.vfs.stat("/data/f.txt")).size == 6
        finally:
            await other.close()
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_fresh_stat_serves_the_rest_of_its_command(self):
        class Asked(RAMVFS):
            index_ttl = 600
            stats = 0

            async def stat(self, path):
                self.stats += 1
                return await super().stat(path)

        vfs = Asked()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"grown\n")
            listed = FileStat(name="f.txt", type=FileType.FILE, size=3)
            await ws.mount("/data").index.set_dir(
                "/data",
                [("f.txt", listed)],
                datetime.now(timezone.utc) + timedelta(hours=1),
            )
            path = PathSpec.from_str_path("/data/f.txt")
            async with command_scope():
                row, _ = await ws.dispatch("stat", path, fresh=True)
                vfs.stats = 0
                again, _ = await ws.dispatch("stat", path)
            assert (row.size, again, vfs.stats) == (6, row, 0)
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_drops_a_cached_copy_it_cannot_vouch_for(self):
        vfs = RAMVFS()
        vfs.caches_reads = True
        ws = Workspace(
            {"/data": vfs}, mode=MountMode.WRITE, cache=CacheConfig()
        )
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            assert await ws.vfs.read("/data/f.txt") == b"old"
            vfs._store.files["/f.txt"] = b"grown\n"
            assert await ws.vfs.read("/data/f.txt") == b"old"
            await ws.vfs.stat("/data/f.txt", fresh=True)
            assert not await ws.cache.exists("/data/f.txt")
            assert await ws.vfs.read("/data/f.txt") == b"grown\n"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_drops_a_deleted_folder_listing(self):
        vfs = _ListedRAM()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.mkdir("/data/d")
            await ws.vfs.write("/data/d/k", b"k")
            assert await ws.vfs.readdir("/data/d") == ["/data/d/k"]
            del vfs._store.files["/d/k"]
            vfs._store.dirs.discard("/d")
            with pytest.raises(FileNotFoundError):
                await ws.vfs.stat("/data/d", fresh=True)
            with pytest.raises(FileNotFoundError):
                await ws.vfs.readdir("/data/d")
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_checks_a_trailing_slash_past_the_index(self):
        vfs = _ListedRAM()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/x", b"file")
            await ws.vfs.readdir("/data")
            del vfs._store.files["/x"]
            vfs._store.dirs.add("/x")
            vfs._store.files["/x/c"] = b"c"
            row = await ws.vfs.stat("/data/x/", fresh=True)
            assert row.type is FileType.DIRECTORY
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_replaces_a_row_that_differs_in_mode(self):
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            listed = await ws.vfs.stat("/data/f.txt")
            await ws.mount("/data").index.set_dir(
                "/data",
                [("f.txt", replace(listed, mode=0o600))],
                datetime.now(timezone.utc) + timedelta(hours=1),
            )
            assert (await ws.vfs.stat("/data/f.txt")).mode == 0o600
            assert (await ws.vfs.stat("/data/f.txt", fresh=True)).mode is None
            assert (await ws.vfs.stat("/data/f.txt")).mode is None
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_keeps_the_version_a_conditional_write_sends(
        self,
    ):
        vfs = RAMVFS()
        vfs.caches_reads = True
        ws = Workspace(
            {"/data": vfs}, mode=MountMode.WRITE, cache=CacheConfig()
        )
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            await ws.cache.remove("/data/f.txt")
            await ws.cache.keep_fingerprints({"/data/f.txt": "v1"})
            await ws.vfs.stat("/data/f.txt", fresh=True)
            assert (await ws.cache.fingerprints(["/data/f.txt"]))[0] == "v1"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_retires_a_read_already_in_flight(self):
        vfs = _HeldRAM()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            await ws.cache.remove("/data/f.txt")
            vfs.gate = asyncio.Event()
            reading = asyncio.create_task(ws.vfs.read("/data/f.txt"))
            await vfs.reading.wait()
            vfs._store.files["/f.txt"] = b"grown\n"
            await ws.vfs.stat("/data/f.txt", fresh=True)
            vfs.gate.set()
            assert await reading == b"old"
            vfs.gate = None
            assert await ws.vfs.read("/data/f.txt") == b"grown\n"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_write_waits_for_a_fresh_stat_of_its_path(self):
        vfs = _LateStatRAM()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.mkdir("/data/d")
            gate = vfs.gate = asyncio.Event()
            asking = asyncio.create_task(
                ws.vfs.stat("/data/d/f.txt", fresh=True)
            )
            await vfs.asked.wait()
            creating = asyncio.create_task(
                ws.vfs.write("/data/d/f.txt", b"new")
            )
            for _ in range(5):
                await asyncio.sleep(0)
            assert not creating.done()
            gate.set()
            with pytest.raises(FileNotFoundError):
                await asking
            await creating
            await ws.vfs.setxattr("/data/d/f.txt", "user.k", b"v")
            assert await ws.vfs.getxattr("/data/d/f.txt", "user.k") == b"v"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_write_elsewhere_does_not_skip_the_reconcile(self):
        vfs = _LateStatRAM()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            listed = await ws.vfs.stat("/data/f.txt")
            await ws.mount("/data").index.set_dir(
                "/data",
                [("f.txt", listed)],
                datetime.now(timezone.utc) + timedelta(hours=1),
            )
            vfs._store.files["/f.txt"] = b"grown\n"
            gate = vfs.gate = asyncio.Event()
            asking = asyncio.create_task(
                ws.vfs.stat("/data/f.txt", fresh=True)
            )
            await vfs.asked.wait()
            await ws.vfs.write("/data/g.txt", b"g")
            gate.set()
            assert (await asking).size == 6
            assert (await ws.vfs.stat("/data/f.txt")).size == 6
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_folder_now_a_file_spares_a_nested_mount(self):
        outer = _ListedRAM()
        outer.caches_reads = True
        ws = Workspace(
            {"/data": outer, "/data/d/inner": RAMVFS()},
            mode=MountMode.WRITE,
            cache=CacheConfig(),
        )
        try:
            await ws.vfs.mkdir("/data/d")
            await ws.vfs.write("/data/d/x", b"x")
            await ws.vfs.readdir("/data/d")
            await ws.cache.keep_fingerprints({"/data/d/inner/f.txt": "v1"})
            outer._store.files.pop("/d/x")
            outer._store.dirs.discard("/d")
            outer._store.files["/d"] = b"file"
            row = await ws.vfs.stat("/data/d", fresh=True)
            assert row.type is FileType.FILE
            assert (await ws.cache.fingerprints(["/data/d/inner/f.txt"]))[
                0
            ] == "v1"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_follows_a_link_to_current_metadata(self):
        vfs = RAMVFS()
        ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"old")
            await ws.vfs.symlink("/data/link", "f.txt")
            listed = await ws.vfs.stat("/data/f.txt")
            await ws.mount("/data").index.set_dir(
                "/data",
                [("f.txt", listed)],
                datetime.now(timezone.utc) + timedelta(hours=1),
            )
            vfs._store.files["/f.txt"] = b"grown\n"
            assert (await ws.vfs.stat("/data/link")).size == 3
            row = await ws.vfs.stat("/data/link", fresh=True)
            assert row.type is FileType.FILE
            assert row.size == 6
        finally:
            await ws.close()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("binding", ["named", "bound", "active"])
    async def test_fresh_stat_preserves_session_visibility(self, binding):
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/secret.txt", b"classified")
            blind = ws.create_session(
                "blind", permissions={"paths": {"hide": ["/data/secret.txt"]}}
            )
            ws.create_session("seeing", permissions={})
            with pytest.raises(FileNotFoundError):
                if binding == "named":
                    await ws.vfs.stat(
                        "/data/secret.txt", fresh=True, session_id="blind"
                    )
                elif binding == "bound":
                    await Session(ws, "blind").vfs.stat(
                        "/data/secret.txt", fresh=True
                    )
                else:
                    token = set_current_session(blind)
                    try:
                        await ws.vfs.stat(
                            "/data/secret.txt", fresh=True, session_id="seeing"
                        )
                    finally:
                        reset_caller(token)
            assert (
                await ws.vfs.stat("/data/secret.txt", fresh=True)
            ).size == 10
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_fresh_stat_preserves_policy_refusal(self):
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/f.txt", b"body")
            ws.policies.add(_DenyEverything())
            with pytest.raises(PolicyDenied):
                await ws.vfs.stat("/data/f.txt", fresh=True)
        finally:
            await ws.close()


class TestReaddir:
    def test_readdir(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/a.txt", b"a"))
        run(ops.write("/data/dir/b.txt", b"b"))
        entries = run(ops.readdir("/data/dir"))
        assert len(entries) == 2


class TestMkdirRmdir:
    def test_mkdir_and_rmdir(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/newdir"))
        s = run(ops.stat("/data/newdir"))
        assert s.type == FileType.DIRECTORY
        run(ops.rmdir("/data/newdir"))
        with pytest.raises(FileNotFoundError):
            run(ops.stat("/data/newdir"))

    def test_rmdir_nonempty(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"data"))
        with pytest.raises(OSError):
            run(ops.rmdir("/data/dir"))


class TestUnlink:
    def test_unlink(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"data"))
        run(ops.unlink("/data/dir/f.txt"))
        with pytest.raises(FileNotFoundError):
            run(ops.read("/data/dir/f.txt"))


def _two_mount_ops() -> Files:
    return Workspace(
        {"/a/": RAMVFS(), "/b/": RAMVFS()}, mode=MountMode.WRITE
    ).vfs


class TestRename:
    def test_rename(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/old.txt", b"content"))
        run(ops.rename("/data/dir/old.txt", "/data/dir/new.txt"))
        assert run(ops.read("/data/dir/new.txt")) == b"content"
        with pytest.raises(FileNotFoundError):
            run(ops.read("/data/dir/old.txt"))

    def test_rename_across_mounts_refuses_exdev(self):
        # A mount is a filesystem boundary; the dispatcher refuses before
        # any backend is touched, so a kernel-facing caller (a
        # whole-workspace FUSE mount) falls back to copy+unlink instead
        # of writing one backend's path into another's key space.
        ops = _two_mount_ops()
        run(ops.write("/a/x.txt", b"body"))
        with pytest.raises(OSError) as exc:
            run(ops.rename("/a/x.txt", "/b/x.txt"))
        assert exc.value.errno == errno.EXDEV
        assert run(ops.read("/a/x.txt")) == b"body"

    def test_rename_into_a_missing_directory_is_enoent(self):
        # rename(2) resolves the destination's directory before it
        # compares filesystems, so a missing one is ENOENT, not EXDEV.
        ops = _two_mount_ops()
        run(ops.write("/a/x.txt", b"body"))
        with pytest.raises(OSError) as exc:
            run(ops.rename("/a/x.txt", "/elsewhere/x.txt"))
        assert exc.value.errno == errno.ENOENT


class UngrantedRemote(RAMVFS):
    caches_reads = True
    name = "s3"

    def commands(self):
        return [replace(rc, vfs=self.name) for rc in super().commands()]


@pytest.fixture
def deep_only_session():
    """Bind a session whose role hides the parent mount's own content."""
    session = SessionState(
        session_id="agent",
        visibility=Visibility(paths=HiddenPaths(patterns=("/m/*.txt",))),
    )
    token = set_current_session(session)
    yield session
    reset_caller(token)


@pytest.mark.asyncio
async def test_a_namespace_answer_is_not_a_backend_op(deep_only_session):
    # /m/inner is served by no backend: the answer exists only because
    # a mount sits below it. Attributing it to the lexical owner invents
    # a network op against that backend for every such lookup.
    ws = Workspace(
        {"/m/": UngrantedRemote(), "/m/inner/deep/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    try:
        ws.vfs.records.clear()
        assert await ws.vfs.readdir("/m/inner") == ["/m/inner/deep"]
        assert [(r.source, r.is_cache) for r in ws.vfs.records] == [
            ("ram", True)
        ]
    finally:
        await ws.close()


class DenyInner(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if ctx.path.virtual == "/m/inner":
            return Deny(message="no")
        return None


@pytest.mark.asyncio
async def test_a_denied_namespace_answer_is_not_a_backend_op(
    deep_only_session,
):
    # Refusing the synthetic answer does not make the parent backend
    # have served it: a deny suppresses a result nothing was contacted
    # to produce.
    ws = Workspace(
        {"/m/": UngrantedRemote(), "/m/inner/deep/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    try:
        ws.policies.add(DenyInner())
        ws.vfs.records.clear()
        with pytest.raises(PermissionError):
            await ws.vfs.readdir("/m/inner")
        assert [(r.source, r.is_cache) for r in ws.vfs.records] == [
            ("ram", True)
        ]
    finally:
        await ws.close()


class TestCreateTruncate:
    def test_create(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.create("/data/dir/empty.txt"))
        assert run(ops.read("/data/dir/empty.txt")) == b""

    def test_truncate(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello world"))
        run(ops.truncate("/data/dir/f.txt", 5))
        assert run(ops.read("/data/dir/f.txt")) == b"hello"

    def test_truncate_of_a_slash_name_is_a_directory(self):
        # truncate creates a missing file, so `x/` (only ever a
        # directory) answers EISDIR as write does, and nothing is made.
        ops, _ = make_ops()
        with pytest.raises(IsADirectoryError):
            run(ops.truncate("/data/x/", 0))
        assert "/data/x" not in run(ops.readdir("/data"))


class TestSetattr:
    def test_setattr_lands_where_stat_reads_it(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello"))
        run(ops.setattr("/data/dir/f.txt", mode=0o600, uid=4242))
        st = run(ops.stat("/data/dir/f.txt"))
        assert st.mode == 0o600
        assert st.uid == 4242

    def test_setattr_returns_what_the_backend_could_not_keep(
        self, monkeypatch
    ):
        # RAM holds attrs itself, so nothing is left for the overlay and
        # the residual is empty; a mount with no setattr op gets every
        # field back from the dispatcher instead. A backend that keeps
        # nothing never looked for the path, so a missing one is ENOENT.
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello"))
        assert run(ops.setattr("/data/dir/f.txt", mode=0o640)) == {}
        assert run(ops.stat("/data/dir/f.txt")).mode == 0o640

        monkeypatch.setattr(
            RAMVFS, "setattr", AsyncMock(return_value={"uid": 7})
        )
        assert run(ops.setattr("/data/dir/f.txt", uid=7)) == {"uid": 7}
        assert run(ops.stat("/data/dir/f.txt")).uid == 7
        with pytest.raises(FileNotFoundError):
            run(ops.setattr("/data/dir/missing.txt", uid=7))

    def test_setattr_on_a_link_entry_lands_in_the_overlay(self):
        # A link has no backend inode, so the dispatcher keeps its attrs
        # whatever the owning mount can do.
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello"))
        run(ops.symlink("/link", "/data/dir/f.txt"))
        assert run(ops.setattr("/link", mode=0o640, nofollow=True)) == {
            "mode": 0o640
        }

    def test_setattr_writes_a_link_entry_under_nofollow(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello"))
        run(ops.symlink("/data/dir/link", "f.txt"))
        run(ops.setattr("/data/dir/link", uid=7, nofollow=True))
        assert run(ops.stat("/data/dir/f.txt")).uid is None

    def test_setattr_follows_a_link_by_default(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"hello"))
        run(ops.symlink("/data/dir/link", "f.txt"))
        run(ops.setattr("/data/dir/link", uid=9))
        assert run(ops.stat("/data/dir/f.txt")).uid == 9


class TestIsMounted:
    def test_mounted(self):
        ops, _ = make_ops()
        assert ops.is_mounted("/data/file.txt") is True

    def test_not_mounted(self):
        ops, _ = make_ops()
        assert ops.is_mounted("/other/file.txt") is False


class TestMultiMount:
    def test_two_mounts(self):
        one = RAMVFS()
        two = RAMVFS()
        store1 = one._store
        store2 = two._store
        ops = Workspace(
            {"/mem1/": one, "/mem2/": two}, mode=MountMode.WRITE
        ).vfs
        run(ops.mkdir("/mem1/dir"))
        run(ops.mkdir("/mem2/dir"))
        run(ops.write("/mem1/dir/a.txt", b"from store1"))
        run(ops.write("/mem2/dir/b.txt", b"from store2"))
        assert run(ops.read("/mem1/dir/a.txt")) == b"from store1"
        assert run(ops.read("/mem2/dir/b.txt")) == b"from store2"
        assert store1.files.get("/dir/a.txt") == b"from store1"
        assert store2.files.get("/dir/b.txt") == b"from store2"


class TestOpsAgainstSeededStore:
    @pytest.fixture
    def memory_ops(self):
        vfs = RAMVFS()
        store = vfs._store
        store.dirs.add("/")
        store.files["/test.txt"] = b"hello"
        store.modified["/test.txt"] = "2024-01-01T00:00:00"
        ws = Workspace({"/data/": vfs}, mode=MountMode.WRITE)
        return ws.vfs, store

    def test_read(self, memory_ops):
        ops, _ = memory_ops
        assert run(ops.read("/data/test.txt")) == b"hello"

    def test_write(self, memory_ops):
        ops, store = memory_ops
        run(ops.write("/data/test.txt", b"world"))
        assert store.files["/test.txt"] == b"world"

    def test_stat(self, memory_ops):
        ops, _ = memory_ops
        st = run(ops.stat("/data/test.txt"))
        assert st.name == "test.txt"


class _SealInner(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.path.virtual == "/data/inner":
            return Deny("sealed\n")
        return None


def _structure_only_ops(policies: list[Policy]) -> Files:
    """A facade whose only mount sits below the probed path, so no mount
    serves /data/inner and the answer is namespace structure."""
    return Workspace(
        {"/data/inner/deep/": RAMVFS()},
        mode=MountMode.WRITE,
        policies=policies,
    ).vfs


class TestStructureFallbackGates:
    def test_the_synthetic_answer_still_clears_admission(self):
        # Mirrors the dispatcher: a policy that bounds readdir or
        # stat by path must cover a structure-only directory too.
        ops = _structure_only_ops([_SealInner()])
        with pytest.raises(PolicyDenied):
            run(ops.readdir("/data/inner"))
        with pytest.raises(PolicyDenied):
            run(ops.stat("/data/inner"))

    def test_the_synthetic_answer_serves_when_no_policy_objects(self):
        ops = _structure_only_ops([])
        assert run(ops.readdir("/data/inner")) == ["/data/inner/deep"]


def _granted_child_ops() -> Files:
    """A facade with a real mount at /data and a nested one at
    /data/inner/deep, for sessions granted only the deep one."""
    return Workspace(
        {"/data/": RAMVFS(), "/data/inner/deep/": RAMVFS()},
        mode=MountMode.WRITE,
    ).vfs


@pytest.fixture
def deep_scoped_session():
    """Bind a session whose role hides everything /data holds itself,
    leaving the nested mount below it reachable."""
    session = SessionState(
        session_id="agent",
        visibility=Visibility(
            paths=HiddenPaths(paths=("/data/other", "/data/f.txt"))
        ),
    )
    token = set_current_session(session)
    yield session
    reset_caller(token)


class TestStructureOnlyParent:
    def test_walking_down_to_the_nested_mount_answers(
        self, deep_scoped_session
    ):
        # /data is real; the mount below it already put "data" in the
        # root listing, so readdir and stat answer with the structure.
        ops = _granted_child_ops()
        assert run(ops.readdir("/data")) == ["/data/inner"]
        st = run(ops.stat("/data"))
        assert st.type is FileType.DIRECTORY

    def test_paths_the_structure_does_not_owe_still_deny(
        self, deep_scoped_session
    ):
        # A structure answer for the parent opens nothing below it: a
        # hidden path reads as absent and refuses to be created, which
        # is the one pair of answers a hide gives everywhere.
        ops = _granted_child_ops()
        with pytest.raises(FileNotFoundError):
            run(ops.readdir("/data/other"))
        with pytest.raises(PermissionError):
            run(ops.write("/data/f.txt", b"x"))


class _CountingPre(Policy):
    def __init__(self):
        self.calls = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.calls.append((ctx.call.name, ctx.path.virtual))
        return None


class _WriteOnly(Policy):
    def __init__(self):
        self.calls = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.calls.append((ctx.call.name, ctx.write))
        return Deny("write-only") if ctx.call.name == "read" else None


class _DenyEverything(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        return Deny("sealed\n")


class TestAttachedOpsOneDispatcher:
    """A workspace-attached Files delegates every op to the dispatcher."""

    @pytest.mark.asyncio
    async def test_gates_fire_exactly_once_per_op(self):
        counter = _CountingPre()
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        try:
            ws.policies.add(counter)
            await ws.vfs.write("/data/x.txt", b"body")
            assert counter.calls.count(("write", "/data/x.txt")) == 1
            counter.calls.clear()
            assert await ws.vfs.read("/data/x.txt") == b"body"
            assert counter.calls.count(("read", "/data/x.txt")) == 1
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_records_survive_the_delegation(self):
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/data/x.txt", b"12345")
            assert await ws.vfs.read("/data/x.txt") == b"12345"
            recorded = {(r.op, r.path, r.bytes) for r in ws.vfs.records}
            assert ("write", "/data/x.txt", 5) in recorded
            assert ("read", "/data/x.txt", 5) in recorded
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_pre_vfs_deny_records_nothing(self):
        # The mirror of "a post deny still records the completed op"
        # (pinned in tests/workspace/workspace/test_policies.py): a pre
        # deny means the backend never ran, so nothing is recorded.
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        try:
            ws.policies.add(_DenyEverything())
            with pytest.raises(PolicyDenied):
                await ws.vfs.write("/data/x.txt", b"body")
            assert ws.vfs.records == []
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_read_only_mount_refuses_writes_at_the_dispatcher(self):
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.READ)
        try:
            with pytest.raises(PermissionError):
                await ws.vfs.write("/data/x.txt", b"body")
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_attached_rename_stays_inside_a_mount(self):
        ws = Workspace(
            {"/a/": RAMVFS(), "/b/": RAMVFS()}, mode=MountMode.WRITE
        )
        try:
            await ws.vfs.write("/a/x.txt", b"body")
            await ws.vfs.rename("/a/x.txt", "/a/y.txt")
            assert await ws.vfs.read("/a/y.txt") == b"body"
            with pytest.raises(OSError) as exc:
                await ws.vfs.rename("/a/y.txt", "/b/x.txt")
            assert exc.value.errno == errno.EXDEV
            assert await ws.vfs.read("/a/y.txt") == b"body"
        finally:
            await ws.close()


class TestProbesAndConveniences:
    """The surface union with the TS facade (R7b).

    Only a path that does not resolve reads back False from the probes
    (absent, outside every mount, or under a plain file); an auth
    failure or a backend bug propagates, since acting on a false
    "missing" means overwriting or recreating data that is there.
    """

    def test_exists_answers_the_three_cases(self):
        ops, _ = make_ops()
        run(ops.write("/data/a.txt", b"x"))
        run(ops.mkdir("/data/dir"))
        assert run(ops.exists("/data/a.txt")) is True
        assert run(ops.exists("/data/dir")) is True
        assert run(ops.exists("/data/nope.txt")) is False
        assert run(ops.exists("/nowhere/x.txt")) is False

    def test_a_path_under_a_plain_file_reads_back_missing(self):
        # The other lookup failure besides ENOENT: `test -e` and
        # os.path.exists answer False for it.
        ops, _ = make_ops()
        run(ops.write("/data/a.txt", b"x"))
        assert run(ops.exists("/data/a.txt/x")) is False
        assert run(ops.is_dir("/data/a.txt/x")) is False
        assert run(ops.is_file("/data/a.txt/x")) is False

    def test_is_dir_and_is_file_split_on_the_stat_type(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/f.txt", b"x"))
        assert run(ops.is_dir("/data/dir")) is True
        assert run(ops.is_file("/data/dir")) is False
        assert run(ops.is_file("/data/dir/f.txt")) is True
        assert run(ops.is_dir("/data/dir/f.txt")) is False
        assert run(ops.is_dir("/data/nope")) is False
        assert run(ops.is_file("/data/nope")) is False

    def test_list_files_keeps_files_only_as_basenames(self):
        ops, _ = make_ops()
        run(ops.mkdir("/data/dir"))
        run(ops.write("/data/dir/a.txt", b"1"))
        run(ops.mkdir("/data/dir/sub"))
        assert run(ops.list_files("/data/dir")) == ["a.txt"]


class TestPerCallSession:
    """``session_id`` on an op, and the one rule that bounds it.

    A shell line *sets* the session; an op *inherits* it. So the
    argument names the session to run as when no line is running, and
    the line's session wins when one is. That second half is what keeps
    a handler reaching the dispatcher from widening the view it was given.
    """

    @staticmethod
    def _split_ws() -> Workspace:
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        run(ws.vfs.write("/data/secret.txt", b"classified"))
        run(ws.vfs.write("/data/open.txt", b"public"))
        ws.create_session(
            "blind", permissions={"paths": {"hide": ["/data/secret.txt"]}}
        )
        ws.create_session("seeing", permissions={})
        return ws

    def test_an_op_runs_as_the_session_it_names(self):
        ws = self._split_ws()
        try:
            assert (
                run(ws.vfs.read("/data/secret.txt", session_id="seeing"))
                == b"classified"
            )
            assert (
                run(ws.vfs.exists("/data/secret.txt", session_id="blind"))
                is False
            )
            assert run(ws.vfs.readdir("/data", session_id="blind")) == [
                "/data/open.txt"
            ]
        finally:
            run(ws.close())

    def test_the_named_session_confines_a_write(self):
        ws = self._split_ws()
        try:
            with pytest.raises(PermissionError):
                run(ws.vfs.write("/data/secret.txt", b"x", session_id="blind"))
        finally:
            run(ws.close())

    def test_a_forwarding_method_carries_the_session(self):
        # list_files/is_file answer through readdir/stat, so the session
        # has to survive the hop or a convenience method would quietly
        # read as the default.
        ws = self._split_ws()
        try:
            assert run(ws.vfs.list_files("/data", session_id="blind")) == [
                "open.txt"
            ]
            assert (
                run(ws.vfs.is_file("/data/secret.txt", session_id="blind"))
                is False
            )
        finally:
            run(ws.close())

    def test_a_line_in_progress_outranks_the_named_session(self):
        # The dispatcher never widens a caller's view: a command running for
        # a confined session cannot read as a wider one by naming it.
        ws = self._split_ws()
        session = SessionState(
            session_id="blind",
            visibility=Visibility(
                paths=HiddenPaths(paths=("/data/secret.txt",))
            ),
        )
        token = set_current_session(session)
        try:
            assert (
                run(ws.vfs.exists("/data/secret.txt", session_id="seeing"))
                is False
            )
        finally:
            reset_caller(token)
            run(ws.close())

    def test_no_session_named_is_the_facade_s_own(self):
        ws = self._split_ws()
        try:
            files = Session(ws, "blind").vfs
            assert run(files.exists("/data/secret.txt")) is False
            assert run(ws.vfs.exists("/data/secret.txt")) is True
        finally:
            run(ws.close())


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_a_stream_flag_held_in_a_bool_picks_the_answer(stream: bool):
    ws = Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/r/a.txt", b"hi")
        got = await ws.vfs.read("/r/a.txt", stream=stream)
        assert isinstance(got, bytes) is not stream
        assert await materialize(got) == b"hi"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_read_is_recorded_once_it_ends():
    ws = Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/r/a.txt", b"x" * 100)
        before = len(ws.vfs.records)
        stream = await ws.vfs.read("/r/a.txt", stream=True)
        assert len(ws.vfs.records) == before
        assert b"".join([chunk async for chunk in stream]) == b"x" * 100
        stream = await ws.vfs.read("/r/a.txt", stream=True)
        await stream.aclose()
        assert [(r.op, r.bytes) for r in ws.vfs.records[before:]] == [
            ("read", 100),
            ("read", 100),
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_read_holds_one_chunk_at_a_time(tmp_path):
    (tmp_path / "big.bin").write_bytes(b"\0" * (16 * 1024 * 1024))
    ws = Workspace({"/d/": DiskVFS(root=str(tmp_path))}, mode=MountMode.READ)
    try:
        tracemalloc.start()
        stream = await ws.vfs.read("/d/big.bin", stream=True)
        total = 0
        async for chunk in stream:
            total += len(chunk)
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        assert total == 16 * 1024 * 1024
        assert peak < 2 * 1024 * 1024
    finally:
        await ws.close()


def test_is_mounted_skips_the_anchor_and_claims_for_a_root_mount():
    # The open()/os entry point asks this: the scratch root nobody mounted
    # leaves the host its paths, a mount made at / takes every one.
    anchored = Workspace({"/data/": RAMVFS()})
    assert anchored.vfs.is_mounted("/data/x.txt")
    assert not anchored.vfs.is_mounted("/tmp/x.txt")
    rooted = Workspace({"/": RAMVFS()})
    assert rooted.vfs.is_mounted("/tmp/x.txt")


@pytest.mark.asyncio
async def test_a_call_to_another_workspace_is_on_that_workspaces_op_log():
    # A handler on one workspace's line reading another workspace's files:
    # the read is the other workspace's, in its op log, not the line's.
    other = Workspace({"/o/": RAMVFS()}, mode=MountMode.WRITE)
    await other.vfs.write("/o/f.txt", b"theirs\n")
    del other.vfs.records[:]

    @command("peek", vfs="ram", spec=CommandSpec())
    async def peek(accessor, paths, texts, opts):
        return await other.vfs.read("/o/f.txt"), IOResult()

    ws = Workspace({"/m/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.mount("/m").register_commands([peek])
        await ws.shell("cd /m")
        result = await ws.shell("peek")
        assert result.stdout == b"theirs\n"
        assert [(r.op, r.path) for r in other.vfs.records] == [
            ("read", "/o/f.txt")
        ]
        assert "/o/f.txt" not in [r.path for r in ws.vfs.records]
    finally:
        await ws.close()
        await other.close()


@pytest.mark.asyncio
async def test_a_write_admission_check_takes_no_record():
    # The check writes nothing, so a record of it would read as a write
    # and drop the path's snapshot pin.
    ws = Workspace({"/o/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/o/f.txt", b"mine\n")
        del ws.vfs.records[:]
        await ws.vfs.dispatch(
            "write", PathSpec.from_str_path("/o/f.txt"), admit_only=True
        )
        assert ws.vfs.records == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_policys_read_leaves_the_op_it_judges_on_the_op_log():
    # A pre_vfs policy reading through the dispatcher, as a profile
    # script's read does: what it reads is no record of the unlink it
    # judges, which RAM does not record itself.
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)

    class Reads(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> None:
            if ctx.call.name == "unlink":
                await ws.dispatch("read", PathSpec.from_str_path("/d/rules"))
            return None

    try:
        await ws.vfs.write("/d/rules", b"keep\n")
        await ws.vfs.write("/d/f", b"gone\n")
        ws.policies.add(Reads())
        del ws.vfs.records[:]
        await ws.vfs.unlink("/d/f")
        assert [(r.op, r.path) for r in ws.vfs.records] == [
            ("read", "/d/rules"),
            ("unlink", "/d/f"),
        ]
    finally:
        await ws.close()


class _DenyOne(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        refused = ctx.write and ctx.path.virtual == "/rw/no"
        return Deny("sealed\n") if refused else None


def _counted(vfs: RAMVFS) -> list[list[str]]:
    """Note each batch the VFS is handed, by its files' paths."""
    asked: list[list[str]] = []
    batch_write = vfs.batch_write

    async def counting(files: list[tuple[PathSpec, bytes]]) -> None:
        asked.append([spec.virtual for spec, _ in files])
        await batch_write(files)

    vfs.batch_write = counting  # type: ignore[method-assign]
    return asked


class TestBatchWrite:
    @pytest.mark.asyncio
    async def test_each_store_takes_its_files_in_one_request(self, tmp_path):
        # Two RAM mounts take theirs in one request each; a disk mount,
        # which writes no batch, takes each file on its own. Every file
        # reads back, from the read cache too, and is recorded once.
        one, two = RAMVFS(), RAMVFS()
        asked_one, asked_two = _counted(one), _counted(two)
        ws = Workspace(
            {"/a/": one, "/b/": two, "/d/": DiskVFS(str(tmp_path))},
            mode=MountMode.WRITE,
            cache=CacheConfig(limit="1MB"),
        )
        try:
            await ws.vfs.write("/a/x", b"old")
            assert await ws.vfs.read("/a/x") == b"old"
            ws.vfs.records.clear()
            failures = await ws.vfs.batch_write(
                [
                    ("/a/x", b"new"),
                    ("/b/y", b"why"),
                    ("/a/z", b"zed"),
                    ("/d/w", b"disk"),
                ]
            )
            assert failures == [None, None, None, None]
            assert sorted(map(sorted, asked_one)) == [["/a/x", "/a/z"]]
            assert asked_two == [["/b/y"]]
            assert await ws.vfs.read("/a/x") == b"new"
            assert await ws.vfs.read("/a/z") == b"zed"
            assert await ws.vfs.read("/b/y") == b"why"
            assert (tmp_path / "w").read_bytes() == b"disk"
            writes = sorted(r.path for r in ws.vfs.records if r.op == "write")
            assert writes == ["/a/x", "/a/z", "/b/y", "/d/w"]
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_batch_is_let_in_past_a_capture_once(self):
        # Its files count as one write under way: a capture that starts
        # between two of them never holds one back while the other waits
        # on the batch, which would stall both until the capture gave up.
        vfs = RAMVFS()
        ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
        under_way: list[int] = []
        batch_write = vfs.batch_write

        async def counting(files: list[tuple[PathSpec, bytes]]) -> None:
            under_way.append(ws._writes)
            await batch_write(files)

        vfs.batch_write = counting  # type: ignore[method-assign]
        try:
            failures = await ws.vfs.batch_write([("/x", b"x"), ("/y", b"y")])
            assert failures == [None, None]
            assert under_way == [1]
            assert ws._writes == 0
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_cancelled_file_holds_the_batch_until_the_rest_land(self):
        # One store's request is cancelled while another's still runs: the
        # batch is raised only once that one lands, so its write counts as
        # under way the whole time and a capture can never start between.
        cut, slow = RAMVFS(), RAMVFS()
        ws = Workspace({"/cut/": cut, "/slow/": slow}, mode=MountMode.WRITE)
        gate = asyncio.Event()
        started = asyncio.Event()
        slow_write = slow.batch_write

        async def cancelled(files: list[tuple[PathSpec, bytes]]) -> None:
            raise asyncio.CancelledError

        async def waiting(files: list[tuple[PathSpec, bytes]]) -> None:
            started.set()
            await gate.wait()
            await slow_write(files)

        cut.batch_write = cancelled  # type: ignore[method-assign]
        slow.batch_write = waiting  # type: ignore[method-assign]
        try:
            batch = asyncio.ensure_future(
                ws.vfs.batch_write(
                    [
                        ("/cut/a", b"a"),
                        ("/cut/b", b"b"),
                        ("/slow/c", b"c"),
                        ("/slow/d", b"d"),
                    ]
                )
            )
            await started.wait()
            for _ in range(5):
                await asyncio.sleep(0)
            assert not batch.done()
            assert ws._writes == 1
            gate.set()
            with pytest.raises(asyncio.CancelledError):
                await batch
            assert ws._writes == 0
            assert await ws.vfs.read("/slow/c") == b"c"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_each_file_meets_every_check_of_its_own(self):
        # A read-only mount and a policy's refusal fail their own files
        # before the request; the rest of the batch still lands.
        rw = RAMVFS()
        asked = _counted(rw)
        ws = Workspace(
            {
                "/ro/": (RAMVFS(), MountMode.READ),
                "/rw/": (rw, MountMode.WRITE),
            }
        )
        try:
            ws.policies.add(_DenyOne())
            failures = await ws.vfs.batch_write(
                [("/ro/x", b"x"), ("/rw/no", b"no"), ("/rw/yes", b"yes")]
            )
            assert isinstance(failures[0], PermissionError)
            assert isinstance(failures[1], PolicyDenied)
            assert failures[2] is None
            assert asked == [["/rw/yes"]]
            assert await ws.vfs.read("/rw/yes") == b"yes"
            assert not await ws.vfs.exists("/rw/no")
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_a_refused_request_fails_every_file_on_its_store(self):
        vfs = RAMVFS()
        ws = Workspace({"/a/": vfs}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/a/x", b"kept")
            failures = await ws.vfs.batch_write(
                [("/a/x", b"lost"), ("/a/gone/y", b"y")]
            )
            assert all(isinstance(f, FileNotFoundError) for f in failures)
            assert await ws.vfs.read("/a/x") == b"kept"
        finally:
            await ws.close()

    @pytest.mark.asyncio
    async def test_two_names_of_one_file_never_wait_on_each_other(self):
        # A link and its target hold one name: the second write leaves
        # the batch and lands after the first, instead of waiting for a
        # batch that waits for it.
        ws = Workspace({"/a/": RAMVFS()}, mode=MountMode.WRITE)
        try:
            await ws.vfs.write("/a/f", b"")
            await ws.vfs.symlink("/a/link", "f")
            failures = await asyncio.wait_for(
                ws.vfs.batch_write([("/a/f", b"one"), ("/a/link", b"two")]),
                5,
            )
            assert failures == [None, None]
            assert await ws.vfs.read("/a/f") in (b"one", b"two")
        finally:
            await ws.close()
