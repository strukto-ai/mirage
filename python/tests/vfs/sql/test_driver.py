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

import os
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import cast

import pytest

import mirage.vfs.sql.driver as driver_mod
from mirage.concurrency.limiter import run_blocking
from mirage.machine.sync import check_mount_sync
from mirage.machine.sync.validation import (
    activate_sync_driver,
    validate_sync_backings,
)
from mirage.vfs.sql import SqlVFS
from mirage.vfs.sql.driver import (
    MAX_BUSY_TIMEOUT_MS,
    OWNER_CONFIG_KEY,
    SqliteDriver,
    SqliteJournalMode,
)
from mirage.vfs.sql.types import SqlStatement


def test_owner_option_validation_and_non_owner_sync(tmp_path: Path) -> None:
    db_path = str(tmp_path / "bounds.db")
    for invalid in (
        ":memory:",
        "",
        "file::memory:",
        f"file:{db_path}?nolock=1",
        f"FILE:{db_path}?immutable=1",
        f"{db_path}\0extra",
    ):
        with pytest.raises(
            ValueError,
            match="owner mode requires a persistent SQLite file path",
        ):
            SqliteDriver(invalid, owner=True)

    with pytest.raises(ValueError, match="busy_timeout_ms"):
        SqliteDriver(db_path, owner=True, busy_timeout_ms=-1)
    with pytest.raises(ValueError, match="busy_timeout_ms"):
        SqliteDriver(db_path, owner=True, busy_timeout_ms=True)
    with pytest.raises(ValueError, match="busy_timeout_ms"):
        SqliteDriver(
            db_path, owner=True, busy_timeout_ms=MAX_BUSY_TIMEOUT_MS + 1
        )
    with pytest.raises(ValueError, match="journal_mode"):
        SqliteDriver(
            db_path,
            owner=True,
            journal_mode=cast(SqliteJournalMode, "memory"),
        )

    memory = SqliteDriver()
    try:
        assert memory.exclusive is True
        assert memory.backing_id == memory.location
        assert memory.owner is False
        assert memory.busy_timeout_ms == driver_mod.DEFAULT_BUSY_TIMEOUT_MS
        assert memory.journal_mode == "wal"
        with pytest.raises(AttributeError):
            memory.owner = True  # type: ignore[misc]
        with pytest.raises(
            RuntimeError, match="requires exclusive owner mode"
        ):
            memory.sync()
        memory.query("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        memory.batch([SqlStatement("INSERT INTO t VALUES (1)")])
        with pytest.raises(
            sqlite3.IntegrityError, match="UNIQUE constraint failed"
        ):
            memory.batch(
                [SqlStatement("INSERT OR ROLLBACK INTO t VALUES (1)")]
            )
        memory.batch([SqlStatement("INSERT INTO t VALUES (2)")])
        assert memory.query("SELECT id FROM t ORDER BY id") == [
            {"id": 1},
            {"id": 2},
        ]
    finally:
        memory.close()

    plain = SqliteDriver(str(tmp_path / "plain.db"))
    try:
        assert plain.exclusive is False
        with pytest.raises(
            RuntimeError, match="requires exclusive owner mode"
        ):
            plain.sync()
    finally:
        plain.close()


def test_aliases_resolve_for_backing_validation_while_location_stays_abspath(
    tmp_path: Path,
) -> None:
    real_dir = tmp_path / "real"
    nested_dir = real_dir / "nested"
    nested_dir.mkdir(parents=True)
    link_dir = tmp_path / "link-dir"
    os.symlink(nested_dir, link_dir)
    target = real_dir / "café.db"
    link_file = tmp_path / "alias.db"
    os.symlink(target, link_file)

    a = SqliteDriver(str(target))
    b = SqliteDriver(str(real_dir / "." / ".." / "real" / "café.db"))
    c = SqliteDriver(str(link_file))
    d_before = SqliteDriver(str(link_dir / ".." / "café.db"))
    assert a.location == os.path.abspath(str(target))
    assert a.location == b.location
    assert c.location == os.path.abspath(str(link_file))
    assert a.backing_id == b.backing_id == c.backing_id == d_before.backing_id

    # Owner mode opened via `link_dir/../café.db` opens `real_dir/café.db`.
    via_symlink = SqliteDriver(str(link_dir / ".." / "café.db"), owner=True)
    try:
        via_symlink.sync()
        assert via_symlink.backing_id == a.backing_id
    finally:
        via_symlink.close()

    d_after = SqliteDriver(str(link_dir / ".." / "café.db"))
    assert d_after.backing_id == a.backing_id

    hardlink = tmp_path / "hardlink.db"
    os.link(target, hardlink)
    hardlinked_owner = SqliteDriver(str(hardlink), owner=True)
    with pytest.raises(RuntimeError, match="multiply linked"):
        hardlinked_owner.sync()
    hardlinked_owner.close()
    owner = SqliteDriver(str(target), owner=True)
    hardlink_driver = SqliteDriver(str(hardlink))
    lifecycle = check_mount_sync("lifecycle")
    for alias in (c, hardlink_driver, d_after):
        with pytest.raises(
            ValueError,
            match="shares a SQL database backing with synced mount '/work'",
        ):
            validate_sync_backings(
                {
                    "/work": SqlVFS(driver=owner),
                    "/alias": SqlVFS(driver=alias),
                },
                {"/work": lifecycle},
            )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("journal_mode", "expected_sync"),
    [("wal", 2), ("delete", 3)],
)
async def test_exclusive_owner_lifecycle_authorizer_rollback_and_reopen(
    tmp_path: Path,
    journal_mode: SqliteJournalMode,
    expected_sync: int,
) -> None:
    db_path = tmp_path / f"owner-{journal_mode}.db"
    symlink_path = tmp_path / f"symlink-{journal_mode}.db"
    hardlink_path = tmp_path / f"hardlink-{journal_mode}.db"
    os.symlink(db_path, symlink_path)

    driver = SqliteDriver(
        str(db_path),
        owner=True,
        busy_timeout_ms=0,
        journal_mode=journal_mode,
    )
    assert driver.exclusive is False

    try:
        assert await activate_sync_driver("/work", driver) is driver
        assert driver.exclusive is True
        os.link(db_path, hardlink_path)

        lock_row = driver.query("PRAGMA locking_mode")[0]
        journal_row = driver.query("PRAGMA journal_mode")[0]
        sync_row = driver.query("PRAGMA synchronous")[0]
        timeout_row = driver.query("PRAGMA busy_timeout")[0]
        assert str(lock_row["locking_mode"]).lower() == "exclusive"
        assert str(journal_row["journal_mode"]).lower() == journal_mode
        assert sync_row["synchronous"] == expected_sync
        assert timeout_row["timeout"] == 0

        # String literals with PRAGMA text pass; mutating durability pragmas fail.
        assert driver.query("SELECT 'PRAGMA synchronous = OFF' AS s") == [
            {"s": "PRAGMA synchronous = OFF"}
        ]
        with pytest.raises(sqlite3.DatabaseError, match="not authorized"):
            driver.query("PRAGMA synchronous = OFF")
        with pytest.raises(sqlite3.DatabaseError, match="not authorized"):
            driver.query('PRAGMA "synchronous" = 0')
        with pytest.raises(sqlite3.DatabaseError, match="not authorized"):
            driver.batch(
                [SqlStatement("PRAGMA main./*c*/journal_mode(MEMORY)")]
            )

        claim1 = driver.query(
            "SELECT value FROM fs_config WHERE key = ?", (OWNER_CONFIG_KEY,)
        )[0]["value"]
        assert isinstance(claim1, str)

        await run_blocking(driver.sync)
        claim2 = driver.query(
            "SELECT value FROM fs_config WHERE key = ?", (OWNER_CONFIG_KEY,)
        )[0]["value"]
        assert claim2 == claim1
        driver.query("BEGIN")
        try:
            with pytest.raises(
                RuntimeError, match="cannot sync inside an open transaction"
            ):
                driver.sync()
        finally:
            driver.query("ROLLBACK")

        driver.query("PRAGMA foreign_keys = ON")
        driver.batch(
            [
                SqlStatement(
                    "CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)"
                ),
                SqlStatement(
                    "CREATE TABLE refs (id INTEGER PRIMARY KEY, "
                    "item_id INTEGER NOT NULL "
                    "REFERENCES items(id) DEFERRABLE INITIALLY DEFERRED)"
                ),
                SqlStatement("INSERT INTO items VALUES (?, ?)", (1, "first")),
            ]
        )
        driver.batch(
            [SqlStatement("INSERT INTO items VALUES (?, ?)", (2, "second"))]
        )

        for competing_path in (db_path, symlink_path, hardlink_path):
            competing = sqlite3.connect(
                str(competing_path), timeout=0, isolation_level=None
            )
            try:
                competing.execute("PRAGMA busy_timeout = 0")
                with pytest.raises(
                    sqlite3.OperationalError, match="database is locked"
                ):
                    competing.execute("SELECT * FROM items").fetchall()
                with pytest.raises(
                    sqlite3.OperationalError, match="database is locked"
                ):
                    competing.execute("INSERT INTO items VALUES (99, 'nope')")
            finally:
                competing.close()

        with pytest.raises(
            sqlite3.IntegrityError, match="UNIQUE constraint failed"
        ):
            driver.batch(
                [
                    SqlStatement(
                        "INSERT OR ROLLBACK INTO items VALUES (1, 'dup')"
                    )
                ]
            )
        with pytest.raises(
            sqlite3.IntegrityError, match="FOREIGN KEY constraint failed"
        ):
            driver.batch([SqlStatement("INSERT INTO refs VALUES (1, 999)")])

        still_blocked = sqlite3.connect(
            str(db_path), timeout=0, isolation_level=None
        )
        try:
            still_blocked.execute("PRAGMA busy_timeout = 0")
            with pytest.raises(
                sqlite3.OperationalError, match="database is locked"
            ):
                still_blocked.execute("SELECT * FROM items").fetchall()
        finally:
            still_blocked.close()

        driver.batch(
            [SqlStatement("INSERT INTO items VALUES (3, 'recovered')")]
        )
        assert driver.query("SELECT id, body FROM items ORDER BY id") == [
            {"id": 1, "body": "first"},
            {"id": 2, "body": "second"},
            {"id": 3, "body": "recovered"},
        ]

        driver.close()
        assert driver.exclusive is False
        with pytest.raises(RuntimeError, match="SqliteDriver is closed"):
            driver.sync()

        external = sqlite3.connect(
            str(db_path), timeout=0, isolation_level=None
        )
        try:
            external.execute("PRAGMA busy_timeout = 0")
            external.execute("INSERT INTO items VALUES (4, 'external')")
        finally:
            external.close()

        os.unlink(hardlink_path)
        reopened = SqliteDriver(
            str(db_path),
            owner=True,
            busy_timeout_ms=0,
            journal_mode=journal_mode,
        )
        try:
            await activate_sync_driver("/work", reopened)
            assert reopened.exclusive is True
            claim3 = reopened.query(
                "SELECT value FROM fs_config WHERE key = ?",
                (OWNER_CONFIG_KEY,),
            )[0]["value"]
            assert claim3 != claim1
            assert reopened.query("SELECT count(*) AS n FROM items") == [
                {"n": 4}
            ]
        finally:
            reopened.close()
    finally:
        driver.close()


