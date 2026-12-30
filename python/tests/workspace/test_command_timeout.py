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
import logging
import time
from collections.abc import Awaitable, Callable
from functools import partial
from unittest.mock import AsyncMock

import pytest

from mirage import MountMode, Workspace
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.commands.types import Context
from mirage.io import IOResult
from mirage.io.constants import CHUNK_SIZE
from mirage.policy import resolve_producer
from mirage.policy.base import Policy
from mirage.policy.builtin.output_cap import DEFAULT_COMMAND_LIMITS
from mirage.runtime.python import LocalRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.shell.console import Channel, JobConsole
from mirage.types import FileStat, Limit, OnExceed, PathSpec
from mirage.utils.errors import MirageAbortError
from mirage.vfs.ram import RAMVFS
from mirage.workspace.executor.redirect import PipeRecorder
from mirage.workspace.lookup.lookup import programs
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore


@pytest.fixture
def restore_defaults():
    snapshot = dict(DEFAULT_COMMAND_LIMITS)
    yield
    DEFAULT_COMMAND_LIMITS.clear()
    DEFAULT_COMMAND_LIMITS.update(snapshot)


def _line(seconds: float | None) -> dict[str, Limit] | None:
    return {"@line": Limit(timeout_seconds=seconds)} if seconds else None


def _ws(limits: dict | None = None, line: float | None = None) -> Workspace:
    vfs = (RAMVFS(), MountMode.WRITE, limits) if limits else RAMVFS()
    return Workspace(
        {"/data": vfs}, mode=MountMode.WRITE, command_limits=_line(line)
    )


@pytest.mark.asyncio
async def test_quick_builtin_under_default_does_not_fire():
    ws = _ws()
    r = await ws.shell("echo hi")
    assert r.exit_code == 0
    assert (await r.stdout_str()) == "hi\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("record", [True, False])
async def test_the_line_deadline_cuts_a_long_command(record):
    ws = _ws(line=0.1)
    r = await ws.shell("sleep 2", record=record)
    assert r.exit_code == 124
    assert "line: timed out after 0.1s" in (await r.stderr_str())


@pytest.mark.asyncio
async def test_a_streamed_builtin_runs_under_the_line_deadline():
    ws = _ws(line=0.05)
    r = await ws.shell("printf '2\\n' | xargs sleep")
    assert r.exit_code == 124
    assert "line: timed out after 0.05s" in (await r.stderr_str())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["set -- $x", 'a=($x); : "${a[@]}"'],
)
async def test_the_line_deadline_lands_inside_a_long_expansion(line):
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits=_line(0.3),
        env={"x": "\n".join(str(i) for i in range(1, 2000001))},
        max_env=None,
    )
    started = time.monotonic()
    r = await ws.shell(line)
    assert r.exit_code == 124
    assert time.monotonic() - started < 1.5


@pytest.mark.asyncio
async def test_the_line_deadline_lands_in_a_long_brace_range():
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.WRITE, command_limits=_line(0.3)
    )
    started = time.monotonic()
    r = await ws.shell("echo {1..1000000} > /dev/null")
    assert r.exit_code == 124
    assert time.monotonic() - started < 3


@pytest.mark.asyncio
async def test_mount_override_threaded_via_constructor():
    overrides = {"cat": Limit(max_bytes=42, max_lines=99)}
    ws = _ws(limits=overrides)
    mount = next(m for m in ws._registry._mounts if m.prefix == "/data/")
    assert mount.command_limits["cat"].max_bytes == 42
    assert mount.command_limits["cat"].max_lines == 99


class _SuspendingStore(RAMNamespaceStore):
    """A session store whose write suspends, as a persistent one does."""

    async def cas_set(self, session_id, fields, expected_generation):
        await asyncio.sleep(0.02)
        return await super().cas_set(session_id, fields, expected_generation)


