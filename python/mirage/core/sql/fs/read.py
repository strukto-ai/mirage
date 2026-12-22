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
from collections.abc import AsyncGenerator, AsyncIterator, Sequence
from contextlib import aclosing

from mirage.accessor.sql import SqlAccessor
from mirage.core.generic.lines import leading_lines, trailing_lines
from mirage.core.sql.constants import (
    LINE_WINDOW_BYTES,
    MAX_PARAMS,
    READ_RUN_BYTES,
    ROOT_INO,
    entries_named,
    line_rows_of,
    rows_of,
)
from mirage.core.sql.data import fill_bytes, read_held
from mirage.core.sql.inode import (
    Inode,
    inode_of,
    inode_stat,
    is_dir,
    is_file,
    sync_attrs,
)
from mirage.core.sql.path import (
    check_file_operand,
    found,
    names_of,
    target,
    walk,
)
from mirage.observe.context import record, record_stream, start_op
from mirage.types import FileRead, PathSpec, VFSName
from mirage.utils.abort import MirageAbortError
from mirage.utils.path import norm
from mirage.vfs.sql.types import SqlRow

logger = logging.getLogger(__name__)


async def read(
    accessor: SqlAccessor,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
) -> bytes:
    """Read a file, optionally only a byte range of it.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the path to read.
        offset (int): where the window starts.
        size (int | None): the window's length; None to the end.
    """
    timer = start_op()
    node = found(await walk(accessor, path), path)
    check_file_operand(node, path)
    data = await read_held(accessor, node, path, offset, size)
    record("read", path.virtual, VFSName.SQL, len(data), timer)
    return data


async def batch_read(
    accessor: SqlAccessor,
    paths: list[PathSpec],
    limit: int,
    room: int | None = None,
) -> dict[str, bytes]:
    """Several whole files by virtual path, in a few queries whatever
    their number: each folder they sit in walked once, its entries the
    files name in one query, and the rows of the files kept in one more
    for each ``READ_RUN_BYTES`` of them (``_runs``), so the rows alive
    beside the files built never pass a run. A file is kept only from what
    its inode says, before its rows are asked for: one that is gone or no
    file, one longer than ``limit``, and one that does not fit in ``room``
    beside the files kept before it is left out for its own read to meet,
    and so is one whose rows come back with another size than it was kept
    at, or with none, as when a write lands between the two queries. A
    path named twice is kept once, and so is an inode two paths reach
    (one moved between the folders' lookups): the later path is left for
    its own read, so no file is answered with the size another path saw.
    Each file read is recorded as a whole streamed read records it.

    Args:
        accessor (SqlAccessor): the database.
        paths (list[PathSpec]): the files, all on this mount.
        limit (int): the most bytes worth fetching for one file.
        room (int | None): the most bytes the files kept may come to
            together, None for no bound.
    """
    kept: list[tuple[PathSpec, Inode]] = []
    inos: set[int] = set()
    total = 0
    async for spec, entry in _named_files(accessor, paths):
        if (
            entry.ino in inos
            or entry.size > limit
            or (room is not None and total + entry.size > room)
        ):
            continue
        total += entry.size
        inos.add(entry.ino)
        kept.append((spec, entry))
    cs = await accessor.chunk_size()
    read: dict[str, bytes] = {}
    for run in _runs(kept):
        rows = await _rows_by_ino(accessor, [e for _, e in run if e.size], cs)
        for spec, entry in run:
            found = rows.pop(entry.ino, [])
            if entry.size and (
                not found
                or any(int(r["size"] or 0) != entry.size for r in found)
            ):
                continue
            data = fill_bytes(found, cs, 0, entry.size)
            rec = record_stream("read", spec.virtual, VFSName.SQL)
            if rec is not None:
                rec.bytes = len(data)
                rec.complete = True
            read[spec.virtual] = data
    return read