@pytest.mark.parametrize("journal_mode", ["wal", "delete"])
def test_failed_initial_claim_closes_connection_and_honors_busy_timeouts(
    tmp_path: Path,
    journal_mode: SqliteJournalMode,
) -> None:
    db_path = tmp_path / f"contended-{journal_mode}.db"
    holder = sqlite3.connect(str(db_path), timeout=0, isolation_level=None)
    holder.execute(f"PRAGMA journal_mode = {journal_mode.upper()}")
    holder.execute(
        "CREATE TABLE fs_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    )
    holder.execute("INSERT INTO fs_config VALUES ('seed', '1')")
    holder.execute("BEGIN")
    holder.execute("SELECT * FROM fs_config").fetchall()

    contender = SqliteDriver(
        str(db_path),
        owner=True,
        busy_timeout_ms=40,
        journal_mode=journal_mode,
    )
    holder_closed = False
    try:
        t0 = time.monotonic()
        with pytest.raises(
            sqlite3.OperationalError, match="database is locked"
        ):
            contender.sync()
        assert time.monotonic() - t0 >= 0.025
        assert contender.exclusive is False

        holder.execute("COMMIT")
        holder.close()
        holder_closed = True

        contender.sync()
        assert contender.exclusive is True

        zero = SqliteDriver(
            str(db_path),
            owner=True,
            busy_timeout_ms=0,
            journal_mode=journal_mode,
        )
        t1 = time.monotonic()
        with pytest.raises(
            sqlite3.OperationalError, match="database is locked"
        ):
            zero.sync()
        assert time.monotonic() - t1 < 1.0
        assert zero.exclusive is False
        zero.close()
    finally:
        if not holder_closed:
            holder.close()
        contender.close()


@pytest.mark.parametrize("journal_mode", ["wal", "delete"])
def test_cross_process_contention_and_sigkill_lock_release(
    tmp_path: Path,
    journal_mode: SqliteJournalMode,
) -> None:
    db_path = tmp_path / f"kill-{journal_mode}.db"
    child = subprocess.Popen(
        [
            sys.executable,
            "-c",
            """
import sys, time
from mirage.vfs.sql.driver import SqliteDriver
from mirage.vfs.sql.types import SqlStatement
driver = SqliteDriver(
    sys.argv[1], owner=True, busy_timeout_ms=0, journal_mode=sys.argv[2]
)
driver.sync()
driver.batch([
    SqlStatement("CREATE TABLE persisted (v TEXT)"),
    SqlStatement("INSERT INTO persisted VALUES (?)", ("survived-sigkill",)),
])
driver.sync()
print("LOCKED", flush=True)
time.sleep(60)
""",
            str(db_path),
            journal_mode,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert child.stdout is not None
        assert child.stdout.readline().strip() == "LOCKED"

        probe = subprocess.run(
            [
                sys.executable,
                "-c",
                """
import sqlite3, sys
c = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)
c.execute("PRAGMA busy_timeout = 0")
out = []
try:
    c.execute("SELECT * FROM fs_config").fetchall()
    out.append("R_OK")
except sqlite3.OperationalError as e:
    out.append("R:" + str(e))
try:
    c.execute("INSERT INTO fs_config VALUES ('x', 'y')")
    out.append("W_OK")
except sqlite3.OperationalError as e:
    out.append("W:" + str(e))
c.close()
print("|".join(out))
""",
                str(db_path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert probe.returncode == 0
        assert "R:database is locked|W:database is locked" in probe.stdout

        driver = SqliteDriver(
            str(db_path),
            owner=True,
            busy_timeout_ms=0,
            journal_mode=journal_mode,
        )
        try:
            with pytest.raises(
                sqlite3.OperationalError, match="database is locked"
            ):
                driver.sync()
            assert driver.exclusive is False

            child.send_signal(signal.SIGKILL)
            child.wait(timeout=5)

            driver.sync()
            assert driver.exclusive is True
            assert driver.query("SELECT v FROM persisted") == [
                {"v": "survived-sigkill"}
            ]
        finally:
            driver.close()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)


def test_uri_backing_and_bootstrap_failure_guards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / "café.db"
    sqlite3.connect(str(target)).close()
    plain = SqliteDriver(str(target))

    monkeypatch.setattr(driver_mod, "_SQLITE_USES_URI", True)
    uri_host = SqliteDriver(
        f"file://localhost{tmp_path}/caf%C3%A9.db?mode=ro#f"
    )
    uri_override = SqliteDriver(f"file:{target}?flag&mode=memory&mo%64e=ro")
    uri_mem = SqliteDriver(f"file:{target}?mode=memory")
    uri_memdb = SqliteDriver(f"file:{target}?vfs=memdb")
    uri_mem_name = SqliteDriver("file::memory:?cache=shared")
    uri_missing = SqliteDriver(f"file:{tmp_path / 'absent.db'}")
    assert uri_host.backing_id == plain.backing_id
    assert uri_override.backing_id == plain.backing_id
    assert uri_mem.backing_id == uri_mem.location
    assert uri_memdb.backing_id == uri_memdb.location
    assert uri_mem_name.backing_id == uri_mem_name.location
    assert uri_missing.backing_id.startswith("path:")

    class _FakeCursor:
        def __init__(self, row: tuple[int | str] | None) -> None:
            self._row = row

        def fetchone(self) -> tuple[int | str] | None:
            return self._row

    class _FakeConn:
        in_transaction = True

        def __init__(
            self, responses: dict[str, tuple[int | str] | None]
        ) -> None:
            self._responses = responses

        def execute(self, sql: str) -> _FakeCursor:
            if sql == "ROLLBACK":
                raise sqlite3.OperationalError("rollback failed")
            return _FakeCursor(self._responses.get(sql))

    empty_conn = cast(sqlite3.Connection, _FakeConn({}))
    assert driver_mod._pragma_value(empty_conn, "PRAGMA busy_timeout") is None
    driver_mod._safe_rollback(empty_conn)

    with pytest.raises(RuntimeError, match="busy_timeout"):
        driver_mod._bootstrap_owner(
            cast(
                sqlite3.Connection, _FakeConn({"PRAGMA busy_timeout": (99,)})
            ),
            10,
            "wal",
        )
    with pytest.raises(RuntimeError, match="locking_mode"):
        driver_mod._bootstrap_owner(
            cast(
                sqlite3.Connection,
                _FakeConn(
                    {
                        "PRAGMA busy_timeout": (10,),
                        "PRAGMA locking_mode = EXCLUSIVE": ("normal",),
                    }
                ),
            ),
            10,
            "wal",
        )
    with pytest.raises(RuntimeError, match="journal_mode"):
        driver_mod._bootstrap_owner(
            cast(
                sqlite3.Connection,
                _FakeConn(
                    {
                        "PRAGMA busy_timeout": (10,),
                        "PRAGMA locking_mode = EXCLUSIVE": ("exclusive",),
                        "PRAGMA journal_mode = WAL": ("delete",),
                    }
                ),
            ),
            10,
            "wal",
        )
    with pytest.raises(RuntimeError, match="synchronous"):
        driver_mod._bootstrap_owner(
            cast(
                sqlite3.Connection,
                _FakeConn(
                    {
                        "PRAGMA busy_timeout": (10,),
                        "PRAGMA locking_mode = EXCLUSIVE": ("exclusive",),
                        "PRAGMA journal_mode = WAL": ("wal",),
                        "PRAGMA synchronous": (1,),
                    }
                ),
            ),
            10,
            "wal",
        )
