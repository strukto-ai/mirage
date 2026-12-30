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
from collections.abc import Sequence
from dataclasses import dataclass

from mirage.concurrency.limiter import run_blocking
from mirage.core.sql.client import SqlClient
from mirage.core.sql.constants import (
    INODE_COLUMNS,
    MAX_COLUMNS,
    MAX_PARAMS,
    ROOT_INO,
)
from mirage.core.sql.inode import (
    Inode,
    InoRef,
    by_ino,
    inode_of,
    is_dir,
    is_link,
)
from mirage.errors.fs import einval, eisdir, enoent, enotdir, listing_error
from mirage.io.constants import ARCHIVE_PATH_BYTES
from mirage.io.sync_archive import fits_archive
from mirage.types import PathSpec
from mirage.utils.path import norm
from mirage.vfs.sql.types import SqlDriver


@dataclass(frozen=True)
class Walk:
    """A mount path resolved one name at a time from the mount's
    folder. ``chain[0]`` is the folder and ``chain[i]`` the inode the
    first ``i`` names reach, None from the first name the tree does not
    hold (or that a file stands above), and all None when the folder is
    gone. Mirrors TypeScript's ``Walk``.
    """

    p: str
    names: tuple[str, ...]
    chain: tuple[Inode | None, ...]


@dataclass(frozen=True)
class Folder:
    """The folder a driver's last walk went through: its names from the
    database's root, the inode each reaches, the root's first, and the
    client's ``structure`` when it was read. Mirrors TypeScript's
    ``Folder``.
    """

    mark: int
    names: tuple[str, ...]
    chain: tuple[Inode, ...]


# The last folder walked on each driver that is its database's only writer.
# Nothing else moves that folder, so the next path through it asks for its
# last name alone, as a kernel's dentry cache answers the names above.
FOLDERS: "weakref.WeakKeyDictionary[SqlDriver, Folder]" = (
    weakref.WeakKeyDictionary()
)


# A stat and a read can share the last walk. A series of PATH probes
# under a missing directory can share the same miss. Hold just one chain
# per mount, never file bytes, and only until the driver sees a write.
WALKS: "weakref.WeakKeyDictionary[SqlClient, tuple[int, Walk, int]]" = (
    weakref.WeakKeyDictionary()
)


def names_of(p: str) -> tuple[str, ...]:
    """The names a normalized mount path walks from the root."""
    bare = p.strip("/")
    return tuple(bare.split("/")) if bare else ()


# SQLite joins at most this many tables in one query.
_MAX_JOIN_TABLES = 64

# One query walks as many names as its limits allow: every inode column
# for the start and each name within ``MAX_COLUMNS``, two tables a name
# past the start within ``_MAX_JOIN_TABLES``, one parameter a name
# within ``MAX_PARAMS``. The columns bind first, at 19 names. A deeper
# path walks on from where the last query stopped.
_NAMES_PER_QUERY = min(
    MAX_COLUMNS // len(INODE_COLUMNS) - 1,
    (_MAX_JOIN_TABLES - 1) // 2,
    MAX_PARAMS,
)


# One statement per depth (at most _NAMES_PER_QUERY + 1), shared by
# every folder so a prepared statement can serve another starting inode.
WALK_SQL: dict[int, str] = {}


def _walk_sql(levels: int) -> str:
    held = WALK_SQL.get(levels)
    if held is not None:
        return held
    select: list[str] = []
    joins: list[str] = []
    for i in range(levels):
        select += [f"n{i}.{c} AS l{i}_{c}" for c in INODE_COLUMNS]
        if i > 0:
            joins += [
                f"LEFT JOIN fs_dentry d{i} ON d{i}.parent_ino = n{i - 1}.ino"
                f" AND d{i}.name = ?",
                f"LEFT JOIN fs_inode n{i} ON n{i}.ino = d{i}.ino",
            ]
    sql = (
        f"SELECT {', '.join(select)} FROM fs_inode n0 {' '.join(joins)}"
        "\n    WHERE n0.ino = ?"
    )
    WALK_SQL[levels] = sql
    return sql


async def _walk_from(
    client: SqlClient, start: int, names: Sequence[str]
) -> list[Inode | None]:
    """The inode ``start`` and the inode each of ``names`` reaches below
    it in turn, None from the first miss, in one query: each level joins
    the entry under the inode above it."""
    levels = len(names) + 1
    rows = await client.query(_walk_sql(levels), (*names, start))
    row = rows[0] if rows else None
    return [inode_of(row, f"l{i}_") for i in range(levels)]


