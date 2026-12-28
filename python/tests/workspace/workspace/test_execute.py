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
import logging
import threading
from collections.abc import AsyncIterator
from typing import Any
from unittest.mock import patch

import pytest

from mirage import Limit, MountMode, Workspace
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import command
from mirage.commands.spec import CommandSpec
from mirage.context.session_context import current_process_id
from mirage.execution.line.handle import LineHandle
from mirage.execution.process.types import SpawnRequest
from mirage.execution.types import LineId
from mirage.io.types import IOResult
from mirage.observe.store import RAMObserverStore
from mirage.policy import (
    Action,
    Ask,
    CommandContext,
    Deny,
    ExecuteResultContext,
    Policy,
)
from mirage.policy.match import Outcome
from mirage.shell.console import Channel
from mirage.utils.abort import ABORT_JOIN_SECONDS, MirageAbortError
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.record.types import RecordFields
from mirage.workspace.workspace.execute import _run_apart
from tests.fixtures.apply_marks import caching_ram_workspace, capture_marks


@pytest.mark.asyncio
async def test_unexpected_execution_failure_logs_traceback_and_keeps_shell_result(
    caplog,
):
    error = TypeError("broken routing invariant")

    def policy(ctx):
        raise error

    ws = Workspace({"/ram": RAMVFS()}, route_policy=policy)
    try:
        with caplog.at_level(
            logging.DEBUG, logger="mirage.workspace.workspace.failure"
        ):
            result = await ws.shell("echo ok")
        assert result.exit_code == 1
        assert await result.stderr_str() == "broken routing invariant\n"
        assert await result.stdout_str() == ""
        records = [
            r for r in caplog.records if r.exc_info and r.exc_info[1] is error
        ]
        assert records and records[0].exc_info[2] is not None
        assert ws.get_session(ws.default_session_id).last_exit_code == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_execution_identity_links_pipeline_threaded_cli_and_observation():
    ws = _make_ws()
    seen = []

    def probe(config, paths, texts, ctx):
        seen.append(current_process_id())
        return b"tracked\n", IOResult()

    ws.register_cli(
        "probe",
        CLI(
            spec=CommandSpec(name="probe"), handlers={"": CLIHandler(fn=probe)}
        ),
    )
    try:
        result = await ws.shell(
            "probe | cat > /ram/tracked; cat /ram/tracked",
            line_handle=LineHandle(LineId("line-request"), "default", "probe"),
        )
        assert await result.stdout_str() == "tracked\n"
        assert seen[0] is not None and seen[0] != "line-request"
        events = await ws.observer.events()
        assert (events[0]["type"], events[0]["id"]) == (
            "command",
            "line-request",
        )
        assert [event["type"] for event in events[1:]].count("vfs") > 0
        assert all(event["parent"] == "line-request" for event in events[1:])
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_sync_cli_does_not_block_other_sessions_or_escape_cancellation():
    ws = _make_ws()
    ws.create_session("other")
    loop = asyncio.get_running_loop()
    entered, release = asyncio.Event(), threading.Event()
    finished = []

    def blocking(config, paths, texts, ctx):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(2)
        finished.append(True)
        return b"done", IOResult()

    ws.register_cli(
        "blocking",
        CLI(
            spec=CommandSpec(name="blocking"),
            handlers={"": CLIHandler(fn=blocking)},
        ),
    )
    task = asyncio.create_task(ws.shell("blocking"))
    try:
        await asyncio.wait_for(entered.wait(), 1)
        assert not finished
        result = await asyncio.wait_for(
            ws.shell("echo responsive", session_id="other"), 1
        )
        assert await result.stdout_str() == "responsive\n"
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert finished == [True]
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await ws.close()


class _StalledSessionStore(RAMNamespaceStore):
    async def load(self) -> dict[str, RecordFields]:
        await asyncio.Event().wait()
        return {}


class _StallableSessionStore(RAMNamespaceStore):
    def __init__(self) -> None:
        super().__init__()
        self.stall: str | None = None
        self.stalled = asyncio.Event()

    async def cas_set(self, session_id, fields, expected_generation):
        if session_id == self.stall:
            self.stalled.set()
            await asyncio.Event().wait()
        return await super().cas_set(session_id, fields, expected_generation)


class _StalledObserverStore(RAMObserverStore):
    async def append(self, path, data) -> None:
        await asyncio.Event().wait()


def _register(ws: Workspace, prefix: str, fn) -> None:
    mount = ws._registry.mount_for(prefix)
    for registered in fn._registered_commands:
        mount.register(registered)


def _make_ws() -> Workspace:
    vfs = RAMVFS()
    store = vfs._store
    store.dirs.add("/")
    store.dirs.add("/subdir")
    store.dirs.add("/other")
    return Workspace({"/ram/": vfs}, mode=MountMode.WRITE)


def _two_mounts() -> Workspace:
    a = RAMVFS()
    a._store.dirs.add("/")
    b = RAMVFS()
    b._store.dirs.add("/")
    b._store.files["/y.txt"] = b"secret\n"
    return Workspace(
        {"/a": (a, MountMode.WRITE), "/b": (b, MountMode.WRITE)},
        mode=MountMode.WRITE,
    )


# A nested eval ($(), eval, source, xargs) re-enters execute and must
# continue in the LIVE session the outer line runs in. An id cannot say
# that: it names a registered session, never the ephemeral per-call
# fork, so these pin the fork cases that only the ambient session
# context can answer.


@pytest.mark.asyncio
async def test_cmdsub_reads_the_per_call_forks_cwd():
    ws = _make_ws()
    r = await ws.shell("echo $(pwd)", cwd="/ram/subdir")
    assert (await r.stdout_str()).strip() == "/ram/subdir"


@pytest.mark.asyncio
async def test_eval_moves_the_fork_not_the_default_session():
    ws = _make_ws()
    before = ws.get_session(ws.default_session_id).cwd
    r = await ws.shell("eval 'cd /ram/other'; pwd", cwd="/ram/subdir")
    assert (await r.stdout_str()).strip() == "/ram/other"
    assert ws.get_session(ws.default_session_id).cwd == before


@pytest.mark.asyncio
async def test_cmdsub_cd_stays_in_the_fork():
    ws = _make_ws()
    before = ws.get_session(ws.default_session_id).cwd
    await ws.shell("echo $(cd /ram/other)", env={"FOO": "bar"})
    assert ws.get_session(ws.default_session_id).cwd == before


@pytest.mark.asyncio
async def test_cmdsub_reads_the_named_sessions_cwd():
    ws = _make_ws()
    ws.create_session("agent")
    await ws.shell("cd /ram/subdir", session_id="agent")
    r = await ws.shell("echo $(pwd)", session_id="agent")
    assert (await r.stdout_str()).strip() == "/ram/subdir"


