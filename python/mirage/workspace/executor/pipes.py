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
from collections.abc import AsyncIterator, Awaitable, Callable
from functools import partial
from typing import Any

from mirage.context import (
    current_caller,
    reset_caller,
    set_current_evaluation,
    while_paused,
)
from mirage.execution.job import JobTable, JobWaits
from mirage.execution.process.handle import ProcessHandle
from mirage.io import IOResult
from mirage.io.async_line_iterator import share
from mirage.io.constants import PIPE_CAPACITY
from mirage.io.errors import LineEnded, PipeClosed
from mirage.io.stream import (
    async_chain,
    close_quietly,
    discard_io,
    discard_streams,
)
from mirage.io.types import ByteSource, materialize
from mirage.io.yield_budget import let_run_first
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import decode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole, JobOutput
from mirage.shell.console.pipe import PipeConsole
from mirage.shell.console.types import Channel
from mirage.shell.constants import (
    FD_STDIN,
    FD_STDOUT,
    OUTPUT_FDS,
    SIGPIPE,
    SIGPIPE_STATUS,
)
from mirage.shell.errors import ExitSignal, ReturnSignal
from mirage.shell.helpers import get_redirects, is_backgrounded
from mirage.shell.node_kind import (
    PipelineScope,
    connection_runs_right,
    pipeline_stage_forks,
    runs_exit_action,
    simple_command,
)
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.background import (
    handle_background,
    one_program,
    program_text,
    program_words,
    pump,
    report_reaped,
    run_program,
    start_shell,
)
from mirage.workspace.executor.builtins.exec import (
    divert_statement,
    diverted_file,
    land_files,
    land_late,
    own_output,
)
from mirage.workspace.executor.control import (
    LoopSignal,
    Unwinding,
    carried,
    ended,
    take_stderr,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.redirect import PipeRecorder
from mirage.workspace.executor.statement import (
    StatementRecorder,
    answer_closed,
    as_written,
    carry_status,
    errexit_acts,
    fd0_binding,
    finish_statement,
    ignoring_errexit,
    land,
    nested_shell,
    outside_of,
    record_jobs,
    record_status,
    recording,
    statement_output,
    statement_stdin,
    writer_forks,
)
from mirage.workspace.executor.traps import (
    end_shell,
    err_trap_armed,
    inherit_traps,
    run_err_trap,
    run_exit_trap,
    run_signal_traps,
    start_job_traps,
)
from mirage.workspace.frame import PipeWriter
from mirage.workspace.node.program import recorded_launch
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)


def _shell_stage(cmd: TSNodeLike, session: SessionState) -> bool:
    """Whether a stage is one shell bash runs as the stage itself: a
    subshell, or a nested shell it execs (``nested_shell``), which a
    signal to the stage then ends with it.

    Args:
        cmd (TSNodeLike): the stage.
        session (SessionState): the shell running the pipeline.
    """
    return cmd.type == NT.SUBSHELL or nested_shell(cmd, session)


async def _relay(sink: JobConsole, last: AsyncIterator[bytes]) -> None:
    """Pass the last stage's output on to the shell's own fd. What the
    stage wrote before that fd's reader left is lost with it, as a
    kernel pipe's unread bytes are, and the relay ends there: the stage
    meets the closed pipe at its next write (``PipeConsole``), never its
    shell.

    Args:
        sink (JobConsole): where the pipeline writes.
        last (AsyncIterator[bytes]): the last stage's output.
    """
    try:
        await pump(sink, Channel.STDOUT, last)
    except LineEnded:
        raise
    except PipeClosed:
        logger.debug("pipeline: its reader left before taking its output")


