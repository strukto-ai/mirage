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

from collections.abc import AsyncIterator, Sequence
from contextlib import AbstractAsyncContextManager
from functools import partial
from typing import Any, overload

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.fs.capacity import count as _count
from mirage.core.sql.fs.capacity import shared_usage
from mirage.core.sql.fs.capacity import size_of as _size_of
from mirage.core.sql.fs.copy import copy as _copy
from mirage.core.sql.fs.create import create as _create
from mirage.core.sql.fs.exists import exists as _exists
from mirage.core.sql.fs.mkdir import mkdir as _mkdir
from mirage.core.sql.fs.pwrite import pwrite as _pwrite
from mirage.core.sql.fs.read import batch_read as _batch_read
from mirage.core.sql.fs.read import read as _read
from mirage.core.sql.fs.read import read_many as _read_many
from mirage.core.sql.fs.readdir import read_tree as _read_tree
from mirage.core.sql.fs.readdir import readdir as _readdir
from mirage.core.sql.fs.rename import rename as _rename
from mirage.core.sql.fs.rm import rm_r as _rm_r
from mirage.core.sql.fs.rmdir import rmdir as _rmdir
from mirage.core.sql.fs.set_attrs import set_attrs as _set_attrs
from mirage.core.sql.fs.stat import stat as _stat
from mirage.core.sql.fs.stream import read_stream as _read_stream
from mirage.core.sql.fs.truncate import truncate as _truncate
from mirage.core.sql.fs.unlink import unlink as _unlink
from mirage.core.sql.fs.write import batch_write as _batch_write
from mirage.core.sql.fs.write import write as _write
from mirage.core.sql.path import Walk
from mirage.core.sql.path import walk as _walk
from mirage.core.sql.search import files_containing as _files_containing
from mirage.core.sql.search import search_files as _search_files
from mirage.core.sql.snapshot import restore, snapshot
from mirage.errors.types import QuotaExceededError
from mirage.io.types import ByteSource
from mirage.types import (
    CapacityResult,
    CapacityState,
    DirListing,
    FileEntry,
    FileRead,
    FileSearchQuery,
    FileStat,
    MetadataFields,
    PathSpec,
    VFSName,
)
from mirage.vfs.base import BaseVFS
from mirage.vfs.capacity import Charge, SizeOf, charge, charge_batch
from mirage.vfs.constants import LOCAL_WALK_LIMIT
from mirage.vfs.sql.driver import SqliteDriver
from mirage.vfs.sql.types import SqlDriver
from mirage.vfs.types import BatchStream, FileSearchControls, ReadDirOptions