@pytest.mark.asyncio
async def test_cmdsub_keeps_the_named_sessions_hides():
    # A nested eval runs under the same session, so what the profile hides
    # is as absent inside `$()` as outside it.
    ws = _two_mounts()
    ws.create_session("agent", profile={"paths": {"hide": ["/b"]}})
    r = await ws.shell("echo $(cat /b/y.txt)", session_id="agent")
    assert "secret" not in (await r.stdout_str())


@pytest.mark.asyncio
async def test_cmdsub_cd_is_isolated_from_the_live_session():
    ws = _make_ws()
    before = ws.get_session(ws.default_session_id).cwd
    io = await ws.shell("echo $(cd /ram/subdir; pwd)")
    assert await io.stdout_str() == "/ram/subdir\n"
    assert ws.get_session(ws.default_session_id).cwd == before


# A background job forks the session, so it is the one mid-line point
# where the ambient session must be rebound: without that, a nested
# eval inside `... &` resolves the OUTER live session (the fork keeps
# its parent's id) and escapes the job's isolation.


@pytest.mark.asyncio
async def test_bg_job_cmdsub_reads_the_jobs_fork():
    ws = _make_ws()
    r = await ws.shell("cd /ram/other && echo $(pwd) & wait %1")
    assert (await r.stdout_str()).strip() == "/ram/other"


@pytest.mark.asyncio
async def test_bg_job_cmdsub_cd_stays_in_the_jobs_fork():
    ws = _make_ws()
    before = ws.get_session(ws.default_session_id).cwd
    await ws.shell("echo $(cd /ram/other) & wait %1")
    assert ws.get_session(ws.default_session_id).cwd == before


# $() must run its whole body: bash substitutes the output of the full
# statement list, not of the first simple command it contains.


@pytest.mark.asyncio
async def test_cmdsub_runs_every_statement():
    ws = _make_ws()
    r = await ws.shell("echo $(echo a; echo b)")
    assert (await r.stdout_str()).strip() == "a b"


@pytest.mark.asyncio
async def test_cmdsub_runs_control_flow():
    ws = _make_ws()
    r = await ws.shell("echo $(if true; then echo yes; fi)")
    assert (await r.stdout_str()).strip() == "yes"


@pytest.mark.asyncio
async def test_cmdsub_runs_assignments():
    ws = _make_ws()
    r = await ws.shell("echo $(X=5; echo $X)")
    assert (await r.stdout_str()).strip() == "5"


@pytest.mark.asyncio
async def test_cmdsub_runs_declarations():
    ws = _make_ws()
    r = await ws.shell("echo $(export Y=7; echo $Y)")
    assert (await r.stdout_str()).strip() == "7"


# The ambient session belongs to the workspace that published it. A
# callback fired mid-line reaching a SECOND workspace must not adopt
# it: that workspace's own session owns its cwd, env and mount grants,
# and an unrestricted session must never stand in for a restricted one.


@pytest.mark.asyncio
async def test_another_workspace_resolves_its_own_session():
    ws_a = _make_ws()
    ws_b = _two_mounts()
    seen: list[str] = []

    @command("crossprobe", vfs="ram", spec=CommandSpec())
    async def crossprobe(client, paths, texts, opts):
        result = await ws_b.shell("pwd")
        seen.append((await result.stdout_str()).strip())
        return b"", IOResult()

    _register(ws_a, "/ram/", crossprobe)
    await ws_a.shell("crossprobe", cwd="/ram/subdir")
    assert seen == ["/"]


@pytest.mark.asyncio
async def test_policy_reads_the_ambient_sessions_cwd():
    # The policy decides about the line the session actually runs, so
    # it reads the resolved session's cwd, not the registered
    # session's: a re-entrant line runs in the live ambient fork.
    seen: list[str] = []

    def policy(ctx):
        seen.append(ctx.session.cwd())
        return None

    vfs = RAMVFS()
    store = vfs._store
    store.dirs.add("/")
    store.dirs.add("/subdir")
    ws = Workspace({"/ram/": vfs}, mode=MountMode.WRITE, route_policy=policy)

    @command("policyprobe", vfs="ram", spec=CommandSpec())
    async def policyprobe(client, paths, texts, opts):
        await ws.shell("pwd")
        return b"", IOResult()

    _register(ws, "/ram/", policyprobe)
    await ws.shell("policyprobe", cwd="/ram/subdir")
    assert seen == ["/ram/subdir", "/ram/subdir"]


class _DenySecret(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if ctx.command == "echo" and "secret" in ctx.argv:
            return Deny(reason="secrets stay put")
        return None


def _policed_ws() -> Workspace:
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    return Workspace(
        {"/ram/": vfs}, mode=MountMode.WRITE, policies=[_DenySecret()]
    )


# A nested line ($(), eval, `command NAME`) re-enters execute; the
# refusal it earns has to reach the outer line's result, or the line
# says `Permission denied` beside no record.
@pytest.mark.asyncio
async def test_command_name_keeps_the_record_the_inner_line_earned():
    ws = _policed_ws()
    io = await ws.shell('V=secret; command echo "$V"')
    assert io.exit_code == 126
    assert io.stderr == b"echo: Permission denied\n"
    assert io.decision is not None
    assert io.decision.reason == "secrets stay put"


@pytest.mark.asyncio
async def test_eval_keeps_the_record_the_inner_line_earned():
    ws = _policed_ws()
    io = await ws.shell('V=secret; eval "echo $V"')
    assert io.exit_code == 126
    assert io.decision is not None
    assert io.decision.reason == "secrets stay put"


# A substitution keeps only the inner stdout, so its record has to
# reach the line through the entry point every nested line re-enters by.
@pytest.mark.asyncio
async def test_a_substitution_keeps_the_record_the_inner_line_earned():
    ws = _policed_ws()
    io = await ws.shell('V=secret; X=$(echo "$V")')
    assert io.exit_code == 126
    assert io.decision is not None
    assert io.decision.reason == "secrets stay put"


@pytest.mark.asyncio
async def test_an_unrefused_outer_command_still_reports_the_inner_record():
    ws = _policed_ws()
    io = await ws.shell('V=secret; echo "[$(echo "$V")]"')
    assert io.exit_code == 0
    assert io.stdout == b"[]\n"
    assert io.decision is not None
    assert io.decision.reason == "secrets stay put"


# `!` negates the status, so a refused command reads as success (bash
# does the same for a command it may not run); the record of what was
# refused still has to ride the result.
@pytest.mark.asyncio
async def test_a_negated_command_keeps_its_refusal():
    ws = _policed_ws()
    io = await ws.shell('V=secret; ! echo "$V"')
    assert io.exit_code == 0
    assert io.stderr == b"echo: Permission denied\n"
    assert io.decision is not None
    assert io.decision.reason == "secrets stay put"


@pytest.mark.asyncio
async def test_a_negated_pipeline_keeps_its_refusal():
    ws = _policed_ws()
    io = await ws.shell('V=secret; ! true | echo "$V"')
    assert io.exit_code == 0
    assert io.decision is not None
    assert io.decision.reason == "secrets stay put"


@pytest.mark.asyncio
async def test_cancel_releases_a_line_stalled_before_it_runs():
    # The session store never answers its load, so the line is stuck
    # before its first gate; the caller's event still has to release it.
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        session_store=_StalledSessionStore(),
    )
    cancel = asyncio.Event()
    timer = asyncio.get_running_loop().call_later(0.05, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell("echo hi", cancel=cancel)
    finally:
        timer.cancel()


@pytest.mark.asyncio
async def test_abort_during_preflight_is_not_recorded():
    # A line is recorded once it has been parsed; one that never got past
    # the loading of workspace state leaves no history entry, as in
    # TypeScript.
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        session_store=_StalledSessionStore(),
    )
    cancel = asyncio.Event()
    timer = asyncio.get_running_loop().call_later(0.05, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell("echo hi", cancel=cancel)
    finally:
        timer.cancel()
    assert await ws.observer.command_events() == []


@pytest.mark.asyncio
async def test_abort_on_the_flush_restores_status():
    # The line stamped its status and then its flush never settles: the
    # caller gets the abort, `$?` is what the line found, and the next
    # line flushes normally because the cancelled write kept the
    # generation the store knows.
    store = _StallableSessionStore()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, session_store=store)
    await ws.shell("false")
    session = ws._session_mgr.get(ws._session_mgr.default_id)
    store.stall = session.session_id
    cancel = asyncio.Event()
    timer = asyncio.get_running_loop().call_later(0.05, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell("export MARK=1", cancel=cancel)
    finally:
        timer.cancel()
    assert session.last_exit_code == 1
    store.stall = None
    r = await ws.shell("echo next")
    assert r.exit_code == 0


@pytest.mark.asyncio
async def test_a_line_saves_its_session_once_at_its_end():
    store = RAMNamespaceStore()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, session_store=store)
    await ws.shell("x=0")
    with patch.object(store, "cas_set", wraps=store.cas_set) as cas_set:
        await ws.shell("for i in 1 2 3; do x=$(echo $i); eval 'y=$x'; done")
    assert [c.args[1]["env"]["y"] for c in cas_set.call_args_list] == ["3"]
    await ws.close()


