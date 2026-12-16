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
from collections.abc import Callable, Iterator

import pytest

from mirage.execution.job.constants import LEASE_SECONDS
from mirage.execution.job.types import JobState
from mirage.execution.line.types import LineState
from mirage.execution.process.types import ProcessState
from mirage.execution.sql import SqlExecutionStore
from mirage.types import MountMode
from mirage.utils.clock import ShiftedClock, SystemClock
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sql.driver import SqliteDriver
from mirage.vfs.sql.postgres import PostgresSqlDriver
from mirage.vfs.sql.types import SqlDriver
from mirage.workspace import Workspace
from mirage.workspace.store.sql import SqlWorkspaceStateStore
from tests.fixtures.postgres import ON_POSTGRES, fresh_database


@pytest.fixture(params=["sqlite", ON_POSTGRES])
def open_workspace(request, tmp_path) -> Iterator[Callable[[], Workspace]]:
    path = str(tmp_path / "state.db")
    with (
        fresh_database()
        if request.param == "postgres"
        else contextlib.nullcontext("")
    ) as dsn:

        def open_one() -> Workspace:
            driver: SqlDriver = (
                SqliteDriver(path)
                if request.param == "sqlite"
                else PostgresSqlDriver(dsn)
            )
            return Workspace(
                {"/m": (RAMVFS(), MountMode.WRITE)},
                mode=MountMode.WRITE,
                workspace_id="shared",
                session_id="s",
                store=SqlWorkspaceStateStore(driver, owns_driver=True),
                owns_store=True,
            )

        yield open_one


# Two daemons on one database share a workspace's execution plane: the
# one that does not hold the lease lists the lines, jobs and processes
# the holder runs, once the holder has written them a moment after the
# line returns, and kills its job; a workspace opened on the database
# later lists the lines that ended.
@pytest.mark.asyncio
async def test_the_execution_plane_lives_in_the_database(open_workspace):
    a, b = open_workspace(), open_workspace()
    try:
        pid = int((await a.shell("sleep 30 & echo $!", session_id="s")).stdout)
        ended = [("sleep 30 & echo $!", LineState.EXITED)]
        async with asyncio.timeout(5):
            while [
                (line.command, line.state) for line in await b.lines()
            ] != ended:
                await asyncio.sleep(0.01)
        [running] = await b.processes(state=ProcessState.RUNNING)
        assert running.pid == pid
        [job] = await b.jobs()
        assert (job.command, job.state) == ("sleep 30", JobState.RUNNING)
        assert await b.job_table.kill(1, "s", 15)
        assert (await b.job_table.wait(1, "s")).exit_code == 143
    finally:
        await a.close()
        await b.close()
    later = open_workspace()
    try:
        assert [line.command for line in await later.lines()] == [
            "sleep 30 & echo $!"
        ]
    finally:
        await later.close()


# A lease without a length is held past the default one's end, and only until
# the workspace closes.
@pytest.mark.asyncio
async def test_a_lease_without_a_length_holds_until_close(tmp_path):
    path = str(tmp_path / "state.db")
    later = ShiftedClock(SystemClock(), LEASE_SECONDS * 2)
    ws = Workspace(
        {"/m": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        workspace_id="shared",
        store=SqlWorkspaceStateStore(
            SqliteDriver(path), owns_driver=True, lease_seconds=None
        ),
        owns_store=True,
    )
    seen = SqlExecutionStore(SqliteDriver(path), "shared/", clock=later)
    try:
        await ws.shell("true")
        assert await seen.holder() is not None
        await ws.close()
        assert await seen.holder() is None
    finally:
        await ws.close()
        await seen.close()


# With no other daemon to read it, the record of what runs goes as the last
# process ends, not at the next round.
@pytest.mark.asyncio
async def test_a_lease_without_a_length_publishes_the_end_at_once(
    tmp_path, monkeypatch
):
    monkeypatch.setattr("mirage.execution.job.table.PUBLISH_SECONDS", 60)
    path = str(tmp_path / "state.db")
    ws = Workspace(
        {"/m": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        workspace_id="shared",
        store=SqlWorkspaceStateStore(
            SqliteDriver(path), owns_driver=True, lease_seconds=None
        ),
        owns_store=True,
    )
    seen = SqlExecutionStore(SqliteDriver(path), "shared/")
    try:
        await ws.shell("sleep 0.5 &")
        async with asyncio.timeout(10):
            while not await seen.processes():
                await asyncio.sleep(0.01)
            while await seen.processes():
                await asyncio.sleep(0.01)
    finally:
        await ws.close()
        await seen.close()
