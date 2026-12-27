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

import pytest

from mirage.context.session_context import run_as_process
from mirage.execution.process.table import ProcessTable
from mirage.io import IOResult
from mirage.io.errors import LineEnded, PipeClosed
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole, Terminal
from mirage.shell.errors import ExitSignal
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.fork import fork_command
from mirage.workspace.executor.traps import (
    clear_traps,
    ignored_signals,
    inherit_traps,
    lift_function_traps,
    own_action,
    restore_function_traps,
    run_exit_trap,
    run_signal_traps,
    start_job_traps,
)
from mirage.workspace.session.session import SessionState
from tests.fixtures.shell_lines import shell_lines


def make_session(action: str | None = None) -> SessionState:
    session = SessionState(session_id="s1")
    session.exit_trap = action
    return session


class Recorder:
    """An evaluator that records each call and answers with a result."""

    def __init__(self, result: IOResult) -> None:
        self.result = result
        self.calls: list[tuple[str, dict]] = []

    async def __call__(self, line: str, **kwargs) -> IOResult:
        self.calls.append((line, kwargs))
        return self.result


@pytest.mark.asyncio
async def test_action_runs_once_in_the_frames_given():
    run = Recorder(IOResult(stdout=b"bye\n"))
    session = make_session("echo bye")
    frames = CallStack()
    frames.push(["a"], function_name="f")
    cleanup = await run_exit_trap(run, session, 7, b"in", frames)
    assert cleanup is not None
    assert await cleanup.materialize_stdout() == b"bye\n"
    assert cleanup.exit_code == 7
    assert session.last_exit_code == 7
    assert run.calls == [
        (
            "echo bye",
            {"session_id": "s1", "stdin": b"in", "call_stack": frames},
        )
    ]
    assert session.exit_trap is None
    assert await run_exit_trap(run, session, 7) is None


async def _closed_pipe(line: str, **kwargs) -> IOResult:
    raise PipeClosed()


@pytest.mark.asyncio
async def test_action_writing_into_a_closed_pipe_ends_the_shell_with_sigpipe():
    # bash's subshell dies of SIGPIPE when its EXIT action writes into a
    # pipe whose reader is gone, so the status is 141, not the one it ended
    # with, and nothing after that write runs.
    session = make_session("echo bye; echo more")
    cleanup = await run_exit_trap(
        _closed_pipe, session, 0, None, None, Terminal()
    )
    assert cleanup is not None
    assert cleanup.exit_code == 141
    assert session.last_exit_code == 141
    assert session.exit_trap is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "ended_by"), [(PipeClosed, 13), (LineEnded, None)]
)
async def test_an_exit_action_dies_of_sigpipe_only_by_its_own_write(
    error, ended_by
):
    # The action's own write into the closed pipe ends the shell's process
    # by SIGPIPE; a line that ended beneath the write leaves 141 a status,
    # as it does for a line's own write.
    async def closed(line: str, **kwargs) -> IOResult:
        raise error()

    processes = ProcessTable()

    async def run(evaluation: EvaluationContext) -> int:
        evaluation.session.exit_trap = "echo bye"
        [shell] = processes.live()
        cleanup = await run_as_process(
            lambda: run_exit_trap(
                closed, evaluation.session, 0, None, None, Terminal()
            ),
            shell,
        )
        assert cleanup is not None
        return cleanup.exit_code

    context = EvaluationContext(SessionState(session_id="s"))
    assert await fork_command(
        context, processes, "sh", run, in_place=False
    ) == (141, ended_by)