@pytest.mark.asyncio
async def test_a_line_that_outlives_its_caller_saves_its_session():
    store = RAMNamespaceStore()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, session_store=store)
    gate = asyncio.Event()
    later: list[asyncio.Task[IOResult]] = []

    async def late() -> IOResult:
        await gate.wait()
        return await ws.shell("X=late", record=False)

    async def spawn(config, paths, texts, ctx):
        later.append(asyncio.create_task(late()))
        return None, IOResult()

    ws.register_cli(
        "spawn",
        CLI(
            spec=CommandSpec(name="spawn"), handlers={"": CLIHandler(fn=spawn)}
        ),
    )
    await ws.shell("spawn")
    gate.set()
    await later[0]
    saved = (await store.load())[ws._session_mgr.default_id]
    assert saved["env"]["X"] == "late"
    await ws.close()


@pytest.mark.asyncio
async def test_a_task_a_substitution_left_runs_in_a_subshell():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    gate = asyncio.Event()
    later: list[asyncio.Task[IOResult]] = []

    async def late() -> IOResult:
        await gate.wait()
        line = 'echo "v=$V"; J=joined; echo "j=$J"; echo late & wait'
        return await ws.shell(line, record=False)

    async def spawn(config, paths, texts, ctx):
        later.append(asyncio.create_task(late()))
        return None, IOResult()

    async def await_late(config, paths, texts, ctx):
        gate.set()
        return (await later[0]).stdout, IOResult()

    for name, fn in (("spawn", spawn), ("await_late", await_late)):
        ws.register_cli(
            name,
            CLI(spec=CommandSpec(name=name), handlers={"": CLIHandler(fn=fn)}),
        )
    ws.create_session("s")
    await ws.shell("V=outer", session_id="s")
    line = 'echo $(spawn); await_late; echo "J=$J"'
    io = await asyncio.wait_for(ws.shell(line, session_id="s"), 5)
    assert io.stdout == b"\nv=outer\nj=joined\nlate\nJ=\n"
    await ws.close()


@pytest.mark.asyncio
async def test_a_subshell_task_leaves_the_session_jobs_output_alone():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    gate, hold = asyncio.Event(), asyncio.Event()
    later: list[asyncio.Task[IOResult]] = []

    async def late() -> IOResult:
        await gate.wait()
        return await ws.shell("release; sleep 0.2; echo cb", record=False)

    async def spawn(config, paths, texts, ctx):
        later.append(asyncio.create_task(late()))
        return None, IOResult()

    async def held(config, paths, texts, ctx):
        await hold.wait()
        return None, IOResult()

    async def release(config, paths, texts, ctx):
        hold.set()
        return None, IOResult()

    for name, fn in (("spawn", spawn), ("held", held), ("release", release)):
        ws.register_cli(
            name,
            CLI(spec=CommandSpec(name=name), handlers={"": CLIHandler(fn=fn)}),
        )
    await ws.shell("{ held; echo job; } &")
    await ws.shell("echo $(spawn)")
    gate.set()
    assert (await later[0]).stdout == b"cb\n"
    assert (await ws.shell("echo next")).stdout == b"job\nnext\n"
    await ws.close()


@pytest.mark.asyncio
async def test_abort_on_the_history_record_restores_status():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.WRITE, observe=_StalledObserverStore()
    )
    session = ws._session_mgr.get(ws._session_mgr.default_id)
    session.last_exit_code = 7
    cancel = asyncio.Event()
    timer = asyncio.get_running_loop().call_later(0.05, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell("echo hi", cancel=cancel)
    finally:
        timer.cancel()
    assert session.last_exit_code == 7


@pytest.mark.asyncio
async def test_abort_of_a_running_line_is_not_held_by_a_dead_history_store():
    # The cancel lands on the body (`sleep`), and the line's finally then
    # records into a store that never answers. The caller is released
    # after the grace all the same, with the abort and `$?` restored.
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.WRITE, observe=_StalledObserverStore()
    )
    session = ws._session_mgr.get(ws._session_mgr.default_id)
    session.last_exit_code = 7
    cancel = asyncio.Event()
    timer = asyncio.get_running_loop().call_later(0.05, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await asyncio.wait_for(ws.shell("sleep 5", cancel=cancel), 2)
    finally:
        timer.cancel()
    assert session.last_exit_code == 7


@pytest.mark.asyncio
async def test_a_wait_for_timeout_is_not_held_by_a_dead_history_store():
    # The event is never set: the caller is cancelled from outside, by a
    # wait_for. The line still gets both cancels and the grace between
    # them, so the dead store does not hold the caller, and `$?` is what
    # the line found rather than what it stamped.
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.WRITE, observe=_StalledObserverStore()
    )
    session = ws._session_mgr.get(ws._session_mgr.default_id)
    session.last_exit_code = 7
    started = asyncio.get_running_loop().time()
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(
            ws.shell("false; echo hi", cancel=asyncio.Event()), 0.05
        )
    elapsed = asyncio.get_running_loop().time() - started
    assert elapsed < ABORT_JOIN_SECONDS + 1
    assert session.last_exit_code == 7


