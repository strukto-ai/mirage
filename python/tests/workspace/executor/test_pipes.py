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
import sys

import pytest

from mirage import Action, Mount, Policy, WritePolicy
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.context import current_caller
from mirage.execution.job import JobTable
from mirage.io import IOResult
from mirage.io.errors import LineEnded, PipeClosed
from mirage.io.types import materialize
from mirage.machine.constants import stop_signal
from mirage.policy import CommandResultContext
from mirage.shell.console import Channel, JobConsole
from mirage.shell.console.pipe import PipeConsole
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.pipes import handle_pipe, handle_subshell
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode
from tests.fixtures.shell_lines import shell_lines
from tests.sim.loop import run as run_in_virtual_time


class FakeNode:
    def __init__(self, text: str):
        self.id = id(self)
        self.text = text
        self.is_named = True
        self.type = "command"
        self.next_sibling = None
        self.named_children: list[FakeNode] = []

    def child_by_field_name(self, _name: str) -> None:
        return None


async def no_line(*_args, **_kw):
    raise AssertionError("nothing to run")


async def no_dispatch(*_args, **_kw):
    raise AssertionError("dispatch should not have been called")


def bare_deps() -> ExecuteNodeDeps:
    """A real registry, namespace and job table over one RAM mount, with
    a dispatcher and an entry point that fail the test if called."""
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    return ExecuteNodeDeps(
        dispatch=no_dispatch,
        registry=registry,
        namespace=Namespace(registry),
        job_table=JobTable(),
        entry=no_line,
    )


@pytest.mark.asyncio
async def test_handle_pipe_passes_empty_stdin_when_left_returns_none():
    calls: list[dict] = []

    async def execute_node(nd, _session, stdin, _call_stack=None, **kwargs):
        stdin_was_none = stdin is None
        materialized = await materialize(stdin)
        calls.append(
            {
                "text": nd.text,
                "stdin_was_none": stdin_was_none,
                "stdin_bytes": materialized,
            }
        )
        if nd.text == "left":
            return (
                None,
                IOResult(stderr=b"boom", exit_code=1),
                ExecutionNode(command=nd.text, exit_code=1),
            )
        return (
            b"right-out",
            IOResult(exit_code=0),
            ExecutionNode(command=nd.text, exit_code=0),
        )

    await handle_pipe(
        execute_node,
        [FakeNode("left"), FakeNode("right")],
        EvaluationContext(SessionState(session_id="t")),
        no_dispatch,
        None,
    )
    right = next(c for c in calls if c["text"] == "right")
    assert right["stdin_was_none"] is False
    assert right["stdin_bytes"] == b""


@pytest.mark.asyncio
async def test_handle_pipe_threads_stdout_to_next_stdin():
    seen: list[bytes] = []

    async def execute_node(nd, _session, stdin, _call_stack=None, **kwargs):
        seen.append(await materialize(stdin))
        return (
            f"{nd.text}-out".encode(),
            IOResult(exit_code=0),
            ExecutionNode(command=nd.text, exit_code=0),
        )

    await handle_pipe(
        execute_node,
        [FakeNode("a"), FakeNode("b")],
        EvaluationContext(SessionState(session_id="t")),
        no_dispatch,
        None,
    )
    assert seen[0] == b""
    assert seen[1] == b"a-out"


@pytest.mark.asyncio
async def test_handle_subshell_seeds_last_exit_code_between_children():
    session = SessionState(session_id="t")
    session.last_exit_code = 0
    seen: list[int] = []

    async def execute_node(nd, sess, _stdin, _call_stack=None, **kwargs):
        seen.append(sess.session.last_exit_code)
        code = 7 if nd.text == "a" else 0
        return (
            b"",
            IOResult(exit_code=code),
            ExecutionNode(command=nd.text, exit_code=code),
        )

    await handle_subshell(
        bare_deps(),
        execute_node,
        [FakeNode("a"), FakeNode("b")],
        child_context(EvaluationContext(session)),
        None,
    )
    assert seen == [0, 7]
    assert session.last_exit_code == 0


@pytest.mark.asyncio
async def test_each_segment_sees_the_status_the_pipeline_started_with():
    session = SessionState(session_id="t")
    session.last_exit_code = 1
    seen: list[int] = []

    async def execute_node(nd, sess, _stdin, _call_stack=None, **kwargs):
        seen.append(sess.session.last_exit_code)
        # An inner statement of a compound segment lands its own status.
        sess.session.last_exit_code = 0
        return (
            b"",
            IOResult(exit_code=0),
            ExecutionNode(command=nd.text, exit_code=0),
        )

    await handle_pipe(
        execute_node,
        [FakeNode("a"), FakeNode("b")],
        EvaluationContext(session),
        no_dispatch,
        None,
    )
    assert seen == [1, 1]


@pytest.mark.asyncio
async def test_a_segment_expands_the_pre_pipeline_status():
    # bash 5.2: each segment is a child of the shell as it stood before
    # the pipeline, so `$?` is the pre-pipeline status even after a
    # sibling segment ran a compound command or a function.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        for line in (
            "false; { true; } | echo $?",
            "f() { true; }; false; f | echo $?",
            "false; true | echo $?",
        ):
            io = await ws.shell(line)
            assert (await io.stdout_str(), io.exit_code) == ("1\n", 0), line
        io = await ws.shell("false; { false; } | true; echo $?")
        assert await io.stdout_str() == "0\n"
    finally:
        await ws.close()