class Watcher:
    """An evaluator that notes ``$?`` and the sink each line gets, then
    answers with a result or raises it."""

    def __init__(
        self, session: SessionState, answer: IOResult | ExitSignal
    ) -> None:
        self.session = session
        self.answer = answer
        self.seen: list[tuple[str, int, JobConsole | None]] = []

    async def __call__(self, line: str, **kwargs) -> IOResult:
        self.seen.append(
            (line, self.session.last_exit_code, kwargs.get("sink"))
        )
        if isinstance(self.answer, ExitSignal):
            raise self.answer
        return self.answer


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer", [IOResult(stdout=b"bye\n"), ExitSignal(3, stdout=b"bye\n")]
)
async def test_a_fatal_signal_runs_the_exit_action_and_keeps_its_status(
    answer,
):
    session = make_session("echo bye")
    session.fatal_signal, session.status_before_signal = 15, 4
    session.last_exit_code = 143
    sink = Terminal()
    run = Watcher(session, answer)
    with pytest.raises(ExitSignal) as raised:
        await run_signal_traps(run, session, None, None, sink)
    assert raised.value.exit_code == 143
    assert raised.value.cleanup == b"bye\n"
    assert run.seen == [("echo bye", 4, sink)]
    assert session.last_exit_code == 143
    assert (session.fatal_signal, session.exit_trap) == (None, None)


@pytest.mark.asyncio
async def test_an_exit_action_a_fatal_signal_runs_ends_with_sigpipe():
    # `kill $BASHPID` in a subshell whose EXIT action then writes into a
    # closed pipe: bash ends it with 141, the SIGPIPE, not the 143 of the
    # TERM.
    session = make_session("echo bye; echo more")
    session.fatal_signal = 15
    session.last_exit_code = 143
    with pytest.raises(ExitSignal) as raised:
        await run_signal_traps(_closed_pipe, session, None, None, Terminal())
    assert raised.value.exit_code == 141
    assert session.last_exit_code == 141


@pytest.mark.asyncio
async def test_a_shell_ignoring_pipe_writes_its_action_as_it_runs():
    # With `trap '' PIPE` a write the reader is gone for fails and the
    # action goes on, but it still writes as it runs: a reader waiting for
    # its first line (`read -r line; touch ack` while the action waits for
    # `ack`) gets it, as bash's does.
    session = make_session("echo bye")
    session.signal_traps = {13: ""}
    sink = Terminal()
    run = Watcher(session, IOResult())
    await run_exit_trap(run, session, 0, None, None, sink)
    assert run.seen == [("echo bye", 0, sink)]


@pytest.mark.asyncio
async def test_a_fatal_signal_ends_a_shell_with_no_exit_action():
    session = make_session()
    session.fatal_signal = 2
    run = Watcher(session, IOResult())
    with pytest.raises(ExitSignal) as raised:
        await run_signal_traps(run, session)
    assert (raised.value.exit_code, run.seen) == (130, [])


@pytest.mark.asyncio
async def test_a_shell_that_skips_its_exit_action_runs_it_for_a_signal():
    session = make_session("echo bye")
    session.skips_exit_trap = True
    evaluator = Recorder(IOResult(stdout=b"bye\n"))
    assert await run_exit_trap(evaluator, session, 3) is None
    assert evaluator.calls == []
    session.fatal_signal, session.status_before_signal = 15, 0
    io = await run_exit_trap(evaluator, session, 3)
    assert io is not None
    assert (io.stdout, io.exit_code) == (b"bye\n", 143)


