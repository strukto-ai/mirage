from typing import Any

from mirage.core.sharepoint.client import SharePointClient, SharePointConfig
from mirage.core.sharepoint.events import build_delta_hook
from mirage.core.sharepoint.fs.copy import copy as _copy
from mirage.core.sharepoint.fs.create import create as _create
from mirage.core.sharepoint.fs.exists import exists as _exists
from mirage.core.sharepoint.fs.mkdir import mkdir as _mkdir
from mirage.core.sharepoint.fs.read import read as _read
from mirage.core.sharepoint.fs.readdir import read_tree as _read_tree
from mirage.core.sharepoint.fs.readdir import readdir as _readdir
from mirage.core.sharepoint.fs.rename import rename as _rename
from mirage.core.sharepoint.fs.rm import rm_r as _rm_r
from mirage.core.sharepoint.fs.rmdir import rmdir as _rmdir
from mirage.core.sharepoint.fs.stat import stat as _stat
from mirage.core.sharepoint.fs.stream import read_stream as _read_stream
from mirage.core.sharepoint.fs.truncate import truncate as _truncate
from mirage.core.sharepoint.fs.unlink import unlink as _unlink
from mirage.core.sharepoint.fs.write import write as _write
from mirage.core.sharepoint.search import (
    files_containing as _files_containing,
)
from mirage.events.base import DeltaHook
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import VFS
from mirage.vfs.types import ReadDirOptions

VFS_MD = """\
```text
{prefix}
  <site>/             # every SharePoint site the account reaches
    <library>/        # its document libraries (drives)
      <path>          # the drive's files and folders
```

- An unscoped mount reads `/{site_name}/{library_name}/{path_to_file}`."""


class SharePointVFS(VFS):
    client: SharePointClient
    name: str = VFSName.SHAREPOINT
    caches_reads: bool = True
    # Graph drive items carry an exact content-length size and the site
    # and drive levels are plain directories; unlike onedrive there is
    # no aggregate-size root item.
    sizes_always_known: bool = True
    # An API-backed tree that changes rarely; a day-long index spares the
    # provider a full re-walk every 10 minutes. Mirrors the TypeScript
    # VFS.
    index_ttl: float = 86_400
    vfs_md: str = VFS_MD
    whole_word_search: bool = True
    search_needs_walk_limit: bool = True
    supports_snapshot: bool = True
    # stat and every read that can fill the cache stamp the item's cTag,
    # the read taking it before the bytes, so the gate compares like with
    # like.
    read_revalidatable: bool = True

    reads_ranges: bool = True

    def __init__(self, config: SharePointConfig) -> None:
        super().__init__()
        self.config = config
        self.client = SharePointClient(self.config)

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> list[FileStat] | DirListing:
        return await _readdir(self.client, path, options.limit)

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.client, path)
        return await _read(self.client, path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        return await _stat(self.client, path)

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.client, path)

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        return await _read_tree(self.client, path, limit)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        await _write(self.client, path, data)

    async def create(self, path: PathSpec) -> None:
        await _create(self.client, path)

    async def unlink(self, path: PathSpec) -> None:
        await _unlink(self.client, path)

    async def mkdir(self, path: PathSpec, parents: bool = False) -> None:
        await _mkdir(self.client, path, parents=parents)

    async def rmdir(self, path: PathSpec) -> None:
        await _rmdir(self.client, path)

    async def rm_r(self, path: PathSpec) -> None:
        await _rm_r(self.client, path)

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        await _rename(self.client, src, dst)

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        await _copy(self.client, src, dst)

    async def dir_copy(self, src: PathSpec, dst: PathSpec) -> None:
        await _copy(self.client, src, dst)

    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> None:
        await _truncate(self.client, path, length, no_create)

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        if not whole_word or self.walk_limit < 0:
            return None
        return await _files_containing(self.client, text, [path])

    def delta_hook(self) -> DeltaHook:
        return build_delta_hook(self.client)

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
