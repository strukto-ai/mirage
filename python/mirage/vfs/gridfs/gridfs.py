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

from typing import Any

from mirage.accessor.gridfs import GridFSAccessor
from mirage.cache.types import ReplaceRequest
from mirage.core.generic.rewrite import append_by_streamed_rewrite
from mirage.core.gridfs.fs.copy import copy as _copy
from mirage.core.gridfs.fs.create import create as _create
from mirage.core.gridfs.fs.exists import exists as _exists
from mirage.core.gridfs.fs.mkdir import mkdir as _mkdir
from mirage.core.gridfs.fs.read import read as _read
from mirage.core.gridfs.fs.readdir import read_tree as _read_tree
from mirage.core.gridfs.fs.readdir import readdir as _readdir
from mirage.core.gridfs.fs.rename import rename as _rename
from mirage.core.gridfs.fs.rm import rm_r as _rm_r
from mirage.core.gridfs.fs.rmdir import rmdir as _rmdir
from mirage.core.gridfs.fs.stat import stat as _stat
from mirage.core.gridfs.fs.stream import read_stream as _read_stream
from mirage.core.gridfs.fs.truncate import truncate as _truncate
from mirage.core.gridfs.fs.unlink import unlink as _unlink
from mirage.core.gridfs.fs.write import replace as _replace
from mirage.core.gridfs.fs.write import write as _write
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS
from mirage.vfs.gridfs.config import GridFSConfig
from mirage.vfs.types import ReadDirOptions


class GridFSVFS(BaseVFS):
    accessor: GridFSAccessor
    name: str = VFSName.GRIDFS
    # byte store: stat() sizes every file from metadata
    sizes_always_known: bool = True
    caches_reads: bool = True
    supports_snapshot: bool = True
    # stat and read both stamp str(file_id), so the gate compares like
    # with like.
    read_revalidatable: bool = True

    reads_ranges: bool = True

    def __init__(self, config: GridFSConfig) -> None:
        super().__init__()
        self.config = config
        self.accessor = GridFSAccessor(self.config)

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> list[FileStat] | DirListing:
        return await _readdir(self.accessor, path, options.limit)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.accessor, path)
        return await _read(self.accessor, path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        return await _stat(self.accessor, path)

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.accessor, path)

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        return await _read_tree(self.accessor, path, limit)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> FileStat | None:
        return await _write(self.accessor, path, data)

    async def _replace(self, request: ReplaceRequest) -> FileStat | None:
        return await _replace(self.accessor, request)

    async def append(
        self, path: PathSpec, data: ByteSource
    ) -> FileStat | None:
        return await append_by_streamed_rewrite(
            lambda p, remember: _read_stream(
                self.accessor, p, on_version=remember
            ),
            self._replace,
            self.stat,
            path,
            data,
        )

    async def create(self, path: PathSpec) -> FileStat | None:
        return await _create(self.accessor, path)

    async def unlink(self, path: PathSpec) -> None:
        await _unlink(self.accessor, path)

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        await _mkdir(self.accessor, path, parents=parents)

    async def rmdir(self, path: PathSpec) -> None:
        await _rmdir(self.accessor, path)

    async def rm_r(self, path: PathSpec) -> None:
        await _rm_r(self.accessor, path)

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        await _rename(self.accessor, src, dst)

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        await _copy(self.accessor, src, dst)

    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> FileStat | None:
        return await _truncate(self.accessor, path, length, no_create)

    def storage_location(self) -> str:
        # The hosts, the database, the bucket and the key prefix pin the
        # files two mounts would share. The URI's credentials are left
        # out: they name a login, not a store.
        cfg = self.config
        rest = cfg.uri.get_secret_value().split("://", 1)[-1]
        hosts = rest.rsplit("@", 1)[-1].split("/", 1)[0].split("?", 1)[0]
        prefix = (cfg.key_prefix or "").strip("/")
        base = f"{self.name}:{hosts}/{cfg.database}/{cfg.bucket}"
        return f"{base}/{prefix}" if prefix else base

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