async def _named_files(
    accessor: SqlAccessor,
    paths: Sequence[PathSpec],
    *,
    stats_only: bool = False,
) -> AsyncIterator[tuple[PathSpec, Inode]]:
    folders: dict[str, list[tuple[PathSpec, str]]] = {}
    for spec in {p.virtual: p for p in paths}.values():
        if stats_only and (
            spec.raw_path.endswith("/")
            or spec.walk_error is not None
            or spec.dotted is not None
            or not spec.resolved
        ):
            continue
        names = names_of(norm(spec.mount_path))
        if names:
            folder = "/" + "/".join(names[:-1])
            folders.setdefault(folder, []).append((spec, names[-1]))
    for folder, files in folders.items():
        if stats_only and folder == "/" and accessor.root == "/":
            parent = ROOT_INO
        else:
            if stats_only and len(files) == 1:
                continue
            node = target(await walk(accessor, folder))
            if node is None or not is_dir(node):
                continue
            parent = node.ino
        entries = await _inodes_named(
            accessor, parent, [name for _, name in files]
        )
        for spec, name in files:
            entry = entries.get(name)
            if entry is not None and is_file(entry):
                yield spec, entry


async def _line_files(
    accessor: SqlAccessor, paths: Sequence[PathSpec]
) -> AsyncIterator[tuple[PathSpec, Inode]]:
    paths = [path for path in paths if not path.raw_path.endswith("/")]
    if len(paths) == 1:
        spec = paths[0]
        entry = target(await walk(accessor, spec))
        if entry is not None and is_file(entry):
            yield spec, entry
        return
    async for file in _named_files(accessor, paths):
        yield file


LineWindow = tuple[PathSpec, Inode, int, int]


async def read_many(
    accessor: SqlAccessor,
    paths: Sequence[PathSpec],
    first_lines: int | None,
    last_lines: int | None,
    inline_bytes: int | None,
) -> AsyncIterator[FileRead]:
    """Offer stats or exact line windows, leaving misses to ordinary calls."""
    rows = (
        _stat_rows(accessor, paths)
        if first_lines == 0
        else _read_line_windows(
            accessor, paths, first_lines, last_lines, inline_bytes
        )
    )
    async with aclosing(rows):
        try:
            async for row in rows:
                yield row
        except MirageAbortError:
            raise
        except Exception as exc:
            logger.debug(
                "SQL batch left to ordinary calls: %s",
                type(exc).__name__,
            )


async def _stat_rows(
    accessor: SqlAccessor, paths: Sequence[PathSpec]
) -> AsyncGenerator[FileRead, None]:
    # A borrower can write through the same driver during either lookup.
    version = accessor.read_version()
    step = MAX_PARAMS - 1
    for at in range(0, len(paths), step):
        files = [
            pair
            async for pair in _named_files(
                accessor, paths[at : at + step], stats_only=True
            )
        ]
        attrs = await sync_attrs(accessor, [entry for _, entry in files])
        for spec, entry in files:
            if accessor.read_version() != version:
                return
            yield FileRead(
                spec,
                b"",
                inode_stat(spec.mount_path, entry, 0, attrs.get(entry.ino)),
            )


async def _read_line_windows(
    accessor: SqlAccessor,
    paths: Sequence[PathSpec],
    first_lines: int | None,
    last_lines: int | None,
    inline_bytes: int | None,
) -> AsyncGenerator[FileRead, None]:
    assert first_lines is not None or last_lines is not None
    cs = await accessor.chunk_size()
    if cs > LINE_WINDOW_BYTES:
        return
    windows: dict[int, LineWindow] = {}
    reserved = 0
    left = (
        LINE_WINDOW_BYTES * len(paths)
        if inline_bytes is None
        else max(inline_bytes, 0)
    )
    async for spec, entry in _line_files(accessor, paths):
        span = min(
            entry.size,
            left,
            LINE_WINDOW_BYTES,
        )
        if (span == 0 and entry.size != 0) or entry.ino in windows:
            continue
        if len(windows) == MAX_PARAMS // 3 or (reserved + span > left):
            async for row in _line_windows(
                accessor, windows, cs, first_lines, last_lines
            ):
                left -= len(row.data)
                yield row
            windows.clear()
            reserved = 0
            span = min(span, left)
            if span == 0 and entry.size != 0:
                continue
        offset = 0 if first_lines is not None else entry.size - span
        windows[entry.ino] = (spec, entry, offset, offset + span)
        reserved += span
    async for row in _line_windows(
        accessor, windows, cs, first_lines, last_lines
    ):
        yield row


