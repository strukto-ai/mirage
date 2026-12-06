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
import gc
import sys

import pytest

from mirage.policy import Policy
from mirage.policy.mixin import SessionScopedMixin
from mirage.policy.types import CommandContext, Deny
from mirage.types import HiddenVars, Visibility
from mirage.utils.clock import ManualClock
from mirage.workspace import Workspace
from mirage.workspace.executor import control as control_module
from mirage.workspace.node import execute_node as execute_node_module
from mirage.workspace.session import task as task_module
from mirage.workspace.session.state import seed_var


@pytest.mark.asyncio
async def test_a_long_value_operator_pauses_where_a_cancel_lands(monkeypatch):
    ws = Workspace({}, max_env=None)
    pauses: list[int] = []

    async def turn() -> None:
        pauses.append(1)
        if len(pauses) == 1:
            line.cancel()
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob")
        monkeypatch.setattr(task_module, "task_turn", turn)
        line = asyncio.create_task(
            ws.shell("x=${X//+(?)/x}; touched=yes", env={"X": "a" * 2_000_000})
        )
        with pytest.raises(asyncio.CancelledError):
            await line
        assert 1 <= len(pauses) < 20
        monkeypatch.undo()
        result = await ws.shell('printf "%s\\n" "${touched-unset}"')
        assert await result.stdout_str() == "unset\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_short_value_operator_never_pauses(monkeypatch):
    ws = Workspace({})
    pauses: list[int] = []

    async def turn() -> None:
        pauses.append(1)

    monkeypatch.setattr(task_module, "task_turn", turn)
    try:
        result = await ws.shell('x=hello; echo "${x//l/L} ${x^^[lo]}"')
        assert await result.stdout_str() == "heLLo heLLO\n"
        assert pauses == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_changed_mid_task_hides_its_names(monkeypatch):
    ws = Workspace({}, max_env=None)
    session = ws.get_session(ws.default_session_id)
    hidden = Visibility(vars=HiddenVars(names=("TOKEN",)))

    async def turn() -> None:
        session.visibility = hidden
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob; TOKEN=t")
        seed_var(session, "X", "a" * 50_000)
        monkeypatch.setattr(task_module, "task_turn", turn)
        result = await ws.shell('x=${X//+(?)/x}; echo "${TOKEN-unset}"')
        assert session.visibility is hidden
        assert await result.stdout_str() == "unset\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_changed_mid_loop_hides_its_names_from_what_runs_next(
    monkeypatch,
):
    # A loop holds its shell for all its statements: the names a profile
    # taken on while it paused hides are hidden from the next statement.
    ws = Workspace({}, max_env=None)
    session = ws.get_session(ws.default_session_id)
    hidden = Visibility(vars=HiddenVars(names=("TOKEN",)))

    async def turn() -> None:
        session.visibility = hidden
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob; TOKEN=t")
        seed_var(session, "X", "a" * 50_000)
        monkeypatch.setattr(task_module, "task_turn", turn)
        result = await ws.shell(
            'for i in 1; do x=${X//+(?)/x}; echo "${TOKEN-unset}"; done'
        )
        assert await result.stdout_str() == "unset\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_changed_in_a_substitution_hides_its_names_after_it(
    monkeypatch,
):
    # A substitution runs on a copy of the shell: the names a profile taken
    # on while its body paused hides are hidden from the shell it ran for
    # too, before that shell's next statement reads them.
    ws = Workspace({}, max_env=None)
    session = ws.get_session(ws.default_session_id)
    hidden = Visibility(vars=HiddenVars(names=("TOKEN",)))

    async def turn() -> None:
        session.visibility = hidden
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob; TOKEN=t")
        seed_var(session, "X", "a" * 50_000)
        monkeypatch.setattr(task_module, "task_turn", turn)
        result = await ws.shell(
            'x=$(y=${X//+(?)/x}; echo r); echo "$x ${TOKEN-unset}"'
        )
        assert await result.stdout_str() == "r unset\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_signal_heard_mid_statement_runs_its_trap_before_the_next(
    monkeypatch,
):
    # A signal that arrives while a statement's expansion lets others run
    # has its trap run once that statement ends, before the next one.
    ws = Workspace({}, max_env=None)
    session = ws.get_session(ws.default_session_id)

    async def turn() -> None:
        if not session.signal_trap_running:
            session.pending_signals.add(10)
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob; trap 'flag=set' USR1")
        seed_var(session, "X", "a" * 50_000)
        monkeypatch.setattr(task_module, "task_turn", turn)
        result = await ws.shell('x=${X//+(?)/x}; echo "${flag-unset}"')
        assert await result.stdout_str() == "set\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_changed_as_a_trap_waits_hides_its_names_from_the_host(
    monkeypatch,
):
    # One pause can bring a profile and a signal at once: the host runs the
    # rest of the body after the trap, the profile's names hidden from it.
    ws = Workspace({}, max_env=None)
    session = ws.get_session(ws.default_session_id)
    hidden = Visibility(vars=HiddenVars(names=("TOKEN",)))

    async def turn() -> None:
        session.visibility = hidden
        if not session.signal_trap_running:
            session.pending_signals.add(10)
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob; TOKEN=t; trap : USR1")
        seed_var(session, "X", "a" * 50_000)
        monkeypatch.setattr(task_module, "task_turn", turn)
        result = await ws.shell(
            'for i in 1; do x=${X//+(?)/x}; echo "${TOKEN-unset}"; done'
        )
        assert await result.stdout_str() == "unset\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_changed_as_a_substitution_ends_hides_its_names_after(
    monkeypatch,
):
    # A profile taken on while a substitution's last statement paused hides
    # its names from the rest of the statement that holds it.
    ws = Workspace({}, max_env=None)
    session = ws.get_session(ws.default_session_id)
    hidden = Visibility(vars=HiddenVars(names=("TOKEN",)))

    async def turn() -> None:
        session.visibility = hidden
        await asyncio.sleep(0)

    try:
        await ws.shell("shopt -s extglob; TOKEN=t")
        seed_var(session, "X", "a" * 50_000)
        monkeypatch.setattr(task_module, "task_turn", turn)
        result = await ws.shell('echo "$(y=${X//+(?)/x})${TOKEN-unset}"')
        assert await result.stdout_str() == "unset\n"
    finally:
        await ws.close()


