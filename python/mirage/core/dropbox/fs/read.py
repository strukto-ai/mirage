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

from collections.abc import AsyncIterator, Mapping

from mirage.accessor.dropbox import DropboxAccessor
from mirage.cache.context import publish_read, writes_conditioned
from mirage.core.dropbox.client import (
    DropboxApiError,
    dropbox_download,
    dropbox_download_stream,
)
from mirage.core.dropbox.constants import (
    MISS_SUMMARIES,
    NOT_FILE_SUMMARY,
    RESULT_HEADER,
)
from mirage.core.dropbox.fingerprint import result_of, result_token
from mirage.core.dropbox.paths import (
    check_path,
    dropbox_path_of,
    spelled_otherwise,
)
from mirage.core.hierarchy.probe import file_entry
from mirage.errors.fs import StaleReadError, eisdir, enoent
from mirage.observe.context import record, record_stream, start_op
from mirage.types import FileStat, PathSpec
from mirage.utils.ranges import window_for


def _refusal(path: PathSpec, exc: DropboxApiError) -> OSError | None:
    """What a download Dropbox refused means, or None.

    Only a miss is ENOENT (a file the listing named that is gone) and a
    folder's path EISDIR; any other refusal (restricted_content, a 5xx)
    names a file that may exist, and is raised as Dropbox sent it.

    Args:
        path (PathSpec): the path read.
        exc (DropboxApiError): the download's error.
    """
    if exc.status != 409:
        return None
    if exc.summary.startswith(MISS_SUMMARIES):
        return enoent(path.virtual)
    if exc.summary.startswith(NOT_FILE_SUMMARY):
        return eisdir(path.virtual)
    return None


async def read(
    accessor: DropboxAccessor,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
    entry: FileStat | None = None,
    version: str | None = None,
) -> bytes:
    """Read a file, optionally only a byte range of it.

    Args:
        accessor (DropboxAccessor): Dropbox accessor.
        path (PathSpec): the path to read.
        offset (int): first byte to read.
        size (int | None): how many bytes, or None for the rest.
        entry (FileStat | None): what is at the path.
        version (str | None): the content hash the bytes must come from;
            None pins nothing.
    """
    row = file_entry(path, entry)
    return await read_by_path(accessor, path, offset, size, version, row)


async def read_by_path(
    accessor: DropboxAccessor,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
    version: str | None = None,
    entry: FileStat | None = None,
) -> bytes:
    """Read an exactly spelled path without requiring a listing entry.

    Rewrites use the same spelling guard as uploads, so treating an alias
    as absent cannot turn a truncate into an overwrite of another name.
    The download names the file's content hash, on a window too, so a
    ``version`` the file no longer is fails the read (EIO), as an S3
    window sent with ``If-Match`` does.

    Args:
        accessor (DropboxAccessor): Dropbox accessor.
        path (PathSpec): the path to read.
        offset (int): first byte to read.
        size (int | None): how many bytes, or None for the rest.
        version (str | None): the content hash the bytes must come from;
            None pins nothing.
        entry (FileStat | None): what is at the path, when it is known.
    """
    await check_path(accessor, path, entry)
    window = window_for(offset, size)
    timer = start_op()
    try:
        data, result = await dropbox_download(
            accessor.token_manager, dropbox_path_of(accessor, path), window
        )
    except DropboxApiError as exc:
        refusal = _refusal(path, exc)
        if refusal is not None:
            raise refusal from exc
        raise
    answered = result_of(result)
    token = result_token(answered)
    record(
        "read", path.virtual, "dropbox", len(data), timer, fingerprint=token
    )
    if spelled_otherwise(path, answered):
        raise enoent(path.virtual)
    if version is not None and token is not None and token != version:
        raise StaleReadError(path)
    if window is None and writes_conditioned():
        publish_read(path.virtual, data, token)
    return data


async def read_stream(
    accessor: DropboxAccessor,
    path: PathSpec,
    entry: FileStat | None = None,
) -> AsyncIterator[bytes]:
    """Stream a file, stamped with its content_hash.

    Args:
        accessor (DropboxAccessor): Dropbox accessor.
        path (PathSpec): the path to read.
        entry (FileStat | None): what is at the path.
    """
    await check_path(accessor, path, file_entry(path, entry))
    rec = record_stream("read", path.virtual, "dropbox")

    def stamp(headers: Mapping[str, str]) -> None:
        answered = result_of(headers.get(RESULT_HEADER.lower()))
        if spelled_otherwise(path, answered):
            raise enoent(path.virtual)
        if rec is not None:
            rec.fingerprint = result_token(answered)

    try:
        async for chunk in dropbox_download_stream(
            accessor.token_manager,
            dropbox_path_of(accessor, path),
            on_response=stamp,
        ):
            if rec is not None:
                rec.bytes += len(chunk)
            yield chunk
    except DropboxApiError as exc:
        refusal = _refusal(path, exc)
        if refusal is not None:
            raise refusal from exc
        raise
    if rec is not None:
        rec.complete = True