# bash leaves the shell it forked for an `if`, a loop, a `case` or a list
# without the EXIT action set there, unless a signal ends it. Pinned on bash
# 5.2.
@pytest.mark.parametrize(
    ("line", "out"),
    [
        ("if true; then trap 'echo bye' EXIT; echo a; fi | cat", "a\n"),
        ("for i in 1; do trap 'echo bye' EXIT; done | cat", ""),
        ("while trap 'echo bye' EXIT; do break; done >/f | cat", ""),
        ("case a in a) trap 'echo bye' EXIT; exit 3;; esac | cat", ""),
        ("true | if true; then trap 'echo bye' EXIT; fi", ""),
        ("if true; then trap 'echo bye' EXIT; fi & wait", ""),
        ("true && trap 'echo bye' EXIT & wait", ""),
        ("{ trap 'echo bye' EXIT; } | cat & wait", ""),
        ("{ trap 'echo bye' EXIT; } | cat", "bye\n"),
        ("{ trap 'echo bye' EXIT; } & wait", "bye\n"),
        ("( trap 'echo bye' EXIT ) | cat & wait", "bye\n"),
        (
            "true && { trap 'echo bye' EXIT; } </dev/null | cat & wait",
            "bye\n",
        ),
        ("f() { trap 'echo bye' EXIT; }; f | cat; f & wait", "bye\nbye\n"),
        ("trap 'echo bye' EXIT | cat", "bye\n"),
        ("if true; then ( trap 'echo bye' EXIT ); fi | cat", "bye\n"),
        ("if true; then { trap 'echo bye' EXIT; } | cat; fi | cat", "bye\n"),
        (
            "if true; then trap 'echo bye' EXIT; kill $BASHPID; sleep 1; fi"
            " | cat",
            "bye\n",
        ),
    ],
)
def test_a_shell_forked_for_a_compound_leaves_without_its_action(line, out):
    [(stdout, _, _)] = shell_lines(line)
    assert stdout == out


@pytest.mark.asyncio
async def test_a_queued_action_runs_first_with_the_status_a_fatal_signal_found():
    session = make_session("echo bye")
    session.signal_traps = {10: "echo usr1"}
    session.pending_signals = {10}
    session.fatal_signal, session.status_before_signal = 15, 4
    session.last_exit_code = 143
    run = Watcher(session, IOResult())
    with pytest.raises(ExitSignal) as raised:
        await run_signal_traps(run, session)
    assert raised.value.exit_code == 143
    assert [(line, status) for line, status, _ in run.seen] == [
        ("echo usr1", 4),
        ("echo bye", 4),
    ]


@pytest.mark.parametrize(
    "traced, inside, body, after",
    [
        (False, (None, None), (None, None), ("echo e", "echo r")),
        (False, (None, None), ("echo f", ""), ("echo f", "")),
        (True, ("echo e", "echo r"), (None, None), ("echo e", "echo r")),
    ],
)
def test_a_function_lifts_err_and_return_unless_traced(
    traced, inside, body, after
):
    session = make_session()
    session.err_trap, session.return_trap = "echo e", "echo r"
    session.shell_options.update(errtrace=traced, functrace=traced)
    lifted = lift_function_traps(session)
    assert (session.err_trap, session.return_trap) == inside
    if not traced:
        session.err_trap, session.return_trap = body
    restore_function_traps(session, lifted)
    assert (session.err_trap, session.return_trap) == after


@pytest.mark.parametrize(
    "lists, monitor, traps",
    [
        (True, False, {15: "", 2: ""}),
        (False, False, {15: "", 2: "echo i"}),
        (True, True, {15: "", 2: "echo i"}),
    ],
)
def test_a_job_that_runs_commands_lists_its_int_ignore(lists, monitor, traps):
    session = make_session()
    session.signal_traps = {15: "", 2: "echo i"}
    session.shell_options["monitor"] = monitor
    start_job_traps(session, lists)
    assert session.signal_traps == traps
    assert session.job_ignored == frozenset({2} if traps[2] == "" else ())


def test_a_shell_outside_the_jobs_process_drops_its_int_ignore():
    job = make_session()
    start_job_traps(job, True)
    start_job_traps(job, False)
    assert (job.signal_traps, job.job_ignored) == ({}, frozenset())
    child = make_session()
    start_job_traps(child, True)
    inherit_traps(child)
    assert (child.signal_traps, child.job_ignored) == ({}, frozenset())
    shell = make_session()
    start_job_traps(shell, True)
    clear_traps(shell)
    assert (shell.signal_traps, shell.entry_ignored) == ({}, frozenset())


def test_what_a_shell_ignores_passes_on_but_kill_and_stop():
    session = make_session()
    session.signal_traps = {9: "", 15: "", 19: "", 2: "", 10: "echo u"}
    session.job_ignored = frozenset({2})
    assert ignored_signals(session) == frozenset({15})


