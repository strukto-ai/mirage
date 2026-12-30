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
from mirage.execution.constants import HISTORY_MAX_RECORDS
from mirage.execution.process.types import Process, ProcessState
from mirage.execution.types import LineId, MachineName, ProcessId
from mirage.io import IOResult
from mirage.machine.constants import CHECK_MARK, RUN_PID_MARK, is_run
from mirage.machine.handle import MachineHandle
from mirage.observe import OpRecord
from mirage.observe import observer as observer_module
from mirage.observe.constants import (
    EVENT_COMMAND,
    TRACE_CONTENT_ENV,
    TRACE_CONTENT_MAX_BYTES,
    TRACE_CONTENT_MAX_BYTES_ENV,
)
from mirage.observe.disk_store import DiskObserverStore
from mirage.observe.log_entry import LogEntry
from mirage.observe.observer import Observer
from mirage.observe.store import RAMObserverStore
from mirage.policy import ExecuteResultContext, Policy
from mirage.runtime.base import Runtime
from mirage.runtime.mixin import LineExecutorMixin
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import RunResult
from mirage.tools.base import Tool
from mirage.types import PathSpec
from mirage.utils.clock import ManualClock
from mirage.utils.errors import MirageAbortError
from mirage.vfs.ram import RAMVFS
from mirage.workspace.tools.functions import tool_input, tool_output
from tests.fixtures.mcp_server import served_mcp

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
@pytest.mark.parametrize("during", ["command", "ops", "result", "final"])
async def test_failed_history_append_ends_the_shell_once(during, monkeypatch):
    exporter = _exported(monkeypatch)
    store = RecordingObserverStore()
    clock = ManualClock(start=NEW_YEAR - 1)
    obs = Observer(store=store, clock=clock)
    failure = OSError("private store failure")

    async def fail(_path, _data):
        raise failure

    if during != "command":
        await obs.log_command("cat /a", "s", line="L")
    monkeypatch.setattr(store, "append", fail)
    with pytest.raises(OSError) as caught:
        if during == "command":
            await obs.log_command("cat /a", "s", line="L")
        else:
            midnight = int(NEW_YEAR * 1000)
            records = [OpRecord("read", "/a", "ram", 1, midnight - 1, 1)]
            if during == "ops":
                records.append(OpRecord("read", "/b", "ram", 1, midnight, 1))
            if during != "final":
                clock.advance(1)
            await obs.log_result(IOResult(), records, "s", line="L")
    assert caught.value is failure
    await obs.log_result(IOResult(), [], "s", line="L")
    assert obs.line_span("L") is None
    (shell,) = exporter.get_finished_spans()
    assert shell.name == "shell"
    assert shell.status.status_code == trace.StatusCode.ERROR
    assert str(failure) not in shell.to_json()


@pytest.mark.asyncio
async def test_a_failed_output_stream_keeps_the_ops_and_ends_the_span(
    monkeypatch,
):
    exporter = _exported(monkeypatch)
    store = RecordingObserverStore()
    clock = ManualClock(start=NEW_YEAR)
    obs = Observer(store=store, clock=clock)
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
        clock.advance(0.25)
        raise failure

    with pytest.raises(OSError) as error:
        await obs.log_result(IOResult(stdout=stdout()), records, "s", line="L")

    assert error.value is failure
    (shell,) = exporter.get_finished_spans()
    assert shell.name == "shell"
    assert shell.end_time == (stamp + 250) * 1_000_000
    assert shell.status.status_code == trace.StatusCode.ERROR
    attributes = shell.attributes or {}
    assert attributes["mirage.operation.failed"] is True
    assert attributes["mirage.duration_ms"] == 250
    assert (
        not {"mirage.exit_code", "mirage.stdout", "mirage.stderr"}
        & attributes.keys()
    )
    assert str(failure) not in shell.to_json()
    assert len(store.appends) == 1
    events = await obs.events("s")
    assert [event["type"] for event in events] == ["command", "vfs", "vfs"]
    assert [event["path"] for event in events[1:]] == ["/a", "/b"]


@pytest.mark.asyncio
@pytest.mark.parametrize("during", ["staging", "stdout", "stderr"])
async def test_cancellation_keeps_completed_ops(during, monkeypatch):
    exporter = _exported(monkeypatch)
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

    (shell,) = exporter.get_finished_spans()
    assert shell.status.status_code == trace.StatusCode.ERROR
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
    monkeypatch.setattr(trace, "get_tracer", provider.get_tracer)
    return exporter


