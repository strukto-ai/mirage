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

from collections.abc import AsyncIterator
from dataclasses import dataclass
from functools import partial
from types import SimpleNamespace

import pytest

from mirage.commands.config import command
from mirage.commands.spec import SPECS
from mirage.execution.job import JobTable
from mirage.io import IOResult
from mirage.io.stream import yield_bytes
from mirage.io.types import materialize
from mirage.shell.errors import ExitSignal
from mirage.shell.parse.parse import parse
from mirage.shell.types import NodeType as NT
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor import control as control_module
from mirage.workspace.executor.control import (
    ContinueSignal,
    _absorbed,
    carried,
    execute_body,
    handle_while,
    quick_line,
    take_stdout,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode


@dataclass
class FakeNode:
    text: str
    type: str = "command"
    next_sibling: "FakeNode | None" = None


def node(text: str) -> FakeNode:
    return FakeNode(text=text)


async def no_line(*_args, **_kw):
    raise AssertionError("nothing to run")


async def no_test(*_args, **_kw) -> tuple[bool, bool]:
    return False, True


def runner(execute, sess: SessionState):
    return partial(
        execute_body,
        ExecuteNodeDeps(
            None, SimpleNamespace(decisions=None), None, JobTable(), no_line
        ),
        execute,
        context=EvaluationContext(sess),
        stdin=None,
        call_stack=None,
    )


def result(stdout=None, exit_code=0):
    return stdout, IOResult(exit_code=exit_code), ExecutionNode()


@pytest.mark.asyncio
async def test_while_stops_at_a_set_e_failure_in_its_body():
    turns = 0

    async def execute(n, *_args):
        nonlocal turns
        if n.text == "cond":
            return result()
        turns += 1
        assert turns < 3
        return result(exit_code=1)

    sess = SessionState(session_id="test")
    sess.shell_options["errexit"] = True
    _, io, _ = await handle_while(
        runner(execute, sess),
        [node("cond")],
        [node("body")],
        EvaluationContext(sess),
        no_line,
        None,
        False,
        no_test,
        no_line,
    )
    assert (turns, io.exit_code) == (1, 1)


@pytest.mark.asyncio
async def test_a_continue_with_no_output_adds_nothing_to_the_loop():
    kept: list = []
    await _absorbed(ContinueSignal(), kept, IOResult())
    assert kept == []


@pytest.mark.asyncio
async def test_while_runs_until_its_condition_fails():
    turns = 0

    async def execute(n, *_args):
        nonlocal turns
        if n.text != "cond":
            return result()
        turns += 1
        return result(exit_code=0 if turns <= 10001 else 1)

    sess = SessionState(session_id="test")
    _, io, _ = await handle_while(
        runner(execute, sess),
        [node("cond")],
        [node("body")],
        EvaluationContext(sess),
        no_line,
        None,
        False,
        no_test,
        no_line,
    )
    assert turns == 10002
    assert await materialize(io.stderr) == b""


@pytest.mark.asyncio
async def test_take_stdout_hands_on_a_stream_unread() -> None:
    # An exec'd program's returned output reaches the redirects it ran
    # under as it is read; only an EXIT action's output at its end is cut
    # off, which needs the whole of it.
    async def written() -> AsyncIterator[bytes]:
        yield b"out\n"

    stream = written()
    sig = ExitSignal(0, stdout=stream)
    sig.unrouted = True
    assert await take_stdout(sig) is stream
    assert sig.stdout is None
    left = ExitSignal(0, stdout=b"out\nbye\n")
    left.unrouted, left.cleanup = True, b"bye\n"
    assert await take_stdout(left) == b"out\n"
    assert left.stdout == b"bye\n"


@pytest.mark.asyncio
async def test_carried_chains_an_exit_after_the_output_before_it() -> None:
    async def written() -> AsyncIterator[bytes]:
        yield b"program\n"

    left = await carried(
        ExitSignal(3, stdout=written()),
        b"before\n",
        IOResult(stderr=b"said\n"),
    )
    assert isinstance(left, ExitSignal)
    assert await materialize(left.stdout) == b"before\nprogram\n"
    assert (left.exit_code, left.stderr) == (3, b"said\n")


def statements(line: str) -> list:
    return [c for c in parse(line).named_children if c.type != NT.COMMENT]


@pytest.mark.asyncio
async def test_a_line_runs_on_the_shell_only_when_it_runs_every_statement():
    # The shell takes a line whose statements it runs itself, the host
    # running nothing inside them: no `if` or `case`, whose lists the host
    # may run, no `( )`, which the host forks, no `return` outside a
    # function, no format printf cannot write, no call whose body runs a
    # program, and nothing under an option or an ERR action that has the
    # host watch every statement.
    ws = Workspace({})
    session = ws.get_session(ws.default_session_id)
    try:
        await ws.shell("f() { echo $1; }; g() { cat /x; }")
        for line in ("echo a; x=1; [ $x = 1 ]", "f a; echo $(f b)"):
            assert quick_line(session, statements(line)), line
        for line in (
            "(true)",
            "if [ a ]; then echo t; fi",
            "return 1",
            "printf '%5s' a",
            "g",
            "echo a | cat",
            "cd /",
        ):
            assert not quick_line(session, statements(line)), line
        await ws.shell("trap 'echo E' ERR")
        assert not quick_line(session, statements("echo a"))
        await ws.shell("trap - ERR; set -u")
        assert not quick_line(session, statements("echo a"))
    finally:
        await ws.close()


async def _host_runs(
    monkeypatch: pytest.MonkeyPatch, ws: Workspace, line: str
) -> tuple[str, list[int]]:
    """What a line wrote, and each list the shell handed to the host."""
    runs: list[int] = []
    run = control_module._ConstructHost.run

    async def recording(self, *args):
        runs.append(args[0])
        return await run(self, *args)

    monkeypatch.setattr(control_module._ConstructHost, "run", recording)
    io = await ws.shell(line)
    return await io.stdout_str(), runs


@pytest.mark.asyncio
async def test_a_loop_runs_a_pipeline_of_filters_itself(monkeypatch):
    # Each stage after the first runs as the stream its filter names, and
    # the loop leaves the last pipeline's statuses in PIPESTATUS.
    ws = Workspace({})
    try:
        out, runs = await _host_runs(
            monkeypatch,
            ws,
            "for i in a,1 b,21; do echo $i | cut -d, -f2 | sed s/1/x/ | "
            'tr x y; done; echo "${PIPESTATUS[*]}"',
        )
        assert out == "y\n2y\n0 0 0 0\n"
        assert runs == []
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("vfs", ["ram", None])
async def test_a_filter_a_mount_registers_of_its_own_runs_on_the_host(
    monkeypatch, vfs
):
    # The stream is the generic's, so a backend's own sed takes the stage
    # back to the host, which runs it, whatever it says of its backend.
    @command("sed", vfs=vfs, spec=SPECS["sed"])
    async def own_sed(accessor, paths, texts, opts):
        return yield_bytes(b"own\n"), IOResult()

    ws = Workspace({"/": RAMVFS()}, mode="exec")
    ws.mount("/").register_commands([own_sed])
    try:
        out, runs = await _host_runs(
            monkeypatch, ws, "for i in 1; do echo $i | sed p; done"
        )
        assert out == "own\n"
        assert runs == [0]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_filter_a_mount_reads_with_a_grammar_of_its_own_runs_on_the_host(
    monkeypatch,
):
    # A filetype's own sed brings the grammar the line is read with, which
    # may make a word a path, so the host reads the line.
    @command("sed", vfs="ram", filetype=".txt", spec=SPECS["cat"])
    async def own_sed(accessor, paths, texts, opts):
        return yield_bytes(b"own\n"), IOResult()

    ws = Workspace({"/": RAMVFS()}, mode="exec")
    ws.mount("/").register_commands([own_sed])
    try:
        _, runs = await _host_runs(
            monkeypatch, ws, "for i in 1; do echo $i | sed p; done"
        )
        assert runs == [0]
    finally:
        await ws.close()
