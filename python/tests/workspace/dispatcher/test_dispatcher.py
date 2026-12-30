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
import dataclasses
import errno
import math
from collections.abc import AsyncIterator
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from mirage import ReadDirOptions
from mirage.cache.file.config import CacheConfig
from mirage.cache.index import NULL_INDEX, IndexCacheStore, IndexConfig
from mirage.cache.index.scope import command_scope
from mirage.commands.builtin.utils.links import mount_view
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.context import (
    Caller,
    current_caller,
    reset_caller,
    set_current_session,
)
from mirage.core.api.client import api_request, status_error
from mirage.core.api.errors import ResponseTooLargeError
from mirage.core.api.responses import CommandAnswers
from mirage.core.time_range import followed_day
from mirage.errors import FsCondition, posix_errno
from mirage.errors.types import ReadOnlyError, WalkDeclinedError
from mirage.io import OpReport
from mirage.io.constants import SPOOL_MEMORY_LIMIT
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import body_limit, memory_room
from mirage.io.stream import yield_bytes
from mirage.io.types import ByteSource
from mirage.mount.changes import SERVED_BY
from mirage.observe.context import (
    RecordingScope,
    record,
    record_stream,
    start_op,
)
from mirage.observe.record import OpRecord
from mirage.policy import (
    Action,
    Decision,
    Deny,
    Outcome,
    Policies,
    Policy,
    PolicyDenied,
    Scope,
    VfsContext,
    VfsResultContext,
)
from mirage.policy.constants import ALL_COMMANDS
from mirage.policy.mixin import SessionScopedMixin
from mirage.rs.namespace import Namespace
from mirage.types import (
    DirListing,
    FileStat,
    FileType,
    HiddenPaths,
    Limit,
    MountMode,
    OnExceed,
    PathSpec,
    ReadPolicy,
    ReadSpec,
    VfsCall,
    Visibility,
    WritePolicy,
)
from mirage.utils.clock import ManualClock
from mirage.utils.errors import MirageAbortError
from mirage.utils.ranges import slice_window
from mirage.utils.stat_view import ident
from mirage.vfs.base import VFS
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.constants import POLICY_WRITE_OPS
from mirage.workspace.dispatcher.dispatcher import Dispatcher, _MountChannel
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.spec import Mount
from mirage.workspace.planner.walk import dispatched_read_tree, tree_walk
from mirage.workspace.session import SessionState
from tests.fixtures.dispatched_ops import (
    CachingRAM,
    DenyLocked,
    SearchedRAM,
    path_of,
    ruled,
    searched,
    tree,
)
from tests.fixtures.vfs_io import dispatched, override, render


class DenyWrites(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.write:
            return Deny("no writes\n")
        return None


class DenyRemnantUnlink(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.call.name == "unlink" and ctx.path.virtual == "/a/d/sec/k":
            return Deny("protected\n")
        return None


class DenyUnlinkAfter(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return Deny("too late") if ctx.call.name == "unlink" else None


class _FailingRAM(RAMVFS):
    """A RAM VFS whose listing or deletion fails with an error of its own
    type once armed, as an API backend's can (box raises its own)."""

    failing: str | None = None

    async def readdir(self, path: PathSpec) -> list[str]:
        if self.failing == "readdir":
            raise RuntimeError("api exploded")
        return await super().readdir(path)

    async def unlink(self, path: PathSpec) -> None:
        if self.failing == "unlink":
            raise RuntimeError("api exploded")
        await super().unlink(path)


def _dispatcher(policies: Policies) -> tuple[Dispatcher, MagicMock]:
    namespace = MagicMock()
    namespace.ensure_loaded = AsyncMock()
    namespace.follow = MagicMock(side_effect=lambda p: p)
    namespace.follow_parent = MagicMock(side_effect=lambda p: p)
    namespace.nodes = Namespace()
    mount = MagicMock()
    mount.prefix = "/data/"
    mount.retiring = False
    mount.ensure_ready = AsyncMock()
    mount.vfs.caches_reads = True
    mount.renders = MagicMock(return_value=False)
    mount.writes = MagicMock(return_value=False)
    mount.call = AsyncMock(return_value=b"cold")
    mount.cache_manager = None
    namespace.try_mount_for = MagicMock(return_value=mount)
    namespace.registry.policies = policies
    cache = MagicMock()
    cache.get_versioned = AsyncMock(return_value=(b"warm", None))
    dispatcher = Dispatcher(namespace, cache)
    reconciler = MagicMock()
    reconciler.may_serve_cached = AsyncMock(return_value=True)
    dispatcher._reconciler = reconciler
    return dispatcher, cache


@pytest.mark.asyncio
async def test_warm_cache_read_cannot_bypass_pre_vfs():
    # The #241 failure class: a cached read served without consulting
    # the policy would make the cache a policy bypass. The method fires
    # before the cache lookup, so the warm path refuses identically.
    policies = Policies()
    policies.add(DenyLocked())
    dispatcher, cache = _dispatcher(policies)
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("read", path_of("/data/locked/a.txt"))
    cache.get_versioned.assert_not_awaited()


@pytest.mark.asyncio
async def test_warm_cache_read_serves_when_no_policy_objects():
    policies = Policies()
    policies.add(DenyLocked())
    dispatcher, cache = _dispatcher(policies)
    result, _ = await dispatcher.dispatch("read", path_of("/data/open/a.txt"))
    assert result == b"warm"
    cache.get_versioned.assert_awaited_once()


@pytest.mark.asyncio
async def test_an_op_of_an_aborted_line_does_not_begin():
    # TypeScript's guardDispatch refuses the op the same way
    # (abort.test.ts): once an event the command's line answers fired,
    # nothing of the op reaches the cache or the mount.
    dispatcher, cache = _dispatcher(Policies())
    quiet, fired = asyncio.Event(), asyncio.Event()
    fired.set()
    path = path_of("/data/open/a.txt")
    result, _ = await dispatcher.dispatch(
        "read", path, caller=Caller(aborts=(quiet,))
    )
    assert result == b"warm"
    with pytest.raises(MirageAbortError):
        await dispatcher.dispatch(
            "read", path, caller=Caller(aborts=(quiet, fired))
        )
    cache.get_versioned.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_refused_write_closes_the_stream_it_was_handed():
    # A write closes its payload when it ends, however it ends, so a
    # caller hands a response body or an open file over and forgets it.
    # The refusal comes before the write begins and closes it too.
    dispatcher, _ = _dispatcher(Policies())
    fired = asyncio.Event()
    fired.set()
    closed = []

    async def body():
        try:
            yield b"late"
        finally:
            closed.append(True)

    payload = body()
    assert await anext(payload) == b"late"
    with pytest.raises(MirageAbortError):
        await dispatcher.dispatch(
            "write",
            path_of("/data/open/a.txt"),
            caller=Caller(aborts=(fired,)),
            data=payload,
        )
    assert closed == [True]


@pytest.mark.asyncio
async def test_setattr_classifies_as_a_write():
    # touch on an existing file mutates via setattr, which is absent
    # from the dispatcher's own invalidation set; the policy write
    # classification must still cover it.
    policies = Policies()
    policies.add(DenyWrites())
    dispatcher, _ = _dispatcher(policies)
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("setattr", path_of("/data/a.txt"))
    result, _ = await dispatcher.dispatch("stat", path_of("/data/a.txt"))
    assert result == b"cold"


@pytest.mark.asyncio
async def test_symlink_classifies_as_a_write():
    # A symlink create is a name-plane write the dispatcher itself answers;
    # the policy write classification must cover it like any mutation.
    policies = Policies()
    policies.add(DenyWrites())
    dispatcher, _ = _dispatcher(policies)
    ns = dispatcher._namespace
    ns.registry.mounts = MagicMock(
        return_value=[ns.try_mount_for.return_value]
    )
    ns.symlink = AsyncMock()
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("symlink", path_of("/data/lk"), target="x")
    ns.symlink.assert_not_awaited()


@pytest.mark.asyncio
async def test_readlink_answers_from_the_namespace():
    # readlink is the read twin: the namespace table is the authority,
    # never a backend, and the operand is not rewritten through follow.
    dispatcher, _ = _dispatcher(Policies())
    ns = dispatcher._namespace
    ns.registry.mounts = MagicMock(
        return_value=[ns.try_mount_for.return_value]
    )
    ns.readlink = MagicMock(return_value="x.txt")
    result, _ = await dispatcher.dispatch("readlink", path_of("/data/lk"))
    assert result == "x.txt"
    ns.follow.assert_not_called()


def _structure_only(dispatcher) -> None:
    """Point the mocks at a path no mount serves but structure knows:
    try_mount_for misses, while a mount deeper down makes the namespace
    answer readdir/stat for its parent."""
    namespace = dispatcher._namespace
    namespace.try_mount_for = MagicMock(return_value=None)
    deep = MagicMock()
    deep.prefix = "/data/locked/inner/deep/"
    namespace.registry.visible_mounts = MagicMock(return_value=[deep])
    namespace.symlink_targets = MagicMock(return_value={})
    namespace.namespace_stat = MagicMock(return_value=("inner", 3))


@pytest.mark.asyncio
async def test_structure_fallback_still_clears_admission():
    # A path with no owning mount can still answer readdir/stat from
    # namespace structure. That synthetic answer must pass the same
    # gates as a backend one, or "no mount here" is a policy bypass.
    policies = Policies()
    policies.add(DenyLocked())
    dispatcher, _ = _dispatcher(policies)
    _structure_only(dispatcher)
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("readdir", path_of("/data/locked/inner"))
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("stat", path_of("/data/locked/inner"))


@pytest.mark.asyncio
async def test_structure_fallback_serves_when_no_policy_objects():
    dispatcher, _ = _dispatcher(Policies())
    _structure_only(dispatcher)
    result, _ = await dispatcher.dispatch(
        "readdir", path_of("/data/locked/inner")
    )
    assert result == ["/data/locked/inner/deep"]


@pytest.fixture
def scoped_session():
    """Bind a session whose profile hides the parent mount's own content,
    leaving the mount nested below it reachable."""
    session = SessionState(
        session_id="agent",
        visibility=Visibility(
            paths=HiddenPaths(
                paths=("/data/locked/other", "/data/locked/f.txt")
            )
        ),
    )
    token = set_current_session(session)
    yield session
    reset_caller(token)


@pytest.mark.asyncio
async def test_a_structure_answer_still_clears_the_sessions_hides(
    scoped_session,
):
    # The synthetic answer passes the session's view as well as the
    # policy chain: it is produced above every backend, so a path the
    # profile hides would otherwise be served by the one code path that
    # asks no mount anything.
    dispatcher, _ = _dispatcher(Policies())
    _structure_only(dispatcher)
    result, _ = await dispatcher.dispatch(
        "readdir", path_of("/data/locked/inner")
    )
    assert result == ["/data/locked/inner/deep"]
    with pytest.raises(FileNotFoundError):
        await dispatcher.dispatch("readdir", path_of("/data/locked/other"))


@pytest.mark.asyncio
async def test_a_hidden_path_denies_a_read_and_refuses_a_create(
    scoped_session,
):
    # The hide's two verdicts, at the dispatcher every surface comes through:
    # absent on a read, EACCES on a create, and a write is never served
    # from structure.
    dispatcher, _ = _dispatcher(Policies())
    _structure_only(dispatcher)
    with pytest.raises(FileNotFoundError):
        await dispatcher.dispatch("stat", path_of("/data/locked/other"))
    with pytest.raises(PermissionError):
        await dispatcher.dispatch(
            "write", path_of("/data/locked/f.txt"), data=b"x"
        )


@pytest.mark.asyncio
async def test_a_create_under_a_hidden_directory_is_absent_like_its_reads(
    scoped_session,
):
    # Every read on a hidden directory answers ENOENT, and a create
    # beneath it used to answer EACCES, so a session could map a
    # profile's hidden prefixes by probing writes. The parent decides:
    # under a hidden directory a create is ENOENT, and at a hidden name
    # under a visible directory it keeps EACCES, the way an existing
    # file the session cannot write does. A rename destination is a
    # create and answers the same way, and so is truncate, which
    # creates a missing file at the requested length.
    dispatcher, _ = _dispatcher(Policies())
    for op, kwargs in (
        ("write", {"data": b"x"}),
        ("mkdir", {}),
        ("create", {}),
        ("truncate", {"length": 0}),
    ):
        with pytest.raises(FileNotFoundError):
            await dispatcher.dispatch(
                op, path_of("/data/locked/other/new.txt"), **kwargs
            )
    with pytest.raises(PermissionError):
        await dispatcher.dispatch(
            "truncate", path_of("/data/locked/f.txt"), length=0
        )
    with pytest.raises(FileNotFoundError):
        await dispatcher.dispatch(
            "rename",
            path_of("/data/locked/a.txt"),
            dst=path_of("/data/locked/other/moved"),
        )
    with pytest.raises(PermissionError):
        await dispatcher.dispatch("mkdir", path_of("/data/locked/other"))
    with pytest.raises(PermissionError):
        await dispatcher.dispatch(
            "rename",
            path_of("/data/locked/a.txt"),
            dst=path_of("/data/locked/f.txt"),
        )


@pytest.mark.asyncio
async def test_unlink_removes_a_namespace_link():
    # The dispatcher creates links (`symlink`), so it has to remove them too:
    # a link has no backend entry, so forwarding the unlink reaches a
    # backend that has never heard of the name and answers ENOENT,
    # leaving the link in place. That is what left `git checkout` unable
    # to drop a link the other branch does not have.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("ln -s a.txt /ram/link")
        assert ws._namespace.is_link("/ram/link")
        await ws.dispatch("unlink", PathSpec.from_str_path("/ram/link"))
        assert not ws._namespace.is_link("/ram/link")
        listing = await ws.shell("ls /ram")
        assert b"link" not in (listing.stdout or b"")


@pytest.mark.asyncio
async def test_unlink_of_an_ordinary_file_still_reaches_the_backend():
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.dispatch("unlink", PathSpec.from_str_path("/ram/a.txt"))
        listing = await ws.shell("ls /ram")
        assert (listing.stdout or b"").strip() == b""


@pytest.mark.asyncio
async def test_rename_moves_a_namespace_link():
    # Same fact as the unlink above, one verb along: a guest's os.rename
    # of a link forwarded to a backend that had never heard of the name,
    # so it answered ENOENT with the link still under the old one.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("ln -s a.txt /ram/link")
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/ram/link"),
            dst=PathSpec.from_str_path("/ram/moved"),
        )
        assert not ws._namespace.is_link("/ram/link")
        assert ws._namespace.readlink("/ram/moved") == "a.txt"


@pytest.mark.asyncio
async def test_rename_carries_the_nodes_below_a_directory():
    # A rename re-anchors a whole subtree, and the part of it no backend
    # can see has to move with it: the link below the source used to
    # stay at a name the rename had emptied, so the moved directory was
    # missing it and the old name still answered readlink.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s a.txt /ram/d/link")
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/ram/d"),
            dst=PathSpec.from_str_path("/ram/e"),
        )
        assert not ws._namespace.is_link("/ram/d/link")
        assert ws._namespace.readlink("/ram/e/link") == "a.txt"


@pytest.mark.asyncio
async def test_rename_refuses_a_destination_holding_a_link():
    # A link is a directory entry no backend can see, so a destination
    # the backend reads as empty is not: POSIX rename(2) answers
    # ENOTEMPTY for it (probed on debian:stable-slim, where a directory
    # holding one broken symlink refuses the rename). Letting the
    # backend decide replaced the directory and deleted the link with
    # it, which loses namespace state where the kernel refuses.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s a.txt /ram/d/link")
        await ws.shell("ln -s gone /ram/e/stale")
        with pytest.raises(OSError) as caught:
            await ws.dispatch(
                "rename",
                PathSpec.from_str_path("/ram/d"),
                dst=PathSpec.from_str_path("/ram/e"),
            )
        assert caught.value.errno == errno.ENOTEMPTY
        # Nothing moved: both ends are as they were.
        assert ws._namespace.readlink("/ram/e/stale") == "gone"
        assert ws._namespace.readlink("/ram/d/link") == "a.txt"


@pytest.mark.asyncio
async def test_rename_replaces_an_empty_destination():
    # The other half of rename(2): a destination with nothing in it is
    # replaced, and the subtree re-anchors onto the new name.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s a.txt /ram/d/link")
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/ram/d"),
            dst=PathSpec.from_str_path("/ram/e"),
        )
        assert ws._namespace.readlink("/ram/e/link") == "a.txt"
        assert not ws._namespace.is_link("/ram/d/link")


@pytest.mark.asyncio
async def test_a_no_follow_stat_answers_a_links_own_row():
    # lstat asks for the row only the node table holds. Without it every
    # surface rebuilt the row from the target string and reported epoch
    # zero, so a no-follow utime persisted and stayed invisible.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("ln -s a.txt /ram/link")
        link = PathSpec.from_str_path("/ram/link")
        row, _ = await ws.dispatch("stat", link, nofollow=True)
        assert row.type == FileType.SYMLINK
        assert row.size == len("a.txt")
        await ws.dispatch(
            "setattr",
            link,
            mode=None,
            uid=None,
            gid=None,
            atime=None,
            mtime="2020-01-02T03:04:05Z",
            nofollow=True,
        )
        row, _ = await ws.dispatch("stat", link, nofollow=True)
        assert row.modified == "2020-01-02T03:04:05Z"
        # Following is the other answer: the target's row, not the link's.
        followed, _ = await ws.dispatch("stat", link)
        assert followed.type != FileType.SYMLINK


@pytest.mark.asyncio
async def test_a_rename_replaces_a_link_at_the_destination():
    # rename(2) replaces the destination. A link left in the table there
    # shadowed the file that had just landed: the listing showed the new
    # file, every read followed the old link, and the moved content was
    # reachable under no name at all. mv did this right at the command
    # tier, so only the surfaces below it (a guest, a kernel mount) saw
    # the broken state.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("echo tgt > /ram/t.txt")
        await ws.shell("ln -s t.txt /ram/link")
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/ram/a.txt"),
            dst=PathSpec.from_str_path("/ram/link"),
        )
        assert not ws._namespace.is_link("/ram/link")
        assert (await ws.shell("cat /ram/link")).stdout == b"hi\n"


@pytest.mark.asyncio
async def test_a_tree_copy_merges_beside_a_link_at_the_destination():
    # Only a rename asks for an empty destination: a copy merges into
    # the directory and the link already there stays.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e/d && echo hi > /ram/d/a.txt")
        await ws.shell("ln -s gone /ram/e/d/stale")
        assert (await ws.shell("cp -r /ram/d /ram/e")).exit_code == 0
        assert (await ws.shell("cat /ram/e/d/a.txt")).stdout == b"hi\n"
        assert ws._namespace.readlink("/ram/e/d/stale") == "gone"


class TreeCopyRAM(RAMVFS):
    """A RAM store that keeps its listings and copies a tree in one op,
    as OneDrive's server-side copy does."""

    index_ttl = 60
    local = False

    async def dir_copy(self, src: PathSpec, dst: PathSpec) -> None:
        store = self._store
        base = "/" + src.vfs_path.strip("/")
        landing = "/" + dst.vfs_path.strip("/")
        for name in list(store.dirs):
            if name.startswith(base + "/"):
                store.dirs.add(landing + name[len(base) :])
        for name, data in list(store.files.items()):
            if name.startswith(base + "/"):
                store.files[landing + name[len(base) :]] = data


