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

from collections.abc import Sequence
from contextlib import AbstractAsyncContextManager
from functools import partial
from typing import Any, cast
from urllib.parse import quote

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.fs.capacity import capacity as _capacity
from mirage.core.redis.fs.capacity import count as _count
from mirage.core.redis.fs.capacity import size_of as _size_of
from mirage.core.redis.fs.copy import copy as _copy
from mirage.core.redis.fs.create import create as _create
from mirage.core.redis.fs.exists import exists as _exists
from mirage.core.redis.fs.mkdir import mkdir as _mkdir
from mirage.core.redis.fs.read import batch_read as _batch_read
from mirage.core.redis.fs.read import read as _read
from mirage.core.redis.fs.read import read_many as _read_many
from mirage.core.redis.fs.readdir import read_tree as _read_tree
from mirage.core.redis.fs.readdir import readdir as _readdir
from mirage.core.redis.fs.rename import rename as _rename
from mirage.core.redis.fs.rm import rm_r as _rm_r
from mirage.core.redis.fs.rmdir import rmdir as _rmdir
from mirage.core.redis.fs.set_attrs import set_attrs as _set_attrs
from mirage.core.redis.fs.stat import stat as _stat
from mirage.core.redis.fs.stream import read_stream as _read_stream
from mirage.core.redis.fs.truncate import truncate as _truncate
from mirage.core.redis.fs.unlink import unlink as _unlink
from mirage.core.redis.fs.write import batch_write as _batch_write
from mirage.core.redis.fs.write import write as _write
from mirage.core.redis.location import server_location
from mirage.errors.types import QuotaExceededError
from mirage.io.types import ByteSource
from mirage.types import (
    CapacityResult,
    FileRead,
    FileStat,
    FileType,
    PathSpec,
    VFSName,
)
from mirage.utils.path import norm
from mirage.vfs.base import BaseVFS
from mirage.vfs.capacity import Charge, charge, charge_batch, storage_usage
from mirage.vfs.redis.constants import SCAN_COUNT
from mirage.vfs.redis.store import RedisStore, escape_glob
from mirage.vfs.secrets import REDACTED_SECRET
from mirage.vfs.types import BatchStream

try:
    import redis as sync_redis
except ImportError as _err:
    raise ImportError(
        "RedisVFS requires the 'redis' extra. "
        "Install with: pip install mirage-ai[redis]"
    ) from _err


