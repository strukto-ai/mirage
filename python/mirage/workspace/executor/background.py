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
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Iterable,
    Sequence,
)
from contextlib import aclosing
from dataclasses import replace
from typing import Any

from mirage.bridge.sync import soon
from mirage.commands.builtin.utils.limit import run_with_timeout
from mirage.context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.errors.types import CommandTimeoutError
from mirage.execution.context import new_line_id
from mirage.execution.job import JobHandle, JobState, JobTable, JobWaits
from mirage.execution.job.constants import (
    ENDING_SIGNALS,
    STOP_WAIT_SECONDS,
)
from mirage.execution.job.waits import Held, Hold
from mirage.execution.line.handle import LineHandle
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.table import ProcessTable
from mirage.execution.process.types import ProcessRunner
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput, hold_inputs
from mirage.io.errors import LineEnded, PipeClosed
from mirage.io.pipe import BytePipe, pipe_read_by, writes_to
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource, UnreadableInput
from mirage.io.yield_budget import run_first
from mirage.machine.constants import RUN_START_WAIT_SECONDS
from mirage.policy.builtin.output_cap import LINE_NAME
from mirage.policy.decisions import Decisions, is_pending
from mirage.policy.types import HandOff
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import (
    Channel,
    JobConsole,
    JobOutput,
    OwnedStream,
    Tee,
)
from mirage.shell.console.utils import interleaved
from mirage.shell.constants import (
    FD_BOTH,
    FD_STDOUT,
    FORK_FAILED,
    FORK_FAILED_STATUS,
    OUTPUT_FDS,
    SHELL_IGNORED_SIGNALS,
    SIGTERM,
    TIMEOUT_STATUS,
)
from mirage.shell.descriptors import named_descriptor
from mirage.shell.errors import ExitSignal, ReturnSignal
from mirage.shell.helpers import (
    REDIRECT_NODE_TYPES,
    get_pipeline_stages,
    get_redirects,
    get_text,
    is_backgrounded,
)
from mirage.shell.node_kind import (
    background_pipeline,
    runs_exit_action,
    simple_command,
)
from mirage.shell.parse.names import command_args, command_invocations
from mirage.shell.parse.program import retain_programs
from mirage.shell.printer import job_texts
from mirage.shell.signals import (
    signal_report,
    signal_reported,
)
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.types import PathSpec, PolicyDecision
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.builtins.exec import ForkRoute, settle_holds
from mirage.workspace.executor.builtins.jobspec import session_of
from mirage.workspace.executor.statement import (
    answer_closed,
    failed_read,
    forks,
    nested_shell,
    record_status,
    reported_command,
    statement_stdin,
)
from mirage.workspace.executor.traps import (
    arm_signals,
    ignored_signals,
    inherit_traps,
    own_action,
    start_job_traps,
    traps_its_end,
)
from mirage.workspace.lookup.constants import CAPTURABLE_BUILTINS, SHELL_NAMES
from mirage.workspace.node.occurrence import occurrence_of
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)


async def tagged(
    channel: Channel, stream: AsyncIterator[bytes]
) -> AsyncGenerator[tuple[Channel, bytes], None]:
    """``stream``'s chunks, each with the channel they go out on.

    Args:
        channel (Channel): the channel.
        stream (AsyncIterator[bytes]): the output.
    """
    async for chunk in stream:
        yield channel, chunk


class JobCopy(JobConsole):
    """Where a job's output goes on from its own console, and a process
    substitution's from its shell.

    A line can end, its output with it, beneath such a write. What the
    line had not taken goes where jobs write next, as the next write
    does.

    Args:
        target (JobConsole): where the shell that started it writes.
    """

    def __init__(self, target: JobConsole) -> None:
        super().__init__()
        self.target = target

    async def emit(self, channel: Channel, data: bytes) -> None:
        try:
            await self.target.emit(channel, data)
        except LineEnded as ended:
            await self.emit(channel, data[ended.written :])

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        try:
            await self.target.emit_to(stream, data)
        except LineEnded as ended:
            await self.emit_to(stream, data[ended.written :])


async def pump(
    console: JobConsole,
    channel: Channel,
    stream: ByteSource | None,
    io: IOResult | None = None,
) -> None:
    """Send a command's output to a console as chunks arrive.

    Consuming the stream piece by piece rather than materializing it
    whole is what lets a reader watch a running job. A command that
    computes its output eagerly still lands in one chunk, because there
    was nothing to observe before it finished. A pipe is drained before
    the next chunk is pulled, so a reader that closed stops the source
    before it fetches more; a source that reads nothing to make its
    bytes (``OutputStream.eager``) runs ahead into the pipe's buffer, as
    bash's ``seq 1 | sleep 30`` writer does and exits. A steady source
    on a shell's pipe goes on once its reader left (``_run_on``), so it
    ends with its own status or a broken pipe as bash's writer does;
    output already made (bytes) is steady. What a pipeline passes on (the
    stream of its last pipe) waits as that pipe does, which feeds the one
    written here meanwhile. What the source reads as it is pulled knows
    where it writes (``writes_to``). A write that fails closes the source
    too, as TypeScript's ``for await`` does. With ``io``, the stderr the command
    writes as its stream is read goes out among the chunks
    (``interleaved``); the rest stays on ``io``.

    Args:
        console (JobConsole): where the output goes.
        channel (Channel): which stream the bytes belong to.
        stream (ByteSource | None): the output to drain.
        io (IOResult | None): the result whose stderr the stream writes.
    """
    if stream is None:
        return
    own = console.pipe_for(channel)
    with writes_to(own):
        await _pull(console, channel, stream, io, own)


