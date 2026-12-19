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

from mirage.accessor.dropbox import DropboxAccessor
from mirage.cache.context import (
    condition_version,
    native_condition,
    require_supported,
    write_condition,
)
from mirage.cache.types import AbsentWrite, ReplaceRequest, WriteCondition
from mirage.core.dropbox.api import lookup, refused
from mirage.core.dropbox.client import DropboxApiError, dropbox_upload
from mirage.core.dropbox.constants import CONDITION_SUPPORT
from mirage.core.dropbox.fingerprint import live_of
from mirage.core.dropbox.paths import check_path, dropbox_path_of
from mirage.core.dropbox.readdir import stat_from_entry
from mirage.io.spool import ByteSpool, size_of
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource
from mirage.observe.context import record, start_op
from mirage.types import FileStat, PathSpec
from mirage.utils.upload import upload_stat


async def write(
    accessor: DropboxAccessor, path: PathSpec, data: ByteSource | ByteSpool
) -> FileStat | None:
    """Upload a body, using a session past ``SIMPLE_UPLOAD_MAX``.

    A held version costs one get_metadata and goes out as the file's rev
    in ``update`` mode.

    Args:
        accessor (DropboxAccessor): Dropbox accessor.
        path (PathSpec): target path.
        data (ByteSource | ByteSpool): file content; a stream is spooled
            first, as its size picks the upload.

    Returns:
        FileStat | None: the stored file's stat, None for a reply that
            names none.
    """
    if not isinstance(data, (bytes, ByteSpool)):
        async with ByteSpool() as spool:
            await spool.fill(data)
            return await write(accessor, path, spool)
    cond = await write_condition(path, "put")
    await check_path(accessor, path)
    require_supported(CONDITION_SUPPORT, "dropbox", path, "put", cond)
    return await upload_prepared(accessor, path, data, cond)


async def replace(
    accessor: DropboxAccessor, request: ReplaceRequest
) -> FileStat | None:
    try:
        await check_path(accessor, request.path)
        require_supported(
            CONDITION_SUPPORT,
            "dropbox",
            request.path,
            "put",
            request.condition,
        )
    except BaseException:
        await close_quietly(request.body)
        raise
    if isinstance(request.body, bytes):
        return await upload_prepared(
            accessor, request.path, request.body, request.condition
        )
    async with ByteSpool() as spool:
        await spool.fill(request.body)
        return await upload_prepared(
            accessor, request.path, spool, request.condition
        )


async def upload_prepared(
    accessor: DropboxAccessor,
    path: PathSpec,
    data: bytes | ByteSpool,
    cond: WriteCondition,
) -> FileStat | None:
    tm = accessor.token_manager
    api_path = dropbox_path_of(accessor, path)
    rev = None
    if condition_version(cond):
        live = live_of(await lookup(tm, api_path))
        rev = await native_condition(path, cond, live, "put")
    timer = start_op()
    try:
        entry = await dropbox_upload(
            tm, api_path, data, rev, add=isinstance(cond, AbsentWrite)
        )
    except DropboxApiError as exc:
        raise (await refused(path, exc, cond, rev)) or exc
    stored = upload_stat(entry, stat_from_entry, path.virtual)
    record(
        "write",
        path.virtual,
        "dropbox",
        size_of(data),
        timer,
        fingerprint=None if stored is None else stored.fingerprint,
    )
    return stored