@pytest.mark.asyncio
async def test_timeout_answers_124_when_the_session_store_suspends():
    # The timeout is the line's answer, not an abort of the invocation:
    # the caller's event stays untouched, the line flushes and is
    # recorded, and `$?` is 124.
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        session_store=_SuspendingStore(),
        command_limits=_line(0.05),
    )
    cancel = asyncio.Event()
    r = await ws.shell("export MARK=1; sleep 1", cancel=cancel)
    assert r.exit_code == 124
    assert not cancel.is_set()
    status = await ws.shell("echo $?", cancel=cancel)
    assert (await status.stdout_str()) == "124\n"
    commands = [e["command"] for e in await ws.observer.command_events()]
    assert "export MARK=1; sleep 1" in commands


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "nested", ["x=$(sleep 1)", "eval 'sleep 1'", "sh -c 'sleep 1'"]
)
async def test_a_nested_line_shares_the_line_deadline(nested):
    ws = _ws(line=0.05)
    r = await ws.shell(f"{nested}; echo after", cancel=asyncio.Event())
    assert r.exit_code == 124
    assert (await r.stdout_str()) == ""
    assert (await r.stderr_str()) == "line: timed out after 0.05s\n"


# find and xargs run on once their reader left, since a write kills their
# commands and not them. A reader the deadline stopped did not leave, whether
# it was reading, had stopped or never began.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reader", ["", " | tail -n 1", " | head -n 1", " | sleep 5"]
)
@pytest.mark.parametrize(
    "line",
    [
        "find /data/a -exec sh -c '{}' \\;",
        "printf '/data/a\\0' | find -files0-from - -exec sh -c '{}' \\;",
        "echo a | xargs sh -c '{}'",
    ],
)
async def test_the_line_deadline_stops_what_find_and_xargs_run(line, reader):
    ram = RAMVFS()
    ram.client.store.files["/a"] = b"a\n"
    ws = Workspace(
        {"/data": ram}, mode=MountMode.WRITE, command_limits=_line(0.2)
    )
    r = await ws.shell(line.format("yes; sleep 1; echo > /data/late") + reader)
    assert r.exit_code == 124
    await ws.process_table.drain()
    assert list(ram.client.store.files) == ["/a"]


# A substitution writes to its shell's stderr, so what it said is not lost
# with it.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code,out,err",
    [
        (
            "x=$(echo a >&2; sleep 5)",
            124,
            "",
            "a\nline: timed out after 0.5s\n",
        ),
        (
            "echo $(echo a >&2) $(cat /nope; sleep 5)",
            124,
            "",
            "a\ncat: /nope: No such file or directory\n"
            "line: timed out after 0.5s\n",
        ),
        (
            "{ x=$(echo a >&2; sleep 5); } 2>&1 | cat",
            124,
            "a\n",
            "line: timed out after 0.5s\n",
        ),
        ("x=$(echo a >&2; kill $$)", 143, "", "a\n"),
    ],
)
async def test_a_stopped_line_keeps_what_its_substitution_said(
    line, code, out, err
):
    ws = _ws(line=0.5)
    r = await ws.shell(line)
    assert (r.exit_code, await r.stdout_str(), await r.stderr_str()) == (
        code,
        out,
        err,
    )


@pytest.mark.asyncio
async def test_foreground_timeout_leaves_a_background_job_alone(monkeypatch):
    loop = asyncio.get_running_loop()
    real = loop.time
    elapsed = 0
    monkeypatch.setattr(loop, "time", lambda: real() + elapsed)

    class SpendBudget(Policy):
        def pre_command(self, ctx):
            nonlocal elapsed
            if ctx.command == "true":
                elapsed += 4

    ram = _GatedRAM()
    ram.client.store.files["/gate"] = b"bg-done\n"
    ws = Workspace(
        {"/": ram}, command_limits=_line(6), policies=[SpendBudget()]
    )
    try:
        line = asyncio.create_task(
            ws.shell("true; cat /gate & sleep 30", cancel=asyncio.Event())
        )
        await asyncio.wait_for(ram.reached.wait(), timeout=15)
        # The line is eight seconds old, the job only four.
        elapsed += 4
        assert (await line).exit_code == 124
        ram.opened.set()
        job = await ws.job_table.wait(1, ws.default_session_id)
        assert job.exit_code == 0
        assert (await job.console.snapshot(Channel.STDOUT)) == b"bg-done\n"
    finally:
        ram.opened.set()
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "job",
    ["sleep 5", "seq 1 1000000000 > /dev/null", "{ sleep 5; echo x; }"],
)
async def test_a_job_runs_under_the_line_limit_from_its_own_start(job):
    ws = _ws(line=0.2)
    r = await ws.shell(f"{job} &")
    assert r.exit_code == 0
    await ws.job_table.wait(1, ws.default_session_id)
    done = ws.job_table.get(1, ws.default_session_id)
    assert done.exit_code == 124
    assert (await done.console.snapshot(Channel.STDOUT)) == b""
    assert (
        await done.console.snapshot(Channel.STDERR)
    ) == b"line: timed out after 0.2s\n"
    assert not list(ws.process_table.live())


