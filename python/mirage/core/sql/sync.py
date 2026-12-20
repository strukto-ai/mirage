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

import hashlib
import json
import logging
import re
from collections import defaultdict
from collections.abc import (
    AsyncGenerator,
    AsyncIterable,
    AsyncIterator,
    Iterable,
    Sequence,
)
from dataclasses import asdict, dataclass, field, replace
from functools import cmp_to_key
from typing import Any, Literal

from mirage.accessor.sql import SqlAccessor
from mirage.concurrency.limiter import run_blocking
from mirage.core.sql.constants import (
    DIR,
    FILE,
    FLUSH_BYTES,
    LINK,
    MAX_PARAMS,
    MAX_SYNC_MTIME_NS,
    READ_BYTES,
    ROOT_INO,
)
from mirage.core.sql.data import read_bytes
from mirage.core.sql.fs.capacity import invalidate_usage
from mirage.core.sql.fs.stream import read_inode_stream
from mirage.core.sql.inode import Inode, drop_inodes
from mirage.core.sql.path import paths_below
from mirage.io.errors import SyncArchiveError
from mirage.io.stream import close_quietly
from mirage.io.sync_archive import (
    ARCHIVE_ENTRY_LIMIT,
    ARCHIVE_HEADER_BYTES,
    ArchiveBody,
    ArchiveControl,
    ArchiveDirectory,
    ArchiveEnd,
    ArchiveEntry,
    ArchiveFile,
    ArchiveRecord,
    ArchiveRemove,
    ArchiveSymlink,
    decode_archive,
    encode_archive,
    fits_archive,
    fits_link_target,
)
from mirage.vfs.sql.types import SqlRow, SqlStatement, SqlValue, SyncSqlDriver

logger = logging.getLogger(__name__)

# Why the store refused a seal: ``limit`` or ``quota`` for a tree too big,
# ``path`` or ``field`` for an entry no replica holds.
_Refusal = Literal["limit", "quota", "path", "field"]

# The layout of the sync tables this module reads and writes.
SYNC_SCHEMA_VERSION = 1

# The permission bits a directory without a ``sync_attr`` row has.
DEFAULT_DIR_PERM = 0o755

# The permission bits a file without a ``sync_attr`` row has.
DEFAULT_FILE_PERM = 0o644

# The tables a synced SQLite database holds beside the tree, made on
# activation and never on an unsynced mount:
# - ``sync_state``, one row: the head revision, the replica, the lease and
#   its phase, the last receipt and any loss;
# - ``sync_attr``, per inode: permission bits, a link's target and how many
#   times its mtime was set by hand;
# - ``sync_token``, per path: the host token the replica was last brought
#   to, at ``token_rev``, whose entry count and sizes the ``tree_`` columns
#   keep;
# - ``sync_stash``, archive blocks of a stale capture.
SYNC_TABLES: tuple[str, ...] = (
    """CREATE TABLE IF NOT EXISTS sync_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    root_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('lifecycle', 'command')),
    head_rev INTEGER NOT NULL CHECK (head_rev >= 0),
    host_dirty INTEGER NOT NULL CHECK (host_dirty IN (0, 1)),
    generation INTEGER NOT NULL CHECK (generation >= 0),
    phase TEXT NOT NULL
      CHECK (phase IN ('clean', 'dirty', 'flushing', 'unconfirmed_loss')),
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    machine TEXT, sandbox_id TEXT, incarnation TEXT,
    base_rev INTEGER, attempt TEXT, patch TEXT, armed_from TEXT, discard TEXT,
    scratch TEXT NOT NULL,
    token_rev INTEGER,
    tree_entries INTEGER, tree_header_bytes INTEGER, tree_bytes INTEGER,
    last_receipt TEXT,
    unpublished INTEGER NOT NULL DEFAULT 0 CHECK (unpublished >= 0),
    loss TEXT,
    CHECK (phase <> 'clean' OR (attempt IS NULL AND base_rev IS NULL)),
    CHECK (phase <> 'dirty' OR (base_rev IS NOT NULL AND incarnation IS NOT NULL)),
    CHECK (phase <> 'flushing' OR attempt IS NOT NULL))""",
    """CREATE TABLE IF NOT EXISTS sync_attr (
    ino INTEGER PRIMARY KEY, perm INTEGER, link_target TEXT,
    mtime_generation INTEGER NOT NULL DEFAULT 0)""",
    """CREATE TABLE IF NOT EXISTS sync_token (
    path TEXT PRIMARY KEY, token TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS sync_stash (
    attempt TEXT NOT NULL, block INTEGER NOT NULL, data BLOB NOT NULL, expires INTEGER,
    PRIMARY KEY (attempt, block))""",
)

STATE_COLUMNS = """schema_version, root_id, mode, head_rev, host_dirty,
  generation, phase, epoch, machine, sandbox_id, incarnation, base_rev, attempt,
  patch, armed_from, discard, scratch, token_rev, tree_entries,
  tree_header_bytes, tree_bytes, last_receipt, unpublished, loss"""

# Every entry of the tree with its inode row and attributes, by
# root-relative path.
TREE_ROWS = f"""WITH RECURSIVE tree (ino, rel) AS (
    SELECT ino, name FROM fs_dentry WHERE parent_ino = {ROOT_INO}
    UNION ALL
    SELECT d.ino, t.rel || '/' || d.name
    FROM fs_dentry d JOIN tree t ON d.parent_ino = t.ino)
  SELECT t.rel, i.ino, i.mode, i.size, i.mtime, i.mtime_nsec,
    a.perm, a.link_target, a.mtime_generation
  FROM tree t JOIN fs_inode i ON i.ino = t.ino LEFT JOIN sync_attr a ON a.ino = i.ino"""

# The highest inode number the database ever gave, past which a stage
# numbers its own.
TOP_INO = """SELECT MAX(
    COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'fs_inode'), 0),
    COALESCE((SELECT MAX(ino) FROM fs_inode), 0)) AS top"""

# Inodes no entry names, other than the root: a stage a crash left, or
# bodies a splice unnamed. A registered atomic write's stage is left to
# its writer, or to the sweep of a later atomic write.
UNNAMED = f"""SELECT i.ino FROM fs_inode i
  WHERE i.ino <> {ROOT_INO}
    AND NOT EXISTS (SELECT 1 FROM fs_dentry d WHERE d.ino = i.ino)
    AND NOT EXISTS (SELECT 1 FROM fs_config c
      WHERE c.key = 'stage:' || CAST(i.ino AS TEXT))
  LIMIT 500"""

# A lease phase.
SyncPhase = Literal["clean", "dirty", "flushing", "unconfirmed_loss"]

# Which trigger publishes the root.
SyncMode = Literal["lifecycle", "command"]

# Why a seal may stand as its run's boundary.
SealProof = Literal["empty", "frozen"]


@dataclass(frozen=True)
class HostPatch:
    """A host patch queued with an arm: the replica goes from revision
    ``base`` to ``target`` by the archive whose transfer digest is
    ``sha256``. Mirrors TypeScript's ``HostPatch``."""

    base: int
    target: int
    sha256: str