@pytest.mark.asyncio
async def test_a_tree_copy_drops_the_listing_an_empty_directory_joins():
    # The copy wrote no file, so only the directory it made says which
    # listing changed.
    ws = Workspace({"/ram/": TreeCopyRAM()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir -p /ram/s/e /ram/d && echo x > /ram/d/x")
        assert (await ws.shell("ls /ram/d")).stdout == b"x\n"
        await ws.dispatch(
            "dir_copy",
            PathSpec.from_str_path("/ram/s"),
            dst=PathSpec.from_str_path("/ram/d"),
        )
        assert (await ws.shell("ls /ram/d")).stdout == b"e\nx\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_copy_writes_through_a_link_at_the_destination():
    # A copy writes its destination as a write does: the bytes land in
    # the link's target and the link stays.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("echo tgt > /ram/t.txt")
        await ws.shell("ln -s t.txt /ram/link")
        await ws.dispatch(
            "copy",
            PathSpec.from_str_path("/ram/a.txt"),
            dst=PathSpec.from_str_path("/ram/link"),
        )
        assert ws._namespace.readlink("/ram/link") == "t.txt"
        assert (await ws.shell("cat /ram/t.txt")).stdout == b"hi\n"


@pytest.mark.asyncio
async def test_a_copy_onto_a_link_to_its_source_is_refused():
    # Followed, both ends name one file, and a backend that replaces
    # its destination would delete the source before copying it.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("ln -s a.txt /ram/self")
        with pytest.raises(OSError) as caught:
            await ws.dispatch(
                "copy",
                PathSpec.from_str_path("/ram/a.txt"),
                dst=PathSpec.from_str_path("/ram/self"),
            )
        assert caught.value.errno == errno.EINVAL
        assert (await ws.shell("cat /ram/a.txt")).stdout == b"hi\n"


@pytest.mark.asyncio
async def test_a_tree_copy_over_a_link_below_its_destination_declines():
    # The backend writes each child name as it is, so the bytes would
    # land behind the link; the caller's walk copies through it instead.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e/d && echo new > /ram/d/x")
        await ws.shell("echo old > /ram/t && ln -s /ram/t /ram/e/d/x")
        with pytest.raises(WalkDeclinedError):
            await ws.dispatch(
                "dir_copy",
                PathSpec.from_str_path("/ram/d"),
                dst=PathSpec.from_str_path("/ram/e/d"),
            )
        assert (await ws.shell("cp -r /ram/d /ram/e")).exit_code == 0
        assert (await ws.shell("cat /ram/t")).stdout == b"new\n"


@pytest.mark.asyncio
async def test_a_tree_copy_writes_through_a_link_into_another_mount():
    # cp walks a destination holding a link, and the write follows it
    # across mounts where a backend copy would answer EXDEV.
    mounts = {"/ram/": RAMVFS(), "/scratch/": RAMVFS()}
    with Workspace(mounts, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e/d && echo new > /ram/d/a.txt")
        await ws.shell("echo old > /scratch/a.txt")
        await ws.shell("ln -s /scratch/a.txt /ram/e/d/a.txt")
        assert (await ws.shell("cp -r /ram/d /ram/e")).exit_code == 0
        assert (await ws.shell("cat /scratch/a.txt")).stdout == b"new\n"
        assert ws._namespace.readlink("/ram/e/d/a.txt") == "/scratch/a.txt"


@pytest.mark.asyncio
async def test_a_read_grant_refuses_link_writes_like_file_writes():
    # The mode gate on the table ops. A read grant refused a file's
    # unlink with EROFS while the same session deleted, created and
    # renamed its sibling link: the table verbs ran no mode check at
    # all, so `mounts: {"/extra": "read"}` protected everything on the
    # mount except its names.
    with Workspace({"/extra/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo b > /extra/plain.txt")
        await ws.shell("ln -s plain.txt /extra/lk")
        sess = ws.create_session("agent", mounts={"/extra/": "read"})
        token = set_current_session(sess)
        try:
            for coro in (
                ws.dispatch("unlink", PathSpec.from_str_path("/extra/lk")),
                ws.dispatch(
                    "symlink",
                    PathSpec.from_str_path("/extra/lk2"),
                    target="plain.txt",
                ),
                ws.dispatch(
                    "rename",
                    PathSpec.from_str_path("/extra/lk"),
                    dst=PathSpec.from_str_path("/extra/mv"),
                ),
            ):
                with pytest.raises(ReadOnlyError) as exc:
                    await coro
                assert exc.value.errno == errno.EROFS
        finally:
            reset_caller(token)
        assert ws._namespace.readlink("/extra/lk") == "plain.txt"
        assert not ws._namespace.is_link("/extra/lk2")


@pytest.mark.asyncio
# mkdir looks its name up first (test_a_read_only_mkdir_answers_what_its_name_holds).
@pytest.mark.parametrize("op", sorted(POLICY_WRITE_OPS - {"mkdir"}))
async def test_read_only_admission_precedes_backend_support_and_io(op):
    # A copy reads its path and writes its destination.
    dst = {"dst": PathSpec.from_str_path("/ro/copy")} if "copy" in op else {}
    with Workspace({"/ro": (RAMVFS(), MountMode.READ)}) as ws:
        mount = ws.namespace.mount_for("/ro/file")
        mount.ensure_ready = AsyncMock(
            side_effect=AssertionError("backend reached")
        )
        with pytest.raises(ReadOnlyError) as exc:
            await ws.dispatch(op, PathSpec.from_str_path("/ro/file"), **dst)
        assert exc.value.errno == errno.EROFS
        mount.ensure_ready.assert_not_awaited()
        assert not ws.namespace.is_link("/ro/file")


@pytest.mark.asyncio
async def test_a_write_reads_the_mode_again_as_it_starts():
    # Admission judged the mount writable before the write waited for
    # the mount; made read-only meanwhile, the mount refuses the write
    # as the backend call starts.
    ram = RAMVFS()
    with Workspace({"/rw": (ram, MountMode.WRITE)}) as ws:
        mount = ws.namespace.mount_for("/rw/file")
        ready = mount.ensure_ready

        async def turn_read_only() -> None:
            ws.set_mount_mode("/rw", MountMode.READ)
            await ready()

        mount.ensure_ready = turn_read_only
        with pytest.raises(ReadOnlyError):
            await ws.dispatch(
                "write", PathSpec.from_str_path("/rw/file"), data=b"x"
            )
        assert not await ram.exists(PathSpec.from_str_path("/file"))


@pytest.mark.asyncio
async def test_a_rename_destination_is_judged_on_its_own_turf():
    # The endpoints need not share a turf, and each is scored against
    # its own prefix: a grant writing /rw but only reading /ro refuses,
    # blaming the destination, the way the backend gate checks both ends
    # of a rename. The grant is what binds, so both mounts are writable
    # and the session is the only thing narrowing either.
    with Workspace(
        {"/rw/": RAMVFS(), "/ro/": RAMVFS()}, mode=MountMode.WRITE
    ) as ws:
        await ws.shell("ln -s t /rw/lk")
        sess = ws.create_session(
            "agent", mounts={"/rw/": "write", "/ro/": "read"}
        )
        token = set_current_session(sess)
        try:
            with pytest.raises(ReadOnlyError) as exc:
                await ws.dispatch(
                    "rename",
                    PathSpec.from_str_path("/rw/lk"),
                    dst=PathSpec.from_str_path("/ro/lk"),
                )
            assert exc.value.filename == "/ro/lk"
        finally:
            reset_caller(token)
        assert ws._namespace.is_link("/rw/lk")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "occupied", ["/ram/a.txt", "/ram/d", "/ram/link", "/ram"]
)
async def test_symlink_refuses_an_occupied_name(occupied):
    # symlink(2) is EEXIST on a name that is taken, and only the dispatcher can
    # tell: a file and a directory are the backend's, a link is the node
    # table's, and a mount root is the registry's. Unchecked, the node
    # went on top and buried whatever was there.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt; mkdir /ram/d")
        await ws.shell("ln -s a.txt /ram/link")
        with pytest.raises(FileExistsError):
            await ws.dispatch(
                "symlink", PathSpec.from_str_path(occupied), target="elsewhere"
            )
        assert (await ws.shell("cat /ram/a.txt")).stdout == b"hi\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,refusal",
    [
        ("/ram/nope/y", FileNotFoundError),
        ("/ram/nope/deeper/y", FileNotFoundError),
        ("/ram/dangling/y", FileNotFoundError),
        ("/ram/a.txt/y", NotADirectoryError),
        ("/ram/a.txt/sub/y", NotADirectoryError),
        ("/ram/flink/y", NotADirectoryError),
    ],
)
async def test_symlink_refuses_a_name_its_parent_cannot_hold(name, refusal):
    # symlink(2) resolves the directory a name goes in before the name:
    # ENOENT when it is absent, ENOTDIR when a plain file stands in the
    # chain at any depth, and a link above the name is followed first.
    # Unchecked, the node was an orphan that invented the directories
    # above it, which ls then listed.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt; mkdir /ram/d")
        await ws.shell("ln -s missing /ram/dangling; ln -s a.txt /ram/flink")
        with pytest.raises(refusal):
            await ws.dispatch(
                "symlink", PathSpec.from_str_path(name), target="x"
            )
        assert sorted(ws.namespace.symlink_targets()) == [
            "/bin",
            "/ram/dangling",
            "/ram/flink",
        ]
        listing = (await ws.shell("ls /ram")).stdout
        assert listing == b"a.txt\nd\ndangling\nflink\n"


@pytest.mark.asyncio
async def test_a_link_made_under_a_linked_directory_lands_in_its_target():
    # Every link above the final name is followed before the op sees the
    # path, whichever surface named it. The node table filed a relative
    # `ln -s t alias/x` under the alias's own name, where no listing of
    # the directory and no read through it ever looked.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir /ram/d /ram/e; ln -s d /ram/alias")
        await ws.dispatch(
            "symlink", PathSpec.from_str_path("/ram/alias/x"), target="t"
        )
        await ws.dispatch(
            "symlink", PathSpec.from_str_path("/ram/e/empty"), target="t"
        )
        assert ws.namespace.readlink("/ram/d/x") == "t"
        assert not ws.namespace.is_link("/ram/alias/x")
        found, _ = await ws.dispatch(
            "readlink", PathSpec.from_str_path("/ram/alias/x")
        )
        assert found == "t"
        assert ws.namespace.readlink("/ram/e/empty") == "t"


@pytest.mark.asyncio
async def test_a_link_in_a_listed_directory_costs_only_the_occupancy_probes():
    # The parent check rides on the probes the occupancy check already
    # makes: a parent whose listing answered with entries is a directory,
    # so a link made there asks the backend nothing more; the one other
    # call dates the folder the new name lands in. The walk is for an
    # empty or silent parent, which is the refusal path nearly always.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir /ram/d; echo hi > /ram/d/a.txt")
        mount = ws.namespace.mount_for("/ram/d")
        execute = mount.call
        seen: list[tuple[str, str]] = []

        async def spy(op, path, *args, **kwargs):
            seen.append((op, path))
            return await execute(op, path, *args, **kwargs)

        mount.call = spy
        await ws.dispatch(
            "symlink", PathSpec.from_str_path("/ram/d/x"), target="t"
        )
        assert seen == [
            ("stat", "/ram/d/x"),
            ("readdir", "/ram/d"),
            ("setattr", "/ram/d"),
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "landing,refusal",
    [
        ("/ram/nope/x", FileNotFoundError),
        ("/ram/a.txt/x", NotADirectoryError),
    ],
)
async def test_a_link_rename_refuses_a_landing_its_parent_cannot_hold(
    landing, refusal
):
    # rename(2) resolves the destination's directory as symlink(2) does,
    # and the node table moved a link anywhere at all.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt; ln -s a.txt /ram/link")
        with pytest.raises(refusal):
            await ws.dispatch(
                "rename",
                PathSpec.from_str_path("/ram/link"),
                dst=PathSpec.from_str_path(landing),
            )
        assert ws.namespace.readlink("/ram/link") == "a.txt"
        assert not ws.namespace.is_link(landing)


@pytest.mark.asyncio
async def test_the_remnant_channel_invalidates_each_deletion():
    # The cascade's call calls run outside the cache-manager
    # context command execution establishes, so the channel discharges
    # the dispatcher's write invalidation itself, per deletion, and
    # holds each deletion to the pre-vfs admission with its own child
    # path; the dispatch-level invalidation of the rmdir target covers
    # only the root and its ancestors. Reads stay gate- and
    # invalidation-free, and a failing deletion still invalidates: a
    # missing-path failure means the tree changed under the walk, and
    # the walk's own earlier listing must not survive it.
    mount = MagicMock()
    mount.call = AsyncMock(return_value=["h"])
    seen: list[str] = []
    admitted: list[tuple[str, str]] = []

    async def admit(
        call: VfsCall, spec: PathSpec, write: bool, **kwargs
    ) -> None:
        admitted.append((call.name, spec.virtual))

    async def invalidate(spec: PathSpec) -> None:
        seen.append(spec.virtual)

    boundary = MagicMock()
    boundary.admit = admit
    boundary.complete = AsyncMock()
    channel = _MountChannel(mount, boundary, invalidate, None)
    await channel.readdir(path_of("/data/d"))
    await channel.stat(path_of("/data/d/h"))
    assert seen == []
    assert admitted == []
    await channel.unlink(path_of("/data/d/h"))
    await channel.rmdir(path_of("/data/d"))
    assert seen == ["/data/d/h", "/data/d"]
    assert admitted == [("unlink", "/data/d/h"), ("rmdir", "/data/d")]
    mount.call = AsyncMock(side_effect=FileNotFoundError("/data/d/h"))
    with pytest.raises(FileNotFoundError):
        await channel.unlink(path_of("/data/d/h"))
    assert seen == ["/data/d/h", "/data/d", "/data/d/h"]


@pytest.mark.asyncio
async def test_ops_rmdir_cascade_invalidates_each_remnant(monkeypatch):
    # A direct dispatcher caller (FUSE, ws.vfs) establishes no
    # cache-manager context, so the cores' own invalidation cannot land
    # during the remnant cascade; every deletion must reach the
    # dispatcher's write invalidation, not only the rmdir target, or
    # the cached listings and bodies below the directory survive its
    # deletion.
    ws = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell("mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k")
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session("rev", profile={"paths": {"hide": ["/a/d/sec"]}})
    recorded: list[str] = []
    real = Dispatcher._changed

    async def spy(self, mount, path, kind, *args, **kwargs):
        recorded.append(path.virtual)
        await real(self, mount, path, kind, *args, **kwargs)

    monkeypatch.setattr(Dispatcher, "_changed", spy)
    token = set_current_session(sess)
    try:
        await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    assert "/a/d/sec/k" in recorded
    assert "/a/d/sec" in recorded
    assert "/a/d" in recorded
    gone = await ws.shell("test -e /a/d")
    assert gone.exit_code == 1


@pytest.mark.asyncio
async def test_a_policy_denied_remnant_keeps_the_refusal():
    # The gate that admitted the rmdir judged the directory; each
    # cascade deletion answers pre_vfs with its own child path, so a
    # policy that protects the hidden file refuses its unlink, the
    # cascade folds the denial into the original not-empty refusal,
    # and the protected content survives.
    ws = Workspace(
        {"/a": RAMVFS()}, mode=MountMode.WRITE, policies=[DenyRemnantUnlink()]
    )
    io = await ws.shell("mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k")
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session("rev", profile={"paths": {"hide": ["/a/d/sec"]}})
    token = set_current_session(sess)
    try:
        with pytest.raises(OSError) as exc:
            await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    assert exc.value.errno in (errno.ENOTEMPTY, errno.EEXIST)
    kept = await ws.shell("cat /a/d/sec/k")
    assert (kept.stdout or b"") == b"k\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("failing", ["readdir", "unlink"])
async def test_a_remnant_cascade_failing_any_other_way_keeps_the_refusal(
    failing,
):
    # A listing or deletion that fails with no errno still answers with the
    # backend's not-empty refusal: the raw failure would reveal exactly
    # what the refusal exists to hide.
    vfs = _FailingRAM()
    ws = Workspace({"/a": vfs}, mode=MountMode.WRITE)
    io = await ws.shell("mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k")
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session("rev", profile={"paths": {"hide": ["/a/d/sec"]}})
    vfs.failing = failing
    token = set_current_session(sess)
    try:
        with pytest.raises(OSError) as exc:
            await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    assert exc.value.errno in (errno.ENOTEMPTY, errno.EEXIST)


@pytest.mark.asyncio
async def test_a_post_vfs_deny_does_not_strand_the_cascade():
    # A deletion is done by the time post_vfs could speak, so the
    # cascade never asks it: the rmdir takes the hidden remnant and the
    # directory, rather than refusing with a child already gone.
    ws = Workspace(
        {"/a": RAMVFS()}, mode=MountMode.WRITE, policies=[DenyUnlinkAfter()]
    )
    io = await ws.shell("mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k")
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session("rev", profile={"paths": {"hide": ["/a/d/sec"]}})
    token = set_current_session(sess)
    try:
        await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    gone = await ws.shell("test -e /a/d")
    assert gone.exit_code == 1


@pytest.mark.asyncio
async def test_ops_rmdir_takes_hidden_namespace_links_with_it():
    # A hidden link is invisible to every backend, so the cascade walk
    # cannot take it; left in the node table it synthesizes /a/d right
    # back once the hide lifts, resurfacing the removed tree.
    ws = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(
        "mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k"
        " && ln -s /a/t /a/d/lnk"
    )
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session(
        "rev", profile={"paths": {"hide": ["/a/d/sec", "/a/d/lnk"]}}
    )
    token = set_current_session(sess)
    try:
        await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    # No session, no hides: the tree must be gone, link included.
    linkless = await ws.shell("readlink /a/d/lnk")
    assert linkless.exit_code != 0
    gone = await ws.shell("test -e /a/d")
    assert gone.exit_code == 1


@pytest.mark.asyncio
async def test_a_visible_link_below_keeps_the_rmdir_refusal():
    # A visible link joins the merged emptiness judgment, so the
    # refusal stands and nothing (backend remnant or node table) is
    # destroyed.
    ws = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(
        "mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k"
        " && ln -s /a/t /a/d/lnk"
    )
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session("rev", profile={"paths": {"hide": ["/a/d/sec"]}})
    token = set_current_session(sess)
    try:
        with pytest.raises(OSError) as exc:
            await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    assert exc.value.errno in (errno.ENOTEMPTY, errno.EEXIST)
    kept = await ws.shell("cat /a/d/sec/k")
    assert (kept.stdout or b"") == b"k\n"
    link = await ws.shell("readlink /a/d/lnk")
    assert link.exit_code == 0


@pytest.mark.asyncio
async def test_a_non_oserror_cascade_failure_keeps_the_refusal(monkeypatch):
    # An API backend's failure is not always an errno (box raises its
    # own error type); a raw backend exception escaping the fold would
    # reveal exactly what the refusal exists to hide.
    ws = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell("mkdir -p /a/d/sec && printf 'k\\n' > /a/d/sec/k")
    assert io.exit_code == 0, io.stderr
    sess = ws.create_session("rev", profile={"paths": {"hide": ["/a/d/sec"]}})
    real = MountEntry.call

    async def boom(self, op, virtual, **kwargs):
        if op == "unlink" and virtual == "/a/d/sec/k":
            raise RuntimeError("api exploded")
        return await real(self, op, virtual, **kwargs)

    monkeypatch.setattr(MountEntry, "call", boom)
    token = set_current_session(sess)
    try:
        with pytest.raises(OSError) as exc:
            await ws.vfs.rmdir("/a/d")
    finally:
        reset_caller(token)
    assert exc.value.errno in (errno.ENOTEMPTY, errno.EEXIST)
    kept = await ws.shell("cat /a/d/sec/k")
    assert (kept.stdout or b"") == b"k\n"


@pytest.mark.asyncio
async def test_a_directory_rename_drops_the_listing_cached_below_it(tmp_path):
    # The old name kept answering from its cached children after the
    # move, so a later rename onto that name saw a directory that was no
    # longer there and landed the source inside it.
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "readme.md").write_text("notes\n", encoding="utf-8")
    with Workspace(
        {"/disk/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    ) as ws:
        listed = await ws.shell("ls /disk/docs")
        assert listed.stdout == b"readme.md\n"
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/disk/docs"),
            dst=PathSpec.from_str_path("/disk/moved"),
        )
        gone = await ws.shell("test -d /disk/docs && echo stale || echo gone")
        assert gone.stdout == b"gone\n"
        assert (await ws.shell("ls /disk/docs")).exit_code != 0
        assert (await ws.shell("ls /disk/moved")).stdout == b"readme.md\n"


@pytest.mark.asyncio
async def test_a_rename_carries_the_node_at_the_source(tmp_path):
    # The subtree below the source was re-anchored and the source's own
    # node was not, so the mode a chmod recorded stayed at the emptied
    # name: the landing read as the unclamped file and whatever was
    # created at the old name next inherited the overlay.
    (tmp_path / "a.txt").write_text("one\n", encoding="utf-8")
    with Workspace(
        {"/disk/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    ) as ws:
        assert (await ws.shell("chmod 400 /disk/a.txt")).exit_code == 0
        assert ws.namespace.meta_for("/disk/a.txt").mode == 0o400
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/disk/a.txt"),
            dst=PathSpec.from_str_path("/disk/b.txt"),
        )
        assert ws.namespace.meta_for("/disk/a.txt") is None
        assert ws.namespace.meta_for("/disk/b.txt").mode == 0o400


@pytest.mark.asyncio
async def test_a_rename_replaces_the_node_at_the_landing(tmp_path):
    # rename(2) replaces the destination, so the overlay it carried goes
    # with it rather than staying to shadow what just landed.
    (tmp_path / "a.txt").write_text("one\n", encoding="utf-8")
    (tmp_path / "b.txt").write_text("two\n", encoding="utf-8")
    with Workspace(
        {"/disk/": DiskVFS(root=str(tmp_path))}, mode=MountMode.WRITE
    ) as ws:
        assert (await ws.shell("chmod 400 /disk/b.txt")).exit_code == 0
        await ws.dispatch(
            "rename",
            PathSpec.from_str_path("/disk/a.txt"),
            dst=PathSpec.from_str_path("/disk/b.txt"),
        )
        assert ws.namespace.meta_for("/disk/b.txt") is None


@pytest.mark.asyncio
async def test_xattrs_are_stored_on_the_node_and_listed_sorted():
    with Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo x > /r/f")
        await ws.vfs.setxattr("/r/f", "user.b", b"two")
        await ws.vfs.setxattr("/r/f", "user.a", b"one")
        assert await ws.vfs.listxattr("/r/f") == ["user.a", "user.b"]
        assert await ws.vfs.getxattr("/r/f", "user.b") == b"two"
        await ws.vfs.removexattr("/r/f", "user.b")
        assert await ws.vfs.listxattr("/r/f") == ["user.a"]
        with pytest.raises(OSError) as missing:
            await ws.vfs.getxattr("/r/f", "user.b")
        assert missing.value.errno == posix_errno(FsCondition.NO_XATTR)


@pytest.mark.asyncio
async def test_xattr_flags_refuse_the_way_setxattr_2_does():
    with Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo x > /r/f")
        await ws.vfs.setxattr("/r/f", "user.a", b"one")
        with pytest.raises(FileExistsError):
            await ws.vfs.setxattr("/r/f", "user.a", b"two", create=True)
        with pytest.raises(OSError) as absent:
            await ws.vfs.setxattr("/r/f", "user.q", b"x", replace=True)
        assert absent.value.errno == posix_errno(FsCondition.NO_XATTR)
        await ws.vfs.setxattr("/r/f", "user.a", b"two", replace=True)
        assert await ws.vfs.getxattr("/r/f", "user.a") == b"two"


@pytest.mark.asyncio
async def test_a_backend_stat_extra_is_not_an_attribute():
    dispatcher, _ = _dispatcher(Policies())
    dispatcher._namespace.is_link = MagicMock(return_value=False)
    dispatcher._namespace.xattrs = MagicMock(return_value={"user.tag": b"t"})
    dispatcher._namespace.try_mount_for.return_value.call = AsyncMock(
        return_value=FileStat(
            name="d", type=FileType.DIRECTORY, extra={"file_id": "1AbC"}
        )
    )
    listed, _ = await dispatcher.dispatch("listxattr", path_of("/data/d"))
    assert listed == ["user.tag"]


@pytest.mark.asyncio
async def test_setxattr_and_removexattr_classify_as_writes():
    policies = Policies()
    policies.add(DenyWrites())
    dispatcher, _ = _dispatcher(policies)
    for op in ("setxattr", "removexattr"):
        with pytest.raises(PolicyDenied):
            await dispatcher.dispatch(
                op, path_of("/data/a.txt"), name="user.a"
            )


@pytest.mark.asyncio
async def test_an_xattr_op_on_a_missing_path_is_enoent():
    with Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        with pytest.raises(FileNotFoundError):
            await ws.vfs.listxattr("/r/nope")
        with pytest.raises(FileNotFoundError):
            await ws.vfs.setxattr("/r/nope", "user.a", b"x")
        assert ws.namespace.meta_for("/r/nope") is None


@pytest.mark.asyncio
async def test_a_removed_file_takes_its_xattrs_with_it():
    # Removed through the dispatcher rather than the shell's rm, the node
    # stayed, and a file created at the name next read back the old
    # file's attributes.
    with Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo x > /r/f")
        await ws.vfs.setxattr("/r/f", "user.a", b"one")
        await ws.vfs.unlink("/r/f")
        await ws.shell("echo y > /r/f")
        assert await ws.vfs.listxattr("/r/f") == []


@pytest.mark.asyncio
async def test_a_rename_carries_xattrs():
    with Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo x > /r/f")
        await ws.vfs.setxattr("/r/f", "user.a", b"one")
        await ws.vfs.rename("/r/f", "/r/g")
        assert await ws.vfs.getxattr("/r/g", "user.a") == b"one"
        assert ws.namespace.meta_for("/r/f") is None


@pytest.mark.asyncio
async def test_nofollow_reads_the_links_own_xattrs():
    with Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo x > /r/f && ln -s f /r/lk")
        await ws.vfs.setxattr("/r/lk", "user.target", b"t")
        await ws.vfs.setxattr("/r/lk", "user.own", b"o", nofollow=True)
        assert await ws.vfs.listxattr("/r/lk") == ["user.target"]
        assert await ws.vfs.listxattr("/r/lk", nofollow=True) == ["user.own"]
        assert ws.namespace.readlink("/r/lk") == "f"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command, diagnostic",
    [
        (
            "echo x >> /ro/file",
            "bash: line 1: /ro/file: Read-only file system\n",
        ),
        (
            "exec >> /ro/file",
            "bash: line 1: /ro/file: Read-only file system\n",
        ),
        (
            "ln -s file /ro/link",
            "ln: failed to create symbolic link '/ro/link': Read-only file system\n",
        ),
        (
            "chmod 600 /ro/file",
            "chmod: changing permissions of '/ro/file': Read-only file system\n",
        ),
        (
            "find /ro/file -delete",
            "find: cannot delete '/ro/file': Read-only file system\n",
        ),
        (
            "rm /ro/file",
            "rm: cannot remove '/ro/file': Read-only file system\n",
        ),
        (
            "mv /ro/file /ro/moved",
            "mv: cannot move '/ro/file' to '/ro/moved': Read-only file system\n",
        ),
        (
            "touch /ro/file",
            "touch: cannot touch '/ro/file': Read-only file system\n",
        ),
        (
            "truncate -s 0 /ro/file",
            "truncate: cannot open '/ro/file' for writing: Read-only file system\n",
        ),
    ],
)
async def test_shell_mutations_share_read_only_admission(command, diagnostic):
    with Workspace({"/ro": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.dispatch(
            "write", PathSpec.from_str_path("/ro/file"), data=b"original"
        )
        mount = ws.namespace.mount_for("/ro/file")
        mount.mode = MountMode.READ
        execute = mount.call

        async def no_content_read(op, *args, **kwargs):
            assert op not in {"read", "read_bytes"}, (
                "refused write fetched content"
            )
            return await execute(op, *args, **kwargs)

        mount.call = no_content_read
        result = await ws.shell(command)
        assert result.exit_code == 1
        assert await result.stderr_str() == diagnostic
        assert not ws.namespace.is_link("/ro/link")
        mount.call = execute
        body, _ = await ws.dispatch("read", PathSpec.from_str_path("/ro/file"))
        assert body == b"original"


@pytest.mark.asyncio
@pytest.mark.parametrize("hidden", [False, True])
async def test_rmdir_accounts_for_a_directory_containing_only_a_link(hidden):
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir /data/d; ln -s nowhere /data/d/link")
        session = ws.create_session(
            "remover",
            profile={
                "paths": {"hide": ["/data/d/link"] if hidden else []},
            },
        )
        token = set_current_session(session)
        try:
            if hidden:
                await ws.vfs.rmdir("/data/d")
            else:
                with pytest.raises(OSError) as exc:
                    await ws.vfs.rmdir("/data/d")
                assert exc.value.errno == errno.ENOTEMPTY
        finally:
            reset_caller(token)
        assert ws.namespace.is_link("/data/d/link") is not hidden


@pytest.mark.asyncio
async def test_a_link_into_hidden_space_is_hidden_with_its_target():
    profiles = {"bob": {"paths": {"hide": ["/data/secret"]}}}
    with Workspace(
        {"/data": RAMVFS()}, mode=MountMode.WRITE, profiles=profiles
    ) as ws:
        await ws.shell(
            "mkdir -p /data/secret /data/pub /data/shared; "
            "echo s > /data/secret/f; echo p > /data/pub/n.txt; "
            "ln -s /data/secret/f /data/shared/to_secret; "
            "ln -s ../secret /data/shared/dirlink; "
            "ln -s /data/pub/n.txt /data/shared/to_pub"
        )
        ws.create_session("bob", profile="bob")
        gone = "No such file or directory"
        for line, out, err, code in (
            ("ls /data/shared", "to_pub\n", "", 0),
            ("readlink /data/shared/to_secret", "", "", 1),
            (
                "stat -c %N /data/shared/to_secret",
                "",
                f"stat: cannot statx '/data/shared/to_secret': {gone}\n",
                1,
            ),
            (
                "ls /data/shared/dirlink",
                "",
                f"ls: cannot access '/data/shared/dirlink': {gone}\n",
                2,
            ),
            (
                "find /data/shared",
                "/data/shared\n/data/shared/to_pub\n",
                "",
                0,
            ),
            (
                "rm /data/shared/to_secret",
                "",
                f"rm: cannot remove '/data/shared/to_secret': {gone}\n",
                1,
            ),
        ):
            result = await ws.shell(line, session_id="bob")
            got = (
                await result.stdout_str(),
                await result.stderr_str(),
                result.exit_code,
            )
            assert got == (out, err, code), line
        bob = await ws.session("bob-files", profile="bob")
        for call in (bob.vfs.read, bob.vfs.readlink):
            with pytest.raises(FileNotFoundError) as exc:
                await call("/data/shared/to_secret")
            assert exc.value.filename == "/data/shared/to_secret"
        shown = await ws.shell("readlink /data/shared/to_secret")
        assert await shown.stdout_str() == "/data/secret/f\n"


@pytest.mark.asyncio
async def test_rmdir_takes_a_link_into_hidden_space_with_the_directory():
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell(
            "mkdir -p /data/secret /data/d; echo s > /data/secret/f; "
            "ln -s /data/secret/f /data/d/l"
        )
        session = ws.create_session(
            "remover", profile={"paths": {"hide": ["/data/secret"]}}
        )
        token = set_current_session(session)
        try:
            await ws.vfs.rmdir("/data/d")
        finally:
            reset_caller(token)
        assert not ws.namespace.is_link("/data/d/l")
        listed = await ws.shell("ls /data")
        assert await listed.stdout_str() == "secret\n"


@pytest.mark.asyncio
async def test_rmdir_keeps_a_link_created_while_the_backend_removes():
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir /data/d; ln -s nowhere /data/d/old")
        mount = ws.namespace.mount_for("/data/d")
        execute = mount.call

        async def link_arrives(op, *args, **kwargs):
            if op == "rmdir":
                await ws.dispatch(
                    "symlink",
                    PathSpec.from_str_path("/data/d/late"),
                    target="nowhere",
                )
            return await execute(op, *args, **kwargs)

        mount.call = link_arrives
        session = ws.create_session(
            "remover", profile={"paths": {"hide": ["/data/d/old"]}}
        )
        token = set_current_session(session)
        try:
            await ws.vfs.rmdir("/data/d")
        finally:
            reset_caller(token)
        assert not ws.namespace.is_link("/data/d/old")
        assert ws.namespace.readlink("/data/d/late") == "nowhere"


class _DirVoiceRAM(RAMVFS):
    """A RAM store that answers a read of a path in ``voiced`` in another
    store's voice: an error of its own, or no bytes."""

    def __init__(self, voice: Any, voiced: set[str]) -> None:
        super().__init__()
        self.voice = voice
        self.voiced = voiced

    def _answer(self, path: PathSpec) -> bytes:
        if not callable(self.voice):
            return self.voice
        raise self.voice(path.virtual)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        if path.mount_path in self.voiced:
            return self._answer(path)
        return await super().read(path, offset, size)


def _host_named(at: str) -> OSError:
    return IsADirectoryError(21, "Is a directory", "/host" + at)


async def _drained(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


_WS_READS = {
    "bytes": lambda ws, path: ws.vfs.read(path),
    "range": lambda ws, path: ws.vfs.read(path, offset=0, size=4),
    "stream": lambda ws, path: _drained_stream(ws, path),
}


async def _drained_stream(ws: Workspace, path: str) -> bytes:
    return await _drained(await ws.vfs.read(path, stream=True))


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
@pytest.mark.parametrize(
    "voice,dirs,files,path,error",
    [
        (None, {"/sub"}, {"/sub/x": b"x"}, "/m/sub", IsADirectoryError),
        (RuntimeError, {"/d"}, {}, "/m/d", IsADirectoryError),
        (_host_named, {"/d"}, {}, "/m/d", IsADirectoryError),
        (b"", {"/d"}, {}, "/m/d", IsADirectoryError),
        (PermissionError, set(), {"/f": b"x"}, "/m/f", PermissionError),
    ],
    ids="keyed opaque host empty other".split(),
)
async def test_a_read_of_a_directory_is_refused_for_every_caller(
    voice, dirs, files, path, error, read
):
    # A directory read may yield ENOENT, an opaque error or no bytes.
    # Like a command, ws.vfs gets GNU's EISDIR at the path it named.
    # Other failures pass through unchanged.
    vfs = _DirVoiceRAM(voice, {*dirs, "/f"} if voice else set())
    vfs._store.dirs.update({"/", *dirs})
    vfs._store.files.update(files)
    ws = Workspace({"/m": vfs})
    try:
        with pytest.raises(error) as raised:
            await _WS_READS[read](ws, path)
        assert path in str(raised.value)
        assert "/host" not in str(raised.value)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
async def test_a_read_through_a_link_takes_its_targets_kind(read):
    # GNU's cat calls a link to a directory a directory, at the name it
    # was given; a link that leads nowhere stays absent, though its
    # parent lists its name.
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.dirs.add("/sub")
    vfs._store.files["/sub/x"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.shell("ln -s /m/sub /m/alias; ln -s /m/nope /m/gone")
        with pytest.raises(IsADirectoryError) as raised:
            await _WS_READS[read](ws, "/m/alias")
        assert "/m/alias" in str(raised.value)
        with pytest.raises(FileNotFoundError):
            await _WS_READS[read](ws, "/m/gone")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_hidden_link_to_a_directory_stays_missing():
    # The probe walks no further than the caller sees: a hidden link to
    # a visible directory answers as a missing name, never as the
    # directory its target is.
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.dirs.add("/sub")
    vfs._store.files["/sub/x"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.shell("ln -s /m/sub /m/alias")
        ws.create_session("agent", profile={"paths": {"hide": ["/m/alias"]}})
        with pytest.raises(FileNotFoundError):
            await ws.vfs.read("/m/alias", session_id="agent")
        with pytest.raises(FileNotFoundError):
            await _drained(
                await ws.vfs.read("/m/alias", session_id="agent", stream=True)
            )
        io = await ws.shell("cat /m/alias", session_id="agent")
        assert io.stderr == b"cat: /m/alias: No such file or directory\n"
        with pytest.raises(IsADirectoryError):
            await ws.vfs.read("/m/alias")
    finally:
        await ws.close()


class _UpstreamFailingRAM(_DirVoiceRAM):
    """A store whose backend fails for a path in ``voiced``, on a stat as
    on a read."""

    async def stat(self, path: PathSpec) -> FileStat:
        if path.mount_path in self.voiced:
            self._answer(path)
        return await super().stat(path)


def _upstream(at: str) -> OSError:
    return OSError(errno.EIO, "upstream 502 Bad Gateway", at)


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
async def test_a_file_whose_backend_fails_keeps_its_error(read):
    # The directory probe's stat fails too, which proves nothing; the
    # parent's listing names the file, so reading past that stat called
    # it a directory.
    vfs = _UpstreamFailingRAM(_upstream, {"/f"})
    vfs._store.dirs.add("/")
    vfs._store.files["/f"] = b"x"
    ws = Workspace({"/m": vfs})
    try:
        with pytest.raises(OSError) as raised:
            await _WS_READS[read](ws, "/m/f")
        assert raised.value.errno == errno.EIO
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
async def test_a_read_of_a_file_empty_or_not_is_answered(read):
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.files.update({"/f": b"data", "/empty": b""})
    ws = Workspace({"/m": vfs})
    try:
        assert await _WS_READS[read](ws, "/m/f") == b"data"
        assert await _WS_READS[read](ws, "/m/empty") == b""
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "error"),
    [
        ("/m/missing/", IsADirectoryError),
        ("/m/d/f/", IsADirectoryError),
        ("/m/d/", IsADirectoryError),
        ("/m/d/./", IsADirectoryError),
        ("/m/d/f/./", NotADirectoryError),
        ("/m/missing/./", FileNotFoundError),
    ],
)
async def test_a_write_to_a_slash_terminated_name_is_refused_for_every_caller(
    path, error
):
    # `x/` names a directory, so ws.vfs refuses to create a file there
    # before anything is looked up, as the shell's tee and truncate do.
    # Behind a dot the walk through it answers first, as GNU's does.
    vfs = RAMVFS()
    vfs._store.dirs.update({"/", "/d"})
    vfs._store.files["/d/f"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        for write in (
            lambda: ws.vfs.write(path, b"y"),
            lambda: ws.vfs.append(path, b"y"),
            lambda: ws.vfs.pwrite(path, b"y", 0),
            lambda: ws.vfs.truncate(path, 0),
        ):
            with pytest.raises(error):
                await write()
        assert vfs._store.files == {"/d/f": b"x"}
    finally:
        await ws.close()


class _StandInRAM(RAMVFS):
    """A caching RAM mount that answers the read stand-ins itself."""

    caches_reads = True

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []

    async def first_lines(
        self, path: PathSpec, n: int, index: IndexCacheStore = NULL_INDEX
    ) -> bytes | None:
        self.asked.append("first_lines")
        return b"stand-in\n"

    async def line_count(
        self, path: PathSpec, index: IndexCacheStore = NULL_INDEX
    ) -> int | None:
        self.asked.append("line_count")
        return 7


@pytest.mark.asyncio
async def test_a_stand_in_gives_way_to_the_read_for_a_cached_file():
    # A call standing in for a read answers None for a file the read
    # cache holds, so ws.vfs reads it and is served the cached copy.
    vfs = _StandInRAM()
    vfs._store.dirs.add("/")
    vfs._store.files.update({"/cold": b"a\n", "/warm": b"b\n"})
    ws = Workspace({"/m": vfs}, cache=CacheConfig())
    try:
        await ws.vfs.read("/m/warm")
        for name, kwargs in (("first_lines", {"n": 1}), ("line_count", {})):
            cold, _ = await ws.vfs.dispatch(
                name, PathSpec.from_str_path("/m/cold"), **kwargs
            )
            warm, _ = await ws.vfs.dispatch(
                name, PathSpec.from_str_path("/m/warm"), **kwargs
            )
            assert cold is not None and warm is None
        assert vfs.asked == ["first_lines", "line_count"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_warm_read_answers_whether_a_copy_is_held():
    # Presence only: a held copy is never fetched to answer, since every
    # caller then reads the file anyway (wc -c, grep's narrowing).
    vfs = _StandInRAM()
    vfs._store.dirs.add("/")
    vfs._store.files.update({"/cold": b"a\n", "/warm": b"b\n"})
    ws = Workspace({"/m": vfs}, cache=CacheConfig())
    try:
        await ws.vfs.read("/m/warm")
        vfs._store.files["/warm"] = b"changed\n"
        reads = AsyncMock(wraps=vfs.read)
        vfs.read = reads
        fetched = AsyncMock(wraps=ws.cache.get)
        ws.cache.get = fetched
        cold, _ = await ws.vfs.dispatch(
            "read", PathSpec.from_str_path("/m/cold"), warm=True
        )
        warm, _ = await ws.vfs.dispatch(
            "read", PathSpec.from_str_path("/m/warm"), warm=True
        )
        assert (cold, warm) == (None, True)
        assert reads.call_args_list == []
        assert fetched.call_args_list == []
    finally:
        await ws.close()


def _counted_workspace(
    race: bool = False, filetype: str | None = None
) -> tuple[Workspace, list[str]]:
    """A caching mount whose reads answer ``BODY``, one tally per fetch.

    The counted read replaces the mount's plain read, or with
    ``filetype`` renders only that extension; with ``race`` the first
    fetch is overtaken by a write.

    Args:
        race (bool): overtake the first fetch with a write.
        filetype (str | None): the extension the counted read renders.
    """
    fetched: list[str] = []
    ws = Workspace(
        {"/data/": CachingRAM()}, mode=MountMode.WRITE, cache=CacheConfig()
    )

    async def counted(client, path: PathSpec, **kwargs) -> bytes:
        fetched.append(path.virtual)
        if race and len(fetched) == 1:
            await ws.vfs.write("/data/f.count", b"NEWER")
        return slice_window(
            b"BODY", kwargs.get("offset", 0), kwargs.get("size")
        )

    vfs = ws.mount("/data/").vfs
    if filetype is None:
        vfs.reads_ranges = False
        override(vfs, "read", counted)
    else:
        render(vfs, filetype, counted)
    return ws, fetched


@pytest.mark.asyncio
async def test_ranges_of_an_unranged_read_come_from_one_kept_read():
    # A read op with no remote range would fetch the whole file and
    # slice it for every range, so the first range keeps the file and
    # the rest, and the whole read, are served from it.
    ws, fetched = _counted_workspace()
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    assert await ws.vfs.read("/data/f.count", 0, 2) == b"BO"
    assert await ws.vfs.read("/data/f.count", 2, 2) == b"DY"
    assert await ws.vfs.read("/data/f.count", 0, 0) == b""
    assert await ws.vfs.read("/data/f.count") == b"BODY"
    assert fetched == ["/data/f.count"]


@pytest.mark.asyncio
async def test_a_raw_read_keeps_what_a_command_reads():
    # The stored bytes are what the cache holds under the path, so the
    # cat after a raw read is served warm.
    ws, fetched = _counted_workspace(filetype=".count")
    await ws.vfs.write("/data/f.count", b"STORED")
    assert await ws.vfs.read("/data/f.count", raw=True) == b"STORED"
    assert await ws.cache.get("/data/f.count") == b"STORED"
    out = await ws.shell("cat /data/f.count")
    assert await out.stdout_str() == "STORED"
    assert fetched == []


@pytest.mark.asyncio
async def test_a_direct_read_neither_serves_nor_keeps_the_cache():
    # A follow's poll asks for what the backend holds now: the warm copy
    # is not served, and the read leaves the cache as it found it.
    ws, fetched = _counted_workspace()
    path = PathSpec.from_str_path("/data/f.count")
    await ws.cache.set("/data/f.count", b"WARM")
    whole, _ = await ws.dispatch("read", path, direct=True)
    window, _ = await ws.dispatch("read", path, offset=1, size=2, direct=True)
    assert (whole, window) == (b"BODY", b"OD")
    assert fetched == ["/data/f.count", "/data/f.count"]
    assert await ws.cache.get("/data/f.count") == b"WARM"
    await ws.cache.remove("/data/f.count")
    await ws.dispatch("read", path, direct=True)
    assert not await ws.cache.exists("/data/f.count")


class _FollowedRAM(RAMVFS):
    def __init__(self, after, end: float = 0) -> None:
        super().__init__()
        self._after = after
        self._end = end

    async def follow(self, path, n, interval, index=NULL_INDEX):
        return followed_day([{"ts": "1"}], 1, self._end, 0.001, self._after)


async def _nothing_after(last):
    return []


async def _stalled_after(last):
    await asyncio.Event().wait()
    return []


@pytest.mark.parametrize(
    "after", [_nothing_after, _stalled_after], ids=["idle", "stalled"]
)
@pytest.mark.asyncio
async def test_a_waiting_follow_closes_through_the_mount(after):
    # A follow past its day waits to be closed, idle or on an ask the
    # backend never answers; the pull that waits on it is cancelled and the
    # close reaches it through the mount's wrappers, or the follow holds the
    # mount forever.
    vfs = _FollowedRAM(after)
    vfs._store.dirs.add("/")
    vfs._store.files["/day"] = b'{"ts":"1"}\n'
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        stream, _ = await ws.dispatch(
            "follow", PathSpec.from_str_path("/m/day"), n=1, interval=0.001
        )
        assert await anext(stream) == b'{"ts":"1"}\n'
        idle = asyncio.ensure_future(anext(stream))
        await asyncio.sleep(0.05)
        idle.cancel()
        with pytest.raises(asyncio.CancelledError):
            await idle
        await asyncio.wait_for(stream.aclose(), 0.5)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_follow_polls_past_what_its_command_was_answered():
    # Its polls come as its lines are pulled, after the call and after its
    # command's scope: each still asks the service live.
    answers = CommandAnswers()
    answers.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    asked = 0

    async def send(read):
        nonlocal asked
        asked += 1
        return f'[{{"ts": "{asked}"}}]'

    async def after(last):
        return await answers.ask(["day"], send)

    vfs = _FollowedRAM(after, end=math.inf)
    vfs._store.dirs.add("/")
    vfs._store.files["/day"] = b'{"ts":"1"}\n'
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        async with command_scope():
            assert await after(None) == await after(None) == [{"ts": "1"}]
            stream, _ = await ws.dispatch(
                "follow", PathSpec.from_str_path("/m/day"), n=1, interval=0.001
            )
            lines = [await anext(stream), await anext(stream)]
        lines.append(await anext(stream))
        await stream.aclose()
        assert lines == [f'{{"ts":"{n}"}}\n'.encode() for n in (1, 2, 3)]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_fresh_stat_asks_past_a_stale_listing():
    # The index holds a listing up to its TTL old: `wc -c` and `cmp -s`
    # take the size from a stat that asks the backend now.
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.files["/f"] = b"grown\n"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.mount("/m").index.set_dir(
            "/m",
            [("f", FileStat(name="f", type=FileType.FILE, size=3))],
            datetime.now(timezone.utc) + timedelta(hours=1),
        )
        path = PathSpec.from_str_path("/m/f")
        listed, _ = await ws.dispatch("stat", path)
        now, _ = await ws.dispatch("stat", path, fresh=True)
        assert (listed.size, now.size) == (3, 6)
        out = await ws.shell("wc -c /m/f")
        assert await out.stdout_str() == "6 /m/f\n"
    finally:
        await ws.close()


class _AskedRAM(RAMVFS):
    """RAM with an index, as a service has, that notes each stat it is
    asked, True for one asked live."""

    index_ttl = 600

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[bool] = []

    async def stat(self, path: PathSpec) -> FileStat:
        read = current_caller().listing_read
        self.asked.append(read is not None and read.direct)
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,live",
    [
        ({}, False),
        ({"fresh": True}, True),
        # A seek checks the answer again as it reads.
        ({"fresh": True, "reuse_probe": True}, False),
    ],
)
async def test_a_stat_that_checks_a_listing_is_asked_live(options, live):
    vfs = _AskedRAM()
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/m/f", b"data\n")
        vfs.asked.clear()
        path = PathSpec.from_str_path("/m/f")
        async with command_scope():
            await ws.dispatch("stat", path, **options)
        assert vfs.asked == [live]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_size_check_takes_a_listing_its_own_command_fetched():
    vfs = _AskedRAM()
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/m/f", b"data\n")
        path = PathSpec.from_str_path("/m/f")
        check = {"fresh": True, "reuse_listing": True}
        async with command_scope():
            await ws.dispatch("readdir", PathSpec.from_str_path("/m"))
            vfs.asked.clear()
            row, _ = await ws.dispatch("stat", path, **check)
            assert (row.size, vfs.asked) == (5, [])
            await ws.dispatch("stat", path, fresh=True)
            assert vfs.asked == [True]
        async with command_scope():
            await ws.dispatch("stat", path, **check)
            assert vfs.asked == [True, True]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path, raw", [("/data/f.txt", False), ("/data/f.count", True)]
)
async def test_a_natively_ranged_read_keeps_nothing(path: str, raw: bool):
    ws, _ = _counted_workspace(filetype=".count")
    await ws.vfs.write(path, b"0123456789")
    await ws.cache.remove(path)
    assert await ws.vfs.read(path, 2, 3, raw=raw) == b"234"
    assert ws.vfs.records[-1].bytes == 3
    assert not await ws.cache.exists(path)


@pytest.mark.asyncio
async def test_a_write_racing_the_fetch_keeps_the_read_out_of_the_cache():
    # The write lands after the fetch began, so the bytes it read may be
    # older than the file; keeping them would serve the old file. The
    # write keeps its own bytes, which the next read is served.
    ws, fetched = _counted_workspace(race=True)
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    await ws.vfs.read("/data/f.count")
    assert await ws.vfs.read("/data/f.count") == b"NEWER"
    assert len(fetched) == 1


@pytest.mark.asyncio
async def test_a_render_is_neither_kept_nor_served_to_a_command():
    # The file cache holds what commands read under the path alone, so a
    # kept render would be what cat prints, and a kept cat what the
    # renderer read returns.
    ws, fetched = _counted_workspace(filetype=".count")
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    assert await ws.vfs.read("/data/f.count") == b"BODY"
    assert not await ws.cache.exists("/data/f.count")
    out = await ws.shell("cat /data/f.count")
    assert await out.stdout_str() == "STORED"
    assert await ws.vfs.read("/data/f.count", 0, 2) == b"BO"
    assert await ws.vfs.read("/data/f.count") == b"BODY"
    assert fetched == ["/data/f.count"] * 3


@pytest.mark.asyncio
async def test_a_ranged_render_reaches_the_renderer_as_its_range():
    # A render is never kept, so filling the whole file for a range would
    # only render more than the read asked for.
    ws, _ = _counted_workspace()
    windows: list[tuple[int | None, int | None]] = []

    async def windowed(client, path: PathSpec, **kwargs) -> bytes:
        windows.append((kwargs.get("offset"), kwargs.get("size")))
        return b"RE"

    render(ws.mount("/data/").vfs, ".count", windowed)
    await ws.vfs.write("/data/f.count", b"STORED")
    assert await ws.vfs.read("/data/f.count", 0, 2) == b"RE"
    assert windows == [(0, 2)]


async def _render_count(client, path: PathSpec, **kwargs) -> bytes:
    return b"RENDER"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "window, rendered",
    [((), b"RENDER"), ((0, 2), b"RE")],
    ids=["whole", "ranged"],
)
async def test_a_renderer_registered_after_the_probe_is_not_kept(
    window, rendered
):
    # The fill is chosen after the probe, but the op is resolved only
    # once the mount is ready; a renderer landing in between runs, and
    # its rendering must not become what cat reads, which is the counted
    # read's stored bytes. A ranged read on a store with no native range
    # fills the whole file too.
    ws, _ = _counted_workspace()
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    mount = ws.mount("/data/")
    probe, ready = ws.cache.get_versioned, mount.ensure_ready
    probed = False

    async def probe_once(path, *args, **kwargs):
        nonlocal probed
        probed = True
        return await probe(path, *args, **kwargs)

    async def register_after_probe():
        if probed and not mount.renders(".count"):
            render(mount.vfs, ".count", _render_count)
        await ready()

    ws.cache.get_versioned = probe_once
    mount.ensure_ready = register_after_probe
    assert await ws.vfs.read("/data/f.count", *window) == rendered
    assert not await ws.cache.exists("/data/f.count")
    out = await ws.shell("cat /data/f.count")
    assert await out.stdout_str() == "BODY"


def _deny(*paths: str, decision: str = "deny") -> dict[str, Any]:
    return {"decision": decision, "reason": "kept", "paths": list(paths)}


RENAME = "python3 -c \"import os; os.rename('/r/box', '/r/new')\""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "rules"),
    [
        (RENAME, {"*": _deny("/r/box/key")}),
        (RENAME, {"*": _deny("/r/box/key", decision="ask")}),
        (RENAME, {"*": _deny("/r/box/*")}),
        (RENAME, {"*": _deny("/r/box/in")}),
        (RENAME, {"*": _deny("/r/box/in/deep")}),
        (RENAME, {"*": _deny("/r/box/link")}),
        (RENAME, {"*": _deny("/r/new/key")}),
        (RENAME, {"*": _deny("/r/new/in/deep")}),
        (RENAME, {"python3": _deny("*key"), "*": _deny("/r/box/key")}),
        ("mv /r/box /r/new", {"*": _deny("/r/new/key")}),
        ("mv /r/box /r/empty", {"*": _deny("/r/empty/box/key")}),
        ("mv -T /r/box /r/empty", {"*": _deny("/r/empty/key")}),
        ("mv -b -T /r/empty /r/full", {"*": _deny("/r/full/key")}),
        ("mv -b -T /r/box /r/full", {"*": _deny("/r/full/in/deep")}),
        ("mv --exchange -T /r/empty /r/full", {"*": _deny("/r/full/key")}),
        ("mv --exchange -T /r/box /r/full", {"*": _deny("/r/full/in")}),
        # Covered at both ends, and not where the swap parks one of them.
        (
            "mv --exchange -T /r/box /r/full",
            {"*": _deny("/r/???/key", "/r/????/key")},
        ),
    ],
)
async def test_a_moved_folder_takes_no_name_past_a_rule(line, rules):
    # A rule names the file, a rename the folder over it: the file must
    # neither leave the name the rule holds at nor land on it.
    ws = await ruled(rules)
    try:
        before = await tree(ws)
        moved = await ws.shell(line, session_id="s")
        assert moved.exit_code == 1
        assert b"Permission denied" in (moved.stderr or b"")
        assert moved.decision is not None and moved.decision.reason == "kept"
        assert await tree(ws) == before
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "rules",
    [
        {"*": _deny("*key")},
        {"*": _deny("/r/*key")},
        {"*": _deny("/r/*/key")},
        {"*": _deny("/r/box2/key", "/r/box/absent", "/r/new/absent")},
        {"*": _deny("/r/box/key"), "python3": "allow"},
        {"*": _deny("/r/box/key", "/r/new/key")},
    ],
)
async def test_a_folder_moves_where_its_rules_hold_at_both_ends(rules):
    ws = await ruled(rules)
    try:
        moved = await ws.shell(RENAME, session_id="s")
        assert (moved.exit_code, moved.stderr) == (0, None)
        found = await ws.shell("cat /r/new/key /r/new/link/deep")
        assert found.stdout == b"k\nd\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_moved_folder_says_nothing_of_a_hidden_entry_a_rule_covers():
    # Hidden at both names, so no refusal may say it is there.
    ws = await ruled({"*": _deny("/r/box/key")}, hide=("*key",))
    try:
        moved = await ws.shell(RENAME, session_id="s")
        assert (moved.exit_code, moved.stderr) == (0, None)
        assert (await ws.shell("ls /r/new", session_id="s")).stdout == (
            b"in\nlink\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "hide"),
    [
        (RENAME, "/r/new/key"),
        (RENAME, "/r/new/*y"),
        (RENAME, "/r/new/in/deep"),
        (RENAME, "/r/new/link"),
        ("mv /r/box /r/new", "/r/new/key"),
        ("mv -T /r/box /r/empty", "/r/empty/in"),
    ],
)
async def test_a_moved_folder_puts_no_name_where_it_is_hidden(line, hide):
    # A write or a copy to that name is refused, and so is a move.
    ws = await ruled({}, hide=(hide,))
    try:
        before = await tree(ws)
        moved = await ws.shell(line, session_id="s")
        assert moved.exit_code == 1
        assert b"Permission denied" in (moved.stderr or b"")
        assert await tree(ws) == before
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_moved_folder_counts_what_its_line_has_not_landed_yet():
    ws = await ruled({"*": _deny("/r/new/key")}, write="staged")
    try:
        moved = await ws.shell(
            "mkdir /r/b2; echo mine > /r/b2/key; mv /r/b2 /r/new; ls /r/b2",
            session_id="s",
        )
        assert moved.stdout == b"key\n"
        assert moved.stderr == (
            b"mv: cannot move '/r/b2' to '/r/new': Permission denied\n"
        )
    finally:
        await ws.close()


class _WatchedRAM(RAMVFS):
    """A RAM mount that notes the folders it lists, and can hold a rename
    until it is told to make it."""

    def __init__(self) -> None:
        super().__init__()
        self.listed: list[str] = []
        self.renaming = asyncio.Event()
        self.go = asyncio.Event()
        self.go.set()

    async def readdir(self, path):
        self.listed.append(path.virtual)
        return await super().readdir(path)

    async def rename(self, src, dst):
        self.renaming.set()
        await self.go.wait()
        await super().rename(src, dst)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("rules", "hide", "listed"),
    [
        ({}, "/r/elsewhere", []),
        ({"*": _deny("/r/elsewhere/key", "*.pem", "/r/*.pem")}, "*.pem", []),
        ({"*": _deny("/r/**/keys/*", "/r/*/absent")}, "*.pem", []),
        ({"*": _deny("/r/new/absent")}, "/r/new/none", ["/r/box"]),
        ({"*": _deny("/r/new/in/absent")}, "*.pem", ["/r/box", "/r/box/in"]),
        ({}, "/r/new/in/absent", ["/r/box", "/r/box/in"]),
    ],
)
async def test_a_rename_lists_only_what_a_rule_could_tell_apart(
    rules, hide, listed
):
    vfs = _WatchedRAM()
    ws = await ruled(rules, vfs, (hide,))
    try:
        vfs.listed.clear()
        moved = await ws.shell(RENAME, session_id="s")
        assert (moved.exit_code, moved.stderr) == (0, None)
        assert vfs.listed == listed
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_rename_is_judged_on_what_its_folder_holds_now():
    # A file put there since the session last listed the folder would move
    # with it, so the backend is asked again.
    vfs = RAMVFS()
    ws = await ruled(
        {"*": _deny("/r/box/late")}, Mount(vfs, index=IndexConfig(ttl=600))
    )
    try:
        assert (await ws.shell("ls /r/box", session_id="s")).stdout == (
            b"in\nkey\nlink\n"
        )
        vfs._store.files["/box/late"] = b"late\n"
        moved = await ws.shell(RENAME, session_id="s")
        assert moved.exit_code == 1
        assert vfs._store.files["/box/late"] == b"late\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_file_moves_to_a_name_a_rule_reaches_below():
    # A folder of that name could hold what the rule closes, a file cannot.
    ws = await ruled({"*": _deny("/r/new/absent")})
    try:
        moved = await ws.shell("mv /r/box/key /r/new", session_id="s")
        assert (moved.exit_code, moved.stderr) == (0, None)
        assert (await ws.shell("cat /r/new")).stdout == b"k\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_rename_waits_for_the_one_ahead_before_it_is_judged():
    # The first move is still landing ``key`` in ``/r/empty`` when the
    # second asks for ``/r/empty``: judged before its turn, it would find
    # the folder empty.
    vfs = _WatchedRAM()
    ws = await ruled({"*": _deny("/r/new/key")}, vfs)
    ws.create_session("t", profile="s")
    try:
        vfs.go.clear()
        first = asyncio.create_task(
            ws.shell("mv -T /r/box /r/empty", session_id="s")
        )
        await vfs.renaming.wait()
        second = asyncio.create_task(
            ws.shell("mv /r/empty /r/new", session_id="t")
        )
        for _ in range(200):
            await asyncio.sleep(0)
        vfs.go.set()
        assert (await first).exit_code == 0
        assert (await second).exit_code == 1
        assert (await ws.shell("cat /r/empty/key")).stdout == b"k\n"
    finally:
        await ws.close()


