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

import asyncio
import errno
import hashlib
import sqlite3
from collections.abc import Callable, Sequence
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.constants import (
    FILE,
    FLUSH_BYTES,
    READ_BYTES,
    SQL,
    TREE_ENTRY_BYTES,
)
from mirage.core.sql.fs.mkdir import mkdir
from mirage.core.sql.fs.pwrite import pwrite
from mirage.core.sql.fs.read import read
from mirage.core.sql.fs.readdir import read_tree, readdir
from mirage.core.sql.fs.rename import rename
from mirage.core.sql.fs.rm import rm_r
from mirage.core.sql.fs.set_attrs import set_attrs
from mirage.core.sql.fs.stat import stat
from mirage.core.sql.fs.write import write
from mirage.core.sql.sync import (
    HostPatch,
    Publication,
    Replica,
    SealProof,
    SealRecord,
    SqlSync,
    SyncDiscard,
    SyncFenced,
    SyncIntegrityError,
    SyncReceipt,
)
from mirage.errors.types import QuotaExceededError
from mirage.io.errors import SyncArchiveError
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.sync_archive import (
    ARCHIVE_ENTRY_LIMIT,
    ArchiveBody,
    ArchiveControl,
    ArchiveDirectory,
    ArchiveEvent,
    ArchiveFile,
    ArchiveRecord,
    ArchiveRemove,
    ArchiveSymlink,
    decode_archive,
    encode_archive,
)
from mirage.io.types import materialize
from mirage.types import LINK_TARGET_KEY, FileType, PathSpec
from mirage.utils.clock import ManualClock, run_with_system_clock
from mirage.vfs.sql.driver import SqliteDriver
from mirage.vfs.sql.sql import SqlVFS
from mirage.vfs.sql.types import SqlRow, SqlStatement, SqlValue

REPLICA = Replica("m-1", "sbx-1", "a" * 32)
SCRATCH = '{"exclude":[],"include":[]}'


class HookedDriver:
    """An owner-mode SQLite driver whose ``hook`` sees each batch before it
    runs, and whose ``seen`` lists every statement."""

    def __init__(self, path: Path) -> None:
        self.inner = SqliteDriver(str(path), owner=True)
        self.hook: Callable[[Sequence[SqlStatement]], None] | None = None
        self.seen: list[str] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    def query(self, sql: str, params: Sequence[SqlValue] = ()) -> list[SqlRow]:
        self.seen.append(sql)
        return self.inner.query(sql, params)

    def batch(self, statements: Sequence[SqlStatement]) -> None:
        self.seen += [s.sql for s in statements]
        if self.hook is not None:
            self.hook(statements)
        self.inner.batch(statements)

    def sync(self) -> None:
        self.inner.sync()


class UnownedDriver(HookedDriver):
    """A driver that cannot prove it owns its database."""

    def sync(self) -> None:
        raise RuntimeError("requires exclusive owner mode")


class SharedDriver(HookedDriver):
    """A driver that confirms durability but does not own its database."""

    @property
    def exclusive(self) -> bool:
        return False


class CountedSource:
    """An archive source that counts its ``aclose`` calls; with ``hold``
    it yields all but the archive's last byte, then waits."""

    def __init__(self, data: bytes, hold: bool = False) -> None:
        self.parts = [data[:-1], data[-1:]] if hold else [data]
        self.hold = hold
        self.waiting = asyncio.Event()
        self.closes = 0

    def __aiter__(self) -> "CountedSource":
        return self

    async def __anext__(self) -> bytes:
        if self.hold and len(self.parts) == 1:
            self.waiting.set()
            await asyncio.Event().wait()
        if not self.parts:
            raise StopAsyncIteration
        return self.parts.pop(0)

    async def aclose(self) -> None:
        self.closes += 1


@pytest.fixture
def driver(tmp_path: Path):
    hooked = HookedDriver(tmp_path / "db.sqlite")
    yield hooked
    hooked.inner.close()


def at(p: str) -> PathSpec:
    return PathSpec.from_str_path(p)


async def gathered(chunks) -> bytes:
    return b"".join([chunk async for chunk in chunks])


async def events(data: bytes) -> list[ArchiveEvent]:
    return [event async for event in decode_archive(data)]


def file(
    path: str, text: str, mode: int = 0o644, mtime_ns: int = 1_000_000_000
) -> ArchiveRecord:
    body = text.encode()
    return ArchiveRecord(
        ArchiveFile(
            path, mode, mtime_ns, len(body), hashlib.sha256(body).hexdigest()
        ),
        body,
    )


def directory(
    path: str, mode: int = 0o755, mtime_ns: int = 1_000_000_000
) -> ArchiveRecord:
    return ArchiveRecord(ArchiveDirectory(path, mode, mtime_ns))


async def opened(driver: HookedDriver, capacity: int | None = None) -> SqlSync:
    accessor = SqlAccessor(driver)  # type: ignore[arg-type]
    sync = SqlSync(accessor, driver, capacity)  # type: ignore[arg-type]
    await sync.activate("root-1", "command", SCRATCH)
    return sync


async def hydrated(
    driver: HookedDriver, capacity: int | None = None
) -> SqlSync:
    """A synced database whose replica was hydrated at the head."""
    sync = await opened(driver, capacity)
    hydrate = await sync.hydrate_archive(REPLICA)
    await gathered(hydrate.archive)
    await sync.hydrated(REPLICA, hydrate.target)
    return sync


async def sealed(
    sync: SqlSync,
    run: str,
    records: Sequence[ArchiveRecord],
    proof: SealProof = "empty",
    image: bool = False,
    patch: HostPatch | None = None,
) -> tuple[SealRecord, bytes]:
    """Arm run ``run`` and seal ``records`` as its capture, as the guest
    would."""
    state = await sync.arm(REPLICA, run, patch)
    control = ArchiveControl(
        purpose="image" if image else "capture",
        root=state.root_id,
        incarnation=REPLICA.incarnation,
        epoch=state.epoch,
        attempt=run,
        base=state.head_rev,
    )
    data = await gathered(encode_archive(control, records))
    return SealRecord(
        run,
        state.epoch,
        state.head_rev,
        hashlib.sha256(data).hexdigest(),
        0,
        proof,
        image,
    ), data


async def listing(sync: SqlSync) -> list[str]:
    return sorted((await read_tree(sync.accessor, at("/"))) or {})


async def patch_of(
    sync: SqlSync,
) -> tuple[int | None, int, list[ArchiveEvent]]:
    """The host patch the replica needs, decoded."""
    patch = await sync.host_patch(REPLICA)
    assert patch is not None
    return (
        patch.base,
        patch.target,
        await events(await gathered(patch.archive)),
    )


def inode_count(driver: HookedDriver) -> int:
    return int(
        driver.inner.query("SELECT COUNT(*) AS n FROM fs_inode")[0]["n"]
    )