@dataclass(frozen=True)
class Replica:
    """The replica a lease names. Mirrors TypeScript's ``Replica``."""

    machine: str
    sandbox_id: str
    incarnation: str


@dataclass(frozen=True)
class SyncReceipt:
    """What a confirmed publication records for its run, and what the
    guest's ACK repeats. Mirrors TypeScript's ``SyncReceipt``."""

    attempt: str
    epoch: int
    base: int
    sha256: str
    revision: int
    exit: int | None
    proof: SealProof
    outcome: Literal["published", "noop"]
    image: bool


@dataclass(frozen=True)
class SyncDiscard:
    """A seal the store refused, which the next run's ``pre`` names to
    drop, and the code it was refused with: ``limit`` or ``quota`` for a
    tree too big, ``path`` or ``field`` for an entry no replica holds.
    Mirrors TypeScript's ``SyncDiscard``."""

    attempt: str
    sha256: str
    code: _Refusal


@dataclass(frozen=True)
class SyncLoss:
    """The durable record of a replica lost while its changes were
    unpublished: the revision the store holds, the epoch and sandbox lost,
    when, and how many runs' changes were lost with it. Mirrors
    TypeScript's ``SyncLoss``."""

    revision: int
    epoch: int
    sandbox: str | None
    at: str
    runs: int


@dataclass(frozen=True)
class TreeTotals:
    """The size of the tree at the token baseline, as the restorable limit
    and the capacity read it: its entries, their hydrate header bytes,
    and its files' bytes. Mirrors TypeScript's
    ``TreeTotals``."""

    entries: int
    header_bytes: int
    bytes: int


@dataclass(frozen=True)
class SyncState:
    """The decoded ``sync_state`` row. Mirrors TypeScript's
    ``SyncState``."""

    root_id: str
    mode: SyncMode
    head_rev: int
    host_dirty: bool
    generation: int
    phase: SyncPhase
    epoch: int
    replica: Replica | None
    base_rev: int | None
    attempt: str | None
    patch: HostPatch | None
    discard: SyncDiscard | None
    scratch: str
    token_rev: int | None
    totals: TreeTotals | None
    last_receipt: SyncReceipt | None
    unpublished: int
    loss: SyncLoss | None


@dataclass(frozen=True)
class SealRecord:
    """A sealed capture as the guest reports it; ``sha256`` is the digest
    of the whole archive, as its transfer carries it. Mirrors TypeScript's
    ``SealRecord``."""

    attempt: str
    epoch: int
    base: int
    sha256: str
    exit: int | None
    proof: SealProof
    image: bool


@dataclass(frozen=True)
class Publication:
    """How a publication ended: its receipt, or the code a refusal names.
    Mirrors TypeScript's ``Publication``."""

    outcome: Literal["published", "noop", "refused"]
    receipt: SyncReceipt | None = None
    code: _Refusal | None = None


@dataclass(frozen=True)
class ReplicaArchive:
    """An archive that brings a replica from revision ``base`` (none for a
    hydrate) to ``target``. Mirrors TypeScript's ``ReplicaArchive``."""

    base: int | None
    target: int
    archive: AsyncIterator[bytes]


class SyncFenced(Exception):
    """The lease does not hold what the operation requires; nothing
    changed. Mirrors TypeScript's ``SyncFenced``."""

    code = "fenced"


class SyncIntegrityError(Exception):
    """Durable state that contradicts itself, or an archive that is not
    its seal's. Mirrors TypeScript's ``SyncIntegrityError``."""

    code = "integrity"


_Kind = Literal["directory", "file", "symlink"]


@dataclass(frozen=True)
class _TreeNode:
    """One entry of the tree."""

    ino: int
    kind: _Kind
    perm: int
    size: int
    mtime: int
    nsec: int
    generation: int
    target: str | None


@dataclass
class _Splice:
    """A capture's effect on the tree: the tree it leaves, its statements,
    the inodes it unnamed and the paths it touched."""

    tree: dict[str, _TreeNode]
    statements: list[SqlStatement]
    unnamed: list[int]
    touched: set[str] = field(default_factory=set)


@dataclass(frozen=True)
class _Condition:
    """A guard on the singleton row: the batch fails whole unless ``sql``
    holds."""

    sql: str
    params: tuple[SqlValue, ...] = ()


def _node_of(row: SqlRow) -> _TreeNode:
    mode = int(row["mode"] or 0)
    kind: _Kind = (
        "directory" if mode == DIR else "symlink" if mode == LINK else "file"
    )
    perm = row.get("perm")
    target = row.get("link_target")
    return _TreeNode(
        ino=int(row["ino"] or 0),
        kind=kind,
        perm=(
            int(perm)
            if perm is not None
            else DEFAULT_DIR_PERM
            if kind == "directory"
            else DEFAULT_FILE_PERM
        ),
        size=int(row.get("size") or 0),
        mtime=int(row.get("mtime") or 0),
        nsec=int(row.get("mtime_nsec") or 0),
        generation=int(row.get("mtime_generation") or 0),
        target=None if target is None else str(target),
    )


def _token_of(node: _TreeNode) -> str:
    """The host token of one entry: every field a host change moves, so a
    replica brought to a tree sees each path whose token differs. A file
    rewritten in place moves its mtime, and one whose mtime was set back
    moves its generation."""
    return ":".join(
        [
            node.kind,
            str(node.ino),
            f"{node.mtime}.{node.nsec:09d}",
            str(node.generation),
            str(node.size),
            str(node.perm),
            node.target or "",
        ]
    )


def _node_of_token(token: str) -> _TreeNode:
    """The entry a host token describes."""
    kind, ino, stamp, generation, size, perm, *target = token.split(":")
    mtime, _, nsec = stamp.partition(".")
    return _TreeNode(
        ino=int(ino),
        kind=kind,  # type: ignore[arg-type]
        perm=int(perm),
        size=int(size),
        mtime=int(mtime),
        nsec=int(nsec or 0),
        generation=int(generation),
        target=":".join(target) if kind == "symlink" else None,
    )


def _mtime_ns(node: _TreeNode) -> int:
    return node.mtime * 1_000_000_000 + node.nsec


def _split_ns(ns: int) -> tuple[int, int]:
    return ns // 1_000_000_000, ns % 1_000_000_000


def _parent_of(path: str) -> str:
    return path.rpartition("/")[0]


def _utf8_length(text: str) -> int:
    return len(text.encode())


def _header_bytes(path: str, node: _TreeNode) -> int:
    """The bytes in one entry's canonical hydrate header."""
    quoted = _utf8_length(json.dumps(path, ensure_ascii=False))
    stamp = _mtime_ns(node)
    if node.kind == "directory":
        return quoted + len(
            f'{{"mode":{node.perm},"mtimeNs":"{stamp}",'
            '"path":,"type":"directory"}'
        )
    if node.kind == "file":
        return quoted + len(
            f'{{"mode":{node.perm},"mtimeNs":"{stamp}","path":,'
            f'"sha256":"{"0" * 64}","size":{node.size},"type":"file"}}'
        )
    return (
        quoted
        + _utf8_length(json.dumps(node.target or "", ensure_ascii=False))
        + len('{"path":,"target":,"type":"symlink"}')
    )