class SqlVFS(BaseVFS):
    """A filesystem kept in SQL tables, over whatever driver it is given.

    The tables are laid out as AgentFS's: an inode per file and
    directory, an entry naming each under its parent, and a file's bytes
    in rows of the database's chunk size. Each op resolves its path in
    one query and lands its change in one transaction. A mount serves one
    folder of its database (``/``, all of it, by default), so several
    mounts can share one database. Mirrors TypeScript's ``SqlVFS``.
    """

    search_covers_tree = True
    unsearchable: tuple[str, ...] = ()
    name: str = VFSName.SQL
    accessor: SqlAccessor
    # byte store: stat() sizes every file from metadata
    sizes_always_known: bool = True
    index_ttl: float = 0

    reads_ranges: bool = True
    refuses_taken: bool = True
    local: bool = True
    walk_limit: int = LOCAL_WALK_LIMIT

    def __init__(
        self,
        path: str | None = None,
        capacity: int | str | None = None,
        *,
        driver: SqlDriver | None = None,
        root: str = "/",
    ) -> None:
        """Args:
        path (str | None): the SQLite file the mount lives in, opened and
            closed with the mount; None keeps it in this process
            (``:memory:``).
        capacity (int | str | None): the most bytes the database's files
            may hold, whichever folder they are in, a size like
            ``100MB`` or a count of bytes; None for no limit. Mounts
            handed one driver with one capacity share it. Counted at the
            first write or ``df``; a writer in another process is
            counted at the next ``df``.
        driver (SqlDriver | None): a database to borrow instead of a
            file; the caller closes it.
        root (str): the folder of the database the mount serves, made
            with its parents on the first op when missing; ``/`` for all
            of it.

        Raises:
            ValueError: when both ``path`` and ``driver`` are given.
        """
        if path is not None and driver is not None:
            raise ValueError("SqlVFS takes a path or a driver, not both")
        super().__init__()
        self._owns_driver = driver is None
        opened = (
            driver if driver is not None else SqliteDriver(path or ":memory:")
        )
        self.accessor = SqlAccessor(opened, root)
        self.usage = shared_usage(self.name, opened, capacity)
        self.sole_writer = opened.exclusive

    def _key(self, path: PathSpec) -> PathSpec:
        # The usage tells writes on one file apart by path, and mounts on
        # one driver share it, so its key names the file from the
        # database's root: ``/w/f`` through ``/`` and ``/f`` through a
        # mount on ``/w`` are one file. The ops and the error still take
        # the mount's own path.
        root = self.accessor.root
        if root == "/":
            return path
        return PathSpec(
            virtual=path.virtual,
            directory=path.directory,
            vfs_path=f"{root}/{path.vfs_path}".strip("/"),
        )

    def _charge(
        self, path: PathSpec, measure: SizeOf | None = None
    ) -> AbstractAsyncContextManager[Charge]:
        async def size_of(_: PathSpec) -> int:
            return await _size_of(self.accessor, path)

        return charge(
            self.usage,
            self._key(path),
            measure or size_of,
            partial(_count, self.accessor),
        )

    async def _land(
        self, path: PathSpec, data: ByteSource, append: bool, atomic: bool
    ) -> None:
        # A capped write walks its path once: the walk that measures the
        # file before the write is the one the write lands through, and
        # the bytes it took say what the file holds after. The write takes
        # that walk only while no entry has gone or moved since it was read.
        found: list[tuple[int, Walk]] = []

        async def size_of(_: PathSpec) -> int:
            mark = self.accessor.structure()
            found.append((mark, await _walk(self.accessor, path)))
            return await _size_of(self.accessor, path, found[-1][1])

        async with self._charge(path, size_of) as held:
            await _write(
                self.accessor,
                path,
                held.stream(data, append=append),
                append=append,
                atomic=atomic,
                walked=found[0][1]
                if found and found[0][0] == self.accessor.structure()
                else None,
            )
            held.after = (held.before if append else 0) + held.written

    def storage_location(self) -> str:
        # The folder joins the location, so a file reads as one key
        # through every mount on the database, as ``/`` and its folder
        # ``/a`` name ``/a/x`` and ``/x``.
        root = self.accessor.root
        folder = "" if root == "/" else root
        return f"{self.name}:{self.accessor.driver.location}{folder}"

    @property
    def supports_metadata_projection(self) -> bool:
        return (
            getattr(self.stat, "__func__", None) is SqlVFS.stat
            and getattr(self.readdir, "__func__", None) is SqlVFS.readdir
        )

    @property
    def listing_stat_version(self) -> int | None:
        # Another workspace can borrow even an owned in-memory driver.
        # Its writes advance the driver counter outside our change log.
        if (
            self._owns_driver
            and self.accessor.driver.exclusive
            and getattr(self.stat, "__func__", None) is SqlVFS.stat
        ):
            return self.accessor.read_version()
        return None

    @overload
    async def readdir(self, path: PathSpec) -> list[FileStat]: ...

    @overload
    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions | None
    ) -> list[FileStat] | DirListing: ...

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions | None = None
    ) -> list[FileStat] | DirListing:
        return await _readdir(self.accessor, path, options)

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.accessor, path)
        return await _read(self.accessor, path, offset, size)

    async def batch_read(
        self, paths: list[PathSpec], limit: int, room: int | None = None
    ) -> dict[str, bytes]:
        return await _batch_read(self.accessor, paths, limit, room)

    @property
    def _windowed_batches_only(self) -> bool:
        return getattr(self.read_many, "__func__", None) is SqlVFS.read_many

    @property
    def _batches_stats(self) -> bool:
        return not self._windowed_batches_only or self._can_batch_stats

    @property
    def _can_batch_stats(self) -> bool:
        return (
            self.listing_stat_version is not None
            and getattr(self.read, "__func__", None) is SqlVFS.read
        )

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        inline_bytes: int | None = None,
    ) -> BatchStream[FileRead]:
        if first_lines == 0 and (len(paths) < 2 or not self._can_batch_stats):
            return None
        if first_lines is None and (not last_lines or len(paths) < 2):
            return None
        return _read_many(
            self.accessor, paths, first_lines, last_lines, inline_bytes
        )

    async def stat(
        self,
        path: PathSpec,
        *,
        metadata_fields: MetadataFields = MetadataFields.ALL,
    ) -> FileStat:
        return await _stat(self.accessor, path, metadata_fields)

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.accessor, path)

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        return await _search_files(
            self.accessor,
            scope,
            query,
            controls.inline_bytes,
        )

    async def files_containing(
        self, path: PathSpec, text: str, *, whole_word: bool, ignore_case: bool
    ) -> list[PathSpec] | None:
        return await _files_containing(self.accessor, path, text, ignore_case)

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        return await _read_tree(self.accessor, path, limit)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        await self._land(path, data, False, atomic)

    async def append(self, path: PathSpec, data: ByteSource) -> None:
        await self._land(path, data, True, False)

    async def batch_write(self, files: list[tuple[PathSpec, bytes]]) -> None:
        async with charge_batch(
            self.usage,
            [
                (
                    self._key(spec),
                    len(data),
                    partial(_size_of, self.accessor, spec),
                )
                for spec, data in files
            ],
            partial(_count, self.accessor),
        ):
            await _batch_write(self.accessor, files)

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        # As a capped write does, a capped pwrite walks its path once, and
        # the size it answers is what the file holds after.
        found: list[tuple[int, Walk]] = []

        async def size_of(_: PathSpec) -> int:
            mark = self.accessor.structure()
            found.append((mark, await _walk(self.accessor, path)))
            return await _size_of(self.accessor, path, found[-1][1])

        async with self._charge(path, size_of) as held:
            if data:
                held.grow_to(offset + len(data))
            held.after = await _pwrite(
                self.accessor,
                path,
                data,
                offset,
                walked=found[0][1]
                if found and found[0][0] == self.accessor.structure()
                else None,
            )

    async def create(self, path: PathSpec) -> None:
        async with self._charge(path):
            await _create(self.accessor, path)

    async def unlink(self, path: PathSpec) -> None:
        async with self._charge(path):
            await _unlink(self.accessor, path)

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        await _mkdir(self.accessor, path, parents=parents)

    async def rmdir(self, path: PathSpec) -> None:
        await _rmdir(self.accessor, path)

    async def rm_r(self, path: PathSpec) -> None:
        async with self._charge(path):
            await _rm_r(self.accessor, path)

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        async with self._charge(src), self._charge(dst):
            await _rename(self.accessor, src, dst)

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        async with self._charge(dst) as held:
            if self.usage is not None:
                held.grow_to(await _size_of(self.accessor, src))
            await _copy(self.accessor, src, dst)
            if self.usage is not None:
                copied = await _size_of(self.accessor, dst)
                try:
                    held.grow_to(copied)
                except QuotaExceededError:
                    await _truncate(self.accessor, dst, held.reserved, True)
                    raise

    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> None:
        async with self._charge(path) as held:
            if not no_create or await self.exists(path):
                held.grow_to(length)
            await _truncate(self.accessor, path, length, no_create)

    async def setattr(
        self,
        path: PathSpec,
        *,
        mode: int | None = None,
        uid: int | str | None = None,
        gid: int | str | None = None,
        atime: str | None = None,
        mtime: str | None = None,
    ) -> dict[str, int | str]:
        return await _set_attrs(
            self.accessor,
            path,
            mode=mode,
            uid=uid,
            gid=gid,
            atime=atime,
            mtime=mtime,
        )

    async def capacity(self) -> CapacityResult:
        """The database's quota when capped, counted afresh so a writer
        in another process shows; else a database that grows (ELASTIC).
        Mirrors TypeScript's."""
        if self.usage is None:
            return CapacityResult(state=CapacityState.ELASTIC)
        self.usage.stale()
        await self.usage.counted(partial(_count, self.accessor))
        return self.usage.report()

    def get_state(self) -> dict[str, Any]:
        return {
            "type": self.name,
            "config": (
                {"capacity": self.usage.limit}
                if self.usage is not None
                else {}
            ),
            **snapshot(self.accessor),
        }

    def load_state(self, state: dict[str, Any]) -> None:
        restore(
            self.accessor,
            files=state.get("files", {}),
            dirs=state.get("dirs", ["/"]),
            modified=state.get("modified", {}),
        )
        if self.usage is not None:
            self.usage.stale()

    async def close(self) -> None:
        if self._closed:
            return
        if self._owns_driver:
            self.accessor.driver.close()
        await super().close()
