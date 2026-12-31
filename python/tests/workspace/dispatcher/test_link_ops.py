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
from mirage.errors.types import ReadOnlyError
from mirage.policy import (
    Policies,
    PolicyDenied,
)
from mirage.types import (
    FileType,
    MountMode,
    PathSpec,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.dispatched import DenyWrites, mocked_dispatcher
from tests.fixtures.dispatched_ops import (
    path_of,
)


@pytest.mark.asyncio
async def test_symlink_classifies_as_a_write():
    # A symlink create is a name-plane write the dispatcher itself answers;
    # the policy write classification must cover it like any mutation.
    policies = Policies()
    policies.add(DenyWrites())
    dispatcher, _ = mocked_dispatcher(policies)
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
    dispatcher, _ = mocked_dispatcher(Policies())
    ns = dispatcher._namespace
    ns.registry.mounts = MagicMock(
        return_value=[ns.try_mount_for.return_value]
    )
    ns.readlink = MagicMock(return_value="x.txt")
    result, _ = await dispatcher.dispatch("readlink", path_of("/data/lk"))
    assert result == "x.txt"
    ns.follow.assert_not_called()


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
