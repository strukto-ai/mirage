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

from unittest.mock import AsyncMock, MagicMock

import pytest

from mirage.errors import FsCondition, posix_errno
from mirage.policy import (
    Policies,
    PolicyDenied,
)
from mirage.types import (
    FileStat,
    FileType,
    MountMode,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.dispatched import DenyWrites, mocked_dispatcher
from tests.fixtures.dispatched_ops import (
    path_of,
)


@pytest.mark.asyncio
async def test_setattr_classifies_as_a_write():
    # touch on an existing file mutates via setattr, which is absent
    # from the dispatcher's own invalidation set; the policy write
    # classification must still cover it.
    policies = Policies()
    policies.add(DenyWrites())
    dispatcher, _ = mocked_dispatcher(policies)
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("setattr", path_of("/data/a.txt"))
    result, _ = await dispatcher.dispatch("stat", path_of("/data/a.txt"))
    assert result == b"cold"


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
    dispatcher, _ = mocked_dispatcher(Policies())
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
    dispatcher, _ = mocked_dispatcher(policies)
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
