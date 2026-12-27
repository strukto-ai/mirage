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
import json
import logging
from dataclasses import replace

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage import MountMode, Workspace
from mirage.execution.process.types import Process, ProcessState
from mirage.execution.types import LineId, MachineName, ProcessId
from mirage.io import IOResult
from mirage.machine.constants import CHECK_MARK, RUN_PID_MARK, is_run
from mirage.machine.handle import MachineHandle
from mirage.observe import OpRecord
from mirage.observe import observer as observer_module
from mirage.observe.constants import (
    TRACE_CONTENT_ENV,
    TRACE_CONTENT_MAX_BYTES,
    TRACE_CONTENT_MAX_BYTES_ENV,
)
from mirage.observe.disk_store import DiskObserverStore
from mirage.observe.log_entry import EVENT_COMMAND, LogEntry
from mirage.observe.observer import Observer
from mirage.observe.store import RAMObserverStore
from mirage.policy import ExecuteResultContext, Policy
from mirage.runtime.types import RunResult
from mirage.types import PathSpec
from mirage.utils.clock import ManualClock
from mirage.vfs.ram import RAMVFS

NEW_YEAR = 1_609_459_200.0


class RecordingObserverStore(RAMObserverStore):
    def __init__(self) -> None:
        super().__init__()
        self.appends: list[tuple[str, bytes]] = []

    async def append(self, path: str, data: bytes) -> None:
        self.appends.append((path, data))
        await super().append(path, data)


def test_log_op_writes_jsonl():
    store = RAMObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    rec = OpRecord(
        op="read",
        path="/data/f.csv",
        source="s3",
        bytes=100,
        timestamp=int(NEW_YEAR * 1000),
        duration_ms=5,
    )
    asyncio.run(obs.log_op(rec, session="sess-1"))
    data = store.files["/2021-01-01/sess-1.jsonl"]
    parsed = json.loads(data.decode().strip())
    assert parsed["type"] == "vfs"
    assert parsed["session"] == "sess-1"
    assert parsed["vfs"] == "read"


def test_a_line_writes_its_command_then_its_result():
    store = RAMObserverStore()
    clock = ManualClock(start=NEW_YEAR + 1.5)
    obs = Observer(store=store, clock=clock)
    asyncio.run(obs.log_command("ls /data", "sess-1", line="L"))
    clock.advance(2)
    io = IOResult(stdout=b"file.csv\n", stderr=b"ls: warn\n", exit_code=1)
    asyncio.run(obs.log_result(io, [], "sess-1", line="L"))
    data = store.files["/2021-01-01/sess-1.jsonl"]
    command, result = (json.loads(x) for x in data.decode().splitlines())
    assert command == {
        "type": "command",
        "session": "sess-1",
        "timestamp": 1_609_459_201_500,
        "id": "L",
        "command": "ls /data",
    }
    assert result == {
        "type": "result",
        "session": "sess-1",
        "timestamp": 1_609_459_203_500,
        "parent": "L",
        "duration_ms": 2000,
        "exit_code": 1,
        "stdout": "file.csv\n",
        "stderr": "ls: warn\n",
    }


def test_a_line_joins_the_listing_when_its_result_is_in():
    obs = Observer()
    asyncio.run(obs.log_command("sleep 1", "s1", line="L"))
    assert asyncio.run(obs.session_command_events("s1")) == []
    assert asyncio.run(obs.command_events()) == []
    asyncio.run(obs.log_result(IOResult(), [], "s1", line="L"))
    assert [
        e["command"] for e in asyncio.run(obs.session_command_events("s1"))
    ] == ["sleep 1"]
    assert [e["command"] for e in asyncio.run(obs.command_events())] == [
        "sleep 1"
    ]


@pytest.mark.asyncio
async def test_a_line_appends_its_ops_and_result_together():
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    await obs.log_command("cat /a /b", "s", line="L")
    store.appends.clear()
    start = int(NEW_YEAR * 1000)
    records = [
        OpRecord("read", "/a", "ram", 1, start + 2, 1),
        OpRecord("read", "/b", "ram", 1, start + 1, 1),
    ]

    await obs.log_result(IOResult(stdout=b"ab"), records, "s", line="L")

    ((path, data),) = store.appends
    assert path == "/2021-01-01/s.jsonl"
    ops_and_result = [json.loads(line) for line in data.splitlines()]
    assert [entry["type"] for entry in ops_and_result] == [
        "vfs",
        "vfs",
        "result",
    ]
    assert [entry["parent"] for entry in ops_and_result] == ["L"] * 3
    assert [entry["timestamp"] for entry in ops_and_result] == [start + 2] * 3
    assert [entry["path"] for entry in ops_and_result[:2]] == ["/a", "/b"]
    assert ops_and_result[-1]["stdout"] == "ab"


@pytest.mark.asyncio
async def test_a_failed_output_stream_keeps_the_ops():
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    await obs.log_command("cat /a /b", "s", line="L")
    store.appends.clear()
    stamp = int(NEW_YEAR * 1000)
    records = [
        OpRecord("read", "/a", "ram", 1, stamp, 1),
        OpRecord("read", "/b", "ram", 1, stamp, 1),
    ]
    failure = OSError("failed to read output")

    async def stdout():
        yield b"a"
        raise failure

    with pytest.raises(OSError) as error:
        await obs.log_result(IOResult(stdout=stdout()), records, "s", line="L")

    assert error.value is failure
    assert len(store.appends) == 1
    events = await obs.events("s")
    assert [event["type"] for event in events] == ["command", "vfs", "vfs"]
    assert [event["path"] for event in events[1:]] == ["/a", "/b"]


