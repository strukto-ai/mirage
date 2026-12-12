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

import weakref

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import SQL
from mirage.core.sql.inode import inode_of, is_dir, is_file, is_link
from mirage.core.sql.path import Walk, target, walk
from mirage.types import PathSpec
from mirage.vfs.capacity import StorageUsage, storage_usage
from mirage.vfs.sql.types import SqlDriver

# Mounts with the same driver and limit share one whole-database count.
_shared: weakref.WeakKeyDictionary[SqlDriver, dict[int, StorageUsage]] = (
    weakref.WeakKeyDictionary()
)


def shared_usage(
    name: str, driver: SqlDriver, capacity: int | str | None
) -> StorageUsage | None:
    usage = storage_usage(name, capacity)
    if usage is None:
        return None
    by_limit = _shared.setdefault(driver, {})
    return by_limit.setdefault(usage.limit, usage)


def invalidate_usage(driver: SqlDriver) -> None:
    """Recount mounted quotas after a write outside the VFS charge path."""
    for usage in _shared.get(driver, {}).values():
        usage.stale()


async def size_of(
    accessor: SqlAccessor, path: PathSpec, found: Walk | None = None
) -> int:
    """The bytes at ``path``, a directory's files included; 0 for none.
    Mirrors TypeScript's ``sizeOf``.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the operand.
        found (Walk | None): the path already walked.
    """
    node = target(await walk(accessor, path) if found is None else found)
    if node is None or is_link(node):
        return 0
    if not is_dir(node):
        return node.size
    total = 0
    for row in await accessor.query(SQL["subtree"], (node.ino,)):
        child = inode_of(row)
        if child is not None and is_file(child):
            total += child.size
    return total


async def count(accessor: SqlAccessor) -> int:
    """The bytes every file of the database holds, excluding unnamed
    inodes from incomplete publication on a synced store. Mirrors
    TypeScript's ``count``."""
    sql = SQL["used_bytes"]
    if accessor.synced():
        sql += (
            " AND EXISTS (SELECT 1 FROM fs_dentry d"
            " WHERE d.ino = fs_inode.ino)"
        )
    rows = await accessor.query(sql)
    return int(rows[0]["n"] or 0) if rows else 0