# A pipeline's stage is a process of its own, which a signal stops whole: in
# a job, whose shell ignores INT, an INT to the group stops the stage, so
# what the stage runs learns the signal it was stopped with.
def test_a_stage_in_a_job_is_stopped_with_the_groups_signal():
    seen: list[int | None] = []

    async def hang(client, paths, texts, ctx) -> tuple[None, IOResult]:
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            seen.append(stop_signal(current_caller().process))
            raise
        return None, IOResult()

    async def run() -> str:
        ws = Workspace(
            {"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
        )
        ws.register_cli(
            "hang",
            CLI(
                spec=CommandSpec(name="hang"),
                handlers={"": CLIHandler(fn=hang)},
            ),
        )
        try:
            io = await ws.shell(
                "timeout -s INT 0.2 bash -c "
                "'{ seq 1 | hang; echo ${PIPESTATUS[@]} > /m/p; } & wait'; "
                "sleep 0.2; cat /m/p"
            )
            return await io.stdout_str()
        finally:
            await ws.close()

    assert run_in_virtual_time(run())[0] == "0 130\n"
    assert seen == [2]


@pytest.mark.asyncio
async def test_a_stage_stderr_streams_as_it_is_written():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    execution = await ws.shell(
        "{ echo e1 >&2; echo o1; } | cat; echo o2", stream=True
    )
    async with execution:
        events = [(e.stream, e.data) async for e in execution.events]
        await execution.wait()
    await ws.close()
    assert events == [
        ("stderr", b"e1\n"),
        ("stdout", b"o1\n"),
        ("stdout", b"o2\n"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stage",
    [
        "{ echo 1; echo e >&2; echo 3; }",
        "( echo 1; echo e >&2; echo 3 )",
        "{ cat /dev/null; echo 1; echo e >&2; echo 3; }",
        "while :; do echo 1; echo e >&2; echo 3; break; done",
    ],
)
async def test_the_last_stage_keeps_its_stdout_and_stderr_in_order(stage):
    # The last stage writes to the shell's own fds as bash's does, so under
    # a `2>&1` around the pipeline what it prints keeps its order (bash
    # 5.2.37 on debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("{ true | " + stage + "; } 2>&1")
        assert await io.stdout_str() == "1\ne\n3\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_last_stage_s_stderr_waits_for_no_reader_downstream():
    # The stage's stderr waits only until its stdout has been handed on,
    # never until the outer reader asks for more: that reader waits for a
    # file the stage writes after its stderr (bash 5.2.37 on
    # debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(
            ws.shell(
                "{ true | { echo x; echo err >&2; : > /ready; }; }"
                " | { read x; until [ -e /ready ]; do sleep 0.01; done;"
                ' echo "got $x"; }'
            ),
            10,
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "got x\n",
            "err\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("group", "said"),
    [
        ('yes; seq 3 | cat; echo "st=$?" >&2', "st=141\n"),
        (
            'yes; bash -c \'seq 3 | cat; echo "st=$?" >&2\'; echo "o=$?" >&2',
            "st=141\no=0\n",
        ),
        (
            'yes; ( seq 3 | cat; echo "st=$?" >&2 ); echo "o=$?" >&2',
            "st=141\no=0\n",
        ),
        ('yes; seq 3 | echo hi; echo "st=$?" >&2', "st=141\n"),
        ('yes; seq 3 | true; echo "st=$?" >&2', "st=0\n"),
        (
            "trap '' PIPE; yes 2>/dev/null; seq 3 | cat; echo \"st=$?\" >&2",
            "cat: write error: Broken pipe\nst=1\n",
        ),
    ],
)
async def test_a_pipeline_whose_reader_left_ends_alone(group, said):
    # The last stage writes to the shell's own stdout, so once its reader
    # has left (yes died of it first) the stage dies of SIGPIPE, or fails
    # its write with PIPE ignored, and the shell goes on (bash 5.2.37 on
    # debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            f'{{ {group}; }} | head -n1 >/dev/null; echo "${{PIPESTATUS[*]}}"'
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "0 0\n",
            said,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("last", "status", "said"),
    [("echo x", "141 0", ""), ("cat", "0 0", "survived\n")],
)
async def test_lastpipe_s_last_stage_writes_as_its_shell(last, status, said):
    # Under lastpipe the shell runs the last stage itself: a builtin there
    # writes as the shell, which the closed pipe ends, and a program it
    # runs dies alone (bash 5.2.37 on debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            f"{{ shopt -s lastpipe; yes; printf '' | {last};"
            " echo survived >&2; } | head -n1 >/dev/null;"
            ' echo "${PIPESTATUS[*]}"'
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            f"{status}\n",
            said,
        )
    finally:
        await ws.close()


class _LeftBeforeTaking(JobConsole):
    """Where a pipeline writes, its reader gone before it takes a write."""

    def __init__(self, refusal: PipeClosed) -> None:
        super().__init__()
        self.refusal = refusal

    async def emit(self, channel: Channel, data: bytes) -> None:
        if channel == Channel.STDOUT:
            raise self.refusal
        await super().emit(channel, data)


RUNNING = "[1]+  Running                 sleep 100 &\n"
OWN = "[1]+  Running                 sleep 1 &\n"