@pytest.mark.asyncio
async def test_output_cleanup_failure_preserves_job_timeout(
    monkeypatch, caplog
):
    take = AsyncMock(side_effect=OSError(errno.EIO, "spool lost a write"))
    monkeypatch.setattr(PipeRecorder, "take", take)
    ws = _ws(line=0.05)
    with caplog.at_level(logging.DEBUG):
        assert (await ws.shell("sleep 5 > /data/g &")).exit_code == 0
        await ws.job_table.wait(1, ws.default_session_id)
    done = ws.job_table.get(1, ws.default_session_id)
    assert done.exit_code == 124
    assert (await done.console.snapshot(Channel.STDERR)) == (
        b"line: timed out after 0.05s\n"
    )
    take.assert_awaited_once()
    assert "spool lost a write" in caplog.text
    assert not list(ws.process_table.live())


@pytest.mark.asyncio
async def test_a_job_runs_to_its_own_limit_past_the_job_that_started_it():
    ws = _ws(line=0.6)
    await ws.shell(
        "{ sleep 0.4; { sleep 0.4; echo inner > /data/a; } & sleep 2; } &"
    )
    await ws.job_table.wait(1, ws.default_session_id)
    assert ws.job_table.get(1, ws.default_session_id).exit_code == 124
    await asyncio.sleep(0.3)
    r = await ws.shell("cat /data/a")
    assert (await r.stdout_str()) == "inner\n"


@pytest.mark.asyncio
async def test_a_lifted_line_limit_lifts_a_job_s_too():
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits={"@line": Limit(timeout_seconds=0)},
    )
    r = await ws.shell("{ sleep 0.3; echo done; } & wait $!; echo $?")
    assert (await r.stdout_str()) == "done\n0\n"


@pytest.mark.asyncio
async def test_a_job_keeps_its_own_status_inside_the_limit():
    ws = _ws(line=1)
    r = await ws.shell("(exit 3) & wait $!; echo $?")
    assert (await r.stdout_str()) == "3\n"


@pytest.mark.asyncio
async def test_cross_mount_cat_honors_command_default_limit(restore_defaults):
    DEFAULT_COMMAND_LIMITS["cat"] = Limit(max_lines=4)
    a = RAMVFS()
    b = RAMVFS()
    a._store.dirs.add("/")
    b._store.dirs.add("/")
    a._store.files["/x.txt"] = b"a\n" * 20
    b._store.files["/y.txt"] = b"b\n" * 20
    ws = Workspace({"/a/": a, "/b/": b}, mode=MountMode.WRITE)
    r = await ws.shell("cat /a/x.txt /b/y.txt")
    out = await r.stdout_str()
    err = await r.stderr_str()
    assert out.count("\n") == 4
    assert "output truncated" in err


def _find_lines(lines: int | None) -> dict[str, Limit]:
    return {"find": Limit(max_lines=lines)} if lines else {}


@pytest.mark.asyncio
@pytest.mark.parametrize("parent,child", [(None, 2), (2, 9)])
async def test_fan_out_uses_tightest_limit_among_mounts(parent, child):
    top = RAMVFS()
    sub = RAMVFS()
    top._store.dirs.add("/")
    top._store.files["/a.txt"] = b"hi\n"
    sub._store.dirs.add("/")
    sub._store.files["/b.txt"] = b"yo\n"
    ws = Workspace(
        {
            "/p/": (top, MountMode.WRITE, _find_lines(parent)),
            "/p/sub/": (sub, MountMode.WRITE, _find_lines(child)),
        },
        mode=MountMode.WRITE,
    )
    r = await ws.shell("find /p")
    assert r.producer is not None
    resolved = resolve_producer(r.producer, ws._registry.limit_mount)
    assert resolved is not None
    assert resolved.max_lines == 2


@pytest.mark.asyncio
async def test_stderr_redirect_does_not_swallow_timeout_exit():
    ws = _ws(line=0.05)
    r = await ws.shell("sleep 2 2>&1")
    assert r.exit_code == 124
    r = await ws.shell("sleep 2 2>&1 | cat")
    assert r.exit_code == 124