@pytest.mark.asyncio
@pytest.mark.parametrize("during", ["staging", "stdout", "stderr"])
async def test_cancellation_keeps_completed_ops(during, monkeypatch):
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    await obs.log_command("cat /a /b", "s", line="L")
    store.appends.clear()
    stamp = int(NEW_YEAR * 1000)
    records = [
        OpRecord("read", "/a", "ram", 1, stamp, 1),
        OpRecord("read", "/b", "ram", 1, stamp, 1),
    ]
    entered = asyncio.Event()
    calls = 0

    async def checkpoint(_budget):
        nonlocal calls
        calls += 1
        if calls == 2:
            entered.set()
            await asyncio.Future()

    async def stream():
        yield b"a"
        entered.set()
        await asyncio.Future()

    if during == "staging":
        monkeypatch.setattr(observer_module.YieldBudget, "run", checkpoint)
    io = IOResult(
        stdout=stream() if during == "stdout" else b"",
        stderr=stream() if during == "stderr" else b"",
    )
    task = asyncio.create_task(obs.log_result(io, records, "s", line="L"))
    await asyncio.wait_for(entered.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(store.appends) == 1
    events = await obs.events("s")
    paths = ["/a"] if during == "staging" else ["/a", "/b"]
    assert [event["type"] for event in events] == ["command"] + ["vfs"] * len(
        paths
    )
    assert [event["path"] for event in events[1:]] == paths


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("boundary", "already_committed"),
    [(True, True), (True, False), (False, False)],
)
async def test_a_cancelled_append_gets_grace_without_replay(
    boundary, already_committed, monkeypatch
):
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    stamp = int(NEW_YEAR * 1000)
    records = [
        OpRecord("read", "/a", "ram", 1, stamp, 1),
        OpRecord("read", "/b", "ram", 1, stamp, 1),
    ]
    entered = asyncio.Event()
    finish = asyncio.Event()
    persist = store.append
    attempts = 0

    async def append(path: str, data: bytes) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            if already_committed:
                await persist(path, data)
            entered.set()
            await finish.wait()
            if already_committed:
                return
        await persist(path, data)

    if boundary:
        monkeypatch.setattr(observer_module, "_APPEND_BYTES", 1)
    if already_committed:
        monkeypatch.setattr(observer_module, "ABORT_JOIN_SECONDS", 0.01)
    monkeypatch.setattr(store, "append", append)
    task = asyncio.create_task(obs.log_result(IOResult(), records, "s"))
    await asyncio.wait_for(entered.wait(), 5)
    task.cancel()
    if not already_committed:
        finish.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(asyncio.shield(task), 5)

    assert attempts == 1
    assert len(store.appends) == 1
    paths = ["/a"] if boundary else ["/a", "/b", None]
    assert [event.get("path") for event in await obs.events("s")] == paths


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [None, OSError("failed to read output")])
async def test_failed_output_does_not_wait_for_a_stalled_append(
    failure, monkeypatch
):
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    record = OpRecord("read", "/a", "ram", 1, int(NEW_YEAR * 1000), 1)
    reading = asyncio.Event()
    appending = asyncio.Event()

    async def stream():
        yield b"a"
        reading.set()
        if failure is not None:
            raise failure
        await asyncio.Future()

    async def append(_path: str, _data: bytes) -> None:
        appending.set()
        await asyncio.Future()

    monkeypatch.setattr(observer_module, "ABORT_JOIN_SECONDS", 0.01)
    monkeypatch.setattr(store, "append", append)
    task = asyncio.create_task(
        obs.log_result(IOResult(stdout=stream()), [record], "s")
    )
    await asyncio.wait_for(reading.wait(), 5)
    if failure is None:
        task.cancel()
    expected = asyncio.CancelledError if failure is None else OSError
    with pytest.raises(expected) as error:
        await asyncio.wait_for(asyncio.shield(task), 5)

    assert appending.is_set()
    if failure is not None:
        assert error.value is failure