def _totals_of(tree: dict[str, _TreeNode]) -> TreeTotals:
    """The totals of ``tree``."""
    header_total = 0
    size_total = 0
    for path, node in tree.items():
        header_total += _header_bytes(path, node)
        if node.kind == "file":
            size_total += node.size
    return TreeTotals(len(tree), header_total, size_total)


def _totals_after(
    totals: TreeTotals, before: dict[str, _TreeNode], splice: _Splice
) -> TreeTotals:
    """``totals`` after a splice: less each touched path's entry before
    it, plus its entry after."""
    entries, header_total, size_total = (
        totals.entries,
        totals.header_bytes,
        totals.bytes,
    )
    for path in splice.touched:
        old = before.get(path)
        now = splice.tree.get(path)
        if old is not None:
            entries -= 1
            header_total -= _header_bytes(path, old)
            size_total -= old.size if old.kind == "file" else 0
        if now is not None:
            entries += 1
            header_total += _header_bytes(path, now)
            size_total += now.size if now.kind == "file" else 0
    return TreeTotals(entries, header_total, size_total)


def _totals_params(totals: TreeTotals) -> tuple[int, int, int]:
    return totals.entries, totals.header_bytes, totals.bytes


def _fits_one_archive(totals: TreeTotals, root: str, revision: int) -> bool:
    """Whether ``root`` at ``revision`` fits one hydrate archive's wire limits."""
    if (
        totals.entries > ARCHIVE_ENTRY_LIMIT
        or max(totals.bytes, revision) > 2**53 - 1
    ):
        return False
    control = ArchiveControl("hydrate", root, "0" * 32, target=revision)
    end = ArchiveEnd(totals.entries, totals.bytes, "0" * 64)
    fixed = sum(
        _utf8_length(
            json.dumps(
                asdict(header), ensure_ascii=False, separators=(",", ":")
            )
        )
        for header in (control, end)
    )
    return totals.header_bytes + fixed <= ARCHIVE_HEADER_BYTES


def _parsed(value: Any) -> dict[str, Any] | None:
    return None if value is None else json.loads(str(value))


def _compare_paths(a: str, b: str) -> int:
    """Paths in archive order: component by component, by code point (as
    UTF-8 bytes order them)."""
    left, right = a.split("/"), b.split("/")
    return (left > right) - (left < right)


def _predicate(condition: _Condition) -> SqlStatement:
    """``INSERT`` that voids the batch unless the state row holds
    ``condition``: it would add a second row 1, or a row with no phase
    where the row is gone, and the table refuses both."""
    return SqlStatement(
        "INSERT INTO sync_state (id, phase) SELECT 1, NULL WHERE NOT EXISTS"
        f" (SELECT 1 FROM sync_state WHERE id = 1 AND ({condition.sql}))",
        condition.params,
    )


def _armed_at(state: SyncState) -> _Condition:
    """The lease holding run ``state.attempt`` at ``state``'s epoch, head
    and replica."""
    return _Condition(
        "phase = 'dirty' AND epoch = ? AND attempt = ? AND base_rev = ?"
        " AND head_rev = ? AND incarnation = ?",
        (
            state.epoch,
            state.attempt,
            state.head_rev,
            state.head_rev,
            None if state.replica is None else state.replica.incarnation,
        ),
    )


def _per_inodes(table: str, inos: Sequence[int]) -> list[SqlStatement]:
    """Statements that delete ``inos``' rows from ``table``, at most
    ``MAX_PARAMS`` a statement."""
    out: list[SqlStatement] = []
    for i in range(0, len(inos), MAX_PARAMS):
        batch = tuple(inos[i : i + MAX_PARAMS])
        slots = ", ".join("?" for _ in batch)
        out.append(
            SqlStatement(f"DELETE FROM {table} WHERE ino IN ({slots})", batch)
        )
    return out


class _UnholdableEntry(SyncArchiveError):
    """An entry a capture names that no replica can hold, refused by the
    rule the replica's own check names. ``publish`` refuses its seal."""

    def __init__(self, code: Literal["path", "field"]) -> None:
        """Args:
        code (Literal["path", "field"]): the rule the entry breaks.
        """
        super().__init__(code)
        self.code: Literal["path", "field"] = code


def _replica_refusal(entry: ArchiveEntry) -> Literal["path", "field"] | None:
    """The rule an entry no replica can hold breaks, or None: ``path``
    for a name past 255 bytes, ``field`` for a link target that is empty
    or past 4095 bytes. The archive's rules allow both.

    Args:
        entry (ArchiveEntry): the entry a capture names.
    """
    if not fits_archive(entry.path.split("/")):
        return "path"
    if isinstance(entry, ArchiveSymlink) and not fits_link_target(
        entry.target
    ):
        return "field"
    return None


async def _borrowed(
    source: AsyncIterator[bytes],
) -> AsyncGenerator[bytes, None]:
    """Read ``source`` for a reader that closes what it reads when it
    stops; ``source`` itself stays open for its owner to close.

    Args:
        source (AsyncIterator[bytes]): the bytes to read.
    """
    async for data in source:
        yield data


def _same_control(a: ArchiveControl, b: ArchiveControl) -> bool:
    return a == b


def _upsert_token(path: str, token: str) -> SqlStatement:
    return SqlStatement(
        "INSERT INTO sync_token (path, token) VALUES (?, ?)"
        " ON CONFLICT(path) DO UPDATE SET token = excluded.token",
        (path, token),
    )


def _touched_tokens(splice: _Splice) -> list[SqlStatement]:
    """Statements that bring the ``sync_token`` rows of the paths a splice
    touched to its tree."""
    out: list[SqlStatement] = []
    for path in splice.touched:
        node = splice.tree.get(path)
        out.append(
            SqlStatement("DELETE FROM sync_token WHERE path = ?", (path,))
            if node is None
            else _upsert_token(path, _token_of(node))
        )
    return out


