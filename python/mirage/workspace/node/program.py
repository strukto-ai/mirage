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

import logging
from collections.abc import Awaitable, Callable, Sequence
from functools import partial
from typing import Any

from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.io import IOResult
from mirage.io.errors import PipeClosed
from mirage.io.pipe import BytePipe
from mirage.io.stream import async_chain
from mirage.io.types import ByteSource, materialize
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.observe.context import active_records
from mirage.shell.bytes import decode_text, encode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import Channel, JobConsole
from mirage.shell.constants import SIGPIPE_STATUS
from mirage.shell.descriptors import Recorder, StreamOwner
from mirage.shell.errors import DiscardSignal, ExitSignal, ReturnSignal
from mirage.shell.helpers import (
    get_text,
    is_backgrounded,
    same_line,
    source_row,
)
from mirage.shell.node_kind import pipeline_transparent
from mirage.shell.parse.constants import PARSED_WORDS
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.background import handle_background, run_program
from mirage.workspace.executor.builtins.alias.alias import expanding_aliases
from mirage.workspace.executor.builtins.exec import (
    divert_statement,
    diverted_file,
)
from mirage.workspace.executor.control import (
    LoopSignal,
    Unwinding,
    carried,
    quick_line,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.statement import (
    as_written,
    errexit_acts,
    failed_read,
    fd0_binding,
    land,
    land_late,
    record_jobs,
    record_status,
    recording,
    statement_output,
    statement_stdin,
)
from mirage.workspace.executor.traps import (
    err_trap_armed,
    run_err_trap,
    run_exit_trap,
    run_signal_traps,
)
from mirage.workspace.history.line import LineHistory
from mirage.workspace.node.admission import commands_held
from mirage.workspace.session.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

# Runs a line's statements on the session's shell (``handle_line``): the
# statements, what they read and where they write.
LineWalk = Callable[
    [list[TSNodeLike], ByteSource | None, JobConsole],
    Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode, int | None]],
]


class StatementRecorder(Recorder):
    """Forward ordinary output while retaining chunks needing descriptor routing."""

    def __init__(self, session: SessionState, sink: JobConsole | None) -> None:
        super().__init__()
        self._session = session
        self._sink = sink

    def _forward(self) -> JobConsole | None:
        if (
            not self.chunks
            and self._session.exec_stdout is None
            and self._session.exec_stderr is None
        ):
            return self._sink
        return None

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        sink = self._forward()
        return sink.pipe_for(channel) if sink is not None else None

    async def emit(self, channel: Channel, data: bytes) -> None:
        sink = self._forward()
        if sink is not None:
            await sink.emit(channel, data)
        else:
            await super().emit(channel, data)