class _RewrittenRAM(RAMVFS):
    """Use the mount's pwrite fallback and yield before replacing the file."""

    pwrite = VFS.pwrite

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        await asyncio.sleep(0)
        await super().write(path, data, atomic=atomic)


@pytest.mark.asyncio
async def test_offset_writes_to_one_path_all_land_on_a_splicing_store():
    # Four sessions' edits at once: each pwrite reads the file before any
    # writes it back, so without one writer at a time per path every
    # write puts back three bytes the others had just replaced.
    with Workspace({"/data/": _RewrittenRAM()}, mode=MountMode.WRITE) as ws:
        f = PathSpec.from_str_path("/data/f")
        await ws.dispatch("write", f, data=b"0123456789")
        await asyncio.gather(
            *(
                ws.dispatch("pwrite", f, data=letter, offset=offset)
                for letter, offset in (
                    (b"A", 0),
                    (b"B", 3),
                    (b"C", 6),
                    (b"D", 9),
                )
            )
        )
        got, _ = await ws.dispatch("read", f)
        assert bytes(got) == b"A12B45C78D"


class Tape(VFS):
    """A cached store whose stream hands out 10-byte chunks, counting
    each one the backend delivered."""

    name = "tape"
    caches_reads = True

    def __init__(self) -> None:
        super().__init__()
        self.files = {"a.txt": b"0123456789" * 5}
        self.fail_at: int | None = None
        self.pulled = 0
        self.reads = 0
        self.closed = False

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return [
            FileStat(name=name, type=FileType.FILE, size=len(data))
            for name, data in self.files.items()
        ]

    async def stat(self, path: PathSpec) -> FileStat:
        key = path.vfs_path.strip("/")
        if not key:
            return FileStat(name="/", type=FileType.DIRECTORY)
        if key not in self.files:
            raise FileNotFoundError(path.virtual)
        return FileStat(
            name=key, type=FileType.FILE, size=len(self.files[key])
        )

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
    ) -> AsyncIterator[bytes]:
        self.reads += 1
        key = path.vfs_path.strip("/")
        if key not in self.files:
            raise FileNotFoundError(path.virtual)
        return self._pulled(self.files[key])

    async def write(
        self, path: PathSpec, data: bytes, index: IndexCacheStore = NULL_INDEX
    ) -> None:
        self.files[path.vfs_path.strip("/")] = data

    async def _pulled(self, data: bytes) -> AsyncIterator[bytes]:
        try:
            for at in range(0, len(data), 10):
                await asyncio.sleep(0)
                if at == self.fail_at:
                    raise OSError("tape snapped")
                self.pulled += 1
                yield data[at : at + 10]
        finally:
            self.closed = True