def fail_stage_cleanup(statements: Sequence[SqlStatement]) -> None:
    if any(s.sql.startswith("DELETE FROM fs_data") for s in statements):
        raise RuntimeError("database unavailable during cleanup")


def receipt_of(publication: Publication) -> SyncReceipt:
    assert publication.receipt is not None, publication
    return publication.receipt


@pytest.mark.asyncio
async def test_activates_once_per_root_and_refuses_another_roots_database(
    driver,
):
    sync = await opened(driver)
    again = await sync.activate("root-1", "command", SCRATCH)
    assert (again.phase, again.head_rev, again.epoch) == ("clean", 0, 0)
    with pytest.raises(Exception, match="belongs to root root-1"):
        await sync.activate("root-2", "command", "{}")
    assert sync.accessor.synced()


@pytest.mark.asyncio
@pytest.mark.parametrize("root", ["", "bad/root", "root\n", "é", "a" * 65])
async def test_activation_refuses_an_unencodable_root(driver, root):
    accessor = SqlAccessor(driver)  # type: ignore[arg-type]
    sync = SqlSync(accessor, driver)
    with pytest.raises(SyncIntegrityError, match="root identifier"):
        await sync.activate(root, "command", SCRATCH)
    assert not accessor.synced()

    valid = "r-_".ljust(64, "0")
    assert (await sync.activate(valid, "command", SCRATCH)).root_id == valid


@pytest.mark.asyncio
async def test_activation_refuses_an_existing_tree_with_an_unrepresentable_mtime(
    driver,
):
    accessor = SqlAccessor(driver)  # type: ignore[arg-type]
    path = at("/old")
    await write(accessor, path, b"old")
    await set_attrs(accessor, path, mtime="1960-01-01T00:00:00Z")
    sync = SqlSync(accessor, driver)
    with pytest.raises(SyncIntegrityError, match="mtime"):
        await sync.activate("root-1", "command", SCRATCH)
    assert not accessor.synced()
    assert await read(accessor, path) == b"old"


@pytest.mark.asyncio
async def test_activation_refuses_a_tree_naming_one_inode_twice(driver):
    accessor = SqlAccessor(driver)  # type: ignore[arg-type]
    await write(accessor, at("/a"), b"x")
    driver.inner.batch(
        [
            SqlStatement(
                "INSERT INTO fs_dentry (name, parent_ino, ino)"
                " SELECT 'b', parent_ino, ino FROM fs_dentry WHERE name = 'a'"
            )
        ]
    )
    sync = SqlSync(accessor, driver)  # type: ignore[arg-type]

    with pytest.raises(SyncIntegrityError, match="names an inode twice"):
        await sync.activate("root-1", "command", "{}")
    assert not accessor.synced()


def test_refuses_a_sync_driver_other_than_the_accessors_own(
    driver, tmp_path: Path
):
    other = HookedDriver(tmp_path / "other.sqlite")
    try:
        with pytest.raises(SyncIntegrityError, match="accessor's own"):
            SqlSync(SqlAccessor(driver), other)  # type: ignore[arg-type]
    finally:
        other.inner.close()


@pytest.mark.asyncio
async def test_leaves_a_database_its_driver_cannot_own_without_sync_tables(
    tmp_path: Path,
):
    driver = UnownedDriver(tmp_path / "db.sqlite")
    try:
        accessor = SqlAccessor(driver)  # type: ignore[arg-type]
        sync = SqlSync(accessor, driver)  # type: ignore[arg-type]
        with pytest.raises(RuntimeError, match="exclusive owner"):
            await sync.activate("root-1", "command", "{}")
        assert not accessor.synced()
        tables = driver.inner.query(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'sync_%'"
        )
        assert tables[0]["n"] == 0
    finally:
        driver.inner.close()


@pytest.mark.asyncio
async def test_refuses_a_driver_that_does_not_own_its_database(tmp_path):
    driver = SharedDriver(tmp_path / "db.sqlite")
    try:
        accessor = SqlAccessor(driver)  # type: ignore[arg-type]
        sync = SqlSync(accessor, driver)  # type: ignore[arg-type]
        with pytest.raises(SyncIntegrityError, match="does not own"):
            await sync.activate("root-1", "command", "{}")
        assert not accessor.synced()
        tables = driver.inner.query(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'sync_%'"
        )
        assert tables[0]["n"] == 0
    finally:
        driver.inner.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["", ".", "..", "a/b", "a\0b", "é" * 128])
async def test_activation_refuses_an_invalid_dentry_name(
    driver: HookedDriver, name: str
) -> None:
    accessor = SqlAccessor(driver)
    await write(accessor, at("/entry"), b"x")
    driver.inner.batch(
        [
            SqlStatement(
                "UPDATE fs_dentry SET name = ? WHERE name = 'entry'", (name,)
            )
        ]
    )
    sync = SqlSync(accessor, driver)

    with pytest.raises(SyncIntegrityError, match="archive path"):
        await sync.activate("root-1", "command", SCRATCH)
    assert not accessor.synced()


@pytest.mark.asyncio
@pytest.mark.parametrize("encoding", ["UTF-8", "UTF-16le"])
@pytest.mark.parametrize("last", ["x", "é"])
async def test_activation_checks_nested_path_utf8_length(
    driver: HookedDriver, encoding: str, last: str
) -> None:
    if encoding == "UTF-16le":
        with closing(sqlite3.connect(driver.inner.location)) as db:
            db.execute("PRAGMA encoding = 'UTF-16le'")
            db.execute("CREATE TABLE encoding_marker (id INTEGER)")
    accessor = SqlAccessor(driver)
    parent = "/".join(["é" * 127] * 16)
    rel = f"{parent}/{'é' * 7}x{last}"
    await mkdir(accessor, at(f"/{parent}"), parents=True)
    await write(accessor, at(f"/{rel}"), b"x")
    assert driver.inner.query("PRAGMA encoding") == [{"encoding": encoding}]
    sync = SqlSync(accessor, driver)

    if last == "é":
        with pytest.raises(SyncIntegrityError, match="archive path"):
            await sync.activate("root-1", "command", SCRATCH)
        assert not accessor.synced()
    else:
        await sync.activate("root-1", "command", SCRATCH)
        hydrate = await sync.hydrate_archive(REPLICA)
        decoded = await events(await gathered(hydrate.archive))
        assert [e.path for e in decoded if isinstance(e, ArchiveFile)] == [rel]


