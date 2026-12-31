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
from dataclasses import replace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from mirage.cache.index import IndexConfig
from mirage.context import (
    reset_caller,
    set_current_session,
)
from mirage.errors.types import ReadOnlyError, WalkDeclinedError
from mirage.policy import (
    Action,
    Decision,
    Deny,
    Outcome,
    Policy,
    Scope,
    VfsContext,
    VfsResultContext,
)
from mirage.types import (
    MountMode,
    PathSpec,
)
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.constants import POLICY_WRITE_OPS
from mirage.workspace.mount.spec import Mount
from tests.fixtures.dispatched import StandInRAM
from tests.fixtures.dispatched_ops import (
    path_of,
    ruled,
    searched,
    tree,
)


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


@pytest.mark.asyncio
async def test_a_hide_still_declines_a_tree_removal(secret_hidden):
    with Workspace({"/ram/": searched()}, mode=MountMode.WRITE) as ws:
        with pytest.raises(WalkDeclinedError):
            await ws.dispatch("rm_r", path_of("/ram/d"))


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
    vfs = StandInRAM()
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
    vfs = StandInRAM()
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