async def recorded_launch(
    session: SessionState,
    sink: JobConsole | None,
    own: StreamOwner | None,
    all_stdout: list[ByteSource | None],
    merged_io: IOResult,
    launch: Callable[
        [], Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
) -> tuple[
    tuple[ByteSource | None, IOResult, ExecutionNode] | ExitSignal, IOResult
]:
    """Launch a job as the statement it is.

    What jobs write meanwhile, the job itself as it runs first
    (``handle_background``) included, goes into a recorder of the
    launch's own and lands among what the shell's statements write, as
    any statement's does (``record_jobs``), behind what they wrote
    before it. A closed pipe ends the job that wrote to it, so the shell
    goes on. A shell that cannot fork the job gives the signal that ends
    it in place of the launch's result.

    Args:
        session (SessionState): the shell launching the job.
        sink (JobConsole | None): the shell's sink, if it has one.
        own (StreamOwner | None): the stream owner of the shell's
            terminal.
        all_stdout (list[ByteSource | None]): stdout the shell returns.
        merged_io (IOResult): the shell's result so far.
        launch (Callable[[], Awaitable[tuple[ByteSource | None,
            IOResult, ExecutionNode]]]): launches the job.
    """
    recorder = StatementRecorder(session, sink)
    recorder.output_file = diverted_file(session, sink)
    leave = record_jobs(session, recorder)
    launched: tuple[ByteSource | None, IOResult, ExecutionNode] | ExitSignal
    try:
        try:
            launched = await launch()
        except ExitSignal as sig:
            launched = sig
        try:
            merged_io = await land_late(
                recorder, leave, own, sink, all_stdout, merged_io
            )
        except PipeClosed:
            logger.debug("job: its output found a closed pipe")
            await recorder.close()
        return launched, merged_io
    finally:
        leave()


async def execute_program(
    deps: ExecuteNodeDeps,
    recurse: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
    inline: bool = False,
    walk: LineWalk | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Execute program node (root / semicolon-separated).

    The value's ``dispatch`` is threaded so an active ``exec`` redirect
    can send each statement's output to its file. Its ``handed`` and
    its registry's ``decisions`` are the line's hand-off and what holds
    it, for a background job to borrow. Its ``sink`` takes each statement's
    output as it finishes, in the order it was written, instead of the
    result.
    The outermost program of a session's line routes what a statement
    wrote to the session's terminal through a copy (``exec 3>&1``); a
    nested one (``eval``, ``source``) leaves that to it. An ``inline``
    program runs on its caller's frames (``eval``, ``source``, an alias,
    ``$( )``), so an ``exit``, ``return``, ``break`` or ``continue`` goes
    on into the caller, after what the program wrote; any other program
    is a shell of its own and ends there, running its EXIT action
    through ``execute_fn``. Either resumes at its next line after an
    error that discards one, unless it runs in a child shell. ``set -n``
    stops the loop at the next statement, so a later ``set +n`` never
    runs. ``set -v`` echoes each input line once, as the first statement
    on it runs, from the line after the last one echoed, comments and
    blank lines included, so ``set -v; echo a`` echoes nothing.
    A line whose statements the session's shell runs every one of itself
    runs there through ``walk``, as one statement, the loop running on
    from any statement the shell hands back.

    Args:
        deps (ExecuteNodeDeps): what the program runs against.
        recurse (Callable): the node recursion.
        node (TSNodeLike): the program node.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        call_stack (CallStack | None): shell call stack.
        inline (bool): whether the program runs on its caller's frames.
        walk (LineWalk | None): runs the line on the session's shell.
    """
    session = context.session
    # Every program loop is one parse, which is the unit bash's alias
    # rule counts in: an alias defined on this parse and row is not
    # expanded by a use on the same parse and row. Restored on the way
    # out so a nested parse (`eval`, `source`, `bash -c`) does not leave
    # its id on the enclosing one.
    session._parse_seq += 1
    outer_parse = (
        session._parse_current,
        session._parse_row,
        session._line_row,
        session._line_rows,
        session._line_node,
    )
    session._parse_current = session._parse_seq
    start, line_start = parse_rows(session, inline)
    session._parse_from = None
    session._parse_row = start
    session._line_row = line_start
    session._line_rows = reread_lines(node) if session._reread else None
    session._reread = False
    root = not session._line_open
    session._line_open = True
    try:
        return await _run_program(
            deps,
            recurse,
            node,
            context,
            stdin,
            call_stack,
            session.terminal if root else None,
            inline,
            walk,
        )
    finally:
        (
            session._parse_current,
            session._parse_row,
            session._line_row,
            session._line_rows,
            session._line_node,
        ) = outer_parse
        if root:
            session._line_open = False
            session.errexit_exiting = False


async def _statement(
    recurse: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    child: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
    recorder: StatementRecorder,
) -> tuple[bytes | None, IOResult, ExecutionNode]:
    """Run one statement of a program to the end of its output.

    Args:
        recurse (Callable): the node recursion.
        child (TSNodeLike): the statement.
        context (EvaluationContext): the program's evaluation.
        stdin (ByteSource | None): the statement's standard input.
        call_stack (CallStack | None): the program's frames.
        recorder (StatementRecorder): where it writes as it runs.
    """
    with recording(recorder):
        stdout, io, ran = await recurse(
            child, context, stdin, call_stack, sink=recorder
        )
    return await _drained(stdout, io, ran)


async def _drained(
    stdout: ByteSource | None, io: IOResult, ran: ExecutionNode
) -> tuple[bytes | None, IOResult, ExecutionNode]:
    """A statement's output read to its end. Lazy reads (head or tail
    opening the stream mid-pipeline) can fail on the first pull, which
    is the command's failure.

    Args:
        stdout (ByteSource | None): what it returned.
        io (IOResult): its result.
        ran (ExecutionNode): its node.
    """
    try:
        return await materialize(stdout), io, ran
    except SyncModeNotImplementedError:
        raise
    except OSError as exc:
        await failed_read(io, exc, ran)
    except Exception as exc:
        existing = await materialize(io.stderr)
        io.stderr = existing + encode_text(f"{exc}\n")
        io.exit_code = 1
    return None, io, ran


async def _run_program(
    deps: ExecuteNodeDeps,
    recurse: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
    own: StreamOwner | None = None,
    inline: bool = False,
    walk: LineWalk | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    job_table = deps.job_table
    dispatch = deps.dispatch
    handed = deps.handed
    decisions = deps.registry.decisions
    sink = deps.sink
    execute_fn = deps.execute_fn
    session = context.session
    children = node.children
    all_stdout: list[Any] = []
    merged_io = IOResult()
    last_exec = ExecutionNode(command="", exit_code=0)
    ran: list[ExecutionNode] = []
    # The text starts at the first statement's row, after the blank rows
    # an input read again keeps before it.
    first_row = node.start_point[0]
    source_lines = [""] * first_row + get_text(node).split("\n")
    echoed_row = first_row - 1
    bound = fd0_binding(session)
    # bash reads its input a line at a time: lines before one it refuses
    # run first, and a line after a change to what it parses with (an
    # alias of a reserved word, ``extglob``) is read with it.
    reader = execute_fn if node.parent is None else None
    refused = refused_row(node) if reader is not None else None
    parsed = _parse_state(session) if reader is not None else None
    # A typed line bash's reader reads as several commands is recorded a
    # command at a time, as its root reaches each.
    history = current_caller().history
    reading = history if history is not None and history.reads(node) else None
    last_row = -1

    i = 0
    statements = (
        [c for c in children if c.is_named and c.type != NT.COMMENT]
        if walk is not None and refused is None and reading is None
        else []
    )
    # A signal that arrived waits for the next statement to end, so the
    # line runs statement by statement while one waits.
    if (
        walk is not None
        and statements
        and not session.pending_signals
        and session.fatal_signal is None
        and quick_line(session, statements)
        and not await commands_held(
            session, deps.registry, context.frame.routing
        )
    ):
        ended = statements[0]
        recorder = StatementRecorder(session, sink)
        recorder.output_file = diverted_file(session, sink)
        leave = record_jobs(session, recorder)
        try:
            with recording(recorder):
                stdout, io, walked, rest = await walk(
                    statements,
                    statement_stdin(session, stdin, bound),
                    recorder,
                )
            if rest != 0:
                ended = (
                    statements[-1] if rest is None else statements[rest - 1]
                )
                echoed_row = last_row = ended.end_point[0]
                i = (
                    len(children)
                    if rest is None
                    else children.index(statements[rest])
                )
                last_exec = walked
                ran.append(walked)
                if rest is None:
                    record_status(session, io.exit_code, transparent=True)
                written = await divert_statement(
                    dispatch,
                    session,
                    await statement_output(recorder, stdout, io, own, sink),
                    io,
                    statements[0],
                    "",
                )
                merged_io = await land(written, sink, all_stdout, merged_io)
                merged_io = await merged_io.merge(io)
            merged_io = await land_late(
                recorder, leave, own, sink, all_stdout, merged_io
            )
            if rest != 0:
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
        except Unwinding as sig:
            merged_io = await land(
                await statement_output(recorder, None, IOResult(), own, sink),
                sink,
                all_stdout,
                merged_io,
            )
            merged_io = await land_late(
                recorder, leave, own, sink, all_stdout, merged_io
            )
            resumes, merged_io, last_exec = await _unwound(
                sig,
                ended,
                context,
                statement_stdin(session, stdin, bound),
                call_stack,
                sink,
                inline,
                execute_fn,
                all_stdout,
                merged_io,
            )
            ran.append(last_exec)
            i = (
                _next_line(node, children, children.index(ended))
                if resumes
                else len(children)
            )
        finally:
            leave()
    while i < len(children):
        child = children[i]

        reread = (
            child.is_named
            and child.type != NT.COMMENT
            and (
                refused is not None
                and child.end_point[0] >= refused
                or parsed is not None
                and child.start_point[0] > last_row >= 0
                and _parse_state(session) != parsed
            )
        )
        if not reread and (
            not child.is_named or child.type in (NT.ERROR, NT.COMMENT)
        ):
            i += 1
            continue
        if session.shell_options.get("noexec"):
            break
        if reading is not None:
            await reading.reach(child, session, active_records() or [])
        if not reread and child.start_point[0] > echoed_row:
            first = echoed_row + 1
            last = child.end_point[0]
            if session.shell_options.get("verbose") and last >= first:
                text = "\n".join(source_lines[first : last + 1])
                merged_io = await land(
                    [(Channel.STDERR, encode_text(text) + b"\n", False)],
                    sink,
                    all_stdout,
                    merged_io,
                )
            echoed_row = last

        last_row = child.end_point[0]
        if not reread and is_backgrounded(child):
            launched, merged_io = await recorded_launch(
                session,
                sink,
                own,
                all_stdout,
                merged_io,
                partial(
                    handle_background,
                    recurse,
                    child,
                    None,
                    context,
                    job_table,
                    stdin,
                    call_stack,
                    handed,
                    decisions,
                ),
            )
            if isinstance(launched, ExitSignal):
                # A job the shell cannot fork ends the line, as a failed
                # fork(2) ends bash's.
                merged_io = await merged_io.merge(
                    IOResult(
                        exit_code=launched.exit_code,
                        stderr=launched.stderr or None,
                    )
                )
                merged_io.exit_code = launched.exit_code
                record_status(session, launched.exit_code)
                last_exec = ExecutionNode(
                    command=get_text(child),
                    exit_code=launched.exit_code,
                    stderr=launched.stderr,
                )
                ran.append(last_exec)
                break
            stdout, io, last_exec = launched
            ran.append(last_exec)
            # Launching a job is itself a statement: bash sets $? to 0
            # (the launch status), so `false; cmd & echo $?` prints 0.
            record_status(session, io.exit_code)
            if stdout is not None:
                all_stdout.append(stdout)
            merged_io = await merged_io.merge(io)
            i += 2
            continue

        at = i
        i += 1
        armed = err_trap_armed(session)
        # Ordinary output progresses while the statement runs. Descriptor
        # copies and exec diversions retain their order for routing below.
        recorder = StatementRecorder(session, sink)
        recorder.output_file = diverted_file(session, sink)
        leave = record_jobs(session, recorder)
        try:
            # `exec < file` feeds the shell's stdin: a later `read` or
            # `while read` sees it, and each statement reads on from where
            # the one before it stopped.
            if reread and reader is not None:
                with recording(recorder):
                    stdout, io, last_exec = await _read_on(
                        reader,
                        node,
                        child,
                        session,
                        statement_stdin(session, stdin, bound),
                        recorder,
                        call_stack,
                        reading,
                    )
                stdout, io, last_exec = await _drained(stdout, io, last_exec)
            else:
                stdout, io, last_exec = await run_program(
                    child,
                    context,
                    partial(
                        _statement,
                        recurse,
                        child,
                        context,
                        statement_stdin(session, stdin, bound),
                        call_stack,
                        recorder,
                    ),
                    job_table,
                )
            ran.append(last_exec)
            # What was read again stamped its own statuses.
            record_status(
                session,
                io.exit_code,
                transparent=reread or pipeline_transparent(child),
            )
            # An `exec` redirect sends the shell's own output to a file:
            # every statement after the `exec` diverts here, so nothing
            # bubbles to the terminal and stderr lands in its own target.
            written = await divert_statement(
                dispatch,
                session,
                await statement_output(recorder, stdout, io, own, sink),
                io,
                child,
                last_exec.command or "",
            )
            merged_io = await land(written, sink, all_stdout, merged_io)
            merged_io = await merged_io.merge(io)
            merged_io = await land(
                await run_err_trap(
                    execute_fn,
                    child,
                    io.exit_code,
                    session,
                    armed and not reread,
                    statement_stdin(session, stdin, bound),
                    call_stack,
                    last_exec,
                ),
                sink,
                all_stdout,
                merged_io,
            )
            merged_io = await land_late(
                recorder, leave, own, sink, all_stdout, merged_io
            )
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
        except Unwinding as sig:
            # What it wrote before it left; the ERR action answering it
            # left after that was landed.
            merged_io = await land(
                await statement_output(recorder, None, IOResult(), own, sink),
                sink,
                all_stdout,
                merged_io,
            )
            merged_io = await land_late(
                recorder, leave, own, sink, all_stdout, merged_io
            )
            resumes, merged_io, last_exec = await _unwound(
                sig,
                child,
                context,
                statement_stdin(session, stdin, bound),
                call_stack,
                sink,
                inline,
                execute_fn,
                all_stdout,
                merged_io,
            )
            ran.append(last_exec)
            if resumes and not reread:
                i = _next_line(node, children, at)
                continue
            break
        finally:
            leave()
        if errexit_acts(child, io.exit_code, session):
            if not inline:
                merged_io = await _exit_shell(
                    execute_fn,
                    context,
                    io.exit_code,
                    statement_stdin(session, stdin, bound),
                    call_stack,
                    sink,
                    all_stdout,
                    merged_io,
                )
            break
        if reread:
            break
    if reading is not None and i >= len(children):
        reading.read()

    # Statements run in turn are one ``;`` node, so the line's tree keeps
    # every command's result; what a caller reads of the program's own
    # node (its operands, whether it was refused or never opened) stays
    # the last statement's.
    if len(ran) > 1:
        last_exec = ExecutionNode(
            op=";",
            exit_code=merged_io.exit_code,
            children=ran,
            paths=last_exec.paths,
            refused=last_exec.refused,
            unopened=last_exec.unopened,
        )
    if len(all_stdout) == 1:
        return all_stdout[0], merged_io, last_exec
    combined = async_chain(all_stdout) if all_stdout else None
    return combined, merged_io, last_exec


async def _unwound(
    sig: LoopSignal | ReturnSignal | ExitSignal,
    child: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
    sink: JobConsole | None,
    inline: bool,
    execute_fn: Callable[..., Any] | None,
    all_stdout: list[Any],
    merged_io: IOResult,
) -> tuple[bool, IOResult, ExecutionNode]:
    """Settle a signal that unwound out of a statement, or out of the ERR
    action that answered it.

    bash's DISCARD resumes the loop at the next line with ``$?`` at 1. An
    inline program carries anything else on into its caller, after what
    it wrote; any other program ends its shell there: ``exit``, or an
    error bash treats as one.

    Args:
        sig (LoopSignal | ReturnSignal | ExitSignal): one of ``Unwinding``.
        child (TSNodeLike): the statement it left.
        context (EvaluationContext): the shell.
        stdin (ByteSource | None): its standard input.
        call_stack (CallStack | None): its frames.
        sink (JobConsole | None): where its output goes as it is written.
        inline (bool): the program runs on its caller's frames.
        execute_fn (Callable[..., Any] | None): runs the EXIT action.
        all_stdout (list[Any]): what the program wrote so far.
        merged_io (IOResult): its result so far.

    Returns:
        tuple[bool, IOResult, ExecutionNode]: whether the loop resumes,
        the result, and the statement's node.
    """
    session = context.session
    if (
        isinstance(sig, DiscardSignal)
        and not (call_stack is not None and call_stack.subshell)
        and not session.shell_options.get("errexit")
    ):
        merged_io = await land(
            as_written(sig.stdout, sig.stderr),
            sink,
            all_stdout,
            merged_io,
        )
        merged_io.exit_code = sig.exit_code
        record_status(session, sig.exit_code)
        return (
            True,
            merged_io,
            ExecutionNode(
                command=get_text(child),
                exit_code=sig.exit_code,
                stderr=sig.stderr,
            ),
        )
    if isinstance(sig, DiscardSignal):
        # A line loop a child shell runs ends it on a discard with the
        # discard's own status: `( eval ': ${R:=x}' )` and
        # `$( : ${R:=x} )` end with 1, where the `( )` around a bare
        # `: ${R:=x}` ends with 2.
        sig.contained_code = sig.exit_code
    if inline:
        raise await carried(
            sig,
            async_chain(all_stdout) if all_stdout else None,
            merged_io,
        )
    if isinstance(sig, LoopSignal):
        code, stderr = sig.io.exit_code, await materialize(sig.io.stderr)
    else:
        code, stderr = sig.exit_code, sig.stderr
    # What the exit wrote, a trap action's output and exit's own
    # diagnostic, goes out before the EXIT action writes. A write of it
    # that meets a closed pipe ends the shell with SIGPIPE, which runs
    # the EXIT action before it dies of it.
    try:
        merged_io = await land(
            as_written(sig.stdout, stderr), sink, all_stdout, merged_io
        )
    except PipeClosed:
        await _exit_shell(
            execute_fn,
            context,
            SIGPIPE_STATUS,
            stdin,
            call_stack,
            sink,
            all_stdout,
            merged_io,
        )
        raise
    merged_io = await merged_io.merge(IOResult(exit_code=code))
    merged_io = await _exit_shell(
        execute_fn,
        context,
        code,
        stdin,
        call_stack,
        sink,
        all_stdout,
        merged_io,
    )
    record_status(session, merged_io.exit_code)
    return (
        False,
        merged_io,
        ExecutionNode(command="exit", exit_code=merged_io.exit_code),
    )


async def _exit_shell(
    execute_fn: Callable[..., Any] | None,
    context: EvaluationContext,
    code: int,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
    sink: JobConsole | None,
    all_stdout: list[Any],
    merged_io: IOResult,
) -> IOResult:
    """End this shell with ``code``, running its EXIT action after what
    it wrote, and return its result with the status the shell ends with.

    Args:
        execute_fn (Callable[..., Any] | None): runs the action.
        context (EvaluationContext): the shell.
        code (int): the status it ends with.
        stdin (ByteSource | None): its standard input.
        call_stack (CallStack | None): its frames.
        sink (JobConsole | None): where its output goes as it is
            written, the action's too.
        all_stdout (list[Any]): its output so far, extended in place.
        merged_io (IOResult): its result so far.
    """
    session = context.session
    session.shell_exited = True
    cleanup = await run_exit_trap(
        execute_fn, session, code, stdin, call_stack, sink
    )
    if cleanup is None:
        merged_io.exit_code = code
        return merged_io
    all_stdout.append(cleanup.stdout)
    merged_io = await merged_io.merge(IOResult(stderr=cleanup.stderr))
    merged_io.exit_code = cleanup.exit_code
    return merged_io


def _next_line(
    node: TSNodeLike, children: Sequence[TSNodeLike], i: int
) -> int:
    """The first statement after ``children[i]`` on a later line
    (``same_line``), where a discarded line resumes.

    Args:
        node (TSNodeLike): the program.
        children (Sequence[TSNodeLike]): its children.
        i (int): the statement that discarded its line.
    """
    j = i + 1
    while j < len(children) and same_line(node, children[j - 1], children[j]):
        j += 1
    return j


def parse_rows(session: SessionState, inline: bool) -> tuple[int, int]:
    """Where the parse about to run starts: its row in the text that
    spelled it (``_parse_row``) and the same row as ``$LINENO`` counts it
    (``_line_row``). A sourced file and the rest of an input read again
    start where ``_parse_from`` says; a nested parse (``eval``, a
    backtick) numbers on from the row the running command ends on, as
    bash's reader stands there, and a ``$( )`` or ``<( )`` body from the
    running command's own line; any other at 0.

    Args:
        session (SessionState): shell session state.
        inline (bool): the parse runs on its caller's frames.
    """
    if session._parse_from is not None:
        return session._parse_from, session._parse_from
    running = session._line_node
    if not inline or running is None:
        return 0, 0
    ends = source_row(running, end=True)
    if session._reread:
        return session._parse_row + ends, session.line_number - 1
    return session._parse_row + ends, session._line_row + session.counted_line(
        running, end=True
    )


def reread_lines(node: TSNodeLike) -> dict[int, tuple[int, int]]:
    """The line a ``$( )`` or ``<( )`` body numbers each of its nodes by,
    and the line each ends on, by id, on from the command running it:
    bash reads the body again as it prints it (``ShellNode.reread_lines``).

    Args:
        node (TSNodeLike): the body's program.
    """
    return {id_: (line, end) for id_, line, end in node.reread_lines()}


def refused_row(node: TSNodeLike) -> int | None:
    """The row of the first line a parsed input's refusal belongs to, when
    lines bash reads and runs come before it: bash reads its input a line
    at a time, so those run first and the rest is read again from that
    row (``_read_on``). None when the input is refused from its first
    line, or not at all.

    Args:
        node (TSNodeLike): a parsed input's root.
    """
    if getattr(node, "error", False) is None:
        return None
    statements = [
        c for c in node.children if c.is_named and c.type != NT.COMMENT
    ]
    if not statements or statements[-1].type != NT.ERROR:
        return None
    refused = statements[-1].start_point[0]
    row = next(
        c.start_point[0] for c in statements if c.end_point[0] >= refused
    )
    if not any(c.end_point[0] < row for c in statements):
        return None
    return row


def _parse_state(session: SessionState) -> tuple[frozenset[str], bool]:
    """What a later line's parse depends on: the aliases expanding now of
    the words the parser reads as syntax, and ``extglob``. Any other
    alias expands as its command runs.

    Args:
        session (SessionState): shell session state.
    """
    return (
        expanding_aliases(session) & PARSED_WORDS,
        bool(session.shopts.get("extglob", False)),
    )


async def _read_on(
    execute_fn: Callable[..., Any],
    node: TSNodeLike,
    child: TSNodeLike,
    session: SessionState,
    stdin: ByteSource | None,
    sink: JobConsole | None,
    call_stack: CallStack | None,
    reading: LineHistory | None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Read the input again from ``child`` on, as bash reads its next
    line: with the aliases as they are now, and refused there if bash
    refuses it. The rows before it stay as blank lines, so its
    diagnostics and ``$LINENO`` keep their numbers.

    Args:
        execute_fn (Callable[..., Any]): runs a nested line.
        node (TSNodeLike): the input's root.
        child (TSNodeLike): the statement the rest starts at.
        session (SessionState): shell session state.
        stdin (ByteSource | None): the statement's standard input.
        sink (JobConsole | None): where its statements write.
        call_stack (CallStack | None): the program's frames.
        reading (LineHistory | None): the line's history, when the
            program reads its line.
    """
    original: bytes = getattr(node, "source_text", b"")
    at: int = getattr(node, "offsets", ())[child.start_byte]
    rest = original[at:]
    rows = original.count(b"\n", 0, at)

    async def run() -> IOResult:
        session._parse_from = session._parse_row
        try:
            io: IOResult = await execute_fn(
                decode_text(b"\n" * rows + rest),
                session_id=session.session_id,
                stdin=stdin,
                sink=sink,
                call_stack=call_stack,
            )
        finally:
            session._parse_from = None
        return io

    if reading is None:
        io = await run()
    else:
        # The root the rest is read as takes the line's history over
        # through this call alone, never a job's root that runs meanwhile.
        token = bind_caller(
            current_caller().changed({"history": reading.read_on(at - rows)})
        )
        try:
            io = await run()
        finally:
            reset_caller(token)
    return (
        io.stdout,
        io,
        ExecutionNode(command=decode_text(rest), exit_code=io.exit_code),
    )