async def _pull(
    console: JobConsole,
    channel: Channel,
    stream: ByteSource,
    io: IOResult | None,
    own: BytePipe | None,
) -> None:
    """Pull a command's output into a console (``pump``).

    Args:
        console (JobConsole): where the output goes.
        channel (Channel): which stream the bytes belong to.
        stream (ByteSource): the output to drain.
        io (IOResult | None): the result whose stderr the stream writes.
        own (BytePipe | None): the pipe the output goes into, if any.
    """
    steady = isinstance(stream, bytes) or (
        isinstance(stream, OutputStream) and stream.steady
    )
    relayed = pipe_read_by(stream)
    if own is not None:
        own.begin_writer(steady, relayed)
    try:
        if isinstance(stream, bytes):
            if stream:
                await console.emit(channel, stream)
            return
        eager = isinstance(stream, OutputStream) and stream.eager
        pairs = (
            interleaved(stream, io)
            if io is not None
            else tagged(channel, stream)
        )
        async with aclosing(pairs) as parts:
            async for part_channel, chunk in parts:
                if chunk:
                    await console.emit(part_channel, chunk)
                pipe = console.pipe_for(part_channel)
                if pipe is not None:
                    if not eager:
                        await pipe.drain()
                    if pipe.closed_reader:
                        if steady and pipe.runs_on():
                            try:
                                await _run_on(console, parts, pipe, len(chunk))
                            finally:
                                pipe.stop_run_on()
                        return
    finally:
        if own is not None:
            own.end_writer(steady, relayed)
        await close_quietly(stream)


async def _run_on(
    console: JobConsole,
    parts: AsyncIterator[tuple[Channel, bytes]],
    pipe: BytePipe,
    ahead: int,
) -> None:
    """Go on pulling a writer whose reader left (``BytePipe.run_on``): it
    ends with its own status when its output ends within the room its
    pipe's buffer had, and with a broken pipe once it passes it, or once
    it reads what came after its reader left. What it writes to another
    channel still goes out; a writer whose input starts to wait
    (``BytePipe.runs_on``) writes what it pulled after its reader is
    gone, a broken pipe too.

    Args:
        console (JobConsole): where the output goes.
        parts (AsyncIterator[tuple[Channel, bytes]]): the rest of it.
        pipe (BytePipe): the pipe whose reader left.
        ahead (int): the bytes counted past the reader so far.
    """
    pipe.run_on(ahead)
    # What its input's writers write without waiting, processes would have
    # written before a reader could leave.
    await run_first()
    pipe.settle()
    async for part_channel, chunk in parts:
        if console.pipe_for(part_channel) is not pipe:
            if chunk:
                await console.emit(part_channel, chunk)
            continue
        pipe.take_room(len(chunk))
        if not pipe.runs_on():
            if chunk:
                raise PipeClosed()
            return


async def drained(
    sink: JobConsole,
    stdout: ByteSource | None,
    io: IOResult,
    exec_node: ExecutionNode,
) -> tuple[None, IOResult, ExecutionNode]:
    """Write a finished statement's returned output to a sink.

    Its stderr goes among its stdout as the stream wrote it, the rest
    after (``interleaved``); what it already wrote there as it ran (a
    function body, a redirected group) came first. A read its stream fails is the
    statement's own failure (``failed_read``). The result carries no
    output, so nothing lands twice.

    Args:
        sink (JobConsole): where the statement writes.
        stdout (ByteSource | None): the output it returned.
        io (IOResult): its result, its stderr emptied once written.
        exec_node (ExecutionNode): its record.
    """
    try:
        await pump(sink, Channel.STDOUT, stdout, io)
    except OSError as exc:
        await failed_read(io, exc, exec_node)
    except asyncio.CancelledError:
        # A statement its caller stopped (a deadline over `tail -f`) still
        # leaves what it had said on stderr, as a killed process's writes
        # stay written; TypeScript's abort ends the stream instead, and
        # sends it below.
        held = io.stderr
        if isinstance(held, bytes) and held:
            await sink.emit(Channel.STDERR, held)
            io.stderr = None
        raise
    except PipeClosed:
        # SIGPIPE keeps what the writer already said on stderr (`cat
        # /missing big > >(head -c 1)`), unless it answers itself (`tee -p`).
        await _send_stderr(sink, io)
        if not await answer_closed(io, sink.emit):
            raise
        exec_node.exit_code = io.exit_code
    if io.output is not None:
        exec_node.exit_code = io.exit_code
    await _send_stderr(sink, io)
    return None, io, exec_node


async def _send_stderr(sink: JobConsole, io: IOResult) -> None:
    """Write a statement's stderr to its sink, emptying it in the result.

    Args:
        sink (JobConsole): where the statement writes.
        io (IOResult): its result.
    """
    stderr = await io.materialize_stderr()
    if stderr:
        await sink.emit(Channel.STDERR, stderr)
        io.stderr = None


def held_key(stream: OwnedStream) -> Held:
    """How a child holds a stream of a shell around it (``Hold``).

    Args:
        stream (OwnedStream): the stream.
    """
    return stream.owner, stream.channel