# Each line comes after `sleep 100 &` on a line of its own, and before `jobs`
# on another. bash forks a stage with none of its shell's jobs, so nothing it
# runs waits for them or reaches them. A stage that is one command still lists
# them while its words expand, a `<( )` among them for as long as it runs, and
# as it runs when it is `jobs`. The last stage under `lastpipe` is the shell
# itself.
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("{ sleep 1 & wait; jobs; echo x; } | cat", "x\n" + RUNNING),
        ("f() { sleep 1 & wait; jobs; echo x; }; f | cat", "x\n" + RUNNING),
        ("true | { sleep 1 & jobs; wait; }", OWN + RUNNING),
        ("true | { sleep 1 & jobs; wait; } 2>&1 | cat", OWN + RUNNING),
        ("{ sleep 1 & jobs; wait; } 2>/dev/null |& cat", OWN + RUNNING),
        ("{ sleep 1 & jobs | cat; } | cat", OWN + RUNNING),
        ("{ trap wait EXIT; sleep 1 & jobs; } | cat", OWN + RUNNING),
        (
            "{ sleep 9 >/dev/null & } | cat; wait %2; echo $?",
            "127\n" + RUNNING,
        ),
        (
            "wait | cat; wait %1 | cat; echo ${PIPESTATUS[0]}",
            "127\n" + RUNNING,
        ),
        (
            "{ wait -n; echo $?; wait $!; echo $?; } | cat",
            "127\n127\n" + RUNNING,
        ),
        ("{ disown -a; kill %1; echo $?; } | cat", "1\n" + RUNNING),
        ("eval jobs | cat; { jobs 2>&1; } |& cat", RUNNING),
        ("jobs | cat; command jobs 2>&1 | cat; j=jobs; $j | cat", RUNNING * 4),
        ("jobs -n | cat; jobs -n", RUNNING * 3),
        ('echo "$(jobs)" | cat; cat <<< "$(jobs)" | cat', RUNNING * 3),
        ('f() { echo "$1"; jobs; }; f "$(jobs)" | cat', RUNNING * 2),
        ('f() { cat "$1"; }; f <(sleep 1; jobs) | cat', RUNNING * 2),
        (
            'f() { sleep 1 & cat "$1"; }; f <(sleep 2; jobs) | cat',
            RUNNING * 2,
        ),
        ("eval cat <(sleep 1; jobs) | cat", RUNNING * 2),
        (
            'f() { :; }; : | f > "/x$(jobs | wc -l)" | cat; echo /x*',
            "/x0\n" + RUNNING,
        ),
        ('for x in "<$(jobs)>"; do echo "$x"; done | cat', "<>\n" + RUNNING),
        ("shopt -s lastpipe; true | { wait; echo x; }", "x\n"),
        ("shopt -s lastpipe; true | disown -a", ""),
    ],
)
def test_a_stage_knows_only_the_jobs_it_started(line, said):
    async def run() -> str:
        ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
        out = ""
        try:
            for text in ("sleep 100 &", line, "jobs"):
                out += await (await ws.shell(text)).stdout_str()
        finally:
            await ws.close()
        return out

    assert run_in_virtual_time(run())[0] == said


async def _writes_x(nd, _session, _stdin, _call_stack=None, **kwargs):
    """A stage that writes `x` and exits 0."""
    return (
        b"x",
        IOResult(exit_code=0),
        ExecutionNode(command=nd.text, exit_code=0),
    )


@pytest.mark.asyncio
async def test_a_reader_that_left_drops_what_the_last_stage_wrote():
    # The last stage wrote before the pipeline's reader left, which drops
    # it as a kernel pipe drops what its reader never read: the pipeline
    # ends with the stage's own status and its shell goes on. A line that
    # ended beneath the write ends the pipeline with it.
    stdout, io, _ = await handle_pipe(
        _writes_x,
        [FakeNode("a"), FakeNode("b")],
        EvaluationContext(SessionState(session_id="t")),
        no_dispatch,
        None,
        sink=_LeftBeforeTaking(PipeClosed()),
    )
    assert (stdout, io.exit_code) == (None, 0)
    with pytest.raises(LineEnded):
        await handle_pipe(
            _writes_x,
            [FakeNode("a"), FakeNode("b")],
            EvaluationContext(SessionState(session_id="t")),
            no_dispatch,
            None,
            sink=_LeftBeforeTaking(LineEnded()),
        )


