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
import time
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass, replace

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import FILE, FLUSH_BYTES, LAST_INO, SQL
from mirage.core.sql.data import place_bytes
from mirage.core.sql.inode import (
    Inode,
    InoRef,
    by_entry,
    by_ino,
    drop_inodes,
    inode_at,
    make_node,
    now_stamp,
    resized_from,
    touched,
)
from mirage.core.sql.path import (
    Walk,
    check_archive_path,
    check_dest_parents,
    check_write_target,
    found,
    leaf,
    parent_ref,
    target,
    walk,
)
from mirage.errors.fs import fs_error
from mirage.errors.types import FsCondition
from mirage.io.cooperative import chunks
from mirage.io.stream import materialize
from mirage.io.types import ByteSource
from mirage.observe.context import record, start_op
from mirage.types import PathSpec, VFSName
from mirage.utils.ids import uuid7
from mirage.vfs.sql.types import SqlStatement

logger = logging.getLogger(__name__)

# The tries a write that read a file gets when other writers keep
# changing it.
_TRIES = 3

# What an ``fs_config`` key of a stage starts with, the inode after it: an
# atomic stream lands on an inode no entry names, whose row holds the
# second its last block landed, until one batch names it in the file's
# place.
_STAGE = "stage:"

# What a stage's row holds while a batch drops the stage.
_REAPING = "reaping"

# The seconds a stage goes without a block before a later atomic write
# takes it for one a crash left.
_STAGE_IDLE = 3600


async def land_fresh(
    accessor: SqlAccessor,
    node: Inode,
    build: Callable[[Inode], Awaitable[list[SqlStatement]]],
) -> Inode:
    """Land what ``build`` makes of the file as last read. When another
    writer changed it since (the guard in ``resized_from`` failed the
    batch whole), read the same inode again, wherever it went, as an open
    file follows its inode, and build afresh; the file as the batch found
    it."""
    tries = 1
    while True:
        try:
            await accessor.batch(await build(node))
            return node
        except Exception:
            fresh = await inode_at(accessor, node.ino)
            same = fresh is not None and (
                fresh.size,
                fresh.mtime,
                fresh.mtime_nsec,
            ) == (node.size, node.mtime, node.mtime_nsec)
            if tries == _TRIES or fresh is None or same:
                raise
            node = fresh
            tries += 1


async def _landing(
    accessor: SqlAccessor,
    w: Walk,
    node: Inode | None,
    data: bytes,
    append: bool,
) -> list[SqlStatement]:
    # The statements that land ``data`` whole: a new file made with it,
    # an existing one's rows replaced, or ``data`` added at its end.
    now = now_stamp(accessor, node)
    if node is None:
        ref = by_entry(parent_ref(w), leaf(w))
        return [
            *make_node(accessor, parent_ref(w), leaf(w), FILE, len(data), now),
            *await place_bytes(accessor, ref, None, 0, data),
        ]
    ino = by_ino(node.ino)
    if append:
        return [
            *await place_bytes(accessor, ino, node, node.size, data),
            resized_from(node, node.size + len(data), now),
        ]
    return [
        SqlStatement(f"DELETE FROM fs_data WHERE ino = {ino.sql}"),
        *await place_bytes(accessor, ino, None, 0, data),
        resized_from(node, len(data), now),
    ]


async def _replace(
    accessor: SqlAccessor, w: Walk, existing: Inode | None, data: bytes
) -> None:
    """Land ``data`` as the whole file: a new one made with it, or an
    existing one's rows replaced, retried on the inode as it is now when
    another writer changed it after the walk read it.

    Args:
        accessor (SqlAccessor): the database.
        w (Walk): the destination as walked.
        existing (Inode | None): the file the walk found, None for none.
        data (bytes): the whole contents.
    """
    if existing is None:
        await accessor.batch(await _landing(accessor, w, None, data, False))
        return

    async def replaced(n: Inode) -> list[SqlStatement]:
        return await _landing(accessor, w, n, data, False)

    await land_fresh(accessor, existing, replaced)


