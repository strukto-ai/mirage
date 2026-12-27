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
from collections.abc import Awaitable, Callable
from functools import partial

import pytest

from mirage.execution.job import JobTable
from mirage.execution.process.config import ProcessPermissions
from mirage.execution.process.types import ProcessState
from mirage.execution.ram import RAMExecutionStore
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.types import RunResult
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.kill.kill import handle_kill
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.session.session import SessionState
from tests.fixtures.job_runners import submit_pending, submit_settled


def _workspace() -> Workspace:
    return Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)


_KILL_USAGE = (
    b"kill: usage: kill [-s sigspec | -n signum | -sigspec] pid"
    b" | jobspec ... or kill -l [sigspec]\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args,code,stderr",
    [
        ([], 2, _KILL_USAGE),
        (["-9"], 2, _KILL_USAGE),
        (["--"], 2, _KILL_USAGE),
        (["-?"], 2, _KILL_USAGE),
        (["-s"], 1, b"bash: kill: -s: option requires an argument\n"),
        (["-n"], 1, b"bash: kill: -n: option requires an argument\n"),
        (["-FOO"], 1, b"bash: kill: FOO: invalid signal specification\n"),
        (
            ["-s", "FOO", "1"],
            1,
            b"bash: kill: FOO: invalid signal specification\n",
        ),
        (["-65", "1"], 1, b"bash: kill: 65: invalid signal specification\n"),
        (
            ["abc"],
            1,
            b"bash: kill: abc: arguments must be process or job IDs\n",
        ),
        (
            ["0x1"],
            1,
            b"bash: kill: 0x1: arguments must be process or job IDs\n",
        ),
        (
            ["--", "-"],
            1,
            b"bash: kill: -: arguments must be process or job IDs\n",
        ),
        ([""], 1, b"bash: kill: `': not a pid or valid job spec\n"),
        (["999"], 1, b"bash: kill: (999) - No such process\n"),
        (["-0", "999"], 1, b"bash: kill: (999) - No such process\n"),
        (["%3"], 1, b"bash: kill: %3: no such job\n"),
        (["%abc"], 1, b"bash: kill: %abc: no such job\n"),
        (
            ["999", "998"],
            1,
            b"bash: kill: (999) - No such process\n"
            b"bash: kill: (998) - No such process\n",
        ),
    ],
)
async def test_kill_refuses_in_bash_words(args, code, stderr):
    _, io, _ = await handle_kill(JobTable(), ["kill", *args])
    assert (io.exit_code, io.stderr) == (code, stderr)


# A kill the shell runs after it took a signal to run its EXIT action
# leaves the status that signal found for the action.
@pytest.mark.asyncio
async def test_a_kill_after_a_fatal_signal_keeps_the_status_it_found():
    session = SessionState(session_id="s1")
    session.fatal_signal, session.status_before_signal = 15, 3
    _, io, _ = await handle_kill(JobTable(), ["kill", "999"], session)
    assert (io.exit_code, session.status_before_signal) == (1, 3)


@pytest.mark.asyncio
async def test_kill_marks_a_known_job_killed():
    table = JobTable()
    job = await submit_pending(table)
    _, io, _ = await handle_kill(table, ["kill", str(job.pid)])
    assert io.exit_code == 0
    assert table.get(job.id).signal is not None


# bash takes any signal for a job it still lists, one that has ended too; its
# pid names no process by then.
@pytest.mark.asyncio
async def test_kill_answers_for_a_job_still_listed():
    table = JobTable()
    job = await submit_pending(table)
    ended = await submit_settled(table)
    await table.wait(ended.id)
    for args in (["%1"], ["%1"], ["-0", "%1"], ["%2"], ["-9", "%2"]):
        _, io, _ = await handle_kill(table, ["kill", *args])
        assert (args, io.exit_code, io.stderr) == (args, 0, None)
    assert table.get(job.id).signal == 15
    _, io, _ = await handle_kill(table, ["kill", str(ended.pid)])
    assert (io.exit_code, io.stderr) == (
        1,
        f"bash: kill: ({ended.pid}) - No such process\n".encode(),
    )


# One another daemon runs is listed here too, but no signal reaches it.
@pytest.mark.asyncio
async def test_kill_refuses_a_running_job_of_another_daemon():
    store = RAMExecutionStore()
    owner, table = JobTable(store), JobTable(store)
    job = await submit_pending(owner)
    await table.sync()
    [listed] = table.list_jobs()
    _, io, _ = await handle_kill(table, ["kill", "%1"])
    assert (io.exit_code, io.stderr) == (
        1,
        f"bash: kill: ({listed.pid}) - No such process\n".encode(),
    )
    assert job.signal is None
    await owner.kill_all()


