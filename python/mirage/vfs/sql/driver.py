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

import contextlib
import itertools
import logging
import os
import re
import sqlite3
import threading
from collections.abc import Sequence
from typing import Literal, TypeAlias, cast

from mirage.context.serving import serving
from mirage.core.sql.constants import SCHEMA
from mirage.vfs.sql.types import SqlDialect, SqlRow, SqlStatement, SqlValue

logger = logging.getLogger(__name__)

# Each ``:memory:`` database is its own, so each driver on one gets a
# location of its own.
_memories = itertools.count(1)

# Default bounded SQLite busy timeout (milliseconds) in exclusive owner mode.
DEFAULT_BUSY_TIMEOUT_MS = 5000

# Upper bound on SQLite busy timeout (milliseconds) in exclusive owner mode.
MAX_BUSY_TIMEOUT_MS = 60_000

# Dedicated ``fs_config`` key written during exclusive owner bootstrap.
OWNER_CONFIG_KEY = "sqlite_owner"

# Supported SQLite journal modes for exclusive owner durability.
SQLITE_JOURNAL_MODES: tuple[str, ...] = ("wal", "delete")

SqliteJournalMode: TypeAlias = Literal["wal", "delete"]

LOCKED_OWNER_PRAGMAS = frozenset(
    {"locking_mode", "journal_mode", "synchronous"}
)

with contextlib.closing(sqlite3.connect(":memory:")) as _probe_conn:
    _SQLITE_USES_URI = any(
        row[0] == "USE_URI"
        for row in _probe_conn.execute("PRAGMA compile_options").fetchall()
    )


def _canonical_location(path: str) -> str:
    return os.path.realpath(path)


def _decode_pct(text: str) -> str:
    return re.sub(
        r"(?:%[0-9a-fA-F]{2})+",
        lambda m: bytes.fromhex(m.group(0).replace("%", "")).decode(
            "utf-8", errors="replace"
        ),
        text,
    )


def _file_uri_target(path: str) -> str | None:
    uri = path[5:].split("#", 1)[0]
    raw, _, query = uri.partition("?")
    if query:
        mode: str | None = None
        vfs: str | None = None
        for pair in query.split("&"):
            if "=" not in pair:
                continue
            key, _, val = pair.partition("=")
            dkey = _decode_pct(key)
            if dkey == "mode":
                mode = _decode_pct(val)
            elif dkey == "vfs":
                vfs = _decode_pct(val)
        if mode == "memory" or vfs == "memdb":
            return None
    decoded = _decode_pct(raw).split("\0", 1)[0]
    if decoded in ("", ":memory:", "//", "//localhost"):
        return None
    if decoded.startswith("//localhost/"):
        decoded = decoded[len("//localhost") :]
    return _canonical_location(decoded)


def _backing_identity(
    path: str, location: str, opened_path: str | None
) -> str:
    if path == ":memory:" or opened_path == "":
        return location
    target = opened_path
    if target is None:
        if _SQLITE_USES_URI and path.startswith("file:"):
            target = _file_uri_target(path)
            if target is None:
                return location
        else:
            target = _canonical_location(path)
    try:
        st = os.stat(target)
    except (FileNotFoundError, NotADirectoryError):
        return f"path:{target}"
    return f"inode:{st.st_dev}:{st.st_ino}"


def _validate_owner_options(
    path: str,
    owner: bool,
    busy_timeout_ms: int,
    journal_mode: SqliteJournalMode,
) -> None:
    if (
        isinstance(busy_timeout_ms, bool)
        or not isinstance(busy_timeout_ms, int)
        or busy_timeout_ms < 0
        or busy_timeout_ms > MAX_BUSY_TIMEOUT_MS
    ):
        raise ValueError(
            "SqliteDriver busy_timeout_ms must be an integer between 0 and "
            f"{MAX_BUSY_TIMEOUT_MS}"
        )
    if journal_mode not in SQLITE_JOURNAL_MODES:
        raise ValueError(
            "SqliteDriver journal_mode must be one of "
            f"{', '.join(SQLITE_JOURNAL_MODES)}"
        )
    if not owner:
        return
    if (
        path in ("", ":memory:")
        or "\0" in path
        or path.lower().startswith("file:")
    ):
        raise ValueError(
            "SqliteDriver owner mode requires a persistent SQLite file path"
        )


def _expected_synchronous(journal_mode: SqliteJournalMode) -> tuple[str, int]:
    return ("FULL", 2) if journal_mode == "wal" else ("EXTRA", 3)