@pytest.mark.asyncio
async def test_synced_host_ops_refuse_paths_the_archive_cannot_carry(
    driver: HookedDriver,
) -> None:
    accessor = SqlAccessor(driver)
    below = "/".join(["é" * 127] * 7 + ["é" * 107 + "x"])
    await mkdir(accessor, at(f"/d/{below.rsplit('/', 1)[0]}"), parents=True)
    await write(accessor, at(f"/d/{below}"), b"x")
    sync = SqlSync(accessor, driver)
    await sync.activate("root-1", "command", SCRATCH)
    deep = "/".join(["é" * 127] * 16)
    fits = f"{deep}/{'é' * 8}"
    name = "é" * 127 + "x"
    parent = "/".join(["é" * 127] * 8)

    await mkdir(accessor, at(f"/{deep}"), parents=True)
    await mkdir(accessor, at(f"/{parent}"), parents=True)
    await write(accessor, at(f"/{fits}"), b"x")
    await write(accessor, at(f"/{name}"), b"x")
    refused = [
        write(accessor, at(f"/{fits}x"), b"x"),
        mkdir(accessor, at(f"/{fits}x")),
        mkdir(accessor, at(f"/a/{fits}"), parents=True),
        write(accessor, at("/d/a\0b"), b"x"),
        write(accessor, at(f"/{'é' * 128}"), b"x"),
        rename(accessor, at(f"/{name}"), at(f"/{'é' * 128}")),
        rename(accessor, at("/d"), at(f"/{parent}/{'é' * 28}")),
    ]
    for op in refused:
        with pytest.raises(OSError) as exc:
            await op
        assert exc.value.errno == errno.EINVAL
    await rename(accessor, at("/d"), at(f"/{parent}/{'é' * 27}x"))
    await rename(accessor, at(f"/{parent}/{'é' * 27}x"), at("/e"))

    hydrate = await sync.hydrate_archive(REPLICA)
    decoded = await events(await gathered(hydrate.archive))
    assert sorted(
        e.path for e in decoded if isinstance(e, ArchiveFile)
    ) == sorted([f"e/{below}", fits, name])
    assert not await accessor.query("SELECT 1 FROM fs_dentry WHERE name = 'a'")


@pytest.mark.asyncio
async def test_publishes_a_delta_and_moves_to_clean_after_an_empty_group(
    driver,
):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync, "r1", [directory("src"), file("src/a.txt", "alpha")]
    )
    receipt = receipt_of(await sync.publish(seal, data))
    assert (receipt.revision, receipt.outcome) == (1, "published")
    state = await sync.state()
    assert (state.phase, state.head_rev, state.attempt, state.base_rev) == (
        "clean",
        1,
        None,
        None,
    )
    assert await listing(sync) == ["src", "src/a.txt"]
    assert await read(sync.accessor, at("/src/a.txt")) == b"alpha"


@pytest.mark.asyncio
async def test_moves_to_dirty_in_the_next_epoch_after_a_frozen_group(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")], "frozen")
    receipt_of(await sync.publish(seal, data))
    state = await sync.state()
    assert (state.phase, state.epoch, state.base_rev, state.attempt) == (
        "dirty",
        2,
        1,
        None,
    )
    seal, data = await sealed(sync, "r2", [file("b", "y")])
    assert seal.epoch == 2
    receipt_of(await sync.publish(seal, data))
    assert (await sync.state()).phase == "clean"


@pytest.mark.asyncio
async def test_delta_reclaims_removed_and_replaced_subtrees(
    driver: HookedDriver,
) -> None:
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync,
        "r1",
        [
            directory("a"),
            directory("a/n"),
            file("a/n/leaf", "old"),
            file("a-keep", "k"),
            directory("b"),
            directory("b/n"),
            file("b/n/leaf", "old"),
        ],
    )
    receipt_of(await sync.publish(seal, data))
    seal, data = await sealed(
        sync, "r2", [ArchiveRecord(ArchiveRemove("a")), file("b", "y")]
    )
    receipt_of(await sync.publish(seal, data))

    assert await listing(sync) == ["a-keep", "b"]
    assert await read(sync.accessor, at("/b")) == b"y"
    assert inode_count(driver) == 3
    assert driver.inner.query("SELECT path FROM sync_token ORDER BY path") == [
        {"path": "a-keep"},
        {"path": "b"},
    ]
    totals = (await sync.state()).totals
    assert totals is not None
    assert (totals.entries, totals.bytes) == (2, 2)


# An inode a crash left unnamed goes when the database is activated
# again; one an atomic write registered as its stage stays, for that
# write or the sweep of a later one.
@pytest.mark.asyncio
async def test_activation_keeps_a_registered_atomic_write_stage(
    driver: HookedDriver,
) -> None:
    await hydrated(driver)
    inner = driver.inner
    made = (
        "INSERT INTO fs_inode (mode, size, mtime, mtime_nsec)"
        " VALUES (?, 0, 0, 0) RETURNING ino"
    )
    staged = int(inner.query(made, (FILE,))[0]["ino"])
    left = int(inner.query(made, (FILE,))[0]["ino"])
    inner.batch(
        [
            SqlStatement(
                "INSERT INTO fs_config (key, value) VALUES (?, ?)",
                (f"stage:{staged}", "0 token"),
            )
        ]
    )
    await opened(driver)
    inos = {int(row["ino"]) for row in inner.query("SELECT ino FROM fs_inode")}
    assert staged in inos
    assert left not in inos


@pytest.mark.asyncio
async def test_records_a_noop_receipt_without_taking_a_revision(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [])
    receipt = receipt_of(await sync.publish(seal, data))
    assert (receipt.revision, receipt.outcome) == (0, "noop")
    state = await sync.state()
    assert state.last_receipt is not None
    assert (state.head_rev, state.phase, state.last_receipt.attempt) == (
        0,
        "clean",
        "r1",
    )


@pytest.mark.asyncio
async def test_returns_the_confirmed_receipt_when_a_publication_is_replayed(
    driver,
):
    sync = await hydrated(driver, capacity=1)
    first_seal, first_data = await sealed(sync, "r1", [file("a", "x")])
    assert receipt_of(await sync.publish(first_seal, first_data)).revision == 1
    seal, data = await sealed(sync, "r2", [file("a", "y")])
    confirm = driver.sync
    confirmations = 0

    def fail_confirmation_twice() -> None:
        nonlocal confirmations
        confirmations += 1
        if confirmations <= 2:
            raise RuntimeError("confirmation rejected")
        confirm()

    driver.sync = fail_confirmation_twice
    for _ in range(2):
        with pytest.raises(RuntimeError, match="confirmation rejected"):
            await sync.publish(seal, data)
    replayed = await sync.publish(seal, data)
    assert receipt_of(replayed).revision == 2
    assert await sync.publish(seal, data) == replayed
    assert confirmations == 4
    assert (await sync.state()).head_rev == 2
    mount = SqlVFS(driver=driver, capacity=1)
    assert (await mount.capacity()).used == 1
    assert await materialize(await mount.read(at("/a"))) == b"y"
    other = SealRecord(
        seal.attempt,
        seal.epoch,
        seal.base,
        "0" * 64,
        seal.exit,
        seal.proof,
        seal.image,
    )
    with pytest.raises(Exception, match="another archive"):
        await sync.publish(other, data)