# bash starts a job ignoring INT and QUIT, so kill -INT or -QUIT reaches
# it and the job runs on; TERM still ends it. Pinned on bash 5.2, once
# the job has started (a kill right after `&` races bash's own setup).
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out",
    [
        ("sleep 0.5 & sleep 0.1; kill -INT $!; wait $!; echo $?", "0\n"),
        ("sleep 0.5 & sleep 0.1; kill -s QUIT %1; wait %1; echo $?", "0\n"),
        (
            "(sleep 0.5; echo x $?) & sleep 0.1; kill -2 $!; wait $!; echo $?",
            "x 0\n0\n",
        ),
        (
            "f() { sleep 0.5; echo f; }; f & sleep 0.1; kill -INT $!; "
            "wait $!; echo $?",
            "f\n0\n",
        ),
        (
            "bash -c 'sleep 0.5; echo y' & sleep 0.1; kill -INT $!; wait; "
            "echo $?",
            "y\n0\n",
        ),
        ("sleep 5 & sleep 0.1; kill -TERM $!; wait $!; echo $?", "143\n"),
    ],
)
async def test_int_and_quit_from_kill_leave_a_job_running(line, out):
    ws = _workspace()
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), io.exit_code) == (out, 0)
    finally:
        await ws.close()


# Every line of a session runs under one pid, its $$: a signal to it ends
# the line with 128 plus it, the next line's $?, and leaves its jobs
# running; a QUIT, which every shell ignores, does nothing. A nested shell
# is a process of its own, with a $$ of its own.
@pytest.mark.asyncio
async def test_dollar_dollar_names_the_sessions_shell():
    ws = _workspace()
    try:
        pid = (await (await ws.shell("echo $$")).stdout_str()).strip()
        io = await ws.shell("sleep 0.3 & echo before; kill $$; echo after")
        assert (await io.stdout_str(), io.exit_code) == ("before\n", 143)
        io = await ws.shell(
            "echo $? $$; kill -QUIT $$; echo quit=$?; wait; echo job=$?; "
            "[ \"$(bash -c 'echo $$')\" != $$ ] && echo own; "
            "bash -c 'kill $$; echo no'; echo nested=$?"
        )
        assert await io.stdout_str() == (
            f"143 {pid}\nquit=0\njob=0\nown\nnested=143\n"
        )
    finally:
        await ws.close()


class _WaitingStore(RAMNamespaceStore):
    """A session store whose save waits, as one on a network does."""

    waits: Callable[[], Awaitable[None]] = partial(asyncio.sleep, 0)

    async def cas_set(self, *args, **kwargs):
        await self.waits()
        return await super().cas_set(*args, **kwargs)


# A child's signal to its shell lands where the shell waits for the child, so
# the shell runs nothing more, as bash dies in that wait. The log holds what
# the line answered with, and keeps it while the session's save waits.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,code",
    [
        ("echo hi; kill $$", "hi\n", 143),
        ("echo hi; kill -9 $$; echo no", "hi\n", 137),
        ("x=$(echo hi; kill $$); echo no", "", 143),
        ("x=$(kill -9 $$); echo no", "", 137),
        ("x=$(kill -- -$$); echo no", "", 143),
        ("(kill $$; kill -9 $$); echo no", "", 143),
        ("echo $(kill $$; echo in) out", "", 143),
        ("bash -c 'echo hi; kill $PPID'; echo no", "hi\n", 143),
        ("(kill $$) && echo no; echo no", "", 143),
        ("for i in 1 2; do echo $i; (kill $$); done", "1\n", 143),
        ("cat <(kill $$); echo no", "", 143),
        ("echo a | kill $$; echo no", "", 143),
        ("bash -c 'x=$(kill $$); echo no'; echo $?", "143\n", 0),
        ("trap 'echo T' TERM; x=$(kill $$); echo $?", "T\n0\n", 0),
        ("trap 'echo bye' EXIT; x=$(kill $$); echo no", "bye\n", 143),
    ],
)
async def test_a_killed_shell_runs_nothing_more(line, out, code):
    ws = Workspace(
        {"/m": RAMVFS()}, mode=MountMode.WRITE, session_store=_WaitingStore()
    )
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), io.exit_code) == (out, code)
        logged = (await ws.history())[-1]
        assert (logged["stdout"], logged["exit_code"]) == (out, code)
        assert logged["stderr"] == await io.stderr_str()
    finally:
        await ws.close()