SEQ_FAILS = "seq: write error: Broken pipe\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("writer", "said", "status"),
    [
        ("seq 1000000", SEQ_FAILS, 1),
        ("yes", "yes: standard output: Broken pipe\n", 1),
        ("cat /big", "cat: write error: Broken pipe\n", 1),
        (
            "sort /big",
            "sort: write failed: 'standard output': Broken pipe\n"
            "sort: write error\n",
            2,
        ),
        (
            "awk 'BEGIN{for(;;)print 1}'",
            "awk: write failure (Broken pipe)\n"
            'awk: close failed on file "/dev/stdout" (Broken pipe)\n',
            2,
        ),
        ("tee </big", "", 0),
        ("nice seq 1000000", SEQ_FAILS, 1),
        ("env LC_ALL=C seq 1000000", SEQ_FAILS, 1),
        ("timeout 5 seq 1000000", SEQ_FAILS, 1),
        (
            "printf '%s\\n' $(seq 30000)",
            "bash: line 1: printf: write error: Broken pipe\n",
            1,
        ),
        (
            "command printf '%s\\n' $(seq 30000)",
            "bash: line 1: printf: write error: Broken pipe\n",
            1,
        ),
        (
            "command sort /big",
            "sort: write failed: 'standard output': Broken pipe\n"
            "sort: write error\n",
            2,
        ),
    ],
)
async def test_an_ignored_pipe_fails_a_writers_write_in_its_own_words(
    writer, said, status
):
    # Under `trap '' PIPE`, which each program inherits, a write the reader
    # left fails: a program says so in its own words and ends with its own
    # status, through a wrapper too (bash 5.2.37 on debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("seq 200000 > /big")
        io = await ws.shell(
            f"trap '' PIPE; {writer} | head -c1 >/dev/null;"
            ' echo "st=${PIPESTATUS[0]}"'
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            f"st={status}\n",
            said,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("writer", "reader", "status"),
    [
        ("timeout 5 seq 1000000", "head -c1", 141),
        ("printf '%s\\n' $(seq 30000)", "head -c1", 141),
        ("timeout 5 false", "true", 1),
        ("timeout 5 true", "true", 0),
    ],
)
async def test_a_writer_whose_reader_left_ends_as_bash_s_does(
    writer, reader, status
):
    # `timeout` ends as its program does, one that ended before its reader
    # left too, and the printf builtin runs ahead into the pipe as seq
    # does, so the reader leaving fails a later write (bash 5.2.37 on
    # debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            f'{writer} | {reader} >/dev/null; echo "st=${{PIPESTATUS[0]}}"'
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            f"st={status}\n",
            "",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_timeout_keeps_a_signal_s_status_once_its_reader_left(
    monkeypatch,
):
    # A signal ended timeout's command before its reader left, so timeout
    # ends as the command did, 128 plus the signal, though the reader left
    # before timeout had read what the command printed: that read is held
    # until the reader leaves (bash 5.2.37 on debian:stable-slim).
    left: dict[int, asyncio.Event] = {}
    close_reader = PipeConsole.close_reader

    def gone(console: PipeConsole) -> asyncio.Event:
        return left.setdefault(id(console), asyncio.Event())

    def closing(self: PipeConsole) -> None:
        close_reader(self)
        gone(self).set()

    async def held(self: PipeConsole, channel: Channel | None = None) -> bytes:
        if channel == Channel.STDOUT:
            await asyncio.wait_for(gone(self).wait(), 10)
        return await JobConsole.snapshot(self, channel)

    monkeypatch.setattr(PipeConsole, "close_reader", closing)
    monkeypatch.setattr(PipeConsole, "snapshot", held)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "timeout 5 bash -c 'seq 100; kill $$' | head -n1 >/dev/null; "
            'echo "st=${PIPESTATUS[0]}"'
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "st=143\n",
            "",
        )
    finally:
        await ws.close()


