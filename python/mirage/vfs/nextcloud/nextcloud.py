from typing import Any

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.fs.capacity import capacity as _capacity
from mirage.core.nextcloud.fs.checksum import checksum as _checksum
from mirage.core.nextcloud.fs.copy import copy as _copy
from mirage.core.nextcloud.fs.copy import dir_copy as _dir_copy
from mirage.core.nextcloud.fs.create import create as _create
from mirage.core.nextcloud.fs.exists import exists as _exists
from mirage.core.nextcloud.fs.mkdir import mkdir as _mkdir
from mirage.core.nextcloud.fs.read import read as _read
from mirage.core.nextcloud.fs.readdir import read_tree as _read_tree
from mirage.core.nextcloud.fs.readdir import readdir as _readdir
from mirage.core.nextcloud.fs.rename import rename as _rename
from mirage.core.nextcloud.fs.rm import rm_r as _rm_r
from mirage.core.nextcloud.fs.rmdir import rmdir as _rmdir
from mirage.core.nextcloud.fs.set_attrs import set_attrs as _set_attrs
from mirage.core.nextcloud.fs.stat import stat as _stat
from mirage.core.nextcloud.fs.stream import read_stream as _read_stream
from mirage.core.nextcloud.fs.truncate import truncate as _truncate
from mirage.core.nextcloud.fs.unlink import unlink as _unlink
from mirage.core.nextcloud.fs.write import write as _write
from mirage.io.types import ByteSource
from mirage.types import CapacityResult, FileStat, PathSpec, VFSName
from mirage.vfs.base import VFS
from mirage.vfs.nextcloud.config import NextcloudConfig


class NextcloudVFS(VFS):
    client: NextcloudClient
    name: str = VFSName.NEXTCLOUD
    caches_reads: bool = True
    # WebDAV PROPFIND carries getcontentlength for every file; readdir
    # backfills any lister-omitted size with one stat per affected file.
    sizes_always_known: bool = True
    supports_snapshot: bool = True

    reads_ranges: bool = True

    def __init__(self, config: NextcloudConfig) -> None:
        super().__init__()
        self.config = config
        self.client = NextcloudClient(self.config)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return await _readdir(self.client, path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.client, path)
        return await _read(self.client, path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        return await _stat(self.client, path)

    async def read_tree(self, path: PathSpec) -> dict[str, FileStat] | None:
        return await _read_tree(self.client, path)

    async def checksum(
        self,
        path: PathSpec,
        algorithm: str,
    ) -> str | None:
        return await _checksum(self.client, path, algorithm)

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.client, path)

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
        await _dir_copy(self.client, src, dst)

    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> None:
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

    async def capacity(self) -> CapacityResult:
        return await _capacity(self.client)

    def storage_location(self) -> str:
        # The server and the user pin the WebDAV tree two mounts would
        # share: each user's files live in a tree of their own.
        cfg = self.config
        return f"{self.name}:{cfg.url.rstrip('/')}:{cfg.username or ''}"

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