# bash holds an INT while it waits for a child: it ends of it only if the child
# died of one, and otherwise goes on. It reads a substitution, which holds none.
# In a pipeline the last stage to end counts, so there one waits for the other.
# A program that runs another (xargs, find) holds none either.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,code",
    [
        ("(kill -INT $$); echo went $?", "went 0\n", 0),
        ("(kill -INT $$; exit 3); echo went $?", "went 3\n", 0),
        ("(kill -INT $$; sleep 0.05; echo in); echo went", "in\nwent\n", 0),
        ("bash -c 'kill -INT $PPID'; echo went $?", "went 0\n", 0),
        ("true | kill -INT $$; echo went $?", "went 0\n", 0),
        (
            "(echo $BASHPID; exec sleep 5) | { read p; kill -INT $$ $p; "
            "while kill -0 $p; do sleep 0.01; done; } 2>/dev/null; echo $?",
            "0\n",
            0,
        ),
        (
            "(echo $BASHPID) | { read p; while kill -0 $p; do sleep 0.01; "
            "done; kill -INT $$ $BASHPID; } 2>/dev/null; echo went",
            "",
            130,
        ),
        ("for i in 1 2; do (kill -INT $$); echo $i; done", "1\n2\n", 0),
        ("(kill -INT $$); (kill -INT $BASHPID); echo $?", "130\n", 0),
        ("(kill -INT $$; kill -INT $BASHPID); echo went", "", 130),
        ("(kill -INT -- -$$); echo went", "", 130),
        ("x=$(kill -INT $$; echo in); echo went", "", 130),
        ("(kill -INT $$; kill -9 $$); echo went", "", 137),
        (
            "printf 'a\\nb\\n' | xargs -n1 sh -c 'echo $0; kill -INT $PPID'; "
            "echo $?",
            "a\n130\n",
            0,
        ),
        (
            "true | find / -maxdepth 0 -exec sh -c 'kill -INT $PPID' \\; "
            "-print; echo $?",
            "130\n",
            0,
        ),
        (
            "bash -c 'trap \"echo bye\" EXIT; (kill -INT $$); echo went'",
            "went\nbye\n",
            0,
        ),
        (
            "trap 'echo bye' EXIT; (kill -INT $$; kill -INT $BASHPID); echo no",
            "bye\n",
            130,
        ),
    ],
)
async def test_an_int_waits_for_the_child_its_shell_waits_for(line, out, code):
    ws = _workspace()
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), io.exit_code) == (out, code)
        assert (await ws.history())[-1]["exit_code"] == code
    finally:
        await ws.close()


class _SlowToStop(LanguageRuntime):
    """Runs a program that takes until ``over`` to stop."""

    name = "slow"
    language = "python"

    def __init__(self) -> None:
        super().__init__(captures=["python3"])
        self.started, self.stopping = asyncio.Event(), asyncio.Event()
        self.over = asyncio.Event()

    async def interpret(
        self, engine, program, ctx, output, errors
    ) -> RunResult:
        self.started.set()
        try:
            await asyncio.Event().wait()
        finally:
            self.stopping.set()
            await self.over.wait()
        return RunResult(exit_code=0)


# A shell is gone from the TERM on, so a KILL while its program still stops,
# or while the session is saved, changes neither what the line answers with
# nor what the log holds. It acts on an INT only once that program has ended.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "first,saving,status",
    [(15, False, 143), (15, True, 143), (2, False, 137), (2, True, 130)],
)
async def test_a_line_answers_as_logged_when_a_kill_follows(
    first, saving, status
):
    slow, store = _SlowToStop(), _WaitingStore()
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[slow],
        session_store=store,
    )

    async def signal(number: int) -> None:
        shell = min(ws.process_table.live(), key=lambda p: p.record.pid)
        await ws.process_table.signal(shell, number)

    try:
        line = asyncio.create_task(ws.shell("x=1; python3 -c x"))
        await slow.started.wait()
        await signal(first)
        await slow.stopping.wait()
        if saving:
            store.waits = partial(signal, 9)
        else:
            await signal(9)
        slow.over.set()
        assert (await line).exit_code == status
        assert (await ws.history())[-1]["exit_code"] == status
    finally:
        await ws.close()