def _stage_writers(
    commands: list[TSNodeLike],
    inputs: list[ByteSource | None],
    first: PipeWriter | None,
    session: SessionState,
    named: bool,
) -> list[PipeWriter | None]:
    """The writer of the pipe each stage reads, by its program's words,
    each linked to the writer of the pipe that program reads in turn
    (``PipeWriter.upstream``), so the stage after a middle one places it
    as its own run does; the first stage keeps the one it was handed.

    Args:
        commands (list[TSNodeLike]): the stages.
        inputs (list[ByteSource | None]): the input each stage reads.
        first (PipeWriter | None): the writer of the pipe the first
            stage reads, if any.
        session (SessionState): the shell running the pipeline.
        named (bool): the stages run as processes, whose programs'
            words are known.
    """
    writers: list[PipeWriter | None] = [first]
    for i in range(1, len(commands)):
        words = program_words(commands[i - 1], session) if named else None
        stream = inputs[i]
        writers.append(
            PipeWriter(
                stream, tuple(words), session.cwd, upstream=writers[i - 1]
            )
            if words and stream is not None
            else None
        )
    return writers


async def forked_statement(
    run: Callable[
        [JobConsole],
        Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]],
    ],
    session: SessionState,
    dispatch: DispatchFn,
    sink: JobConsole,
) -> tuple[None, IOResult, ExecutionNode]:
    """Run the one statement a shell was forked for, a pipeline stage or a
    job, sending what it writes where the shell's own ``exec`` moves it
    (``{ exec >f; echo a; } | cat``), as a subshell's loop does.

    Args:
        run (Callable): runs the statement, given where it writes.
        session (SessionState): the forked shell.
        dispatch (DispatchFn): op dispatcher, for the files.
        sink (JobConsole): where the shell writes.
    """
    session._line_open = True
    recorder = PipeRecorder(
        dispatch,
        session,
        {},
        {channel: channel for channel in OUTPUT_FDS},
        sink,
        True,
    )
    recorder.own = session.terminal
    landed = partial(
        land_files,
        recorder.files,
        session,
        partial(recorder.emit, Channel.STDERR),
    )
    with recording(recorder, recorder.files):
        try:
            stdout, io, ran = await run(recorder)
            await pump(recorder, Channel.STDOUT, stdout, io)
            await pump(recorder, Channel.STDERR, io.stderr)
            io.stderr = None
            if Channel.STDOUT in await landed():
                io.exit_code = 1
        except Unwinding as sig:
            stdout, sig.stdout = sig.stdout, None
            await pump(recorder, Channel.STDOUT, stdout)
            await pump(recorder, Channel.STDERR, await take_stderr(sig))
            await landed()
            raise
        finally:
            await recorder.files.keep()
    return None, io, ran


