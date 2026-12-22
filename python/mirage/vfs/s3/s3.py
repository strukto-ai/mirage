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

import os
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any
from urllib.parse import urlparse

from mirage.accessor.s3 import S3Accessor
from mirage.cache.types import ConditionSupport, ReplaceRequest
from mirage.core.generic.rewrite import append_by_streamed_rewrite
from mirage.core.s3.constants import (
    AWS_DOMAINS,
    CONCURRENT_READS,
    CONDITION_SUPPORT,
    CUSTOM_CONDITION_SUPPORT,
    MD5_ETAG_STORES,
)
from mirage.core.s3.fs.checksum import checksum as _checksum
from mirage.core.s3.fs.copy import copy as _copy
from mirage.core.s3.fs.copy import copy_from as _copy_from
from mirage.core.s3.fs.create import create as _create
from mirage.core.s3.fs.exists import exists as _exists
from mirage.core.s3.fs.mkdir import mkdir as _mkdir
from mirage.core.s3.fs.read import read as _read
from mirage.core.s3.fs.read import read_many as _read_many
from mirage.core.s3.fs.readdir import read_tree as _read_tree
from mirage.core.s3.fs.readdir import readdir as _readdir
from mirage.core.s3.fs.readdir import readdir_for_stat as _readdir_for_stat
from mirage.core.s3.fs.readdir import walk_tree as _walk_tree
from mirage.core.s3.fs.rename import rename as _rename
from mirage.core.s3.fs.rm import rm_r as _rm_r
from mirage.core.s3.fs.rmdir import rmdir as _rmdir
from mirage.core.s3.fs.stat import stat as _stat
from mirage.core.s3.fs.stream import DEFAULT_CHUNK_SIZE
from mirage.core.s3.fs.stream import read_stream as _read_stream
from mirage.core.s3.fs.truncate import truncate as _truncate
from mirage.core.s3.fs.unlink import unlink as _unlink
from mirage.core.s3.fs.write import replace as _replace
from mirage.core.s3.fs.write import write as _write
from mirage.errors.fs import eisdir, exdev
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileRead, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS
from mirage.vfs.s3.config import S3Config
from mirage.vfs.types import BatchStream, ReadDirOptions


def _aws_endpoint(endpoint: str) -> bool:
    host = urlparse(endpoint).hostname or ""
    return any(
        host == domain or host.endswith("." + domain) for domain in AWS_DOMAINS
    )