@dataclass(frozen=True)
class _Stage:
    """A stage: its ``fs_config`` key, the inode it lands on, and its
    row's token."""

    key: str
    ino: int
    token: str


def _wall_seconds() -> int:
    """Now on the host's clock, in whole seconds: what a stage's row
    holds, so another process can tell its age whatever times files were
    stamped with."""
    return int(time.time())


def _stage_value(token: str) -> str:
    """What a stage's row holds: the second its last block landed, and a
    token no other stage's row holds.

    Args:
        token (str): the stage's token.
    """
    return f"{_wall_seconds()} {token}"


def _reap_stage(
    accessor: SqlAccessor, key: str, ino: int, value: str
) -> list[SqlStatement]:
    """The statements by which a sweep drops a stage a crash left,
    claimed through its row first: while the row still holds the
    ``value`` the sweep read, it is marked as going, and only on that
    mark does the stage's inode go, with its bytes, and only while no
    entry names it. Every batch of a writer touches its row first, so a
    database that runs batches side by side (Postgres) holds one until
    the other has ended, and a sweep never drops a stage whose writer
    landed a block since.

    Args:
        accessor (SqlAccessor): the database.
        key (str): the stage's row.
        ino (int): the stage's inode.
        value (str): what the sweep read the row to hold.
    """
    claimed = (
        "EXISTS (SELECT 1 FROM fs_config c"
        f" WHERE c.key = ? AND c.value = '{_REAPING}')"
    )
    return [
        SqlStatement(
            f"UPDATE fs_config SET value = '{_REAPING}'"
            " WHERE key = ? AND value = ?",
            (key, value),
        ),
        *(
            SqlStatement(
                f"{statement.sql} AND {claimed}", (*statement.params, key)
            )
            for statement in drop_inodes(accessor, [ino])
        ),
        SqlStatement(
            f"DELETE FROM fs_config WHERE key = ? AND value = '{_REAPING}'",
            (key,),
        ),
    ]


def _drop_stage(accessor: SqlAccessor, stage: _Stage) -> list[SqlStatement]:
    """The statements by which a writer drops its own stage: its row,
    then its inode and bytes while no entry names it, whether or not a
    sweep took the row first, so a write that fails leaves none of its
    bytes.

    Args:
        accessor (SqlAccessor): the database.
        stage (_Stage): the stage.
    """
    return [
        SqlStatement("DELETE FROM fs_config WHERE key = ?", (stage.key,)),
        *drop_inodes(accessor, [stage.ino]),
    ]


def _stage_ref(stage: _Stage) -> InoRef:
    """The stage's inode as a statement names it while the stage's row
    stands: none once a sweep dropped the stage, so a block written to it
    then fails its batch rather than land where nothing will name it.

    Args:
        stage (_Stage): the stage.
    """
    return InoRef(
        "(SELECT ino FROM fs_inode WHERE ino = ?"
        " AND EXISTS (SELECT 1 FROM fs_config WHERE key = ?))",
        (stage.ino, stage.key),
    )


async def _registered(
    accessor: SqlAccessor, value: str, token: str
) -> _Stage | None:
    """The stage whose row holds ``value``, None for none.

    Args:
        accessor (SqlAccessor): the database.
        value (str): what the row holds.
        token (str): the stage's token.
    """
    rows = await accessor.query(
        f"SELECT key FROM fs_config WHERE key LIKE '{_STAGE}%' AND value = ?",
        (value,),
    )
    if not rows:
        return None
    key = str(rows[0]["key"])
    return _Stage(key, int(key[len(_STAGE) :]), token)