async def _line_windows(
    accessor: SqlAccessor,
    windows: dict[int, LineWindow],
    cs: int,
    first_lines: int | None,
    last_lines: int | None,
) -> AsyncIterator[FileRead]:
    if not windows:
        return
    params = [
        value
        for _, entry, start, end in windows.values()
        for value in (entry.ino, start // cs, (end - 1) // cs)
    ]
    rows: dict[int, list[SqlRow]] = {}
    for row in await accessor.query(line_rows_of(len(windows)), params):
        rows.setdefault(int(row["ino"] or 0), []).append(row)
    attrs = await sync_attrs(
        accessor, [entry for _, entry, _, _ in windows.values()]
    )
    for spec, entry, start, end in windows.values():
        found = rows.get(entry.ino)
        if not found or inode_of(found[0]) != entry:
            continue
        data = fill_bytes(found, cs, start, end)
        whole = end - start == entry.size
        if first_lines is not None:
            selected = leading_lines(data, first_lines, whole)
        else:
            selected = trailing_lines(data, last_lines or 0, whole)
        if selected is not None:
            yield FileRead(
                spec,
                selected,
                inode_stat(spec.mount_path, entry, 0, attrs.get(entry.ino)),
            )


def _runs(
    kept: list[tuple[PathSpec, Inode]],
) -> list[list[tuple[PathSpec, Inode]]]:
    """``kept`` cut into runs whose rows one query fetches: at most
    ``READ_RUN_BYTES`` of files, a longer file alone, and at most the
    files ``MAX_PARAMS`` binds at two parameters a file (``rows_of``).

    Args:
        kept (list[tuple[PathSpec, Inode]]): the files kept, in order.
    """
    runs: list[list[tuple[PathSpec, Inode]]] = []
    size = 0
    for spec, entry in kept:
        last = runs[-1] if runs else None
        if (
            last is None
            or len(last) == MAX_PARAMS // 2
            or size + entry.size > READ_RUN_BYTES
        ):
            runs.append([(spec, entry)])
            size = entry.size
        else:
            last.append((spec, entry))
            size += entry.size
    return runs


async def _inodes_named(
    accessor: SqlAccessor, folder: int, names: list[str]
) -> dict[str, Inode]:
    """The inode each of ``names`` holds in the folder ``folder``, by
    name; a name the folder does not hold is left out.

    Args:
        accessor (SqlAccessor): the database.
        folder (int): the folder's inode.
        names (list[str]): the names, each once.
    """
    out: dict[str, Inode] = {}
    step = MAX_PARAMS - 1
    for at in range(0, len(names), step):
        part = names[at : at + step]
        for row in await accessor.query(
            entries_named(len(part)), (folder, *part)
        ):
            node = inode_of(row)
            if node is not None:
                out[str(row["name"])] = node
    return out


async def _rows_by_ino(
    accessor: SqlAccessor, files: list[Inode], cs: int
) -> dict[int, list[SqlRow]]:
    """The ``fs_data`` rows of ``files``, by inode, each file's only as
    far as the size its inode gave when it was kept, and each with the
    size the file has as they are read (``rows_of``).

    Args:
        accessor (SqlAccessor): the database.
        files (list[Inode]): the files, each with bytes.
        cs (int): the bytes one row holds.
    """
    out: dict[int, list[SqlRow]] = {}
    step = MAX_PARAMS // 2
    for at in range(0, len(files), step):
        part = files[at : at + step]
        params = [v for e in part for v in (e.ino, (e.size - 1) // cs)]
        for row in await accessor.query(rows_of(len(part)), params):
            out.setdefault(int(row["ino"] or 0), []).append(row)
    return out
