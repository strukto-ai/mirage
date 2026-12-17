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

from collections.abc import AsyncIterator, Sequence

from mirage.accessor.redis import RedisAccessor
from mirage.core.generic.lines import leading_lines, trailing_lines
from mirage.core.redis.dest import lookup_error
from mirage.core.redis.stat import key_stats
from mirage.errors.fs import eisdir
from mirage.observe.context import record, record_stream, start_op
from mirage.types import FileRead, PathSpec
from mirage.utils.path import norm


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
    """Several files' bytes, line windows or stats, as
    ``BaseVFS.read_many`` asks, in two round trips whatever their number:
    their stats (``key_stats``), then the bytes of the files those size
    within ``inline_bytes`` (``RedisStore.get_files``), which is not sent
    when none fit. A stat needs only the first. A path that holds no
    bytes (an empty file, a directory, a missing or misplaced name) is
    left to the ordinary lookup, which tells them apart.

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
    stats = await key_stats(accessor.store, [(key, False) for key in keys])
    sized = [
        (path, key, stat)
        for path, key, stat in zip(files, keys, stats, strict=True)
        if stat.size
    ]
    if first_lines == 0:
        for path, _, stat in sized:
            yield FileRead(path, b"", stat)
        return
    if inline_bytes is not None:
        left = inline_bytes
        fitting = []
        for path, key, stat in sized:
            size = stat.size or 0
            if size <= left:
                fitting.append((path, key, stat))
                left -= size
        sized = fitting
    if not sized:
        return
    found = await accessor.store.get_files(
        [key for _, key, _ in sized],
        max(stat.size or 0 for _, _, stat in sized),
        inline_bytes,
    )
    for (path, _, stat), data in zip(sized, found, strict=True):
        if data is None or len(data) != stat.size:
            continue
        lines = (
            data
            if first_lines is None and last_lines is None
            else leading_lines(data, first_lines, True)
            if first_lines is not None
            else trailing_lines(data, last_lines or 0, True)
        )
        if lines is not None:
            yield FileRead(path, lines, stat)