def _spliced(
    before: dict[str, _TreeNode],
    entries: Sequence[ArchiveEntry],
    staged: dict[str, _TreeNode],
    first: int,
    image: bool,
) -> _Splice:
    """The tree a capture leaves, and the statements that make it from
    ``before``: an image replaces every entry; a delta removes, replaces
    and adds the paths it names. A kept directory keeps its inode; every
    other entry it writes is a new inode numbered from ``first``, a file's
    the one staged for it."""
    tree = {} if image else dict(before)
    children: defaultdict[str, set[str]] = defaultdict(set)
    for path in tree:
        children[_parent_of(path)].add(path)
    unnamed = [node.ino for node in before.values()] if image else []
    touched = set(before) if image else set()
    named: list[SqlStatement] = []
    next_ino = first

    def drop_at(path: str) -> None:
        if path not in tree:
            return
        children[_parent_of(path)].remove(path)
        gone = [path]
        while gone:
            each = gone.pop()
            gone.extend(children.pop(each, ()))
            unnamed.append(tree.pop(each).ino)
            touched.add(each)

    def name(path: str, node: _TreeNode) -> None:
        up = _parent_of(path)
        parent = tree.get(up) if up else None
        if up and (parent is None or parent.kind != "directory"):
            raise SyncIntegrityError(
                f"the capture names {path} without its directory"
            )
        named.append(
            SqlStatement(
                "INSERT INTO fs_dentry (name, parent_ino, ino) VALUES (?, ?, ?)",
                (
                    path[len(up) + 1 :] if up else path,
                    ROOT_INO if parent is None else parent.ino,
                    node.ino,
                ),
            )
        )
        tree[path] = node
        children[up].add(path)
        touched.add(path)

    for entry in entries:
        path = entry.path
        old = tree.get(path)
        if isinstance(entry, ArchiveRemove):
            drop_at(path)
        elif isinstance(entry, ArchiveDirectory):
            seconds, nanoseconds = _split_ns(entry.mtime_ns)
            if old is not None and old.kind == "directory":
                tree[path] = replace(
                    old, perm=entry.mode, mtime=seconds, nsec=nanoseconds
                )
                touched.add(path)
                named += [
                    SqlStatement(
                        "UPDATE fs_inode SET mtime = ?, mtime_nsec = ?"
                        " WHERE ino = ?",
                        (seconds, nanoseconds, old.ino),
                    ),
                    SqlStatement(
                        "INSERT INTO sync_attr (ino, perm) VALUES (?, ?)"
                        " ON CONFLICT(ino) DO UPDATE SET perm = excluded.perm",
                        (old.ino, entry.mode),
                    ),
                ]
                continue
            drop_at(path)
            node = _TreeNode(
                next_ino,
                "directory",
                entry.mode,
                0,
                seconds,
                nanoseconds,
                0,
                None,
            )
            next_ino += 1
            named += [
                SqlStatement(
                    "INSERT INTO fs_inode (ino, mode, size, mtime, mtime_nsec)"
                    " VALUES (?, ?, 0, ?, ?)",
                    (node.ino, DIR, seconds, nanoseconds),
                ),
                SqlStatement(
                    "INSERT INTO sync_attr (ino, perm) VALUES (?, ?)",
                    (node.ino, entry.mode),
                ),
            ]
            name(path, node)
        elif isinstance(entry, ArchiveFile):
            body = staged.get(path)
            if body is None:
                raise SyncIntegrityError(f"{path} was not staged")
            drop_at(path)
            name(path, body)
        else:
            drop_at(path)
            node = _TreeNode(
                next_ino,
                "symlink",
                0o777,
                _utf8_length(entry.target),
                0,
                0,
                0,
                entry.target,
            )
            next_ino += 1
            named += [
                SqlStatement(
                    "INSERT INTO fs_inode (ino, mode, size, mtime, mtime_nsec)"
                    " VALUES (?, ?, ?, 0, 0)",
                    (node.ino, LINK, node.size),
                ),
                SqlStatement(
                    "INSERT INTO sync_attr (ino, perm, link_target)"
                    " VALUES (?, ?, ?)",
                    (node.ino, node.perm, entry.target),
                ),
            ]
            name(path, node)
    unlinked = (
        [SqlStatement("DELETE FROM fs_dentry")]
        if image
        else _per_inodes("fs_dentry", unnamed)
    )
    return _Splice(tree, unlinked + named, unnamed, touched)


