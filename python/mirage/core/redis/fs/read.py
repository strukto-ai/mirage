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
from collections.abc import AsyncIterator, Sequence

from mirage.accessor.redis import RedisAccessor
from mirage.core.generic.constants import LINE_WINDOW
from mirage.core.generic.lines import leading_lines, trailing_lines
from mirage.core.redis.fs.dest import lookup_error
from mirage.core.redis.fs.stat import key_stats
from mirage.errors.fs import eisdir
from mirage.observe.context import record, record_stream, start_op
from mirage.types import FileRead, PathSpec
from mirage.utils.path import norm

logger = logging.getLogger(__name__)


async def read(
    accessor: RedisAccessor,
    path_spec: PathSpec,
    offset: int = 0,
    size: int | None = None,
) -> bytes:
    """Read a file, optionally only a byte range of it.

    Args:
        accessor (RedisAccessor): Redis accessor.
        path_spec (PathSpec): the path to read.
        offset (int): first byte to read.
        size (int | None): how many bytes, or None for the rest.
    """
    virtual = path_spec.virtual
    path = path_spec.mount_path
    store = accessor.store
    timer = start_op()
    key = norm(path)
    if offset or size is not None:
        data = await store.get_file_range(key, offset, size)
    else:
        data = await store.get_file(key)
    if data is None:
        if await store.has_dir(key):
            raise eisdir(path_spec)
        raise await lookup_error(store, path_spec, key)
    record("read", virtual, "redis", len(data), timer)
    return data


async def batch_read(
    accessor: RedisAccessor,
    paths: list[PathSpec],
    limit: int,
    room: int | None = None,
) -> dict[str, bytes]:
    """Several whole files by virtual path, in one round trip whatever
    their number (``RedisStore.get_files``): one that is absent, empty or
    no file, one longer than ``limit``, and one that does not fit in
    ``room`` beside the files read before it is left out for its own read
    to meet. A path named twice is read once. Each file read is recorded
    as a whole streamed read records it.

    Args:
        accessor (RedisAccessor): Redis accessor.
        paths (list[PathSpec]): the files, all on this mount.
        limit (int): the most bytes worth fetching for one file.
        room (int | None): the most bytes the files read may come to
            together, None for no bound.
    """
    files = list({p.virtual: p for p in paths}.values())
    found = await accessor.store.get_files(
        [norm(p.mount_path) for p in files], limit, room
    )
    read: dict[str, bytes] = {}
    for spec, data in zip(files, found, strict=True):
        if data is None:
            continue
        rec = record_stream("read", spec.virtual, "redis")
        if rec is not None:
            rec.bytes = len(data)
            rec.complete = True
        read[spec.virtual] = data
    return read


async def read_many(
    accessor: RedisAccessor,
    paths: Sequence[PathSpec],
    first_lines: int | None,
    last_lines: int | None,
    inline_bytes: int | None,
) -> AsyncIterator[FileRead]:
    """Read many files for ``BaseVFS.read_many`` in two round trips,
    fetching only bytes a row keeps.

    The first gets every stat (``key_stats``); a stat request stops
    there. The second reads the files that fit in ``inline_bytes``:
    whole values (``RedisStore.get_files``) or a ``LINE_WINDOW`` slice
    of each value still at its stat's length (``RedisStore.get_windows``).
    A file that changed since its stat is skipped. Empty files,
    directories, missing paths and every file of a failed call are left
    to the ordinary read.

    Args:
        accessor (RedisAccessor): Redis accessor.
        paths (Sequence[PathSpec]): the files, all on this mount.
        first_lines (int | None): only the first N lines; 0 for the stat.
        last_lines (int | None): only the last N lines.
        inline_bytes (int | None): the most bytes the files read may come
            to together, None for no bound.
    """
    files = list({p.virtual: p for p in paths}.values())
    keys = [norm(p.mount_path) for p in files]
    try:
        stats = await key_stats(accessor.store, [(key, False) for key in keys])
    except Exception as exc:
        _leave(len(files), exc)
        return
    sized = [
        (path, key, stat)
        for path, key, stat in zip(files, keys, stats, strict=True)
        if stat.size
    ]
    if first_lines == 0:
        for path, _, stat in sized:
            yield FileRead(path, b"", stat)
        return
    whole = first_lines is None and last_lines is None
    left = inline_bytes
    chosen = []
    for path, key, stat in sized:
        size = stat.size or 0
        take = size if whole else min(size, LINE_WINDOW)
        if left is not None:
            if take > left:
                continue
            left -= take
        chosen.append((path, key, stat))
    if not chosen:
        return
    names = [key for _, key, _ in chosen]
    lengths = [stat.size or 0 for _, _, stat in chosen]
    try:
        if whole:
            found = await accessor.store.get_files(
                names, max(lengths), inline_bytes
            )
        else:
            windows = await accessor.store.get_windows(
                names,
                0 if first_lines is not None else -LINE_WINDOW,
                LINE_WINDOW,
                lengths,
            )
            found = [
                data if length == expected else None
                for expected, (length, data) in zip(
                    lengths, windows, strict=True
                )
            ]
    except Exception as exc:
        _leave(len(chosen), exc)
        return
    for (path, _, stat), data in zip(chosen, found, strict=True):
        size = stat.size or 0
        if data is None or len(data) != (
            size if whole else min(size, LINE_WINDOW)
        ):
            continue
        complete = len(data) == size
        lines = (
            data
            if whole
            else leading_lines(data, first_lines, complete)
            if first_lines is not None
            else trailing_lines(data, last_lines or 0, complete)
        )
        if lines is not None:
            yield FileRead(path, lines, stat)


def _leave(count: int, exc: Exception) -> None:
    """Log at debug level that a failed batch call left ``count`` files
    to the ordinary read, naming only the error's type: a store's
    message may carry its URL or a credential.

    Args:
        count (int): how many files the call was for.
        exc (Exception): why it failed.
    """
    logger.debug("batch read leaves %d files: %s", count, type(exc).__name__)
