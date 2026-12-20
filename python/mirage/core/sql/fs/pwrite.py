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

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import FILE
from mirage.core.sql.data import place_bytes
from mirage.core.sql.fs.write import land_fresh
from mirage.core.sql.inode import (
    Inode,
    by_entry,
    by_ino,
    make_node,
    now_stamp,
    resized_from,
)
from mirage.core.sql.path import (
    Walk,
    check_archive_path,
    check_dest_parents,
    check_write_target,
    leaf,
    parent_ref,
    target,
    walk,
)
from mirage.observe.context import record, start_op
from mirage.types import PathSpec, VFSName
from mirage.vfs.sql.types import SqlStatement

logger = logging.getLogger(__name__)


async def _made(
    accessor: SqlAccessor,
    path: PathSpec,
    w: Walk,
    data: bytes,
    offset: int,
) -> Inode | None:
    """Make the file ``data`` lands in, or answer the one another writer
    made at its name after the walk read it, which the write then lands
    on instead.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the file.
        w (Walk): the path as walked, which found no file.
        data (bytes): the bytes to write.
        offset (int): where they start.
    """
    size = offset + len(data) if data else 0
    ref = by_entry(parent_ref(w), leaf(w))
    try:
        await accessor.batch(
            [
                *make_node(
                    accessor,
                    parent_ref(w),
                    leaf(w),
                    FILE,
                    size,
                    now_stamp(accessor),
                ),
                *await place_bytes(accessor, ref, None, offset, data),
            ]
        )
        return None
    except Exception as err:
        again = await walk(accessor, path)
        now = target(again)
        if now is None:
            raise
        check_write_target(again, path)
        logger.debug(
            "%s was made under a pwrite; landing on it: %s", path.virtual, err
        )
        return now


async def pwrite(
    accessor: SqlAccessor,
    path: PathSpec,
    data: bytes,
    offset: int,
    walked: Walk | None = None,
) -> int:
    """Write ``data`` at ``offset`` of a file, keeping every byte outside
    it, and answer the file's size after.

    Only the rows ``data`` spans are rewritten, so a file written a
    window at a time costs each window its own rows, whatever the file's
    length. A gap past the end reads back as zeros; a missing file is
    made, as pwrite(2) does under O_CREAT, and no bytes leave an existing
    one as it was. Retried on the inode as it is now when another writer
    changed it after the walk read it, or made it after the walk found
    none. Mirrors TypeScript's ``pwrite``.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the file.
        data (bytes): the bytes to write.
        offset (int): where they start.
        walked (Walk | None): the path as its caller walked it a step ago,
            which saves walking it again.
    """
    timer = start_op()
    w = await walk(accessor, path) if walked is None else walked
    check_dest_parents(w, path)
    check_archive_path(accessor, w, path)
    check_write_target(w, path)
    end = offset + len(data)
    node = target(w)
    size = end if data else 0
    if node is None:
        node = await _made(accessor, path, w, data, offset)
    if node is not None:
        size = node.size
        if data:

            async def placed(n: Inode) -> list[SqlStatement]:
                return [
                    *await place_bytes(
                        accessor, by_ino(n.ino), n, offset, data
                    ),
                    resized_from(n, max(n.size, end), now_stamp(accessor, n)),
                ]

            used = await land_fresh(accessor, node, placed)
            size = max(used.size, end)
    record("pwrite", path.virtual, VFSName.SQL, len(data), timer)
    return size
