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
from collections.abc import Callable, Iterable

import pytest

from mirage.execution.buffered import BufferedExecutionStore, RecordKind
from mirage.execution.constants import HISTORY_MAX_RECORDS, HISTORY_SECONDS
from mirage.execution.job.table import JobTable
from mirage.execution.job.types import JobState
from mirage.execution.line.types import Line, LineState
from mirage.execution.process.types import Process, ProcessState
from mirage.execution.types import LineId, MachineName, MachinePid, ProcessId
from mirage.types import PathSpec
from mirage.workspace.record.types import RecordFields
from tests.fixtures.job_runners import run_forever

Open = Callable[[], BufferedExecutionStore]


def line_of(n: int, ended_at: float | None = None) -> Line:
    return Line(
        LineId(f"line_{n}"),
        "s",
        f"echo {n}",
        float(n),
        LineState.EXITED if ended_at is not None else LineState.RUNNING,
        ended_at,
        0 if ended_at is not None else None,
    )


def process_of(pid: int, ended_at: float | None = None) -> Process:
    return Process(
        id=ProcessId("w", pid),
        session_id="s",
        line=LineId("line_1"),
        parent=3,
        group=3,
        command="sleep 30",
        cwd=PathSpec.from_str_path("/m"),
        machine=MachineName("docker", "tools"),
        started_at=1.5,
        program=True,
        machine_pid=MachinePid(4242, 1.25),
        state=ProcessState.STOPPING
        if ended_at is None
        else ProcessState.EXITED,
        ended_at=ended_at,
        exit=None if ended_at is None else 0,
        ancestors=(1, 3),
        machine_instance="tools-1",
        stdin=2,
        fd={63: 4},
        argv=(5,),
    )


@pytest.mark.asyncio
class PersistentStoreCases:
    """Shared behavior across independent stores on the same database."""

    async def test_a_list_is_written_under_its_generation(
        self, stores: Open
    ) -> None:
        store = stores()
        assert await store.load("s") is None
        assert await store.cas_set("s", {"next": 2, "generation": 1}, 0)
        assert not await store.cas_set("s", {"next": 3, "generation": 1}, 0)
        assert await store.load("s") == {"next": 2, "generation": 1}
        assert await store.sessions() == ["s"]
        assert await store.cas_set("s", {"next": 3, "generation": 2}, 1)
        assert not await store.cas_set("s", {"next": 4, "generation": 3}, 1)
        assert not await store.delete("s", 0)
        assert await store.load("s") == {"next": 3, "generation": 2}
        assert await store.delete("s", 2)
        assert await store.load("s") is None
        assert await store.delete("s", 0)

    async def test_the_highest_pid_only_rises_on_every_store(
        self, stores: Open
    ) -> None:
        a, b = stores(), stores()
        assert await b.highest_pid() == 0
        await a.publish("a", {}, 7)
        await b.publish("b", {}, 3)
        assert await a.highest_pid() == 7
        assert await b.highest_pid() == 7

    async def test_a_table_on_another_store_kills_and_waits_on_a_job(
        self, stores: Open
    ) -> None:
        a, b = JobTable(stores()), JobTable(stores())
        job = await a.submit("sleep 30", run_forever, "/", session_id="s")
        await b.sync("s")
        assert [j.state for j in b.list_jobs("s")] == [JobState.RUNNING]
        assert await b.kill(1, "s", 15)
        assert (await b.wait(1, "s")).exit_code == 143
        assert job.process is not None
        async with asyncio.timeout(5):
            await job.process.join()
        assert (job.signal, job.exit_code) == (15, 143)
        await a.close()

    async def test_a_local_commit_during_a_query_stays_visible(
        self, stores: Open, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        store = stores()
        records = store._records
        first, second = line_of(1, 3.0), line_of(2, 4.0)

        async def overlapping_query(
            kind: RecordKind,
        ) -> Iterable[RecordFields]:
            monkeypatch.setattr(store, "_records", records)
            store.note(first)
            await store._flush()
            rows = await records(kind)
            store.note(second)
            await store._flush()
            return rows

        monkeypatch.setattr(store, "_records", overlapping_query)
        store.note(line_of(1))
        store.note(line_of(2))
        assert await store.find_lines() == [first, second]

    @pytest.mark.parametrize("kind", ["line", "process"])
    async def test_a_listing_drops_records_pruned_during_the_read(
        self, stores: Open, monkeypatch: pytest.MonkeyPatch, kind: RecordKind
    ) -> None:
        store = stores()
        records = store._records
        make = line_of if kind == "line" else process_of
        find = store.find_lines if kind == "line" else store.find_processes
        store.note(make(1, 1.0))
        await store._flush()
        retained = make(3, HISTORY_SECONDS + 3)
        pending = make(4)

        async def overlapping_query(
            kind: RecordKind,
        ) -> Iterable[RecordFields]:
            monkeypatch.setattr(store, "_records", records)
            rows = await records(kind)
            store.note(make(2, 2.0))
            await store._flush()
            store.note(retained)
            await store._flush()
            store.note(pending)
            return rows

        monkeypatch.setattr(store, "_records", overlapping_query)
        assert await find() == [retained, pending]

    async def test_a_noted_record_reaches_every_store(
        self, stores: Open
    ) -> None:
        a, b = stores(), stores()
        process = process_of(7)
        a.note(line_of(1))
        a.note(line_of(1, ended_at=2.0))
        a.note(process)
        assert await a.find_processes() == [process]
        assert await a.get_line(LineId("line_1")) == line_of(1, ended_at=2.0)
        assert await a.get_process(process.id) == process
        async with asyncio.timeout(5):
            while await b.get_process(process.id) is None:
                await asyncio.sleep(0)
        assert await b.find_processes() == [process]
        assert await b.find_processes("other") == []
        assert await b.get_process(ProcessId("w", 7)) == process
        assert await b.find_lines() == [line_of(1, ended_at=2.0)]
        assert await b.find_lines("other") == []

    async def test_ended_records_are_kept_to_the_history(
        self, stores: Open
    ) -> None:
        a, b = stores(), stores()
        a.note(line_of(0))
        for n in range(1, HISTORY_MAX_RECORDS + 3):
            a.note(line_of(n, ended_at=float(n)))
        await a.close()
        kept = [r.id.value for r in await b.find_lines()]
        assert len(kept) == HISTORY_MAX_RECORDS + 1
        assert kept[:2] == ["line_0", "line_3"]
        a = stores()
        a.note(line_of(5000, ended_at=HISTORY_SECONDS + 1000.5))
        await a.close()
        kept = [r.id.value for r in await b.find_lines()]
        assert kept[:3] == ["line_0", "line_1001", "line_1002"]
        assert len(kept) == 28
