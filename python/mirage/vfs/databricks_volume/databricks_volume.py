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

from mirage.accessor.databricks_volume import DatabricksVolumeAccessor
from mirage.core.databricks_volume.fs.copy import copy as _copy
from mirage.core.databricks_volume.fs.create import create as _create
from mirage.core.databricks_volume.fs.exists import exists as _exists
from mirage.core.databricks_volume.fs.mkdir import mkdir as _mkdir
from mirage.core.databricks_volume.fs.read import read as _read
from mirage.core.databricks_volume.fs.readdir import readdir as _readdir
from mirage.core.databricks_volume.fs.rename import rename as _rename
from mirage.core.databricks_volume.fs.rm import rm_recursive as _rm_r
from mirage.core.databricks_volume.fs.rmdir import rmdir as _rmdir
from mirage.core.databricks_volume.fs.stat import stat as _stat
from mirage.core.databricks_volume.fs.stream import read_stream as _read_stream
from mirage.core.databricks_volume.fs.unlink import unlink as _unlink
from mirage.core.databricks_volume.fs.write import write as _write
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS
from mirage.vfs.databricks_volume.config import DatabricksVolumeConfig
from mirage.vfs.types import ReadDirOptions


class DatabricksVolumeVFS(BaseVFS):
    accessor: DatabricksVolumeAccessor
    name: str = VFSName.DATABRICKS_VOLUME
    caches_reads: bool = True
    # The Files API lists DirectoryEntry.file_size and stat HEADs report
    # Content-Length, both the exact byte count the download returns;
    # readdir backfills any lister-omitted size with one HEAD.
    sizes_always_known: bool = True

    reads_ranges: bool = True

    def __init__(
        self,
        config: DatabricksVolumeConfig,
    ) -> None:
        super().__init__()
        self.config = config
        self.accessor = DatabricksVolumeAccessor(self.config)

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> list[FileStat] | DirListing:
        return await _readdir(self.accessor, path, options.limit)

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.accessor, path)
        return await _read(self.accessor, path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        return await _stat(self.accessor, path)

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.accessor, path)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        await _write(self.accessor, path, data)

    async def create(self, path: PathSpec) -> None:
        await _create(self.accessor, path)

    async def unlink(self, path: PathSpec) -> None:
        await _unlink(self.accessor, path)

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        await _mkdir(self.accessor, path, parents=parents)

    async def rmdir(self, path: PathSpec) -> None:
        await _rmdir(self.accessor, path)

    async def rm_r(self, path: PathSpec) -> list[str]:
        return await _rm_r(self.accessor, path)

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        await _rename(self.accessor, src, dst)

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        await _copy(self.accessor, src, dst)

    def storage_location(self) -> str:
        cfg = self.config
        workspace = cfg.host
        root = cfg.root_path.rstrip("/")
        volume = f"/Volumes/{cfg.catalog}/{cfg.schema_name}/{cfg.volume}"
        return f"{self.name}:{workspace}:{volume}{root}"

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config, needs_override=True)