def _declared_endpoint(config: S3Config) -> str | None:
    """The endpoint a mount declares, for its write-condition row.

    The config's, else ``AWS_ENDPOINT_URL_S3`` or ``AWS_ENDPOINT_URL``
    unless ``AWS_IGNORE_CONFIGURED_ENDPOINT_URLS`` is true. An endpoint
    set only in an AWS profile is not read.

    Args:
        config (S3Config): the mount's config.
    """
    if config.endpoint_url:
        return config.endpoint_url
    env = os.environ
    if env.get("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "").lower() == "true":
        return None
    return (
        env.get("AWS_ENDPOINT_URL_S3") or env.get("AWS_ENDPOINT_URL") or None
    )


class S3VFS(BaseVFS):
    accessor: S3Accessor
    name: str = VFSName.S3
    # byte store: stat() sizes every file from metadata
    sizes_always_known: bool = True
    caches_reads: bool = True
    concurrent_reads: int = CONCURRENT_READS
    supports_snapshot: bool = True
    # stat and read both stamp the ETag, so the gate compares like with
    # like. Inherited by every S3AliasVFS provider.
    read_revalidatable: bool = True

    reads_ranges: bool = True
    individual_stat_requests: bool = True

    @property
    def _pins_ranges(self) -> bool:
        return getattr(self.read, "__func__", None) is S3VFS.read

    @property
    def _read_proves_file(self) -> bool:
        return getattr(self.read, "__func__", None) is S3VFS.read

    @property
    def _windowed_batches_only(self) -> bool:
        return getattr(self.read_many, "__func__", None) is S3VFS.read_many

    def __init__(self, config: S3Config) -> None:
        super().__init__()
        self.config = config
        self._endpoint = _declared_endpoint(config)
        pinned = (
            config.model_copy(update={"endpoint_url": self._endpoint})
            if self._endpoint and not config.endpoint_url
            else config
        )
        self.accessor = S3Accessor(pinned)

    @property
    def condition_support(self) -> ConditionSupport:
        endpoint = self.resolved_endpoint()
        if self.name == "minio" or (
            self.name == "s3" and endpoint and not _aws_endpoint(endpoint)
        ):
            return CUSTOM_CONDITION_SUPPORT
        return CONDITION_SUPPORT

    async def _replace(self, request: ReplaceRequest) -> FileStat | None:
        return await _replace(self.accessor, request)

    def resolved_endpoint(self) -> str | None:
        """The endpoint this mount's writes go to.

        One declared when the mount was built is fixed, and the client is
        pinned to it. Without one, it is the endpoint the running loop's
        client opened with, and before that client opens, the environment,
        which it will read. Mirrors TS ``resolvedEndpoint``, whose client
        opens for each op.
        """
        if self._endpoint:
            return self._endpoint
        client = self.accessor.open_client()
        if client is not None:
            return str(client.meta.endpoint_url)
        return _declared_endpoint(self.config)

    @property
    def reuses_listing_stats(self) -> bool:
        return getattr(self.stat, "__func__", None) is S3VFS.stat

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> list[FileStat] | DirListing:
        listing = _readdir_for_stat if options.stat_children else _readdir
        return await listing(self.accessor, path, options.limit)

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
        version: str | None = None,
        *,
        consume_all: bool = False,
        check_remaining: Callable[[int], None] | None = None,
    ) -> ByteSource:
        # The root names no object: a GET of the bare bucket answers its
        # listing.
        if not path.mount_path.strip("/"):
            raise eisdir(path)
        if not offset and size is None:
            # A pipe copy keeps ranged chunk boundaries even on a whole GET.
            pipe_copy = check_remaining is not None
            return _read_stream(
                self.accessor,
                path,
                chunk_size=DEFAULT_CHUNK_SIZE if pipe_copy else None,
                consume_all=consume_all,
                check_remaining=None if consume_all else check_remaining,
            )
        return await _read(self.accessor, path, offset, size, version)

    async def stat(self, path: PathSpec) -> FileStat:
        return await _stat(self.accessor, path)

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        inline_bytes: int | None = None,
    ) -> BatchStream[FileRead]:
        # Whole reads are declined: the size comes only with the GET (or
        # an extra HEAD), so a file too big for the batch would download
        # for nothing.
        if first_lines is None and last_lines is None:
            return None
        return _read_many(
            self.accessor,
            paths,
            first_lines,
            last_lines,
            inline_bytes,
            self.concurrent_reads,
        )

    async def copy_from(
        self, source: BaseVFS, src: PathSpec, dst: PathSpec
    ) -> None:
        if not isinstance(source, S3VFS):
            raise exdev(dst)
        await _copy_from(self.accessor, source.accessor, src, dst)

    async def checksum(self, path: PathSpec, algorithm: str) -> str | None:
        if self.name not in MD5_ETAG_STORES:
            return None
        aws = self.name == VFSName.S3 and not self._endpoint
        return await _checksum(self.accessor, path, algorithm, aws)

    async def exists(self, path: PathSpec) -> bool:
        return await _exists(self.accessor, path)

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        return await _read_tree(self.accessor, path, limit)

    def walk_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> AsyncIterator[list[tuple[str, FileStat]]]:
        return _walk_tree(self.accessor, path, limit)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> FileStat | None:
        return await _write(self.accessor, path, data)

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
        # Endpoint, bucket and key prefix pin the object namespace. The
        # endpoint matters because the same bucket name on two providers
        # (AWS vs MinIO vs R2) is two different stores, so it, not an
        # alias's name, tells them apart: an s3 mount and a minio mount of
        # one endpoint and bucket are one store. The prefix joins
        # path-like so two mounts whose prefixes nest still resolve to
        # one key once the mount-relative path is appended.
        cfg = self.config
        prefix = (cfg.key_prefix or "").strip("/")
        base = f"{VFSName.S3}:{cfg.endpoint_url or 'aws'}:{cfg.bucket}"
        return f"{base}/{prefix}" if prefix else base

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