class Heard(Policy):
    async def post_command(self, ctx: CommandResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_writer_goes_on_into_the_room_its_pipe_had():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "echo aaa > /data/a; "
            "head -c 70000 /dev/zero | tr '\\0' x > /data/big"
        )
        short = await ws.shell(
            "cat /data/a /data/a | tee /data/copy | head -c 1 >/dev/null; "
            'echo "${PIPESTATUS[*]}"; cat /data/copy'
        )
        assert short.stdout == b"0 0 0\naaa\naaa\n"
        for writer in ("printf 'aaa\\n'", "echo aaa"):
            made = await ws.shell(
                f"{writer} | cat - /data/a | tee /data/copy | head -c 1 "
                '>/dev/null; echo "${PIPESTATUS[*]}"; cat /data/copy'
            )
            assert made.stdout == b"0 0 0 0\naaa\naaa\n", writer
        long = await ws.shell(
            "cat /data/big /data/a | head -c 1 >/dev/null; "
            'echo "${PIPESTATUS[*]}"'
        )
        assert long.stdout == b"141 0\n"
        async with asyncio.timeout(10):
            followed = await ws.shell("tail -f /data/a | grep a | head -c 1")
            substituted = await ws.shell("cat <(tail -f /data/a) | head -c 1")
            passed = await ws.shell(
                'f() { cat "$1" | head -c 1; }; f <(tail -f /data/a)'
            )
        assert (followed.stdout, substituted.stdout, passed.stdout) == (
            b"a",
            b"a",
            b"a",
        )
        ws.policies.add(Heard())
        heard = await ws.shell(
            "cat /data/a /data/a | tee /data/copy | head -c 1 >/dev/null; "
            'echo "${PIPESTATUS[*]}"; cat /data/copy'
        )
        assert heard.stdout == b"0 0 0\naaa\naaa\n"
    finally:
        await ws.close()
    staged = Workspace(
        {
            "/data": Mount(
                RAMVFS(), mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
    )
    try:
        landed = await staged.shell(
            "echo aaa > /data/a; "
            "cat /data/a /data/a | tee /data/copy | head -c 1 >/dev/null; "
            'echo "${PIPESTATUS[*]}"; cat /data/copy'
        )
        assert landed.stdout == b"0 0 0\naaa\naaa\n"
    finally:
        await staged.close()


# The first stage writes, waits until the last one is gone, and may write
# again; the last one reads only once the first has run two commands.
GONE = (
    "until [ -s last ] && ! kill -0 $(cat last) 2>/dev/null; do sleep 0.01; "
    "done"
)
GONE_FILE = "until [ -e gone ]; do sleep 0.01; done"
FIRST = f"echo a; echo b; : > go; {GONE}"
LAST = "echo $BASHPID > last"
LATE = f"{{ {LAST}; until [ -e go ]; do sleep 0.01; done; head -c 1 >/dev/null; }}"
# Its `cat` goes on past its reader until the line says it is done.
PAST = (
    "{ echo x; echo y; until [ -e done ]; do sleep 0.01; done; } | cat | "
    f"{{ {LAST}; head -n 1 >/dev/null; }}"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("{ echo a; echo b; echo c; } | cat | head -c 1 >/dev/null", "0 0 0"),
        (
            "for i in 1 2 3 4 5 6 7 8 9; do echo x$i; done | sed s/x/y/ | "
            "head -n 1 >/dev/null",
            "0 0 0",
        ),
        (f"{{ {FIRST}; echo c; }} | cat | {LATE}", "0 141 0"),
        (
            "{ echo a; until [ -s last ]; do :; done; "
            "while kill -0 $(cat last); do :; done; echo b; } 2>/dev/null | "
            f"cat | {{ {LAST}; sleep 0.01; head -c 1 >/dev/null; }}",
            "0 141 0",
        ),
        (
            f"{{ {FIRST}; while :; do echo c; sleep 0.01; done; }} | cat | "
            f"{LATE}",
            "141 141 0",
        ),
        (f"{{ {FIRST}; }} | cat - nosuch 2>/dev/null | {LATE}", "0 1 0"),
        (f"{{ {FIRST}; echo c; }} | cat | cat | {LATE}", "0 0 141 0"),
        (f"{{ {FIRST}; echo c; }} | {{ cat; }} | {LATE}", "0 141 0"),
        (f"{{ {{ {FIRST}; echo c; }} | cat; }} | {LATE}", "141 0"),
        (f"bash -c '{FIRST}; echo c' | cat | {LATE}", "0 141 0"),
        (
            f"{{ timeout 5 true && {FIRST}; echo c; }} | cat | {LATE}",
            "0 141 0",
        ),
        (f"f() {{ {FIRST}; echo c; }}; f | cat | {LATE}", "0 141 0"),
        (
            f"{{ echo a | cat; {GONE}; echo b | cat; }} | cat | "
            f"{{ {LAST}; head -c 1 >/dev/null; }}",
            "0 141 0",
        ),
        (
            f"{{ echo a >&2; echo b >&2; : > go; {GONE}; echo c >&2; }} 2>&1 "
            f"| cat | {LATE}",
            "0 141 0",
        ),
        (f"cat <({FIRST}; echo c) | {LATE}", "141 0"),
        (
            "for i in 1 2 3 4 5; do head -c 20000 /dev/zero > f$i; done; "
            "{ echo x; cat f1 f2 f3 f4 f5; } | head -c 1 >/dev/null",
            "141 0",
        ),
    ],
    ids=[
        "a burst",
        "a quick loop",
        "one write more",
        "one write more after a busy wait",
        "a loop",
        "its input ends",
        "two in a row",
        "a group",
        "a group that passes a pipeline on",
        "a nested shell",
        "a program that has ended",
        "a function",
        "a pipeline",
        "stderr",
        "a substitution",
        "its files",
    ],
)
async def test_a_stage_past_its_reader_ends_as_bash_s_does(line, said):
    # What was written by the time its reader left was on its way to it, and
    # what a command writes after that breaks its pipe; it ends as itself
    # when its input does (bash 5.2.37 on debian:stable-slim).
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(f'cd /data; {line}; echo "${{PIPESTATUS[*]}}"')
        assert (await io.stdout_str(), await io.stderr_str()) == (
            f"{said}\n",
            "",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("cat f | true", "141 0"),
        ("{ echo a; echo b; } | true", "0 0"),
        ("{ echo a; cat f; } | head -n 1 >/dev/null", "141 0"),
        ("{ cat f; cat f; } | cat | head -n 1 >/dev/null", "0 141 0"),
        (
            "for i in 1 2 3; do cat f; done | while read x; do echo $x; done "
            "| head -n 1 >/dev/null",
            "141 141 0",
        ),
        (
            "{ echo a; sleep 0.02; echo b; echo c; sleep 60; } | "
            "{ echo d; cat; } | true",
            "141 141 0",
        ),
    ],
)
async def test_a_program_starts_once_its_readers_have_gone_on(line, said):
    # A process takes longer to start than the ones down the line take to
    # read what was written before it, and to leave, where a builtin writes
    # sooner (bash 5.2.37 on debian:stable-slim).
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                f'cd /data; seq 3 > f; {line}; echo "${{PIPESTATUS[*]}}"'
            )
        assert await io.stdout_str() == f"{said}\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("{ echo a; echo b; } | true", "0 0"),
        ("f() { echo a; echo b; echo c; }; f | grep -q a", "0 0"),
        ("{ echo a; echo b; echo c; } | head -n 1 >/dev/null", "0 0"),
        ("cat <(echo a; echo b) | head -n 1 >/dev/null", "0 0"),
        (
            "{ echo a; echo b; } | while read x; do echo $x; done "
            "| head -n 1 >/dev/null",
            "0 0 0",
        ),
        ("{ echo a; cat f; } | head -n 1 >/dev/null", "141 0"),
    ],
)
async def test_a_stage_writes_what_it_has_before_its_reader_leaves(
    monkeypatch: pytest.MonkeyPatch, line: str, said: str
):
    # Also on a host so slow that every command would give its turn up for
    # time (bash 5.2.37 on debian:stable-slim).
    monkeypatch.setattr(sys, "getswitchinterval", lambda: 0.0)
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                f'cd /data; seq 3 > f; {line}; echo "${{PIPESTATUS[*]}}"'
            )
        assert await io.stdout_str() == f"{said}\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_pipeline_killed_as_it_starts_is_gone_by_the_next_line(
    recwarn: pytest.WarningsRecorder,
):
    # Its last command never reads, so the first may still wait for it.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("sleep 60 | sleep 60 & kill $(jobs -p) $!")
        io = await ws.shell("ps -o cmd=")
        assert await io.stdout_str() == "ps -o cmd=\n"
    finally:
        await ws.close()
    assert not [w for w in recwarn if "was never awaited" in str(w.message)]