class ReadsResults(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


TAPE = PathSpec.from_str_path("/tape/a.txt")


@pytest.mark.asyncio
async def test_a_bounded_stream_stops_before_a_cold_cache_drains_the_file():
    tape = Tape()
    with Workspace({"/tape/": tape}, cache=CacheConfig()) as ws:
        stream = await ws.vfs.read(TAPE, offset=8, size=4, stream=True)
        assert [chunk async for chunk in stream] == [b"8901"]
        assert (tape.reads, tape.pulled, tape.closed) == (1, 2, True)
        assert await ws.vfs.read(TAPE) == tape.files["a.txt"]
        warm = await ws.vfs.read(TAPE, offset=13, size=4, stream=True)
        assert [chunk async for chunk in warm] == [b"3456"]
        assert (tape.reads, tape.pulled) == (2, 7)


@pytest.mark.asyncio
async def test_a_bounded_stream_only_sees_errors_in_the_requested_prefix():
    tape = Tape()
    tape.fail_at = 10
    with Workspace({"/tape/": tape}, cache=CacheConfig()) as ws:
        stream = await ws.vfs.read(TAPE, offset=8, size=2, stream=True)
        assert [chunk async for chunk in stream] == [b"89"]
        with pytest.raises(OSError, match="tape snapped"):
            await ws.vfs.read(TAPE, offset=8, size=3, stream=True)
        assert tape.reads == 2


@pytest.mark.asyncio
async def test_a_streamed_read_arrives_as_pulled_and_fills_the_cache():
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, cache=CacheConfig()
    ) as ws:
        report = OpReport()
        stream, _ = await ws.dispatch("read", TAPE, stream=True, report=report)
        assert tape.pulled == 1
        assert not report.completed
        chunks = [chunk async for chunk in stream]
        assert chunks == [b"0123456789"] * 5
        assert (report.completed, report.bytes) == (True, 50)
        warm, _ = await ws.dispatch("read", TAPE)
        assert warm == b"0123456789" * 5
        assert tape.reads == 1