@pytest.mark.asyncio
async def test_a_killed_subshell_stops_its_exit_action():
    ws = _ws()
    reached: list[str] = []

    def kill() -> None:
        for process in ws.job_table.processes.live():
            record = process.record
            if (
                record.command.startswith("(trap")
                and record.parent is not None
            ):
                process.terminate()

    async def started(config, paths, texts, ctx: Context):
        reached.append("started")
        # Due before the sleep's end, so it comes first on a slow machine too.
        asyncio.get_running_loop().call_later(0.01, kill)
        return None, IOResult()

    async def ended(config, paths, texts, ctx: Context):
        reached.append("reached")
        return None, IOResult()

    for name, fn in (("started", started), ("reached", ended)):
        ws.register_cli(
            name,
            CLI(
                spec=CommandSpec(name=name),
                handlers={"": CLIHandler(fn=fn)},
            ),
        )
    line = '(trap "started; sleep 0.3; reached" EXIT; true); echo after'
    io = await ws.shell(line)
    assert await io.stdout_str() == "after\n"
    await asyncio.sleep(0.6)
    assert reached == ["started"]


@pytest.mark.asyncio
async def test_truncation_keeps_lazy_exit_zero_on_match():
    ws = _ws({"grep": Limit(max_lines=2)})
    await ws.shell("printf 'a\\na\\na\\na\\n' > /data/f.txt")
    r = await ws.shell("grep a /data/f.txt")
    assert r.exit_code == 0
    assert (await r.stdout_str()) == "a\na\n"


@pytest.mark.asyncio
async def test_timeout_preserves_partial_records_and_logs(caplog):
    # The budget starts before the line's passes: one they cannot spend on a
    # loaded runner, so the cat runs before the deadline.
    ws = _ws(line=1.0)
    await ws.shell("echo hello > /data/f.txt")
    before = len(ws._files.records)
    with caplog.at_level(logging.DEBUG, logger="mirage.workspace.workspace"):
        r = await ws.shell("cat /data/f.txt; sleep 5")
    assert r.exit_code == 124
    assert len(ws._files.records) > before
    assert any("timed out" in m for m in caplog.messages)


@pytest.mark.asyncio
async def test_cross_mount_cat_aggregates_tightest_limit():
    a = RAMVFS()
    b = RAMVFS()
    a._store.dirs.add("/")
    b._store.dirs.add("/")
    a._store.files["/x.txt"] = b"1\n2\n3\n"
    b._store.files["/y.txt"] = b"4\n5\n6\n"
    ws = Workspace(
        {
            "/a/": (
                a,
                MountMode.WRITE,
                {"cat": Limit(max_lines=100, on_exceed=OnExceed.TRUNCATE)},
            ),
            "/b/": (
                b,
                MountMode.WRITE,
                {"cat": Limit(max_lines=1, on_exceed=OnExceed.ERROR)},
            ),
        },
        mode=MountMode.WRITE,
    )
    r = await ws.shell("cat /a/x.txt /b/y.txt")
    resolved = resolve_producer(r.producer, ws._registry.limit_mount)
    assert resolved.max_lines == 1
    assert resolved.on_exceed is OnExceed.ERROR


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "target"),
    [
        ("cp", "-t /dst/out"),
        ("mv", "-t/dst/out"),
        ("cp", "--target-directory=/src/link"),
        ("mv", "-t /src/link"),
    ],
)
async def test_cross_mount_target_directory_limits_output(command, target):
    limit = Limit(max_lines=1, on_exceed=OnExceed.ERROR)
    ws = Workspace(
        {
            "/src": RAMVFS(),
            "/dst": (RAMVFS(), MountMode.WRITE, {command: limit}),
        },
        mode=MountMode.WRITE,
    )
    try:
        await ws.shell(
            "echo a > /src/a; echo b > /src/b; mkdir /dst/out; "
            "ln -s /dst/out /src/link"
        )
        result = await ws.shell(f"{command} -v {target} /src/a /src/b")
        assert result.exit_code == 1
        assert await result.stdout_str() == ""
        assert (await result.stderr_str()).startswith(
            f"{command}: output truncated"
        )
        copied = await ws.shell("cat /dst/out/a /dst/out/b")
        assert await copied.stdout_str() == "a\nb\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_line_deadline_cuts_a_local_python3():
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[LocalRuntime()],
        command_limits=_line(0.2),
    )
    r = await ws.shell('python3 -c "import time; time.sleep(5)"')
    assert r.exit_code == 124
    assert "line: timed out after 0.2s" in (await r.stderr_str())
    await ws.close()