@pytest.mark.asyncio
async def test_a_stage_past_its_reader_leaves_the_rest_as_bash_s_does():
    # Of commands reading one input in turn, the one that ends takes what
    # ended it with it, and under `trap '' PIPE` its write fails instead
    # (bash 5.2.37 on debian:stable-slim).
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                f"cd /data; {{ {FIRST}; echo c; "
                "until [ -e next ]; do sleep 0.01; done; echo d; } | "
                f"{{ cat | {LATE}; echo in ${{PIPESTATUS[*]}}; : > next; "
                "cat; }; rm go last; "
                f"trap '' PIPE; {{ {FIRST}; echo c; }} | cat | {LATE}; "
                'echo "${PIPESTATUS[*]}"'
            )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "in 141 0\nd\n0 1 0\n",
            "cat: write error: Broken pipe\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("{ sleep 60 & echo a; echo b; } | cat | head -n 1", "a\n0 0 0"),
        (
            "{ sleep 60 & for i in a b; do echo $i; done; } | cat | head -n 1",
            "a\n0 0 0",
        ),
        ("cat <(sleep 60 & echo a; echo b) | head -n 1", "a\n0 0"),
        ("{ sleep 60 & yes; } | head -c 1 >/dev/null", "141 0"),
    ],
)
async def test_a_stage_past_its_reader_waits_for_no_job(line, said):
    # bash prints the same, the first three once the sleep they wait for ends.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(f'{line}; echo "${{PIPESTATUS[*]}}"')
        assert await io.stdout_str() == f"{said}\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("feed", "said"),
    [
        (f"({GONE_FILE}; echo b; echo c > all) & echo a; : > go", "0 141 0 c"),
        (
            f"({GONE_FILE}; echo b; echo c > all) & echo a; : > go; "
            "until [ -s all ]; do sleep 0.01; done; sleep 0.01; echo d",
            "141 141 0 c",
        ),
        (f"sleep 0.01 & wait $!; echo c > all; {FIRST}; echo b", "0 141 0 c"),
    ],
    ids=["a job", "a job the group waits for", "a job that ended"],
)
async def test_a_stage_past_its_reader_ends_at_a_job_s_write(feed, said):
    # The job goes on past that write, as in bash.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        async with asyncio.timeout(10):
            io = await ws.shell(
                f"{{ {GONE}; : > gone; }} & {{ {feed}; }} | cat | {LATE}; "
                'said="${PIPESTATUS[*]}"; until [ -s all ]; do sleep 0.01; '
                'done; echo "$said $(cat all)"'
            )
        assert await io.stdout_str() == f"{said}\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "more", "said"),
    [
        ("{ FEED; } | tee all", "echo c", "0 141 0 a b"),
        ("tee all < <(FEED)", "echo c", "141 0 a b"),
        ("{ FEED; } | tee -p all", "echo c; echo d", "0 0 0 a b c d"),
        ("{ FEED; } | sed -u 'w all'", "echo c", "0 141 0 a b c"),
        ("{ FEED; } | rg --line-buffered .", "echo c", "0 1 0"),
        ("{ FEED; } | rg --line-buffered b", ":", "0 0 0"),
        (
            "echo z > z; rg --line-buffered -j1 . z - < <(FEED)",
            "echo c; until [ -e never ]; do sleep 0.01; done",
            "0 0",
        ),
    ],
)
async def test_a_stage_past_its_reader_answers_a_refused_write(
    command, more, said
):
    # tee writes to its stdout before its files and sed after them, tee -p
    # goes on without its stdout, and ripgrep counts for nothing the search
    # whose write was refused (coreutils 9.7 and sed 4.9 on
    # debian:stable-slim, ripgrep 14.1.1).
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                "cd /data; touch all; "
                f"{command.replace('FEED', f'{FIRST}; {more}')} | {LATE}; "
                'echo "${PIPESTATUS[*]}" $(cat all)'
            )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            f"{said}\n",
            "",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "said"),
    [
        ("grep --line-buffered tick0", "141 141 0"),
        ("rg --line-buffered tick0", "141 1 0"),
        ("sed -u -n -e /tick0/p -e 'w all'", "141 141 0 tick0 tick1"),
        ("{ grep --line-buffered tick0; }", "141 141 0"),
    ],
)
async def test_a_filter_past_its_reader_ends_without_a_match(command, said):
    # The real ones read on until they write again, which may be never.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                "cd /data; touch all; i=0; while :; do echo tick$((i++)); "
                f"sleep 0.01; done | {command} | head -n 1; "
                'echo "${PIPESTATUS[*]}" $(head -n 2 all)'
            )
        assert await io.stdout_str() == f"tick0\n{said}\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "feed",
    [
        f"echo a; {GONE}; echo b; echo c",
        f"echo a; echo b; ({GONE}; echo c) &",
    ],
    ids=["later", "a job"],
)
@pytest.mark.parametrize(
    ("command", "said"),
    [
        ('cat "$1"', "a\nb\nc\n"),
        ('sort -r "$1"', "c\nb\na\n"),
        ('wc -l < "$1"', "3\n"),
        ('tee all < "$1" >/dev/null; cat all', "a\nb\nc\n"),
        ('while read x; do echo "$x"; done < "$1"', "a\nb\nc\n"),
        ('mapfile -t lines < "$1"; echo "${lines[*]}"', "a b c\n"),
    ],
    ids=["cat", "sort", "wc", "tee", "read", "mapfile"],
)
async def test_a_stage_past_its_reader_ends_no_other_command(
    command, said, feed
):
    # It may read the `<( )` too, but another command does.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                f"cd /data; f() {{ {PAST} & {command}; : > done; wait; }}; "
                f"f <({feed})"
            )
        assert (await io.stdout_str(), io.exit_code) == (said, 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        (f"{{ FEED }} | tee -p all | {LATE}; cat all", "a\nb\nc\n"),
        (f"tee -p all < <(FEED) | {LATE}; cat all", "a\nb\nc\n"),
        (
            '{ FEED } | while read x; do echo "$x" >> all; [ $x = a ] && '
            f"echo hi; done | {LATE}; cat all",
            "a\nb\nc\n",
        ),
        (
            f"{{ FEED }} | {{ echo hi; cat > all; }} | {LATE}; cat all",
            "a\nb\nc\n",
        ),
        (
            f'f() {{ head -n 2 "$1" | {LATE}; cat "$1"; }}; f <(FEED)',
            "c\n",
        ),
    ],
    ids=["tee", "tee of a substitution", "a loop", "a file", "the next"],
)
async def test_a_job_writes_to_who_reads_on_past_a_reader(line, said):
    # What a command reads is not for its stdout alone, nor its input for
    # it alone (bash 5.2.37 on debian:stable-slim).
    feed = f"echo a; echo b; : > go; ({GONE}; echo c) &"
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(f"cd /data; {line.replace('FEED', feed)}")
        assert await io.stdout_str() == said
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_filter_past_its_reader_ends_when_another_already_did():
    # Both may read the `<( )`; the first goes on past its reader until the
    # second one's has left too.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            io = await ws.shell(
                "cd /data; f() { { { echo x; echo y; until [ -e gone ]; do "
                "sleep 0.01; done; } | cat | head -n 1 >/dev/null; "
                ': > over; } & grep --line-buffered k "$1" | '
                f'{LATE}; echo "${{PIPESTATUS[*]}}"; }}; '
                f"f <(echo k; echo k; : > go; {GONE}; : > gone; "
                "until [ -e over ]; do sleep 0.01; done; "
                "while :; do echo b; sleep 0.01; done)"
            )
        assert await io.stdout_str() == "141 0\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_writer_running_a_second_command_runs_on_no_more():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        async with asyncio.timeout(10):
            looped = await ws.shell(
                "cat <(while :; do seq 1; sleep 0.05; done) | head -c 1 "
                '>/dev/null; echo "${PIPESTATUS[*]}"'
            )
            echoed = await ws.shell(
                "while :; do echo y; sleep 0.05; done | cat | head -c 1 "
                '>/dev/null; echo "${PIPESTATUS[*]}"'
            )
        assert (looped.stdout, echoed.stdout) == (b"141 0\n", b"141 141 0\n")
    finally:
        await ws.close()