async def _open_stage(accessor: SqlAccessor, path: PathSpec) -> _Stage:
    """A new stage: an empty inode no entry names and its row, made in
    one batch, so no stop leaves one without the other, and dropped again
    when the stage cannot be handed back. The stages a crash left go
    first.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the file the stage replaces.
    """
    now = _wall_seconds()
    for row in await accessor.query(SQL["stages"]):
        key, value = str(row["key"]), str(row["value"])
        if now - int(value.split(" ")[0]) >= _STAGE_IDLE:
            await accessor.batch(
                _reap_stage(accessor, key, int(key[len(_STAGE) :]), value)
            )
    token = uuid7()
    value = f"{now} {token}"
    seconds, nanoseconds = now_stamp(accessor)
    last_ino = LAST_INO[accessor.driver.dialect]
    try:
        await accessor.batch(
            [
                SqlStatement(
                    SQL["new_inode"], (FILE, 0, seconds, nanoseconds)
                ),
                SqlStatement(
                    "INSERT INTO fs_config (key, value) VALUES"
                    f" ('{_STAGE}' || CAST({last_ino} AS TEXT), ?)",
                    (value,),
                ),
            ]
        )
        stage = await _registered(accessor, value, token)
        if stage is None:
            raise fs_error(path, FsCondition.EIO)
        return stage
    except BaseException:
        try:
            left = await _registered(accessor, value, token)
            if left is not None:
                await accessor.batch(_drop_stage(accessor, left))
        except Exception as exc:
            logger.debug(
                "could not drop a stage that was not handed back: %s", exc
            )
        raise


async def _fill_stage(
    accessor: SqlAccessor, path: PathSpec, stage: _Stage, data: ByteSource
) -> int:
    """Land ``data`` on the stage ``FLUSH_BYTES`` at a time, each block
    with the second it landed on the stage's row; the bytes it holds. A
    block that finds the stage gone, dropped by a sweep while the stream
    stood still an hour, fails the write (EIO).

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the file the stage replaces.
        stage (_Stage): the stage.
        data (ByteSource): the stream, consumed once.
    """
    size = 0
    pending = bytearray()

    async def flush() -> None:
        nonlocal size
        if not pending:
            return
        block = bytes(pending)
        pending.clear()
        node = (
            None
            if size == 0
            else Inode(
                ino=stage.ino, mode=FILE, size=size, mtime=0, mtime_nsec=0
            )
        )
        try:
            await accessor.batch(
                [
                    SqlStatement(
                        "UPDATE fs_config SET value = ? WHERE key = ?",
                        (_stage_value(stage.token), stage.key),
                    ),
                    *await place_bytes(
                        accessor, _stage_ref(stage), node, size, block
                    ),
                ]
            )
        except Exception:
            rows = await accessor.query(
                "SELECT 1 AS hit FROM fs_config WHERE key = ?", (stage.key,)
            )
            if not rows:
                raise fs_error(path, FsCondition.EIO) from None
            raise
        size += len(block)

    async with aclosing(chunks(data)) as source:
        async for chunk in source:
            if not chunk:
                continue
            pending.extend(chunk)
            if len(pending) >= FLUSH_BYTES:
                await flush()
    await flush()
    return size