def _pragma_value(db: sqlite3.Connection, sql: str) -> SqlValue:
    row = db.execute(sql).fetchone()
    if row is None:
        return None
    return cast(SqlValue, row[0])


def _safe_rollback(db: sqlite3.Connection) -> None:
    if not db.in_transaction:
        return
    try:
        db.execute("ROLLBACK")
    except sqlite3.Error as rollback_err:
        logger.debug(
            "sqlite: rollback failed after batch error: %s", rollback_err
        )


def _authorize_owner_pragma(
    action: int,
    arg1: str | None,
    arg2: str | None,
    _dbname: str | None,
    _source: str | None,
) -> int:
    if (
        action == sqlite3.SQLITE_PRAGMA
        and arg2 is not None
        and arg1 is not None
        and arg1.lower() in LOCKED_OWNER_PRAGMAS
    ):
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def _lock_owner_pragmas(db: sqlite3.Connection) -> None:
    db.set_authorizer(_authorize_owner_pragma)


def _bootstrap_owner(
    db: sqlite3.Connection,
    busy_timeout_ms: int,
    journal_mode: SqliteJournalMode,
) -> None:
    db.execute(f"PRAGMA busy_timeout = {busy_timeout_ms}")
    raw_timeout = _pragma_value(db, "PRAGMA busy_timeout")
    if raw_timeout is None or int(raw_timeout) != busy_timeout_ms:
        raise RuntimeError(
            f"sqlite owner mode failed to set busy_timeout={busy_timeout_ms} "
            f"(got {raw_timeout!r})"
        )

    lock_mode = str(
        _pragma_value(db, "PRAGMA locking_mode = EXCLUSIVE") or ""
    ).lower()
    if lock_mode != "exclusive":
        raise RuntimeError(
            "sqlite owner mode failed to enter exclusive locking_mode "
            f"(got {lock_mode})"
        )

    actual_journal = str(
        _pragma_value(db, f"PRAGMA journal_mode = {journal_mode.upper()}")
        or ""
    ).lower()
    if actual_journal != journal_mode:
        raise RuntimeError(
            f"sqlite owner mode failed to set journal_mode={journal_mode} "
            f"(got {actual_journal})"
        )

    sync_name, expected_sync = _expected_synchronous(journal_mode)
    db.execute(f"PRAGMA synchronous = {sync_name}")
    raw_sync = _pragma_value(db, "PRAGMA synchronous")
    if raw_sync is None or int(raw_sync) != expected_sync:
        raise RuntimeError(
            f"sqlite owner mode failed to set synchronous={sync_name} "
            f"(got {raw_sync!r})"
        )

    db.execute("BEGIN EXCLUSIVE")
    db.execute(SCHEMA[SqlDialect.SQLITE][0])
    db.execute(
        "INSERT INTO fs_config (key, value) VALUES (?, hex(randomblob(16))) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (OWNER_CONFIG_KEY,),
    )
    db.execute("COMMIT")

    _lock_owner_pragmas(db)


