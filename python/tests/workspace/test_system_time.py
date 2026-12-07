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
from datetime import datetime, timezone

import pytest

from mirage import Workspace
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import MountMode
from mirage.utils.clock import ManualClock, parse_system_time
from mirage.vfs.disk.disk import DiskVFS
from mirage.vfs.ram import RAMVFS


def _started(
    system_time: str | None, clock: ManualClock | None = None
) -> Workspace:
    return Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        clock=clock if clock is not None else ManualClock(1_000_000),
        system_time=system_time,
        machines=[MontyRuntime()],
    )


async def _out(ws: Workspace, line: str) -> str:
    return await (await ws.shell(line)).stdout_str()


@pytest.mark.asyncio
async def test_system_time_starts_date_file_times_and_jq():
    clock = ManualClock(1_000_000)
    ws = _started("2026-03-02T09:00:00Z", clock)
    try:
        assert await _out(ws, "date -u") == "Mon Mar  2 09:00:00 UTC 2026\n"
        assert await _out(ws, "TZ=Asia/Shanghai date +%H:%M") == "17:00\n"
        assert await _out(ws, "date -u -d tomorrow +%F") == "2026-03-03\n"
        await ws.shell("touch /data/a")
        # ls shows the time, not the year, of a file stamped before now.
        clock.advance(60)
        assert " Mar  2 09:00 a\n" in await _out(ws, "ls -l /data")
        # Making a moves its folder's time too, as on a disk.
        assert await _out(ws, "find /data -mtime -1") == "/data\n/data/a\n"
        assert (
            await _out(ws, "echo '{}' | jq -r 'now|todate'")
            == "2026-03-02T09:01:00Z\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_workspaces_own_entries_and_history_are_on_its_clock():
    # The mounts are built before the workspace's clock binds, and a
    # write records its op before the next line does: none of it may
    # carry the host's time.
    ws = _started("2026-03-02T09:00:00Z")
    try:
        await ws.shell("touch /data/a")
        rows = await _out(
            ws,
            "stat -c '%n %y' / /data /dev /dev/null /usr/bin /.bash_history",
        )
        for row in rows.splitlines():
            assert " 2026-03-02 09:00:00." in row, row
        history = await _out(ws, "cat /.bash_history")
        assert history.split("\n")[:4] == [
            "#1772442000",
            "touch /data/a",
            "#1772442000",
            "stat -c '%n %y' / /data /dev /dev/null /usr/bin /.bash_history",
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_vfs_call_records_on_the_workspaces_clock():
    # A base clock past system_time: a call stamped on it would raise every
    # later history entry to its time.
    ws = _started("2026-03-02T09:00:00Z", ManualClock(2_000_000_000))
    try:
        await ws.vfs.write("/data/b", b"x")
        for _ in range(100):
            events = await ws.observer.events()
            if any(e.get("path") == "/data/b" for e in events):
                break
            await asyncio.sleep(0)
        await ws.shell("touch /data/a")
        history = await _out(ws, "cat /.bash_history")
        assert history.split("\n")[:2] == ["#1772442000", "touch /data/a"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_mtime_counts_whole_days_on_the_workspace_clock():
    clock = ManualClock(1_000_000)
    ws = _started("2026-03-02T09:00:00Z", clock)
    try:
        await ws.shell("touch /data/a")
        clock.advance(23 * 3600)
        assert await _out(ws, "find /data/a -mtime +0") == ""
        assert await _out(ws, "find /data/a -mtime 0") == "/data/a\n"
        clock.advance(13 * 3600)
        assert await _out(ws, "find /data/a -mtime +0") == "/data/a\n"
        assert await _out(ws, "find /data/a -mtime +1") == ""
        assert await _out(ws, "find /data/a -mtime 1") == "/data/a\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_time_test_under_or_or_not_decides_per_entry():
    clock = ManualClock(1_000_000)
    ws = _started("2026-03-02T09:00:00Z", clock)
    try:
        await ws.shell("touch /data/keep; mkdir /data/d")
        clock.advance(3600)
        keep = "/data/keep\n"
        line = "find /data/keep -mtime +0 -o -name keep"
        assert await _out(ws, line) == keep
        line = "find /data/keep -mtime +1 -o -name keep"
        assert await _out(ws, line) == keep
        assert await _out(ws, "find /data/keep ! -mtime +0") == keep
        assert await _out(ws, "find /data/keep \\( -mtime +0 \\)") == ""
        line = "find /data -name keep ! -mtime +0"
        assert await _out(ws, line) == keep
        line = "find /data -name keep \\( -mtime +0 \\)"
        assert await _out(ws, line) == ""
        assert await _out(ws, "find /data/d -mtime +0 -o -name x") == ""
        assert await _out(ws, "find /data/d ! -mtime +0") == "/data/d\n"
        assert await _out(ws, "find /data -mtime +0 -o -name x") == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_system_time_stamps_copies_and_processes(tmp_path):
    # A disk mount stamps the host's time itself, which a copy must not show.
    ws = Workspace(
        {"/disk": DiskVFS(root=str(tmp_path))},
        mode=MountMode.EXEC,
        clock=ManualClock(1_000_000),
        system_time="2026-03-02T09:00:00Z",
    )
    try:
        line = (
            "mkdir /disk/t && echo x > /disk/t/a && cp /disk/t/a /disk/b && "
            "cp -r /disk/t /disk/u && ls -l --time-style=+%F /disk/b /disk/u/a"
        )
        assert (await _out(ws, line)).count(" 2026-03-02 ") == 2
        assert "Mar  2" in await _out(ws, "ps -o lstart=")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_system_time_ticks_with_the_workspace_clock():
    clock = ManualClock(1_000_000)
    ws = _started("2026-03-02T09:00:00+08:00", clock)
    try:
        clock.advance(90)
        assert await _out(ws, "date -u +%T") == "01:01:30\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_system_time_stamps_a_file_op_outside_any_line():
    ws = _started("2026-03-02T09:00:00Z")
    try:
        await ws.vfs.write("/data/b", b"x")
        modified = (await ws.vfs.stat("/data/b")).modified
        assert datetime.fromisoformat(modified) == datetime(
            2026, 3, 2, 9, tzinfo=timezone.utc
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_system_time_answers_python():
    ws = _started("2026-03-02T09:00:00Z")
    try:
        line = (
            "python3 -c 'import datetime, time; "
            "print(datetime.datetime.now(datetime.timezone.utc).date(), "
            "datetime.date.today(), datetime.datetime.now().hour, int(time.time()))'"
        )
        assert await _out(ws, line) == "2026-03-02 2026-03-02 9 1772442000\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_unset_keeps_the_hosts_time():
    ws = _started(None, ManualClock(0))
    try:
        year = datetime.now(timezone.utc).year
        assert await _out(ws, "date -u +%Y") == f"{year}\n"
        assert ws.system_time is None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_system_time_is_reported_and_carried_as_written(tmp_path):
    ws = _started("2026-03-02T09:00:00Z")
    try:
        assert ws.system_time == "2026-03-02T09:00:00Z"
        await ws.snapshot(tmp_path / "ws.tar")
        loaded = await Workspace.load(tmp_path / "ws.tar")
        try:
            assert loaded.system_time == "2026-03-02T09:00:00Z"
            assert await _out(loaded, "date -u +%F") == "2026-03-02\n"
        finally:
            await loaded.close()
    finally:
        await ws.close()


@pytest.mark.parametrize(
    ("text", "seconds"),
    [
        ("2026-03-02T09:00:00Z", 1772442000),
        ("2026-03-02T09:00Z", 1772442000),
        ("2026-03-02T09:00:00+08:00", 1772413200),
        ("2026-03-02T09:00:00.1234567Z", 1772442000.123),
        ("2028-02-29T00:00:00Z", 1835395200),
    ],
)
def test_parse_system_time_reads(text, seconds):
    assert parse_system_time(text) == pytest.approx(seconds, abs=1e-6)


@pytest.mark.parametrize(
    "text",
    [
        "2026-03-02",
        "2026-03-02T09:00:00",
        "2026-02-30T09:00:00Z",
        "2026-03-02T24:00:00Z",
        "2026-03-02T09:00:60Z",
        "2026-03-02T09:00:00+24:00",
        "2026-03-02T09:00:00+08:99",
        "1969-12-31T23:59:59Z",
        "0050-01-01T00:00:00Z",
        "2262-01-01T00:00:00Z",
    ],
)
def test_parse_system_time_refuses(text):
    with pytest.raises(ValueError, match="is not an ISO 8601 instant"):
        parse_system_time(text)


@pytest.mark.asyncio
async def test_seconds_counts_on_the_system_clock_and_keeps_an_assignment():
    clock = ManualClock(1_000_000)
    ws = _started("2026-03-02T09:00:00Z", clock)
    try:
        assert await _out(ws, "echo $SECONDS") == "0\n"
        await ws.shell("SECONDS=100")
        clock.advance(5)
        assert await _out(ws, "echo $SECONDS") == "105\n"
    finally:
        await ws.close()
