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

import re
from collections.abc import AsyncIterator

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import (
    MAX_PARAMS,
    READ_RUN_BYTES,
    candidate_files,
)
from mirage.core.sql.data import fill_bytes
from mirage.core.sql.inode import inode_of, inode_stat, is_file
from mirage.core.sql.path import names_of
from mirage.types import FileEntry, FileSearchQuery, PathSpec
from mirage.utils.key_prefix import mounted_path
from mirage.utils.path import norm
from mirage.vfs.sql.types import SqlDialect, SqlRow, SqlValue

MAX_CANDIDATES = 512
# For a dense result the ordinary tree walk can batch reads beyond the
# inline allowance, where a partial search answer would read each separately.
MAX_GROUPED = 64


async def _candidates(
    accessor: SqlAccessor,
    path: PathSpec,
    texts: tuple[str, ...],
    ignore_case: bool,
    inline_bytes: int | None,
    *,
    max_filesize: int | None = None,
) -> list[SqlRow] | None:
    """Find possible matches in SQLite chunk rows. A printable ASCII needle
    no longer than a chunk spans at most two rows. One of its halves must
    appear in full. Keep potential UTF-16 files for rg's BOM decoding.
    """
    grouped = inline_bytes is not None
    size_limited = (
        grouped and max_filesize is not None and 0 <= max_filesize < 2**53
    )
    if (
        accessor.driver.dialect != SqlDialect.SQLITE
        or not texts
        or 6 * len(texts) + 5 + size_limited > MAX_PARAMS
    ):
        return None
    literals: dict[str, None] = {}
    for text in texts:
        if not text or not text.isascii() or not text.isprintable():
            return None
        literal = (
            max(re.split("[iks]", text.lower()), key=len)
            if ignore_case
            else text
        )
        if not literal:
            return None
        literals[literal] = None
    if grouped and accessor.synced():
        return None
    chunk_size = await accessor.chunk_size()
    names = (*accessor.root_names, *names_of(norm(path.mount_path)))
    params: list[SqlValue] = ["".join(f"{name}/" for name in names)]
    if size_limited:
        params.append(max_filesize)
    for literal in literals:
        needle = literal[:chunk_size].encode("ascii")
        cut = (len(needle) + 1) // 2
        first = needle[:cut]
        second = needle[cut:] or first
        overlap = len(needle) - 1
        params.extend((needle, chunk_size, -overlap, first, overlap, second))
    params.append((MAX_GROUPED if grouped else MAX_CANDIDATES) + 1)
    if inline_bytes is not None:
        room = min(READ_RUN_BYTES, inline_bytes)
        small = min(room, 8 * chunk_size)
        params.extend((small, small, room))
    sql = candidate_files(
        ignore_case, len(literals), grouped, size_limited=size_limited
    )
    rows = await accessor.query(sql, params)
    return None if rows and rows[0]["rel"] is None else rows


async def files_containing(
    accessor: SqlAccessor, path: PathSpec, text: str, ignore_case: bool
) -> list[PathSpec] | None:
    """Find paths which may contain a single literal."""
    rows = await _candidates(accessor, path, (text,), ignore_case, None)
    if rows is None or len(rows) > MAX_CANDIDATES:
        return None
    base = path.mount_path.rstrip("/")
    return [mounted_path(path, f"{base}/{str(row['rel'])}") for row in rows]


async def search_files(
    accessor: SqlAccessor,
    path: PathSpec,
    query: FileSearchQuery,
    inline_bytes: int,
) -> AsyncIterator[FileEntry] | None:
    """A single snapshot supplies the candidates, stats and complete small bodies."""
    rows = await _candidates(
        accessor,
        path,
        query.texts,
        query.ignore_case,
        inline_bytes,
        max_filesize=query.max_filesize,
    )
    if rows is None:
        return None
    files: dict[str, list[SqlRow]] = {}
    for row in rows:
        files.setdefault(str(row["rel"]), []).append(row)
        if len(files) > MAX_GROUPED:
            return None
    base = path.mount_path.rstrip("/")

    async def entries() -> AsyncIterator[FileEntry]:
        cs = await accessor.chunk_size()
        for rel, chunks in files.items():
            hit = mounted_path(path, f"{base}/{rel}")
            node = inode_of(chunks[0])
            if node is None or not is_file(node):
                yield FileEntry(path=hit)
                continue
            stat = inode_stat(hit.mount_path, node)
            data = (
                None
                if chunks[0]["chunk_index"] is None
                else fill_bytes(chunks, cs, 0, node.size)
            )
            yield FileEntry(path=hit, stat=stat, content=data)

    return entries()