class SqlSync:
    """The publication engine of one synced SQLite database rooted at
    ``/``: its sync tables, the lease, the guarded batch that splices a
    sealed capture into the tree with its receipt and the lease's next
    phase, and the host patches and hydrate archives that bring a replica
    to the store's head. Every method assumes the caller holds the root's
    exclusive permit. Mirrors TypeScript's ``SqlSync``."""

    def __init__(
        self,
        accessor: SqlAccessor,
        driver: SyncSqlDriver,
        capacity: int | None = None,
    ) -> None:
        """
        Args:
            accessor (SqlAccessor): the mount's database, served from
                ``/``.
            driver (SyncSqlDriver): the accessor's own driver, proven its
                exclusive owner.
            capacity (int | None): the most bytes the named tree's files
                may hold, or None.
        """
        if driver is not accessor.driver:
            raise SyncIntegrityError(
                "the sync driver is not the accessor's own"
            )
        self.accessor = accessor
        self.driver = driver
        self.capacity = capacity

    async def activate(
        self, root_id: str, mode: SyncMode, scratch: str
    ) -> SyncState:
        """Make the sync tables and the state row, or check the ones
        there, and reclaim what an interrupted publication left. The
        driver proves it owns the database before anything changes. The
        accessor's ops then read and write permission bits, links and
        mtime generations.

        Args:
            root_id (str): the root's identity, fixed when the row is
                first made.
            mode (SyncMode): the trigger that publishes it.
            scratch (str): the exclude and include rules, as the guest
                reads them.
        """
        if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", root_id) is None:
            raise SyncIntegrityError("invalid sync archive root identifier")
        if self.accessor.root != "/":
            raise SyncIntegrityError(
                "a synced mount serves the whole"
                f" database, not {self.accessor.root}"
            )
        await run_blocking(self.driver.sync)
        if not self.driver.exclusive:
            raise SyncIntegrityError(
                "the sync driver does not own its database"
            )
        aliased = await self.accessor.query(
            "SELECT 1 FROM fs_dentry GROUP BY ino HAVING COUNT(*) > 1 LIMIT 1"
        )
        if aliased:
            raise SyncIntegrityError("the tree names an inode twice")
        seconds, nanoseconds = _split_ns(MAX_SYNC_MTIME_NS)
        invalid = await self.accessor.query(
            "SELECT 1 FROM fs_dentry d JOIN fs_inode i ON i.ino = d.ino"
            " WHERE i.mode IN (?, ?) AND"
            " (i.mtime < 0 OR i.mtime > ? OR (i.mtime = ? AND i.mtime_nsec > ?))"
            " LIMIT 1",
            (DIR, FILE, seconds, seconds, nanoseconds),
        )
        if invalid:
            raise SyncIntegrityError(
                "the tree has an mtime outside the archive range"
            )
        invalid_names = await self.accessor.query(
            "SELECT 1 FROM fs_dentry WHERE name IN ('', '.', '..')"
            " OR instr(name, '/') > 0 OR instr(name, char(0)) > 0 LIMIT 1"
        )
        if invalid_names or not all(
            fits_archive(rel.split("/"))
            for rel in await paths_below(self.accessor, ROOT_INO)
        ):
            raise SyncIntegrityError("the tree has an invalid archive path")
        await self.accessor.batch(
            [
                *(SqlStatement(sql) for sql in SYNC_TABLES),
                SqlStatement(
                    "INSERT INTO sync_state (id, schema_version, root_id, mode,"
                    " head_rev, host_dirty, generation, phase, epoch, scratch)"
                    " SELECT 1, ?, ?, ?, 0, 0, 0, 'clean', 0, ?"
                    " WHERE NOT EXISTS (SELECT 1 FROM sync_state WHERE id = 1)",
                    (SYNC_SCHEMA_VERSION, root_id, mode, scratch),
                ),
            ]
        )
        state = await self.state()
        if state.root_id != root_id or state.mode != mode:
            raise SyncIntegrityError(
                f"database belongs to root {state.root_id} ({state.mode}),"
                f" not {root_id} ({mode})"
            )
        if state.scratch != scratch:
            await self.accessor.batch(
                [
                    SqlStatement(
                        "UPDATE sync_state SET scratch = ? WHERE id = 1",
                        (scratch,),
                    )
                ]
            )
        self.accessor.mark_synced()
        await self._reclaim()
        await run_blocking(self.driver.sync)
        return await self.state()

    async def state(self) -> SyncState:
        """The state row as it stands."""
        rows = await self.accessor.query(
            f"SELECT {STATE_COLUMNS} FROM sync_state WHERE id = 1"
        )
        if not rows:
            raise SyncIntegrityError("sync_state has no row")
        row = rows[0]
        if int(row["schema_version"] or 0) != SYNC_SCHEMA_VERSION:
            raise SyncIntegrityError(
                f"unsupported sync schema {row['schema_version']!r}"
            )

        patch = _parsed(row.get("patch"))
        discard = _parsed(row.get("discard"))
        receipt = _parsed(row.get("last_receipt"))
        loss = _parsed(row.get("loss"))
        machine = row.get("machine")
        incarnation = row.get("incarnation")
        entries = row.get("tree_entries")
        base_rev = row.get("base_rev")
        token_rev = row.get("token_rev")
        return SyncState(
            root_id=str(row["root_id"]),
            mode=str(row["mode"]),  # type: ignore[arg-type]
            head_rev=int(row["head_rev"] or 0),
            host_dirty=int(row["host_dirty"] or 0) == 1,
            generation=int(row["generation"] or 0),
            phase=str(row["phase"]),  # type: ignore[arg-type]
            epoch=int(row["epoch"] or 0),
            replica=(
                None
                if machine is None or incarnation is None
                else Replica(
                    str(machine),
                    str(row.get("sandbox_id") or ""),
                    str(incarnation),
                )
            ),
            base_rev=None if base_rev is None else int(base_rev),
            attempt=(
                None if row.get("attempt") is None else str(row["attempt"])
            ),
            patch=None if patch is None else HostPatch(**patch),
            discard=None if discard is None else SyncDiscard(**discard),
            scratch=str(row["scratch"]),
            token_rev=None if token_rev is None else int(token_rev),
            totals=(
                None
                if entries is None
                else TreeTotals(
                    int(entries),
                    int(row["tree_header_bytes"] or 0),
                    int(row["tree_bytes"] or 0),
                )
            ),
            last_receipt=None if receipt is None else SyncReceipt(**receipt),
            unpublished=int(row["unpublished"] or 0),
            loss=None if loss is None else SyncLoss(**loss),
        )

    async def _guarded(
        self,
        condition: _Condition,
        statements: Sequence[SqlStatement],
        *,
        changes_usage: bool = False,
    ) -> None:
        """Run ``statements`` in one batch behind ``condition``, then
        confirm them. A batch the condition voided is ``SyncFenced``."""
        try:
            await self.accessor.batch([_predicate(condition), *statements])
        except Exception as err:
            rows = await self.accessor.query(
                f"SELECT CASE WHEN {condition.sql} THEN 1 ELSE 0 END AS holds"
                " FROM sync_state WHERE id = 1",
                condition.params,
            )
            if not rows or int(rows[0]["holds"] or 0) != 1:
                raise SyncFenced(
                    f"the lease moved under the batch: {err}"
                ) from err
            raise
        finally:
            if changes_usage:
                invalidate_usage(self.accessor.driver)
        await run_blocking(self.driver.sync)

    async def next_generation(self) -> int:
        """A fresh admission generation, confirmed before it is used:
        every exec and every ``close_admission`` takes one."""
        await self.accessor.batch(
            [
                SqlStatement(
                    "UPDATE sync_state SET generation = generation + 1 WHERE id = 1"
                )
            ]
        )
        await run_blocking(self.driver.sync)
        return (await self.state()).generation

    async def mark_host_write(self) -> int:
        """Take a new head revision for a host mutation, confirmed before
        the mutation lands, which then reaches the replica as the next
        patch. Refused unless the lease is clean."""
        state = await self.state()
        if state.phase != "clean":
            raise SyncFenced(
                f"a host write needs a clean lease, not {state.phase}"
            )
        await self._guarded(
            _Condition("phase = 'clean' AND head_rev = ?", (state.head_rev,)),
            [
                SqlStatement(
                    "UPDATE sync_state SET head_rev = head_rev + 1,"
                    " host_dirty = 1 WHERE id = 1"
                )
            ],
        )
        return state.head_rev + 1

    async def arm(
        self, replica: Replica, run: str, patch: HostPatch | None
    ) -> SyncState:
        """Arm the lease for run ``run`` at the head it starts from, with
        the host patch queued for it, and take its launch generation:
        ``dirty(epoch, run, base)`` from ``clean`` (a new epoch) or from a
        dirty lease no run holds (the same epoch). The replica must be the
        one the lease names, holding a host-token baseline. Confirmed
        before the run launches.

        Args:
            replica (Replica): the replica the run executes on.
            run (str): the run's identifier, used once.
            patch (HostPatch | None): the host patch ``pre`` applies, or
                None when the replica is at the head.
        """
        state = await self.state()
        free = state.phase == "clean" or (
            state.phase == "dirty" and state.attempt is None
        )
        if not free:
            raise SyncFenced(
                f"cannot arm {run}: the lease is {state.phase}"
                f" for {state.attempt}"
            )
        if (
            state.replica is None
            or state.replica.incarnation != replica.incarnation
            or state.token_rev is None
        ):
            raise SyncFenced(
                f"replica {replica.incarnation} is not the"
                " lease's hydrated replica"
            )
        if (
            state.host_dirty
            if patch is None
            else (
                patch.base != state.token_rev or patch.target != state.head_rev
            )
        ):
            raise SyncFenced(
                f"the replica at {state.token_rev} needs a patch"
                f" to {state.head_rev}"
            )
        epoch = state.epoch + 1 if state.phase == "clean" else state.epoch
        armed_from = {
            "phase": state.phase,
            "epoch": state.epoch,
            "base": state.base_rev,
        }
        await self._guarded(
            _Condition(
                "(phase = 'clean' OR (phase = 'dirty' AND attempt IS NULL))"
                " AND head_rev = ? AND incarnation = ? AND token_rev = ?",
                (state.head_rev, replica.incarnation, state.token_rev),
            ),
            [
                SqlStatement(
                    "UPDATE sync_state SET phase = 'dirty', epoch = ?,"
                    " attempt = ?, base_rev = head_rev, patch = ?,"
                    " armed_from = ?, generation = generation + 1"
                    " WHERE id = 1",
                    (
                        epoch,
                        run,
                        None if patch is None else json.dumps(asdict(patch)),
                        json.dumps(armed_from),
                    ),
                )
            ],
        )
        return await self.state()

    async def undo_arm(self, run: str) -> SyncState:
        """Return an armed lease to the phase the arm replaced, after
        ``pre`` refused run ``run`` before changing the replica, so an idle
        replica's later loss is not taken for one.

        Args:
            run (str): the armed run.
        """
        state = await self.state()
        if state.phase != "dirty" or state.attempt != run:
            raise SyncFenced(f"run {run} is not armed")
        rows = await self.accessor.query(
            "SELECT armed_from FROM sync_state WHERE id = 1"
        )
        armed_from = _parsed(rows[0].get("armed_from")) if rows else None
        if armed_from is None:
            raise SyncIntegrityError(f"run {run} has no armed_from record")
        await self._guarded(
            _Condition("phase = 'dirty' AND attempt = ?", (run,)),
            [
                SqlStatement(
                    "UPDATE sync_state SET phase = ?, epoch = ?, base_rev = ?,"
                    " attempt = NULL, patch = NULL, armed_from = NULL"
                    " WHERE id = 1",
                    (
                        armed_from["phase"],
                        armed_from["epoch"],
                        armed_from["base"],
                    ),
                )
            ],
        )
        return await self.state()

    async def release_run(
        self, run: str, discard: SyncDiscard | None
    ) -> SyncState:
        """Leave run ``run`` unpublished: the guest recorded a failure for
        it, or the store refused its seal, which ``discard`` names for the
        next ``pre`` to drop. The lease stays dirty with no run, and the
        run's host patch counts as applied.

        Args:
            run (str): the armed run.
            discard (SyncDiscard | None): the seal to drop, if any.
        """
        state = await self.state()
        self._require_armed(state, run)
        tree = await self._tree()
        await self._guarded(
            _armed_at(state),
            [
                *await self._all_tokens(tree),
                SqlStatement(
                    "UPDATE sync_state SET attempt = NULL, patch = NULL,"
                    " armed_from = NULL, host_dirty = 0,"
                    " token_rev = head_rev, tree_entries = ?,"
                    " tree_header_bytes = ?, tree_bytes = ?, discard = ?,"
                    " unpublished = unpublished + 1 WHERE id = 1",
                    (
                        *_totals_params(_totals_of(tree)),
                        None
                        if discard is None
                        else json.dumps(asdict(discard)),
                    ),
                ),
            ],
        )
        return await self.state()

    def _require_armed(self, state: SyncState, run: str) -> None:
        if (
            state.phase != "dirty"
            or state.attempt != run
            or state.base_rev != state.head_rev
        ):
            raise SyncFenced(
                f"lease {state.phase}({state.epoch}, {state.attempt})"
                f" does not hold run {run}"
            )

    async def publish(
        self, seal: SealRecord, archive: bytes | AsyncIterable[bytes]
    ) -> Publication:
        """Publish the sealed capture of the armed run: stage its file
        bodies, then in one guarded batch splice its delta (or replace the
        tree with its image), write its receipt and the lease's next phase
        from the seal's proof: ``clean`` after an empty group,
        ``dirty(epoch + 1)`` after a frozen one. A capture that changes
        nothing keeps the head revision. A replay of a confirmed
        publication returns its receipt, and so does a batch that
        committed before it failed, which its own change fences. A capture
        that names an entry no replica holds, or a tree past one hydrate
        archive or the capacity, is refused, and its run released with the
        seal to discard; a replay of that seal returns the refusal.

        Args:
            seal (SealRecord): the seal as the guest recorded it.
            archive (bytes | AsyncIterable[bytes]): the seal's archive
                bytes.
        """
        state = await self.state()
        replayed = await self._published(state, seal)
        if replayed is not None:
            return replayed
        discarded = state.discard
        if discarded is not None and discarded.attempt == seal.attempt:
            if discarded.sha256 != seal.sha256:
                raise SyncIntegrityError(
                    f"run {seal.attempt} sealed another archive"
                )
            await run_blocking(self.driver.sync)
            await self._reclaim()
            return Publication("refused", code=discarded.code)
        self._require_armed(state, seal.attempt)
        if seal.epoch != state.epoch or seal.base != state.head_rev:
            raise SyncFenced(
                f"seal {seal.attempt} is for epoch {seal.epoch} at {seal.base}"
            )
        expected = ArchiveControl(
            purpose="image" if seal.image else "capture",
            root=state.root_id,
            incarnation=(
                "" if state.replica is None else state.replica.incarnation
            ),
            epoch=seal.epoch,
            attempt=seal.attempt,
            base=seal.base,
        )
        try:
            entries, staged, next_ino = await self._stage(
                expected, seal.sha256, archive
            )
        except _UnholdableEntry as refused:
            return await self._refuse(seal, refused.code)
        try:
            known = (
                state.totals
                if state.patch is None
                and state.token_rev == state.head_rev
                and not seal.image
                else None
            )
            before = (
                await self._tree()
                if known is None
                else await self._baseline_at(entries)
            )
            splice = _spliced(before, entries, staged, next_ino, seal.image)
            totals = _totals_after(known or _totals_of(before), before, splice)
            changed = bool(entries) or (seal.image and bool(before))
            revision = state.head_rev + 1 if changed else state.head_rev
            code: _Refusal | None = (
                "limit"
                if not _fits_one_archive(totals, state.root_id, revision)
                else "quota"
                if self.capacity is not None and totals.bytes > self.capacity
                else None
            )
            if code is not None:
                refusal = await self._refuse(seal, code)
                await self._drop_failed_stage(staged)
                return refusal
            receipt = SyncReceipt(
                attempt=seal.attempt,
                epoch=seal.epoch,
                base=seal.base,
                sha256=seal.sha256,
                revision=revision,
                exit=seal.exit,
                proof=seal.proof,
                outcome="published" if changed else "noop",
                image=seal.image,
            )
            if seal.proof == "empty":
                phase, epoch, base_rev = "clean", state.epoch, None
            else:
                phase, epoch, base_rev = "dirty", state.epoch + 1, revision
            tokens = (
                await self._all_tokens(splice.tree)
                if known is None
                else _touched_tokens(splice)
            )
            await self._guarded(
                _armed_at(state),
                [
                    *splice.statements,
                    *tokens,
                    SqlStatement(
                        "UPDATE sync_state SET head_rev = ?, host_dirty = 0,"
                        " patch = NULL, armed_from = NULL, phase = ?, epoch = ?,"
                        " attempt = NULL, base_rev = ?, token_rev = ?,"
                        " tree_entries = ?, tree_header_bytes = ?, tree_bytes = ?,"
                        " last_receipt = ?, discard = NULL, unpublished = 0"
                        " WHERE id = 1",
                        (
                            revision,
                            phase,
                            epoch,
                            base_rev,
                            revision,
                            *_totals_params(totals),
                            json.dumps(asdict(receipt)),
                        ),
                    ),
                ],
                changes_usage=changed,
            )
            await self._drop(splice.unnamed)
            return Publication(receipt.outcome, receipt=receipt)
        except SyncFenced:
            try:
                now: SyncState | None = await self.state()
            except Exception:
                now = None
            landed = None if now is None else await self._published(now, seal)
            if landed is not None:
                return landed
            await self._drop_failed_stage(staged)
            raise
        except BaseException:
            await self._drop_failed_stage(staged)
            raise

    async def _published(
        self, state: SyncState, seal: SealRecord
    ) -> Publication | None:
        """The publication the store already holds for ``seal``'s run,
        confirmed again, or None when it holds none: a replayed seal, or a
        batch whose confirmation was lost.

        Args:
            state (SyncState): the store's state as just read.
            seal (SealRecord): the run's seal.
        """
        receipt = state.last_receipt
        if receipt is None or receipt.attempt != seal.attempt:
            return None
        if receipt.sha256 != seal.sha256:
            raise SyncIntegrityError(
                f"run {seal.attempt} published another archive"
            )
        await run_blocking(self.driver.sync)
        await self._reclaim()
        return Publication(receipt.outcome, receipt=receipt)

    async def _refuse(self, seal: SealRecord, code: _Refusal) -> Publication:
        """Release the seal's run with the seal to discard, refused as
        ``code``.

        Args:
            seal (SealRecord): the refused seal.
            code (_Refusal): the code it is refused with.
        """
        await self.release_run(
            seal.attempt, SyncDiscard(seal.attempt, seal.sha256, code)
        )
        return Publication("refused", code=code)

    async def _stage(
        self,
        expected: ArchiveControl,
        sha256: str,
        archive: bytes | AsyncIterable[bytes],
    ) -> tuple[list[ArchiveEntry], dict[str, _TreeNode], int]:
        """Decode the archive into unnamed inodes, numbered past every
        inode the database ever gave, in bounded batches; check its
        control record, that a replica can hold each entry, and that its
        bytes are the ones the seal names. An entry no replica holds is
        refused only once the bytes prove to be the seal's, so a bad
        transfer leaves the run to retry. A failed stage drops what it
        made. The stage closes the archive's source once, however
        decoding ends."""
        chunk_size = await self.accessor.chunk_size()
        rows = await self.accessor.query(TOP_INO)
        next_ino = int(rows[0]["top"] or 0) + 1 if rows else 1
        transfer_digest: str | None = None
        entries: list[ArchiveEntry] = []
        staged: dict[str, _TreeNode] = {}
        pending: list[SqlStatement] = []
        landed = 0
        ino = 0
        index = 0
        carry = b""

        def take_digest(digest: str) -> None:
            nonlocal transfer_digest
            transfer_digest = digest

        async def flush() -> None:
            nonlocal pending, landed
            await self.accessor.batch(pending)
            pending = []
            landed = 0

        def land(data: bytes) -> None:
            nonlocal index, landed
            pending.append(
                SqlStatement(
                    "INSERT INTO fs_data (ino, chunk_index, data)"
                    " VALUES (?, ?, ?)",
                    (ino, index, data),
                )
            )
            index += 1
            landed += len(data)

        in_file = False
        refusal: Literal["path", "field"] | None = None
        source = archive if isinstance(archive, bytes) else aiter(archive)
        decoded = decode_archive(
            source if isinstance(source, bytes) else _borrowed(source),
            take_digest,
        )
        try:
            async for event in decoded:
                if refusal is not None:
                    continue
                if isinstance(event, ArchiveControl):
                    if not _same_control(event, expected):
                        raise SyncFenced(
                            f"archive control {event} is not the seal's"
                        )
                elif isinstance(event, ArchiveBody):
                    if not in_file:
                        raise SyncIntegrityError("a body outside a file")
                    data = carry + event.data
                    at = 0
                    while at + chunk_size <= len(data):
                        land(data[at : at + chunk_size])
                        at += chunk_size
                    carry = data[at:]
                    if landed >= FLUSH_BYTES:
                        await flush()
                elif not isinstance(event, ArchiveEnd):
                    if in_file and carry:
                        land(carry)
                    in_file, carry = False, b""
                    refusal = _replica_refusal(event)
                    if refusal is not None:
                        continue
                    entries.append(event)
                    if not isinstance(event, ArchiveFile):
                        continue
                    ino, index = next_ino, 0
                    next_ino += 1
                    seconds, nanoseconds = _split_ns(event.mtime_ns)
                    staged[event.path] = _TreeNode(
                        ino,
                        "file",
                        event.mode,
                        event.size,
                        seconds,
                        nanoseconds,
                        0,
                        None,
                    )
                    pending += [
                        SqlStatement(
                            "INSERT INTO fs_inode (ino, mode, size, mtime,"
                            " mtime_nsec) VALUES (?, ?, ?, ?, ?)",
                            (ino, FILE, event.size, seconds, nanoseconds),
                        ),
                        SqlStatement(
                            "INSERT INTO sync_attr (ino, perm) VALUES (?, ?)",
                            (ino, event.mode),
                        ),
                    ]
                    in_file = event.size > 0
                    if len(pending) >= MAX_PARAMS:
                        await flush()
            if in_file and carry:
                land(carry)
            await flush()
            if transfer_digest != sha256:
                raise SyncIntegrityError(
                    f"archive digest {transfer_digest} is not the seal's {sha256}"
                )
            if refusal is not None:
                raise _UnholdableEntry(refusal)
        except BaseException:
            await self._drop_failed_stage(staged)
            raise
        finally:
            await close_quietly(decoded)
            await close_quietly(source)
        return entries, staged, next_ino

    async def _drop_failed_stage(self, staged: dict[str, _TreeNode]) -> None:
        """Try to reclaim staged inodes while preserving the capture error."""
        try:
            await self._drop([node.ino for node in staged.values()])
        except Exception:
            logger.debug("could not reclaim the failed capture stage")

    async def _tree(self) -> dict[str, _TreeNode]:
        """The named tree, by root-relative path."""
        return {
            str(row["rel"]): _node_of(row)
            for row in await self.accessor.query(TREE_ROWS)
        }

    async def _baseline_at(
        self, entries: Sequence[ArchiveEntry]
    ) -> dict[str, _TreeNode]:
        """The entries a capture's paths name in the token baseline, which
        holds the tree as the store last confirmed it: each path, its
        directory, and everything under a directory the capture
        replaces."""
        known: dict[str, _TreeNode] = {}
        paths: dict[str, None] = {}
        for entry in entries:
            paths[entry.path] = None
            up = _parent_of(entry.path)
            if up:
                paths[up] = None
        listed = list(paths)
        for i in range(0, len(listed), MAX_PARAMS):
            batch = tuple(listed[i : i + MAX_PARAMS])
            slots = ", ".join("?" for _ in batch)
            for row in await self.accessor.query(
                f"SELECT path, token FROM sync_token WHERE path IN ({slots})",
                batch,
            ):
                known[str(row["path"])] = _node_of_token(str(row["token"]))
        for entry in entries:
            node = known.get(entry.path)
            if (
                isinstance(entry, ArchiveDirectory)
                or node is None
                or node.kind != "directory"
            ):
                continue
            for row in await self.accessor.query(
                "SELECT path, token FROM sync_token"
                " WHERE path > ? AND path < ?",
                (f"{entry.path}/", f"{entry.path}0"),
            ):
                known[str(row["path"])] = _node_of_token(str(row["token"]))
        return known

    async def _all_tokens(
        self, tree: dict[str, _TreeNode]
    ) -> list[SqlStatement]:
        """Statements that bring every path's ``sync_token`` row to
        ``tree``'s token."""
        stored = {
            str(row["path"]): str(row["token"])
            for row in await self.accessor.query(
                "SELECT path, token FROM sync_token"
            )
        }
        out: list[SqlStatement] = []
        for path, node in tree.items():
            token = _token_of(node)
            if stored.pop(path, None) != token:
                out.append(_upsert_token(path, token))
        out += [
            SqlStatement("DELETE FROM sync_token WHERE path = ?", (path,))
            for path in stored
        ]
        return out

    async def _drop(self, inos: Sequence[int]) -> None:
        """Delete ``inos`` where no entry names them, with their bodies and
        attributes."""
        await self.accessor.batch(drop_inodes(self.accessor, inos))

    async def _reclaim(self) -> None:
        """Delete, in bounded batches, every inode no entry names, its
        bodies and attributes: what a splice unnamed, or a stage a crash
        left."""
        while True:
            inos = [
                int(row["ino"] or 0)
                for row in await self.accessor.query(UNNAMED)
            ]
            if not inos:
                break
            invalidate_usage(self.accessor.driver)
            await self.accessor.batch(
                [
                    *_per_inodes("fs_data", inos),
                    *_per_inodes("sync_attr", inos),
                    *_per_inodes("fs_inode", inos),
                ]
            )
        await self.accessor.batch(
            [
                SqlStatement(
                    "DELETE FROM sync_attr WHERE ino NOT IN"
                    " (SELECT ino FROM fs_inode)"
                )
            ]
        )

    async def host_patch(self, replica: Replica) -> ReplicaArchive | None:
        """The host patch that brings the lease's replica from its token
        baseline to the head: every path whose token changed, and the
        top-most removed ones. None when the replica is at the head. The
        archive streams, one file's bytes at a time.

        Args:
            replica (Replica): the replica the patch is for.
        """
        state = await self.state()
        if (
            state.replica is None
            or state.replica.incarnation != replica.incarnation
            or state.token_rev is None
        ):
            raise SyncFenced(
                f"replica {replica.incarnation} has no token"
                " baseline; hydrate it"
            )
        if not state.host_dirty:
            return None
        tree = await self._tree()
        stored = {
            str(row["path"]): str(row["token"])
            for row in await self.accessor.query(
                "SELECT path, token FROM sync_token"
            )
        }
        items: list[tuple[str, _TreeNode | None]] = []
        for path in stored:
            if path in tree:
                continue
            parent = _parent_of(path)
            if not parent or (
                parent in tree and tree[parent].kind == "directory"
            ):
                items.append((path, None))
        items += [
            (path, node)
            for path, node in tree.items()
            if stored.get(path) != _token_of(node)
        ]
        control = ArchiveControl(
            purpose="apply",
            root=state.root_id,
            incarnation=replica.incarnation,
            base=state.token_rev,
            target=state.head_rev,
        )
        return ReplicaArchive(
            state.token_rev,
            state.head_rev,
            encode_archive(control, self._records_of(items)),
        )

    async def hydrate_archive(self, replica: Replica) -> ReplicaArchive:
        """The whole tree at the head as a hydrate archive for a fresh
        replica, streamed one file's bytes at a time. ``hydrated`` records
        the replica's baseline once the guest confirms it.

        Args:
            replica (Replica): the replica to make.
        """
        state = await self.state()
        tree = await self._tree()
        control = ArchiveControl(
            purpose="hydrate",
            root=state.root_id,
            incarnation=replica.incarnation,
            target=state.head_rev,
        )
        return ReplicaArchive(
            None,
            state.head_rev,
            encode_archive(control, self._records_of(list(tree.items()))),
        )

    async def hydrated(self, replica: Replica, revision: int) -> SyncState:
        """Record that ``replica`` holds the tree at ``revision`` (a
        confirmed hydrate): the lease names it, its token baseline is the
        tree's, and host changes before it count as sent.

        Args:
            replica (Replica): the replica the guest confirmed.
            revision (int): the revision its hydrate archive carried.
        """
        state = await self.state()
        if state.phase != "clean" or state.head_rev != revision:
            raise SyncFenced(
                f"a hydrate at {revision} is not the clean head"
                f" {state.head_rev}"
            )
        tree = await self._tree()
        await self._guarded(
            _Condition("phase = 'clean' AND head_rev = ?", (revision,)),
            [
                *await self._all_tokens(tree),
                SqlStatement(
                    "UPDATE sync_state SET machine = ?, sandbox_id = ?,"
                    " incarnation = ?, host_dirty = 0, token_rev = head_rev,"
                    " tree_entries = ?, tree_header_bytes = ?, tree_bytes = ?,"
                    " discard = NULL, last_receipt = NULL, unpublished = 0"
                    " WHERE id = 1",
                    (
                        replica.machine,
                        replica.sandbox_id,
                        replica.incarnation,
                        *_totals_params(_totals_of(tree)),
                    ),
                ),
            ],
        )
        return await self.state()

    async def _records_of(
        self, items: Iterable[tuple[str, _TreeNode | None]]
    ) -> AsyncIterator[ArchiveRecord]:
        """Archive records for ``items``, a removal where the node is
        None, in path order. A file up to ``READ_BYTES`` is read once,
        and those bytes give both its digest and its body; a larger one
        is streamed twice, a window at a time."""

        by_path = cmp_to_key(_compare_paths)
        ordered = sorted(items, key=lambda item: by_path(item[0]))
        for path, node in ordered:
            if node is None:
                yield ArchiveRecord(ArchiveRemove(path))
            elif node.kind == "directory":
                yield ArchiveRecord(
                    ArchiveDirectory(path, node.perm, _mtime_ns(node))
                )
            elif node.kind == "symlink":
                yield ArchiveRecord(ArchiveSymlink(path, node.target or ""))
            else:
                inode = Inode(node.ino, FILE, node.size, node.mtime, node.nsec)
                body: bytes | AsyncIterator[bytes]
                if inode.size <= READ_BYTES:
                    body = await read_bytes(self.accessor, inode)
                    digest = hashlib.sha256(body)
                else:
                    digest = hashlib.sha256()
                    async for chunk in read_inode_stream(self.accessor, inode):
                        digest.update(chunk)
                    body = read_inode_stream(self.accessor, inode)
                yield ArchiveRecord(
                    ArchiveFile(
                        path,
                        node.perm,
                        _mtime_ns(node),
                        inode.size,
                        digest.hexdigest(),
                    ),
                    body,
                )
