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

from mirage.accessor.box import BoxAccessor
from mirage.cache.context import (
    native_condition,
    require_supported,
    write_condition,
    writes_conditioned,
)
from mirage.cache.types import (
    AbsentWrite,
    AnyWrite,
    ReplaceRequest,
    WriteCondition,
)
from mirage.core.box.api import refused, upload_file_version, upload_new_file
from mirage.core.box.client import BoxApiError
from mirage.core.box.constants import CONDITION_SUPPORT, CONFLICT_STATUS
from mirage.core.box.fingerprint import live_of
from mirage.core.box.fs.readdir import stat_from_item
from mirage.core.box.resolve import (
    item_of,
    live_item,
    live_item_of,
    live_parent_folder,
    parent_folder,
    path_parts,
)
from mirage.errors.fs import eisdir
from mirage.io.spool import ByteSpool, size_of
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource
from mirage.observe.context import record, start_op
from mirage.types import FileStat, FileType, JsonValue, PathSpec
from mirage.utils.upload import upload_stat


async def _upload_new(
    accessor: BoxAccessor,
    path: PathSpec,
    data: bytes | ByteSpool,
    folder_id: str,
) -> JsonValue:
    """Upload ``data`` as a new file at ``path``, plainly.

    The listing named nothing there; Box holding a file by that name now
    means the listing is older than it, so the file found live gets a new
    version, as a write to a listed file would.

    Args:
        accessor (BoxAccessor): Box accessor.
        path (PathSpec): target path.
        data (bytes): file content.
        folder_id (str): the folder the file lands in.
    """
    tm = accessor.token_manager
    try:
        return await upload_new_file(tm, folder_id, path_parts(path)[-1], data)
    except BoxApiError as exc:
        if exc.status != CONFLICT_STATUS or exc.conflict not in (None, "file"):
            raise
        found = await live_item(accessor, path, None)
        if found is None or found.get("type") != "file":
            raise
        return await upload_file_version(
            tm, found["id"], found["name"], data, None
        )


async def write(
    accessor: BoxAccessor,
    path: PathSpec,
    data: ByteSource | ByteSpool,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> FileStat | None:
    """Upload a new file, or a new version of an existing one.

    A held version goes out as the file's etag.

    Args:
        accessor (BoxAccessor): Box accessor.
        path (PathSpec): target path.
        data (ByteSource | ByteSpool): file content; a stream is spooled
            first, as an upload sends its length.
        entry (FileStat | None): what is at the path.
        parent (FileStat | None): what is at its parent path.

    Returns:
        FileStat | None: the stored file's stat, None for a reply that
            names none.
    """
    if not isinstance(data, (bytes, ByteSpool)):
        async with ByteSpool() as spool:
            await spool.fill(data)
            return await write(accessor, path, spool, entry, parent)
    parts = path_parts(path)
    if not parts or (entry is not None and entry.type is FileType.DIRECTORY):
        raise eisdir(path.virtual)
    cond = await write_condition(path, "put")
    require_supported(CONDITION_SUPPORT, "box", path, "put", cond)
    return await upload_prepared(accessor, path, data, cond, entry, parent)


async def replace(
    accessor: BoxAccessor,
    request: ReplaceRequest,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> FileStat | None:
    try:
        require_supported(
            CONDITION_SUPPORT, "box", request.path, "put", request.condition
        )
    except BaseException:
        await close_quietly(request.body)
        raise
    if not path_parts(request.path) or (
        entry is not None and entry.type is FileType.DIRECTORY
    ):
        await close_quietly(request.body)
        raise eisdir(request.path.virtual)
    if isinstance(request.body, bytes):
        return await upload_prepared(
            accessor,
            request.path,
            request.body,
            request.condition,
            entry,
            parent,
        )
    async with ByteSpool() as spool:
        await spool.fill(request.body)
        return await upload_prepared(
            accessor, request.path, spool, request.condition, entry, parent
        )


async def upload_prepared(
    accessor: BoxAccessor,
    path: PathSpec,
    data: bytes | ByteSpool,
    cond: WriteCondition,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> FileStat | None:
    tm = accessor.token_manager
    timer = start_op()
    # What is there now: the listed row can be older than the path's file,
    # and older than the read a held version came from. A create needs no
    # look: it goes out as a new file, which Box refuses while one by that
    # name is there.
    creates = isinstance(cond, AbsentWrite)
    existing = (
        None
        if creates
        else await live_item(accessor, path, item_of(entry))
        if writes_conditioned() or not isinstance(cond, AnyWrite)
        else await live_item_of(accessor, path, entry)
    )
    etag = (
        None
        if creates
        else await native_condition(path, cond, live_of(existing), "put")
    )
    try:
        if existing is not None and existing.get("type") == "file":
            # Overwrite uploads a new version under the same id, keeping
            # Box's own name so a box-native file isn't renamed with the
            # vfs suffix.
            reply = await upload_file_version(
                tm, existing["id"], existing["name"], data, etag
            )
        elif isinstance(cond, AnyWrite) and not writes_conditioned():
            reply = await _upload_new(
                accessor, path, data, parent_folder(accessor, path, parent)
            )
        else:
            reply = await upload_new_file(
                tm,
                await live_parent_folder(accessor, path, parent),
                path_parts(path)[-1],
                data,
            )
    except BoxApiError as exc:
        raise (await refused(path, exc, cond, etag)) or exc
    entries = reply.get("entries") if isinstance(reply, dict) else None
    item = entries[0] if isinstance(entries, list) and entries else None
    stored = upload_stat(item, stat_from_item, path.virtual)
    token = None if stored is None else stored.fingerprint
    record(
        "write",
        path.virtual,
        "box",
        size_of(data),
        timer,
        fingerprint=token,
    )
    return stored