@pytest.mark.asyncio
async def test_preserves_a_bad_capture_digest_when_stage_cleanup_fails(driver):
    sync = await hydrated(driver)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])

    def fail_cleanup(statements: Sequence[SqlStatement]) -> None:
        if any(s.sql.startswith("DELETE FROM fs_data") for s in statements):
            raise RuntimeError("database unavailable during cleanup")

    driver.hook = fail_cleanup
    with pytest.raises(SyncIntegrityError, match="archive digest"):
        await sync.publish(replace(seal, sha256="0" * 64), data)
    assert await listing(sync) == []
    assert (await sync.state()).attempt == "r1"

    driver.hook = None
    await sync.activate("root-1", "command", SCRATCH)
    assert inode_count(driver) == before


@pytest.mark.asyncio
async def test_closes_capture_source_when_archive_control_is_fenced(driver):
    sync = await hydrated(driver)
    state = await sync.arm(REPLICA, "r1", None)
    data = await gathered(
        encode_archive(
            ArchiveControl(
                "capture",
                "another-root",
                REPLICA.incarnation,
                epoch=state.epoch,
                attempt="r1",
                base=state.head_rev,
            ),
            [],
        )
    )
    seal = SealRecord(
        "r1",
        state.epoch,
        state.head_rev,
        hashlib.sha256(data).hexdigest(),
        0,
        "empty",
        False,
    )
    closed = False

    async def stream():
        nonlocal closed
        try:
            yield data
            pytest.fail("publication pulled past the fenced control")
        finally:
            closed = True

    source = stream()
    try:
        with pytest.raises(SyncFenced, match="archive control"):
            await sync.publish(seal, source)
        assert closed
    finally:
        await source.aclose()


@pytest.mark.asyncio
async def test_fences_a_batch_whose_lease_moved_after_it_was_read(driver):
    sync = await hydrated(driver)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])

    def move(statements: Sequence[SqlStatement]) -> None:
        if any("last_receipt = ?" in s.sql for s in statements):
            driver.hook = None
            driver.inner.batch(
                [SqlStatement("UPDATE sync_state SET epoch = epoch + 1")]
            )

    driver.hook = move
    with pytest.raises(SyncFenced):
        await sync.publish(seal, data)
    assert await listing(sync) == []
    assert (await sync.state()).head_rev == 0
    assert inode_count(driver) == before


@pytest.mark.asyncio
async def test_fences_a_batch_whose_state_row_is_gone(driver):
    sync = await hydrated(driver)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])

    def drop_row(statements: Sequence[SqlStatement]) -> None:
        if any("last_receipt = ?" in s.sql for s in statements):
            driver.hook = None
            driver.inner.batch([SqlStatement("DELETE FROM sync_state")])

    driver.hook = drop_row
    with pytest.raises(SyncFenced):
        await sync.publish(seal, data)
    assert await listing(sync) == []
    tokens = driver.inner.query("SELECT COUNT(*) AS n FROM sync_token")
    assert tokens[0]["n"] == 0
    assert inode_count(driver) == before


@pytest.mark.asyncio
async def test_reports_a_batch_that_committed_before_it_failed_by_its_receipt(
    driver,
):
    sync = await hydrated(driver)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])

    def commit_then_fail(statements: Sequence[SqlStatement]) -> None:
        if any("last_receipt = ?" in s.sql for s in statements):
            driver.hook = None
            driver.inner.batch(statements)
            raise RuntimeError("the batch response was lost")

    driver.hook = commit_then_fail
    publication = await sync.publish(seal, data)
    assert publication.outcome == "published"
    assert publication.receipt is not None
    assert (publication.receipt.attempt, publication.receipt.revision) == (
        "r1",
        1,
    )
    assert await listing(sync) == ["a"]
    state = await sync.state()
    assert (state.phase, state.head_rev, state.attempt) == ("clean", 1, None)
    assert inode_count(driver) == before + 1
    assert await sync.publish(seal, data) == publication


@pytest.mark.asyncio
async def test_throws_a_committed_batch_whose_confirmation_fails(
    driver, monkeypatch
):
    sync = await hydrated(driver)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])

    def fail_once() -> None:
        monkeypatch.undo()
        raise RuntimeError("the confirmation failed")

    def commit_then_fail(statements: Sequence[SqlStatement]) -> None:
        if any("last_receipt = ?" in s.sql for s in statements):
            driver.hook = None
            driver.inner.batch(statements)
            monkeypatch.setattr(driver, "sync", fail_once)
            raise RuntimeError("the batch response was lost")

    driver.hook = commit_then_fail
    with pytest.raises(RuntimeError, match="the confirmation failed"):
        await sync.publish(seal, data)
    publication = await sync.publish(seal, data)
    assert publication.outcome == "published"
    assert publication.receipt is not None
    assert publication.receipt.revision == 1
    assert await listing(sync) == ["a"]
    assert inode_count(driver) == before + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("image", [False, True])
@pytest.mark.parametrize(
    ("record", "reason"),
    [
        (file("n" * 256, "x"), "path"),
        (file("é" * 127 + "xy", "x"), "path"),
        (ArchiveRecord(ArchiveSymlink("link", "")), "field"),
        (ArchiveRecord(ArchiveSymlink("link", "t" * 4096)), "field"),
    ],
)
async def test_refuses_a_capture_with_an_entry_no_replica_holds(
    driver, image, record, reason
):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [directory("keep")])
    receipt = receipt_of(await sync.publish(seal, data))
    before = inode_count(driver)
    records = [directory("keep"), record] if image else [record]
    seal, data = await sealed(sync, "r2", records, image=image)

    refused = Publication("refused", code=reason)
    assert await sync.publish(seal, data) == refused
    state = await sync.state()
    assert (state.attempt, state.last_receipt, state.discard) == (
        None,
        receipt,
        SyncDiscard("r2", seal.sha256, reason),
    )
    assert await listing(sync) == ["keep"]
    assert inode_count(driver) == before
    assert await sync.publish(seal, data) == refused
    assert (await sync.arm(REPLICA, "r3", None)).attempt == "r3"


@pytest.mark.asyncio
async def test_keeps_the_run_armed_when_a_bad_transfer_names_an_unholdable_entry(
    driver,
):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [file("ok", "x")])
    state = await sync.state()
    control = ArchiveControl(
        "capture",
        state.root_id,
        REPLICA.incarnation,
        epoch=seal.epoch,
        attempt="r1",
        base=seal.base,
    )
    corrupt = await gathered(encode_archive(control, [file("n" * 256, "x")]))

    with pytest.raises(SyncIntegrityError, match="archive digest"):
        await sync.publish(seal, corrupt)
    armed = await sync.state()
    assert (armed.attempt, armed.discard) == ("r1", None)
    receipt_of(await sync.publish(seal, data))
    assert await listing(sync) == ["ok"]