@pytest.mark.asyncio
async def test_python3_timeout_reclaims_monty_interpreter():
    ram = RAMVFS()
    ram._store.files["/spin.py"] = b"n = 0\nwhile True:\n    n = n + 1\n"
    ws = Workspace(
        {"/data": ram},
        mode=MountMode.EXEC,
        command_limits=_line(0.2),
        machines=[MontyRuntime()],
    )
    start = time.monotonic()
    r = await ws.shell("python3 /data/spin.py")
    assert r.exit_code == 124
    assert "line: timed out after 0.2s" in (await r.stderr_str())
    # Cancellation halts the interpreter: the answer comes at the
    # deadline and the run does not linger as a burning thread (a leak
    # would hang pytest at loop shutdown).
    assert time.monotonic() - start < 5
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "wc /big",
        "grep -c line /big",
        "cat /big | wc",
        "cat -s /blank",
        "head -n -1000000 /blank",
        "uniq /blank",
        "tail -n 1 /blank /blank /blank /blank /blank",
    ],
)
async def test_large_ram_command_honors_caller_cancel(command, monkeypatch):
    ram = RAMVFS()
    ram.client.store.files["/big"] = b"line\n" * 2_000_000
    ram.client.store.files["/blank"] = b"\n" * 10_000_000
    cancel = asyncio.Event()
    loop = asyncio.get_running_loop()
    consumed = 0
    available = 0
    progress: list[tuple[int, int]] = []
    now = loop.time()
    timer: asyncio.Handle | None = None
    original_read = ram.read

    def clock() -> float:
        nonlocal now
        if timer is not None:
            now += 0.02
        return now

    def stop() -> None:
        progress.append((consumed, available))
        cancel.set()

    class ScannedBytes(bytes):
        def __getitem__(self, key):
            nonlocal timer, consumed
            value = super().__getitem__(key)
            if isinstance(key, slice):
                consumed += len(value)
                if timer is None:
                    timer = loop.call_soon(stop)
            return value

    async def read(path, offset=0, size=None):
        nonlocal timer, consumed, available
        source = await original_read(path, offset, size)
        assert isinstance(source, bytes)
        available += len(source)
        if command.startswith("head "):
            # One producer blob; track the slices passed to the selector.
            yield ScannedBytes(source)
            return
        yield source[:CHUNK_SIZE]
        consumed += CHUNK_SIZE
        if timer is None:
            timer = loop.call_soon(stop)
        yield source[CHUNK_SIZE:]
        consumed += len(source) - CHUNK_SIZE

    with monkeypatch.context() as patch:
        patch.setattr(ram, "read", read)
        ws = Workspace({"/": ram})
        try:
            patch.setattr(loop, "time", clock)
            # Keep the remaining RAM input ready, and let elapsed budget
            # time offer the abort callback a real loop turn.
            with pytest.raises(MirageAbortError):
                await ws.shell(command, cancel=cancel)
            assert timer is not None
            assert progress
            if command.startswith("tail "):
                # A suffix read fits in the first bounded window; the
                # cancellation must land before another operand is read.
                assert progress[0] == (CHUNK_SIZE, CHUNK_SIZE)
            else:
                assert 0 < progress[0][0] < progress[0][1]
        finally:
            if timer is not None:
                timer.cancel()
            patch.undo()
            await ws.close()


_UNCAPPED = {"@all": Limit(walk_limit=-1)}