@pytest.mark.asyncio
@pytest.mark.parametrize("reading_output", [False, True])
async def test_observer_honors_cancellation_after_the_line_grace(
    reading_output, monkeypatch
):
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    record = OpRecord("read", "/a", "ram", 1, int(NEW_YEAR * 1000), 1)
    running = asyncio.Event()
    logging = asyncio.Event()
    appends = 0

    async def stream():
        if reading_output:
            logging.set()
            await asyncio.Future()
        yield b"a"

    async def append(_path: str, _data: bytes) -> None:
        nonlocal appends
        appends += 1
        logging.set()
        await asyncio.Future()

    async def line():
        try:
            running.set()
            await asyncio.Future()
        finally:
            await obs.log_result(IOResult(stdout=stream()), [record], "s")

    monkeypatch.setattr(observer_module, "ABORT_JOIN_SECONDS", 30)
    monkeypatch.setattr(store, "append", append)
    task = asyncio.create_task(line())
    await asyncio.wait_for(running.wait(), 5)
    task.cancel()
    await asyncio.wait_for(logging.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(asyncio.shield(task), 5)

    assert appends == (0 if reading_output else 1)


@pytest.mark.asyncio
async def test_a_line_batches_entries_by_their_stamped_utc_day(monkeypatch):
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR - 1))
    await obs.log_command("cat /a /b /c", "s", line="L")
    store.appends.clear()
    midnight = int(NEW_YEAR * 1000)
    records = [
        OpRecord("read", "/a", "ram", 1, midnight - 2000, 1),
        OpRecord("read", "/b", "ram", 1, midnight, 1),
        OpRecord("read", "/c", "ram", 1, midnight - 1, 1),
    ]
    persist = store.append

    async def append(path: str, data: bytes) -> None:
        await persist(path, data)
        if path == "/2020-12-31/s.jsonl":
            await obs.log_op(
                OpRecord("read", "/other", "ram", 1, midnight + 1, 1), "s"
            )

    monkeypatch.setattr(store, "append", append)

    await obs.log_result(IOResult(), records, "s", line="L")

    assert [path for path, _ in store.appends] == [
        "/2020-12-31/s.jsonl",
        "/2021-01-01/s.jsonl",
        "/2021-01-01/s.jsonl",
    ]
    batches = [
        [json.loads(line) for line in data.splitlines()]
        for _, data in store.appends
    ]
    assert [[entry.get("path") for entry in batch] for batch in batches] == [
        ["/a"],
        ["/other"],
        ["/b", "/c", None],
    ]
    assert [[entry["timestamp"] for entry in batch] for batch in batches] == [
        [midnight - 1000],
        [midnight + 1],
        [midnight + 1] * 3,
    ]


@pytest.mark.asyncio
async def test_append_chunks_keep_complete_lines_within_the_byte_limit():
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    await obs.log_command("cat files", "s", line="L")
    store.appends.clear()
    limit = 1024 * 1024
    stamp = int(NEW_YEAR * 1000)
    records = [
        OpRecord("read", "/" + "é" * 60_000, "ram", 1, stamp, 1),
    ] * 3 + [OpRecord("read", "/" + "x" * limit, "ram", 1, stamp, 1)]

    await obs.log_result(IOResult(), records, "s", line="L")

    chunks = [data for _, data in store.appends]
    assert [len(chunk.splitlines()) for chunk in chunks] == [2, 1, 1, 1]
    assert [len(chunk) <= limit for chunk in chunks] == [
        True,
        True,
        False,
        True,
    ]
    events = (await obs.events("s"))[1:]
    assert [event["path"] for event in events[:-1]] == [
        rec.path for rec in records
    ]
    assert events[-1]["type"] == "result"


def test_a_long_line_lets_the_loop_run_while_it_logs():
    obs = Observer(store=RAMObserverStore(), clock=ManualClock(start=NEW_YEAR))
    rec = OpRecord(
        op="read",
        path="/f",
        source="ram",
        bytes=1,
        timestamp=int(NEW_YEAR * 1000),
        duration_ms=1,
    )

    async def run() -> int:
        turns = 0

        async def other() -> None:
            nonlocal turns
            while True:
                turns += 1
                await asyncio.sleep(0)

        task = asyncio.create_task(other())
        records = [rec] * 10_000
        await obs.log_result(IOResult(), records, "s")
        task.cancel()
        return turns

    assert asyncio.run(run()) > 0


def test_multiple_entries_appended():
    store = RAMObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    for i in range(3):
        rec = OpRecord(
            op="read",
            path=f"/f{i}",
            source="s3",
            bytes=i,
            timestamp=int(NEW_YEAR * 1000) + i,
            duration_ms=1,
        )
        asyncio.run(obs.log_op(rec, session="s"))
    data = store.files["/2021-01-01/s.jsonl"]
    lines = data.decode().strip().split("\n")
    assert len(lines) == 3


def _log_command(obs: Observer, command: str, session: str, ts: float) -> None:
    entry = LogEntry(
        type=EVENT_COMMAND,
        session=session,
        timestamp=int(ts * 1000),
        command=command,
        exit_code=0,
    )
    asyncio.run(obs._log(entry))


def test_default_store_is_ram():
    obs = Observer()
    assert isinstance(obs.store, RAMObserverStore)


def test_log_clear_appends_tombstone():
    obs = Observer()
    asyncio.run(obs.log_clear(session="s1"))
    events = asyncio.run(obs.events())
    assert events[-1]["type"] == "clear"
    assert events[-1]["session"] == "s1"


def test_command_events_all_sessions_timestamp_order():
    obs = Observer()
    _log_command(obs, "ls /a", "s2", 1.0)
    _log_command(obs, "ls /b", "s1", 2.0)
    op = OpRecord(
        op="read",
        path="/f",
        source="ram",
        bytes=0,
        timestamp=1500,
        duration_ms=1,
    )
    asyncio.run(obs.log_op(op, session="s1"))
    events = asyncio.run(obs.command_events())
    assert [e["command"] for e in events] == ["ls /a", "ls /b"]
    assert all(e["type"] == "command" for e in events)


def test_session_same_timestamp_keeps_append_order():
    obs = Observer()
    _log_command(obs, "first", "s1", 1.0)
    _log_command(obs, "second", "s1", 1.0)
    _log_command(obs, "third", "s1", 1.0)
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["first", "second", "third"]