@pytest.mark.asyncio
async def test_the_report_names_the_path_the_op_ran_on():
    # A record names the file a link led to, read off the report rather
    # than from a second follow of the link.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo body > /ram/a.txt; ln -s a.txt /ram/lk")
        report = OpReport()
        await ws.dispatch(
            "read", PathSpec.from_str_path("/ram/lk"), report=report
        )
        assert report.path == "/ram/a.txt"


class _FullRAM(RAMVFS):
    """A RAM mount that fills up: its pwrite refuses past the first
    window, or with ``rewrites`` it has no pwrite and its rewrite of the
    file is refused."""

    def __init__(self, rewrites: bool) -> None:
        super().__init__()
        self.rewrites = rewrites

    def supports(self, name: str) -> bool:
        return not (self.rewrites and name == "pwrite") and super().supports(
            name
        )

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        if offset >= SPOOL_MEMORY_LIMIT:
            raise OSError(errno.ENOSPC, "No space left on device")
        await super().pwrite(path, data, offset)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        raise OSError(errno.ENOSPC, "No space left on device")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "rewrites,landed", [(False, SPOOL_MEMORY_LIMIT), (True, 0)]
)
async def test_a_failed_streamed_pwrite_reports_what_landed(rewrites, landed):
    vfs = _FullRAM(rewrites)
    vfs.client.store.files["/f"] = b"x" * (3 * SPOOL_MEMORY_LIMIT)
    with Workspace({"/data/": vfs}, mode=MountMode.WRITE) as ws:
        report = OpReport()
        with pytest.raises(OSError):
            await ws.dispatch(
                "pwrite",
                PathSpec.from_str_path("/data/f"),
                data=yield_bytes(b"y" * (2 * SPOOL_MEMORY_LIMIT)),
                offset=0,
                report=report,
            )
        assert report.bytes == landed


@pytest.mark.asyncio
async def test_a_streamed_read_fails_at_the_call():
    with Workspace({"/tape/": Tape()}, mode=MountMode.WRITE) as ws:
        report = OpReport()
        with pytest.raises(FileNotFoundError):
            await ws.dispatch(
                "read",
                PathSpec.from_str_path("/tape/missing.txt"),
                stream=True,
                report=report,
            )
        assert not report.completed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policies,kwargs",
    [([], {"offset": 5}), ([], {"size": 4}), ([ReadsResults()], {})],
)
async def test_a_window_or_a_post_vfs_policy_gets_whole_bytes(
    policies, kwargs
):
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, policies=policies
    ) as ws:
        got, _ = await ws.dispatch("read", TAPE, stream=True, **kwargs)
        assert isinstance(got, bytes)
        assert tape.reads == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("on_exceed", [OnExceed.TRUNCATE, OnExceed.ERROR])
async def test_a_mount_read_entry_never_cuts_a_stream(on_exceed):
    tape = Tape()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        ws.namespace.mount_for("/tape/a.txt").command_limits["read"] = Limit(
            max_bytes=15, on_exceed=on_exceed
        )
        stream, _ = await ws.dispatch("read", TAPE, stream=True, filetype=None)
        got = b"".join([chunk async for chunk in stream])
        assert got == tape.files["a.txt"]
        assert tape.pulled == 5


@pytest.mark.asyncio
async def test_a_stream_closed_before_its_first_pull_closes_and_keeps_nothing():
    tape = Tape()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        await stream.aclose()
        assert (tape.pulled, tape.closed) == (1, True)
        await ws.dispatch("read", TAPE)
        assert tape.reads == 2


@pytest.mark.asyncio
async def test_a_write_during_a_stream_keeps_none_of_it():
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, cache=CacheConfig()
    ) as ws:
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        await ws.dispatch("write", TAPE, data=b"new")
        assert [chunk async for chunk in stream][0] == b"0123456789"
        got, _ = await ws.dispatch("read", TAPE)
        assert (got, tape.reads) == (b"new", 1)


