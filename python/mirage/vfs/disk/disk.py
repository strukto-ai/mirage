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

import logging
import os
import shutil
import stat
import sys
from collections.abc import AsyncIterator, Iterator
from contextlib import AbstractAsyncContextManager
from functools import partial
from pathlib import Path
from typing import Any

from mirage.context.serving import serving
from mirage.core.disk.client import DiskState
from mirage.core.disk.fs import stat as disk_stat
from mirage.core.disk.fs.capacity import count as _count
from mirage.core.disk.fs.capacity import is_counted
from mirage.core.disk.fs.capacity import size_of as _size_of
from mirage.core.disk.fs.copy import copy as _copy
from mirage.core.disk.fs.create import create as _create
from mirage.core.disk.fs.exists import exists as _exists
from mirage.core.disk.fs.mkdir import mkdir as _mkdir
from mirage.core.disk.fs.pwrite import pwrite as _pwrite
from mirage.core.disk.fs.read import batch_read as _batch_read
from mirage.core.disk.fs.read import read as _read
from mirage.core.disk.fs.readdir import readdir as _readdir
from mirage.core.disk.fs.rename import rename as _rename
from mirage.core.disk.fs.rm import rm_r as _rm_r
from mirage.core.disk.fs.rmdir import rmdir as _rmdir
from mirage.core.disk.fs.set_attrs import set_attrs as _set_attrs
from mirage.core.disk.fs.stream import read_stream as _read_stream
from mirage.core.disk.fs.truncate import truncate as _truncate
from mirage.core.disk.fs.unlink import unlink as _unlink
from mirage.core.disk.fs.write import write as _write
from mirage.core.disk.search import search_files as _search_files
from mirage.core.disk.utils import (
    open_regular,
    read_entries,
    resolve_inside_sync,
)
from mirage.errors.types import QuotaExceededError
from mirage.io.types import ByteSource
from mirage.types import (
    CapacityResult,
    CapacityState,
    DirListing,
    FileEntry,
    FileSearchQuery,
    FileStat,
    ListingVersion,
    MetadataFields,
    PathSpec,
    VFSName,
)
from mirage.vfs.base import VFS
from mirage.vfs.capacity import Charge, charge, storage_usage
from mirage.vfs.constants import LOCAL_WALK_LIMIT
from mirage.vfs.errors import VFSConfigError
from mirage.vfs.types import FileSearchControls, ReadDirOptions

logger = logging.getLogger(__name__)


def _walk_files(start: Path) -> Iterator[Path]:
    """What is below a host folder and is not a folder itself.

    Args:
        start (Path): the host folder.
    """
    pending = [start]
    while pending:
        directory = pending.pop()
        try:
            entries = read_entries(directory)
        except FileNotFoundError:
            logger.debug("%s vanished during a walk", directory, exc_info=True)
            continue
        for entry in entries:
            path = directory / entry.name
            if entry.is_dir(follow_symlinks=False):
                pending.append(path)
            else:
                yield path