@pytest.mark.asyncio
async def test_abort_of_a_running_line_is_not_held_by_a_dead_session_store():
    store = _StallableSessionStore()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, session_store=store)
    await ws.shell("false")
    session = ws._session_mgr.get(ws._session_mgr.default_id)
    store.stall = session.session_id
    cancel = asyncio.Event()
    timer = asyncio.get_running_loop().call_later(0.05, cancel.set)
    try:
        with pytest.raises(MirageAbortError):
            await asyncio.wait_for(
                ws.shell("export MARK=1; sleep 5", cancel=cancel), 2
            )
    finally:
        timer.cancel()
    assert session.last_exit_code == 1


# One session is one shell: two top-level lines on it run one at a
# time, so a loop never reads the variable another line's loop set
# (#1144). A nested line is the same shell continuing and runs inline.
_LOOP_A = 'for f in A1 A2 A3; do sleep 0.01; echo "A:$f"; done'
_LOOP_B = 'for f in B1 B2 B3; do sleep 0.01; echo "B:$f"; done'


@pytest.mark.asyncio
async def test_two_loops_on_the_default_session_keep_their_own_values():
    ws = _make_ws()
    try:
        a, b = await asyncio.gather(ws.shell(_LOOP_A), ws.shell(_LOOP_B))
        assert a.stdout == b"A:A1\nA:A2\nA:A3\n"
        assert b.stdout == b"B:B1\nB:B2\nB:B3\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_two_sessions_each_keep_their_own_loop_values():
    ws = _make_ws()
    ws.create_session("one")
    ws.create_session("two")
    try:
        a, b = await asyncio.gather(
            ws.shell(_LOOP_A, session_id="one"),
            ws.shell(_LOOP_B, session_id="two"),
        )
        assert a.stdout == b"A:A1\nA:A2\nA:A3\n"
        assert b.stdout == b"B:B1\nB:B2\nB:B3\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_line_on_a_fork_runs_beside_its_session():
    ws = _make_ws()
    ws.create_session("one")
    reading = asyncio.Event()
    release = asyncio.Event()

    async def held() -> AsyncIterator[bytes]:
        reading.set()
        await release.wait()
        yield b"go\n"

    slow = asyncio.create_task(
        ws.shell("read x; echo got:$x", session_id="one", stdin=held())
    )
    try:
        await asyncio.wait_for(reading.wait(), 5)
        fast = await asyncio.wait_for(
            ws.shell(
                "X=forked; echo fast",
                session_id="one",
                session=ws.get_session("one").fork(),
            ),
            5,
        )
        assert fast.stdout == b"fast\n"
        assert not slow.done()
        release.set()
        assert (await slow).stdout == b"got:go\n"
        after = await ws.shell("echo ${X:-unset}", session_id="one")
        assert after.stdout == b"unset\n"
    finally:
        release.set()
        await asyncio.gather(slow, return_exceptions=True)
        await ws.close()


@pytest.mark.asyncio
async def test_a_line_waits_only_for_its_own_session_to_persist():
    store = _StallableSessionStore()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, session_store=store)
    ws.create_session("slow")
    ws.create_session("fast")
    store.stall = "slow"
    slow = asyncio.create_task(ws.shell("X=1", session_id="slow"))
    try:
        await asyncio.wait_for(store.stalled.wait(), 5)
        fast = ws.shell("echo fast", session_id="fast")
        assert (await asyncio.wait_for(fast, 5)).stdout == b"fast\n"
    finally:
        store.stall = None
        slow.cancel()
        await asyncio.gather(slow, return_exceptions=True)
        await ws.close()


@pytest.mark.asyncio
async def test_nested_lines_run_while_the_outer_line_holds_the_session():
    ws = _make_ws()
    try:
        await ws.shell('echo "echo deep" > /ram/f.sh')
        io = await ws.shell('eval "source /ram/f.sh"; echo $(echo sub)')
        assert io.stdout == b"deep\nsub\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_host_callback_reentering_its_own_session_runs_inline():
    ws = _make_ws()

    async def again(config, paths, texts, ctx):
        inner = await ws.shell("echo inner")
        return inner.stdout, IOResult()

    ws.register_cli(
        "again",
        CLI(
            spec=CommandSpec(name="again"), handlers={"": CLIHandler(fn=again)}
        ),
    )
    try:
        io = await ws.shell("again")
        assert io.stdout == b"inner\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_line_queued_behind_a_running_one_is_refused_once_close_starts():
    ws = _make_ws()
    gate = asyncio.Event()

    async def stall(config, paths, texts, ctx):
        await gate.wait()
        return None, IOResult()

    ws.register_cli(
        "stall",
        CLI(
            spec=CommandSpec(name="stall"), handlers={"": CLIHandler(fn=stall)}
        ),
    )
    first = asyncio.ensure_future(ws.shell("stall"))
    queued = asyncio.ensure_future(ws.shell("echo queued"))
    await asyncio.sleep(0.01)
    closing = asyncio.ensure_future(ws.close())
    with pytest.raises(asyncio.CancelledError):
        await first
    with pytest.raises(RuntimeError, match="Workspace is closed"):
        await queued
    await closing


