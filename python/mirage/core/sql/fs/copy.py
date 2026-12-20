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

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import FILE
from mirage.core.sql.fs.write import land_fresh
from mirage.core.sql.inode import (
    Inode,
    InoRef,
    by_entry,
    by_ino,
    make_node,
    now_stamp,
    resized_from,
)
from mirage.core.sql.path import (
    check_archive_path,
    check_dest_parents,
    check_file_operand,
    check_write_target,
    found,
    leaf,
    parent_ref,
    target,
    walk,
)
from mirage.types import PathSpec
from mirage.vfs.sql.types import SqlStatement


async def copy(accessor: SqlAccessor, src: PathSpec, dst: PathSpec) -> None:
    """Copy a file's bytes to ``dst`` inside the database, row for row:
    nothing passes through the mount. Mirrors TypeScript's ``copy``."""
    frm = await walk(accessor, src)
    to = await walk(accessor, dst)
    check_dest_parents(to, dst)
    check_archive_path(accessor, to, dst)
    node = found(frm, src)
    check_file_operand(node, src)
    check_write_target(to, dst)
    there = target(to)
    if there is not None and there.ino == node.ino:
        return

    def rows_into(ino: InoRef) -> SqlStatement:
        return SqlStatement(
            "INSERT INTO fs_data (ino, chunk_index, data)"
            f" SELECT {ino.sql}, chunk_index, data FROM fs_data"
            f" WHERE ino = {by_ino(node.ino).sql}",
            ino.params,
        )

    if there is None:
        made = by_entry(parent_ref(to), leaf(to))
        await accessor.batch(
            [
                *make_node(
                    accessor,
                    parent_ref(to),
                    leaf(to),
                    FILE,
                    node.size,
                    now_stamp(accessor),
                ),
                rows_into(made),
            ]
        )
    else:

        async def replaced(n: Inode) -> list[SqlStatement]:
            ino = by_ino(n.ino)
            return [
                SqlStatement(f"DELETE FROM fs_data WHERE ino = {ino.sql}"),
                resized_from(n, node.size, now_stamp(accessor, n)),
                rows_into(ino),
            ]

        await land_fresh(accessor, there, replaced)
