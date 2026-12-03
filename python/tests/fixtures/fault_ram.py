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

from collections.abc import AsyncIterator, Awaitable, Iterable
from typing import Any

from mirage.errors.fs import fs_error
from mirage.errors.types import FsCondition
from mirage.io.types import ByteSource
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.key_prefix import mounted_path
from mirage.utils.path import ancestors
from mirage.vfs.ram import RAMVFS

Fault = tuple[str, str, str]
FILE_OPS = ("read", "write", "append", "truncate", "copy", "copy_to")


class FaultRAM(RAMVFS):
    """A RAM mount that fails chosen ops at chosen paths, as a store that
    refuses them would. Each fault names the op (``rename_to`` and
    ``copy_to`` for the destination of a rename or a copy), the path
    below the mount, and the errno name it raises (``EACCES``). The
    calls that span a tree meet a fault inside it as a store does:
    ``read_tree`` answers None over a ``readdir`` refused below, so the
    command walks to it; ``mkdir -p`` asks for each name it makes;
    ``rm_r`` takes what it can and raises the first refusal, at the
    entry refused. The faults name each path as the line's setup leaves
    it, so a file renamed onto a path keeps that path's faults; a fault on
    a file's own ops is its mode, and leaves with a file removed or
    renamed away. An ``arm`` fault holds the others back until the line
    stats its path, which answers its errno: the point where GNU's line
    ran its chmod, so the setup before it meets no fault. Twin of the
    TypeScript ``FaultRAM`` in ``test-utils.ts``, so one table of faults
    drives both hosts.

    Args:
        faults (Iterable[Fault]): the faults.
    """

    def __init__(self, faults: Iterable[Fault] = ()) -> None:
        super().__init__()
        self._faults = {
            (op, path): FsCondition(name.lower()) for op, path, name in faults
        }
        self._arm = next(
            (
                (at, cond)
                for (op, at), cond in self._faults.items()
                if op == "arm"
            ),
            None,
        )

    def _refusal(self, op: str, path: PathSpec) -> OSError | None:
        if self._arm is not None:
            return None
        condition = self._faults.get((op, _key(path)))
        return None if condition is None else fs_error(path, condition)

    def _carry(self, key: str, to: str | None) -> None:
        if self._arm is not None:
            return
        for op in FILE_OPS:
            condition = self._faults.pop((op, key), None)
            if condition is not None and to is not None:
                self._faults[(op, to)] = condition

    def _within(self, path: PathSpec, ops: tuple[str, ...]) -> bool:
        key = _key(path)
        base = key.rstrip("/")
        return self._arm is None and any(
            op in ops and (at == key or at.startswith(base + "/"))
            for op, at in self._faults
        )

    async def _take(
        self, path: PathSpec, is_dir: bool, failed: list[OSError]
    ) -> bool:
        try:
            if not is_dir:
                await self.unlink(path)
                return True
            children = await self.readdir(path)
        except OSError as exc:
            failed.append(exc)
            return False
        cleared = True
        for child in children:
            entry = mounted_path(
                path, f"{_key(path).rstrip('/')}/{child.name}"
            )
            taken = await self._take(
                entry, child.type == FileType.DIRECTORY, failed
            )
            cleared = cleared and taken
        if not cleared:
            return False
        try:
            await self.rmdir(path)
        except OSError as exc:
            failed.append(exc)
            return False
        return True

    def _check(self, op: str, path: PathSpec) -> None:
        refusal = self._refusal(op, path)
        if refusal is not None:
            raise refusal

    @staticmethod
    async def _refused(refusal: OSError) -> ByteSource:
        raise refusal

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        refusal = self._refusal("read", path)
        if refusal is not None:
            return self._refused(refusal)
        return super().read(path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        if self._arm is not None and _key(path) == self._arm[0]:
            condition = self._arm[1]
            self._arm = None
            raise fs_error(path, condition)
        self._check("stat", path)
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        self._check("readdir", path)
        return await super().readdir(path)

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        self._check("read_tree", path)
        self._check("readdir", path)
        if self._within(path, ("readdir",)):
            return None
        return await super().read_tree(path, limit)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        self._check("write", path)
        await super().write(path, data, atomic=atomic)

    async def batch_write(self, files: list[tuple[PathSpec, bytes]]) -> None:
        for path, _ in files:
            self._check("write", path)
        await super().batch_write(files)

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        self._check("write", path)
        await super().pwrite(path, data, offset)

    async def append(self, path: PathSpec, data: ByteSource) -> None:
        self._check("append", path)
        await super().append(path, data)

    async def create(self, path: PathSpec) -> None:
        self._check("create", path)
        await super().create(path)

    async def unlink(self, path: PathSpec) -> None:
        self._check("unlink", path)
        await super().unlink(path)
        self._carry(_key(path), None)

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        if not parents:
            self._check("mkdir", path)
        for key in [*ancestors(_key(path)), _key(path)] if parents else []:
            name = mounted_path(path, key)
            if not await super().exists(name):
                self._check("mkdir", name)
        await super().mkdir(path, parents)

    async def rmdir(self, path: PathSpec) -> None:
        self._check("rmdir", path)
        await super().rmdir(path)

    async def rm_r(self, path: PathSpec) -> Any:
        self._check("rm_r", path)
        if not self._within(path, ("readdir", "rmdir", "unlink")):
            return await super().rm_r(path)
        failed: list[OSError] = []
        await self._take(path, True, failed)
        if failed:
            raise failed[0]
        return None

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        self._check("rename", src)
        self._check("rename_to", dst)
        await super().rename(src, dst)
        self._carry(_key(src), _key(dst))

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        self._check("copy", src)
        self._check("copy_to", dst)
        await super().copy(src, dst)

    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> None:
        self._check("truncate", path)
        await super().truncate(path, length, no_create)


def _key(path: PathSpec) -> str:
    return "/" + path.vfs_path.strip("/")