@pytest.mark.asyncio
async def test_a_queued_line_runs_after_the_aborted_one_and_keeps_its_status():
    ws = _make_ws()
    try:
        await ws.shell("true")
        cancel = asyncio.Event()
        blocked = asyncio.ensure_future(ws.shell("sleep 5", cancel=cancel))
        await asyncio.sleep(0.05)
        queued = asyncio.ensure_future(ws.shell("false"))
        cancel.set()
        with pytest.raises(MirageAbortError):
            await blocked
        await queued
        assert (await ws.shell("echo $?")).stdout == b"1\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_caller_that_aborts_while_queued_never_runs_its_line():
    ws = _make_ws()
    try:
        cancel = asyncio.Event()
        blocked = asyncio.ensure_future(ws.shell("sleep 5", cancel=cancel))
        await asyncio.sleep(0.05)
        queued_cancel = asyncio.Event()
        timer = asyncio.get_running_loop().call_later(0.05, queued_cancel.set)
        try:
            with pytest.raises(MirageAbortError):
                await asyncio.wait_for(
                    ws.shell("echo ran > /ram/mark", cancel=queued_cancel), 2
                )
        finally:
            timer.cancel()
        cancel.set()
        with pytest.raises(MirageAbortError):
            await blocked
        assert b"mark" not in (await ws.shell("ls /ram")).stdout
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["again", "printf a | xargs -P2 -I{} again", "again | cat"]
)
async def test_invocation_shell_reenters_exact_session_and_expires(line):
    ws = _make_ws()
    saved = []

    async def again(config, paths, texts, ctx):
        saved.append(ctx.shell)
        await asyncio.sleep(0)
        inner = await ctx.shell("Z=inner; echo inner")
        return inner.stdout, inner

    ws.register_cli(
        "again",
        CLI(
            spec=CommandSpec(name="again"), handlers={"": CLIHandler(fn=again)}
        ),
    )
    try:
        io = await ws.shell(line)
        assert io.stdout == b"inner\n"
        assert ws.get_session(ws.default_session_id).env.get("Z") == (
            "inner" if line == "again" else None
        )
        with pytest.raises(RuntimeError, match="no longer active"):
            await saved[0]("Z=leaked")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["again", "nohup again", "nice again", "timeout 5 again"]
)
async def test_invocation_shell_failure_is_the_shell_s_own(line):
    # The handler's line is the shell's own, as `sh -c` runs one: a name
    # it cannot find is not reported in the words of the program that
    # started the handler.
    ws = _make_ws()

    async def again(config, paths, texts, ctx):
        inner = await ctx.shell("nosuch")
        return inner.stdout, inner

    ws.register_cli(
        "again",
        CLI(
            spec=CommandSpec(name="again"), handlers={"": CLIHandler(fn=again)}
        ),
    )
    try:
        io = await ws.shell(line)
        assert await io.stderr_str() == (
            "bash: line 1: nosuch: command not found\n"
        )
        assert io.exit_code == 127
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("named", [False, True])
async def test_invocation_shell_does_not_admit_unrelated_calls(named):
    ws = _make_ws()
    entered = asyncio.Event()
    held = asyncio.Event()

    async def again(config, paths, texts, ctx):
        entered.set()
        await held.wait()
        inner = await ctx.shell('X=inner; echo "$X"')
        return inner.stdout, inner

    ws.register_cli(
        "again",
        CLI(
            spec=CommandSpec(name="again"), handlers={"": CLIHandler(fn=again)}
        ),
    )
    try:
        outer = asyncio.create_task(ws.shell('X=outer; again; echo "$X"'))
        await entered.wait()
        options = {"session_id": ws.default_session_id} if named else {}
        unrelated = asyncio.create_task(
            ws.shell('echo "$X"; X=other', **options)
        )
        await asyncio.sleep(0.02)
        assert not unrelated.done()
        held.set()
        assert (await outer).stdout == b"inner\ninner\n"
        assert (await unrelated).stdout == b"inner\n"
        assert ws.get_session(ws.default_session_id).env["X"] == "other"
    finally:
        held.set()
        await ws.close()


@pytest.mark.asyncio
async def test_a_nested_line_applies_against_only_the_writes_since_it_began():
    # Neither the outer line's earlier write nor any read reaches the
    # nested apply: a concurrent sibling records into the same list, so a
    # read token there could label bytes it never described.
    ws = caching_ram_workspace()
    try:
        # Seeded with no copy kept, so the first cat reads the backend.
        await ws.vfs.write("/r/f", b"a\n")
        await ws.cache.remove("/r/f")
        captured = capture_marks(ws)
        line = "cat /r/f; echo b | tee /r/g; x=$(cat /r/f; echo c | tee /r/h)"
        assert (await ws.shell(line)).exit_code == 0
    finally:
        await ws.close()
    (nested, _), (outer, _) = captured
    assert [m[:2] for m in nested] == [("write", "/r/h")]
    # The nested cat is served the entry the first one kept.
    assert [m[:2] for m in outer].count(("read", "/r/f")) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("padding", [b":\n" * 9000, b"#" * 9000])
async def test_cancel_during_script_parse_keeps_the_session_usable(padding):
    ws = _make_ws()
    paused = asyncio.Event()
    cancel = asyncio.Event()

    async def pause():
        paused.set()
        await asyncio.Event().wait()

    try:
        body = b"echo started > /ram/marker\n" + padding
        await ws.vfs.write("/ram/script", body)
        with patch("mirage.rs.shell.turn", pause):
            running = asyncio.create_task(
                ws.shell("sh /ram/script | tail -n 1", cancel=cancel)
            )
            await asyncio.wait_for(paused.wait(), 5)
            queued = asyncio.create_task(ws.shell("echo next"))
            cancel.set()
            with pytest.raises(MirageAbortError):
                await running
            assert await (await queued).stdout_str() == "next\n"
        assert "/ram/marker" not in await ws.vfs.readdir("/ram")
    finally:
        cancel.set()
        await ws.close()


@pytest.mark.asyncio
async def test_policy_sees_the_whole_script_after_parse_pauses():
    ws = _make_ws()
    try:
        ws.create_session(
            "agent",
            profile={"commands": {"rm": {"decision": "deny", "reason": "no"}}},
        )
        body = b"echo started > /ram/marker\n" + b":\n" * 4300
        await ws.vfs.write("/ram/script", body + b"rm /ram/script\n")
        result = await ws.shell("sh /ram/script", session_id="agent")
        assert result.exit_code == 126
        paths = await ws.vfs.readdir("/ram")
        assert "/ram/script" in paths
        assert "/ram/marker" not in paths
    finally:
        await ws.close()


# What a line does that only its `@line` limit ends.
_ON_AND_ON = "sleep 99"


class _Judge(Policy):
    """One that notes what it is asked about a line's output, and what the
    line said on stderr, and gives ``answer``, or awaits it when it is a
    coroutine function."""

    def __init__(self, answer=None) -> None:
        self.answer = answer
        self.asked: list[tuple[str, int, bytes]] = []
        self.said: list[bytes] = []

    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        self.asked.append((ctx.line, ctx.exit_code, ctx.output))
        self.said.append(ctx.stderr)
        if callable(self.answer):
            return await self.answer(ctx)
        return self.answer