class _FlaggedSessions(Policy, SessionScopedMixin):
    def __init__(self, ws: Workspace) -> None:
        self.ws = ws

    async def wants_for(self, method: str, session_id: str) -> bool:
        return self.ws.get_session(session_id).env.get("FLAG") == "on"

    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        return None


@pytest.mark.asyncio
async def test_a_policy_reads_the_session_while_a_task_waits():
    ws = Workspace({}, max_env=None)
    ws.registry.policies.add(_FlaggedSessions(ws))
    try:
        await ws.shell("FLAG=on")
        result = await ws.shell(': "${Y:=$(echo x)}"; echo "${#Y}"')
        assert await result.stderr_str() == ""
        assert await result.stdout_str() == "1\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_nested_expansion_error_releases_the_native_task_on_its_thread(
    monkeypatch,
):
    ws = Workspace({})
    raised = []
    gc.collect()
    enabled = gc.isenabled()
    try:
        gc.disable()
        monkeypatch.setattr(sys, "unraisablehook", raised.append)
        result = await ws.shell("echo $(echo $((1/0)))")
        assert "division by 0" in await result.stderr_str()
        del result
        await asyncio.to_thread(gc.collect)
        assert raised == []
    finally:
        if enabled:
            gc.enable()
        await ws.close()


@pytest.mark.asyncio
async def test_a_substitution_brings_its_end_time_to_the_words_after_it():
    ws = Workspace({}, clock=ManualClock(1_000_000))
    try:
        io = await ws.shell('SECONDS=0; echo "$(sleep 3)$SECONDS"')
        assert await io.stdout_str() == "3\n"
    finally:
        await ws.close()


