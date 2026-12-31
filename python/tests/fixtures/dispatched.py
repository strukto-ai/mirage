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
from collections.abc import AsyncIterator
from unittest.mock import AsyncMock, MagicMock

from mirage.cache.index import NULL_INDEX, IndexCacheStore
from mirage.policy import (
    Action,
    Deny,
    Policies,
    Policy,
    VfsContext,
)
from mirage.rs.namespace import Namespace
from mirage.types import (
    FileStat,
    FileType,
    PathSpec,
)
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace.dispatcher.dispatcher import Dispatcher


class DenyWrites(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.write:
            return Deny("no writes\n")
        return None


def mocked_dispatcher(policies: Policies) -> tuple[Dispatcher, MagicMock]:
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
    dispatcher._cached._reconciler = reconciler
    return dispatcher, cache


def structure_only(dispatcher) -> None:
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


class StandInRAM(RAMVFS):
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


TAPE = PathSpec.from_str_path("/tape/a.txt")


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
