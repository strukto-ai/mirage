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
from mirage.types import (
    AnyOf,
    FileEntry,
    FileSearchQuery,
    FoldedSubstring,
    Leaf,
    PathSpec,
    Substring,
    SubstringFilter,
)
from mirage.utils.key_prefix import mounted_path
from mirage.utils.path import norm
from mirage.vfs.sql.types import SqlDialect, SqlRow, SqlValue

MAX_CANDIDATES = 512
# For a dense result the ordinary tree walk can batch reads beyond the
# inline allowance, where a partial search answer would read each separately.
MAX_GROUPED = 64


def _literal_match(fold: bool) -> str:
    def folded(blob: str) -> str:
        return f"CAST(lower({blob}) AS BLOB)" if fold else blob

    return f"""(instr({folded("b.data")}, ?) > 0 OR
       (length(b.data) = ? AND instr({folded("substr(b.data, ?)")}, ?) > 0) OR
       (b.chunk_index > 0 AND instr({folded("substr(b.data, 1, ?)")}, ?) > 0))"""


def _chunk_matches(terms: list[Leaf], literals: list[Leaf]) -> str:
    """Look for any of these leaves in one pass over a file's chunk rows."""
    literals.extend(terms)
    predicates = [
        _literal_match(isinstance(term, FoldedSubstring)) for term in terms
    ]
    if any(isinstance(term, FoldedSubstring) for term in terms):
        # SQLite folds BLOBs as database-encoded text and may stop at a NUL.
        predicates.append(
            "CAST('A' AS BLOB) <> X'41' OR instr(b.data, X'00') > 0"
        )
    # Keep potential UTF-16 files for rg's BOM decoding.
    predicates.append(
        "(b.chunk_index = 0 AND substr(b.data, 1, 1) IN (X'FE', X'FF'))"
    )
    return f"""EXISTS (
      SELECT 1 FROM fs_data b WHERE b.ino = t.ino AND
      ({" OR ".join(predicates)}))"""


def _matches_requirement(
    prefilter: SubstringFilter, literals: list[Leaf]
) -> str:
    if isinstance(prefilter, Leaf):
        return _chunk_matches([prefilter], literals)
    # Each AND child gets its own file predicate since its bytes may be in
    # different chunk rows. OR siblings that are leaves share one scan.
    alternatives: list[Leaf] = []
    predicates: list[str] = []
    any_of = isinstance(prefilter, AnyOf)
    for part in prefilter.parts:
        if any_of and isinstance(part, Leaf):
            alternatives.append(part)
        else:
            predicates.append(_matches_requirement(part, literals))
    if alternatives:
        predicates.append(_chunk_matches(alternatives, literals))
    joiner = " OR " if any_of else " AND "
    return f"({joiner.join(predicates)})"


async def _candidates(
    accessor: SqlAccessor,
    path: PathSpec,
    prefilter: SubstringFilter | None,
    inline_bytes: int | None,
    *,
    max_filesize: int | None = None,
) -> list[SqlRow] | None:
    """Find possible matches in SQLite chunk rows."""
    grouped = inline_bytes is not None
    size_limited = (
        grouped and max_filesize is not None and 0 <= max_filesize < 2**53
    )
    if (
        accessor.driver.dialect != SqlDialect.SQLITE
        or prefilter is None
        or (grouped and accessor.synced())
    ):
        return None
    literals: list[Leaf] = []
    matches = _matches_requirement(prefilter, literals)
    if 6 * len(literals) + 5 + size_limited > MAX_PARAMS or any(
        not term.text or not term.text.isascii() or not term.text.isprintable()
        for term in literals
    ):
        return None
    chunk_size = await accessor.chunk_size()
    names = (*accessor.root_names, *names_of(norm(path.mount_path)))
    params: list[SqlValue] = ["".join(f"{name}/" for name in names)]
    if size_limited:
        params.append(max_filesize)
    for term in literals:
        literal = (
            term.text.lower()
            if isinstance(term, FoldedSubstring)
            else term.text
        )
        # A needle no longer than a chunk spans at most two rows. One of
        # its halves must appear in full.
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
    sql = candidate_files(matches, grouped, size_limited=size_limited)
    rows = await accessor.query(sql, params)
    return None if rows and rows[0]["rel"] is None else rows


async def files_containing(
    accessor: SqlAccessor, path: PathSpec, text: str, ignore_case: bool
) -> list[PathSpec] | None:
    """Find paths which may contain a single literal."""
    if not text or not text.isascii() or not text.isprintable():
        return None
    prefilter: Leaf = Substring(text)
    if ignore_case:
        # Legacy search also covers matchers whose folds go beyond ASCII.
        literal = max(re.split("[iks]", text.lower()), key=len)
        if not literal:
            return None
        prefilter = FoldedSubstring(literal)
    rows = await _candidates(accessor, path, prefilter, None)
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
        query.prefilter,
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