def test_tool_metadata_counts_only_top_level_fields_and_text_bytes(
    monkeypatch,
):
    exporter = _exported(monkeypatch)
    tracer = trace.get_tracer("test")
    for value, kind in (
        ([{"private-key": "private-value"}], "array"),
        (False, "boolean"),
        (3, "number"),
        (None, "null"),
        ("", "text"),
        ("é" * 8193, "text"),
    ):
        with tracer.start_as_current_span("tool.call") as span:
            tool_input(span, {"private-input": value})
            tool_output(span, value)
        recorded = exporter.get_finished_spans()[-1]
        assert dict(recorded.attributes or {}) == {
            "mirage.tool.input_count": 1,
            "mirage.tool.output_kind": kind,
            **(
                {"mirage.tool.output_bytes": len(value.encode())}
                if isinstance(value, str)
                else {}
            ),
        }


@pytest.mark.asyncio
async def test_builtin_spans_wrap_direct_and_named_tools_once(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        with trace.get_tracer("t").start_as_current_span("agent") as parent:
            await ws.tools.list()
            assert not await ws.tools.search("private-query")
            assert not (
                await ws.tools.write("/private-path", "private-text")
            ).is_error
            assert (
                await ws.tools.call("read", {"path": "/private-missing"})
            ).is_error
            assert not (await ws.tools.shell("echo hello")).is_error
            with pytest.raises(KeyError):
                await ws.tools.call("private-unknown", {})
            assert trace.get_current_span() is parent
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    calls = [s for s in spans if s.name == "tool.call"]
    [listing] = [s for s in spans if s.name == "tool.list"]
    [search] = [s for s in spans if s.name == "tool.search"]
    assert listing.parent == search.parent == parent.get_span_context()
    assert search.attributes["mirage.search.candidate_count"] == 0
    assert [s.attributes["mirage.tool.name"] for s in calls] == [
        "write",
        "read",
        "shell",
    ]
    assert all(s.parent == parent.get_span_context() for s in calls)
    assert all(s.attributes["mirage.tool.kind"] == "builtin" for s in calls)
    assert calls[1].status.status_code == trace.StatusCode.ERROR
    assert calls[1].attributes["mirage.operation.failed"]
    assert calls[2].attributes["mirage.tool.output_kind"] == "text"
    assert calls[2].attributes["mirage.tool.output_bytes"] == 6
    assert "mirage.tool.input_count" not in calls[2].attributes
    [write] = [s for s in spans if s.name == "vfs.write"]
    assert write.parent == calls[0].context
    [shell] = [s for s in spans if s.name == "shell"]
    assert shell.parent == calls[2].context
    assert shell.attributes["mirage.command"] == "echo hello"
    assert all("private-" not in s.to_json() for s in spans)


@pytest.mark.asyncio
async def test_monty_parents_host_work_without_exporting_payloads(monkeypatch):
    exporter = _exported(monkeypatch)
    tracer = trace.get_tracer("t")

    class Echo(Tool):
        write = False

        async def execute(self, *args: str) -> str:
            tracer.start_span("downstream").end()
            return " ".join(args)

    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        await ws.add_tools({"repeat": Echo(interfaces={"mcp": True})})
        session = await ws.session("agent")
        [hit] = await session.tools.search("repeat", mcp=True)
        with tracer.start_as_current_span("caller") as caller:
            direct = await session.tools.call(
                hit["mcp"], {"args": ["private-é", "🦊"]}
            )
            assert direct.text == "private-é 🦊"
            code = session.tools.code_tool()
            assert code is not None
            result = await code.execute(
                {
                    "code": (
                        'await tool_search(query="private-search", limit=1)\n'
                        'answer = await mcp__repeat__repeat(args=["private-code"])\n'
                        'print(answer["content"][0]["text"])'
                    )
                }
            )
            assert result.text == "private-code\n"
            assert trace.get_current_span() is caller
        spans = exporter.get_finished_spans()
        [first, search, nested] = [s for s in spans if s.name == "tool.call"]
        [program] = [s for s in spans if s.name == "code.execute"]
        [direct_line, code_line] = [s for s in spans if s.name == "shell"]
        [one, two] = [s for s in spans if s.name == "downstream"]
        assert first.parent == program.parent == caller.get_span_context()
        assert direct_line.parent == first.context
        assert one.parent == direct_line.context
        assert code_line.parent == program.context
        assert search.parent == nested.parent == code_line.context
        assert two.parent == nested.context
        assert first.attributes["mirage.tool.input_count"] == 1
        assert first.attributes["mirage.tool.output_kind"] == "text"
        assert first.attributes["mirage.tool.output_bytes"] == 15
        assert search.attributes["mirage.tool.name"] == "tool_search"
        assert search.attributes["mirage.tool.input_count"] == 2
        assert search.attributes["mirage.tool.output_kind"] == "object"
        assert "mirage.tool.output_bytes" not in search.attributes
        assert program.attributes["mirage.runtime"] == "monty"
        assert program.attributes["mirage.tool.input_count"] == 1
        assert program.attributes["mirage.tool.output_bytes"] == 13
        assert nested.attributes["mirage.tool.kind"] == "host"
        assert nested.attributes["mirage.tool.input_count"] == 1
        assert nested.attributes["mirage.tool.output_kind"] == "object"
        assert "mirage.tool.output_bytes" not in nested.attributes
        assert nested.attributes["mirage.tool.source"] == "repeat"
        assert nested.attributes["mirage.tool.read_only"] is True
        assert nested.attributes["mirage.session.id"] == "agent"
        assert all("private-" not in s.to_json() for s in spans)
        assert all("process.command_line" not in s.attributes for s in spans)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_named_code_calls_keep_overrides_and_scope_the_input_count(
    monkeypatch,
):
    exporter = _exported(monkeypatch)
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    original = ws.tools.code_execute
    invoked = []

    async def execute(runtime, code):
        invoked.append((runtime, code))
        return await original(runtime, code)

    run = ws.tools._run_code

    async def nested(runtime, code, sandboxes, *options):
        if code == "print(1)":
            return await original("monty", "print(2)")
        return await run(runtime, code, sandboxes, *options)

    monkeypatch.setattr(ws.tools, "code_execute", execute)
    monkeypatch.setattr(ws.tools, "_run_code", nested)
    try:
        result = await ws.tools.call(
            "code_execute", {"runtime": "monty", "code": "print(1)"}
        )
        assert result.text == "2\n"
        assert invoked == [("monty", "print(1)")]
        assert (await original("monty", "print(3)")).text == "3\n"
    finally:
        await ws.close()
    inner, outer, direct = (
        s for s in exporter.get_finished_spans() if s.name == "code.execute"
    )
    assert inner.parent == outer.context
    assert outer.attributes["mirage.tool.input_count"] == 2
    assert "mirage.tool.input_count" not in inner.attributes
    assert "mirage.tool.input_count" not in direct.attributes


@pytest.mark.asyncio
async def test_direct_and_guest_mcp_failures_mark_only_the_failed_call(
    monkeypatch,
):
    exporter = _exported(monkeypatch)
    async with served_mcp() as mcp:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            assert (await ws.tools.mcp["fail_always"].execute({})).is_error
            result = await ws.tools.code_execute(
                "monty", "await mcp__fruit__fail_always()"
            )
            assert not result.is_error
            assert (await ws.tools.code_execute("monty", "1 / 0")).is_error
            spans = exporter.get_finished_spans()
            calls = [s for s in spans if s.name == "tool.call"]
            assert len(calls) == 2
            remote = [s for s in spans if s.name == "mcp.call"]
            assert [s.parent for s in remote] == [s.context for s in calls]
            for call in calls:
                assert call.attributes["mirage.tool.kind"] == "mcp"
                assert call.attributes["mirage.tool.source"] == "fruit"
                assert call.attributes["mirage.tool.input_count"] == 0
                assert call.status.status_code == trace.StatusCode.ERROR
                assert call.attributes["mirage.operation.failed"]
            [ok, failed] = [s for s in spans if s.name == "code.execute"]
            assert ok.status.status_code != trace.StatusCode.ERROR
            assert failed.status.status_code == trace.StatusCode.ERROR
            assert all("boom" not in s.to_json() for s in spans)
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_an_aborted_policy_ends_the_shell_span(monkeypatch):
    exporter = _exported(monkeypatch)
    stop = asyncio.Event()

    class Abort(Policy):
        async def pre_execute(self, ctx):
            stop.set()

    ws = Workspace({}, policies=[Abort()])
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell("echo ok", cancel=stop)
    finally:
        await ws.close()
    (shell,) = (s for s in exporter.get_finished_spans() if s.name == "shell")
    assert shell.end_time is not None
    assert ws.observer.line_span(shell.attributes["mirage.line.id"]) is None


@pytest.mark.asyncio
async def test_failed_session_flush_ends_the_last_entry(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace({})
    failure = OSError("session flush failed")

    async def fail(_session):
        raise failure

    try:
        monkeypatch.setattr(ws._session_mgr, "flush", fail)
        with pytest.raises(OSError) as caught:
            await ws.shell("echo a\necho b")
        assert caught.value is failure
    finally:
        await ws.close()
    first, last = (
        s for s in exporter.get_finished_spans() if s.name == "shell"
    )
    assert first.attributes["mirage.exit_code"] == 0
    assert last.status.status_code == trace.StatusCode.ERROR
    assert str(failure) not in last.to_json()


@pytest.mark.asyncio
async def test_close_joins_a_streamed_shell_and_its_job(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace({})
    try:
        assert (await ws.shell("echo >")).exit_code == 2
        execution = await ws.shell(
            "sleep 60 & echo ready; sleep 60", stream=True
        )
        assert (
            await asyncio.wait_for(anext(execution.events), 5)
        ).data == b"ready\n"
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    refused, streamed = (s for s in spans if s.name == "shell")
    assert refused.attributes["mirage.exit_code"] == 2
    assert streamed.end_time is not None
    (job,) = (s for s in spans if s.name == "job")
    assert job.end_time is not None


@pytest.mark.asyncio
async def test_pipeline_and_job_spans_follow_the_entry_that_launched_them(
    monkeypatch,
):
    exporter = _exported(monkeypatch)
    source = "echo first\necho two | cat\nsleep 30 &"
    ws = Workspace({"/": RAMVFS()})
    try:
        result = await ws.shell(source)
        assert result.exit_code == 0
        assert (await ws.shell("kill %1; wait")).exit_code == 0
    finally:
        await ws.close()
    spans = exporter.get_finished_spans()
    first, pipe, launch, _ = (s for s in spans if s.name == "shell")
    [job] = [s for s in spans if s.name == "job"]
    processes = {
        s.attributes["process.command_line"]: s
        for s in spans
        if s.name == "process"
    }
    assert result.span_context == first.context
    assert processes[source].parent == first.context
    for child in (processes["echo two"], processes["cat"]):
        assert child.parent == pipe.context
        assert (
            child.attributes["mirage.line.id"]
            == pipe.attributes["mirage.line.id"]
        )
        assert (
            child.attributes["process.parent_pid"]
            == processes[source].attributes["process.pid"]
        )
    assert job.parent == launch.context
    assert processes["sleep 30"].parent == job.context
    for child in (job, processes["sleep 30"]):
        assert (
            child.attributes["mirage.line.id"]
            == launch.attributes["mirage.line.id"]
        )
    assert not trace.get_current_span().get_span_context().is_valid


@pytest.mark.asyncio
async def test_each_entry_parents_its_work_under_its_caller(monkeypatch):
    exporter = _exported(monkeypatch)
    tracer = observer_module._tracer()
    both = asyncio.Barrier(2)

    class Watch(Policy):
        async def pre_vfs(self, ctx):
            if ctx.call.name == "mkdir":
                if ctx.path.virtual in ("/one", "/other"):
                    await both.wait()
                tracer.start_span(ctx.path.virtual).end()

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, policies=[Watch()])
    ws.create_session("other")

    async def run(session, line):
        with tracer.start_as_current_span(session) as parent:
            if session == "other":
                execution = await ws.shell(
                    line, session_id=session, stream=True
                )
                async for _ in execution.events:
                    pass
                result = await execution.wait()
            else:
                result = await ws.shell(line, session_id=session)
            assert trace.get_current_span() is parent
            assert result.exit_code == 0
            return result.span_context

    try:
        first, other = await asyncio.wait_for(
            asyncio.gather(
                run(
                    ws.default_session_id,
                    "mkdir /one\ntrap 'mkdir /two' ERR; false; true",
                ),
                run("other", "mkdir /other"),
            ),
            timeout=5,
        )
        assert not trace.get_current_span().get_span_context().is_valid
        spans = exporter.get_finished_spans()
        shells = [s for s in spans if s.name == "shell"]
        assert len(shells) == 3
        by_name = {s.name: s for s in spans}
        for shell in shells:
            attrs = shell.attributes or {}
            session = attrs["mirage.session.id"]
            path = attrs["mirage.command"].removeprefix("mkdir ")
            if path.startswith("trap "):
                path = "/two"
            assert shell.parent == by_name[session].context
            assert by_name[path].parent == shell.context
            assert ws.observer.line_span(attrs["mirage.line.id"]) is None
            if path != "/two":
                assert shell.context == (
                    other if session == "other" else first
                )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_whole_line_runtime_runs_under_the_typed_span(monkeypatch):
    exporter = _exported(monkeypatch)
    tracer = observer_module._tracer()

    class Box(Runtime, LineExecutorMixin):
        name = "box"
        captures = ("@line",)

        async def run_line(self, engine, paths, texts, ctx, output, errors):
            tracer.start_span("inside").end()
            return RunResult(exit_code=0)

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[Box()])
    try:
        result = await ws.shell("echo one\necho two")
        spans = exporter.get_finished_spans()
        [shell] = [s for s in spans if s.name == "shell"]
        [inside] = [s for s in spans if s.name == "inside"]
        assert inside.parent == result.span_context == shell.context
        with tracer.start_as_current_span("caller") as caller:
            unrecorded = await ws.shell("echo three", record=False)
            assert unrecorded.span_context is None
            latest = [
                s for s in exporter.get_finished_spans() if s.name == "inside"
            ]
            assert len(latest) == 2
            assert latest[-1].parent == caller.get_span_context()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_noop_tracer_leaves_shell_context_empty(monkeypatch):
    monkeypatch.setattr(observer_module, "_tracer", trace.NoOpTracer)
    host = TracerProvider().get_tracer("host")
    ws = Workspace({"/": RAMVFS()})
    try:
        with host.start_as_current_span("parent"):
            assert (await ws.shell("echo hi")).span_context is None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_long_line_keeps_the_first_context_after_eviction(monkeypatch):
    exporter = _exported(monkeypatch)
    ws = Workspace({"/": RAMVFS()})
    try:
        result = await ws.shell(" \n" * HISTORY_MAX_RECORDS + "true")
        shells = [
            s for s in exporter.get_finished_spans() if s.name == "shell"
        ]
        assert len(shells) == HISTORY_MAX_RECORDS + 1
        assert result.span_context == shells[0].context
    finally:
        await ws.close()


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
            "mirage.vfs.calls": 1,
            "mirage.vfs.bytes": 6,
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
                "mirage.vfs.calls": 1,
                "mirage.vfs.bytes": 6,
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
    stale = replace(child, id=ProcessId("w", 12), command="old writer")
    child = replace(child, stdin=stale.pid)
    obs = Observer(processes=lambda: [shell, child, stale])
    await obs.log_command("(train) &", "s", line="line_1")
    obs.trace_process(child)
    obs.trace_process(child)
    obs.trace_process(
        replace(shell, state=ProcessState.EXITED, ended_at=4.0, exit=143)
    )
    await obs.log_result(IOResult(exit_code=143), [], "s", line="line_1")
    assert len(exporter.get_finished_spans()) == 3
    spans = {
        (s.attributes or {}).get("process.command_line", s.name): s
        for s in exporter.get_finished_spans()
    }
    assert not spans["train"].links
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


@pytest.mark.asyncio
async def test_failed_observer_append_preserves_vfs_results_and_spans(
    monkeypatch, caplog, tmp_path
):
    exporter = _exported(monkeypatch)
    root = tmp_path / "secret-store-path"
    root.touch()
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        observe=DiskObserverStore(str(root)),
    )
    try:
        with caplog.at_level(logging.DEBUG, logger="mirage.workspace.files"):
            await ws.vfs.write("/data/a.txt", b"hello")
            assert await ws.vfs.exists("/data/a.txt")
            assert await ws.vfs.is_file("/data/a.txt")
            assert await ws.vfs.is_dir("/data")
            stream = await ws.vfs.read("/data/a.txt", stream=True)
            assert b"".join([chunk async for chunk in stream]) == b"hello"
    finally:
        await ws.close()
    names = [s.name for s in exporter.get_finished_spans()]
    assert names.count("vfs.write") == names.count("vfs.read") == 1
    assert any(
        r.levelno == logging.DEBUG
        and r.message == "failed to record VFS operation"
        for r in caplog.records
    )
    assert root.name not in caplog.text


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
        assert [s.name for s in exporter.get_finished_spans()] == ["vfs.write"]
        stream = await ws.vfs.read("/data/a.txt", stream=True)
        assert b"".join([chunk async for chunk in stream]) == b"hello"
        assert [s.name for s in exporter.get_finished_spans()] == [
            "vfs.write",
            "vfs.read",
        ]
        await ws.shell("wc -l /data/a.txt")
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
