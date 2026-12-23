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

import json

import pytest

import mirage.observe.context as context
from mirage.policy import Policy
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.snapshot.state import to_state_dict

FILES = 9
SIZE = 100

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def two_records_a_line(monkeypatch):
    monkeypatch.setattr(context, "LINE_RECORDS", 2)


class Shown(Policy):
    """Keeps every record a finished command or line is shown with."""

    def __init__(self) -> None:
        self.commands: list[dict] = []
        self.lines: list[dict] = []

    async def post_command(self, ctx):
        self.commands.extend(ctx.records)
        return None

    async def post_execute(self, ctx):
        pending = [ctx.results]
        while pending:
            node = pending.pop()
            self.lines.extend(node.get("records", ()))
            pending.extend(node.get("children", ()))
        return None


async def _readable(*policies: Policy) -> Workspace:
    ws = Workspace(
        {"/m": RAMVFS()}, mode=MountMode.EXEC, policies=list(policies)
    )
    for i in range(FILES):
        await ws.vfs.write(f"/m/f{i}", b"x" * SIZE)
    return ws


def _read_bytes(ws: Workspace) -> int:
    return ws.vfs.network_bytes + ws.vfs.cache_bytes


@pytest.mark.parametrize(
    "line",
    [
        "cat /m/f*",
        "cat /m/f* | wc -c",
        'eval "cat /m/f*"; echo $(cat /m/f*)',
        "f() { cat /m/f*; }; f",
        "cat /m/f*\ncat /m/f*\necho end",
        "grep -r x /m",
    ],
)
async def test_shows_no_blank_record_to_anyone(line):
    shown = Shown()
    ws = await _readable(shown)
    try:
        before = len(await ws.observer.events())
        assert (await ws.shell(line)).exit_code == 0
        events = (await ws.observer.events())[before:]
        calls = [event for event in events if event["type"] == "vfs"]
        logged = [rec.to_dict() for rec in ws.vfs.records]
        for records in (shown.commands, shown.lines, calls, logged):
            assert records
            assert all(rec.get("path") for rec in records)
        state = json.dumps(await to_state_dict(ws), default=str)
        assert '"path": ""' not in state
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "line,times",
    [
        ("cat /m/f*", 1),
        ('eval "cat /m/f*"', 1),
        ("for f in /m/f*; do cat $f; done", 1),
        ("cat /m/f*; cat /m/f*", 2),
    ],
)
async def test_counts_each_byte_read_once(line, times):
    ws = await _readable()
    try:
        before = _read_bytes(ws)
        await ws.shell(line)
        assert _read_bytes(ws) - before == times * FILES * SIZE
    finally:
        await ws.close()


async def test_counts_what_its_line_read_once_when_a_job_outlives_it():
    ws = await _readable()
    big = 10_000
    try:
        await ws.vfs.write("/m/big", bytes(big))
        before = _read_bytes(ws)
        # The job's reads let go of the line's own, which the log took
        # already.
        await ws.shell(
            "cat /m/big; (until [ -e /m/go ]; do sleep 0.01; done; "
            "cat /m/f*) &"
        )
        assert _read_bytes(ws) - before == big
        await ws.vfs.write("/m/go", b"")
        await ws.shell("wait")
        # The log can leave out what a job reads after its line has ended.
        assert _read_bytes(ws) - before in (big, big + FILES * SIZE)
    finally:
        await ws.close()


class Cached(RAMVFS):
    caches_reads = True


@pytest.mark.parametrize(
    "change,expected",
    [
        ("echo new > /m/f0", b"new\n"),
        ("mv /m/other /m/f0", b"other\n"),
        ('eval "echo new > /m/f0"', b"new\n"),
    ],
)
async def test_reads_a_changed_cached_file_after_the_records_it_lets_go(
    change, expected
):
    ws = Workspace({"/m": Cached()}, mode=MountMode.EXEC)
    try:
        for name in ("f0", "other", "f1", "f2", "f3", "f4", "f5"):
            await ws.vfs.write(f"/m/{name}", f"{name}\n".encode())
        others = "cat /m/f1 /m/f2 /m/f3 /m/f4 /m/f5 >/dev/null"
        result = await ws.shell(
            f"cat /m/f0 >/dev/null; {change}; {others}; "
            "cat /m/f0; echo $(cat /m/f0)"
        )
        assert (result.stdout, result.stderr or b"") == (expected * 2, b"")
        assert (await ws.shell("cat /m/f0")).stdout == expected
    finally:
        await ws.close()