def _judged_ws(*policies: Policy, line: str = "") -> Workspace:
    """A workspace whose lines ``policies`` judge.

    Args:
        policies (Policy): who judges them.
        line (str): what a test runs in it. The ``@line`` limit is short
            where it is what ends that line, and otherwise longer than a
            slow machine takes.
    """
    return Workspace(
        {"/ram": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[*policies],
        max_memory=1 << 20,
        command_limits={
            "@line": Limit(timeout_seconds=1 if _ON_AND_ON in line else 10)
        },
    )


async def _answered(ws: Workspace, line: str) -> tuple[int, bytes, bytes]:
    io = await ws.shell(line)
    return (
        io.exit_code,
        await io.materialize_stdout(),
        await io.materialize_stderr(),
    )


async def _results(ws: Workspace) -> list[tuple[int, str, str]]:
    return [
        (e["exit_code"], e["stdout"], e["stderr"])
        for e in await ws.history()
        if e["type"] == "result"
    ]


# A job that waits for the line to print, then acts on it.
_ONCE_PRINTED = "until [ -e /ram/go ]; do sleep 0.01; done"

# Lines that end before their tree does, with their status and what the
# line says about it.
_EARLY_ENDS = [
    ("echo secret; kill $$", 143, b""),
    ("echo secret; kill -9 $$", 137, b""),
    (
        f"({_ONCE_PRINTED}; kill $$) & echo secret; : > /ram/go; sleep 9",
        143,
        b"",
    ),
    ("echo secret; sleep 99", 124, b"line: timed out after 1s\n"),
    ("echo secret; yes", 1, b"line: memory exhausted\n"),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("line,status,said", _EARLY_ENDS)
async def test_policies_judge_a_line_however_it_ends(line, status, said):
    for answer in (None, Deny(reason="no")):
        judge = _Judge(answer)
        ws = _judged_ws(judge, line=line)
        try:
            code, out, err = await _answered(ws, line)
            ((asked, heard, output),) = judge.asked
            assert (asked, heard, judge.said) == (line, status, [said])
            assert output.startswith(b"secret\n")
            if answer is None:
                assert (code, out, err) == (status, output, said)
            else:
                refusal = f"{line.split()[0]}: Permission denied\n"
                assert (code, out, err) == (126, b"", refusal.encode())
                assert await _results(ws) == [(126, "", refusal)]
            assert (await _answered(ws, "echo next"))[0] == (
                0 if answer is None else 126
            )
            assert judge.asked[1:] == [("echo next", 0, b"next\n")]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_stopped_line_of_one_command_names_it():
    named = []

    async def note(ctx: ExecuteResultContext) -> Action | None:
        named.append((ctx.producer.command, ctx.producer.prefixes))
        return Deny(reason="no")

    ws = _judged_ws(_Judge(note), line=_ON_AND_ON)
    try:
        await ws.vfs.write("/ram/f", b"secret\n")
        await ws.shell("tail -f /ram/f")
        await ws.shell("cat /ram/f; kill $$")
        assert named == [("tail", ("/ram/",)), ("", ())]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_stream_of_a_stopped_line_has_only_what_its_policies_let_through():
    shown = []
    line = "echo secret; echo forbidden >&2; kill $$"
    for answer in (None, Limit(max_bytes=4), Deny(reason="no")):
        ws = _judged_ws(_Judge(answer))
        try:
            execution = await ws.shell(line, stream=True)
            out, err = bytearray(), bytearray()
            async with execution:
                async for event in execution.events:
                    held = out if event.stream == Channel.STDOUT else err
                    held.extend(event.data)
                code = (await execution.wait()).exit_code
            shown.append((code, bytes(out), bytes(err[:10])))
        finally:
            await ws.close()
    assert shown == [
        (143, b"secret\n", b"forbidden\n"),
        (143, b"secr", b"forboutput"),
        (126, b"", b"echo: Perm"),
    ]


async def _broken(ctx: ExecuteResultContext) -> Action | None:
    raise RuntimeError("broken policy")


async def _never(ctx: ExecuteResultContext) -> Action | None:
    await asyncio.Event().wait()
    return None


@pytest.mark.asyncio
@pytest.mark.parametrize("answer,status", [(_broken, 126), (_never, 124)])
@pytest.mark.parametrize("end", ["", "; kill $$"])
async def test_a_policy_that_does_not_answer_refuses_the_line(
    end, answer, status
):
    ws = _judged_ws(_Judge(answer), line=_ON_AND_ON)
    said = {
        126: "echo: Permission denied\n",
        124: "line: timed out after 1s\n",
    }[status]
    try:
        line = f"echo secret; echo secret >&2{end}"
        assert await _answered(ws, line) == (status, b"", said.encode())
        assert await _results(ws) == [(status, "", said)]
    finally:
        await ws.close()


async def _quotes(ctx: ExecuteResultContext) -> Action | None:
    raise ValueError(ctx.output)


async def _hands_back(ctx: ExecuteResultContext) -> Any:
    return ctx.output


# Nobody reads what a policy was judging once it fails: not the agent, nor
# the command log, nor the host's.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer,status,said",
    [
        (_quotes, 126, "cat: Permission denied\n"),
        (
            _hands_back,
            1,
            "post_execute of _Judge returned bytes; "
            "legal kinds here: ['ask', 'deny', 'limit']\n",
        ),
    ],
)
@pytest.mark.parametrize("end", ["", "; kill $$"])
async def test_a_policy_that_fails_quotes_nothing_it_judged(
    end, answer, status, said, caplog
):
    caplog.set_level(logging.DEBUG)
    ws = _judged_ws(_Judge(answer))
    try:
        await ws.vfs.write("/ram/f", b"secret\n")
        line = f"cat /ram/f{end}"
        assert await _answered(ws, line) == (status, b"", said.encode())
        assert await _results(ws) == [(status, "", said)]
        assert "secret" not in caplog.text
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_approved_stopped_line_returns_what_it_printed_once():
    ws = _judged_ws(_Judge(Ask(reason="look")))
    line = "echo secret; kill $$"
    try:
        assert (await _answered(ws, line))[:2] == (126, b"")
        (asked,) = ws.decisions.pending()
        await ws.decisions.answer(asked.id, Outcome.ALLOW)
        assert (await _answered(ws, line))[:2] == (143, b"secret\n")
        assert (await _answered(ws, line))[:2] == (126, b"")
        assert [a.reason for a in ws.decisions.pending()] == ["look"]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["echo secret; kill $$", "echo secret; sleep 99", "echo secret; yes"],
)
async def test_what_stopped_a_line_stops_nothing_its_policies_do(line):
    async def listed(ctx: ExecuteResultContext) -> Action | None:
        if ctx.line == "cat /ram/words":
            return None
        words = await ctx.vfs.read("/ram/words")
        said = await ws.shell("cat /ram/words")
        assert await said.materialize_stdout() == words
        return Deny(reason="listed") if words in ctx.output else None

    ws = _judged_ws(_Judge(listed), line=line)
    try:
        await ws.vfs.write("/ram/words", b"secret\n")
        io = await ws.shell(line)
        assert (io.exit_code, await io.stdout_str()) == (126, "")
        assert io.decision is not None and io.decision.reason == "listed"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,heard",
    [
        ("echo secret; : > /ram/go; sleep 9", []),
        ("echo secret; kill $$", [("echo secret; kill $$", 143)]),
        ("eval 'echo secret; kill $$'", [("echo secret; kill $$", 143)]),
    ],
    ids=["running", "judged", "judged in another"],
)
async def test_an_aborted_line_returns_and_records_nothing_it_printed(
    line, heard
):
    judge = _Judge(_never)
    ws = _judged_ws(judge)
    cancel = asyncio.Event()
    running = asyncio.create_task(ws.shell(line, cancel=cancel))
    try:
        while not (judge.asked or running.done()):
            if await ws.vfs.exists("/ram/go"):
                break
            await asyncio.sleep(0)
        cancel.set()
        with pytest.raises(MirageAbortError):
            await running
        assert [(asked, code) for asked, code, _ in judge.asked] == heard
        assert await _results(ws) == [(130, "", "execute aborted\n")]
        judge.answer = None
        assert await _answered(ws, "echo next") == (0, b"next\n", b"")
    finally:
        cancel.set()
        await ws.close()