async def walk(client: SqlClient, path: PathSpec | str) -> Walk:
    """Resolve ``path`` from the database's root through the mount's
    folder, ``_NAMES_PER_QUERY`` names a query, so the database walks
    every name and answers every inode on the way, and a miss stops the
    chain where it happens. Mirrors TypeScript's ``walk``."""
    p = norm(path if isinstance(path, str) else path.mount_path)
    driver = client.driver
    version = client.read_version() if driver.exclusive else None
    if version is None:
        return await _resolve_walk(client, p)
    held = WALKS.get(client)
    if held is not None and held[0] == version:
        _, last, missing = held
        if last.p == p:
            return last
        if missing > 0:
            names = names_of(p)
            if names[:missing] == last.names[:missing]:
                tail = (None,) * (len(names) + 1 - missing)
                return Walk(p, names, last.chain[:missing] + tail)
    result = await _resolve_walk(client, p)
    missing = result.chain.index(None) if None in result.chain else -1
    if missing != 0 and client.read_version() == version and driver.exclusive:
        WALKS[client] = (version, result, missing)
    return result


async def _resolve_walk(client: SqlClient, p: str) -> Walk:
    names = names_of(p)
    every = (*client.root_names, *names)
    skip = len(client.root_names)
    driver = client.driver
    remembers = driver.exclusive and bool(names)
    mark = client.structure()
    kept = FOLDERS.get(driver) if remembers else None
    if kept is not None and kept.mark == mark and kept.names == every[:-1]:
        parent, leaf = await _walk_from(client, kept.chain[-1].ino, every[-1:])
        if (
            parent is not None
            and is_dir(parent)
            and client.structure() == mark
        ):
            return Walk(p, names, (*kept.chain[:-1], parent, leaf)[skip:])
        FOLDERS.pop(driver, None)
    whole = await _walk_all(client, every)
    # The mount's folder always stands: one gone since is made again, as
    # the first op made it, and a file standing at it is ENOTDIR.
    if not _standing(whole[skip:]):
        await run_blocking(client.root_ino)
        whole = await _walk_all(client, every)
    start = whole[skip:]
    # Gone again since it was made: every name misses.
    if not _standing(start):
        return Walk(p, names, tuple(None for _ in start))
    if remembers and client.structure() == mark:
        chain = tuple(
            node
            for node in whole[: len(every)]
            if node is not None and is_dir(node)
        )
        if len(chain) == len(every):
            FOLDERS[driver] = Folder(mark, every[:-1], chain)
    return Walk(p, names, tuple(start))


def _standing(chain: list[Inode | None]) -> bool:
    # Whether the walk found the mount's folder a directory.
    return chain[0] is not None and is_dir(chain[0])


async def _walk_all(
    client: SqlClient, names: Sequence[str]
) -> list[Inode | None]:
    # The inode each of ``names`` reaches from the database's root.
    chain = await _walk_from(client, ROOT_INO, names[:_NAMES_PER_QUERY])
    for at in range(_NAMES_PER_QUERY, len(names), _NAMES_PER_QUERY):
        part = names[at : at + _NAMES_PER_QUERY]
        last = chain[-1]
        if last is None:
            chain += [None] * len(part)
        else:
            chain += (await _walk_from(client, last.ino, part))[1:]
    return chain


def target(w: Walk) -> Inode | None:
    """The inode the whole path reaches, or None."""
    return w.chain[len(w.names)]


def parent_of(w: Walk) -> Inode | None:
    """The directory that holds the path's last name, or None."""
    return w.chain[len(w.names) - 1] if w.names else None


def parent_ref(w: Walk) -> InoRef:
    """The parent as a statement names it; the walk must have found
    it."""
    parent = parent_of(w)
    return by_ino(parent.ino if parent is not None else ROOT_INO)


def leaf(w: Walk) -> str:
    """The path's last name; empty for the root."""
    return w.names[-1] if w.names else ""


def _broken_parent(w: Walk, spec: PathSpec) -> OSError | None:
    # The first error resolving the path's parents meets: a name the
    # tree does not hold is ENOENT, a plain file where a directory has
    # to be ENOTDIR, at any depth, as open(2) and rename(2) resolve a
    # path. The mount's folder gone is ENOENT whatever the path, ``/``
    # included, so no entry lands outside it.
    if w.chain[0] is None:
        return enoent(spec)
    for i in range(1, len(w.names)):
        node = w.chain[i]
        if node is None:
            return enoent(spec)
        if not is_dir(node):
            return enotdir(spec)
    return None