async def _name_stage(
    accessor: SqlAccessor,
    path: PathSpec,
    walked: Walk,
    stage: _Stage,
    size: int,
) -> None:
    """Name the stage in the file's place in one batch, as rename(2)
    puts a file over another: the entry names the stage, the inode it
    named goes unless another entry names it, and on a synced database
    the stage takes its attributes. The entry goes only while it names
    the inode the walk found, so a file another writer put there since
    fails the batch, which walks again.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the file.
        walked (Walk): the file as walked before the stream.
        stage (_Stage): the stage.
        size (int): the bytes the stage holds.
    """
    w = walked
    tries = 1
    while True:
        existing = target(w)
        parent = parent_ref(w)
        seconds, nanoseconds = now_stamp(accessor, existing)
        statements = [
            SqlStatement("DELETE FROM fs_config WHERE key = ?", (stage.key,)),
            SqlStatement(
                "UPDATE fs_inode SET size = ?, mtime = ?, mtime_nsec = ?"
                " WHERE ino = ?",
                (size, seconds, nanoseconds, stage.ino),
            ),
        ]
        if existing is not None:
            statements.append(
                SqlStatement(
                    f"DELETE FROM fs_dentry WHERE parent_ino = {parent.sql}"
                    " AND name = ? AND ino = ?",
                    (*parent.params, leaf(w), existing.ino),
                )
            )
        statements.append(
            SqlStatement(
                f"""INSERT INTO fs_dentry (name, parent_ino, ino)
        VALUES (?, (SELECT ino FROM fs_inode WHERE ino = {parent.sql}),
          (SELECT ino FROM fs_inode WHERE ino = ?))""",
                (leaf(w), *parent.params, stage.ino),
            )
        )
        if existing is None:
            statements.append(touched(parent, (seconds, nanoseconds)))
        else:
            if accessor.synced():
                statements.append(
                    SqlStatement(
                        "INSERT INTO sync_attr"
                        " (ino, perm, link_target, mtime_generation)"
                        " SELECT ?, perm, link_target, mtime_generation"
                        " FROM sync_attr WHERE ino = ?",
                        (stage.ino, existing.ino),
                    )
                )
            statements += drop_inodes(accessor, [existing.ino])
        try:
            await accessor.batch(statements)
            return
        except Exception:
            fresh = await walk(accessor, path)
            now = target(fresh)
            moved = (now.ino if now else None) != (
                existing.ino if existing else None
            ) or parent_ref(fresh).sql != parent.sql
            if tries == _TRIES or not moved:
                raise
            check_dest_parents(fresh, path)
            check_archive_path(accessor, fresh, path)
            check_write_target(fresh, path)
            w = fresh
            tries += 1


async def _land_staged(
    accessor: SqlAccessor, path: PathSpec, w: Walk, data: ByteSource
) -> int:
    """Replace a file's bytes with a stream that shows nothing until it
    has ended whole, without holding it: its blocks land on a stage, an
    inode no entry names, which one batch then names in the file's place,
    as a temporary file is renamed over it. A stage a failure leaves goes
    at once; one a crash leaves, with a later atomic write. The bytes the
    file holds. Mirrors TypeScript's ``landStaged``.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the file.
        w (Walk): the file as walked.
        data (ByteSource): the stream, consumed once.
    """
    stage = await _open_stage(accessor, path)
    try:
        size = await _fill_stage(accessor, path, stage, data)
        await _name_stage(accessor, path, w, stage, size)
    except BaseException:
        try:
            await accessor.batch(_drop_stage(accessor, stage))
        except Exception as exc:
            logger.debug("could not drop the stage of a failed write: %s", exc)
        raise
    return size