class _Seen(JobConsole):
    """Where a line writes, telling of its first write."""

    def __init__(self) -> None:
        super().__init__()
        self.first = asyncio.Event()

    async def emit(self, channel: Channel, data: bytes) -> None:
        await super().emit(channel, data)
        self.first.set()


@pytest.mark.asyncio
async def test_a_copied_stream_streams_while_the_stage_runs():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    ws._session_mgr.create("other")
    seen = _Seen()
    try:
        async with asyncio.timeout(10):
            line = asyncio.create_task(
                ws.shell(
                    "{ { echo w >&3; until [ -e /data/go ]; do sleep .01; "
                    "done; echo a; } | sed 's/^/P:/'; } 3>&1",
                    sink=seen,
                )
            )
            await seen.first.wait()
            assert await seen.snapshot(Channel.STDOUT) == b"w\n"
            assert not line.done()
            await ws.shell("touch /data/go", session_id="other")
            await line
        assert await seen.snapshot(Channel.STDOUT) == b"w\nP:a\n"
    finally:
        await ws.close()


COPIED_STREAMS = [
    (
        "{ true | { echo 1; echo 2 >&3; echo 3; echo 4 >&3; echo 5; }; } 3>&1",
        "1\n2\n3\n4\n5\n",
        "",
        0,
    ),
    (
        "{ { echo a; echo w >&3; } | sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ { ls /missing; echo w >&3; echo a; } |& sed 's/^/P:/'; } 3>&2",
        "P:ls: cannot access '/missing': No such file or directory\nP:a\n",
        "w\n",
        0,
    ),
    (
        "{ { { echo w >&3; echo v >&4; echo u; } | sed 's/^/A:/'; } "
        "4>&1 | sed 's/^/B:/' | sort; } 3>&2",
        "B:A:u\nB:v\n",
        "w\n",
        0,
    ),
    (
        "{ { echo w >&4; echo a; } 4>&3 3>&- | sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ { exec 1>&3 3>&-; echo w; echo a >&2; } 2>&1 | sed "
        "'s/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ ls /missing; echo out; } 3>&1 1>&2 2>&3 3>&- | sed 's/^/E:/'",
        "E:ls: cannot access '/missing': No such file or directory\n",
        "out\n",
        0,
    ),
    (
        "exec 3>&1; e=$( { echo out; echo err >&2; } 2>&1 1>&3 | tr "
        'a-z A-Z ); echo "e=$e"',
        "out\ne=ERR\n",
        "",
        0,
    ),
    (
        '{ v=$(echo w >&3 | cat); echo "v=$v"; } 3>&2',
        "v=\n",
        "w\n",
        0,
    ),
    (
        "exec 3>&2; g() { echo w >&3; echo v; }; g | sed 's/^/P:/'; "
        'x=$(g); echo "x=$x"; g > f; cat f',
        "P:v\nx=v\nv\n",
        "w\nw\nw\n",
        0,
    ),
    (
        "{ cat <(echo w >&3; echo a) | sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ echo a | tee >(cat >&3; touch done) | sed 's/^/P:/'; "
        "until [ -e done ]; do sleep .01; done; } 3>&2",
        "P:a\n",
        "a\n",
        0,
    ),
    (
        "{ ( trap 'echo w >&3' EXIT; echo a ) | sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ printf '1\\n2\\n' | while read x; do echo \"$x\" >&3; echo "
        "\"b$x\"; done | sed 's/^/P:/'; } 3>&2",
        "P:b1\nP:b2\n",
        "1\n2\n",
        0,
    ),
    (
        "{ echo a b | xargs -n1 sh -c 'echo $0 >&3; echo o$0' | sed "
        "'s/^/P:/'; } 3>&2",
        "P:oa\nP:ob\n",
        "a\nb\n",
        0,
    ),
    (
        "{ find . -maxdepth 0 -exec sh -c 'echo w >&3; echo a' \\; | "
        "sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ timeout 5 sh -c 'echo w >&3; echo a' | sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w\n",
        0,
    ),
    (
        "{ nice env A=1 sh -c 'echo w$A >&3; echo a' | sed 's/^/P:/'; } 3>&2",
        "P:a\n",
        "w1\n",
        0,
    ),
    (
        '{ shopt -s lastpipe; echo a | { read x; echo "x=$x" >&3; '
        '}; echo "$x"; } 3>&2',
        "a\n",
        "x=a\n",
        0,
    ),
    (
        "{ { echo w >&3; exit 3; } | cat; echo ${PIPESTATUS[0]}; } 3>&2",
        "3\n",
        "w\n",
        0,
    ),
    (
        "{ echo w >&3 | cat; } 3>&-",
        "",
        "bash: line 1: 3: Bad file descriptor\n",
        0,
    ),
    (
        "{ { echo piped >&3; } 3>&1 | sed 's/^/P:/'; } 3>&2",
        "P:piped\n",
        "",
        0,
    ),
    (
        "{ yes >&3 | true; } 3>&1 | head -n 2",
        "y\ny\n",
        "",
        0,
    ),
    (
        "{ find . . . -maxdepth 0 -exec sh -c 'echo found >&3; echo out' \\; "
        "| true; } 3>&1 2>/dev/null",
        "found\nfound\nfound\n",
        "",
        0,
    ),
    (
        "{ until [ -e go ]; do sleep .01; done; exec > f; seq 1 100000; } "
        "| touch go; wc -l < f",
        "100000\n",
        "",
        0,
    ),
    ("{ exec > f; seq 1 100000; } | true; wc -l < f", "100000\n", "", 0),
]