def test_session_command_events_respects_last_clear():
    obs = Observer()
    _log_command(obs, "cmd A", "s1", 1.0)
    asyncio.run(obs.log_clear(session="s1"))
    _log_command(obs, "cmd B", "s1", 2.0)
    _log_command(obs, "cmd C", "s2", 3.0)
    s1 = asyncio.run(obs.session_command_events("s1"))
    s2 = asyncio.run(obs.session_command_events("s2"))
    assert [e["command"] for e in s1] == ["cmd B"]
    assert [e["command"] for e in s2] == ["cmd C"]


def test_load_events_restores_and_resumes():
    obs = Observer()
    _log_command(obs, "old", "s1", 1.0)
    events = asyncio.run(obs.events())
    restored = Observer()
    asyncio.run(restored.load_events(events))
    _log_command(restored, "new", "s1", 2.0)
    out = asyncio.run(restored.command_events())
    assert [e["command"] for e in out] == ["old", "new"]


def test_log_command_text_appends_single_entry():
    obs = Observer()
    asyncio.run(obs.log_command_text("a b c", session="s1"))
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["a b c"]
    assert "id" not in events[0]


def test_delete_event_removes_entry_and_renumbers():
    obs = Observer()
    _log_command(obs, "one", "s1", 1.0)
    _log_command(obs, "two", "s1", 2.0)
    _log_command(obs, "three", "s1", 3.0)
    shown = asyncio.run(obs.session_command_events("s1"))
    asyncio.run(obs.log_delete("s1", shown, 1))
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["one", "three"]


def test_a_delete_keeps_its_entry_when_older_lines_go():
    store = RAMObserverStore()
    obs = Observer(store=store)
    _log_command(obs, "one", "s1", 1.0)
    _log_command(obs, "two", "s1", 2.0)
    _log_command(obs, "three", "s1", 3.0)
    shown = asyncio.run(obs.session_command_events("s1"))
    asyncio.run(obs.log_delete("s1", shown, 1))
    path = next(iter(store.files))
    del store.files[path][: store.files[path].index(b"\n") + 1]
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["three"]


def test_a_delete_takes_the_copy_it_names():
    obs = Observer()
    _log_command(obs, "a", "s1", 1.0)
    _log_command(obs, "b", "s1", 1.0)
    _log_command(obs, "a", "s1", 1.0)
    shown = asyncio.run(obs.session_command_events("s1"))
    asyncio.run(obs.log_delete("s1", shown, 2))
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["a", "b"]


def test_delete_applies_at_issue_time_position():
    obs = Observer()
    _log_command(obs, "one", "s1", 1.0)
    shown = asyncio.run(obs.session_command_events("s1"))
    asyncio.run(obs.log_delete("s1", shown, 0))
    _log_command(obs, "two", "s1", 2.0)
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["two"]


def test_clear_discards_earlier_deletes():
    obs = Observer()
    _log_command(obs, "one", "s1", 1.0)
    shown = asyncio.run(obs.session_command_events("s1"))
    asyncio.run(obs.log_delete("s1", shown, 0))
    asyncio.run(obs.log_clear(session="s1"))
    _log_command(obs, "two", "s1", 2.0)
    events = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in events] == ["two"]


def test_load_events_rewinds_pre_restore_timeline():
    src = Observer()
    _log_command(src, "snap-cmd", "snap", 2.0)
    snapshot_events = asyncio.run(src.events())
    obs = Observer()
    _log_command(obs, "old-live", "live", 1.0)
    asyncio.run(obs.load_events(snapshot_events))
    out = asyncio.run(obs.command_events())
    assert [e["command"] for e in out] == ["snap-cmd"]
    assert {e["session"] for e in asyncio.run(obs.events())} == {"snap"}


def test_load_events_empty_snapshot_still_clears():
    obs = Observer()
    _log_command(obs, "old", "s1", 1.0)
    asyncio.run(obs.load_events([]))
    assert asyncio.run(obs.events()) == []


def test_load_events_skips_foreign_format_entries():
    obs = Observer()
    foreign = {
        "command": "cat /a | wc -l",
        "stdout": b"5\n",
        "tree": {"command": "cat /a | wc -l", "children": []},
        "session_id": "default",
    }
    native = {"type": EVENT_COMMAND, "session": "s1", "command": "echo hi"}
    asyncio.run(obs.load_events([foreign, native]))
    events = asyncio.run(obs.command_events())
    assert [e["command"] for e in events] == ["echo hi"]


def test_a_clock_behind_stored_history_does_not_reorder_it():
    store = RAMObserverStore()
    first = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    asyncio.run(first.log_command_text("a", session="s"))
    asyncio.run(first.log_command_text("b", session="s"))
    reopened = Observer(store=store, clock=ManualClock())
    shown = asyncio.run(reopened.session_command_events("s"))
    asyncio.run(reopened.log_delete("s", shown, 0))
    shown = asyncio.run(reopened.session_command_events("s"))
    assert [e["command"] for e in shown] == ["b"]
    asyncio.run(reopened.log_clear("s"))
    asyncio.run(reopened.log_command_text("c", session="s"))
    shown = asyncio.run(reopened.session_command_events("s"))
    assert [e["command"] for e in shown] == ["c"]
    events = asyncio.run(reopened.events())
    assert [e["type"] for e in events] == [
        "command",
        "command",
        "delete",
        "clear",
        "command",
    ]
    assert list(store.files) == ["/2021-01-01/s.jsonl"]


