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
from mirage.core.sql.constants import MAX_SYNC_MTIME_NS
from mirage.core.sql.inode import by_ino, stamp_of, touched
from mirage.core.sql.path import found, refuse_link, walk
from mirage.errors.fs import einval
from mirage.observe.context import record, start_op
from mirage.types import PathSpec, VFSName
from mirage.vfs.sql.types import SqlStatement


async def set_attrs(
    accessor: SqlAccessor,
    path: PathSpec,
    *,
    mode: int | None = None,
    uid: int | str | None = None,
    gid: int | str | None = None,
    atime: str | None = None,
    mtime: str | None = None,
) -> dict[str, int | str]:
    """Set an entry's mtime in its inode, to the nanosecond the time
    gives, and hand back every other field, which the store keeps no
    column for. A synced database also keeps the permission bits, and
    counts each mtime set by hand, so a time set back to an earlier one
    still reads as a change. Mirrors TypeScript's ``setAttrs``.

    Args:
        accessor (SqlAccessor): the mount's database.
        path (PathSpec): the entry.
        mode (int | None): permission bits.
        uid (int | str | None): owner id or name.
        gid (int | str | None): group id or name.
        atime (str | None): ISO access time.
        mtime (str | None): ISO modification time.

    Returns:
        dict[str, int | str]: the fields not applied here.
    """
    timer = start_op()
    w = await walk(accessor, path)
    node = found(w, path)
    refuse_link(node, path)
    synced = accessor.synced()
    statements: list[SqlStatement] = []
    if mtime is not None:
        try:
            stamp = stamp_of(mtime)
        except ValueError:
            if synced:
                raise einval(path) from None
            raise
        statements.append(touched(by_ino(node.ino), stamp))
        if synced:
            seconds, nanoseconds = stamp
            ns = seconds * 1_000_000_000 + nanoseconds
            if not 0 <= ns <= MAX_SYNC_MTIME_NS:
                raise einval(
                    path, "Modification time is outside the sync archive range"
                )
            statements.append(
                SqlStatement(
                    "INSERT INTO sync_attr (ino, mtime_generation) VALUES (?, 1)"
                    " ON CONFLICT(ino) DO UPDATE SET"
                    " mtime_generation = mtime_generation + 1",
                    (node.ino,),
                )
            )
    if mode is not None and synced:
        statements.append(
            SqlStatement(
                "INSERT INTO sync_attr (ino, perm) VALUES (?, ?)"
                " ON CONFLICT(ino) DO UPDATE SET perm = excluded.perm",
                (node.ino, mode & 0o7777),
            )
        )
    if statements:
        await accessor.batch(statements)
    record("setattr", path.virtual, VFSName.SQL, 0, timer)
    asked: dict[str, int | str | None] = {
        "mode": None if synced else mode,
        "uid": uid,
        "gid": gid,
        "atime": atime,
    }
    return {key: value for key, value in asked.items() if value is not None}
