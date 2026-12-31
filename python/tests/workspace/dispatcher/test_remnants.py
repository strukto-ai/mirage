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
from unittest.mock import AsyncMock, MagicMock

import pytest

from mirage.context import (
    reset_caller,
    set_current_session,
)
from mirage.policy import (
    Action,
    Deny,
    Policy,
    VfsContext,
    VfsResultContext,
)
from mirage.types import (
    MountMode,
    PathSpec,
    VfsCall,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.remnants import MountChannel
from mirage.workspace.dispatcher.settle import WriteSettler
from mirage.workspace.mount.mount import MountEntry
from tests.fixtures.dispatched_ops import (
    path_of,
)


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
    channel = MountChannel(mount, boundary, invalidate, None)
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
    real = WriteSettler.changed

    async def spy(self, mount, path, kind, *args, **kwargs):
        recorded.append(path.virtual)
        await real(self, mount, path, kind, *args, **kwargs)

    monkeypatch.setattr(WriteSettler, "changed", spy)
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
