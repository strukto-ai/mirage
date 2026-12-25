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

from mirage import RAMVFS, MountMode, Workspace
from mirage.io import IOResult
from mirage.io.errors import PipeClosed
from mirage.shell.console import Channel, Terminal
from mirage.shell.errors import ExitSignal
from mirage.shell.parse.parse import parse
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor import control
from mirage.workspace.executor.statement import StatementRecorder
from mirage.workspace.node import execute_node, program
from mirage.workspace.session import SessionState


async def _no_dispatch(*_args, **_kwargs):
    raise AssertionError("dispatch should not have been called")


async def _workspace() -> Workspace:
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /data/sub")
    await ws.shell("echo hi > /data/sub/x.txt")
    await ws.shell("cd /data")
    return ws


@pytest.mark.asyncio
async def test_drain_error_respells_relative_operand():
    # cat of a directory errors on the first lazy pull, past the eager
    # chokepoint; the drain must still report the operand as typed.
    ws = await _workspace()
    io = await ws.shell("cat sub")
    assert io.exit_code == 1
    err = (io.stderr or b"").decode()
    assert err.startswith("cat: sub: ")


@pytest.mark.asyncio
async def test_drain_error_keeps_absolute_operand():
    ws = await _workspace()
    io = await ws.shell("cat /data/sub")
    assert io.exit_code == 1
    err = (io.stderr or b"").decode()
    assert err.startswith("cat: /data/sub: ")


@pytest.mark.asyncio
async def test_eager_error_respells_relative_operand():
    ws = await _workspace()
    io = await ws.shell("cat sub/missing.txt")
    assert io.exit_code == 1
    assert (io.stderr or b"").decode() == (
        "cat: sub/missing.txt: No such file or directory\n"
    )


@pytest.mark.asyncio
async def test_a_quick_line_runs_on_the_shell_and_hands_back_what_it_cannot(
    monkeypatch,
):
    # A line of quick statements runs on the shell; `read` with no line
    # ready goes back mid-line, and the line's own loop runs on from it,
    # what ran before kept in its place.
    handed: list[int | None] = []
    real = execute_node.handle_line

    async def spy(*args, **kwargs):
        ran = await real(*args, **kwargs)
        handed.append(ran[3])
        return ran

    monkeypatch.setattr(execute_node, "handle_line", spy)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        whole = await ws.shell('x=1; echo "a$x"; [ $x = 1 ]; echo $?')
        part = await ws.shell("echo b; read r; echo c$? $x")
        assert handed == [None, 1]
        assert (whole.stdout, whole.exit_code) == (b"a1\n0\n", 0)
        assert (part.stdout, part.exit_code) == (b"b\nc1 1\n", 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_program_line_runs_its_head_as_the_program():
    # `env` and `xargs` exec their command, so the line they run is no
    # shell's: printf there is the program, which warns of what is left.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        for line in ("env printf 'x\\n' a", "echo a | xargs printf 'x\\n'"):
            io = await ws.shell(line)
            assert io.stdout == b"x\n", line
            assert b"excess arguments" in (io.stderr or b""), line
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_signal_that_waits_runs_the_line_statement_by_statement():
    # A signal that arrived before the line waits for its first statement
    # to end, so the shell does not take the line: the action's `exit`
    # ends it there, `b` never runs, and the EXIT action does.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("trap 'exit 7' USR1; trap 'echo EXIT' EXIT")
        ws.get_session(ws.default_session_id).pending_signals.add(10)
        io = await ws.shell("echo a; echo b")
        assert (io.stdout, io.stderr, io.exit_code) == (b"a\nEXIT\n", None, 7)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_exit_in_a_trap_after_a_line_on_the_shell_ends_the_shell(
    monkeypatch,
):
    # A signal that arrives while the shell runs the line has its action
    # run once the shell hands the line back; an `exit` there ends the
    # shell as it does after any statement, the EXIT action included.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    statements = control._statements

    def arriving(session, lists):
        session.pending_signals.add(10)
        return statements(session, lists)

    try:
        await ws.shell("trap 'exit 7' USR1; trap 'echo EXIT' EXIT")
        monkeypatch.setattr(control, "_statements", arriving)
        io = await ws.shell("echo a; echo b")
        assert (io.stdout, io.stderr, io.exit_code) == (
            b"a\nb\nEXIT\n",
            None,
            7,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, out, err, status",
    [
        (
            "trap 'echo T; exit 7' USR1; trap 'echo EXIT' EXIT; "
            "kill -USR1 $$; echo a",
            "T\nEXIT\n",
            "",
            7,
        ),
        (
            "trap 'echo T >&2; exit 7' USR1; trap 'echo EXIT >&2' EXIT; "
            "kill -USR1 $$",
            "",
            "T\nEXIT\n",
            7,
        ),
        (
            "trap 'echo E >&2' EXIT; exit foo",
            "",
            "bash: line 1: exit: foo: numeric argument required\nE\n",
            2,
        ),
        (
            "(trap 'echo E >&2' EXIT; exit foo) 2>&1",
            "bash: line 1: exit: foo: numeric argument required\nE\n",
            "",
            2,
        ),
        (
            "(trap 'echo T >&2; exit 7' USR1; trap 'echo EXIT >&2' EXIT; "
            "kill -USR1 $BASHPID) 2>&1",
            "T\nEXIT\n",
            "",
            7,
        ),
    ],
)
async def test_an_exit_lands_what_it_wrote_before_the_exit_action_runs(
    line, out, err, status
):
    # A trap action's output and exit's own diagnostic go out first, then
    # the EXIT action writes, as bash orders them.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert await io.stdout_str() == out
        assert await io.stderr_str() == err
        assert io.exit_code == status
    finally:
        await ws.close()


class _StdoutGone(Terminal):
    """A screen whose stdout reader left: a write there meets a closed
    pipe, one to stderr lands."""

    async def emit(self, channel: Channel, data: bytes) -> None:
        if channel == Channel.STDOUT:
            raise PipeClosed()
        await super().emit(channel, data)


@pytest.mark.asyncio
async def test_an_exit_whose_output_meets_a_closed_pipe_runs_the_exit_action():
    # The write ends the shell with SIGPIPE, which runs the EXIT action
    # before it dies of it, as bash does.
    session = SessionState(session_id="s1")
    session.exit_trap = "echo CLEAN >&2"
    ran: list[str] = []

    async def run(line: str, **kwargs) -> IOResult:
        ran.append(line)
        return IOResult()

    with pytest.raises(PipeClosed):
        await program._unwound(
            ExitSignal(7, stdout=b"T\n"),
            parse("exit 7"),
            EvaluationContext(session),
            None,
            None,
            StatementRecorder(session, _StdoutGone(), None, _no_dispatch),
            False,
            run,
            [],
            IOResult(),
        )
    assert ran == ["echo CLEAN >&2"]