@pytest.mark.asyncio
async def test_a_listing_that_does_not_follow_stops_at_a_link():
    # As open(2) answers a link with O_DIRECTORY | O_NOFOLLOW. A listing
    # that follows names the children under the link it was handed.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir /data/d && echo hi > /data/d/f.txt")
    await ws.shell("ln -s /data/d /data/dlink")
    link = PathSpec.from_str_path("/data/dlink")
    with pytest.raises(NotADirectoryError):
        await ws.dispatch("readdir", link, nofollow=True)
    listed, _ = await ws.dispatch("readdir", link)
    assert listed == ["/data/dlink/f.txt"]
    # A caller that already followed the link hands the directory it
    # reached, its typed spelling riding along, and lists that one.
    reached = dataclasses.replace(
        PathSpec.from_str_path("/data/d"),
        raw_path="/data/dlink/",
        dotted="/data/dlink/",
    )
    listed, _ = await ws.dispatch("readdir", reached)
    assert listed == ["/data/d/f.txt"]
    direct = PathSpec.from_str_path("/data/d")
    listed, _ = await ws.dispatch("readdir", direct)
    listed.append("/data/d/output-only")
    listed, _ = await ws.dispatch("readdir", direct)
    assert listed == ["/data/d/f.txt"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path, dotted, names",
    [
        # Below a link, and at a second one the first leads to.
        ("/data/one/d", None, ["/data/one/d/f"]),
        ("/data/one/two", None, ["/data/one/two/g"]),
        ("/data/one/two", "/data/one/./two/", ["/data/one/two/g"]),
        # `..` after a link leaves the folder the link leads to.
        ("/data/one", "/data/one/two/..", ["/far/two", "/far/up"]),
    ],
)
async def test_a_listing_keeps_every_link_on_the_path_it_was_handed(
    path, dotted, names
):
    ws = Workspace(
        {"/data/": RAMVFS(), "/far/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /data/real/d /far/up /far/two; echo hi > /far/two/g"
    )
    await ws.shell("echo hi > /data/real/d/f; ln -s /data/real /data/one")
    await ws.shell("ln -s /far/two /data/real/two")
    spec = dataclasses.replace(PathSpec.from_str_path(path), dotted=dotted)
    listed, _ = await ws.dispatch("readdir", spec)
    assert sorted(entry.rstrip("/") for entry in listed) == names
    await ws.close()


@pytest.mark.asyncio
async def test_a_stat_names_the_device_of_the_mount_serving_it():
    # The id a runtime reports as st_dev: one per mount, the namespace's
    # own for a directory no mount serves, and a link's is its mount's.
    ws = Workspace(
        {"/base/": RAMVFS(), "/base/inner/": RAMVFS(), "/far/deep/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    await ws.shell("echo hi > /base/f.txt")
    await ws.shell("ln -s /base/inner /base/lnk")

    async def dev(path: str, **kwargs: bool) -> int | None:
        row, _ = await ws.dispatch(
            "stat", PathSpec.from_str_path(path), **kwargs
        )
        return row.dev

    assert await dev("/base/f.txt") == ident("/base/")
    assert await dev("/base") == ident("/base/")
    assert await dev("/base/inner") == ident("/base/inner/")
    assert await dev("/far") == ident("/")
    assert await dev("/base/lnk", nofollow=True) == ident("/base/")
    assert await dev("/base/lnk") == ident("/base/inner/")
    tree, _ = await ws.dispatch(
        "read_tree", PathSpec.from_str_path("/base"), nofollow=True
    )
    assert {row.dev for row in tree.values()} == {ident("/base/")}


@pytest.mark.asyncio
async def test_a_stat_after_the_commands_probe_is_the_probes_answer():
    # Under read: fresh the probe already asked the backend about the
    # command's operand. The stat after it is that answer, stamped as any
    # stat is; a write in the command sends the next one to the backend.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo hello > /data/a.txt")
    spec = PathSpec.from_str_path("/data/a.txt")
    manager = ws.namespace.mount_for("/data/a.txt").cache_manager
    probed = FileStat(name="a.txt", size=9, type=FileType.FILE)
    async with command_scope():
        manager.note_probed(spec, probed)
        row, _ = await ws.dispatch("stat", spec)
        assert (row.size, row.dev) == (9, ident("/data/"))
        await ws.dispatch("write", spec, data=b"hi")
        row, _ = await ws.dispatch("stat", spec)
        assert row.size == 2


class _LostReply(Tape):
    """A store whose write lands and whose reply then breaks off."""

    async def write(
        self, path: PathSpec, data: bytes, index: IndexCacheStore = NULL_INDEX
    ) -> None:
        self.files[path.vfs_path.strip("/")] = data
        raise ConnectionError("reply lost")


@pytest.mark.asyncio
async def test_a_write_that_raises_still_drops_the_cached_bytes():
    # The store may hold the new bytes though the write raised, so the
    # copy cached before it is not served again.
    tape = _LostReply()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        await ws.dispatch("read", TAPE)
        with pytest.raises(ConnectionError):
            await ws.dispatch("write", TAPE, data=b"new")
        got, _ = await ws.dispatch("read", TAPE)
        assert (got, tape.reads) == (b"new", 2)


@pytest.mark.asyncio
async def test_a_path_the_line_retracted_is_not_served_from_the_cache():
    # A copy still running has recorded that it replaced the path, but the
    # dispatcher evicts only once the copy ends.
    tape = Tape()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        await ws.dispatch("read", TAPE)
        scope = RecordingScope()
        try:
            record("copy", TAPE.virtual, "tape", 0, start_op())
            await ws.dispatch("read", TAPE)
        finally:
            scope.close()
        assert tape.reads == 2


@pytest.mark.asyncio
async def test_a_stream_past_the_drain_budget_keeps_nothing():
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, cache=CacheConfig()
    ) as ws:
        manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
        manager._file_cache.max_drain_bytes = 20
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        assert len(b"".join([chunk async for chunk in stream])) == 50
        await ws.dispatch("read", TAPE)
        assert tape.reads == 2


class _RecordedTape(Tape):
    """A Tape whose stream records itself with a token, as a backend's
    does."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        stream = await super().read(path, offset, size)
        return self._recorded(stream, path)

    async def _recorded(
        self, stream: AsyncIterator[bytes], path: PathSpec
    ) -> AsyncIterator[bytes]:
        rec = record_stream("read", path.virtual, "tape", fingerprint="v1")
        async for chunk in stream:
            if rec is not None:
                rec.bytes += len(chunk)
            yield chunk
        if rec is not None:
            rec.complete = True


class _HeldTape(_RecordedTape):
    """A Tape whose read waits for its gate after it is counted."""

    def __init__(self) -> None:
        super().__init__()
        self.gate = asyncio.Event()

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        stream = await super().read(path, offset, size)
        await self.gate.wait()
        return stream


async def _drain(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


def _observed(ws: Workspace) -> list[OpRecord]:
    manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
    seen: list[OpRecord] = []
    observe = manager.observe

    def spy(rec: OpRecord, owner: Caller | None = None) -> None:
        if rec.complete:
            seen.append(rec)
        observe(rec, owner)

    manager.observe = spy
    return seen


@pytest.mark.asyncio
async def test_concurrent_cold_streamed_reads_share_one_backend_read():
    tape = _RecordedTape()
    with Workspace(
        {
            "/tape/": Mount(
                tape, mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    ) as ws:
        seen = _observed(ws)
        reports = [OpReport(), OpReport()]
        first, _ = await ws.dispatch(
            "read", TAPE, stream=True, report=reports[0]
        )
        second, _ = await ws.dispatch(
            "read", TAPE, stream=True, report=reports[1]
        )
        got = await asyncio.gather(_drain(first), _drain(second))
        assert got == [b"0123456789" * 5] * 2
        assert (tape.reads, tape.pulled) == (1, 5)
        assert [report.source for report in reports] == [None, "ram"]
        assert len(seen) >= 2
        assert {rec.fingerprint for rec in seen} == {"v1"}


@pytest.mark.asyncio
@pytest.mark.parametrize("policy", [ReadPolicy.BOUNDED, ReadPolicy.FRESH])
async def test_a_cold_read_tells_the_cache_its_mount_read_policy(policy):
    tape = _RecordedTape()
    tape.read_revalidatable = True
    with Workspace(
        {"/tape/": tape},
        mode=MountMode.WRITE,
        cache=CacheConfig(),
        read=ReadSpec(policy=policy),
    ) as ws:
        manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
        told: list[bool] = []
        fill, fill_stream = manager.fill, manager.fill_stream

        async def whole(*args: Any, **kwargs: Any) -> Any:
            told.append(kwargs["fresh"])
            return await fill(*args, **kwargs)

        def streamed(*args: Any, **kwargs: Any) -> Any:
            told.append(kwargs["fresh"])
            return fill_stream(*args, **kwargs)

        manager.fill, manager.fill_stream = whole, streamed
        await ws.dispatch("read", TAPE)
        await ws.cache.remove("/tape/a.txt")
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        await _drain(stream)
        assert told == [policy is ReadPolicy.FRESH] * 2


class _FailingTape(_HeldTape):
    """A held Tape whose stream fails before its first chunk."""

    async def _pulled(self, data: bytes) -> AsyncIterator[bytes]:
        raise OSError("tape snapped")
        yield data


def _staged_tape(tape: Tape) -> Workspace:
    return Workspace(
        {
            "/tape/": Mount(
                tape, mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    )


@pytest.mark.asyncio
async def test_a_joined_ranged_read_counts_the_window_it_asked_for():
    tape = _HeldTape()
    with _staged_tape(tape) as ws:
        seen = _observed(ws)
        reports = [OpReport(), OpReport()]
        reads = [
            asyncio.ensure_future(
                ws.dispatch("read", TAPE, report=reports[0])
            ),
            asyncio.ensure_future(
                ws.dispatch("read", TAPE, offset=1, size=3, report=reports[1])
            ),
        ]
        for _ in range(20):
            await asyncio.sleep(0)
        tape.gate.set()
        got = await asyncio.gather(*reads)
        assert [data for data, _ in got] == [b"0123456789" * 5, b"123"]
        assert tape.reads == 1
        assert (reports[1].source, reports[1].bytes) == ("ram", 3)
        assert [rec.bytes for rec in seen if rec.source == "ram"] == [3]


@pytest.mark.asyncio
async def test_a_joined_stream_that_fails_before_its_first_chunk_reports_nothing():
    tape = _FailingTape()
    with _staged_tape(tape) as ws:
        reports = [OpReport(), OpReport()]
        reads = [
            asyncio.ensure_future(
                ws.dispatch("read", TAPE, stream=True, report=report)
            )
            for report in reports
        ]
        for _ in range(20):
            await asyncio.sleep(0)
        tape.gate.set()
        got = await asyncio.gather(*reads, return_exceptions=True)
        assert all(isinstance(error, OSError) for error in got)
        assert tape.reads == 1
        assert [report.completed for report in reports] == [False, False]


@pytest.mark.asyncio
async def test_concurrent_cold_whole_reads_share_one_backend_read():
    tape = _HeldTape()
    with Workspace(
        {
            "/tape/": Mount(
                tape, mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    ) as ws:
        seen = _observed(ws)
        manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
        fill, entered = manager.fill, asyncio.Semaphore(0)

        async def spy(*args: Any, **kwargs: Any) -> Any:
            entered.release()
            return await fill(*args, **kwargs)

        manager.fill = spy
        reports = [OpReport(), OpReport()]
        reads = [
            asyncio.ensure_future(ws.dispatch("read", TAPE, report=report))
            for report in reports
        ]
        await entered.acquire()
        await entered.acquire()
        tape.gate.set()
        got = await asyncio.gather(*reads)
        assert [data for data, _ in got] == [b"0123456789" * 5] * 2
        assert tape.reads == 1
        assert sorted(str(report.source) for report in reports) == [
            "None",
            "ram",
        ]
        assert len(seen) >= 2
        assert {rec.fingerprint for rec in seen} == {"v1"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /d/a.txt",
        "head -n 1 /d/a.txt",
        "tail -n 1 /d/a.txt",
        "wc -l /d/a.txt",
        "grep a /d/a.txt",
        "rg a /d/a.txt",
        "sort /d/a.txt",
        "md5sum /d/a.txt",
    ],
)
async def test_a_command_reads_at_the_dispatcher(line):
    with Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.vfs.write("/d/a.txt", b"a\nb\n")
        seen = dispatched(ws)
        out = await ws.shell(line)
        await out.stdout_str()
        assert out.exit_code == 0
        assert ("read", "/d/a.txt") in seen


@pytest.mark.asyncio
async def test_zero_ttl_walk_keeps_each_post_vfs_decision():
    seen = []

    class JudgeStats(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
            seen.append((ctx.call.name, ctx.path.virtual))
            if ctx.call.name == "stat" and ctx.path.virtual == "/r/a":
                return Deny("blocked")
            return None

    ram = RAMVFS()
    ram._store.files["/a"] = b"hello"
    with Workspace({"/r/": ram}, policies=[JudgeStats()]) as ws:
        result = await ws.shell("rg --max-depth 1 --files /r")
    assert seen == [
        ("stat", "/r"),
        ("read_tree", "/r"),
        ("readdir", "/r"),
        ("stat", "/r/a"),
    ]
    assert result.stdout == b""
    assert result.exit_code == 2
    assert b"Permission denied" in result.stderr


@pytest.mark.asyncio
@pytest.mark.parametrize("when", ["during", "after"])
@pytest.mark.parametrize(
    "registered,hook",
    [(False, "post_vfs"), (True, "post_vfs"), (True, "pre_vfs")],
)
async def test_zero_ttl_walk_rechecks_a_newly_active_policy(
    when, registered, hook
):
    seen = []

    class JudgeStats(Policy, SessionScopedMixin):
        active = False

        async def wants_for(self, method: str, session_id: str) -> bool:
            return (
                self.active
                and method == hook
                and session_id == ws.default_session_id
            )

        async def pre_vfs(self, ctx: VfsContext) -> Action | None:
            if ctx.call.name in {"readdir", "stat"}:
                seen.append((ctx.call.name, ctx.path.virtual))
            return Deny("blocked") if ctx.call.name == "stat" else None

        post_vfs = pre_vfs

    policy = JudgeStats()
    ram = RAMVFS()
    ram._store.files["/a"] = b"hello"
    with Workspace({"/r": ram}) as ws:
        if registered:
            ws.policies.add(policy)

        def activate():
            policy.active = True
            if not registered:
                ws.policies.add(policy)

        original = ram.readdir

        async def listing(path: PathSpec) -> list[FileStat]:
            rows = await original(path)
            ram.readdir = original
            activate()
            return rows

        if when == "during":
            ram.readdir = listing
        files = ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        readdir, stat = tree_walk(read_tree, files.readdir, files.stat, False)
        assert await readdir(path_of("/r")) == ["/r/a"]
        if when == "after":
            activate()
        with pytest.raises(PolicyDenied):
            await stat(path_of("/r/a"))
    expected = [("readdir", "/r")] if when == "during" else []
    assert seen == [*expected, ("stat", "/r/a")]


@pytest.mark.asyncio
async def test_zero_ttl_walk_rechecks_a_sibling_only_after_a_write_below():
    ram = RAMVFS()
    ram._store.dirs.add("/d")
    ram._store.files["/d/a"] = b"a"
    ram._store.files["/d/b"] = b"b"
    with Workspace({"/r": ram}, mode=MountMode.WRITE) as ws:
        files = ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        lookup = AsyncMock(wraps=files.stat)
        readdir, stat = tree_walk(read_tree, files.readdir, lookup, False)
        assert await readdir(path_of("/r/d")) == ["/r/d/a", "/r/d/b"]
        await files.write("/r/different", b"outside")
        assert (await stat(path_of("/r/d/a"))).size == 1
        lookup.assert_not_awaited()
        await files.write("/r/d/b", b"longer")
        assert (await stat(path_of("/r/d/b"))).size == 6
        lookup.assert_awaited_once()


@pytest.mark.asyncio
async def test_zero_ttl_walk_rechecks_a_level_after_a_link_is_redirected():
    ram = RAMVFS()
    ram._store.dirs.update({"/left", "/left/d", "/right", "/right/d"})
    ram._store.files["/left/d/a"] = b"a"
    ram._store.files["/right/d/a"] = b"longer"
    with Workspace({"/r": ram}, mode=MountMode.WRITE) as ws:
        files = ws.vfs
        await ws.dispatch("symlink", path_of("/r/link"), target="/r/left")
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        readdir, stat = tree_walk(read_tree, files.readdir, files.stat, False)
        assert await readdir(path_of("/r/link/d")) == ["/r/link/d/a"]
        await ws.dispatch("unlink", path_of("/r/link"))
        await ws.dispatch("symlink", path_of("/r/link"), target="/r/right")
        assert (await stat(path_of("/r/link/d/a"))).size == 6


@pytest.mark.asyncio
@pytest.mark.parametrize("bound", [False, True])
async def test_zero_ttl_walk_drops_a_level_when_its_session_hides_a_child(
    bound,
):
    ram = RAMVFS()
    ram._store.files["/a"] = b"hello"
    with Workspace({"/r": ram}) as ws:
        files = (await ws.session("reader")).vfs if bound else ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        readdir, stat = tree_walk(read_tree, files.readdir, files.stat, False)
        assert await readdir(path_of("/r")) == ["/r/a"]
        await ws.set_session_profile(
            "reader" if bound else ws.default_session_id,
            {"paths": {"hide": ["/r/a"]}},
        )
        with pytest.raises(FileNotFoundError):
            await stat(path_of("/r/a"))
        assert await readdir(path_of("/r")) == []


@pytest.mark.asyncio
async def test_a_hide_still_declines_a_tree_removal(secret_hidden):
    with Workspace({"/ram/": searched()}, mode=MountMode.WRITE) as ws:
        with pytest.raises(WalkDeclinedError):
            await ws.dispatch("rm_r", path_of("/ram/d"))


@pytest.mark.asyncio
async def test_a_scan_guard_counts_only_the_files_the_session_sees(
    secret_hidden,
):
    vfs = searched()
    with Workspace({"/ram/": vfs}) as ws:
        await ws.dispatch("before_full_walk", path_of("/ram/d"))
        assert vfs.counted == [1]


class TreeCountingRAM(RAMVFS):
    """A RAM mount with no walk guard that counts its tree reads."""

    walk_limit = -1

    def __init__(self) -> None:
        super().__init__()
        self.trees = 0

    async def read_tree(self, path):
        self.trees += 1
        return await super().read_tree(path)


@pytest.mark.asyncio
async def test_a_mount_with_no_scan_guard_is_not_counted():
    vfs = TreeCountingRAM()
    vfs._store.dirs.add("/d")
    with Workspace({"/ram/": vfs}) as ws:
        answer, _ = await ws.dispatch("before_full_walk", path_of("/ram/d"))
    assert (answer, vfs.trees) == (None, 0)


class LimitedRAM(RAMVFS):
    """A RAM mount held to a ``walk_limit`` with no guard of its own."""

    walk_limit = 2


class ListedRAM(LimitedRAM):
    """The same mount with no tree read, so a walk is counted by listing
    each directory."""

    read_tree = VFS.read_tree

    def __init__(self) -> None:
        super().__init__()
        self.listed: list[str] = []

    async def readdir(self, path):
        self.listed.append(path.virtual)
        return await super().readdir(path)


class LinedRAM(LimitedRAM):
    """The limited mount handing each file's matching lines over itself."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []

    async def lines_containing(self, path, text, *, ignore_case):
        self.asked.append(path.virtual)
        data = await self.read(path)
        return b"".join(
            line
            for line in data.splitlines(keepends=True)
            if text.encode() in line
        )


def _limited(cls: type[RAMVFS], files: int) -> RAMVFS:
    vfs = cls()
    vfs._store.dirs.update({"/d", "/d/secret"})
    vfs._store.files["/d/secret/b.txt"] = b"b\n"
    for i in range(files - 1):
        vfs._store.files[f"/d/a{i}.txt"] = b"a\n"
    return vfs


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_search_past_the_walk_limit_stops_there(cls):
    with Workspace({"/ram/": _limited(cls, 3)}) as ws:
        out = await ws.shell("grep -r a /ram/d")
        assert (await out.stdout_str(), out.stderr, out.exit_code) == (
            "/ram/d/a0.txt:a\n/ram/d/a1.txt:a\n",
            b"grep: /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            2,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
@pytest.mark.parametrize(
    "line, out, code",
    [
        ("find /ram/d", "/ram/d\n/ram/d/a0.txt\n/ram/d/a1.txt\n", 1),
        ("ls -R /ram/d", "/ram/d:\na0.txt\na1.txt\n", 1),
        (
            "tree /ram/d",
            "/ram/d\n|-- a0.txt\n`-- a1.txt\n\n1 directory, 2 files\n",
            2,
        ),
        (
            "du -a /ram/d",
            "4\t/ram/d/a0.txt\n4\t/ram/d/a1.txt\n12\t/ram/d\n",
            1,
        ),
    ],
)
async def test_a_listing_past_the_walk_limit_stops_there(cls, line, out, code):
    with Workspace({"/ram/": _limited(cls, 3)}) as ws:
        result = await ws.shell(line)
        name = line.split()[0]
        assert (
            await result.stdout_str(),
            result.stderr,
            result.exit_code,
        ) == (
            out,
            name.encode() + b": /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            code,
        )


@pytest.mark.asyncio
async def test_a_listing_across_mounts_stops_at_each_mounts_limit():
    with Workspace(
        {"/a/": _limited(LimitedRAM, 3), "/b/": _limited(LimitedRAM, 3)}
    ) as ws:
        result = await ws.shell("ls -R /a/d /b/d")
        assert (
            await result.stdout_str(),
            result.stderr,
            result.exit_code,
        ) == (
            "/a/d:\na0.txt\na1.txt\n\n/b/d:\na0.txt\na1.txt\n",
            b"ls: /a/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n"
            b"ls: /b/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            1,
        )


GLOB_REFUSED = (
    "/ram/d/*: matches more than 2 files (walk_limit); narrow the path"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, out, err",
    [
        (
            "cat /ram/d/*; echo $?",
            "126\n",
            f"cat: Argument list too long\ncat: {GLOB_REFUSED}\n",
        ),
        (
            "echo /ram/d/*; echo $?",
            "126\n",
            f"echo: Argument list too long\necho: {GLOB_REFUSED}\n",
        ),
        (
            "for f in /ram/d/*; do echo $f; done; echo after",
            "",
            f"bash: line 1: {GLOB_REFUSED}\n",
        ),
        ("cat /ram/d/a*", "a\na\n", ""),
        ("echo /ram/d/*/b.txt", "/ram/d/secret/b.txt\n", ""),
    ],
)
async def test_a_glob_past_the_walk_limit_is_refused(line, out, err):
    with Workspace({"/ram/": _limited(LimitedRAM, 3)}) as ws:
        result = await ws.shell(line)
        assert (await result.stdout_str(), await result.stderr_str()) == (
            out,
            err,
        )


@pytest.mark.asyncio
async def test_a_glob_counts_against_the_profiles_walk_limit():
    with Workspace({"/ram/": _limited(RAMVFS, 3)}) as ws:
        ws.create_session(
            "capped", profile={"command_limits": {"@all": {"walk_limit": 2}}}
        )
        result = await ws.shell("echo /ram/d/*; echo $?", session_id="capped")
        assert (await result.stdout_str(), await result.stderr_str()) == (
            "126\n",
            f"echo: Argument list too long\necho: {GLOB_REFUSED}\n",
        )


@pytest.mark.asyncio
async def test_a_named_file_counts_nothing_against_a_walk():
    vfs = LimitedRAM()
    vfs._store.dirs.add("/d")
    for i in range(2):
        vfs._store.files[f"/d/a{i}.txt"] = b"a\n"
    with Workspace({"/ram/": vfs}) as ws:
        out = await ws.shell("grep -r a /ram/d /ram/d/a0.txt")
        assert (
            await out.stdout_str(),
            await out.stderr_str(),
            out.exit_code,
        ) == ("/ram/d/a0.txt:a\n/ram/d/a1.txt:a\n/ram/d/a0.txt:a\n", "", 0)


@pytest.mark.asyncio
async def test_lines_a_search_hands_over_count_against_the_limit():
    vfs = LinedRAM()
    vfs._store.dirs.add("/d")
    for i in range(4):
        vfs._store.files[f"/d/f{i}.txt"] = b"hello\nother\n"
    with Workspace({"/ram/": vfs}) as ws:
        out = await ws.shell("grep -r hello /ram/d")
        assert (await out.stdout_str(), out.stderr, out.exit_code) == (
            "/ram/d/f0.txt:hello\n/ram/d/f1.txt:hello\n",
            b"grep: /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            2,
        )
    assert vfs.asked == ["/ram/d/f0.txt", "/ram/d/f1.txt"]


def _capped(
    top: RAMVFS, remote: RAMVFS, mode: MountMode = MountMode.READ
) -> dict[str, tuple[RAMVFS, MountMode, dict[str, Limit]]]:
    """``top`` at ``/a`` with no walk cap and ``remote`` under it at
    ``/a/remote`` held to two files."""
    return {
        "/a/": (top, mode, {ALL_COMMANDS: Limit(walk_limit=-1)}),
        "/a/remote/": (remote, mode, {ALL_COMMANDS: Limit(walk_limit=2)}),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("sort", ["path", "modified"])
async def test_a_planned_rg_counts_each_file_against_its_own_mount(sort):
    top, remote = RAMVFS(), RAMVFS()
    top._store.files["/t.txt"] = b"hello\n"
    for i in range(4):
        remote._store.files[f"/r{i}.txt"] = b"hello\n"
    with Workspace(_capped(top, remote)) as ws:
        out = await ws.shell(f"rg --sort {sort} -l hello /a")
        assert (
            sorted((await out.stdout_str()).splitlines()),
            out.stderr,
            out.exit_code,
        ) == (
            ["/a/remote/r0.txt", "/a/remote/r1.txt", "/a/t.txt"],
            b"rg: /a/remote: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            2,
        )


NESTED_REFUSED = (
    "/a/*/*.txt: matches more than 2 files (walk_limit); narrow the path"
)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["cat", "echo"])
async def test_a_glob_counts_each_match_against_its_own_mount(command):
    top, remote = RAMVFS(), RAMVFS()
    top._store.dirs.add("/b")
    top._store.files["/b/t.txt"] = b"t\n"
    for i in range(3):
        remote._store.files[f"/r{i}.txt"] = b"r\n"
    with Workspace(_capped(top, remote)) as ws:
        out = await ws.shell(f"{command} /a/*/*.txt; echo $?")
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "126\n",
            f"{command}: Argument list too long\n"
            f"{command}: {NESTED_REFUSED}\n",
        )


@pytest.mark.asyncio
async def test_a_glob_through_a_link_counts_against_the_target_mount():
    top, remote = RAMVFS(), RAMVFS()
    top._store.dirs.add("/data")
    for i in range(3):
        top._store.files[f"/data/t{i}.txt"] = b"t\n"
    with Workspace(
        _capped(top, remote, MountMode.WRITE), mode=MountMode.WRITE
    ) as ws:
        await ws.shell("ln -s /a/data /a/remote/link")
        out = await ws.shell("echo /a/*/*/*.txt; echo $?")
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "/a/remote/link/t0.txt /a/remote/link/t1.txt"
            " /a/remote/link/t2.txt\n0\n",
            "",
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_rm_r_leaves_the_files_a_nested_mount_covers(cls):
    vfs = cls()
    vfs._store.dirs.update({"/d", "/d/sub"})
    vfs._store.files["/d/x.txt"] = b"x\n"
    for i in range(3):
        vfs._store.files[f"/d/sub/c{i}.txt"] = b"c\n"
    with Workspace(
        {"/ram/": vfs, "/ram/d/sub/": RAMVFS()}, mode=MountMode.WRITE
    ) as ws:
        out = await ws.shell("rm -r /ram/d; echo $?")
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "1\n",
            "rm: skipping '/ram/d/sub', since it's on a different device\n",
        )
    assert sorted(vfs._store.files) == [
        "/d/sub/c0.txt",
        "/d/sub/c1.txt",
        "/d/sub/c2.txt",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_copy_past_the_walk_limit_is_refused(cls):
    with Workspace({"/ram/": _limited(cls, 3)}, mode=MountMode.WRITE) as ws:
        out = await ws.shell("tar -cf /ram/d.tar /ram/d")
        assert (await out.stdout_str(), out.stderr, out.exit_code) == (
            "",
            b"tar: more than 2 files in scope (walk_limit); narrow the path\n",
            1,
        )


@pytest.mark.asyncio
async def test_a_full_walk_follows_the_commands_walk_limit():
    vfs = _limited(RAMVFS, 3)
    limits = {"rm": Limit(walk_limit=2)}
    with Workspace(
        {"/ram/": (vfs, MountMode.WRITE, limits)}, mode=MountMode.WRITE
    ) as ws:
        out = await ws.shell("rm -r /ram/d")
        assert (out.stderr, out.exit_code) == (
            b"rm: more than 2 files in scope (walk_limit); narrow the path\n",
            1,
        )
    assert len(vfs._store.files) == 3


@pytest.mark.asyncio
async def test_a_backend_walk_rule_is_asked_within_the_commands_limit():
    vfs = SearchedRAM()
    vfs._store.dirs.add("/d")
    for i in range(3):
        vfs._store.files[f"/d/a{i}.txt"] = b"a\n"
    limits = {"rm": Limit(walk_limit=2)}
    with Workspace(
        {"/ram/": (vfs, MountMode.WRITE, limits)}, mode=MountMode.WRITE
    ) as ws:
        refused = await ws.shell("rm -r /ram/d")
        assert (refused.stderr, vfs.counted) == (
            b"rm: more than 2 files in scope (walk_limit); narrow the path\n",
            [],
        )
        ran = await ws.shell("rm /ram/d/a0.txt && rm -r /ram/d")
        assert (ran.exit_code, vfs.counted) == (0, [2])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, line, out",
    [
        ("tar", "cd /ram && tar -cf d.tar d; echo $?", "0\n"),
        ("find", "find /ram/d -type f | wc -l", "3\n"),
    ],
)
async def test_a_null_walk_limit_lifts_the_mounts(name, line, out):
    limits = {name: Limit(walk_limit=None)}
    with Workspace(
        {"/ram/": (_limited(LimitedRAM, 3), MountMode.WRITE, limits)},
        mode=MountMode.WRITE,
    ) as ws:
        result = await ws.shell(line)
        assert (await result.stdout_str(), await result.stderr_str()) == (
            out,
            "",
        )


@pytest.mark.asyncio
async def test_a_registered_command_walks_under_its_declared_limit():
    with Workspace({"/ram/": _limited(RAMVFS, 3)}) as ws:
        mount = ws.mount("/ram/")
        find = mount.resolve_command("find")
        mount.register_commands(
            [dataclasses.replace(find, limit=Limit(walk_limit=2))]
        )
        result = await ws.shell("find /ram/d")
        assert (
            await result.stdout_str(),
            result.stderr,
            result.exit_code,
        ) == (
            "/ram/d\n/ram/d/a0.txt\n/ram/d/a1.txt\n",
            b"find: /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            1,
        )


async def _nested_chmod(client, paths, texts, ctx):
    assert ctx.shell is not None
    inner = await ctx.shell("chmod -R 700 /ram/d")
    return inner.stdout, inner


@pytest.mark.asyncio
async def test_a_command_a_registered_one_runs_keeps_none_of_its_limit():
    unbounded = Limit(walk_limit=-1)
    tree = CLI(
        spec=CommandSpec(name="outer"),
        handlers={"": CLIHandler(fn=_nested_chmod, limit=unbounded)},
    )
    with Workspace(
        {"/ram/": _limited(LimitedRAM, 3)}, mode=MountMode.WRITE
    ) as ws:
        ws.mount("/ram/").register_commands([tree])
        result = await ws.shell("outer")
        assert await result.stderr_str() == (
            "chmod: more than 2 files in scope (walk_limit); narrow the path\n"
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_copy_counts_no_file_a_nested_mount_covers(cls):
    vfs = cls()
    vfs._store.dirs.update({"/d", "/d/sub"})
    vfs._store.files["/d/x.txt"] = b"x\n"
    for i in range(3):
        vfs._store.files[f"/d/sub/c{i}.txt"] = b"c\n"
    with Workspace(
        {"/ram/": vfs, "/ram/d/sub/": RAMVFS()}, mode=MountMode.WRITE
    ) as ws:
        out = await ws.shell("tar -cf /ram/d.tar /ram/d; tar -tf /ram/d.tar")
        assert (await out.stdout_str(), out.exit_code) == (
            "ram/d/\nram/d/sub/\nram/d/x.txt\n",
            0,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_walk_within_the_walk_limit_runs(cls):
    with Workspace({"/ram/": _limited(cls, 2)}) as ws:
        out = await ws.shell("grep -rl a /ram/d")
        assert await out.stdout_str() == "/ram/d/a0.txt\n"
        assert out.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_hidden_file_does_not_count_to_the_walk_limit(
    cls, secret_hidden
):
    vfs = _limited(cls, 3)
    with Workspace({"/ram/": vfs}) as ws:
        answer, _ = await ws.dispatch("before_full_walk", path_of("/ram/d"))
    assert answer is None


@pytest.mark.asyncio
async def test_a_listed_count_stops_one_file_past_the_limit():
    vfs = ListedRAM()
    for i in range(6):
        vfs._store.dirs.add(f"/d/s{i}")
        vfs._store.files[f"/d/s{i}/f.txt"] = b"f\n"
    vfs._store.dirs.add("/d")
    with Workspace({"/ram/": vfs}) as ws:
        with pytest.raises(ValueError, match="more than 2 files"):
            await ws.dispatch("before_full_walk", path_of("/ram/d"))
    assert len(vfs.listed) == 4


class CutRAM(RAMVFS):
    """A RAM mount whose listing stops at a walk's ``limit``."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[int | None] = []
        self._store.dirs.add("/d")
        for name in ("a", "b", "sec"):
            self._store.files[f"/d/{name}"] = b""

    async def readdir(self, path, *, options=ReadDirOptions()):
        self.asked.append(options.limit)
        rows = list(await super().readdir(path))
        if options.limit is None or len(rows) < options.limit:
            return rows
        return DirListing(rows[: options.limit], partial=True)


@pytest.mark.asyncio
async def test_a_cut_listing_is_not_kept_as_the_whole_directory():
    vfs = CutRAM()
    with Workspace({"/ram/": vfs}) as ws:
        cut, _ = await ws.dispatch("readdir", path_of("/ram/d"), limit=2)
        whole, _ = await ws.dispatch("readdir", path_of("/ram/d"))
    assert vfs.asked == [2, None]
    assert (len(cut), len(whole)) == (2, 3)


class KeywordRAM(RAMVFS):
    """A RAM mount whose listing names ``options`` beside taking any
    keyword."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[ReadDirOptions] = []
        self._store.dirs.add("/d")

    async def readdir(self, path, *, options=ReadDirOptions(), **kwargs):
        self.asked.append(options)
        return await super().readdir(path)


@pytest.mark.asyncio
async def test_a_listing_taking_any_keyword_is_handed_the_options_it_names():
    vfs = KeywordRAM()
    with Workspace({"/ram/": vfs}) as ws:
        await ws.dispatch("readdir", path_of("/ram/d"), limit=2)
    assert vfs.asked == [ReadDirOptions(limit=2)]


@pytest.mark.asyncio
async def test_direct_readdir_rejects_provider_options():
    vfs = KeywordRAM()
    with Workspace({"/ram": vfs}) as ws:
        with pytest.raises(
            TypeError, match="unexpected keyword argument 'options'"
        ):
            await ws.dispatch(
                "readdir",
                path_of("/ram/d"),
                options=ReadDirOptions(remaining_depth=5),
            )
    assert vfs.asked == []


def _unexpected_read_depth() -> int:
    pytest.fail("raw dispatcher forwarded an internal callback")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,level", [("readdir", {}), ("read_tree", {"level": True})]
)
async def test_raw_directory_dispatch_cannot_request_deeper_provider_work(
    name, level
):
    vfs = KeywordRAM()
    path = path_of("/ram/d")
    with Workspace({"/ram": Mount(vfs, index=IndexConfig(ttl=600))}) as ws:
        await ws.dispatch(
            name,
            path,
            limit=2,
            _directory_read_depth={"path": path, "depth": 5},
            _read_depth=_unexpected_read_depth,
            **level,
        )
    assert vfs.asked == [ReadDirOptions(limit=2)]


@pytest.mark.asyncio
async def test_a_bare_kwargs_listing_does_not_opt_in_to_options():
    class Bare(RAMVFS):
        async def readdir(self, path, **kwargs):
            assert set(kwargs) == {"index"}
            return await super().readdir(path)

    vfs = Bare()
    vfs._store.dirs.update({"/d", "/d/sub"})
    with Workspace({"/ram": vfs}) as ws:
        output = await ws.shell("find /ram/d -maxdepth 2")
    assert output.stdout == b"/ram/d\n/ram/d/sub\n"


@pytest.mark.asyncio
async def test_a_hide_below_a_listing_drops_the_walks_limit():
    # The hide filters the listing after the backend answers, so a cut
    # one could leave nothing visible and still read as complete.
    vfs = CutRAM()
    with Workspace({"/ram/": vfs}) as ws:
        sess = ws.create_session(
            "veiled", profile={"paths": {"hide": ["/ram/d/sec"]}}
        )
        token = set_current_session(sess)
        try:
            listed, _ = await ws.dispatch(
                "readdir", path_of("/ram/d"), limit=2
            )
        finally:
            reset_caller(token)
    assert vfs.asked == [None]
    assert listed == ["/ram/d/a", "/ram/d/b"]


class StreamWritingRAM(RAMVFS):
    def __init__(self):
        super().__init__()
        self.streamed = []
        self.chunk_sizes = []
        self.fail = False
        self.caches_reads = True

    async def write(self, path, data, *, atomic=False):
        if isinstance(data, bytes):
            return await super().write(path, data)
        self.streamed.append(("write", path.virtual))
        content = []
        async for chunk in data:
            self.chunk_sizes.append(len(chunk))
            if self.fail:
                await super().write(path, chunk)
                raise OSError("write failed after a prefix")
            content.append(chunk)
        await super().write(path, b"".join(content))

    async def append(self, path, data):
        if isinstance(data, bytes):
            return await super().append(path, data)
        self.streamed.append(("append", path.virtual))
        content = []
        async for chunk in data:
            self.chunk_sizes.append(len(chunk))
            content.append(chunk)
        await super().append(path, b"".join(content))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,target,expected",
    [
        ("cat /src/f > /dst/out", "/dst/out", b"a\nb\nc"),
        ("cat /src/f >> /dst/out", "/dst/out", b"a\nb\nc"),
        ("cat /src/f | tee /dst/out", "/dst/out", b"a\nb\nc"),
        ("cp /src/f /dst/out", "/dst/out", b"a\nb\nc"),
        ("split -l 2 /src/f /dst/part", "/dst/partab", b"c"),
        ("sed -n 'w /dst/out' /src/f", "/dst/out", b"a\nb\nc"),
        ("""awk '{ print > "/dst/out" }' /src/f""", "/dst/out", b"a\nb\nc\n"),
        ("sort -o /dst/out /src/f", "/dst/out", b"a\nb\nc\n"),
        ("xxd -p /src/f /dst/out", "/dst/out", b"610a620a63\n"),
        ("sed -i s/a/A/ /dst/edit", "/dst/edit", b"A\nb\nc"),
    ],
)
async def test_named_outputs_reach_native_stream_writers(
    line, target, expected
):
    destination = StreamWritingRAM()
    ws = Workspace(
        {"/src": RAMVFS(), "/dst": destination}, mode=MountMode.WRITE
    )
    try:
        await ws.vfs.write("/src/f", b"a\nb\nc")
        await ws.vfs.write("/dst/edit", b"a\nb\nc")
        result = await asyncio.wait_for(ws.shell(line), 5)
        await result.materialize_stdout()
        assert result.exit_code == 0, await result.stderr_str()
        assert any(path == target for _, path in destination.streamed)
        assert await ws.vfs.read(target) == expected
        assert max(destination.chunk_sizes) <= 16384
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("store", [RAMVFS, _RewrittenRAM])
async def test_a_streamed_pwrite_lets_its_name_go_while_its_source_waits(
    store,
):
    ws = Workspace({"/d/": store()}, mode=MountMode.WRITE)
    await ws.vfs.write("/d/f", b"0123456789")

    async def source():
        yield b"AB"
        await ws.vfs.append("/d/f", b"tail")
        yield b"CD"

    await asyncio.wait_for(ws.vfs.pwrite("/d/f", source(), 2), 5)
    assert await ws.vfs.read("/d/f") == b"01ABCD6789tail"


@pytest.mark.asyncio
async def test_failed_streamed_write_invalidates_old_content_and_closes_input():
    destination = StreamWritingRAM()
    ws = Workspace({"/dst": destination}, mode=MountMode.WRITE)
    closed = []
    try:
        await ws.vfs.write("/dst/f", b"old")
        assert await ws.vfs.read("/dst/f") == b"old"
        destination.fail = True

        async def source():
            try:
                yield b"new"
                yield b"tail"
            finally:
                closed.append(True)

        with pytest.raises(OSError, match="write failed"):
            await ws.vfs.write("/dst/f", source())
        assert closed == [True]
        assert not await ws.cache.exists("/dst/f")
        assert await ws.vfs.read("/dst/f") == b"new"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("budget,kept", [(None, b"new"), (2, None)])
async def test_a_streamed_write_keeps_what_fits_the_drain_budget(
    budget, kept, monkeypatch
):
    destination = StreamWritingRAM()
    ws = Workspace(
        {"/dst": destination}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    ws.cache.max_drain_bytes = budget
    tokens = []
    original = destination.write

    async def write(path, data, *, atomic=False):
        if isinstance(data, bytes):
            return await original(path, data)
        tokens.append((await ws.cache.fingerprints([path.virtual]))[0])
        assert not await ws.cache.exists(path.virtual)
        await original(path, data, atomic=atomic)
        record("write", path.virtual, "ram", 3, start_op(), fingerprint="v2")

    monkeypatch.setattr(destination, "write", write)
    try:
        await ws.vfs.write("/dst/f", b"old")
        await ws.cache.set("/dst/f", b"old", fingerprint="v1")
        await ws.vfs.write("/dst/f", yield_bytes(b"new"))
        assert tokens == ["v1"]
        assert await ws.cache.get("/dst/f") == kept
        assert (await ws.cache.fingerprints(["/dst/f"]))[0] == "v2"
    finally:
        await ws.close()


class UnreadWriteSource:
    def __init__(self):
        self.closed = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        raise AssertionError("a refused write pulled its input")

    async def aclose(self):
        self.closed = True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,session_id,error",
    [
        (MountMode.READ, None, PermissionError),
        (MountMode.WRITE, "missing", KeyError),
    ],
)
async def test_refused_write_closes_input_without_pulling_it(
    mode, session_id, error
):
    ws = Workspace({"/dst": RAMVFS()}, mode=mode)
    source = UnreadWriteSource()
    try:
        with pytest.raises(error):
            await ws.vfs.write("/dst/f", source, session_id=session_id)
        assert source.closed
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_streamed_writes_record_the_bytes_they_sent():
    ws = Workspace({"/dst": StreamWritingRAM()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/dst/f", yield_bytes(b"new"))
        await ws.vfs.append("/dst/f", yield_bytes(b"tail"))
        assert [
            (r.op, r.bytes)
            for r in ws.vfs.records
            if r.op in ("write", "append")
        ] == [("write", 3), ("append", 4)]
    finally:
        await ws.close()


class QuietSource:
    def __init__(self):
        self.asked = asyncio.Event()
        self.done = asyncio.Event()

    def __aiter__(self):
        return self

    async def __anext__(self):
        self.asked.set()
        await self.done.wait()
        raise StopAsyncIteration


@pytest.mark.asyncio
async def test_an_empty_streamed_append_keeps_no_copy_from_before_it_waited():
    ws = Workspace({"/dst": StreamWritingRAM()}, mode=MountMode.WRITE)
    source = QuietSource()
    try:
        await ws.vfs.write("/dst/f", b"old")
        await ws.cache.set("/dst/f", b"old", fingerprint="v1")
        quiet = asyncio.create_task(ws.vfs.append("/dst/f", source))
        await source.asked.wait()
        await ws.vfs.append("/dst/f", b"new")
        source.done.set()
        await quiet
        assert await ws.cache.get("/dst/f") != b"old"
        assert await ws.vfs.read("/dst/f") == b"oldnew"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("head -n 3 /dst/f >> /dst/f", {"/dst/f": b"a\nb\nca\nb\nc"}),
        (
            "sed -n -e 'w /dst/a' -e 'w /dst/b' /dst/f",
            {"/dst/a": b"a\nb\nc", "/dst/b": b"a\nb\nc"},
        ),
    ],
)
async def test_streamed_writes_never_reread_or_reopen_their_output(
    line, expected
):
    destination = StreamWritingRAM()
    ws = Workspace({"/dst": destination}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/dst/f", b"a\nb\nc")
        result = await asyncio.wait_for(ws.shell(line), 5)
        assert result.exit_code == 0, await result.stderr_str()
        for path, data in expected.items():
            assert await ws.vfs.read(path) == data
        streamed = [path for _, path in destination.streamed]
        assert "/dst/f" not in streamed
        assert all(streamed.count(path) <= 1 for path in expected)
    finally:
        await ws.close()


class _SealedReads(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if not ctx.write and ctx.path.virtual == "/data/secret":
            return Deny("sealed")
        return None


@pytest.mark.asyncio
async def test_a_hide_answers_before_any_policy_and_leaves_no_record():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[_SealedReads()]
    )
    try:
        await ws.shell("echo s > /data/secret")
        ws.create_session(
            "veiled", profile={"paths": {"hide": ["/data/secret"]}}
        )
        with pytest.raises(FileNotFoundError) as hidden:
            await ws.vfs.read("/data/secret", session_id="veiled")
        assert getattr(hidden.value, "decision", None) is None
        with pytest.raises(PermissionError) as denied:
            await ws.vfs.read("/data/secret")
        decision = getattr(denied.value, "decision", None)
        assert decision is not None and decision.reason == "sealed"
    finally:
        await ws.close()


class _Listening(Policy):
    def __init__(self) -> None:
        self.asked: list[str] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.asked.append(ctx.path.virtual)
        return None


@pytest.mark.asyncio
async def test_a_probe_of_a_hidden_path_answers_as_absent_before_any_policy():
    # A probe reads on the caller's behalf: a path the caller cannot see
    # is absent to it, as the walk answers, and neither a policy nor the
    # backend hears of it.
    listening = _Listening()
    dispatcher, _ = _dispatcher(Policies([listening]))
    dispatcher._namespace.symlink_targets = MagicMock(return_value={})
    mount = dispatcher._namespace.try_mount_for.return_value
    mount.answers_at = MagicMock(return_value=True)
    caller = Caller(
        session=SessionState(
            session_id="agent",
            visibility=Visibility(paths=HiddenPaths(paths=("/data/hid",))),
        )
    )
    with pytest.raises(FileNotFoundError):
        await dispatcher._probe_read(
            "stat", mount, path_of("/data/hid/x"), caller
        )
    assert listening.asked == []
    mount.call.assert_not_called()


class _RetainedReadPolicy(Policy):
    def __init__(self) -> None:
        self.stage = ""
        self.seen: list[tuple[str, bytes | None]] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.call.name == "read":
            self.seen.append(("pre", None))
            if self.stage == "pre":
                return Deny("pre sealed")
        return None

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if ctx.call.name == "read":
            assert isinstance(ctx.result, bytes)
            self.seen.append(("post", ctx.result))
            if self.stage == "post":
                return Deny("post sealed")
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/data/file", "/unmounted"])
async def test_retained_read_runs_current_pre_and_post_policy_without_fetch(
    path, monkeypatch
):
    policy = _RetainedReadPolicy()
    ws = Workspace({"/data": RAMVFS()}, policies=[policy])
    call = AsyncMock(side_effect=AssertionError("unexpected backend call"))
    monkeypatch.setattr(MountEntry, "call", call)
    try:
        for stage in ("pre", "post", ""):
            policy.stage = stage
            policy.seen.clear()
            if stage:
                with pytest.raises(PolicyDenied) as failure:
                    await ws.vfs.dispatch(
                        "read", path_of(path), retained=b"secret"
                    )
                assert failure.value.errno == errno.EACCES
            else:
                result, _ = await ws.vfs.dispatch(
                    "read", path_of(path), retained=b"secret"
                )
                assert result == b"secret"
            expected = [("pre", None)]
            if stage != "pre":
                expected.append(("post", b"secret"))
            assert policy.seen == expected
        call.assert_not_awaited()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_retained_read_is_refused_before_policy_and_restored(
    monkeypatch,
):
    policy = _RetainedReadPolicy()
    ws = Workspace({"/data": RAMVFS()}, policies=[policy])
    session = ws.create_session(
        "reader", profile={"paths": {"hide": ["/data/f"]}}
    )
    call = AsyncMock(side_effect=AssertionError("unexpected backend call"))
    monkeypatch.setattr(MountEntry, "call", call)
    token = set_current_session(session)
    try:
        with pytest.raises(FileNotFoundError):
            await ws.vfs.dispatch(
                "read", path_of("/data/f"), retained=b"secret"
            )
        assert policy.seen == []
        await ws.set_session_profile("reader", {})
        result, _ = await ws.vfs.dispatch(
            "read", path_of("/data/f"), retained=b"secret"
        )
        assert result == b"secret"
        assert ws.vfs.records == []
        call.assert_not_awaited()
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "op,data", [("read", None), ("read", "secret"), ("write", b"secret")]
)
async def test_retained_is_an_internal_bytes_read_argument(op, data):
    ws = Workspace({"/": RAMVFS()})
    try:
        with pytest.raises(TypeError, match="retained is only valid"):
            await ws.vfs.dispatch(op, path_of("/file"), retained=data)
    finally:
        await ws.close()


class _CopyReadPolicy(Policy):
    def __init__(self) -> None:
        self.sealed = True

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if (
            self.sealed
            and ctx.call.name == "read"
            and ctx.path.virtual == "/data/secret"
        ):
            return Deny("sensitive source")
        return None


class _NativeCopyRAM(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.native_copies = 0

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        self.native_copies += 1
        await super().copy(src, dst)

    async def copy_from(
        self, source: VFS, src: PathSpec, dst: PathSpec
    ) -> None:
        self.native_copies += 1
        raise OSError(errno.EXDEV, "no store-to-store copy", dst.virtual)


@pytest.mark.asyncio
@pytest.mark.parametrize("cross_mount", [False, True])
async def test_native_copy_meets_source_post_read_policy_before_writing(
    cross_mount,
):
    policy = _CopyReadPolicy()
    source, other = _NativeCopyRAM(), _NativeCopyRAM()
    ws = Workspace(
        {"/data/": source, "/other/": other},
        mode=MountMode.WRITE,
        policies=[policy],
    )
    destination = "/other/copied" if cross_mount else "/data/copied"
    try:
        await ws.vfs.write("/data/secret", b"secret")
        refused = await ws.shell(f"cp /data/secret {destination}")
        assert refused.exit_code == 1
        assert b"Permission denied" in refused.stderr
        with pytest.raises(FileNotFoundError):
            await ws.vfs.stat(destination)
        assert source.native_copies == other.native_copies == 0
        policy.sealed = False
        restored = await ws.shell(f"cp /data/secret {destination}")
        assert restored.exit_code == 0
        assert await ws.vfs.read(destination) == b"secret"
        # A post_vfs hook judges the bytes, so they move through a read
        # and a write: the bytes it judged are the bytes that landed.
        assert source.native_copies == other.native_copies == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("refused", [False, True])
async def test_a_copy_is_admitted_as_a_read_of_its_source(refused):
    # A pre_vfs hook needs no bytes: the source is judged as a read and
    # the backend's own copy runs, so a document stays a document.
    vfs = _NativeCopyRAM()
    policies = [_RefusesReads()] if refused else [_SeesCalls()]
    with Workspace({"/data/": vfs}, mode=MountMode.WRITE) as ws:
        await ws.vfs.write("/data/a", b"a")
        for policy in policies:
            ws.policies.add(policy)
        ran = await ws.shell("cp /data/a /data/b")
        assert ran.exit_code == (1 if refused else 0)
    assert vfs.native_copies == (0 if refused else 1)


class _SeesResults(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        return None

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_copy_from_a_pipe_keeps_its_bytes_under_file_hooks():
    with Workspace(
        {"/ram/": RAMVFS()}, mode=MountMode.WRITE, policies=[_SeesResults()]
    ) as ws:
        ran = await ws.shell("cp <(printf x) /ram/out")
        assert ran.exit_code == 0
        assert await ws.vfs.read("/ram/out") == b"x"


class _NoopReads(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_bounded_read_of_a_live_pipe_leaves_the_rest_under_post_vfs():
    # A pipe's bytes come from the line's own writer; collecting them for
    # a post_vfs policy would take what the next reader is owed.
    with Workspace({"/ram/": RAMVFS()}, policies=[_NoopReads()]) as ws:
        result = await ws.shell(
            'f() { head -c 1 "$1"; echo; cat "$1"; }; '
            "f <(printf a; sleep 1; printf rest)"
        )
    assert result.stdout == b"a\nrest"


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/data/file", "/unmounted"])
async def test_retained_stat_runs_current_policy_without_backend(
    path, monkeypatch
):
    stage = ""
    seen = []
    row = FileStat(
        name="file", type=FileType.FILE, size=None, extra={"tag": "kept"}
    )

    class RetainedStatPolicy(Policy):
        async def pre_vfs(self, ctx):
            if ctx.call.name == "stat":
                seen.append("pre")
                if stage == "pre":
                    return Deny("stat sealed")
            return None

        async def post_vfs(self, ctx):
            if ctx.call.name == "stat":
                seen.append("post")
                assert ctx.result == row
                if stage == "post":
                    return Deny("stat result sealed")
            return None

    ws = Workspace({"/data": RAMVFS()}, policies=[RetainedStatPolicy()])
    call = AsyncMock(
        side_effect=AssertionError("retained stat reached backend")
    )
    monkeypatch.setattr(MountEntry, "call", call)
    session = ws.create_session("reader")
    token = set_current_session(session)
    try:
        for stage in ("pre", "post", ""):
            seen.clear()
            if stage:
                with pytest.raises(PolicyDenied):
                    await ws.vfs.dispatch("stat", path_of(path), retained=row)
            else:
                result, _ = await ws.vfs.dispatch(
                    "stat", path_of(path), retained=row
                )
                assert result == row
            assert seen == (["pre"] if stage == "pre" else ["pre", "post"])
        await ws.set_session_profile("reader", {"paths": {"hide": [path]}})
        seen.clear()
        with pytest.raises(FileNotFoundError):
            await ws.vfs.dispatch("stat", path_of(path), retained=row)
        assert seen == []
        await ws.set_session_profile("reader", {})
        assert (await ws.vfs.dispatch("stat", path_of(path), retained=row))[
            0
        ] == row
        call.assert_not_awaited()
    finally:
        reset_caller(token)
        await ws.close()


class _CountedRemoval(RAMVFS):
    """A RAM mount that counts its one-call tree removals and the file
    removals a walk makes instead."""

    def __init__(self) -> None:
        super().__init__()
        self.removals = 0
        self.unlinks = 0

    async def rm_r(self, path: PathSpec) -> Any:
        self.removals += 1
        return await super().rm_r(path)

    async def unlink(self, path: PathSpec) -> None:
        self.unlinks += 1
        await super().unlink(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sealed,removals", [("/other/sealed", 1), ("/d/t/a/f", 0)]
)
async def test_a_lines_tree_removal_declines_only_for_a_rule_below_it(
    sealed, removals
):
    # The line's gate answers for the profile's rules, scoped to the
    # paths a walk reaches: a rule over another mount declines nothing.
    vfs = _CountedRemoval()
    mounts = {"/d/": vfs, "/other/": RAMVFS()}
    with Workspace(mounts, mode=MountMode.WRITE) as ws:
        ws.create_session(
            "agent",
            profile={
                "commands": {
                    "*": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": [sealed],
                    }
                }
            },
        )
        await ws.shell("mkdir -p /d/t/a && echo hi > /d/t/a/f")
        await ws.shell("rm -r /d/t", session_id="agent")
    assert vfs.removals == removals


@pytest.mark.asyncio
async def test_an_approved_ask_keeps_the_one_call_tree_removal():
    # The nod the gate took for the line answers for every entry below
    # it, so no entry is left to judge and the backend removes the tree
    # in one call; the nod is spent, so the next line asks again.
    asked: list[str] = []

    async def allows_once(record: Decision) -> Decision:
        asked.append(record.id)
        return replace(record, outcome=Outcome.ALLOW, scope=Scope.ONCE)

    vfs = _CountedRemoval()
    with Workspace(
        {"/d/": vfs}, mode=MountMode.WRITE, on_ask=allows_once
    ) as ws:
        ws.create_session(
            "agent",
            profile={
                "commands": {
                    "rm": {
                        "decision": "ask",
                        "reason": "confirm",
                        "paths": ["/d/t/*"],
                    }
                }
            },
        )
        for run in (1, 2):
            await ws.shell(
                "mkdir -p /d/t/a /d/t/b && echo 1 > /d/t/a/f"
                " && echo 2 > /d/t/b/g"
            )
            io = await ws.shell("rm -rf /d/t", session_id="agent")
            assert io.exit_code == 0
            assert len(asked) == run
            assert (vfs.removals, vfs.unlinks) == (run, 0)
            listed = await ws.shell("ls /d")
            assert await listed.materialize_stdout() == b""


class _SeesCalls(Policy):
    """A pre_vfs policy that admits every call and remembers its name."""

    def __init__(self) -> None:
        self.seen: list[str] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.seen.append(ctx.call.name)
        return None


@pytest.mark.asyncio
async def test_a_pre_vfs_policy_judges_a_shortcut_without_a_whole_read():
    # pre_vfs judges the shortcut as the read it stands in for; only a
    # post_vfs policy, which judges bytes a count or a checksum does not
    # carry, sends it to a whole read.
    vfs = _StandInRAM()
    vfs._store.dirs.add("/")
    vfs._store.files["/cold"] = b"a\n"
    policy = _SeesCalls()
    ws = Workspace({"/m": vfs}, policies=[policy])
    try:
        answer, _ = await ws.vfs.dispatch(
            "first_lines", PathSpec.from_str_path("/m/cold"), n=1
        )
        assert answer == b"stand-in\n"
        assert vfs.asked == ["first_lines"]
        assert "read" in policy.seen and "first_lines" not in policy.seen
    finally:
        await ws.close()


class _RefusesReads(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        return Deny("no reads") if ctx.call.name == "read" else None


@pytest.mark.asyncio
async def test_a_policy_refusing_reads_refuses_their_shortcuts():
    vfs = _StandInRAM()
    vfs._store.dirs.add("/")
    vfs._store.files["/cold"] = b"a\n"
    ws = Workspace({"/m": vfs}, policies=[_RefusesReads()])
    try:
        for name, kwargs in (("first_lines", {"n": 1}), ("line_count", {})):
            with pytest.raises(PermissionError):
                await ws.vfs.dispatch(
                    name, PathSpec.from_str_path("/m/cold"), **kwargs
                )
        assert vfs.asked == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_direct_mount_api_reads_keep_two_workspace_contexts_apart():
    seen = []
    reply = b"xx"

    async def answer(request):
        return web.Response(body=reply)

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        url = str(server.make_url("/"))

        class ReplyRAM(RAMVFS):
            async def read(self, path, offset=0, size=None):
                await asyncio.sleep(0)
                seen.append((body_limit(), memory_room()))
                return await api_request(
                    "GET", url, error_of=status_error, read="bytes"
                )

        small = Workspace(
            {"/body": ReplyRAM()}, max_memory=1048576, max_body_bytes=2097152
        )
        large = Workspace(
            {"/body": ReplyRAM()}, max_memory=4194304, max_body_bytes=8388608
        )
        try:
            await asyncio.gather(
                small.vfs.read("/body/file"), large.vfs.read("/body/file")
            )
            assert sorted(seen) == [(2097152, 1048576), (8388608, 4194304)]
        finally:
            await small.close()
            await large.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "memory", "failure"),
    [(1024, 8192, ResponseTooLargeError), (4096, 1024, MemoryExhausted)],
)
async def test_deferred_mount_reads_retain_body_and_memory(
    body, memory, failure
):
    seen = []
    reply = b"x" * 2048

    async def answer(request):
        return web.Response(body=reply)

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        url = str(server.make_url("/"))

        class ReplyTape(Tape):
            caches_reads = False

            async def read(self, path, offset=0, size=None):
                try:
                    yield b"x"
                    seen.append(("page", body_limit(), memory_room()))
                    yield await api_request(
                        "GET", url, error_of=status_error, read="bytes"
                    )
                finally:
                    seen.append(("close", body_limit(), memory_room()))

        ws = Workspace(
            {"/body": ReplyTape()}, max_body_bytes=body, max_memory=memory
        )
        try:
            result = await ws.vfs.read("/body/a.txt", stream=True)
            with pytest.raises(failure):
                async for _ in result:
                    pass
            assert seen == [("page", body, memory), ("close", body, memory)]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_write_is_waited_out_by_every_machine_but_the_one_serving_it():
    clock = ManualClock()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        clock.advance(1)
        changes = ws.registry.changes
        token = SERVED_BY.set("box")
        try:
            await ws.vfs.write("/data/a", b"x")
        finally:
            SERVED_BY.reset(token)
        await ws.vfs.read("/data/a")
        await changes.wait_out({"/data": 0.0}, "box")
        assert clock.monotonic() == 1.0
        await changes.wait_out({"/data": 0.0}, "gpu")
        assert clock.monotonic() == 2.0
        await ws.vfs.write("/data/b", b"y")
        await changes.wait_out({"/data": 0.0}, "box")
        assert clock.monotonic() == 3.0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_through_a_link_is_waited_out_where_it_lands():
    clock = ManualClock()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        assert (await ws.shell("ln -s /data/f /alias")).exit_code == 0
        clock.advance(1)
        await ws.vfs.write("/alias", b"x")
        await ws.registry.changes.wait_out({"/data": 0.0}, "box")
        assert clock.monotonic() == 2.0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mount_point_is_one_folder_of_the_directory_it_sits_in():
    outer = RAMVFS()
    outer.load_state({"files": {}, "dirs": ["/", "/held", "/s"]})
    ws = Workspace(
        {
            "/d": outer,
            "/d/m": RAMVFS(),
            "/d/held": RAMVFS(),
            "/d/x/y": RAMVFS(),
        },
        mode=MountMode.WRITE,
    )
    try:
        result = await ws.shell(
            "stat -c '%h %n' /d /d/x /d/m;"
            " find /d -maxdepth 1 -type d -printf '%n %p\\n'"
        )
        assert await result.stdout_str() == (
            "6 /d\n3 /d/x\n2 /d/m\n6 /d\n2 /d/held\n2 /d/m\n2 /d/s\n3 /d/x\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_link_made_removed_or_renamed_moves_its_folders_time():
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    old = "touch -d '2000-01-01 00:00:00' /d/f; "
    year = "stat -c '%y' /d/f | cut -c1-4"
    try:
        await ws.shell("mkdir /d/f")
        out = []
        for change in (
            "ln -s /x /d/f/l",
            "rm /d/f/l",
            "ln -s /x /d/f/m && touch -d '2000-01-01 00:00:00' /d/f"
            " && mv /d/f/m /d/f/n",
        ):
            result = await ws.shell(f"{old}{change} && {year}")
            out.append(await result.stdout_str())
        assert len(out) == 3 and all(out)
        assert "2000\n" not in out
    finally:
        await ws.close()
