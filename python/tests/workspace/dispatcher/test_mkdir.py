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

import pytest

from mirage.errors.fs import erofs
from mirage.policy import Action, Deny, Policy, VfsContext, VfsResultContext
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


class RefuseMkdirReadOnly(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.call.name == "mkdir":
            return Deny("no dirs", error=erofs(ctx.path.virtual))
        return None


class SeenMkdirs(Policy):
    def __init__(self) -> None:
        self.done: list[str] = []

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if ctx.call.name == "mkdir":
            self.done.append(ctx.path.virtual)
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "parents", "errno_"),
    [
        ("/ro/d", False, errno.EEXIST),
        ("/ro/d", True, None),
        ("/ro/f", False, errno.EEXIST),
        ("/ro/f/x", False, errno.ENOTDIR),
        ("/ro/gone/x", False, errno.ENOENT),
        ("/ro/gone/x", True, errno.EROFS),
        ("/ro/new", False, errno.EROFS),
    ],
)
async def test_a_read_only_mkdir_answers_what_its_name_holds(
    path, parents, errno_
):
    # mkdir(2) on a read-only filesystem refuses only a create it would
    # really make: a taken name is EEXIST, a file in the chain ENOTDIR,
    # and `mkdir -p` of a directory already there succeeds.
    ram = RAMVFS()
    ram._store.files["/f"] = b"x"
    ram._store.dirs.add("/d")
    with Workspace({"/ro": (ram, MountMode.READ)}) as ws:
        spec = PathSpec.from_str_path(path)
        if errno_ is None:
            await ws.dispatch("mkdir", spec, parents=parents)
            return
        with pytest.raises(OSError) as exc:
            await ws.dispatch("mkdir", spec, parents=parents)
        assert exc.value.errno == errno_


@pytest.mark.asyncio
async def test_a_policy_refusal_stands_on_a_read_only_mkdir():
    # The lookup answers for the mount's mode, never for a policy: a
    # policy's own read-only refusal stands where the directory exists.
    ram = RAMVFS()
    ram._store.dirs.add("/d")
    with Workspace(
        {"/ro": (ram, MountMode.READ)}, policies=[RefuseMkdirReadOnly()]
    ) as ws:
        with pytest.raises(OSError) as exc:
            await ws.dispatch(
                "mkdir", PathSpec.from_str_path("/ro/d"), parents=True
            )
    assert exc.value.errno == errno.EROFS


@pytest.mark.asyncio
async def test_a_read_only_mkdir_the_lookup_answers_completes():
    # `mkdir -p` of a directory already there succeeds, through post_vfs
    # like any op that succeeds.
    seen = SeenMkdirs()
    ram = RAMVFS()
    ram._store.dirs.add("/d")
    with Workspace({"/ro": (ram, MountMode.READ)}, policies=[seen]) as ws:
        await ws.dispatch(
            "mkdir", PathSpec.from_str_path("/ro/d"), parents=True
        )
    assert seen.done == ["/ro/d"]
