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
import contextlib
import logging
import uuid
from collections.abc import AsyncIterator, Sequence
from pathlib import Path
from typing import Protocol

import pytest
import pytest_asyncio

from mirage.execution.sql import SqlExecutionStore
from mirage.shell.console import Channel
from mirage.utils.clock import Clock, ManualClock
from mirage.vfs.sql.driver import SqliteDriver
from mirage.vfs.sql.postgres import PostgresSqlDriver
from mirage.vfs.sql.types import SqlDriver, SqlStatement
from tests.fixtures.execution_store import PersistentStoreCases, line_of
from tests.fixtures.postgres import ON_POSTGRES, fresh_database


class Open(Protocol):
    def __call__(
        self, lease_seconds: float | None = ..., clock: Clock | None = ...
    ) -> SqlExecutionStore: ...


@pytest_asyncio.fixture(params=["sqlite", ON_POSTGRES])
async def stores(
    request: pytest.FixtureRequest, tmp_path: Path
) -> AsyncIterator[Open]:
    scope = f"test/{uuid.uuid4().hex}/"
    drivers: list[SqlDriver] = []
    opened: list[SqlExecutionStore] = []
    database = contextlib.ExitStack()
    dsn = (
        database.enter_context(fresh_database())
        if request.param == "postgres"
        else ""
    )

    def open_store(
        lease_seconds: float | None = 30.0, clock: Clock | None = None
    ) -> SqlExecutionStore:
        driver: SqlDriver = (
            SqliteDriver(str(tmp_path / "execution.db"))
            if request.param == "sqlite"
            else PostgresSqlDriver(dsn)
        )
        drivers.append(driver)
        store = SqlExecutionStore(
            driver, scope, lease_seconds=lease_seconds, clock=clock
        )
        opened.append(store)
        return store

    yield open_store
    for store in opened:
        await store.close()
    for driver in drivers:
        driver.close()
    database.close()


class TestSqlExecutionStore(PersistentStoreCases):
    """Run the persistent store contract with SQLite and Postgres."""


@pytest.mark.asyncio
async def test_a_console_reaches_every_store_and_ends_once(
    stores: Open,
) -> None:
    first, second = stores(), stores()
    writer, reader = first.console("c"), second.console("c")
    waiting = asyncio.ensure_future(reader.wait(1))
    assert (await writer.append(Channel.STDOUT, b"hi")).seq == 0
    assert (await writer.append(Channel.STDERR, b"oops")).seq == 1
    async with asyncio.timeout(5):
        await waiting
    chunks, cursor, dropped = await reader.read_from(0)
    assert [(c.channel, c.data) for c in chunks] == [
        (Channel.STDOUT, b"hi"),
        (Channel.STDERR, b"oops"),
    ]
    assert (cursor, dropped) == (2, False)
    assert [c.data for c in (await reader.read_from(1, 1))[0]] == [b"oops"]
    ended = asyncio.ensure_future(writer.wait_ended())
    await reader.append(Channel.CONTROL, b"exit:0")
    async with asyncio.timeout(5):
        await ended
    late = await writer.append(Channel.STDOUT, b"late")
    assert (late.seq, late.channel) == (2, Channel.CONTROL)
    assert len((await reader.read_from(0))[0]) == 3


# A console goes once no job list names it.
@pytest.mark.asyncio
async def test_a_console_is_dropped_once_no_list_names_it(
    stores: Open,
) -> None:
    store = stores()
    await store.console("c").append(Channel.STDOUT, b"x")
    listed = {"jobs": {"1": {"console": "c"}}, "generation": 1}
    assert await store.cas_set("s", listed, 0)
    assert await store.cas_set("s", {"jobs": {}, "generation": 2}, 1)
    assert (await stores().console("c").read_from(0))[0] == []


@pytest.mark.asyncio
async def test_one_daemon_holds_the_lease_while_it_renews(
    stores: Open,
) -> None:
    # Both stores read one manual clock, so the lease lapses when the test
    # moves it. On real time a runner that took 0.2 s between two calls
    # lapsed it early, and the next daemon took the lease it was refused.
    clock = ManualClock()
    a = stores(lease_seconds=0.2, clock=clock)
    b = stores(lease_seconds=0.2, clock=clock)
    assert await a.holder() is None
    assert await a.lease("a") is None
    assert await b.lease("b") == "a"
    assert await b.holder() == "a"
    await b.release("b")
    assert await a.lease("a") is None
    clock.advance(0.3)
    assert await b.holder() is None
    assert await b.lease("b") is None
    assert await a.lease("a") == "b"
    await b.release("b")
    assert await a.holder() is None