class RedisVFS(BaseVFS):
    accessor: RedisAccessor
    name: str = VFSName.REDIS
    # byte store: stat() sizes every file from metadata
    sizes_always_known: bool = True
    index_ttl: float = 0

    reads_ranges: bool = True
    local: bool = True

    def __init__(
        self,
        url: str = "redis://localhost:6379/0",
        key_prefix: str = "mirage:fs:",
        capacity: int | str | None = None,
    ) -> None:
        """Args:
        url (str): the Redis server.
        key_prefix (str): the prefix every key of the mount starts with.
        capacity (int | str | None): the most bytes the mount's files may
            hold, a size like ``100MB`` or a count of bytes; None for no
            limit. Counted at the first write or ``df``; a writer in
            another process is counted at the next ``df``.
        """
        super().__init__()
        self.url = url
        self.key_prefix = key_prefix
        self._store = RedisStore(url=url, key_prefix=key_prefix)
        self.accessor = RedisAccessor(self._store)
        self.usage = storage_usage(self.name, capacity)

    def _charge(self, path: PathSpec) -> AbstractAsyncContextManager[Charge]:
        return charge(
            self.usage,
            path,
            partial(_size_of, self.accessor),
            partial(_count, self.accessor),
        )

    @property
    def reuses_listing_stats(self) -> bool:
        return getattr(self.stat, "__func__", None) is RedisVFS.stat

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return await _readdir(self.accessor, path)

    async def confirm_listing_stats(
        self, path: PathSpec, rows: Sequence[FileStat]
    ) -> bool:
        if not await super().confirm_listing_stats(path, rows):
            return False
        # STRLEN cannot tell an empty file from a key lost after SCAN.
        # Check the same membership and existence grants as stat_at.
        base = norm(path.mount_path).rstrip("/")
        try:
            return await self._store.confirm_files(
                [f"{base}/{row.name}" for row in rows]
            )
        except (sync_redis.exceptions.RedisError, PermissionError):
            # Point stats report errors against the affected child.
            return False

    def listed_stat(self, row: FileStat) -> FileStat | None:
        # A descendant key alone can imply a directory in readdir.
        if row.type is FileType.DIRECTORY:
            return None
        return super().listed_stat(row)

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

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        inline_bytes: int | None = None,
    ) -> BatchStream[FileRead]:
        # A single whole file reads as fast alone, and a file too big for
        # the batch then costs no stat round trip.
        if first_lines is None and last_lines is None and len(paths) < 2:
            return None
        return _read_many(
            self.accessor, paths, first_lines, last_lines, inline_bytes
        )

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
    ) -> None:
        async with self._charge(path) as held:
            await _write(self.accessor, path, held.stream(data), atomic=atomic)

    async def batch_write(self, files: list[tuple[PathSpec, bytes]]) -> None:
        async with charge_batch(
            self.usage,
            [
                (spec, len(data), partial(_size_of, self.accessor, spec))
                for spec, data in files
            ],
            partial(_count, self.accessor),
        ):
            await _batch_write(self.accessor, files)

    async def append(self, path: PathSpec, data: ByteSource) -> None:
        async with self._charge(path) as held:
            await _write(
                self.accessor,
                path,
                held.stream(data, append=True),
                append=True,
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
        """The mount's own quota when capped, counted afresh so a writer in
        another process shows; else the server's memory."""
        if self.usage is not None:
            self.usage.stale()
            await self.usage.counted(partial(_count, self.accessor))
            return self.usage.report()
        return await _capacity(self.accessor)

    def storage_location(self) -> str:
        # Keys are {prefix}file:{path}, so only an identical prefix shares
        # them: it is escaped whole so a "/" in it never meets the path.
        prefix = quote(self.key_prefix, safe="!'()*")
        return f"{self.name}:{server_location(self.url)}:{prefix}"

    def get_state(self) -> dict[str, Any]:
        prefix = self._store._prefix
        url = self._store._url
        client = sync_redis.Redis.from_url(url)
        try:
            files: dict[str, bytes] = {}
            file_pattern = f"{escape_glob(prefix)}file:*"
            strip = len(f"{prefix}file:")
            for key in client.scan_iter(file_pattern, count=SCAN_COUNT):
                if isinstance(key, bytes):
                    key = key.decode()
                # redis-py's sync client is typed with an async-or-sync
                # union (ResponseT); this path is sync, so narrow it.
                data = cast("bytes | None", client.get(key))
                if data is not None:
                    files[key[strip:]] = data
            dir_key = f"{prefix}dir"
            members = cast("set[bytes]", client.smembers(dir_key))
            dirs = sorted(
                m.decode() if isinstance(m, bytes) else m for m in members
            )
            attrs: dict[str, dict[str, str]] = {}
            attrs_pattern = f"{escape_glob(prefix)}attrs:*"
            astrip = len(f"{prefix}attrs:")
            for key in client.scan_iter(attrs_pattern, count=SCAN_COUNT):
                if isinstance(key, bytes):
                    key = key.decode()
                raw = cast("dict[bytes, bytes]", client.hgetall(key))
                attrs[key[astrip:]] = {
                    (k.decode() if isinstance(k, bytes) else k): (
                        v.decode() if isinstance(v, bytes) else v
                    )
                    for k, v in raw.items()
                }
            modified: dict[str, str] = {}
            mod_pattern = f"{escape_glob(prefix)}modified:*"
            mstrip = len(f"{prefix}modified:")
            for key in client.scan_iter(mod_pattern, count=SCAN_COUNT):
                if isinstance(key, bytes):
                    key = key.decode()
                val = cast("bytes | None", client.get(key))
                if val is not None:
                    modified[key[mstrip:]] = (
                        val.decode() if isinstance(val, bytes) else val
                    )
        finally:
            client.close()
        return {
            "type": self.name,
            "config": {
                "url": REDACTED_SECRET,
                "key_prefix": prefix,
                **(
                    {"capacity": self.usage.limit}
                    if self.usage is not None
                    else {}
                ),
            },
            "key_prefix": prefix,
            "files": files,
            "dirs": dirs,
            "attrs": attrs,
            "modified": modified,
        }

    def load_state(self, state: dict[str, Any]) -> None:
        files = state.get("files", {})
        dirs = state.get("dirs", ["/"])
        prefix = self._store._prefix
        client = sync_redis.Redis.from_url(self._store._url)
        try:
            pipe = client.pipeline()
            for p, data in files.items():
                pipe.set(f"{prefix}file:{p}", data)
            for d in dirs:
                pipe.sadd(f"{prefix}dir", d)
            for p, fields in state.get("attrs", {}).items():
                if fields:
                    pipe.hset(f"{prefix}attrs:{p}", mapping=fields)
            for p, ts in state.get("modified", {}).items():
                pipe.set(f"{prefix}modified:{p}", ts)
            pipe.execute()
        finally:
            client.close()
        if self.usage is not None:
            self.usage.stale()

    async def close(self) -> None:
        if self._closed:
            return
        await self._store.close()
        await super().close()