@pytest.mark.asyncio
async def test_accepts_a_255_byte_name_and_a_4095_byte_link_target(driver):
    sync = await hydrated(driver)
    name = "é" * 127 + "x"
    seal, data = await sealed(
        sync,
        "r1",
        [ArchiveRecord(ArchiveSymlink("link", "t" * 4095)), file(name, "x")],
    )
    receipt_of(await sync.publish(seal, data))
    assert await listing(sync) == sorted(["link", name])


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["eof", "fenced", "truncated", "cancelled"])
async def test_stage_closes_the_archive_source_once(driver, ending):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])
    if ending == "fenced":
        data = await gathered(
            encode_archive(
                ArchiveControl(
                    "capture",
                    "another-root",
                    REPLICA.incarnation,
                    epoch=seal.epoch,
                    attempt="r1",
                    base=seal.base,
                ),
                [],
            )
        )
        seal = replace(seal, sha256=hashlib.sha256(data).hexdigest())
    if ending == "truncated":
        data = data[:-1]
    source = CountedSource(data, hold=ending == "cancelled")

    if ending == "eof":
        receipt_of(await sync.publish(seal, source))
    elif ending == "fenced":
        with pytest.raises(SyncFenced):
            await sync.publish(seal, source)
    elif ending == "truncated":
        with pytest.raises(SyncArchiveError):
            await sync.publish(seal, source)
    else:
        task = asyncio.create_task(sync.publish(seal, source))
        await source.waiting.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert source.closes == 1


@pytest.mark.asyncio
async def test_rejects_an_unparented_capture_without_charging_its_files(
    driver,
):
    sync = await hydrated(driver)
    mount = SqlVFS(driver=driver, capacity=1)
    before = await mount.capacity()
    seal, data = await sealed(sync, "r1", [file("missing/a", "x")])

    for _ in range(2):
        with pytest.raises(SyncIntegrityError, match="without its directory"):
            await sync.publish(seal, data)
        assert await mount.capacity() == before
    state = await sync.state()
    assert (state.head_rev, state.attempt) == (0, "r1")
    assert await listing(sync) == []


@pytest.mark.asyncio
async def test_recovers_a_crash_between_stage_and_splice(driver):
    sync = await hydrated(driver)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x"), file("b", "y")])

    def crash(statements: Sequence[SqlStatement]) -> None:
        if any("last_receipt = ?" in s.sql for s in statements):
            raise RuntimeError("process killed")
        if any(s.sql.startswith("DELETE FROM fs_data") for s in statements):
            raise RuntimeError("database unavailable during cleanup")

    driver.hook = crash
    with pytest.raises(RuntimeError, match="process killed"):
        await sync.publish(seal, data)
    assert inode_count(driver) == before + 2
    driver.hook = None
    reopened = SqlSync(SqlAccessor(driver), driver)  # type: ignore[arg-type]
    state = await reopened.activate("root-1", "command", SCRATCH)
    assert inode_count(driver) == before
    assert (state.phase, state.attempt) == ("dirty", "r1")
    assert receipt_of(await reopened.publish(seal, data)).revision == 1
    assert await listing(reopened) == ["a", "b"]


@pytest.mark.asyncio
async def test_replaces_the_whole_tree_with_a_full_image(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync, "r1", [file("keep", "2"), directory("old"), file("old/x", "1")]
    )
    receipt_of(await sync.publish(seal, data))
    seal, data = await sealed(
        sync,
        "r2",
        [file("keep", "new"), directory("new"), file("new/y", "3")],
        "empty",
        True,
    )
    receipt = receipt_of(await sync.publish(seal, data))
    assert (receipt.revision, receipt.outcome) == (2, "published")
    assert await listing(sync) == ["keep", "new", "new/y"]
    assert await read(sync.accessor, at("/keep")) == b"new"
    assert inode_count(driver) == 4


@pytest.mark.asyncio
@pytest.mark.parametrize("cleanup_fails", [False, True])
async def test_refuses_a_tree_past_the_capacity_and_releases_its_run(
    driver, cleanup_fails
):
    sync = await hydrated(driver, 8)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("big", "0123456789")])
    if cleanup_fails:
        driver.hook = fail_stage_cleanup
    assert await sync.publish(seal, data) == Publication(
        "refused", code="quota"
    )
    state = await sync.state()
    assert (state.phase, state.attempt, state.unpublished, state.discard) == (
        "dirty",
        None,
        1,
        SyncDiscard("r1", seal.sha256, "quota"),
    )
    assert await listing(sync) == []
    if cleanup_fails:
        assert inode_count(driver) == before + 1
        driver.hook = None
        assert (
            await sync.activate("root-1", "command", SCRATCH)
        ).discard == state.discard
    assert inode_count(driver) == before
    assert await sync.publish(seal, data) == Publication(
        "refused", code="quota"
    )


@pytest.mark.asyncio
async def test_replays_a_refused_seal_whose_confirmation_failed(
    driver, monkeypatch
):
    sync = await hydrated(driver, 8)
    before = inode_count(driver)
    seal, data = await sealed(sync, "r1", [file("big", "0123456789")])
    failure = "confirmation failed after commit"
    with monkeypatch.context() as patch:

        def fail_confirmation() -> None:
            raise RuntimeError(failure)

        patch.setattr(driver, "sync", fail_confirmation)
        with pytest.raises(RuntimeError, match=failure):
            await sync.publish(seal, data)

    assert await sync.publish(seal, data) == Publication(
        "refused", code="quota"
    )
    with pytest.raises(SyncIntegrityError):
        await sync.publish(replace(seal, sha256="0" * 64), data)
    assert await listing(sync) == []
    assert inode_count(driver) == before