def handed_streams(
    session: SessionState,
) -> dict[int, tuple[Held, Channel | OwnedStream]]:
    """The streams a child is handed, by descriptor, each as the child has
    it and as its shell hands it on: its stdout and stderr where an
    ``exec`` left them (``exec 2>&1`` crosses stderr over) and the copies
    the shell holds (``3>&1``). A stream sent to a file or closed is gone.

    Args:
        session (SessionState): the shell that starts it.
    """
    fds: dict[int, tuple[Held, Channel | OwnedStream]] = {}
    for channel, fd in OUTPUT_FDS.items():
        moved = session.moved(fd)
        if moved is None:
            fds[fd] = ((None, channel), channel)
        elif moved.stream is not None:
            fds[fd] = ((None, channel), moved.stream)
    for fd, descriptor in session.descriptors.items():
        stream = descriptor.stream
        if fd > 2 and stream is not None:
            origin = stream.origin or stream
            fds[fd] = (held_key(origin), origin)
    return fds


def job_streams(
    node: TSNodeLike, session: SessionState
) -> list[tuple[Held, Channel | OwnedStream]]:
    """The streams a job started from ``node`` holds (``handed_streams``).
    The job lets go of them as its redirects point it elsewhere
    (``settle_holds``), but for a pipeline, whose stages do, so what each
    is started with counts already.

    Args:
        node (TSNodeLike): the job's command.
        session (SessionState): the shell that starts it.
    """
    handed = handed_streams(session)
    redirected = node.type == NT.REDIRECTED_STATEMENT
    command, redirects = get_redirects(node) if redirected else (node, [])
    if command is None or not background_pipeline(node):
        return list(handed.values())
    stages = get_pipeline_stages(command, redirects)
    held: list[tuple[Held, Channel | OwnedStream]] = []
    for i, (stage, hoisted) in enumerate(
        zip(stages.commands, stages.redirects)
    ):
        fds = dict(handed)
        if i < len(stages.commands) - 1:
            fds.pop(FD_STDOUT, None)
        own = (
            get_redirects(stage)[1]
            if stage.type == NT.REDIRECTED_STATEMENT
            else []
        )
        for r in (*own, *hoisted):
            for made in named_descriptor(r, fds.__contains__) or (r,):
                copied = (
                    fds.get(made.target)
                    if isinstance(made.target, int)
                    else None
                )
                for fd in (
                    OUTPUT_FDS.values() if made.fd == FD_BOTH else (made.fd,)
                ):
                    fds.pop(fd, None)
                    if copied is not None:
                        fds[fd] = copied
        held += fds.values()
    return held


def _statements(node: TSNodeLike) -> list[TSNodeLike]:
    return [c for c in node.named_children if c.type != NT.COMMENT]


def stays_shell(node: TSNodeLike, session: SessionState) -> bool:
    """Whether a job runs in a shell, which holds what its parent's
    redirects set aside (``SessionState.kept``). One program does not. A
    subshell does until its last command starts (``in_place``); one that
    ``!`` negates, or a pipeline's stage, counts as that command from the
    start.

    Args:
        node (TSNodeLike): the job's command.
        session (SessionState): the shell that starts it.
    """
    if node.type == NT.REDIRECTED_STATEMENT:
        body = get_redirects(node)[0]
        return body is not None and stays_shell(body, session)
    if node.type == NT.NEGATED_COMMAND:
        lasts = node.named_children[:1]
    elif node.type == NT.PIPELINE:
        lasts = list(get_pipeline_stages(node).commands)
    else:
        return node.type == NT.SUBSHELL or not forks(node, session)
    for last in lasts:
        if last.type == NT.REDIRECTED_STATEMENT:
            last = get_redirects(last)[0] or last
        while last.type in (NT.SUBSHELL, NT.LIST) and _statements(last):
            last = _statements(last)[-1]
        if last.type == NT.SUBSHELL or not forks(last, session):
            return True
    return False


def in_place(command: TSNodeLike, session: SessionState) -> bool:
    """Whether bash runs a program or a subshell in the place of the
    subshell it ends, which is no shell from then on: the only command of
    a subshell, or the last of several when it is a program with no
    redirect and the subshell has no trap to run after it.

    Args:
        command (TSNodeLike): the command, under any redirects, as its
            subshell starts it.
        session (SessionState): the subshell.
    """
    if not forks(command, session):
        return False
    parent = command.parent
    redirected = parent is not None and parent.type == NT.REDIRECTED_STATEMENT
    last = parent if parent is not None and redirected else command
    listed = False
    while last.parent is not None and last.parent.type == NT.LIST:
        if _statements(last.parent)[-1].id != last.id:
            return False
        last, listed = last.parent, True
    if last.parent is None or last.parent.type != NT.SUBSHELL:
        return False
    commands = _statements(last.parent)
    if commands[-1].id != last.id or (listed and len(commands) > 1):
        return False
    if len(commands) == 1 and not listed:
        return True
    return (
        command.type == NT.COMMAND
        and not redirected
        and not any(
            child.type in REDIRECT_NODE_TYPES
            for child in command.named_children
        )
        and not traps_its_end(session)
    )


def capture_hold(
    waits: JobWaits,
    start: JobConsole,
    streams: Iterable[tuple[Held, Channel | OwnedStream]],
    ended: Callable[[], Awaitable[None]],
) -> list[Hold]:
    """Count a child in each capture one of its streams leads into, held
    by those streams.

    Args:
        waits (JobWaits): the waits of the innermost capture around it.
        start (JobConsole): where the child writes.
        streams (Iterable[tuple[Held, Channel | OwnedStream]]): what it
            holds open (``job_streams``).
        ended (Callable[[], Awaitable[None]]): returns once it has ended.
    """
    held: dict[JobWaits, set[Held]] = {}
    for own, stream in streams:
        into = waits.reached(start, stream)
        if into is not None:
            held.setdefault(into, set()).add(own)
    return [into.add(ended, streams) for into, streams in held.items()]