def _wide_ram() -> RAMVFS:
    ram = RAMVFS()
    store = ram.client.store
    store.files["/big"] = b"line\n" * 20_000
    store.dirs.add("/wide")
    for d in range(100):
        store.dirs.add(f"/wide/d{d}")
        for f in range(200):
            store.files[f"/wide/d{d}/f{f}"] = b"x\n"
    return ram


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        "find /wide -name nothing",
        "ls -lR /wide",
        "du -a /wide",
        "tree /wide",
        "grep -r nothing /wide",
        "rg nothing /wide",
        "cp -r /wide /copy",
        "chmod -R 700 /wide",
        "tar -cf /wide.tar /wide",
        "zip -qr /wide.zip /wide",
    ],
)
async def test_ram_walk_honors_caller_cancel(command):
    # A walk the index answers awaits coroutines that never suspend; the
    # dispatcher's task budget and the tree walk's budget let the cancel
    # land.

    ws = Workspace(
        {"/": (_wide_ram(), MountMode.WRITE, _UNCAPPED)}, mode=MountMode.WRITE
    )
    cancel = asyncio.Event()
    loop = asyncio.get_running_loop()
    timer = loop.call_later(0.005, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell(command, cancel=cancel)
    finally:
        timer.cancel()
        await ws.close()


@pytest.mark.asyncio
async def test_every_program_settles_soon_after_a_cancel():
    # Every program the shell resolves, given a big file and a wide
    # directory, ends on its own or within a few seconds of the caller's
    # cancel, with room for a loaded runner. Each runs in a subshell, so
    # a `cd`, `set` or `exec` leaves the next one's shell as it was.

    ws = Workspace({"/": (_wide_ram(), MountMode.READ, _UNCAPPED)})
    loop = asyncio.get_running_loop()
    late: list[str] = []
    for name in programs(ws._call_session(), ws._registry):
        for operand in ("/big", "/wide"):
            cancel = asyncio.Event()
            fired: list[float] = []

            def stop() -> None:
                fired.append(loop.time())
                cancel.set()

            timer = loop.call_later(0.005, stop)
            try:
                await asyncio.wait_for(
                    ws.shell(f"( {name} {operand} )", cancel=cancel), 5
                )
            except MirageAbortError:
                pass
            except TimeoutError:
                late.append(f"{name} {operand}: still running after 5s")
                continue
            finally:
                timer.cancel()
            if fired and loop.time() - fired[0] > 3:
                late.append(
                    f"{name} {operand}: {loop.time() - fired[0]:.2f}s late"
                )
    await ws.close()
    assert late == []


class _AbortedRAM(RAMVFS):
    """A RAM VFS whose first unlink has its line aborted while it is in
    flight."""

    abort: Callable[[], Awaitable[None]] | None = None

    async def unlink(self, path: PathSpec) -> None:
        abort, self.abort = self.abort, None
        if abort is not None:
            await abort()
        await super().unlink(path)


@pytest.mark.asyncio
@pytest.mark.parametrize("way", ["cancel", "stop"])
async def test_an_aborted_line_starts_no_further_op(way):
    # A RAM op never waits, and the cancel that ends an aborted line's
    # task is turns of the loop away, so `rm` would reach its last operand
    # before it lands. The dispatcher refuses the op after the abort, as
    # TypeScript's guardDispatch does; the one in flight settles.

    ram = _AbortedRAM()
    names = [f"/f{n}" for n in range(8)]
    ram.client.store.files.update(dict.fromkeys(names, b"x"))
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)
    cancel = asyncio.Event()

    async def by_cancel() -> None:
        cancel.set()

    async def by_stop() -> None:
        await ws.cancel()

    ram.abort = by_cancel if way == "cancel" else by_stop
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell(f"rm {' '.join(names)}", cancel=cancel)
        assert sorted(ram.client.store.files) == names[1:]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_line_with_no_event_of_its_caller_answers_the_stop():
    # A line run straight to a sink takes no event from its caller, and
    # the ops of its commands answer the workspace's stop all the same.

    ram = _AbortedRAM()
    names = [f"/f{n}" for n in range(8)]
    ram.client.store.files.update(dict.fromkeys(names, b"x"))
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)

    async def by_stop() -> None:
        await ws.cancel()

    ram.abort = by_stop
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell(f"rm {' '.join(names)}", sink=JobConsole())
        assert sorted(ram.client.store.files) == names[1:]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("way", ["cancel", "stop"])
@pytest.mark.parametrize(
    "line",
    [
        "{{ echo one; rm {names}; echo two; }} > /out",
        "eval '{{ echo one; rm {names}; echo two; }} > /out'",
        "f() {{ echo one; rm {names}; echo two; }}; f > /out",
        "eval 'exec 3> /out; {{ echo one; rm {names}; echo two; }} >&3'",
    ],
)
async def test_an_aborted_line_keeps_what_it_wrote_to_a_file(way, line):
    # The op the dispatcher refuses ends its command with the abort, which
    # a redirect takes as it takes a cancel: what was written into its
    # file stays there, as a killed program's writes do, and nothing after
    # the command runs. The file's own write answers no abort, whichever
    # command's bytes started it: in a line a command runs (`eval`) and in
    # a function's body it runs as that command. Nor does the landing of
    # what a copied descriptor still held.

    ram = _AbortedRAM()
    names = [f"/f{n}" for n in range(8)]
    ram.client.store.files.update(dict.fromkeys(names, b"x"))
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)
    cancel = asyncio.Event()

    async def by_cancel() -> None:
        cancel.set()

    async def by_stop() -> None:
        await ws.cancel()

    ram.abort = by_cancel if way == "cancel" else by_stop
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell(line.format(names=" ".join(names)), cancel=cancel)
        files = ram.client.store.files
        assert files["/out"] == b"one\n"
        assert sorted(set(files) - {"/out"}) == names[1:]
    finally:
        await ws.close()