def check_dest_parents(w: Walk, spec: PathSpec) -> None:
    """Refuse a path whose parents are not all directories: every op
    that makes an entry creates none of them, which is ``mkdir -p``'s
    job. Mirrors TypeScript's ``checkDestParents``."""
    broken = _broken_parent(w, spec)
    if broken is not None:
        raise broken


# Every path below an inode, relative to it.
_PATHS_BELOW = """WITH RECURSIVE below (ino, rel) AS (
    SELECT ino, name FROM fs_dentry WHERE parent_ino = ?
    UNION ALL
    SELECT d.ino, b.rel || '/' || d.name
    FROM fs_dentry d JOIN below b ON d.parent_ino = b.ino)
  SELECT rel FROM below"""


def _utf8_bytes(text: str) -> int:
    return len(text.encode())


async def paths_below(client: SqlClient, ino: int) -> list[str]:
    """Every path below ``ino``, relative to it. Mirrors TypeScript's
    ``pathsBelow``.

    Args:
        client (SqlClient): the database.
        ino (int): the directory whose paths are read.
    """
    rows = await client.query(_PATHS_BELOW, (ino,))
    return [str(row["rel"]) for row in rows]


def _archive_path_bytes(client: SqlClient, w: Walk) -> int:
    # The UTF-8 byte length of the path from the database's root, as a
    # sync archive names it.
    return _utf8_bytes("/".join((*client.root_names, *w.names)))


def check_archive_path(client: SqlClient, w: Walk, spec: PathSpec) -> None:
    """Refuse, on a synced database, a path its sync archive or replica
    could not carry (see ``fits_archive``), so every hydrate can still
    encode the tree. Mirrors TypeScript's ``checkArchivePath``.

    Args:
        client (SqlClient): the database.
        w (Walk): the path as walked.
        spec (PathSpec): the operand the error names.
    """
    if client.synced() and not fits_archive((*client.root_names, *w.names)):
        raise einval(spec, "the sync archive cannot carry this path")


async def check_archive_move(
    client: SqlClient, frm: Walk, to: Walk, ino: int, spec: PathSpec
) -> None:
    """Refuse, on a synced database, moving directory ``ino`` where a
    path below it would pass ``ARCHIVE_PATH_BYTES``. A move that does not
    lengthen the directory's path reads nothing. Mirrors TypeScript's
    ``checkArchiveMove``.

    Args:
        client (SqlClient): the database.
        frm (Walk): the directory's path as walked.
        to (Walk): its destination as walked.
        ino (int): the directory.
        spec (PathSpec): the operand the error names.
    """
    if not client.synced():
        return
    at = _archive_path_bytes(client, to)
    if at <= _archive_path_bytes(client, frm):
        return
    below = await paths_below(client, ino)
    deepest = max((_utf8_bytes(rel) for rel in below), default=0)
    if deepest and at + 1 + deepest > ARCHIVE_PATH_BYTES:
        raise einval(spec, "the sync archive cannot carry this path")


def refuse_link(node: Inode, spec: PathSpec) -> None:
    """Refuse a backend link for an operation that would follow it."""
    if is_link(node):
        raise enoent(spec)


def check_file_operand(node: Inode, spec: PathSpec) -> None:
    """Check an entry for an operation on regular file data."""
    if is_dir(node):
        raise eisdir(spec)
    refuse_link(node, spec)


def check_write_target(w: Walk, spec: PathSpec) -> None:
    """Check the entry when a write would use an existing inode."""
    node = target(w)
    if node is not None:
        check_file_operand(node, spec)


def lookup_error(w: Walk, spec: PathSpec) -> OSError:
    """The error a lookup of a path the walk did not reach answers: a
    plain file above it is ENOTDIR (``cat a.txt/x``), anything else
    ENOENT. Mirrors TypeScript's ``lookupError``."""
    return _broken_parent(w, spec) or enoent(spec)


def found(w: Walk, spec: PathSpec) -> Inode:
    """The inode the path names, or the error its lookup answers."""
    node = target(w)
    if node is None:
        raise lookup_error(w, spec)
    return node


async def not_listable(w: Walk, spec: PathSpec) -> OSError:
    """The error listing a path that is no directory answers, off the
    walk."""
    at = {
        "/" + "/".join(w.names[: i + 1]): w.chain[i + 1]
        for i in range(len(w.names))
    }

    async def is_file_at(k: str) -> bool:
        node = at.get(k)
        return node is not None and not is_dir(node)

    async def is_dir_at(k: str) -> bool:
        node = at.get(k)
        return node is not None and is_dir(node)

    return await listing_error(spec, w.p, is_file_at, is_dir_at)