async def handle_pipe(
    execute_node: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    commands: list[TSNodeLike],
    context: EvaluationContext,
    dispatch: DispatchFn,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    job_table: JobTable | None = None,
    execute_fn: Callable[..., Any] | None = None,
    buffer_bytes: int = PIPE_CAPACITY,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Connect commands via pipes: stdout -> stdin.

    Each stage is a child shell, a process of ``job_table``'s with a job
    list of its own, which runs its own EXIT action through
    ``execute_fn`` when it ends. With a ``sink`` the last stage streams
    into it as it runs instead of being collected first. What a stage
    writes to a stream from outside the pipeline (``3>&1`` around it)
    goes past its pipe.
    """
    session = context.session
    processes = None if job_table is None else job_table.processes
    # Reassociated pipelines can enter here without execute_node resetting
    # the parent. An exemption belongs to the preceding statement only;
    # the caller applies this pipeline's own negation after it finishes.
    session.errexit_immune = False
    outside = outside_of(session, sink)
    pipes = [
        PipeConsole(
            buffer_bytes,
            while_paused,
            sink,
            ordered=i == len(commands) - 1,
            outside=outside,
        )
        for i in range(len(commands))
    ]
    ios: list[IOResult] = [IOResult() for _ in commands]
    # A stage the top shell forks for a simple command is that command's
    # shell; one a child shell forks is a child of a child.
    forked = call_stack is not None and call_stack.subshell
    child_nodes: list[ExecutionNode] = [ExecutionNode() for _ in commands]

    # Each segment is a child shell: bash forks one per stage, which a
    # signal stops on its own, its status 128 plus it, and which hands a
    # QUIT to the program it runs right now (``run_program``).
    owner = current_caller().process
    scope = PipelineScope(
        lastpipe=session.shopts.get("lastpipe", False),
        monitor=session.shell_options.get("monitor", False),
        background_pipeline=owner is not None and owner.pipeline,
    )
    children = [
        child_context(context, stdin=stdin if i == 0 else None)
        if pipeline_stage_forks(i == len(commands) - 1, scope)
        else context
        for i in range(len(commands))
    ]
    stages: list[ProcessHandle | None] = [None for _ in commands]
    # The `break` or `continue` the last stage, run in this shell, unwound
    # with: it goes on past the pipeline once the other stages end, with
    # what they wrote, as bash waits for them; a `return` or `exit` there
    # leaves at once.
    unwinding: list[LoopSignal] = []

    async def run_segment(i: int, cmd: TSNodeLike) -> int:
        child_evaluation = children[i]
        child = child_evaluation.session
        in_parent = child_evaluation is context
        if not in_parent:
            inherit_traps(child)
            start_job_traps(
                child, scope.background_pipeline and not simple_command(cmd)
            )
            child.skips_exit_trap = not runs_exit_action(
                cmd, scope.background_pipeline
            )
            child.terminal_output = (
                session.terminal_output and i == len(commands) - 1
            )
            whole = (
                get_redirects(cmd)[0]
                if cmd.type == NT.REDIRECTED_STATEMENT
                else cmd
            )
            child_evaluation.frame.ending = None if whole is None else whole.id
            if i < len(commands) - 1:
                own_output(child, (FD_STDOUT,))
        token = set_current_evaluation(child_evaluation)
        output = pipes[i]
        input_stream = inputs[i]
        fed_by = child_evaluation.frame.stdin_writer
        if i > 0:
            child_evaluation.frame.stdin = input_stream
            child_evaluation.frame.stdin_writer = writers[i]
        # A stage that is a shell shares its input with its EXIT action.
        stage_input = (
            input_stream if one_program(cmd, child) else share(input_stream)
        )
        io = IOResult()
        child_exec = ExecutionNode()
        stage_stack = (
            call_stack
            if in_parent
            else (call_stack or CallStack()).fork(
                paren=None if simple_command(cmd) else True
            )
        )
        # A forked stage's `wait`, `kill` and `disown` know only the jobs it
        # starts itself. One that is a single command still lists its shell's
        # in `jobs` until that command runs (`drops_jobs`).
        run_node, run_line = execute_node, execute_fn
        if job_table is not None and not in_parent:
            simple = simple_command(cmd)
            jobs = job_table.child(job_table if simple else None)
            if simple:
                child_evaluation.frame.stage_jobs = jobs
            run_node = partial(execute_node, job_table=jobs)
            if execute_fn is not None:
                run_line = partial(execute_fn, job_table=jobs)
        # A job a stage before the last starts writes into the pipe, and
        # the reader sees end of input only once the job has closed it, or
        # goes first.
        waits = None
        if i < len(commands) - 1:
            waits = JobWaits(
                JobOutput(output, child.terminal),
                session.job_output or session.tty.jobs,
                session.job_waits,
                output.reader_gone,
            )
            child.job_output = waits.output
            child.job_waits = waits
        if in_parent:
            # bash dups the pipe onto its own fd 0 for the stage it runs
            # itself and puts fd 0 back after, so an `exec <` there ends
            # with the stage; the input it replaced stays open till then.
            fd0 = (
                session.exec_stdin,
                session.exec_stdin_unreadable,
                session.exec_stdin_identity,
                session.descriptors.get(FD_STDIN),
            )
            borrowed = session._borrowed
            if session.exec_stdin is not None:
                session._borrowed = [*borrowed, session.exec_stdin]

        async def statement() -> tuple[
            ByteSource | None, IOResult, ExecutionNode
        ]:
            if not in_parent:
                return await forked_statement(
                    lambda console: run_node(
                        cmd,
                        child_evaluation,
                        stage_input,
                        stage_stack,
                        sink=console,
                    ),
                    child,
                    dispatch,
                    output,
                )
            stdout, io, ran = await execute_node(
                cmd, child_evaluation, stage_input, stage_stack, sink=output
            )
            await pump(output, Channel.STDOUT, stdout, io)
            return None, io, ran

        try:
            if in_parent:
                stdout, io, child_exec = await statement()
            else:
                stdout, io, child_exec = await end_shell(
                    run_line,
                    child,
                    stage_input,
                    stage_stack,
                    run_program(cmd, child_evaluation, statement),
                    output,
                )
            await pump(output, Channel.STDOUT, stdout, io)
            await pump(output, Channel.STDERR, io.stderr)
            if waits is not None:
                await waits.join()
        except PipeClosed:
            if in_parent and not writer_forks(cmd, child, io):
                # The stage the shell runs itself (`lastpipe`) writes as the
                # shell, which the closed pipe ends with it; a program it
                # runs dies alone.
                raise
            io.exit_code = SIGPIPE_STATUS
        except Unwinding as sig:
            if in_parent:
                if not isinstance(sig, LoopSignal):
                    stderr = await output.snapshot(Channel.STDERR)
                    raise await carried(sig, None, IOResult(stderr=stderr))
                unwinding.append(sig)
            else:
                # A stage is a subshell: whatever unwinds ends it there, a
                # simple command the top shell forked as that shell would.
                unwound = ended(sig, simple_command(cmd) and not forked)
                io.exit_code = unwound.exit_code
                await pump(output, Channel.STDOUT, unwound.stdout)
                await pump(output, Channel.STDERR, unwound.stderr)
                if waits is not None:
                    await waits.join()
        except BaseException as error:
            # One a signal stopped closes its pipe as a killed child does:
            # the reader sees the end, not the stop.
            process = stages[i]
            stopped = (
                isinstance(error, asyncio.CancelledError)
                and process is not None
                and process.signal is not None
            )
            if not stopped:
                for pipe in pipes:
                    pipe.quiet()
            output.end(None if stopped else error)
            raise
        finally:
            if i > 0:
                pipes[i - 1].close_reader()
            if input_stream is not None and not isinstance(
                input_stream, bytes
            ):
                await close_quietly(input_stream)
            output.end()
            io.stderr = await output.snapshot(Channel.STDERR)
            ios[i] = io
            child_nodes[i] = child_exec
            reset_caller(token)
            if in_parent:
                child_evaluation.frame.stdin_writer = fed_by
                left = session.open_inputs()
                (
                    session.exec_stdin,
                    session.exec_stdin_unreadable,
                    session.exec_stdin_identity,
                    descriptor,
                ) = fd0
                if descriptor is None:
                    session.descriptors.pop(FD_STDIN, None)
                else:
                    session.descriptors[FD_STDIN] = descriptor
                session._borrowed = borrowed
                await session.release_inputs(left)
            else:
                await child.close_inputs()
        if i > 0:
            await pipes[i - 1].settled()
        return io.exit_code

    async def reaped(i: int, process: ProcessHandle) -> int:
        code = await process.reap(current_caller().process)
        ios[i].exit_code = code
        return code

    inputs: list[ByteSource | None] = [
        stdin,
        *(pipe.stream() for pipe in pipes[:-1]),
    ]
    substitutions = context.substitution_pipes()
    for pipe, read in zip(pipes, inputs):
        pipe.reads(read, substitutions)
    writers = _stage_writers(
        commands,
        inputs,
        children[0].frame.stdin_writer,
        session,
        processes is not None,
    )
    tasks: list[asyncio.Task[int]] = []
    failed = stopped = False
    # What a stage writes without waiting, a process has written by the time
    # its reader can leave.
    let_run_first()
    try:
        for i, cmd in enumerate(commands):
            if processes is None or children[i] is context:
                tasks.append(asyncio.create_task(run_segment(i, cmd)))
                continue
            writer = stages[i - 1] if i > 0 else None
            process = start_shell(
                processes,
                session,
                program_text(cmd, session) or decode_text(cmd.text or b""),
                partial(run_segment, i, cmd),
                session.process_id,
                one_command=one_program(cmd, session),
                stdin=None if writer is None else writer.record.pid,
            )
            children[i].session.process_id = process.record.pid
            stages[i] = process
            children[i].frame.shell = (
                None if _shell_stage(cmd, session) else process
            )
            tasks.append(process.task)
        job = current_caller().process
        if job is not None and job.pipeline:
            job.set_stages([stage for stage in stages if stage is not None])
        last = pipes[-1].stream()
        output_task = asyncio.create_task(
            materialize(last) if sink is None else _relay(sink, last)
        )
        await asyncio.gather(
            output_task,
            *(
                task if process is None else reaped(i, process)
                for i, (task, process) in enumerate(zip(tasks, stages))
            ),
        )
        last_stdout = output_task.result()
    except BaseException as error:
        failed = True
        stopped = isinstance(error, asyncio.CancelledError)
        raise
    finally:
        for pipe in pipes:
            pipe.close_reader()
        for task, stage in zip(tasks, stages):
            # The stop of a pipeline cancels its stages, and a second cancel
            # would leave behind what one is waiting for. A stage running its
            # EXIT action for the signal ends on its own.
            if not (
                task.done()
                or (stopped and task.cancelling())
                or (stage is not None and stage.exiting)
            ):
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if failed:
            for io in ios:
                await discard_io(io)
            # The shell's own fd 0 outlives the line, as bash's does:
            # the next line reads on from it.
            if stdin is not session.exec_stdin:
                await discard_streams(stdin)
    if unwinding:
        stderr = b"".join([await materialize(io.stderr) for io in ios])
        raise await carried(unwinding[0], last_stdout, IOResult(stderr=stderr))

    last_io = ios[-1]
    # Parked for the boundary that closes this statement to claim as
    # `${PIPESTATUS[@]}`: the raw per-segment statuses, before pipefail
    # rewrites the pipeline's own.
    session._pipe_status_pending = tuple(io.exit_code for io in ios)
    waited = [
        (stage, io.exit_code, cmd)
        for stage, io, cmd in zip(stages, ios, commands)
        if stage is not None
    ]
    # A background pipeline is the job, which its shell reports itself.
    owner = current_caller().process
    if waited and not (owner is not None and owner.pipeline):
        report_reaped(context, waited)
    if session.shell_options.get("pipefail"):
        rightmost_failure = next(
            (io.exit_code for io in reversed(ios) if io.exit_code != 0), 0
        )
        if rightmost_failure != 0:
            last_io.exit_code = rightmost_failure
    merged_stderr_parts: list[bytes] = []
    for io, child in zip(ios, child_nodes):
        child.exit_code = io.exit_code
        stderr_bytes = await materialize(io.stderr)
        if stderr_bytes:
            merged_stderr_parts.append(stderr_bytes)

    if merged_stderr_parts:
        last_io.stderr = b"".join(merged_stderr_parts)

    exec_node = ExecutionNode(
        op="|", exit_code=last_io.exit_code, children=child_nodes
    )
    return last_stdout, last_io, exec_node


async def handle_connection(
    execute_node: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    left: TSNodeLike,
    op: str,
    right: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    execute_fn: Callable[..., Any] | None = None,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Handle ``&&`` and ``||``.

    The left command runs where ``set -e`` is ignored. The right one is
    the list's own: the ERR action is armed as it starts and answers its
    failure, which the statement holding the list then does not.

    Args:
        execute_node (Callable): the node recursion.
        left (TSNodeLike): the command tested.
        op (str): ``&&`` or ``||``.
        right (TSNodeLike): the command that runs as the test says.
        context (EvaluationContext): the shell.
        stdin (ByteSource | None): its standard input.
        call_stack (CallStack | None): its frames.
        execute_fn (Callable[..., Any] | None): runs the ERR action.
        sink (JobConsole | None): where each side writes as it ends, which
            a signal's action between them writes to as well.
    """
    session = context.session
    bound = fd0_binding(session)

    async def tested() -> tuple[ByteSource | None, IOResult, ExecutionNode]:
        with ignoring_errexit(session):
            stdout, io, ran = await execute_node(
                left, context, stdin, call_stack
            )
        return await finish_statement(stdout, io, session, left), io, ran

    left_bytes, left_io, left_exec = await run_program(left, context, tested)
    # A trapped signal the left command took is answered before the right
    # one runs, as bash answers one after each command.
    caught: list[ByteSource | None] = [left_bytes]
    try:
        written = await run_signal_traps(
            execute_fn,
            session,
            statement_stdin(session, stdin, bound),
            call_stack,
            sink,
        )
        if written and sink is not None:
            # What the left command wrote goes ahead of what the actions
            # write, a nested shell's returned rather than streamed.
            await pump(sink, Channel.STDOUT, left_bytes)
            await pump(sink, Channel.STDERR, left_io.stderr)
            left_bytes, left_io.stderr = None, None
            caught = [None]
        left_io = await land(written, sink, caught, left_io)
    except Unwinding as sig:
        raise await carried(sig, left_bytes, left_io)
    if len(caught) > 1:
        left_bytes = async_chain(caught)
    children = [left_exec]
    if not connection_runs_right(op, left_io.exit_code):
        if op == NT.AND:
            session.errexit_immune = True
        carry_status(session)
        return (
            left_bytes,
            left_io,
            ExecutionNode(
                op=str(op), exit_code=left_io.exit_code, children=children
            ),
        )

    armed = err_trap_armed(session)

    # The right command closes here, so its ERR action reads its status
    # and ``${PIPESTATUS[@]}``; the list's boundary claims them again
    # once the action is done.
    async def ran_on() -> tuple[ByteSource | None, IOResult, ExecutionNode]:
        stdout, io, ran = await execute_node(
            right, context, statement_stdin(session, stdin, bound), call_stack
        )
        return await finish_statement(stdout, io, session, right), io, ran

    try:
        right_bytes, right_io, right_exec = await run_program(
            right, context, ran_on
        )
    except Unwinding as sig:
        raise await carried(sig, left_bytes, left_io)
    children.append(right_exec)
    merged = await left_io.merge(right_io)
    outputs: list[ByteSource | None] = [left_bytes, right_bytes]
    try:
        merged = await land(
            await run_err_trap(
                execute_fn,
                right,
                right_io.exit_code,
                session,
                armed,
                statement_stdin(session, stdin, bound),
                call_stack,
                right_exec,
            ),
            None,
            outputs,
            merged,
        )
    except Unwinding as sig:
        raise await carried(sig, async_chain(outputs), merged)
    carry_status(session)
    return (
        async_chain(outputs),
        merged,
        ExecutionNode(
            op=str(op), exit_code=merged.exit_code, children=children
        ),
    )


async def _subshell_ended(
    sig: ExitSignal | ReturnSignal,
    recorder: StatementRecorder,
    statement: TSNodeLike,
    all_stdout: list[Any],
    merged_io: IOResult,
) -> tuple[IOResult, ExecutionNode]:
    """End a subshell on an ``exit`` (or ``${var:?}``), or the ``return``
    of a function it runs in, that left a statement or the ERR action
    answering one: a subshell is its own shell, and the signal's status
    is the subshell's.

    Args:
        sig (ExitSignal | ReturnSignal): the signal.
        recorder (StatementRecorder): what the statement wrote before it
            left.
        statement (TSNodeLike): the statement.
        all_stdout (list[Any]): what the subshell wrote so far.
        merged_io (IOResult): its result so far.
    """
    # What the exit wrote, its diagnostic included, goes out before the
    # EXIT action writes.
    merged_io = await land(
        await divert_statement(
            recorder,
            await statement_output(
                recorder,
                sig.stdout or None,
                IOResult(stderr=sig.stderr or None),
            ),
            IOResult(),
            statement,
            "",
        ),
        recorder.sink,
        all_stdout,
        merged_io,
    )
    status = ended(sig).exit_code
    merged_io = await merged_io.merge(IOResult(exit_code=status))
    merged_io.exit_code = status
    record_status(recorder.session, status)
    return merged_io, ExecutionNode(
        command="()", exit_code=status, stderr=sig.stderr
    )


async def handle_subshell(
    deps: ExecuteNodeDeps,
    execute_node: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    body: list[TSNodeLike],
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a subshell's body in the child shell its caller made.

    The value's ``job_table`` is the subshell's private job table (bash
    forks: the parent's table never sees these jobs). Its ``dispatch``
    lets a subshell honor an `exec` redirect the way the program loop
    does; a subshell is a child shell, so its redirects leave the parent
    unchanged. Its ``sink`` is where each statement's output goes as it
    finishes; the body is a shell of its own, which routes what it wrote
    to its terminal through a copy, so a program nested in it (``$( )``,
    ``eval``) leaves that to it. Its ``execute_fn`` runs the subshell's
    own EXIT action as it ends, bound to its private job table.

    Args:
        deps (ExecuteNodeDeps): what the subshell's body runs against.
        execute_node (Callable): recursion bound to the subshell's own
            job table, so `wait`/`kill`/`jobs` inside see its jobs.
        body (list[TSNodeLike]): ALL subshell children, including
            the `&` tokens that mark background statements (named-only
            lists would run `a & b` synchronously and never set `$!`).
        context (EvaluationContext): the process owner's isolated child session.
        stdin (ByteSource | None): input stream.
        call_stack (CallStack | None): function-call scope, if any.
    """
    job_table = deps.job_table
    dispatch = deps.dispatch
    handed = deps.handed
    decisions = deps.registry.decisions
    sink = deps.sink
    execute_fn = deps.execute_fn
    session = context.session
    inherit_traps(session)
    session.job_output = JobOutput(
        session.job_output or session.tty.jobs, session.terminal
    )
    session._line_open = True
    # A child shell: `shift` or `set --` in it leaves the caller's
    # parameters alone, and it runs in none of the caller's loops.
    call_stack = (call_stack or CallStack()).fork(loops=False, paren=True)
    all_stdout: list[Any] = []
    merged_io = IOResult()
    last_exec = ExecutionNode(command="()", exit_code=0)
    died = False
    bound = fd0_binding(session)
    i = 0
    while i < len(body):
        child = body[i]
        if not child.is_named or child.type == NT.COMMENT:
            i += 1
            continue

        # `set -n` needs no arm here: `execute_node` refuses every
        # node while the option is on, so this loop simply runs a
        # tail of no-ops. The child owns the option, so it cannot
        # leak to the parent.
        is_bg = is_backgrounded(child)
        armed = err_trap_armed(session)
        if is_bg:
            launched, merged_io = await recorded_launch(
                StatementRecorder(session, sink, session.terminal, dispatch),
                all_stdout,
                merged_io,
                partial(
                    handle_background,
                    execute_node,
                    child,
                    None,
                    context,
                    job_table,
                    dispatch,
                    stdin,
                    call_stack,
                    handed,
                    decisions,
                ),
            )
            if isinstance(launched, ExitSignal):
                # A job the subshell cannot fork ends the subshell
                # only, its status the subshell's.
                merged_io = await merged_io.merge(
                    IOResult(
                        exit_code=launched.contained_code,
                        stderr=launched.stderr or None,
                    )
                )
                merged_io.exit_code = launched.contained_code
                record_status(session, launched.contained_code)
                last_exec = ExecutionNode(
                    command="()",
                    exit_code=launched.contained_code,
                    stderr=launched.stderr,
                )
                break
            stdout, io, last_exec = launched
            merged_io = await merged_io.merge(io)
            # Seed $? for later body commands (mirrors program loop).
            record_status(session, io.exit_code)
            if stdout is not None:
                all_stdout.append(stdout)
            i += 2
            continue
        i += 1
        recorder = StatementRecorder(session, sink, session.terminal, dispatch)
        recorder.output_file = diverted_file(session, sink)
        leave = record_jobs(session, recorder)

        async def statement() -> tuple[
            ByteSource | None, IOResult, ExecutionNode
        ]:
            with recording(recorder, recorder.files):
                stdout, io, ran = await execute_node(
                    child,
                    context,
                    statement_stdin(session, stdin, bound),
                    call_stack,
                    sink=recorder,
                )
            return (
                await finish_statement(stdout, io, session, child, ran),
                io,
                ran,
            )

        try:
            stdout, io, last_exec = await run_program(
                child, context, statement
            )
            written = await divert_statement(
                recorder,
                await statement_output(recorder, stdout, io),
                io,
                child,
                last_exec.command or "",
            )
            try:
                merged_io = await land(written, sink, all_stdout, merged_io)
            except PipeClosed:
                # A closed pipe ends a forked writer alone, with 141, unless
                # it answers itself (`tee -p`); the subshell's own write ends
                # it below.
                if sink is None or not await answer_closed(io, sink.emit):
                    if not writer_forks(child, session, io):
                        raise
                    io.exit_code = SIGPIPE_STATUS
                record_status(session, io.exit_code)
            merged_io = await merged_io.merge(io)
            merged_io = await land(
                await run_err_trap(
                    execute_fn,
                    child,
                    io.exit_code,
                    session,
                    armed,
                    statement_stdin(session, stdin, bound),
                    call_stack,
                    last_exec,
                ),
                sink,
                all_stdout,
                merged_io,
            )
            merged_io = await land_late(recorder, leave, all_stdout, merged_io)
            merged_io = await land(
                await run_signal_traps(
                    execute_fn,
                    session,
                    statement_stdin(session, stdin, bound),
                    call_stack,
                    sink,
                ),
                sink,
                all_stdout,
                merged_io,
            )
        except (ExitSignal, ReturnSignal) as sig:
            merged_io, last_exec = await _subshell_ended(
                sig, recorder, child, all_stdout, merged_io
            )
            merged_io = await land_late(recorder, leave, all_stdout, merged_io)
            break
        except PipeClosed:
            # The subshell's own write met a closed pipe: SIGPIPE ends it.
            died = True
            merged_io, last_exec = await _subshell_ended(
                ExitSignal(SIGPIPE_STATUS),
                recorder,
                child,
                all_stdout,
                merged_io,
            )
            break
        except BaseException:
            await recorder.close()
            raise
        finally:
            leave()
            await recorder.files.keep()
        if errexit_acts(child, io.exit_code, session):
            break
    # The EXIT action writes as the subshell's statements do, as it runs.
    cleanup = await run_exit_trap(
        execute_fn,
        session,
        merged_io.exit_code,
        statement_stdin(session, stdin, bound),
        call_stack,
        sink,
    )
    await session.end_substitutions()
    if cleanup is not None:
        merged_io = await land(
            as_written(
                await cleanup.materialize_stdout(),
                await cleanup.materialize_stderr(),
            ),
            sink,
            all_stdout,
            merged_io,
        )
        merged_io.exit_code = cleanup.exit_code
        last_exec = ExecutionNode(command="()", exit_code=cleanup.exit_code)
    process = current_caller().process
    if (
        died
        and process is not None
        and process.record.pid == session.process_id
    ):
        # Its process died of it, once its EXIT action ran.
        process.program_signaled(SIGPIPE)
    if len(all_stdout) == 1:
        return all_stdout[0], merged_io, last_exec
    combined = async_chain(all_stdout) if all_stdout else None
    return combined, merged_io, last_exec