@pytest.mark.asyncio
async def test_refuses_a_mount_root_the_archive_cannot_carry(driver):
    await hydrated(driver)
    mount = SqlVFS(driver=driver, root="/" + "n" * 256)

    with pytest.raises(OSError) as refused:
        await mount.write(at("/f"), b"x")
    assert refused.value.errno == errno.EINVAL
    rows = driver.inner.query("SELECT COUNT(*) AS n FROM fs_dentry")
    assert rows[0]["n"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("confirmation_fails", [False, True])
async def test_publication_updates_quota_before_the_next_host_write(
    driver, monkeypatch, confirmation_fails
):
    sync = await hydrated(driver, capacity=8)
    mount = SqlVFS(driver=driver, capacity=8)
    assert (await mount.capacity()).used == 0

    seal, data = await sealed(sync, "r1", [file("full", "12345678")])
    batch = sync.accessor.batch
    counts = []

    async def recount_before_splice(
        statements: Sequence[SqlStatement],
    ) -> None:
        if any(s.sql.startswith("INSERT INTO fs_dentry") for s in statements):
            counts.append((await mount.capacity()).used)
        await batch(statements)

    monkeypatch.setattr(sync.accessor, "batch", recount_before_splice)
    if confirmation_fails:
        failure = "confirmation failed after commit"
        with monkeypatch.context() as patch:

            def fail_confirmation() -> None:
                raise RuntimeError(failure)

            patch.setattr(driver, "sync", fail_confirmation)
            with pytest.raises(RuntimeError, match=failure):
                await sync.publish(seal, data)
        assert (await sync.state()).head_rev == 1
    else:
        assert (await sync.publish(seal, data)).outcome == "published"
    assert counts == [0]

    await sync.mark_host_write()
    with pytest.raises(OSError) as raised:
        await mount.write(at("/extra"), b"x")
    assert raised.value.errno == errno.EDQUOT
    assert await listing(sync) == ["full"]


@pytest.mark.asyncio
async def test_quota_counts_only_named_files_after_a_capture_retry(driver):
    sync = await hydrated(driver, capacity=2)
    mount = SqlVFS(driver=driver, capacity=2)
    assert (await mount.capacity()).used == 0
    seal, data = await sealed(sync, "r1", [file("a", "x")])

    driver.hook = fail_stage_cleanup
    with pytest.raises(SyncIntegrityError, match="archive digest"):
        await sync.publish(replace(seal, sha256="0" * 64), data)
    driver.hook = None
    assert (await sync.publish(seal, data)).outcome == "published"
    await sync.mark_host_write()

    await mount.write(at("/b"), b"y")

    assert await listing(sync) == ["a", "b"]
    assert (await mount.capacity()).used == 2


@pytest.mark.asyncio
async def test_refuses_a_tree_whose_hydrate_headers_pass_the_limit(driver):
    sync = await hydrated(driver)
    deep = [str(i).ljust(250, "d") for i in range(15)]
    dirs = [directory("/".join(deep[: i + 1])) for i in range(len(deep))]

    def files(start: int) -> list[ArchiveRecord]:
        return [
            file(f"{'/'.join(deep)}/f{start + i:05d}", "") for i in range(1100)
        ]

    seal, data = await sealed(sync, "r1", [*dirs, *files(0)])
    receipt_of(await sync.publish(seal, data))
    seal, data = await sealed(sync, "r2", files(1100))
    assert await sync.publish(seal, data) == Publication(
        "refused", code="limit"
    )
    assert len(await listing(sync)) == 15 + 1100


@pytest.mark.asyncio
async def test_accepts_a_hydrate_just_under_the_archive_header_limit(driver):
    sync = await hydrated(driver)
    target = "x" * 2751
    for start in (0, 1500):
        records = [
            ArchiveRecord(ArchiveSymlink(f"s{i:04d}", target))
            for i in range(start, start + 1500)
        ]
        seal, data = await sealed(sync, f"r{start}", records)
        assert (await sync.publish(seal, data)).outcome == "published"

    hydrate = await sync.hydrate_archive(REPLICA)
    decoded = await events(await gathered(hydrate.archive))
    assert sum(isinstance(event, ArchiveSymlink) for event in decoded) == 3000


@pytest.mark.asyncio
async def test_refuses_a_tree_past_the_entry_limit_after_host_writes(driver):
    sync = await hydrated(driver)
    await sync.mark_host_write()
    top = inode_count(driver)
    driver.inner.batch(
        [
            SqlStatement(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n"
                " WHERE i < ?) INSERT INTO fs_inode (mode, size, mtime)"
                " SELECT 32768, 0, 0 FROM n",
                (ARCHIVE_ENTRY_LIMIT,),
            ),
            SqlStatement(
                "INSERT INTO fs_dentry (name, parent_ino, ino)"
                " SELECT 'f' || ino, 1, ino FROM fs_inode WHERE ino > ?",
                (top,),
            ),
        ]
    )
    patch = HostPatch(0, 1, "1" * 64)
    seal, data = await sealed(
        sync, "r1", [file("one-more", "x")], "empty", False, patch
    )
    assert await sync.publish(seal, data) == Publication(
        "refused", code="limit"
    )


@pytest.mark.asyncio
async def test_undoes_an_arm_keeping_the_generation_it_took(driver):
    sync = await hydrated(driver)
    before = await sync.state()
    armed = await sync.arm(REPLICA, "r1", None)
    assert (armed.phase, armed.epoch, armed.attempt, armed.generation) == (
        "dirty",
        1,
        "r1",
        before.generation + 1,
    )
    undone = await sync.undo_arm("r1")
    assert (undone.phase, undone.epoch, undone.attempt, undone.base_rev) == (
        "clean",
        0,
        None,
        None,
    )
    assert undone.generation == before.generation + 1
    assert await sync.next_generation() == before.generation + 2


@pytest.mark.asyncio
async def test_refuses_to_arm_another_replica_or_with_host_changes_unsent(
    driver,
):
    sync = await hydrated(driver)
    with pytest.raises(SyncFenced):
        await sync.arm(Replica("m-1", "sbx-1", "b" * 32), "r1", None)
    await sync.mark_host_write()
    with pytest.raises(SyncFenced, match="needs a patch"):
        await sync.arm(REPLICA, "r1", None)


@pytest.mark.asyncio
async def test_sends_host_changes_as_a_patch_from_the_token_baseline(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync, "r1", [directory("gone"), file("gone/x", "1"), file("kept", "k")]
    )
    receipt_of(await sync.publish(seal, data))
    await sync.mark_host_write()
    await mkdir(sync.accessor, at("/new"))
    await write(sync.accessor, at("/new/n.txt"), b"host")
    await rm_r(sync.accessor, at("/gone"))
    base, target, decoded = await patch_of(sync)
    assert (base, target) == (1, 2)
    first = decoded[0]
    assert isinstance(first, ArchiveControl)
    assert (first.purpose, first.base, first.target) == ("apply", 1, 2)
    assert [
        f"{e.type}:{e.path}" if hasattr(e, "path") else e.type
        for e in decoded[1:-1]
    ] == ["remove:gone", "directory:new", "file:new/n.txt", "body"]
    await sync.arm(REPLICA, "r2", HostPatch(1, 2, "1" * 64))
    await sync.release_run("r2", None)
    state = await sync.state()
    assert (
        state.token_rev,
        state.host_dirty,
        state.phase,
        state.unpublished,
    ) == (2, False, "dirty", 1)
    assert await sync.host_patch(REPLICA) is None


@pytest.mark.asyncio
async def test_host_patch_replaces_a_directory_with_a_file(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync, "r1", [directory("a"), directory("a/b"), file("a/b/c", "old")]
    )
    receipt_of(await sync.publish(seal, data))
    await sync.mark_host_write()
    await rm_r(sync.accessor, at("/a"))
    await write(sync.accessor, at("/a"), b"new")

    base, target, decoded = await patch_of(sync)
    assert (base, target) == (1, 2)
    assert [event.type for event in decoded] == [
        "control",
        "file",
        "body",
        "end",
    ]
    assert isinstance(decoded[1], ArchiveFile)
    assert decoded[1].path == "a"


@pytest.mark.asyncio
async def test_sends_a_file_whose_mtime_was_set_back_by_hand(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync, "r1", [file("f", "aaaa", 0o644, 5_000_000_000)]
    )
    receipt_of(await sync.publish(seal, data))
    await sync.mark_host_write()
    await write(sync.accessor, at("/f"), b"bbbb")
    await set_attrs(sync.accessor, at("/f"), mtime="1970-01-01T00:00:05Z")
    statted = await stat(sync.accessor, at("/f"))
    assert (statted.modified, statted.size) == ("1970-01-01T00:00:05Z", 4)
    _, _, decoded = await patch_of(sync)
    assert [e.path for e in decoded if isinstance(e, ArchiveFile)] == ["f"]


@pytest.mark.asyncio
async def test_host_patch_streams_sparse_file_bytes_in_two_bounded_passes(
    driver,
):
    sync = await hydrated(driver)
    await sync.mark_host_write()
    path = at("/sparse")
    offset = 2 * FLUSH_BYTES
    await write(sync.accessor, path, b"a")
    await pwrite(sync.accessor, path, b"b", offset)

    patch = await sync.host_patch(REPLICA)
    assert patch is not None
    driver.seen.clear()
    archive = await gathered(patch.archive)
    assert [sql for sql in driver.seen if "FROM fs_data" in sql] == [
        SQL["chunks"],
        SQL["chunks"],
        SQL["chunk_slice"],
    ] * 2

    control, entry, *_ = await events(archive)
    assert isinstance(control, ArchiveControl)
    assert isinstance(entry, ArchiveFile)
    body = b"a" + bytes(offset - 1) + b"b"
    assert archive == await gathered(
        encode_archive(control, [ArchiveRecord(entry, body)])
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "size, reads",
    [
        (0, []),
        (1, [SQL["chunk_slice"]]),
        (READ_BYTES - 1, [SQL["chunks"]]),
        (READ_BYTES, [SQL["chunks"]]),
        (READ_BYTES + 1, [SQL["chunks"]] * 2),
    ],
)
async def test_host_patch_reads_a_file_once_up_to_read_bytes(
    driver, size, reads
):
    sync = await hydrated(driver)
    await sync.mark_host_write()
    path = at("/f")
    body = b"a" + bytes(size - 2) + b"b" if size > 1 else b"a" * size
    await write(sync.accessor, path, body[:1])
    if size > 1:
        await pwrite(sync.accessor, path, body[-1:], size - 1)

    patch = await sync.host_patch(REPLICA)
    assert patch is not None
    driver.seen.clear()
    archive = await gathered(patch.archive)
    assert [sql for sql in driver.seen if "FROM fs_data" in sql] == reads

    control, entry, *_ = await events(archive)
    assert isinstance(control, ArchiveControl)
    assert isinstance(entry, ArchiveFile)
    assert entry.size == size
    assert archive == await gathered(
        encode_archive(control, [ArchiveRecord(entry, body)])
    )


@pytest.mark.asyncio
async def test_keeps_modes_and_links_a_capture_brings_and_a_chmod(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync,
        "r1",
        [
            file("run.sh", "#!/bin/sh", 0o755),
            ArchiveRecord(ArchiveSymlink("to-run", "run.sh")),
        ],
    )
    receipt_of(await sync.publish(seal, data))
    script = await stat(sync.accessor, at("/run.sh"))
    assert (script.type, script.mode) == (FileType.FILE, 0o755)
    link = await stat(sync.accessor, at("/to-run"))
    assert (link.type, link.extra[LINK_TARGET_KEY], link.size) == (
        FileType.SYMLINK,
        "run.sh",
        6,
    )
    listed = await readdir(sync.accessor, at("/"))
    assert [(s.name, s.type) for s in listed] == [
        ("run.sh", FileType.FILE),
        ("to-run", FileType.SYMLINK),
    ]
    assert await set_attrs(sync.accessor, at("/run.sh"), mode=0o700) == {}
    assert (await stat(sync.accessor, at("/run.sh"))).mode == 0o700


@pytest.mark.asyncio
async def test_leaves_an_unsynced_database_without_sync_queries(driver):
    accessor = SqlAccessor(driver)  # type: ignore[arg-type]
    await write(accessor, at("/a"), b"x")
    await stat(accessor, at("/a"))
    await readdir(accessor, at("/"))
    assert await set_attrs(
        accessor, at("/a"), mode=0o600, mtime="2024-01-01T00:00:00Z"
    ) == {"mode": 0o600}
    before_epoch = "1969-12-31T23:59:59Z"
    assert await set_attrs(accessor, at("/a"), mtime=before_epoch) == {}
    assert (await stat(accessor, at("/a"))).modified == before_epoch
    assert [sql for sql in driver.seen if "sync_" in sql] == []


@pytest.mark.asyncio
async def test_bounded_tree_counts_symlink_target_bytes(
    driver: HookedDriver,
) -> None:
    sync = await hydrated(driver)
    target = "café"
    seal, data = await sealed(
        sync, "r1", [ArchiveRecord(ArchiveSymlink("link", target))]
    )
    receipt_of(await sync.publish(seal, data))
    room = TREE_ENTRY_BYTES + len("link") + len(target.encode())
    root = at("/")

    driver.seen.clear()
    assert (
        await run_with_memory(
            MemoryBudget(room - 1, lambda: 0), read_tree(sync.accessor, root)
        )
        is None
    )
    assert all("link_target" not in sql for sql in driver.seen)

    snapshot = await run_with_memory(
        MemoryBudget(room, lambda: 0), read_tree(sync.accessor, root)
    )
    assert snapshot is not None
    assert snapshot["link"].extra[LINK_TARGET_KEY] == target


@pytest.mark.asyncio
async def test_refuses_file_data_operations_on_a_published_symlink(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync,
        "r1",
        [
            file("café", "original"),
            ArchiveRecord(ArchiveSymlink("link", "café")),
        ],
    )
    receipt_of(await sync.publish(seal, data))
    vfs = SqlVFS(driver=driver)
    link = at("/link")
    target = at("/café")

    with pytest.raises(FileNotFoundError):
        await vfs.write(link, b"replacement")
    with pytest.raises(FileNotFoundError):
        await vfs.append(link, b"appended")
    with pytest.raises(FileNotFoundError):
        await vfs.batch_write([(link, b"replacement")])
    with pytest.raises(FileNotFoundError):
        await vfs.pwrite(link, b"placed", 1)
    with pytest.raises(FileNotFoundError):
        await vfs.create(link)
    with pytest.raises(FileNotFoundError):
        await vfs.truncate(link, 2)
    with pytest.raises(FileNotFoundError):
        await vfs.setattr(link, mode=0o600, mtime="1970-01-01T00:00:01Z")
    with pytest.raises(FileNotFoundError):
        await vfs.read(link, size=1)
    with pytest.raises(FileNotFoundError):
        await materialize(await vfs.read(link))
    with pytest.raises(FileNotFoundError):
        await vfs.copy(link, at("/copy"))
    with pytest.raises(FileNotFoundError):
        await vfs.copy(target, link)
    assert await vfs.batch_read([link], limit=10) == {}

    for row in (await vfs.stat(link), (await vfs.readdir(at("/")))[1]):
        assert (
            row.type,
            row.size,
            row.extra[LINK_TARGET_KEY],
            row.mode,
            row.modified,
        ) == (
            FileType.SYMLINK,
            5,
            "café",
            0o777,
            "1970-01-01T00:00:00Z",
        )
    assert await materialize(await vfs.read(target)) == b"original"
    assert not await vfs.exists(at("/copy"))


@pytest.mark.asyncio
async def test_host_ops_drop_the_sync_attributes_of_removed_entries(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(
        sync,
        "r1",
        [
            directory("d"),
            file("d/f", "x", 0o600),
            file("g", "y", 0o640),
            file("h", "z", 0o600),
            ArchiveRecord(ArchiveSymlink("link", "g")),
        ],
    )
    receipt_of(await sync.publish(seal, data))
    vfs = SqlVFS(driver=driver)

    await vfs.unlink(at("/link"))
    await rename(sync.accessor, at("/g"), at("/h"))
    await rm_r(sync.accessor, at("/d"))

    assert await listing(sync) == ["h"]
    assert (await vfs.stat(at("/h"))).mode == 0o640
    rows = driver.inner.query("SELECT COUNT(*) AS n FROM sync_attr")
    assert rows[0]["n"] == 1


@pytest.mark.asyncio
async def test_refuses_a_snapshot_or_restore_of_a_synced_database(driver):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [file("a", "x")])
    receipt_of(await sync.publish(seal, data))
    vfs = SqlVFS(driver=driver)

    with pytest.raises(RuntimeError, match="synced SQL database"):
        vfs.get_state()
    with pytest.raises(RuntimeError, match="synced SQL database"):
        vfs.load_state({"type": "sql", "files": {}, "dirs": ["/"]})
    assert await listing(sync) == ["a"]


@pytest.mark.asyncio
async def test_unlinking_a_published_symlink_does_not_free_quota(driver):
    sync = await hydrated(driver, capacity=8)
    seal, data = await sealed(
        sync,
        "r1",
        [
            ArchiveRecord(ArchiveSymlink("link", "target")),
            file("target", "original"),
        ],
    )
    receipt_of(await sync.publish(seal, data))
    vfs = SqlVFS(driver=driver, capacity=8)

    await vfs.unlink(at("/link"))

    with pytest.raises(QuotaExceededError):
        await vfs.write(at("/overflow"), b"x")
    assert not await vfs.exists(at("/overflow"))
    assert await materialize(await vfs.read(at("/target"))) == b"original"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mtime",
    ["1969-12-31T23:59:59.999999999Z", "2262-04-11T23:47:16.854775808Z"],
)
async def test_synced_setattr_rejects_mtimes_outside_the_archive_range(
    driver, mtime
):
    sync = await hydrated(driver)
    seal, data = await sealed(sync, "r1", [file("file", "original")])
    receipt_of(await sync.publish(seal, data))
    vfs = SqlVFS(driver=driver)
    path = at("/file")
    before = await vfs.stat(path)

    with pytest.raises(OSError) as raised:
        await vfs.setattr(path, mode=0o600, mtime=mtime)

    assert raised.value.errno == errno.EINVAL
    after = await vfs.stat(path)
    assert (after.mode, after.modified) == (before.mode, before.modified)