def test_a_clock_behind_restored_history_does_not_reorder_it():
    snapshot = [
        {
            "type": "command",
            "session": "s",
            "timestamp": int(NEW_YEAR * 1000),
            "command": "a",
            "exit_code": 0,
        }
    ]
    restored = Observer(clock=ManualClock())
    asyncio.run(restored.load_events(snapshot))
    asyncio.run(restored.log_clear("s"))
    assert asyncio.run(restored.session_command_events("s")) == []


class _NoScanStore(RAMObserverStore):
    async def read_all(self) -> dict[str, bytes]:
        raise AssertionError("read every session's history")


def test_the_floor_reads_only_the_entry_s_session():
    store = _NoScanStore()
    first = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    asyncio.run(first.log_command_text("a", session="s"))
    asyncio.run(first.log_command_text("x", session="t"))
    reopened = Observer(store=store, clock=ManualClock())
    asyncio.run(reopened.log_clear("s"))
    assert asyncio.run(reopened.session_command_events("s")) == []
    shown = asyncio.run(reopened.session_command_events("t"))
    assert [e["command"] for e in shown] == ["x"]


def test_an_empty_history_sets_no_floor():
    obs = Observer(clock=ManualClock(start=-1.0))
    asyncio.run(obs.log_command_text("a", session="s"))
    events = asyncio.run(obs.events())
    assert [e["timestamp"] for e in events] == [-1000]


def test_a_torn_line_costs_only_itself_and_the_entry_appended_onto_it(
    caplog,
):
    store = RAMObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    _log_command(obs, "first", "s1", NEW_YEAR)
    [path] = store.files
    torn = b'{"type": "command", "session": "s1", "command": "caf\xc3'
    asyncio.run(store.append(path, torn))
    _log_command(obs, "second", "s1", NEW_YEAR + 1)
    _log_command(obs, "third", "s1", NEW_YEAR + 2)
    shown = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in shown] == ["first", "third"]
    with caplog.at_level(logging.DEBUG, logger="mirage.observe.observer"):
        every = asyncio.run(obs.command_events())
    assert [e["command"] for e in every] == ["first", "third"]
    assert f"skipping unparseable history line in {path}" in caplog.text


def test_an_entry_whose_command_holds_a_line_separator_is_kept():
    store = RAMObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    _log_command(obs, "first", "s1", NEW_YEAR)
    [path] = store.files
    raw = (
        '{"type": "command", "session": "s1", "timestamp": 1609459201000, '
        '"command": "a\u2028b\u0085c"}\n'
    )
    asyncio.run(store.append(path, raw.encode()))
    shown = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in shown] == ["first", "a\u2028b\u0085c"]


def test_a_session_id_names_one_flat_log():
    store = RAMObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    for session in ("s1", "team/s1", "../x"):
        asyncio.run(obs.log_command_text(f"echo {session}", session))
    assert sorted(store.files) == [
        "/2021-01-01/..%2Fx.jsonl",
        "/2021-01-01/s1.jsonl",
        "/2021-01-01/team%2Fs1.jsonl",
    ]
    listed = asyncio.run(obs.session_command_events("s1"))
    assert [e["command"] for e in listed] == ["echo s1"]


def test_a_long_session_id_records_under_a_bounded_name(tmp_path):
    store = DiskObserverStore(str(tmp_path))
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    long, longer = "\u00e9" * 50, "\u00e9" * 51
    for session in (long, longer):
        asyncio.run(obs.log_command_text(f"echo {len(session)}", session))
    names = [p.name for p in (tmp_path / "2021-01-01").iterdir()]
    assert len(names) == 2
    assert all(len(name.encode()) <= 255 for name in names)
    listed = asyncio.run(obs.session_command_events(long))
    assert [e["command"] for e in listed] == ["echo 50"]


def _exported(monkeypatch) -> InMemorySpanExporter:
    """Send the observer's spans to memory, to read back."""
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(
        observer_module, "_tracer", lambda: provider.get_tracer("t")
    )
    return exporter


@pytest.mark.asyncio
async def test_a_result_without_a_line_exports_its_vfs_spans(monkeypatch):
    exporter = _exported(monkeypatch)
    store = RecordingObserverStore()
    obs = Observer(store=store, clock=ManualClock(start=NEW_YEAR))
    stamp = int(NEW_YEAR * 1000)
    records = [OpRecord("read", "/a", "ram", 1, stamp, 1)] * 2

    await obs.log_result(IOResult(), records, "s")

    assert len(store.appends) == 1
    assert [span.name for span in exporter.get_finished_spans()] == [
        "vfs.read",
        "vfs.read",
    ]