@pytest.mark.asyncio
async def test_a_jobs_output_waits_for_a_line_its_policies_judge():
    deciding = asyncio.Event()

    async def once_it_waits(ctx: ExecuteResultContext) -> Action | None:
        deciding.set()
        while not ws.get_session(ws.default_session_id).tty.has_job_stdout:
            await asyncio.sleep(0)
        return None

    judge = _Judge(once_it_waits)
    ws = _judged_ws(judge)
    try:
        # The job prints while the policy answers for the line it started in.
        line = f"({_ONCE_PRINTED}; echo oops >&2; echo secret) & echo hi"
        running = asyncio.create_task(_answered(ws, line))
        while not (deciding.is_set() or running.done()):
            await asyncio.sleep(0)
        await ws.vfs.write("/ram/go", b"")
        assert (await running)[:2] == (0, b"hi\n")
        # Nor does a line that never ran answer with it.
        assert (await _answered(ws, "echo ("))[:2] == (2, b"")
        judge.answer = Deny(reason="no")
        refusal = b"echo: Permission denied\n"
        assert await _answered(ws, "echo next") == (126, b"", refusal)
        assert [out for _, _, out in judge.asked] == [
            b"hi\n",
            b"secret\nnext\n",
        ]
        assert judge.said == [b"", b"oops\n"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_policies_judge_a_spawned_child_however_it_ends():
    line = "echo secret; echo oops >&2; kill $$"
    for answer, out, err in (
        (None, b"secret\n", b"oops\n"),
        (Deny(reason="no"), b"", b"sh: Permission denied\n"),
    ):
        judge = _Judge(answer)
        ws = _judged_ws(judge)
        try:
            child = ws.spawn(SpawnRequest(("sh", "-c", line)))
            ended = await child.communicate()
            assert (ended.stdout, ended.stderr) == (out, err)
            assert judge.asked[0] == (line, 143, b"secret\n")
            assert judge.said[0] == b"oops\n"
        finally:
            await ws.close()


async def _holds(ctx: ExecuteResultContext) -> Action | None:
    found = b"secret" in ctx.output + ctx.stderr
    return Deny(reason="no") if found else None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "eval 'cat /ram/f; kill $$'",
        "bash -c 'cat /ram/f'; kill $$",
        "x=$(cat /ram/f; kill $$)",
    ],
)
async def test_a_stopped_line_carries_the_refusal_of_a_line_in_it(line):
    ws = _judged_ws(_Judge(_holds))
    try:
        await ws.vfs.write("/ram/f", b"secret\n")
        io = await ws.shell(line)
        assert (io.exit_code, await io.stdout_str()) == (143, "")
        assert io.decision is not None and io.decision.reason == "no"
    finally:
        await ws.close()


# Ways a line puts what a file holds on its stderr. The shell does too, in
# what it says of a word that came from one.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /ram/f >&2",
        "cat /ram/f >&2; kill $$",
        "cat /ram/f >&2; sleep 99",
        "cat /ram/f | tee /dev/stderr > /dev/null",
        "exec 3>&2; cat /ram/f >&3",
        "(cat /ram/f >&2) & wait",
        "trap 'cat /ram/f >&2' EXIT; exit 3",
        "bash -c 'cat /ram/f >&2'",
        "x=$(cat /ram/f >&2)",
        "x=$(eval 'cat /ram/f >&2; exit 3')",
        "echo a | xargs -n1 sh -c 'cat /ram/f >&2'",
        "source /ram/f",
        'read -r x < /ram/f; "$x"',
        'read -r x < /ram/f; ls "/ram/$x"',
        'read -r x < /ram/f; : "${y?$x}"',
        'read -r x < /ram/f; set -x; : "$x"',
    ],
)
async def test_policies_judge_what_a_line_says_on_stderr(line):
    free, allows, refuses = every = (
        _judged_ws(line=line),
        _judged_ws(_Judge(), line=line),
        _judged_ws(_Judge(_holds), line=line),
    )
    try:
        for ws in every:
            await ws.vfs.write("/ram/f", b"secret\n")
        said, allowed, refused = await asyncio.gather(
            *(_answered(ws, line) for ws in every)
        )
        assert b"secret" in said[2]
        assert allowed == said
        assert b"secret" not in b"".join(refused[1:])
        assert "secret" not in str(await _results(refuses))
    finally:
        for ws in every:
            await ws.close()


# What the shell says of the `exit`, `return` or `break` that ends an inner
# line leaves with it, so it is that line's to judge.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "eval 'read -r x < /ram/f; exit \"$x\"'",
        "eval 'read -r x < /ram/f; : \"${y?$x}\"'",
        "f() { eval 'read -r x < /ram/f; return \"$x\"'; }; f",
        "for i in 1; do eval 'read -r x < /ram/f; break \"$x\"'; done",
        "trap 'read -r x < /ram/f; exit \"$x\"' EXIT; exit 3",
        "x=$(eval 'read -r x < /ram/f; exit \"$x\"')",
    ],
)
async def test_a_refused_inner_line_keeps_what_the_shell_said_of_it(line):
    async def refuses_inner(ctx: ExecuteResultContext) -> Action | None:
        return None if ctx.line == line else Deny(reason="no")

    judge = _Judge(refuses_inner)
    ws = _judged_ws(judge)
    try:
        await ws.vfs.write("/ram/f", b"secret\n")
        code, out, err = await _answered(ws, line)
        assert b"secret" in judge.said[0]
        assert b"secret" not in b"".join([out, err, *judge.said[1:]])
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "read -r x < /ram/f; case $x in K) true;; *) echo;; esac",
        ': K Q; read -r x < /ram/f; "$x"',
        "read -r x < /ram/f; [ $x = K ] && kill $$",
        "read -r x < /ram/f; [ $x = K ] && sleep 99",
        "cat /ram/f",
    ],
)
async def test_a_refused_line_answers_the_same_whatever_it_read(line):
    answers = []
    for text in (b"K\n", b"Q\n"):
        ws = _judged_ws(_Judge(Deny(reason="no")), line=line)
        try:
            await ws.vfs.write("/ram/f", text)
            io = await ws.shell(line)
            said = io.exit_code, io.stdout, io.stderr, io.producer
            answers.append((*said, io.decision, await _results(ws)))
        finally:
            await ws.close()
    assert answers[0] == answers[1]
    refusal = f"{line.split()[0]}: Permission denied\n".encode()
    assert answers[0][:4] == (126, b"", refusal, None)