@pytest.mark.asyncio
async def test_synced_rewrite_after_maximum_mtime_can_be_archived(driver):
    sync = await hydrated(driver)
    await sync.mark_host_write()
    vfs = SqlVFS(driver=driver)
    path = at("/file")
    await vfs.write(path, b"old")
    assert (
        await vfs.setattr(path, mtime="2262-04-11T23:47:16.854775807Z") == {}
    )
    assert (await vfs.stat(path)).modified == "2262-04-11T23:47:16.854775Z"

    await vfs.write(path, b"new")

    _, _, records = await patch_of(sync)
    assert [
        record.path for record in records if isinstance(record, ArchiveFile)
    ] == ["file"]
    assert (
        b"".join(
            record.data
            for record in records
            if isinstance(record, ArchiveBody)
        )
        == b"new"
    )


@pytest.mark.asyncio
async def test_mtime_rollover_does_not_hide_another_files_rewrite(driver):
    sync = await opened(driver)
    vfs = SqlVFS(driver=driver)
    a, b = at("/a"), at("/b")

    async def rewrite():
        await vfs.write(a, b"a")
        await vfs.write(b, b"b")
        await vfs.setattr(b, mtime="2262-04-11T23:47:16.854775806Z")
        hydrate = await sync.hydrate_archive(REPLICA)
        await gathered(hydrate.archive)
        await sync.hydrated(REPLICA, hydrate.target)
        await sync.mark_host_write()

        await vfs.write(b, b"B")
        await vfs.write(a, b"A")

    await run_with_system_clock(ManualClock(1_700_000_000), rewrite())
    _, _, records = await patch_of(sync)
    files = [r.path for r in records if isinstance(r, ArchiveFile)]
    body = b"".join(r.data for r in records if isinstance(r, ArchiveBody))
    assert files == ["a", "b"]
    assert body == b"AB"


@pytest.mark.asyncio
async def test_two_rewrites_near_mtime_ceiling_keep_original_token_changed(
    driver,
):
    sync = await opened(driver)
    vfs = SqlVFS(driver=driver)
    a, b = at("/a"), at("/b")

    async def rewrite():
        await vfs.write(a, b"a")
        await vfs.write(b, b"b")
        await vfs.setattr(b, mtime="2262-04-11T23:47:16.854775805Z")
        hydrate = await sync.hydrate_archive(REPLICA)
        await gathered(hydrate.archive)
        await sync.hydrated(REPLICA, hydrate.target)
        await sync.mark_host_write()

        await vfs.write(b, b"B")
        await vfs.write(a, b"1")
        await vfs.write(a, b"A")

    await run_with_system_clock(ManualClock(1_700_000_000), rewrite())
    _, _, records = await patch_of(sync)
    files = [r for r in records if isinstance(r, ArchiveFile)]
    assert [(r.path, r.size) for r in files] == [("a", 1), ("b", 1)]
    assert files[0].mtime_ns > 1_700_000_000 * 10**9
    assert files[1].mtime_ns == 9_223_372_036_854_775_806
    body = b"".join(r.data for r in records if isinstance(r, ArchiveBody))
    assert body == b"AB"