@pytest.mark.asyncio
async def test_a_daemons_processes_reach_every_store_and_go(
    stores: Open,
) -> None:
    a, b = stores(), stores()
    record = {"pid": 2, "command": "sleep 30"}
    await a.publish("a", {"2": record}, 2)
    assert await b.processes() == {"a": {"2": record}}
    await b.request_stop("a", 2, 15)
    await b.request_stop("a", 3, 9)
    assert await a.take_stops("a") == [(2, 15), (3, 9)]
    assert await a.take_stops("a") == []
    await a.publish("a", {})
    assert await b.processes() == {}


@pytest.mark.asyncio
async def test_clear_drops_lists_consoles_records_and_the_lease(
    stores: Open,
) -> None:
    store = stores()
    await store.cas_set("s", {"generation": 1}, 0)
    await store.console("c").append(Channel.STDOUT, b"x")
    await store.lease("o")
    await store.publish("o", {"1": {}}, 4)
    store.note(line_of(1))
    await store.clear()
    other = stores()
    assert await other.load("s") is None
    assert (await other.console("c").read_from(0))[0] == []
    assert await other.holder() is None
    assert await other.processes() == {}
    assert await other.highest_pid() == 0
    assert await other.find_lines() == []


@pytest.mark.asyncio
async def test_newer_records_survive_a_failed_batch(
    stores: Open,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    writer, reader = stores(), stores()
    started = asyncio.Event()
    release = asyncio.Event()
    original = writer._batch

    async def fail_once(statements: Sequence[SqlStatement]) -> None:
        if started.is_set():
            return await original(statements)
        started.set()
        await release.wait()
        raise RuntimeError("sensitive backend detail")

    monkeypatch.setattr(writer, "_batch", fail_once)
    caplog.set_level(logging.DEBUG, logger="mirage.execution.buffered")
    first, last = line_of(1), line_of(1, 3.0)
    writer.note(first)
    try:
        async with asyncio.timeout(5):
            await started.wait()
        assert await writer.get_line(first.id) == first
        writer.note(line_of(1, 2.0))
        writer.note(last)
        assert await writer.find_lines() == [last]
    finally:
        release.set()
    await writer.close()
    assert await reader.get_line(first.id) == last
    assert (
        "mirage.execution.buffered",
        logging.DEBUG,
        "execution records not written",
    ) in caplog.record_tuples
    assert "sensitive backend detail" not in caplog.text


@pytest.mark.asyncio
async def test_close_drains_records_noted_without_a_running_loop(
    stores: Open,
) -> None:
    writer, reader = stores(), stores()
    await asyncio.to_thread(writer.note, line_of(1))
    await writer.close()
    assert await reader.find_lines() == [line_of(1)]


@pytest.mark.asyncio
async def test_cancelled_writer_releases_its_batch_to_the_next_flush(
    stores: Open,
) -> None:
    writer, reader = stores(), stores()
    writer.note(line_of(1))
    task = writer._writer
    assert task is not None
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    writer.note(line_of(2))
    await writer.close()
    assert await reader.find_lines() == [line_of(1), line_of(2)]


@pytest.mark.asyncio
async def test_cancelled_inflight_batch_preserves_newer_pending_updates(
    stores: Open, monkeypatch: pytest.MonkeyPatch
) -> None:
    writer, reader = stores(), stores()
    started = asyncio.Event()

    async def block(statements: Sequence[SqlStatement]) -> None:
        started.set()
        await asyncio.Event().wait()

    unchanged, latest = line_of(1), line_of(2, 3.0)
    with monkeypatch.context() as patch:
        patch.setattr(writer, "_batch", block)
        writer.note(unchanged)
        writer.note(line_of(2))
        async with asyncio.timeout(5):
            await started.wait()
        writer.note(latest)
        task = writer._writer
        assert task is not None
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    await writer.close()
    assert await reader.find_lines() == [unchanged, latest]
