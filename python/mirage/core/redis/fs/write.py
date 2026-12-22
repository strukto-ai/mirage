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
from contextlib import aclosing

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.fs.dest import check_dest_parents, check_write_target
from mirage.errors.fs import fs_error
from mirage.errors.types import FsCondition
from mirage.io.cooperative import chunks
from mirage.io.types import ByteSource, materialize
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.dates import now_iso
from mirage.utils.path import norm
from mirage.vfs.redis.constants import STAGE_BYTES

logger = logging.getLogger(__name__)


async def _land_staged(
    accessor: RedisAccessor, path_spec: PathSpec, p: str, data: ByteSource
) -> int:
    """Replace a file's bytes with a stream that shows nothing until it
    has ended whole, without holding it: its blocks of ``STAGE_BYTES``
    go to a stage key,
    which one script then renames over the file's, as a temporary file
    is renamed over it. A stage a failure leaves goes at once; one a
    crash leaves expires. The bytes the file holds. Mirrors TypeScript's
    ``landStaged``.

    Args:
        accessor (RedisAccessor): the Redis store.
        path_spec (PathSpec): the file.
        p (str): its normalized mount path.
        data (ByteSource): the stream, consumed once.
    """
    store = accessor.store
    stage = await store.open_stage(p)
    size = 0
    pending = bytearray()
    try:
        async with aclosing(chunks(data)) as source:
            async for chunk in source:
                pending.extend(chunk)
                if len(pending) >= STAGE_BYTES:
                    if not await store.append_stage(stage, bytes(pending)):
                        raise fs_error(path_spec, FsCondition.EIO)
                    size += len(pending)
                    pending.clear()
        if pending and not await store.append_stage(stage, bytes(pending)):
            raise fs_error(path_spec, FsCondition.EIO)
        size += len(pending)
        if not await store.commit_stage(stage, p, now_iso(), size):
            raise fs_error(path_spec, FsCondition.EIO)
    except BaseException:
        try:
            await store.drop_stage(stage)
        except Exception as exc:
            logger.debug("could not drop the stage of a failed write: %s", exc)
        raise
    return size


async def write(
    accessor: RedisAccessor,
    path_spec: PathSpec,
    data: ByteSource,
    append: bool = False,
    atomic: bool = False,
) -> None:
    """Replace a file's bytes, or add them to its end.

    Bytes land at once. A replacing stream under ``atomic`` goes to a
    stage key, renamed over the file's once it ends (``_land_staged``).
    Any other stream lands as it arrives, so a reader watches
    the file grow: a replacement at its own position (``SETRANGE``), as
    an open file's offset keeps it. An append goes at the file's end
    (``APPEND``, which also creates a missing one), so another appender's
    bytes stay, and one that brings nothing leaves an existing file as it
    was (``true >> f``).

    Args:
        accessor (RedisAccessor): the Redis store.
        path_spec (PathSpec): the destination.
        data (ByteSource): bytes consumed once.
        append (bool): append instead of replacing.
        atomic (bool): stage a stream until successful EOF.
    """
    path = path_spec.mount_path
    store = accessor.store
    timer = start_op()
    p = norm(path)
    await check_dest_parents(store, path_spec, p)
    await check_write_target(store, path_spec, p)
    op = "append" if append else "write"
    if atomic and not append and not isinstance(data, bytes):
        size = await _land_staged(accessor, path_spec, p, data)
        record(op, path_spec.virtual, "redis", size, timer)
        return
    if isinstance(data, bytes) or atomic:
        whole = await materialize(data)
        if not append:
            await store.set_file(p, whole)
        elif whole or not await store.has_file(p):
            await store.append_file(p, whole)
        else:
            return
        await store.set_modified(p, now_iso())
        record(op, path_spec.virtual, "redis", len(whole), timer)
        return
    if not append:
        await store.set_file(p, b"")
        await store.set_modified(p, now_iso())
    elif not await store.has_file(p):
        await store.append_file(p, b"")
        await store.set_modified(p, now_iso())
    size = 0
    # TODO(MIRAGE-33): 1 MiB SETRANGEs, one timestamp each; native pwrite.
    async with aclosing(chunks(data)) as source:
        async for chunk in source:
            if not chunk:
                continue
            if append:
                await store.append_file(p, chunk)
            else:
                await store.set_file_range(p, size, chunk)
            await store.set_modified(p, now_iso())
            size += len(chunk)
    record(op, path_spec.virtual, "redis", size, timer)


async def batch_write(
    accessor: RedisAccessor, files: list[tuple[PathSpec, bytes]]
) -> None:
    """Replace several whole files in one ``MULTI``/``EXEC``.

    Every file is checked first (its parents, what is in its place), so
    a refusal sends nothing; then every file's bytes and modification
    time go in one transaction, which a reader sees whole or not at all.

    Args:
        accessor (RedisAccessor): the Redis store.
        files (list[tuple[PathSpec, bytes]]): each file with its whole
            content; no path twice.
    """
    store = accessor.store
    timer = start_op()
    keys = [norm(spec.mount_path) for spec, _ in files]
    for (spec, _), p in zip(files, keys, strict=True):
        await check_dest_parents(store, spec, p)
        await check_write_target(store, spec, p)
    await store.set_files(
        [(p, data) for (_, data), p in zip(files, keys, strict=True)],
        now_iso(),
    )
    for spec, data in files:
        record("write", spec.virtual, "redis", len(data), timer)