# The count an unassigned SECONDS reads starts with the session's shell,
# so a later top-level line counts on from it.
@pytest.mark.asyncio
async def test_seconds_counts_from_the_session_s_first_line():
    clock = ManualClock(1_000_000)
    ws = Workspace({}, clock=clock, system_time="2026-01-01T00:00:00Z")
    try:
        await ws.shell("true")
        clock.advance(5)
        io = await ws.shell("echo $SECONDS")
        assert await io.stdout_str() == "5\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_quick_loop_reads_the_clock_each_pause_brings(monkeypatch):
    # A loop that runs in the shell alone sees time go on: each pause the
    # host answers brings the clock it went on at.
    clock = ManualClock(1_000_000)
    ws = Workspace({}, clock=clock)

    async def turn() -> None:
        clock.advance(1)
        await asyncio.sleep(0)

    monkeypatch.setattr(task_module, "task_turn", turn)
    try:
        line = "SECONDS=0; i=0; while (( SECONDS < 1 )); do i=$((i+1)); done"
        io = await asyncio.wait_for(ws.shell(line + "; echo done"), 10)
        assert await io.stdout_str() == "done\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_trap_runs_while_a_quick_loop_spins():
    # The pause tells the loop a signal's trap waits, and the next list
    # runs on the host, which runs the trap.
    ws = Workspace({})
    try:
        # The subshell sets its trap before it sends the signal to itself,
        # so it waits on no clock.
        line = (
            "( trap 'stop=1' USR1; stop=0; n=0; me=$BASHPID; "
            "kill -USR1 $me & while (( !stop )); do n=$((n+1)); done; "
            'wait; echo stopped ); echo "done:$?"'
        )
        io = await asyncio.wait_for(ws.shell(line), 10)
        assert await io.stdout_str() == "stopped\ndone:0\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_failed_admission_stops_the_loop_it_was_asked_for(monkeypatch):
    # A host that fails to admit a test answers as a failed run does: the
    # construct stops, nothing after the test runs, and the failure is the
    # line's.
    ws = Workspace({})

    async def fails(*args, **kwargs):
        raise RuntimeError("no gate")

    try:
        monkeypatch.setattr(execute_node_module, "loop_command_held", fails)
        io = await ws.shell(
            "i=0; while [ $i -lt 3 ]; do i=$((i+1)); done; echo after"
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "",
            "no gate\n",
        )
        assert io.exit_code == 1
        monkeypatch.undo()
        io = await ws.shell("echo $i")
        assert await io.stdout_str() == "0\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_what_a_loop_writes_itself_lands_where_its_statements_write():
    # echo and printf run in the shell, and what they write lands in order
    # with what the host runs: through a pipe, a capture, a job's console
    # and the line's own output, stderr kept in its place.
    ws = Workspace({})
    lines = {
        "for i in $(seq 40); do echo $i; done | wc -l": "40\n",
        "x=$(for i in 1 2 3; do printf '%s,' $i; done); echo $x": "1,2,3,\n",
        "for i in 1 2; do echo $i; done & wait": "1\n2\n",
        "for i in 1 2; do echo a$i; echo b$i >&2; done 2>&1": "a1\nb1\na2\nb2\n",
        "printf '%s\\n' x y | while read l; do echo \"<$l>\"; done": "<x>\n<y>\n",
        "for i in 1; do :; true; false; done; echo $?": "1\n",
        "for i in 1; do echo -e 'a\\tb'; printf '%d\\n' 07; done": "a\tb\n7\n",
    }
    try:
        for line, expected in lines.items():
            io = await asyncio.wait_for(ws.shell(line), 10)
            assert await io.stdout_str() == expected, line
            assert await io.stderr_str() == "", line
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_loop_runs_a_function_call_itself(monkeypatch):
    # The body runs in the shell on the call's words: no list goes to the
    # host, and `$_` holds the call's last word after it.
    ws = Workspace({})
    runs: list[tuple] = []
    run = control_module._ConstructHost.run

    async def recording(self, *args):
        runs.append(args)
        return await run(self, *args)

    try:
        monkeypatch.setattr(control_module._ConstructHost, "run", recording)
        io = await ws.shell(
            'f() { r=$(( $1 * 2 )); echo "$#:$1:$*"; }; '
            'for i in 1 2; do f $i z; done; echo "$r:$_"'
        )
        assert await io.stdout_str() == "2:1:1 z\n2:2:2 z\n4:z\n"
        assert runs == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_loop_reads_the_lines_that_arrived_itself(monkeypatch):
    # The host runs the first read, which waits for the input, and the last,
    # which finds its end; the shell takes the lines between.
    ws = Workspace({})
    runs: list[int] = []
    run = control_module._ConstructHost.run

    async def recording(self, *args):
        runs.append(args[0])
        return await run(self, *args)

    try:
        monkeypatch.setattr(control_module._ConstructHost, "run", recording)
        io = await ws.shell(
            "printf '%s\\n' 'a 1 x' 'b 2' '' 'c 3' | "
            'while read k v; do echo "$k=$v"; done'
        )
        assert await io.stdout_str() == "a=1 x\nb=2\n=\nc=3\n"
        assert runs == [0, 0]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_loop_runs_a_substitution_itself(monkeypatch):
    # Its statements run in a child shell, so nothing they assign is seen
    # after it; one that cannot run there sends the whole statement to the
    # host.
    ws = Workspace({})
    runs: list[int] = []
    run = control_module._ConstructHost.run

    async def recording(self, *args):
        runs.append(args[3])
        return await run(self, *args)

    try:
        monkeypatch.setattr(control_module._ConstructHost, "run", recording)
        io = await ws.shell(
            "f() { n=$(( $1 * 2 )); echo $n; }; n=0; "
            'for i in 1 2; do x=$(f $i); echo "$n $x $(false) $?"; done'
        )
        assert await io.stdout_str() == "0 2  1\n0 4  1\n"
        assert runs == []
        io = await ws.shell("for i in 1; do x=$(echo $i | cat); done; echo $x")
        assert await io.stdout_str() == "1\n"
        assert runs == [0]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_call_runs_whole_when_its_body_needs_the_host(monkeypatch):
    # A word that expands to a pattern sends the call to the host, what the
    # statements before it did in the loop undone.
    ws = Workspace({})
    runs: list[tuple] = []
    run = control_module._ConstructHost.run

    async def recording(self, *args):
        runs.append(args)
        return await run(self, *args)

    try:
        monkeypatch.setattr(control_module._ConstructHost, "run", recording)
        io = await ws.shell(
            "f() { n=$(( n + 1 )); x=$1; echo $x; y=$#; }; "
            "for i in 'q*'; do f \"$i\" b; done; echo $n $x $y"
        )
        assert await io.stdout_str() == "q*\n1 q* 2\n"
        assert [args[3] for args in runs] == [0]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_loop_whose_reader_left_stops_at_its_next_landing():
    # Nothing but the pipe ends the loop: once head has its line, the next
    # landing finds the reader gone, as bash's loop dies of SIGPIPE.
    ws = Workspace({})
    try:
        io = await asyncio.wait_for(
            ws.shell(
                'while :; do echo y; done | head -n 1; echo "${PIPESTATUS[@]}"'
            ),
            10,
        )
        assert await io.stdout_str() == "y\n141 0\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_session_reads_as_the_loop_left_it_while_its_output_lands(
    monkeypatch,
):
    ws = Workspace({})
    seen: list[str | None] = []
    land = control_module._ConstructHost.land

    async def reading(self, stdout: bytes) -> None:
        seen.append(ws.get_session(self.session.session_id).env.get("v"))
        await land(self, stdout)

    try:
        await ws.shell("export v=0")
        monkeypatch.setattr(control_module._ConstructHost, "land", reading)
        io = await ws.shell("for v in $(seq 20); do echo $v; done; echo end")
        assert (await io.stdout_str()).splitlines()[-2:] == ["20", "end"]
        assert seen == ["16", "20"]
    finally:
        await ws.close()