def one_program(left: TSNodeLike, session: SessionState) -> bool:
    """Whether a job is one program (``program_word``).

    Args:
        left (TSNodeLike): the job's command.
        session (SessionState): the session the job is forked from.
    """
    return program_word(left, session) is not None


def program_word(left: TSNodeLike, session: SessionState) -> str | None:
    """The word naming the program a job is, None when it is not one, as
    bash runs ``cmd &`` as the program
    itself: a simple command whose word names neither a function nor a
    shell builtin a runtime cannot take (``eval``, ``source``), either of
    which keeps a shell between the job and the program, and which the
    signal ends. ``exec`` and ``command`` run the word after their
    options in place, so that word is the one judged; ``command -v``
    only looks it up. A word an expansion spells, or one still quoting a
    character (``e\\val``), is not known before it runs, and words that
    run commands of their own (``$( )``) run them as the job, so neither
    is one.

    Args:
        left (TSNodeLike): the job's command.
        session (SessionState): the session the job is forked from.
    """
    words = program_words(left, session)
    return words[0] if words else None


def _statement_command(left: TSNodeLike) -> TSNodeLike | None:
    """The command a statement is, through the redirects around it; None
    for one that is not a command (an assignment alone, a compound one).

    Args:
        left (TSNodeLike): the statement.
    """
    body: TSNodeLike | None = left
    if left.type == NT.REDIRECTED_STATEMENT:
        body = next(
            (
                c
                for c in left.named_children
                if c.type not in REDIRECT_NODE_TYPES
            ),
            None,
        )
    return body if body is not None and body.type == NT.COMMAND else None


def program_text(left: TSNodeLike, session: SessionState) -> str | None:
    """How ``ps`` shows a job or a pipeline stage that is one plain
    command: its words as typed from the command's name on, with none of
    the assignments or redirects around them, and from the program on
    where ``exec`` or ``command`` runs one in place (``program_word``).
    None for anything else, which shows as typed.

    Args:
        left (TSNodeLike): the job's or the stage's command.
        session (SessionState): the session it is forked from.
    """
    command = _statement_command(left)
    if command is None or len(command_invocations(left)) != 1:
        return None
    name = command.child_by_field_name("name")
    if name is None:
        return None
    typed = [name, *command_args(command)]
    words = program_words(left, session)
    if words:
        typed = typed[len(typed) - len(words) :]
    return " ".join(get_text(word) for word in typed)


def program_words(
    left: TSNodeLike, session: SessionState
) -> list[str | None] | None:
    """``program_word``'s word and the words after it, None when the job
    is not one program.

    Args:
        left (TSNodeLike): the job's command.
        session (SessionState): the session the job is forked from.
    """
    if not simple_command(left):
        return None
    invocations = command_invocations(left)
    if len(invocations) != 1:
        return None
    head, args = invocations[0]
    words = [head, *args]
    while words and words[0] in ("exec", "command"):
        wrapper, words = words[0], words[1:]
        while words and words[0] is not None and words[0].startswith("-"):
            if wrapper == "command" and set(words[0]) & {"v", "V"}:
                return None
            words = words[2:] if words[0] == "-a" else words[1:]
    head = words[0] if words else None
    if (
        head is None
        or "\\" in head
        or (head in SHELL_NAMES and head not in CAPTURABLE_BUILTINS)
        or head in session.functions
    ):
        return None
    return words


def _on_a_machine(left: TSNodeLike, context: EvaluationContext) -> bool:
    """Whether a job is one program a runtime past the workspace runs,
    which has a pid of its own there (``runs_on_machine``).

    Args:
        left (TSNodeLike): the job's command.
        context (EvaluationContext): the line's evaluation.
    """
    session = context.session
    routing = context.frame.routing
    words = program_words(left, session)
    if not words or routing is None:
        return False
    if context.frame.runs_on_machine is not None:
        return context.frame.runs_on_machine(words, session, routing)
    runtime = routing.bindings.get(str(words[0]), routing.fallback)
    return runtime is not None and runtime.reach != "workspace"


def _forked(node: TSNodeLike | None, session: SessionState) -> bool:
    """Whether bash forks a statement as one program. The shell's own
    work (a builtin, a function, a compound command) is not one, and a
    subshell, a nested shell (``bash -c``) and a pipeline's stages are
    processes of their own, each a shell that runs its own programs.

    Args:
        node (TSNodeLike | None): the statement.
        session (SessionState): the shell it runs in.
    """
    if node is None or is_backgrounded(node):
        return False
    if node.type == NT.REDIRECTED_STATEMENT:
        return _forked(get_redirects(node)[0], session)
    return (
        node.type == NT.COMMAND
        and forks(node, session)
        and not nested_shell(node, session)
    )


async def tell(
    report: bytes,
    io: IOResult,
    exec_node: ExecutionNode,
    sink: JobConsole | None,
) -> None:
    """Put the report of a child a statement reaped after the statement's
    stderr: into the sink it writes to as it runs, or after the stderr it
    returns.

    Args:
        report (bytes): the report lines.
        io (IOResult): the statement's result.
        exec_node (ExecutionNode): its record.
        sink (JobConsole | None): where it writes, if anywhere.
    """
    if sink is None:
        io.stderr = await io.materialize_stderr() + report
        exec_node.stderr = (exec_node.stderr or b"") + report
        return
    await _send_stderr(sink, io)
    await sink.emit(Channel.STDERR, report)