# Lines that run others, each ending early, print under a policy that
# allows it what they print without one.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "eval 'echo hi; exit 3'; echo no",
        "eval 'echo hi; kill $$'; echo no",
        "eval 'echo hi; sleep 99'",
        "eval 'echo hi; (kill $$; kill -9 $$)'",
        "(eval 'echo hi; exit 3' > /ram/o); echo $?; cat /ram/o",
        "f() { eval 'echo hi; return 5'; echo no; }; f; echo $?",
        "for i in 1 2; do eval 'echo hi; break'; echo no; done; echo $?",
        "bash -c 'echo hi; exit 3'; echo $?",
        "bash -c 'echo hi; kill $$'; echo $?",
        "timeout 0.5 sh -c 'echo hi; sleep 9'; echo $?",
        "timeout 0.5 sh -c 'echo hi; sleep 9' | cat; echo $?",
        "printf 'a\\nb\\n' | xargs -n1 sh -c 'echo $0; exit 255'; echo $?",
        "x=$(eval 'echo hi; exit 3'); echo \"$x $?\"",
        "cat <(echo hi; exit 3)",
        "nohup sh -c 'echo hi; exit 2'; echo $?",
        "eval 'echo hi; exit x'",
        "eval 'echo hi; : \"${y?gone}\"'; echo no",
        "f() { eval 'echo hi; return x'; echo no; }; f; echo $?",
        "for i in 1 2; do eval 'echo hi; break x'; echo no; done; echo $?",
    ],
)
async def test_a_policy_that_allows_a_nested_line_costs_it_no_output(line):
    free = _judged_ws(line=line)
    judged = _judged_ws(_Judge(), line=line)
    try:
        said, allowed = await asyncio.gather(
            _answered(free, line), _answered(judged, line)
        )
        assert allowed == said
    finally:
        await free.close()
        await judged.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,nested",
    [
        ("eval 'echo secret; exit 3'", 3),
        ("eval 'echo secret; kill $$'", 143),
        ("eval 'echo secret; sleep 99'", 124),
        ("bash -c 'echo secret; kill $$'", 143),
        ("x=$(echo secret; exit 3)", 3),
        ("timeout 0.5 sh -c 'echo secret; sleep 9'", 143),
        # A shell above it takes the signal.
        (
            f"({_ONCE_PRINTED}; kill -9 $$) & "
            "bash -c 'echo secret; : > /ram/go; sleep 9'",
            137,
        ),
    ],
)
async def test_policies_judge_a_nested_line_however_it_ends(line, nested):
    judge = _Judge(Deny(reason="no"))
    ws = _judged_ws(judge, line=line)
    try:
        io = await ws.shell(line)
        assert b"secret" not in await io.materialize_stdout()
        assert io.decision is not None and io.decision.reason == "no"
        assert judge.asked[0][1:] == (nested, b"secret\n")
        # The line that ran it prints none of what was refused.
        assert [out for _, _, out in judge.asked[1:]] == [b""] * (
            len(judge.asked) - 1
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,err",
    [
        ("eval 'echo hi; kill $$'", b"hi\n", b""),
        (
            "echo a | xargs -I{} sh -c 'echo hi >&2; kill '$$'; sleep 9'",
            b"",
            b"hi\n",
        ),
    ],
)
async def test_a_nested_line_its_outer_line_stops_with_waits_to_be_judged(
    line, out, err
):
    async def slowly(ctx: ExecuteResultContext) -> Action | None:
        await asyncio.sleep(ABORT_JOIN_SECONDS + 0.05)
        return None

    ws = _judged_ws(_Judge(slowly))
    try:
        assert await _answered(ws, line) == (143, out, err)
        assert await _answered(ws, "echo next") == (0, b"next\n", b"")
    finally:
        await ws.close()


# A stopped pipeline ends the lines its stages run. What those wrote is the
# stopped line's still, and never the next one's.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer,said",
    [(None, b"secret\n"), (_holds, b"echo: Permission denied\n")],
)
async def test_a_nested_line_says_what_it_wrote_with_the_line_stopped_with_it(
    answer, said
):
    inner = f"'echo secret >&2; {_ON_AND_ON}'"
    lines = [
        f"echo a | sh -c {inner}",
        f"echo a | xargs -I{{}} sh -c {inner}",
        f"echo a | while read l; do bash -c {inner}; done",
        f'eval "echo a | sh -c {inner}"',
        f": | tee >(sh -c {inner})",
    ]

    async def shown(line: str) -> list[tuple[int, bytes, bytes]]:
        ws = _judged_ws(_Judge(answer), line=line)
        try:
            return [
                await _answered(ws, line),
                await _answered(ws, "echo next"),
            ]
        finally:
            await ws.close()

    stopped = (124, b"", said + b"line: timed out after 1s\n")
    assert await asyncio.gather(*map(shown, lines)) == [
        [stopped, (0, b"next\n", b"")]
    ] * len(lines)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["eval yes", "echo a | xargs yes", "bash -c yes", "eval 'yes >&2'"],
)
async def test_a_judged_nested_line_is_held_within_max_memory(line):
    judge = _Judge()
    ws = _judged_ws(judge)
    try:
        code, out, err = await _answered(ws, line)
        said = err.removesuffix(b"line: memory exhausted\n")
        assert (code, len(err) - len(said)) == (1, 23)
        assert 0 < len(judge.asked[0][2] + judge.said[0]) <= 1 << 20
        assert len(out + said) <= 1 << 20
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_only_the_typed_lines_output_is_selected():
    offered = []

    async def note(ctx: ExecuteResultContext) -> Action | None:
        offered.append((ctx.line, ctx.select_lines is not None))
        return None

    ws = _judged_ws(_Judge(note))
    try:
        for line in ("echo hi", "eval 'echo hi'", "x=$(echo hi)"):
            await ws.shell(line)
        assert offered == [
            ("echo hi", True),
            ("echo hi", False),
            ("eval 'echo hi'", False),
            ("echo hi", False),
            ("x=$(echo hi)", False),
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_policies_end_before_a_caller_that_is_cancelled_twice():
    asked, release, ended = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def judge() -> None:
        asked.set()
        try:
            await asyncio.Event().wait()
        finally:
            await release.wait()
            ended.set()

    caller = asyncio.create_task(_run_apart(judge(), due=False))
    await asked.wait()
    for _ in range(2):
        caller.cancel()
        for _ in range(5):
            await asyncio.sleep(0)
    assert not caller.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await caller
    assert ended.is_set()