# A stream copied outside a pipeline or a capture goes past its pipe.
# Outputs from bash 5.2 (debian:stable-slim).
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), COPIED_STREAMS
)
async def test_a_stage_writes_a_copied_stream_where_bash_does(
    line, stdout, stderr, status
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        async with asyncio.timeout(10):
            io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


# `|&` is `2>&1 |`, the `2>&1` after the command's own redirects, so it
# copies what they left on stdout. What a word prints before those redirects
# apply goes around it, and `time` reports outside it. Pinned on bash 5.2.
@pytest.mark.parametrize(
    ("line", "out", "err"),
    [
        ("{ echo o; echo e >&2; } |& sed s/^/p:/", "p:o\np:e\n", ""),
        ("{ echo o; echo e >&2; } >f |& cat; cat f", "o\ne\n", ""),
        ("{ echo o; echo e >&2; } 2>f |& cat; cat f", "o\ne\n", ""),
        ("{ echo b; } >&2 |& cat >/dev/null", "", "b\n"),
        ("echo b >&2 |& cat >/dev/null", "", "b\n"),
        ("f() { echo b; }; f >&2 |& cat >/dev/null", "", "b\n"),
        ("( echo b ) >&2 |& cat >/dev/null", "", "b\n"),
        ("for i in 1; do echo b; done >&2 |& cat >/dev/null", "", "b\n"),
        ("true | echo b >&2 |& cat >/dev/null", "", "b\n"),
        ("true && echo b >&2 |& cat >/dev/null", "", "b\n"),
        ("! echo b >&2 |& cat >/dev/null", "", "b\n"),
        ("{ echo b >&3; } 3>&2 |& cat >/dev/null", "", "b\n"),
        ("echo a |& cat >&2 |& cat >/dev/null", "", "a\n"),
        (
            "nosuch |& sed s/^/p:/",
            "p:bash: line 1: nosuch: command not found\n",
            "",
        ),
        ("echo $(echo w >&2) b >&2 |& cat >/dev/null", "", "w\nb\n"),
        ("true | echo $(echo w >&2) b >&2 | cat", "", "w\nb\n"),
        ("x=$(echo w >&2) |& cat >/dev/null", "", "w\n"),
        ("TIMEFORMAT=t; time { echo b >&2; } >f |& cat; cat f", "b\n", "t\n"),
        ("{ trap 'echo bye >&2' EXIT; } |& sed s/^/p:/", "p:bye\n", ""),
        ("{ sleep 1; echo e >&2; } |& sed s/^/p:/ & wait", "p:e\n", ""),
        ("{ { sleep 1; echo e >&2; } & } |& sed s/^/p:/", "p:e\n", ""),
    ],
)
def test_a_stderr_pipe_follows_the_commands_own_redirects(line, out, err):
    [(stdout, stderr, _)] = shell_lines(line)
    assert (stdout, stderr) == (out, err)