async def _sweep(
    names: list[str], config, paths, texts, ctx: Context
) -> tuple[None, IOResult]:
    for name in names:
        await ctx.vfs.unlink(PathSpec.from_str_path(name))
    return None, IOResult()


@pytest.mark.asyncio
@pytest.mark.parametrize("way", ["cancel", "stop"])
@pytest.mark.parametrize("command", ["rm {names}", "sweep"])
async def test_an_aborted_command_is_no_failed_command(way, command):
    # The abort is the line's outcome, not the command's failure: worded
    # as one (`rm: execute aborted`, status 1), the command handed the
    # line on to its `||` branch, which ran under the workspace's stop
    # until the cancel landed. A mount's command and a CLI's leaf both
    # pass the abort on.

    ram = _AbortedRAM()
    names = [f"/f{n}" for n in range(8)]
    ram.client.store.files.update(dict.fromkeys(names, b"x"))
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)
    ws.register_cli(
        "sweep",
        CLI(
            spec=CommandSpec(name="sweep"),
            handlers={"": CLIHandler(fn=partial(_sweep, names))},
        ),
    )
    cancel = asyncio.Event()

    async def by_cancel() -> None:
        cancel.set()

    async def by_stop() -> None:
        await ws.cancel()

    ram.abort = by_cancel if way == "cancel" else by_stop
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell(
                f"{command.format(names=' '.join(names))}"
                " || echo failed > /flag",
                cancel=cancel,
            )
        assert sorted(ram.client.store.files) == names[1:]
    finally:
        await ws.close()


class _GatedRAM(RAMVFS):
    """A RAM VFS that holds whoever asks for ``/gate`` until it is
    opened."""

    def __init__(self) -> None:
        super().__init__()
        self.reached = asyncio.Event()
        self.opened = asyncio.Event()

    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual == "/gate":
            self.reached.set()
            await self.opened.wait()
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize("way", ["cancel", "stop"])
@pytest.mark.parametrize(
    "line",
    [
        "{ cat /gate; rm /f1 /f2; } & sleep 30",
        "eval '{ cat /gate; rm /f1 /f2; } &'; sleep 30",
    ],
)
async def test_a_job_goes_on_after_its_line_was_aborted(way, line):
    # A job is not the caller's to abort, as bash leaves a background job
    # alone on SIGINT: no event of the line it outlives refuses its ops,
    # the caller's cancel or the workspace's stop, whether the shell
    # forked it or a command the line ran did.

    ram = _GatedRAM()
    ram.client.store.files.update(
        dict.fromkeys(["/f1", "/f2", "/f3", "/gate"], b"x")
    )
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)
    cancel = asyncio.Event()

    async def abort_once_the_job_waits() -> None:
        await ram.reached.wait()
        if way == "cancel":
            cancel.set()
        else:
            await ws.cancel()

    aborting = asyncio.create_task(abort_once_the_job_waits())
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell(line, cancel=cancel)
        ram.opened.set()
        assert (await ws.shell("wait")).exit_code == 0
        assert sorted(ram.client.store.files) == ["/f3", "/gate"]
    finally:
        aborting.cancel()
        await ws.close()


@pytest.mark.asyncio
async def test_keeps_already_produced_redirect_output_after_killing_job():
    sleeping = asyncio.Event()

    class ReadyPolicy(Policy):
        def pre_command(self, ctx):
            if ctx.command == "sleep":
                sleeping.set()

    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.WRITE, policies=[ReadyPolicy()]
    )
    try:
        assert (
            await ws.shell("(echo one; sleep 60) > /data/out &")
        ).exit_code == 0
        await sleeping.wait()
        result = await ws.shell("kill %1; wait %1; cat /data/out")
        assert result.exit_code == 0
        assert result.stdout == b"one\n"
        assert not result.stderr
    finally:
        await ws.close()