async def write(
    accessor: SqlAccessor,
    path: PathSpec,
    data: ByteSource,
    append: bool = False,
    atomic: bool = False,
    walked: Walk | None = None,
) -> None:
    """Replace a file's bytes, or add them to its end.

    Bytes land in one transaction. A replacing stream under ``atomic``
    lands on a stage, named in the file's place once it ends
    (``_land_staged``). Any other stream lands ``FLUSH_BYTES`` at a
    time, so a reader watches the file grow: a replacement empties the
    file first and writes at its own position, an append writes past the
    file's end. An append that brings nothing leaves an existing file as
    it was (``true >> f``). Mirrors TypeScript's ``write``.

    Args:
        accessor (SqlAccessor): the database.
        path (PathSpec): the destination.
        data (ByteSource): bytes consumed once.
        append (bool): append instead of replacing.
        atomic (bool): stage a stream until successful EOF.
        walked (Walk | None): the path as its caller walked it a step ago,
            which saves walking it again.
    """
    timer = start_op()
    w = await walk(accessor, path) if walked is None else walked
    check_dest_parents(w, path)
    check_archive_path(accessor, w, path)
    check_write_target(w, path)
    op = "append" if append else "write"
    existing = target(w)
    if atomic and not append and not isinstance(data, bytes):
        size = await _land_staged(accessor, path, w, data)
        record(op, path.virtual, VFSName.SQL, size, timer)
        return
    if isinstance(data, bytes) or atomic:
        whole = await materialize(data)
        if append and not whole and existing is not None:
            return
        if append and existing is not None:

            async def appended(n: Inode) -> list[SqlStatement]:
                return await _landing(accessor, w, n, whole, True)

            await land_fresh(accessor, existing, appended)
        else:
            await _replace(accessor, w, existing, whole)
        record(op, path.virtual, VFSName.SQL, len(whole), timer)
        return
    if existing is None or not append:
        await _replace(accessor, w, existing, b"")
    node = found(await walk(accessor, path), path)
    offset = node.size if append else 0
    pending = bytearray()
    written = 0

    # Each block lands on the file as it is now: an append at its end,
    # which another writer may have moved.
    async def flush() -> None:
        nonlocal node, offset, written
        if not pending:
            return
        block = bytes(pending)
        stamp = node.mtime, node.mtime_nsec
        at = offset
        size = 0

        # Stamped on each try, past the inode as that try finds it.
        async def placed(n: Inode) -> list[SqlStatement]:
            nonlocal at, size, stamp
            stamp = now_stamp(accessor, n)
            at = n.size if append else offset
            size = max(n.size, at + len(block))
            return [
                *await place_bytes(accessor, by_ino(n.ino), n, at, block),
                resized_from(n, size, stamp),
            ]

        used = await land_fresh(accessor, node, placed)
        node = replace(used, size=size, mtime=stamp[0], mtime_nsec=stamp[1])
        offset = at + len(block)
        written += len(block)
        pending.clear()

    async with aclosing(chunks(data)) as source:
        async for chunk in source:
            if not chunk:
                continue
            pending.extend(chunk)
            if len(pending) >= FLUSH_BYTES:
                await flush()
    await flush()
    record(op, path.virtual, VFSName.SQL, written, timer)


def _seen(node: Inode | None) -> tuple[int, int, int] | None:
    """What a file's inode held when read, to tell whether another writer
    changed it since: its size and time, None for no inode.

    Args:
        node (Inode | None): the inode as read.
    """
    if node is None:
        return None
    return node.size, node.mtime, node.mtime_nsec


async def batch_write(
    accessor: SqlAccessor, files: list[tuple[PathSpec, bytes]]
) -> None:
    """Replace several whole files in one transaction.

    Every file is walked and checked first, so a refusal sends nothing;
    then every file's statements go in one batch, which lands whole or
    not at all. When another writer changed one of the files since it
    was read (a guard in ``resized_from`` failed the batch whole), each
    replaced file's inode is read again, wherever it went, and the batch
    built afresh, as ``land_fresh`` does for one file; a file the batch
    makes is made again, so a name another writer took in between fails
    the batch, as it fails a single write. A failure that finds every
    inode as it was, or one gone, is raised. Mirrors TypeScript's
    ``batchWrite``.

    Args:
        accessor (SqlAccessor): the database.
        files (list[tuple[PathSpec, bytes]]): each file with its whole
            content; no path twice.
    """
    timer = start_op()
    tries = 1
    walks: list[Walk] = []
    for spec, _ in files:
        w = await walk(accessor, spec)
        check_dest_parents(w, spec)
        check_archive_path(accessor, w, spec)
        check_write_target(w, spec)
        walks.append(w)
    nodes = [target(w) for w in walks]
    while True:
        statements: list[SqlStatement] = []
        for (_, data), w, node in zip(files, walks, nodes, strict=True):
            statements += await _landing(accessor, w, node, data, False)
        try:
            await accessor.batch(statements)
            break
        except Exception:
            fresh = [
                None if node is None else await inode_at(accessor, node.ino)
                for node in nodes
            ]
            gone = any(
                node is not None and now is None
                for node, now in zip(nodes, fresh, strict=True)
            )
            if (
                tries == _TRIES
                or gone
                or [_seen(n) for n in fresh] == [_seen(n) for n in nodes]
            ):
                raise
            nodes = fresh
            tries += 1
    for spec, data in files:
        record("write", spec.virtual, VFSName.SQL, len(data), timer)