def test_only_a_shells_own_action_counts_as_its_own():
    session = make_session()
    session.signal_traps = {10: "echo u", 15: ""}
    assert [own_action(session, s) for s in (10, 15, 1)] == [
        True,
        False,
        False,
    ]
    session.signal_traps_inherited = True
    assert not own_action(session, 10)


# bash numbers an EXIT or signal action's lines from 1, $LINENO with them,
# where an ERR action keeps the line its command stands on.
@pytest.mark.asyncio
async def test_an_exit_or_signal_action_counts_its_own_lines():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(
        "echo a\n( trap 'nosuch1' EXIT; : )\n( trap 'echo L=$LINENO\n"
        "nosuch2' INT; kill -INT $BASHPID )\n( trap 'nosuch3' ERR; false )"
    )
    assert (await io.stdout_str(), await io.stderr_str(), io.exit_code) == (
        "a\nL=1\n",
        "bash: line 1: nosuch1: command not found\n"
        "bash: line 2: nosuch2: command not found\n"
        "bash: line 5: nosuch3: command not found\n",
        1,
    )
    await ws.close()


# A trap's action is one more command of its shell, so it reads what fd 0
# is by then, not what the construct was handed.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        (
            """echo hi | ( trap 'echo "[$(cat)]"' EXIT; exec < f; true )""",
            "[file]\n",
        ),
        (
            "echo hi | ( trap 'cat' EXIT; exec < f; exit 3 )",
            "file\n",
        ),
        (
            "echo hi | bash -c 'trap cat EXIT; exec < f'",
            "file\n",
        ),
        (
            'echo hi | { x=$(trap cat EXIT; exec < f); echo "[$x]"; }',
            "[file]\n",
        ),
        (
            """echo hi | { trap 'echo "[$(cat)]"' ERR; exec < f; false; }""",
            "[file]\n",
        ),
        (
            "echo hi | { trap cat ERR; exec < f; true | false; }",
            "file\n",
        ),
        (
            "echo hi | ( trap cat ERR; exec < f; false )",
            "file\n",
        ),
        (
            "echo hi | bash -c 'trap cat ERR; exec < f; false'",
            "file\n",
        ),
        ("echo hi | { trap cat EXIT; exec < f; }", "file\n"),
        ("echo hi | { trap cat EXIT; exec < f; echo ${nope?x}; }", "file\n"),
        (
            "f() { echo hi | { trap cat EXIT; exec < f; return 3; }; }; f",
            "file\n",
        ),
        ("echo hi | bash -c 'trap cat EXIT; exec < f; exit 3'", "file\n"),
        (
            "echo hi | bash -c 'set -e; trap cat EXIT; exec < f; false; :'",
            "file\n",
        ),
        ("echo hi | { trap cat ERR; exec < f && false; }", "file\n"),
        (
            """echo hi | { g() { trap 'echo "[$(cat)]"' RETURN; exec < f; }; g; }""",
            "[file]\n",
        ),
        (
            "echo hi | { trap 'cat; trap - RETURN' RETURN; source ./s; }",
            "file\n",
        ),
        # A pipeline stage's action gets what its commands left.
        (
            "printf '1\\n2\\n' | { trap cat EXIT; read q; echo $q; }",
            "1\n2\n",
        ),
        (
            "g() { trap cat EXIT; read q; echo $q; }; printf '1\\n2\\n' | g",
            "1\n2\n",
        ),
        (
            "printf '1\\n2\\n' | awk 'BEGIN{system(\"read x; echo $x\")} 1'",
            "1\n2\n",
        ),
        # A pipe attached after the `exec` still wins.
        ("exec < f; echo hi | { trap cat ERR; false; }", "hi\n"),
    ],
)
async def test_an_action_reads_what_exec_opened(line, expected):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /; echo file > f; echo 'exec < f' > s")
        assert await (await ws.shell(line)).stdout_str() == expected
    finally:
        await ws.close()