# kill -SIG -- -PGID signals every process of a group, as killpg(2) does:
# the session's shell leads one, which its jobs and nested shells are in. A
# shell hands a QUIT to the program it runs right now; a job ignores an INT
# too, which ends the line's own shell.
@pytest.mark.asyncio
async def test_kill_signals_a_process_group():
    ws = _workspace()
    try:
        io = await ws.shell(
            '{ sleep 1; echo "q $?"; } & sleep 0.1; kill -QUIT -- -$$; '
            "wait $!; echo after=$?; kill -0 -- -$$; echo grp=$?; "
            "bash -c 'kill -0 -- -$$' 2>/dev/null; echo nested=$?; "
            "kill -s TERM -- -999999; echo missing=$?"
        )
        assert await io.stdout_str() == (
            "q 131\nafter=0\ngrp=0\nnested=1\nmissing=1\n"
        )
        assert await io.stderr_str() == (
            "bash: line 1: kill: (-999999) - No such process\n"
        )
        io = await ws.shell(
            '{ sleep 1; echo "a $?" > /m/a; } & sleep 0.1; '
            "kill -INT -- -$$; echo no"
        )
        assert (await io.stdout_str(), io.exit_code) == ("", 130)
        io = await ws.shell("wait; cat /m/a")
        assert await io.stdout_str() == "a 130\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_kill_zero_respects_signal_permissions_without_cancelling():
    ws = Workspace({"/": RAMVFS()}, mode="exec")
    ws.create_session("owner")
    ws.create_session("audit", profile={"processes": {"list": "workspace"}})
    try:
        pid = int(
            (await ws.shell("sleep 30 & echo $!", session_id="owner")).stdout
        )
        result = await ws.shell(f"kill -0 {pid}", session_id="audit")
        assert result.exit_code == 1
        assert b"Operation not permitted" in result.stderr
        assert (
            await ws.shell(f"kill -0 {pid}", session_id="owner")
        ).exit_code == 0
        [info] = [
            i
            for i in ws.process_table.visible("owner", ProcessPermissions())
            if i.pid == pid
        ]
        assert info.state == ProcessState.RUNNING
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "spelling", ["-kill", "-SIGkill", "-s kill", "-n KILL", "-s 9"]
)
async def test_kill_reads_signal_names_in_any_case(spelling):
    ws = Workspace({"/": RAMVFS()}, mode="exec")
    try:
        pid = int((await ws.shell("sleep 30 & echo $!")).stdout)
        result = await ws.shell(f"kill {spelling} {pid}")
        assert (result.exit_code, result.stderr or b"") == (0, b"")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_kill_succeeds_when_any_operand_was_signalled():
    ws = Workspace({"/": RAMVFS()}, mode="exec")
    try:
        pid = int((await ws.shell("sleep 30 & echo $!")).stdout)
        result = await ws.shell(f"kill 999999 %9 abc {pid}; echo rc=$?")
        assert result.stdout == b"rc=0\n"
        assert result.stderr == (
            b"bash: line 1: "
            b"kill: (999999) - No such process\nbash: line 1: kill: %9: no such job\n"
            b"bash: line 1: kill: abc: arguments must be process or job IDs\n"
        )
    finally:
        await ws.close()


# A pid is a number: kill and ps refuse any other operand in bash's and
# procps's words.
@pytest.mark.asyncio
async def test_kill_and_ps_refuse_a_pid_that_is_no_number():
    ws = Workspace({}, session_id="s")
    try:
        killed = await ws.shell("kill ab12:3 :3", session_id="s")
        assert killed.exit_code == 1
        assert killed.stderr.decode().splitlines() == [
            "bash: line 1: kill: ab12:3: arguments must be process or job IDs",
            "bash: line 1: kill: :3: arguments must be process or job IDs",
        ]
        listed = await ws.shell("ps -p ab12:3", session_id="s")
        assert listed.exit_code == 1
        assert b"process ID list syntax error" in listed.stderr
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_kill_reaches_a_grandchild_past_the_job_between_them():
    ws = _workspace()
    await ws.shell(
        "{ { sleep 30 & } & wait $!; echo > /m/ready; sleep 30; } &"
    )
    async with asyncio.timeout(5):
        while (await ws.shell("test -e /m/ready")).exit_code != 0:
            await asyncio.sleep(0.02)
    await ws.shell("kill %1")
    async with asyncio.timeout(5):
        while ws.process_table.live():
            await asyncio.sleep(0.02)
    await ws.close()