def test_a_finished_line_is_one_span_its_vfs_calls_stay_out_of(monkeypatch):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(
        observer_module, "_tracer", lambda: provider.get_tracer("t")
    )
    clock = ManualClock(start=NEW_YEAR)
    obs = Observer(store=RAMObserverStore(), clock=clock, workspace_id="w")
    start = int(NEW_YEAR * 1000)
    rec = OpRecord(
        op="read",
        path="/d/a",
        source="s3",
        bytes=6,
        timestamp=start + 5,
        duration_ms=12,
    )
    asyncio.run(obs.log_command("cat /d/a", "s1", cwd="/d", line="L"))
    clock.advance(1)
    io = IOResult(
        stdout=b"x" * 20000,
        stderr=b"cat: /d/b: No such file\n",
        exit_code=1,
    )
    # The line ends in another cwd; the span keeps the one it started in.
    asyncio.run(obs.log_result(io, [rec], "s1", cwd="/", line="L"))
    [line] = exporter.get_finished_spans()
    assert (line.name, dict(line.attributes or {})) == (
        "shell",
        {
            "mirage.line.id": "L",
            "mirage.workspace.id": "w",
            "mirage.session.id": "s1",
            "mirage.command": "cat /d/a",
            "mirage.exit_code": 1,
            "mirage.timestamp": start,
            "mirage.duration_ms": 1000,
            "mirage.stdout": "x" * TRACE_CONTENT_MAX_BYTES,
            "mirage.stderr": "cat: /d/b: No such file\n",
            "mirage.cwd": "/d",
        },
    )
    assert (line.start_time, line.end_time) == (
        start * 1_000_000,
        (start + 1000) * 1_000_000,
    )
    # The history keeps the call, and its own, shorter cut.
    events = asyncio.run(obs.events())
    assert [e["path"] for e in events if e["type"] == "vfs"] == ["/d/a"]
    results = [e for e in events if e["type"] == "result"]
    assert [len(e["stdout"]) for e in results] == [4096]


def test_span_output_is_cut_at_the_bytes_it_is_told_to(monkeypatch):
    monkeypatch.setenv(TRACE_CONTENT_MAX_BYTES_ENV, "5")
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(
        observer_module, "_tracer", lambda: provider.get_tracer("t")
    )
    obs = Observer(store=RAMObserverStore(), clock=ManualClock(start=NEW_YEAR))
    asyncio.run(obs.log_command("echo", "s1", cwd="/", line="L"))
    # Two bytes a character: five bytes end inside the third, which is
    # left out rather than shown as U+FFFD.
    io = IOResult(stdout="ééé".encode())
    asyncio.run(obs.log_result(io, [], "s1", cwd="/", line="L"))
    [line] = exporter.get_finished_spans()
    assert (line.attributes or {})["mirage.stdout"] == "éé"