def report_jobs(
    context: EvaluationContext, job_table: JobTable | None
) -> bytes:
    """bash's reports of the jobs its shell started that a signal ended
    since it last told, as it tells once it reaped a child or waited:
    each once, and the TERM, INT or PIPE that ended one untold, as one
    the shell has an action for is, for good. The
    signal is the one ``kill`` stopped a job with, or the one that ended
    the native program a job's status is. A substitution's shell tells
    of none, nor one a signal ends (``fatal_signal``), which leaves at
    once.

    Args:
        context (EvaluationContext): the shell.
        job_table (JobTable | None): its jobs, None where it keeps none.
    """
    session = context.session
    if (
        job_table is None
        or session.process_id is None
        or context.frame.substitution
        or session.fatal_signal is not None
    ):
        return b""
    told = []
    for job in job_table.list_jobs(session_of(session)):
        process = job.process
        if (
            job.reported
            or job.state == JobState.RUNNING
            or process is None
            or process.record.parent != session.process_id
        ):
            continue
        ended = job.signal if job.signal is not None else process.ended_by
        if ended is None or ended < 1 or job.exit_code != 128 + ended:
            continue
        trapped = own_action(session, ended)
        report = signal_report(
            shell_voice(),
            [(job.shown_pid, job.exit_code, ended, job.command)],
            False,
            trapped,
        )
        if report or trapped:
            job.reported = True
            told.append(report)
    return encode_text("".join(told))


def report_reaped(
    context: EvaluationContext,
    reaped: Sequence[tuple[ProcessHandle, int, TSNodeLike]],
) -> None:
    """Queue bash's report of a child its shell waited for that a signal
    ended (``signal_report``), empty when it prints none, to follow the
    reaping command's stderr with those of the shell's jobs. A shell a
    signal ends (``fatal_signal``) leaves at once, and tells nothing.

    Args:
        context (EvaluationContext): the evaluation of the reaping
            command.
        reaped (Sequence[tuple[ProcessHandle, int, TSNodeLike]]): each
            process of the child, its status and the command it ran.
    """
    if context.frame.substitution or context.session.fatal_signal is not None:
        return
    ended = reaped[-1][0].ended_by
    listed = signal_reported(ended)
    processes = [
        (
            process.record.pid,
            code,
            process.ended_by,
            reported_command(node) if listed else "",
        )
        for process, code, node in reaped
    ]
    trapped = ended is not None and own_action(context.session, ended)
    context.frame.reports.append(
        encode_text(signal_report(shell_voice(), processes, True, trapped))
    )


def start_shell(
    processes: ProcessTable,
    session: SessionState,
    command: str,
    run: ProcessRunner,
    parent_pid: int | None,
    started: Callable[[ProcessHandle], None] | None = None,
    one_command: bool = False,
    stdin: int | None = None,
) -> ProcessHandle:
    """Start a shell the running one forks (a subshell, a pipeline stage,
    a command substitution, a nested shell): a process in its session's
    directory that ignores the signals every shell does. A fork past the
    session's process limit fails as bash's does.

    Args:
        processes (ProcessTable): where the process starts.
        session (SessionState): the forked shell's session.
        command (str): how ``ps`` shows it.
        run (ProcessRunner): the shell's run.
        parent_pid (int | None): the process that forks it.
        started (Callable[[ProcessHandle], None] | None): called with the
            process before it runs.
        one_command (bool): the shell runs one program, which runs as it
            (``one_program``).
        stdin (int | None): the pid whose stdout is its stdin.
    """
    try:
        return processes.start(
            session_id=session.session_id,
            command=command,
            cwd=PathSpec.from_str_path(session.cwd),
            run=run,
            parent=parent_pid,
            limit=session.processes.max,
            started=started,
            ignores=SHELL_IGNORED_SIGNALS | ignored_signals(session),
            program_ignores=ignored_signals(session),
            one_command=one_command,
            awaited=True,
            stdin=stdin,
            traits=current_caller().traits,
        )
    except BlockingIOError as exc:
        raise ExitSignal(FORK_FAILED_STATUS, stderr=FORK_FAILED) from exc