class SqliteDriver:
    """A SQLite file opened with ``sqlite3``, as the sql mount's driver.

    The file opens on the first statement, so building a mount never
    touches the disk. ``:memory:`` holds the database in this driver
    alone. ``location`` is the file's absolute path, or ``:memory:#n``,
    one per driver. When ``owner`` is true, opening proves exclusive
    ownership with a bootstrap write under verified journal and
    synchronous durability settings and exposes ``exclusive = True``
    only while that claim is held. One connection serves every caller,
    serialized by a lock, because a snapshot reads it from a worker
    thread while the loop may still write. Mirrors TypeScript's
    ``SqliteDriver``.
    """

    def __init__(
        self,
        path: str = ":memory:",
        *,
        owner: bool = False,
        busy_timeout_ms: int = DEFAULT_BUSY_TIMEOUT_MS,
        journal_mode: SqliteJournalMode = "wal",
    ) -> None:
        """Args:
        path (str): the database file, or ``:memory:``.
        owner (bool): opt into SQLite exclusive owner mode with verified
            journal and synchronous durability.
        busy_timeout_ms (int): bounded SQLite busy timeout in
            milliseconds (``0`` fails immediately on contention).
        journal_mode (SqliteJournalMode): journal mode for owner mode:
            ``'wal'`` (``synchronous=FULL``) or ``'delete'``
            (``synchronous=EXTRA``).
        """
        _validate_owner_options(path, owner, busy_timeout_ms, journal_mode)
        self.path = path
        self._owner = owner
        self._busy_timeout_ms = busy_timeout_ms
        self._journal_mode: SqliteJournalMode = journal_mode
        self._location = (
            f":memory:#{next(_memories)}"
            if path == ":memory:"
            else os.path.abspath(path)
        )
        self._open_target = _canonical_location(path) if owner else path
        self._db: sqlite3.Connection | None = None
        self._opened_path: str | None = None
        self._closed = False
        self._lock = threading.Lock()
        self._revision = 0

    @property
    def read_version(self) -> int:
        """Retire old walks before a write starts. A walk that sees the
        new version must take the same lock to query, so its first read
        waits for the writer to commit or roll back."""
        return self._revision

    @property
    def owner(self) -> bool:
        return self._owner

    @property
    def busy_timeout_ms(self) -> int:
        return self._busy_timeout_ms

    @property
    def journal_mode(self) -> SqliteJournalMode:
        return self._journal_mode

    @property
    def location(self) -> str:
        return self._location

    @property
    def dialect(self) -> SqlDialect:
        return SqlDialect.SQLITE

    @property
    def exclusive(self) -> bool:
        if self.path == ":memory:":
            return True
        return self._owner and self._db is not None

    @property
    def backing_id(self) -> str:
        """Stable OS backing key (dev+inode if present, else canonical path)."""
        return _backing_identity(
            self._open_target if self._owner else self.path,
            self._location,
            self._opened_path,
        )

    def _open(self) -> sqlite3.Connection:
        # Opening looks at the file with ``os``. That is the workspace's own
        # call, whoever awaits the statement that needs the database first.
        with serving():
            return self._connection()

    def _connection(self) -> sqlite3.Connection:
        if self._owner and self._closed:
            raise RuntimeError("SqliteDriver is closed")
        if self._db is None:
            if self._owner:
                try:
                    if os.stat(self._open_target).st_nlink > 1:
                        raise RuntimeError(
                            "SqliteDriver owner mode refuses multiply linked "
                            "(hardlinked) files"
                        )
                except FileNotFoundError:
                    pass
            # Autocommit, so a lone statement lands at once and batch
            # holds its own BEGIN and COMMIT.
            db = sqlite3.connect(
                self._open_target,
                check_same_thread=False,
                isolation_level=None,
            )
            db.row_factory = sqlite3.Row
            opened_path: str | None = None
            try:
                if self._owner:
                    _bootstrap_owner(
                        db, self._busy_timeout_ms, self._journal_mode
                    )
                if self.path != ":memory:":
                    opened_path = ""
                    for row in db.execute("PRAGMA database_list").fetchall():
                        if row["name"] == "main" and row["file"]:
                            opened_path = _canonical_location(str(row["file"]))
                            break
            except BaseException:
                try:
                    db.close()
                except sqlite3.Error as close_err:
                    logger.debug(
                        "sqlite: close failed after open error: %s",
                        close_err,
                    )
                raise
            self._opened_path = opened_path
            self._db = db
        return self._db

    def query(self, sql: str, params: Sequence[SqlValue] = ()) -> list[SqlRow]:
        with self._lock:
            if not sql.startswith("SELECT ") or ";" in sql:
                self._revision += 1
            rows = self._open().execute(sql, tuple(params)).fetchall()
        return [dict(row) for row in rows]

    def batch(self, statements: Sequence[SqlStatement]) -> None:
        with self._lock:
            self._revision += 1
            db = self._open()
            db.execute("BEGIN")
            try:
                for s in statements:
                    db.execute(s.sql, s.params)
                db.execute("COMMIT")
            except BaseException:
                _safe_rollback(db)
                raise

    def sync(self) -> None:
        """Confirm prior committed batches are durable on disk.

        Requires exclusive owner mode. Bootstraps and proves ownership on
        first call; once open, prior commits under verified
        ``synchronous`` settings are already durable so confirmation adds
        no extra I/O.
        """
        if not self._owner:
            raise RuntimeError(
                "SqliteDriver sync() requires exclusive owner mode"
            )
        with self._lock:
            db = self._open()
            if db.in_transaction:
                raise RuntimeError(
                    "SqliteDriver cannot sync inside an open transaction"
                )

    def close(self) -> None:
        with self._lock:
            self._revision += 1
            if self._owner:
                self._closed = True
            self._opened_path = None
            if self._db is not None:
                self._db.close()
                self._db = None