class DiskVFS(VFS):
    name: str = VFSName.DISK
    # byte store: stat() sizes every file from metadata
    sizes_always_known: bool = True
    client: DiskState
    index_ttl: float = 60
    # Each folder's listing is stored at the folder's own version (inode
    # and change times, mirage.core.disk.fs.listing_version), so a fresh
    # mount re-lists only the folders that changed. An instance built with
    # folder_versions=False declares NONE for itself; the class keeps
    # FOLDER for the spec table.
    listing_version: ListingVersion = ListingVersion.FOLDER

    reads_ranges: bool = True
    local: bool = True
    # macOS keeps names as text; a Linux disk takes any byte in one.
    byte_names: bool = sys.platform == "linux"
    named_pipes: bool = True
    walk_limit: int = LOCAL_WALK_LIMIT
    # The search reads every file below its folder (core.disk.search), so
    # a folder holding more than walk_limit files is left to the walk. It
    # answers search_files alone: a files_containing asked after a declined
    # search_files would read the same files to decline again.
    search_covers_tree: bool = True
    unsearchable: tuple[str, ...] = ()

    def __init__(
        self,
        root: str,
        folder_versions: bool = True,
        capacity: int | str | None = None,
    ) -> None:
        """Args:
        root (str): the host directory the mount mirrors.
        folder_versions (bool): store each listing at its folder's
            version. Folder versions assume a local POSIX filesystem;
            turn them off for an NFS, SMB or FUSE root, whose change
            times may not move with the folder's entries.
        capacity (int | str | None): the most bytes the root may hold,
            a size like ``100MB`` or a count of bytes; None for no limit.
            The root is counted at its first write or ``df``, and again
            after a write past mirage (a native program).
        """
        if not isinstance(folder_versions, bool):
            raise VFSConfigError("disk: folder_versions: must be a boolean")
        super().__init__()
        self.folder_versions = folder_versions
        if not folder_versions:
            self.listing_version = ListingVersion.NONE
        # The mount root is infrastructure, not a path component a caller
        # asked for, so it is created here rather than on demand by the
        # first write: writes must report ENOENT for a missing parent the
        # way GNU does. It is the host's, whatever workspace has `os`
        # patched where the disk is built. Mirrors TypeScript's DiskVFS
        # constructor.
        with serving():
            self.root = Path(root).resolve()
            self.root.mkdir(parents=True, exist_ok=True)
        self.client = DiskState(self.root, folder_versions)
        self.usage = storage_usage(self.name, capacity)
        self.client.usage = self.usage

    def _charge(self, path: PathSpec) -> AbstractAsyncContextManager[Charge]:
        return charge(
            self.usage,
            path,
            partial(_size_of, self.client),
            partial(_count, self.client),
        )

    @property
    def listing_stat_version(self) -> int | None:
        return (
            0 if getattr(self.stat, "__func__", None) is DiskVFS.stat else None
        )

    @property
    def supports_metadata_projection(self) -> bool:
        return (
            getattr(self.stat, "__func__", None) is DiskVFS.stat
            and getattr(self.readdir, "__func__", None) is DiskVFS.readdir
        )

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> DirListing:
        return await _readdir(
            self.client, path, metadata_fields=options.metadata_fields
        )

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.client, path)
        return await _read(self.client, path, offset, size)

    async def batch_read(
        self, paths: list[PathSpec], limit: int, room: int | None = None
    ) -> dict[str, bytes]:
        return await _batch_read(self.client, paths, limit, room)

    async def stat(
        self,
        path: PathSpec,
        *,
        metadata_fields: MetadataFields = MetadataFields.ALL,
    ) -> FileStat:
        return await disk_stat.stat(
            self.client, path, metadata_fields=metadata_fields
        )

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.client, path)

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        return await _search_files(
            self.client,
            scope,
            query,
            controls.inline_bytes,
            self.walk_limit,
        )

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        async with self._charge(path) as held:
            await _write(self.client, path, held.stream(data), atomic=atomic)

    async def append(self, path: PathSpec, data: ByteSource) -> None:
        async with self._charge(path) as held:
            await _write(
                self.client,
                path,
                held.stream(data, append=True),
                append=True,
            )

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        async with self._charge(path) as held:
            if data:
                held.grow_to(offset + len(data))
            await _pwrite(self.client, path, data, offset)

    async def create(self, path: PathSpec) -> None:
        async with self._charge(path):
            await _create(self.client, path)

    async def unlink(self, path: PathSpec) -> None:
        async with self._charge(path):
            await _unlink(self.client, path)

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        await _mkdir(self.client, path, parents=parents)

    async def rmdir(self, path: PathSpec) -> None:
        await _rmdir(self.client, path)

    async def rm_r(self, path: PathSpec) -> None:
        async with self._charge(path):
            await _rm_r(self.client, path)

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        async with self._charge(src) as source, self._charge(dst) as target:
            if self.usage is not None and await is_counted(self.client, dst):
                size = await _size_of(self.client, src, accounted=False)
                target.grow_to(max(size - source.before, 0))
            await _rename(self.client, src, dst)

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        async with self._charge(dst) as held:
            if self.usage is not None:
                held.grow_to(await _size_of(self.client, src, accounted=False))
            await _copy(self.client, src, dst)
            if self.usage is not None:
                copied = await _size_of(self.client, dst)
                try:
                    held.grow_to(copied)
                except QuotaExceededError:
                    await _truncate(self.client, dst, held.reserved, True)
                    raise

    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> None:
        async with self._charge(path) as held:
            if not no_create or await self.exists(path):
                held.grow_to(length)
            await _truncate(self.client, path, length, no_create)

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
            self.client,
            path,
            mode=mode,
            uid=uid,
            gid=gid,
            atime=atime,
            mtime=mtime,
        )

    def is_mounted(self) -> bool:
        return self.client.root is not None

    def storage_location(self) -> str:
        # The resolved root is the storage: two DiskVFS instances on one
        # resolved directory are one store.
        return f"{self.name}:{self.root}"

    async def capacity(self) -> CapacityResult:
        if self.usage is not None:
            # Counted afresh, so a write past mirage shows.
            self.usage.stale()
            await self.usage.counted(partial(_count, self.client))
            return self.usage.report()
        # A real filesystem reports real numbers (QUOTA). GNU df: used counts
        # reserved blocks (f_blocks - f_bfree), available excludes them
        # (f_bavail); both scaled by the fundamental block size.
        st = os.statvfs(self.root)
        frsize = st.f_frsize or st.f_bsize
        return CapacityResult(
            state=CapacityState.QUOTA,
            total=st.f_blocks * frsize,
            used=(st.f_blocks - st.f_bfree) * frsize,
            available=st.f_bavail * frsize,
            inodes=st.f_files,
            inodes_used=st.f_files - st.f_ffree,
            inodes_free=st.f_favail,
        )

    def get_state(self) -> dict[str, Any]:
        """The mount's files, by reference.

        Each file is its host path, not its bytes: whoever consumes the
        state (a snapshot tar, a copy, a version commit) reads it then,
        one file at a time, so capturing a large tree costs no memory.
        The caller keeps the files still until it has read them.
        """
        files: dict[str, Path] = {}
        modes: dict[str, int] = {}
        for p in _walk_files(self.root):
            info = p.lstat()
            if stat.S_ISREG(info.st_mode):
                rel = p.relative_to(self.root).as_posix()
                files[rel] = p
                modes[rel] = info.st_mode & 0o7777
        return {
            "type": self.name,
            "config": {
                "root": str(self.root),
                "folder_versions": self.folder_versions,
                **(
                    {"capacity": self.usage.limit}
                    if self.usage is not None
                    else {}
                ),
            },
            "files": files,
            "modes": modes,
        }

    def load_state(self, state: dict[str, Any]) -> None:
        """Write the state's files under the root.

        A file is bytes or a host path (a staged restore, or another
        disk mount's state); a path is copied in chunks, and one that
        already is the target (a copy over the same root) is left alone.
        """
        files = state.get("files", {})
        modes = state.get("modes", {})
        for rel, data in files.items():
            if Path(rel).is_absolute():
                raise ValueError(f"snapshot path must be relative: {rel}")
            spec = PathSpec.from_str_path("/" + rel)
            target = resolve_inside_sync(self.root, spec, rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            if not isinstance(data, Path):
                target.write_bytes(data)
            elif not (target.exists() and os.path.samefile(data, target)):
                with open_regular(data) as src, target.open("wb") as out:
                    shutil.copyfileobj(src, out)
            mode = modes.get(rel)
            if mode is not None:
                os.chmod(target, mode)
        if self.usage is not None:
            self.usage.stale()