async def run_program(
    node: TSNodeLike,
    context: EvaluationContext,
    run: Callable[
        [],
        Coroutine[Any, Any, tuple[ByteSource | None, IOResult, ExecutionNode]],
    ],
    job_table: JobTable | None = None,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run one statement to the end of its output. A program its shell
    forks (``sleep 3``) runs where a signal the shell ignores still stops
    it, whole, as bash forks each with that signal back at its default:
    QUIT, which every shell ignores, and INT, which a background job's
    does. The statement ends with 128 plus the signal, and the shell
    goes on, telling of the jobs a signal ended as it reaped the child.
    A native program's signal (``program_signaled``) counts for the
    statement that ran it only.

    Args:
        node (TSNodeLike): the statement.
        context (EvaluationContext): the evaluation's session and frame.
        run (Callable): the statement, its output drained.
        job_table (JobTable | None): the shell's jobs, None to leave
            their reports to the node running the statement.
        sink (JobConsole | None): where the statement writes as it runs.
    """
    runner = current_caller().process
    if runner is not None:
        runner.program_signaled(None)
    command = _statement_command(node) if context.session.holds else None
    if command is not None and in_place(command, context.session):
        context.frame.ending = command.id
        context.session.kept = ()
        settle_holds(context.session)
    arm_signals(context.session)
    shell = context.frame.shell
    if shell is None or not _forked(node, context.session):
        return await run()
    # What the child runs is its own, which the signal stops with it.
    context.frame.shell = None
    try:
        result, signal = await shell.program(run)
    finally:
        context.frame.shell = shell
    reported = b""
    if signal is None:
        assert result is not None
        stdout, io, ran = result
    else:
        code = 128 + signal
        if node.type != NT.COMMAND:
            context.session._pipe_status_pending = (code,)
        record_status(context.session, code)
        stdout, io = None, IOResult(exit_code=code)
        ran = ExecutionNode(command=get_text(node), exit_code=code)
        reported = _program_report(context, shell, code, signal)
    if job_table is None:
        context.frame.reports.append(reported)
        return stdout, io, ran
    told = reported + report_jobs(context, job_table)
    if told:
        await tell(told, io, ran, sink)
    return stdout, io, ran


def _program_report(
    context: EvaluationContext,
    shell: ProcessHandle,
    code: int,
    signal: int,
) -> bytes:
    """bash's report of a program its shell ran that a signal ended. The
    program has no pid of its own to list, so only a report naming the
    signal alone is told: TERM's, and one the shell has an action for,
    whose signal reached the program as one of the shell's group. A shell
    the signal ends (``fatal_signal``) leaves at once, and tells nothing.

    Args:
        context (EvaluationContext): the shell.
        shell (ProcessHandle): the process the program ran in.
        code (int): the status it ended with.
        signal (int): the signal that ended it.
    """
    trapped = own_action(context.session, signal)
    if (
        context.frame.substitution
        or context.session.fatal_signal is not None
        or not (signal == SIGTERM or trapped)
    ):
        return b""
    row = (shell.record.pid, code, signal, "")
    return encode_text(signal_report(shell_voice(), [row], True, trapped))


def _job_left(
    sig: ExitSignal | ReturnSignal,
    left: TSNodeLike,
    call_stack: CallStack | None,
    command: str,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """What a job answers when ``exit`` or ``return`` ends it. A job is
    its own shell: exit ends the job only, a simple command the top shell
    forked with the status that shell would exit with (``: ${U?} &`` is
    127, ``{ : ${U?}; } &`` and ``( : ${U?} & )`` are 1).

    Args:
        sig (ExitSignal | ReturnSignal): what ended it.
        left (TSNodeLike): the job's command.
        call_stack (CallStack | None): the shell's call stack.
        command (str): the job's text, for the node.
    """
    status = sig.exit_code
    if isinstance(sig, ExitSignal) and (
        not simple_command(left)
        or sig.sourced
        or (call_stack is not None and call_stack.subshell)
    ):
        status = sig.contained_code
    return (
        sig.stdout,
        IOResult(exit_code=status, stderr=sig.stderr or None),
        ExecutionNode(command=command, stderr=sig.stderr, exit_code=status),
    )


async def handle_background(
    execute_node: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    left: TSNodeLike,
    right: TSNodeLike | None,
    context: EvaluationContext,
    job_table: JobTable,
    dispatch: DispatchFn,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    handed: HandOff | None = None,
    decisions: Decisions | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run left side in background.

    ``handed`` and ``decisions`` are the line's hand-off and the decisions
    it lives in. The claims the line's pass made for the commands inside
    the job are copied onto one of the job's own before the job starts
    (``Decisions.split``): its gates run after the line has returned,
    and its grants have to stay reserved through the line's end
    whichever way the line ends, a release for a question left waiting
    included, and through the launch of the same job again by a loop.
    The job's whole subtree runs on that hand-off, the lines it
    evaluates included (the walker binds it into their entry point), and the
    job revokes it when it ends, which spends what no other hand-off
    still holds.
    """
    session = context.session
    release_program = retain_programs([left])
    child_evaluation = child_context(context)
    bg_session = child_evaluation.session
    held_inputs = hold_inputs(bg_session.open_inputs())
    session.hold_substitutions(bg_session)

    async def drop_holds() -> None:
        bg_session.let_go_of_held()
        failure: Exception | None = None
        while held_inputs:
            try:
                await held_inputs.pop().lines.unhold()
            except Exception as exc:
                if failure is not None:
                    logger.debug("job: dropping a hold failed", exc_info=True)
                failure = failure or exc
        if failure is not None:
            raise failure

    def release_job(_: asyncio.Task[Any] | None = None) -> None:
        release_program()

    def drop_unrun_holds(task: asyncio.Task[Any]) -> None:
        if held_inputs or bg_session.held_substitutions:
            soon(task.get_loop(), drop_holds())

    inherit_traps(bg_session)
    body = (
        left.named_children[0]
        if left.type == NT.NEGATED_COMMAND and left.named_children
        else left
    )
    start_job_traps(bg_session, not simple_command(body))
    bg_session.skips_exit_trap = not runs_exit_action(left)
    output = ForkRoute(
        session.job_output or session.tty.jobs, session, dispatch
    )
    # A job is a shell of its own: what jobs it starts write into the
    # statement it runs, then where it writes.
    bg_session.job_output = JobOutput(output, bg_session.terminal)
    # A job is a child shell outside every loop: `{ break; } &` in a
    # loop refuses, as bash's does.
    bg_call_stack = (call_stack or CallStack()).fork(
        loops=False, paren=None if simple_command(left) else True
    )
    job_handed = (
        decisions.split(
            session.session_id, handed, occurrence_of(left, handed)
        )
        if handed is not None and decisions is not None
        else None
    )
    if not stays_shell(left, session):
        bg_session.kept = ()
    waits = session.job_waits
    streams: list[tuple[Held, Channel | OwnedStream]] = []
    if waits is not None:
        streams += job_streams(left, session)
        streams += [(held_key(kept), kept) for kept in bg_session.kept]
    entered = False

    def revoke_unrun_grants(task: asyncio.Task[Any]) -> None:
        if not entered and job_handed is not None and decisions is not None:
            soon(
                task.get_loop(),
                decisions.revoke(session.session_id, job_handed),
            )

    command = (
        get_redirects(left)[0]
        if left.type == NT.REDIRECTED_STATEMENT
        else left
    )
    # How a job takes an INT or a QUIT, which its shell ignores: one
    # program ignores it too, and a shell that runs commands of its own
    # (`{ sleep 3; echo x; } &`) loses only the program it runs right now
    # (`run_program`). A builtin or a function its shell runs (`f &`) ends
    # with that program on INT, as bash's shell does of an INT its child
    # died of.
    piped = background_pipeline(left)
    one_command = command is not None and command.type == NT.COMMAND
    ends = one_command and not forks(command, session)
    whole = (one_command and not ends) or (
        command is not None and command.type == NT.SUBSHELL
    )

    async def _run_bg(job: JobHandle) -> tuple[IOResult, ExecutionNode]:
        nonlocal entered
        entered = True
        if waits is not None:
            bg_session.holds += capture_hold(
                waits, output, streams, job.console.wait_finished
            )
        child_evaluation.frame.shell = None if whole else job.process
        if job.process is not None:
            job.process.pipeline = piped
        # Background jobs don't receive stdin, matching real shell
        # behavior where bg processes get /dev/null. This prevents
        # race conditions when stdin is an async iterator.
        # What the job writes stays in its console and goes where its
        # shell writes as it is written: the terminal, or the
        # substitution or pipe it was started in.
        console = Tee(job.console, JobCopy(output))
        cmd_str_inner = get_text(left) if hasattr(left, "text") else str(left)
        held = False
        ended_held = False
        outer = current_caller()
        line_sink = outer.refusals

        def note(decision: PolicyDecision) -> None:
            # The line still hears of every refusal; a question left
            # waiting also holds the job.
            nonlocal held
            held = held or is_pending(decision)
            if line_sink is not None:
                line_sink(decision)

        # The job's own layer of the caller. The task's context snapshot
        # still points at the OUTER session (create_task copies the
        # context before the fork can be bound), and the fork keeps its
        # parent's id, so without it a nested eval inside the job resolves
        # the outer session and escapes the fork. The job's session writes
        # are calls of the job's, spent at its end, not of the line it
        # outlives, whose abort is none of the job's either.
        token = bind_caller(
            replace(
                outer,
                session=child_evaluation.session,
                evaluation=child_evaluation,
                aborts=(),
                call=(
                    (decisions, job_handed, session.session_id)
                    if job_handed is not None and decisions is not None
                    else outer.call
                ),
                refusals=note if line_sink is not None else None,
            )
        )

        async def run_job() -> tuple[IOResult, ExecutionNode]:
            try:
                # Handing the console down as a sink is what makes
                # compound bodies stream: each statement writes as it
                # finishes rather than the whole construct landing at
                # the end. Statements that emit return no stdout, so the
                # pump below is a no-op for them and still covers
                # constructs that do not stream.
                # A job outlives the line that launched it and is not the
                # caller's to abort, as bash leaves a background job alone
                # on SIGINT and a TypeScript job runs under its own
                # controller: it runs without the line's event.
                stdout, io, exec_node = await execute_node(
                    left,
                    child_evaluation,
                    None,
                    bg_call_stack,
                    sink=console,
                    handed=job_handed,
                    cancel=None,
                    line_handle=LineHandle(
                        new_line_id(), bg_session.session_id, cmd_str_inner
                    ),
                    ends_shell=True,
                    job_table=job_table.child(),
                )
            except (ExitSignal, ReturnSignal) as sig:
                stdout, io, exec_node = _job_left(
                    sig, left, call_stack, cmd_str_inner
                )
            # Drain inside the rebind: pumping the stream can still run
            # ops that read the ambient session.
            await pump(console, Channel.STDOUT, stdout)
            stderr = await io.materialize_stderr()
            if stderr:
                await console.emit(Channel.STDERR, stderr)
            return io, exec_node

        async def taking_interrupts() -> tuple[IOResult, ExecutionNode]:
            if not ends or job.process is None:
                return await run_job()
            ran, signal = await job.process.program(run_job, ENDING_SIGNALS)
            if signal is None:
                assert ran is not None
                return ran
            code = 128 + signal
            return IOResult(exit_code=code), ExecutionNode(
                command=cmd_str_inner, exit_code=code
            )

        try:
            try:
                # The job runs under the `@line` limit of the line that
                # started it, from its own start, its output included: a
                # job is past it as a line is, 124 and the line's message.
                io, exec_node = await run_with_timeout(
                    taking_interrupts(),
                    child_evaluation.frame.line_timeout,
                    LINE_NAME,
                    reached=(
                        None if job.process is None else job.process.expire
                    ),
                )
            except CommandTimeoutError as exc:
                msg = encode_text(str(exc) + "\n")
                io = IOResult(exit_code=TIMEOUT_STATUS)
                exec_node = ExecutionNode(
                    command=cmd_str_inner, stderr=msg, exit_code=TIMEOUT_STATUS
                )
                # The job's own console keeps the notice; the shell's
                # output gets it unless a reader that stopped reading
                # holds it past the wait a stopped job is given, so the
                # job still ends.
                await job.console.emit(Channel.STDERR, msg)
                try:
                    async with asyncio.timeout(STOP_WAIT_SECONDS):
                        await output.emit(Channel.STDERR, msg)
                except TimeoutError:
                    logger.debug(
                        "job %d: its timeout notice found no reader", job.pid
                    )
            ended_held = held or is_pending(io.decision)
            return io, exec_node
        finally:
            release_job()
            reset_caller(token)
            await bg_session.close_inputs()
            await drop_holds()
            if job_handed is not None and decisions is not None:
                # A job that ended held on a question leaves its grants
                # standing for the retry, as a held line does; a killed
                # or failed one spends them.
                if ended_held:
                    decisions.release(session.session_id, job_handed)
                else:
                    await decisions.revoke(session.session_id, job_handed)

    cmd_str = get_text(left) if hasattr(left, "text") else str(left)

    # Non-interactive bash announces nothing on launch ("[1] <pid>" is
    # interactive-only); the job stays discoverable via $! and `jobs`.
    try:
        texts = job_texts(left)
        job = await job_table.submit(
            command=" | ".join(texts),
            stages=texts,
            run=_run_bg,
            cwd=bg_session.cwd,
            session_id=session.session_id,
            parent=session.process_id,
            limit=session.processes.max,
            simple=one_program(left, session),
            program=program_text(left, session) or cmd_str,
            traits=current_caller().traits,
            ignores=ignored_signals(session),
        )
    except BaseException as exc:
        release_job()
        await drop_holds()
        # A submission that fails (a console the table cannot build, a
        # session at its process cap) or is cancelled while the job store
        # answers starts no runner, so nothing would ever revoke the
        # job's hand-off: its grants would stay reserved for good,
        # neither spent nor on offer to any later line.
        if job_handed is not None and decisions is not None:
            await decisions.revoke(session.session_id, job_handed)
        if isinstance(exc, BlockingIOError):
            raise ExitSignal(FORK_FAILED_STATUS, stderr=FORK_FAILED) from exc
        raise
    # A job stopped before its runner starts never enters _run_bg, so its
    # leases, its holds on readers and its grants also go when its task
    # ends.
    if job.process is not None:
        job.process.task.add_done_callback(release_job)
        job.process.task.add_done_callback(drop_unrun_holds)
        job.process.task.add_done_callback(revoke_unrun_grants)
        bg_session.process_id = job.process.record.pid
    # `$!` is the program's own pid, once it has started and has one, and
    # a pipeline's the last stage's.
    if job.process is not None and (piped or _on_a_machine(left, context)):
        await job.process.placed(RUN_START_WAIT_SECONDS)
    if (
        job.process is not None
        and job.process.stages
        and command is not None
        and _on_a_machine(get_pipeline_stages(command).commands[-1], context)
    ):
        await job.process.stages[-1].placed(RUN_START_WAIT_SECONDS)
    session.last_bg_job_id = job.last_pid
    # The job runs first, up to its first wait, as a forked child runs
    # before its shell goes on: what it writes on the way is there for
    # what the line runs next, a subshell, a substitution or the next line.
    await run_first()

    if right is None:
        return (
            None,
            IOResult(),
            ExecutionNode(
                op="&",
                exit_code=0,
                children=[ExecutionNode(command=cmd_str, exit_code=0)],
            ),
        )

    right_stdout, right_io, right_exec = await execute_node(
        right, context, stdin, call_stack
    )
    children = [
        ExecutionNode(command=cmd_str, exit_code=0),
        right_exec,
    ]
    return (
        right_stdout,
        right_io,
        ExecutionNode(op="&", exit_code=right_io.exit_code, children=children),
    )


async def run_statement(
    execute_node: Callable[
        ..., Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]
    ],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    bound: tuple[SharedInput | None, UnreadableInput | None],
    call_stack: CallStack | None,
    job_table: JobTable | None,
    dispatch: DispatchFn,
    handed: HandOff | None = None,
    decisions: Decisions | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run one statement of a compound body, as a job when it ends in ``&``.

    The program loop and the subshell body read the ``&`` off the token
    stream themselves; a loop body, an if/case arm, a brace group or a
    function body holds named nodes only, so the statement is asked
    about its own terminator. The launch is a statement in its own
    right and answers with status 0, as in bash, so ``false &`` inside
    a body trips neither ``$?`` nor ``set -e``.

    Args:
        execute_node (Callable): the executor's statement runner.
        node (TSNodeLike): the statement.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): the body's input; a job gets none,
            like a background process reading /dev/null.
        bound (tuple[SharedInput | None, UnreadableInput | None]):
            ``fd0_binding`` as the body started, so an ``exec <`` in it
            replaces ``stdin``.
        call_stack (CallStack | None): function-call scope, if any.
        job_table (JobTable | None): where the job lives. None means
            the caller wired no job plane, which is a programming
            error once a ``&`` shows up, not a reason to run inline.
        dispatch (DispatchFn): op dispatcher, for a job's output.
        handed (HandOff | None): approval claims inherited by a job.
        decisions (Decisions | None): the decisions that hold those claims.
    """
    session = context.session
    if not is_backgrounded(node):
        return await execute_node(
            node, context, statement_stdin(session, stdin, bound), call_stack
        )
    if job_table is None:
        raise RuntimeError(
            f"`{get_text(node)} &` needs a job table; none was wired"
        )
    return await handle_background(
        execute_node,
        node,
        None,
        context,
        job_table,
        dispatch,
        stdin,
        call_stack,
        handed,
        decisions,
    )