def test_span_output_that_is_not_utf8_stays_within_its_bytes(monkeypatch):
    exporter = _exported(monkeypatch)
    obs = Observer(store=RAMObserverStore(), clock=ManualClock(start=NEW_YEAR))
    asyncio.run(obs.log_command("cat blob", "s1", cwd="/", line="L"))
    # Each byte reads as U+FFFD, three bytes in UTF-8.
    limit = TRACE_CONTENT_MAX_BYTES
    io = IOResult(stdout=b"\xff" * limit)
    asyncio.run(obs.log_result(io, [], "s1", cwd="/", line="L"))
    [line] = exporter.get_finished_spans()
    assert (line.attributes or {})["mirage.stdout"] == "\ufffd" * (limit // 3)


class _SeesOutput(Policy):
    async def post_execute(self, ctx: ExecuteResultContext) -> None:
        return None


@pytest.mark.asyncio
async def test_a_span_keeps_the_cwd_a_line_was_given(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        # A post_execute policy has the line recorded whole, as one entry.
        ws.policies.add(_SeesOutput())
        await ws.shell("pwd", cwd="/data")
        history = await ws.history()
    finally:
        await ws.close()
    [line] = [s for s in exporter.get_finished_spans() if s.name == "shell"]
    assert (line.attributes or {})["mirage.cwd"] == "/data"
    assert [e["cwd"] for e in history] == ["/data", "/data"]


@pytest.mark.asyncio
async def test_a_span_takes_output_past_the_terminal_chunk(monkeypatch):
    monkeypatch.setenv(TRACE_CONTENT_MAX_BYTES_ENV, "20000")
    exporter = _exported(monkeypatch)
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("seq 1 10000")
        history = await ws.history()
    finally:
        await ws.close()
    [line] = [s for s in exporter.get_finished_spans() if s.name == "shell"]
    assert len(str((line.attributes or {})["mirage.stdout"])) == 20000
    # The history keeps its own cut.
    results = [e for e in history if e["type"] == "result"]
    assert [len(e["stdout"]) for e in results] == [4096]


def test_spans_leave_out_output_when_told_to(monkeypatch):
    monkeypatch.setenv(TRACE_CONTENT_ENV, "false")
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(
        observer_module, "_tracer", lambda: provider.get_tracer("t")
    )
    obs = Observer(
        store=RAMObserverStore(),
        clock=ManualClock(start=NEW_YEAR),
        workspace_id="w",
    )
    rec = OpRecord(
        op="read",
        path="/d/a",
        source="s3",
        bytes=6,
        timestamp=int(NEW_YEAR * 1000),
        duration_ms=1,
    )
    asyncio.run(obs.log_command("cat /d/a", "s1", cwd="/d", line="L"))
    io = IOResult(stdout=b"secret\n")
    asyncio.run(obs.log_result(io, [rec], "s1", cwd="/d", line="L"))
    assert [
        (s.name, dict(s.attributes or {}))
        for s in exporter.get_finished_spans()
    ] == [
        (
            "shell",
            {
                "mirage.line.id": "L",
                "mirage.workspace.id": "w",
                "mirage.session.id": "s1",
                "mirage.command": "cat /d/a",
                "mirage.exit_code": 0,
                "mirage.timestamp": int(NEW_YEAR * 1000),
                "mirage.duration_ms": 0,
                "mirage.cwd": "/d",
            },
        )
    ]
    # The history itself still keeps the output.
    results = [e for e in asyncio.run(obs.events()) if e["type"] == "result"]
    assert [e["stdout"] for e in results] == ["secret\n"]


def test_bash_history_lists_lines_in_the_order_they_ended():
    clock = ManualClock(start=NEW_YEAR)
    obs = Observer(store=RAMObserverStore(), clock=clock)
    asyncio.run(obs.log_command("sleep 9", "s1", line="slow"))
    clock.advance(1)
    asyncio.run(obs.log_command("echo quick", "s2", line="quick"))
    clock.advance(1)
    asyncio.run(obs.log_result(IOResult(), [], "s2", line="quick"))
    clock.advance(1)
    asyncio.run(obs.log_result(IOResult(), [], "s1", line="slow"))
    asyncio.run(obs.log_result(IOResult(), [], "s1", line="slow"))
    assert [e["command"] for e in asyncio.run(obs.command_events())] == [
        "echo quick",
        "sleep 9",
    ]
    results = [e for e in asyncio.run(obs.events()) if e["type"] == "result"]
    assert [(e["parent"], e["duration_ms"]) for e in results] == [
        ("quick", 1000),
        ("slow", 3000),
    ]


# A job and each process a line ran are spans of their own once they end,
# named by their line, session, workspace, machine and cwd: the line's own
# process under the line's span, the job under it and the job's process
# under the job.
@pytest.mark.asyncio
async def test_an_ended_job_and_process_are_spans(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("sleep 30 & kill %1; wait")
        [line] = await ws.lines()
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    [job] = [s for s in spans if s.name == "job"]
    assert {
        k: v
        for k, v in (job.attributes or {}).items()
        if k in ("mirage.job.number", "mirage.command", "mirage.line.id")
    } == {
        "mirage.job.number": 1,
        "mirage.command": "sleep 30",
        "mirage.line.id": str(line.id),
    }
    [sleep] = [
        s
        for s in spans
        if s.name == "process"
        and (s.attributes or {})["process.command_line"] == "sleep 30"
    ]
    attributes = sleep.attributes or {}
    assert attributes["process.exit.code"] == 143
    assert attributes["mirage.signal"] == 15
    assert attributes["mirage.line.id"] == str(line.id)
    assert attributes["mirage.session.id"] == line.session_id
    assert attributes["mirage.cwd"] == "/"
    machine = ws.process_table.machine
    where = {
        "mirage.machine.type": "host",
        "mirage.machine.name": machine.name,
        "mirage.machine.id": machine.name,
    }
    assert attributes["host.name"] == machine.name
    assert {k: attributes[k] for k in where} == where
    [command] = [s for s in spans if s.name == "shell"]
    assert (command.attributes or {})["mirage.line.id"] == str(line.id)
    assert (command.attributes or {})["host.name"] == machine.name
    assert "mirage.machine.ids" not in (command.attributes or {})
    [shell] = [
        s
        for s in spans
        if s.name == "process"
        and (s.attributes or {})["process.command_line"]
        == "sleep 30 & kill %1; wait"
    ]
    for span, above in ((shell, command), (job, shell), (sleep, job)):
        context = above.get_span_context()
        assert context is not None and span.parent is not None
        assert (span.parent.trace_id, span.parent.span_id) == (
            context.trace_id,
            context.span_id,
        )
    assert (job.attributes or {})["process.pid"] == attributes["process.pid"]
    assert (job.attributes or {})["host.name"] == machine.name
    assert {k: (job.attributes or {})[k] for k in where} == where
    assert (job.attributes or {})["mirage.cwd"] == "/"


class _Box(MachineHandle):
    provider = "box"

    @property
    def instance(self) -> str:
        return f"box-{self.name}"

    async def connect(self) -> None:
        return None

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        if is_run(argv):
            await errors(RUN_PID_MARK + b"812 99\n")
        await output(f"{CHECK_MARK}\n".encode())
        return RunResult(exit_code=0)


@pytest.mark.asyncio
async def test_a_span_names_the_machine_its_work_ran_on(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"a": _Box("a", {"captures": ["train"]})},
    )
    try:
        await ws.shell("train 1 & wait")
        await ws.shell("echo hi")
        await ws.shell("echo a\ntrain 2")
        first, second, third = await ws.lines()
        name = ws.process_table.machine.name
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    assert all(
        "mirage.machine.ids" not in (s.attributes or {})
        for s in spans
        if s.name == "shell"
    )
    ran = sorted(
        (
            s.name,
            (s.attributes or {}).get(
                "process.command_line",
                (s.attributes or {}).get("mirage.command"),
            ),
            (s.attributes or {})["mirage.machine.type"],
            (s.attributes or {})["mirage.machine.name"],
            (s.attributes or {})["mirage.machine.id"],
            (s.attributes or {})["host.name"],
        )
        for s in spans
        if s.name in ("job", "process")
    )
    pids = {
        (s.attributes or {})["process.command_line"]: (
            (s.attributes or {})["process.pid"],
            (s.attributes or {})["mirage.process.pid"],
        )
        for s in spans
        if s.name == "process"
    }
    assert pids["train 2"][0] == 812
    assert pids["train 2"][1] != 812
    assert pids["echo hi"][0] == pids["echo hi"][1]
    assert ran == [
        ("job", "train 1", "box", "a", "box-a", name),
        ("process", "echo a\ntrain 2", "host", name, name, name),
        ("process", "echo hi", "host", name, name, name),
        ("process", "train 1", "box", "a", "box-a", name),
        ("process", "train 1 & wait", "host", name, name, name),
        ("process", "train 2", "box", "a", "box-a", name),
    ]


@pytest.mark.asyncio
async def test_a_line_nobody_traces_reads_no_process_records(monkeypatch):
    monkeypatch.setattr(observer_module, "_tracer", trace.NoOpTracer)
    reads: list[None] = []

    def processes() -> list[Process]:
        reads.append(None)
        return []

    obs = Observer(processes=processes)
    await obs.log_command("true", "s", line="line_1")
    await obs.log_result(IOResult(exit_code=0), [], "s", line="line_1")
    assert reads == []


# A process started under a parent that is stopping, as a killed job's
# child still finishing, still goes under that parent's span.
@pytest.mark.asyncio
async def test_a_child_of_a_stopping_parent_goes_under_it(monkeypatch):
    exporter = _exported(monkeypatch)
    cwd = PathSpec.from_str_path("/")
    shell = Process(
        ProcessId("w", 10),
        "s",
        LineId("line_1"),
        None,
        10,
        "(train) &",
        cwd,
        MachineName("host", "h"),
        1.0,
        state=ProcessState.STOPPING,
    )
    child = Process(
        ProcessId("w", 11),
        "s",
        LineId("line_1"),
        10,
        10,
        "train",
        cwd,
        MachineName("box", "a"),
        2.0,
        program=True,
        state=ProcessState.EXITED,
        ended_at=3.0,
        exit=143,
    )
    obs = Observer(processes=lambda: [shell, child])
    await obs.log_command("(train) &", "s", line="line_1")
    obs.trace_process(child)
    obs.trace_process(
        replace(shell, state=ProcessState.EXITED, ended_at=4.0, exit=143)
    )
    await obs.log_result(IOResult(exit_code=143), [], "s", line="line_1")
    spans = {
        (s.attributes or {}).get("process.command_line", s.name): s
        for s in exporter.get_finished_spans()
    }
    for name, above in (("train", "(train) &"), ("(train) &", "shell")):
        context = spans[above].get_span_context()
        assert context is not None
        assert spans[name].parent is not None
        assert spans[name].parent.span_id == context.span_id


def _span_name(span: ReadableSpan) -> str:
    """A span's kind and the command it stands for.

    Args:
        span (ReadableSpan): the span.
    """
    a = span.attributes or {}
    return (
        f"{span.name} {a.get('process.command_line', a.get('mirage.command'))}"
    )


# A job started inside a background subshell lives in that subshell's job
# list; its process still goes under its job, and the job under the
# subshell.
@pytest.mark.asyncio
async def test_a_nested_jobs_process_goes_under_its_job(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"a": _Box("a", {"captures": ["train"]})},
    )
    try:
        await ws.shell("(train 1 & wait) & wait")
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    by_id = {s.context.span_id: s for s in spans if s.context is not None}
    [train] = [s for s in spans if _span_name(s) == "process train 1"]
    chain = []
    span = train
    while span.parent is not None and span.parent.span_id in by_id:
        span = by_id[span.parent.span_id]
        chain.append(_span_name(span))
    assert chain == [
        "job train 1",
        "process (train 1 & wait)",
        "job ( train 1 & wait )",
        "process (train 1 & wait) & wait",
        "shell (train 1 & wait) & wait",
    ]


# A process links to each it read from, `mirage.input` naming where: its
# stdin, the `/dev/fd` path a `<( )` gave it, or its arguments.
@pytest.mark.asyncio
async def test_a_process_links_to_each_it_read_from(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"a": _Box("a", {"captures": ["train"]})},
    )
    try:
        await ws.shell("train 1 | train 2")
        await ws.shell("train 3 <(train 4); true")
        await ws.shell('train 5 "$(train 6)"; true')
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    by_id = {s.context.span_id: s for s in spans if s.context is not None}
    links = sorted(
        (
            _span_name(s),
            (link.attributes or {})["mirage.input"],
            _span_name(by_id[link.context.span_id]),
        )
        for s in spans
        for link in s.links
    )
    assert [(reader, how) for reader, how, _ in links] == [
        ("process train 2", "stdin"),
        ("process train 3 /dev/fd/63", "/dev/fd/63"),
        (f"process train 5 {CHECK_MARK}", "argv"),
    ]
    assert [writer for _, _, writer in links] == [
        "process train 1",
        "process train 4",
        "process train 6",
    ]


# A call the caller makes to a mount itself is a `vfs.<call>` span of its
# own; a typed line is a `shell` span whose calls to mounts send none.
@pytest.mark.asyncio
async def test_a_call_made_through_vfs_is_a_span_a_lines_calls_are_not(
    monkeypatch,
):
    exporter = _exported(monkeypatch)
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/data/a.txt", b"hello")
        await ws.vfs.read("/data/a.txt")
        await ws.shell("wc -l /data/a.txt")
        await asyncio.sleep(0.05)
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    assert sorted(s.name for s in spans) == [
        "process",
        "shell",
        "vfs.read",
        "vfs.write",
    ]
    read = next(s for s in spans if s.name == "vfs.read")
    assert read.parent is None
    assert {
        k: v
        for k, v in (read.attributes or {}).items()
        if k in ("mirage.vfs.path", "mirage.vfs.source", "mirage.vfs.bytes")
    } == {
        "mirage.vfs.path": "/data/a.txt",
        "mirage.vfs.source": "ram",
        "mirage.vfs.bytes": 5,
    }
