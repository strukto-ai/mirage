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
import copy
import logging
from collections.abc import (
    Awaitable,
    Callable,
    Coroutine,
    Mapping,
    Sequence,
)
from contextlib import ExitStack
from dataclasses import dataclass, field
from functools import partial
from typing import Any, NamedTuple, TypeVar

from mirage.commands.builtin.utils.limit import run_with_timeout
from mirage.concurrency.limiter import FirstDone, owned_task
from mirage.context import (
    bind_caller,
    current_caller,
    expire_caller,
    get_current_evaluation,
    is_program_invocation,
    reset_caller,
    set_current_evaluation,
    syntax_head,
    voice_name,
)
from mirage.errors.types import CommandTimeoutError
from mirage.execution.constants import LINE_STOP_SIGNAL
from mirage.execution.context import new_line_id
from mirage.execution.job import JobTable, JobWaits
from mirage.execution.job.constants import STOP_WAIT_SECONDS
from mirage.execution.line.handle import LineHandle
from mirage.execution.line.table import LineTable
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.table import ProcessTable
from mirage.io import IOResult
from mirage.io.errors import LineEnded, MemoryExhausted, PipeClosed
from mirage.io.gateway import run_with_egress
from mirage.io.memory import run_with_memory
from mirage.io.network import run_with_network
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.observe.context import RecordingScope, active_records
from mirage.observe.observer import Observer, under_line_span
from mirage.observe.record import OpLog, OpRecord
from mirage.policy import Deny, HandOff, Pending, resolve_limit
from mirage.policy.builtin.output_cap import line_timeout
from mirage.policy.constants import LINE_NAME
from mirage.policy.decisions import is_pending
from mirage.policy.types import RouteContext
from mirage.runtime.mixin import LineExecutorMixin
from mirage.runtime.routing import RouteError
from mirage.runtime.table import whole_line_runtime
from mirage.runtime.types import DispatchFn, RouteDecision, RuntimeIdentity
from mirage.secrets.types import ResolvedSource
from mirage.shell.bytes import encode_text, utf8_locale
from mirage.shell.call_stack import CallStack
from mirage.shell.console import (
    Capture,
    Channel,
    Held,
    JobConsole,
    JobOutput,
    Terminal,
)
from mirage.shell.constants import (
    FD_STDOUT,
    FORK_FAILED,
    FORK_FAILED_STATUS,
    INTERRUPTED_STATUS,
    PPID,
    SHELL_IGNORED_SIGNALS,
    SIGPIPE,
    SIGPIPE_STATUS,
    TIMEOUT_STATUS,
)
from mirage.shell.errors import DiscardSignal, ExitSignal, ReturnSignal
from mirage.shell.helpers import (
    get_process_sub_direction,
    input_substitution_redirect,
)
from mirage.shell.literal import literal_tree
from mirage.shell.parse.names import is_terminal_command
from mirage.shell.parse.parse import syntax_refusal
from mirage.shell.parse.scope import ParseScope
from mirage.shell.types import NodeType as NT
from mirage.shell.types import ProcessSubDirection, TSNodeLike
from mirage.types import (
    Limit,
    PathSpec,
    PolicyDecision,
    Producer,
    under_ceiling,
)
from mirage.utils.abort import run_abort_cleanup
from mirage.utils.clock import run_with_system_clock
from mirage.utils.constants import ABORT_JOIN_SECONDS
from mirage.utils.errors import MirageAbortError
from mirage.workspace.abort import line_status_writer
from mirage.workspace.code_mode.execution import judged_control
from mirage.workspace.dispatcher.dispatcher import Dispatcher
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.background import start_shell
from mirage.workspace.executor.builtins.alias import expanding_aliases
from mirage.workspace.executor.builtins.exec import own_output
from mirage.workspace.executor.control import (
    LoopSignal,
    Unwinding,
    carried,
    ended,
    take_stderr,
    take_stdout,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.statement import (
    StatusSnapshot,
    fd0_binding,
    outside_of,
    record_status,
    snapshot_status,
    statement_stdin,
)
from mirage.workspace.executor.traps import finish_shell, inherit_traps
from mirage.workspace.history.line import LineHistory
from mirage.workspace.lookup.lookup import runs_on_machine
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.node.diagnostics import speak
from mirage.workspace.node.judgment import Judged
from mirage.workspace.node.occurrence import (
    claimant_for,
    evaluated_from,
)
from mirage.workspace.node.prejudge import (
    admit_line,
    line_judgments,
    may_prejudge,
    prejudge_line,
)
from mirage.workspace.node.program import parse_rows, refused_row
from mirage.workspace.node.run_tree import judge_line, run_command_tree
from mirage.workspace.node.unrefused import unrefused_nodes
from mirage.workspace.node.verdict import line_held
from mirage.workspace.node.walk import Walked
from mirage.workspace.session import (
    SessionState,
    get_current_session_for,
    set_current_session,
)
from mirage.workspace.session.budget import (
    env_exhausted,
    run_with_env_limit,
)
from mirage.workspace.session.manager import SessionManager
from mirage.workspace.session.state import (
    deciding,
    env_is_readonly,
    seed_parent,
    seed_shell,
    visible_env,
)
from mirage.workspace.snapshot import ContentDriftError
from mirage.workspace.snapshot.drift import DriftQueue
from mirage.workspace.tools.types import CLIInstall, CLIInvocation
from mirage.workspace.types import ExecutionNode, StatusWriter
from mirage.workspace.workspace.failure import (
    failure_result,
    line_refused,
)
from mirage.workspace.workspace.fill import (
    AtOnce,
    cli_reads,
    fill_env,
    fill_names,
    guest_bound,
    is_current,
    line_nodes,
    planning_session,
    still_run,
)
from mirage.workspace.workspace.line import run_whole_line
from mirage.workspace.workspace.meta import WorkspaceMeta
from mirage.workspace.workspace.routing import Router
from mirage.workspace.workspace.runtimes import Runtimes
from mirage.workspace.workspace.utils import (
    command_name,
    fork_for_call,
    seed_session_user,
)

logger = logging.getLogger(__name__)

T = TypeVar("T")


@dataclass(slots=True)
class ExecuteEnv:
    """The workspace parts a line runs against, built per line by
    ``Workspace``.

    Attributes:
        meta (WorkspaceMeta): the discovery record, written before the
            first line.
        drift (DriftQueue): the checks a load queued, drained first.
        namespace (Namespace): the mount table, links and overlay.
        sessions (SessionManager): the sessions a line resolves.
        registry (MountRegistry): mounts, policies and decisions.
        dispatcher (Dispatcher): the dispatcher.
        observer (Observer): records each typed line.
        records (OpLog): the workspace's op log.
        job_table (JobTable): the workspace's jobs.
        line_table (LineTable): the lines its sessions read.
        runtimes (Runtimes): the runtimes a whole line may run in.
        router (Router): places a line.
        processes (ProcessTable): starts a session's process.
        dispatch (DispatchFn): ``Workspace.dispatch``.
        has_managed_env (Callable[[], bool]): any session may hold a
            managed variable.
        secret_sources (Callable[[], Awaitable[Mapping[str,
            ResolvedSource]]]): the declared sources, built once.
        execute (Callable[..., Awaitable[IOResult]]): ``Workspace.shell``,
            which a nested line re-enters.
    """

    meta: WorkspaceMeta
    drift: DriftQueue
    namespace: Namespace
    sessions: SessionManager
    registry: MountRegistry
    dispatcher: Dispatcher
    observer: Observer
    records: OpLog
    job_table: JobTable
    line_table: LineTable
    runtimes: Runtimes
    router: Router
    processes: ProcessTable
    dispatch: DispatchFn
    has_managed_env: Callable[[], bool]
    secret_sources: Callable[[], Awaitable[Mapping[str, ResolvedSource]]]
    execute: Callable[..., Awaitable[IOResult]]


@dataclass(slots=True)
class NestedDecision:
    """The record the line's nested evaluations earned, latest kept.

    Every nested line re-enters execute through ``recurse``, and a
    substitution keeps only the inner stdout, so that entry point is the one
    place its record survives. The typed line reports it when its own
    tree earned none: the rightmost rule ``IOResult.merge`` applies,
    with the inner line standing left of the command that consumed
    its output.

    Args:
        latest (PolicyDecision | None): the last record a nested line carried.
    """

    latest: PolicyDecision | None = None


async def recurse(
    ws: ExecuteEnv,
    cmd: str,
    node: Any = None,
    span: tuple[int, int] | None = None,
    handed: HandOff | None = None,
    *,
    cancel: asyncio.Event | None,
    routing_decision: RouteDecision[RuntimeIdentity] | None,
    nested: NestedDecision,
    line_handle: LineHandle,
    substitution: bool = False,
    **opts: Any,
) -> Any:
    """The executor's internal eval ($(), source, eval, xargs, ...).

    Never a typed line, so it must not record a history entry or open
    its own recording context (GNU: history is appended by the line
    reader, the evaluator can't touch it). It inherits the typed
    line's routing decision, or the one a ``pre_command`` route gave
    the command running it: nested lines never re-route. It runs on
    a hand-off of its own under the one the node that runs it runs on,
    standing at that node: the outer pass reads into the words a
    command runs and claims for them at that place, so the grants are
    the inner line's to run on and nobody else's, and what the inner
    line's gates claim goes back up when it ends
    (``Decisions.hand_up``), so the next evaluation from the same node
    (the next batch ``xargs`` hands on) runs on it and the end of the
    line or job holding it spends it.

    Args:
        ws (ExecuteEnv): the workspace the outer line runs in.
        cancel (asyncio.Event | None): the abort event of the line or
            job this evaluation runs in; the walker rebinds it at every
            node, so a background job's evaluations carry none.
        routing_decision (RouteDecision | None): the typed line's
            decision, inherited verbatim.
        nested (NestedDecision): where the record a nested line earned
            is kept for the typed line.
        substitution (bool): isolate a substitution's child shell, except
            for the single input redirect that expands in the parent.
        cmd (str): the nested command line.
        node (Any): the node whose text ``cmd`` is: the command running
            a line, or the substitution being expanded. None when the
            caller has none, which leaves the inner line's commands
            standing nowhere the pass could have placed them, so its
            gates ask afresh.
        span (tuple[int, int] | None): the span of ``cmd`` within the
            node's text when it is not the node's whole text (a
            backtick body, lexed again from the node), so it stands at
            its own place.
        handed (HandOff | None): the hand-off of the subtree that runs
            this evaluation, bound by the walker at its entry point
            (``execute_node``): the line's own for a command in the
            foreground, a job's own for a command inside a background
            job, which may reach this after the line has ended. Bound
            to the line instead, a line a job evaluated late stood
            under a hand-off already swept: its gate could not see the
            grant the job held and asked again, and what it claimed
            went back to a hand-off nothing revokes. None outside a
            walk, which makes the inner line a line of its own.
    """
    records = opts.pop("records", None)
    limit = opts.pop("limit", None)
    read = opts.pop("read", None)
    began = opts.pop("started", None)
    jobs = opts.get("job_table") or ws.job_table
    if handed is None:
        inner = None
    elif node is None:
        inner = HandOff(parent=handed)
    else:
        inner = evaluated_from(node, handed, span)
    explicit_context = opts.pop("context", None)
    session = (
        explicit_context.session
        if explicit_context is not None
        else get_current_session_for(ws.sessions)
    )
    if session is None:
        session = ws.sessions.get(
            opts.get("session_id") or ws.sessions.default_id
        )
    context = explicit_context or get_current_evaluation()
    if context is None:
        context = EvaluationContext(session)
    elif context.session is not session:
        context = EvaluationContext(session, context.frame.fork(), context)
    errors = await speak(context) if substitution else None
    if (
        substitution
        and node is not None
        and node.type == NT.COMMAND_SUBSTITUTION
    ):
        parser = ParseScope()
        try:
            tree = parser.parse(cmd)
            if input_substitution_redirect(tree) is not None:
                if records is not None:
                    # The file was named in the shell expanding the
                    # substitution; the read runs on its child's copy.
                    context = child_context(context, records)
                context.frame.routing = routing_decision
                context.frame.runs_on_machine = partial(
                    runs_on_machine, ws.registry
                )
                route = (
                    ws.router.context(
                        cmd,
                        session,
                        await line_judgments(
                            tree,
                            session,
                            ws.registry,
                            ws.namespace,
                            inner if inner is not None else HandOff(),
                        ),
                    )
                    if await ws.registry.policies.wants_for(
                        "post_execute", session.session_id
                    )
                    else None
                )
                capture = Capture(limit, errors=errors)
                written = capture if route is None else Held()
                deps = ExecuteNodeDeps(
                    ws.dispatch,
                    ws.registry,
                    ws.namespace,
                    jobs,
                    partial(
                        recurse,
                        ws,
                        routing_decision=routing_decision,
                        nested=nested,
                        job_table=jobs,
                    ),
                    cancel=cancel,
                    sink=written,
                    handed=inner,
                    line_handle=line_handle,
                )
                reading = run_command_tree(
                    deps,
                    tree,
                    context,
                    opts.get("stdin"),
                    command_substitution=True,
                    read=read,
                )
                try:
                    if route is None:
                        io, _ = await reading
                    else:
                        io = await _run_judged(
                            ws,
                            reading,
                            cmd,
                            tree,
                            context,
                            route,
                            written,
                            inner if inner is not None else HandOff(),
                            cancel,
                            [],
                            nested=True,
                        )
                        await drain_to_sink(capture, io)
                except PipeClosed:
                    if not capture.over:
                        raise
                    io = IOResult(exit_code=SIGPIPE_STATUS)
                out, err = _captured(capture)
                io.stdout, io.stderr = out or None, err or None
                record_status(session, io.exit_code, transparent=True)
                if io.decision is not None:
                    nested.latest = io.decision
                return io
        finally:
            parser.release()
    child_token = None
    outside = None
    if substitution:
        outside = outside_of(session, None)
        context = child_context(context, records)
        context.frame.substitution = True
        context.frame.inherit(opts.get("stdin"), context.session)
        session = context.session
        # A backtick's body is read as it runs, so a refusal in it names
        # the substitution, as bash's does; a `$( )` was read with its line.
        session._parse_head = f"{voice_name(session)}: command substitution: "
        # A `$( )` or `<( )` body is read again as bash prints it, a
        # backtick's as typed (`reread_lines`).
        session._reread = (
            node is not None
            and span is None
            and not (node.text or b"").startswith(b"`")
        )
        # A `>( )` writes where its shell does; what else runs here writes
        # into a pipe or a capture of its own.
        if (
            node is None
            or get_process_sub_direction(node) != ProcessSubDirection.OUTPUT
        ):
            own_output(session, (FD_STDOUT,))
        child_token = set_current_evaluation(context, owner=ws.sessions)
    bound = fd0_binding(session)
    child: ProcessHandle | None = None

    def full() -> None:
        if child is not None:
            child.terminate()

    capture = Capture(limit, full, outside, errors)
    sink = opts.get("sink")
    piped = None if sink is None else sink.pipe_for(Channel.STDOUT)
    waits = JobWaits(
        capture.jobs,
        session.job_output or session.tty.jobs,
        session.job_waits,
        gone=None if piped is None else piped.reader_gone,
    )
    if substitution:
        session.terminal_output = False
        # bash runs a substitution without `set -e` unless
        # `shopt -s inherit_errexit` (or POSIX mode) passes it on.
        if not (
            session.shopts.get("inherit_errexit")
            or session.shell_options.get("posix")
        ):
            session.shell_options["errexit"] = False
        # A substitution reads its pipe until every writer has closed
        # it, so what a job it started writes is part of its value,
        # and it ends when its jobs do. They are its own jobs.
        capture.jobs.own = session.terminal
        session.job_output = capture.jobs
        session.job_waits = waits
        opts["job_table"] = jobs.child(jobs)
        opts["job_table"].forget_ended(
            session.session_id, session.last_bg_job_id
        )
        if opts.get("sink") is not None:
            await capture.attach(opts["sink"])
        opts["sink"] = capture

    async def substitute() -> IOResult:
        try:
            io = await ws.execute(
                cmd,
                cancel=cancel,
                record=False,
                line_handle=line_handle,
                routing_decision=routing_decision,
                handed=inner,
                **opts,
            )
        except Unwinding as sig:
            # A substitution runs on a copy of the caller's frames,
            # and it is a child shell: whatever unwinds out of it
            # ends it, a write into a closed pipe by SIGPIPE.
            if not substitution:
                raise
            io = ended(sig)
        except PipeClosed:
            if not substitution:
                raise
            io = IOResult(exit_code=SIGPIPE_STATUS)
        if substitution:
            io = await finish_shell(
                partial(
                    recurse,
                    ws,
                    node=node,
                    handed=handed,
                    cancel=cancel,
                    routing_decision=routing_decision,
                    nested=nested,
                    line_handle=line_handle,
                    job_table=opts["job_table"],
                ),
                session,
                io,
                statement_stdin(session, opts.get("stdin"), bound),
                opts.get("call_stack"),
            )
            try:
                await capture.emit(
                    Channel.STDOUT, await io.materialize_stdout()
                )
            except PipeClosed:
                if not capture.over:
                    raise
            await capture.emit(Channel.STDERR, await io.materialize_stderr())
        # Here, as a signal may end the line that waits for this one.
        if io.decision is not None:
            nested.latest = io.decision
        return io

    try:
        if not substitution:
            io = await substitute()
        else:
            # bash forks a substitution: a process of its own, whose
            # `$BASHPID` a signal stops alone (`$(kill -9 $BASHPID)`).
            done: list[IOResult] = []

            async def run() -> int:
                inherit_traps(session)
                done.append(await substitute())
                return done[0].exit_code

            def started(process: ProcessHandle) -> None:
                nonlocal child
                child = process
                # Its shell reads it, so an INT ends that shell at once.
                process.waiter = None
                session.process_id = process.record.pid
                context.frame.shell = process
                if began is not None:
                    began(process, session)

            process = start_shell(
                opts["job_table"].processes,
                session,
                cmd,
                run,
                session.process_id,
                started,
            )
            code = await process.reap(current_caller().process)
            io = done[0] if done else IOResult(exit_code=code)
            await waits.join()
            out, err = _captured(capture)
            io.stdout = out or None
            io.stderr = err or None
    finally:
        if substitution:
            if child_token is not None:
                reset_caller(child_token)
            await session.close_inputs()
    return io


@dataclass(slots=True)
class LineFrame:
    """What ``Workspace.shell`` needs from the line to answer an abort:
    the shell it ran on and the status that shell had before it, filled
    by ``execute_line`` as soon as it knows them and before anything
    stamps. Per call, never on the session, so two lines on one session
    each keep their own.

    Attributes:
        session (SessionState | None): the shell the line stamps on.
        status_before (StatusSnapshot | None): ``$?`` and
            ``${PIPESTATUS[@]}`` as the line found them.
        writer (StatusWriter): the line's identity, so a restore undoes
            only the stamps this line made.
        judged (bool): ``post_execute`` policies judge what it printed.
    """

    session: SessionState | None = None
    status_before: StatusSnapshot | None = None
    writer: StatusWriter = field(default_factory=StatusWriter)
    judged: bool = False


def join_grace(frame: LineFrame, cancel: asyncio.Event | None) -> float:
    """How long a nested line gets to end once the line that runs it is
    stopped: the bound a stopped job has, for its policies to judge it, and
    an aborted line's grace when nobody waits for it any more.

    Args:
        frame (LineFrame): the nested line's.
        cancel (asyncio.Event | None): the caller's event.
    """
    aborted = any(
        event is not None and event.is_set()
        for event in (cancel, current_caller().stop)
    )
    if frame.judged and not aborted:
        return STOP_WAIT_SECONDS
    return ABORT_JOIN_SECONDS


async def drain_to_sink(sink: JobConsole, result: IOResult) -> None:
    """Hand a line's held output to its sink, leaving the result empty.

    Args:
        sink (JobConsole): where the line's output goes.
        result (IOResult): the line's answer, its output still held.
    """
    out = await result.materialize_stdout()
    err = await result.materialize_stderr()
    try:
        if out:
            await sink.emit(Channel.STDOUT, out)
    finally:
        # One who stopped reading stdout still hears what the line said.
        if err:
            await sink.emit(Channel.STDERR, err)
    result.stdout = result.stderr = None


async def _preflight(ws: ExecuteEnv) -> None:
    """The state a line runs against, loaded before it is parsed.

    Args:
        ws (ExecuteEnv): the workspace the line runs in.
    """
    await ws.namespace.ensure_loaded()
    await ws.meta.ensure()
    await ws.sessions.ensure_loaded()
    if ws.drift.pending:
        await ws.drift.drain(ws.registry.try_mount_for)


def _beside(ws: ExecuteEnv, source: SessionState) -> SessionState:
    """A subshell of ``source`` as it is now, beside its lines: nothing
    it changes reaches them but what its jobs write, which goes on to
    the session's terminal.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        source (SessionState): the session it copies.
    """
    session = source.fork()
    session.process_id = None
    session.job_table = ws.job_table.child()
    session.tty = source.tty
    session.job_output = JobOutput(source.tty.jobs, session.terminal)
    return session


async def execute_line(
    ws: ExecuteEnv,
    command: str,
    session_id: str | None,
    stdin: ByteSource | None,
    cwd: str | None,
    env: dict[str, str] | None,
    cancel: asyncio.Event | None,
    record: bool,
    routing_decision: RouteDecision[RuntimeIdentity] | None,
    handed: HandOff | None = None,
    frame: LineFrame | None = None,
    argv: tuple[str, ...] | None = None,
    sink: JobConsole | None = None,
    call_stack: CallStack | None = None,
    line_handle: LineHandle | None = None,
    job_table: JobTable | None = None,
    tty: Terminal | None = None,
    machine: str | None = None,
    cli_call: CLIInvocation | None = None,
) -> IOResult:
    """The body of ``Workspace.shell``; see its docstring for the
    argument contract.

    Order of gates: hydrate stores, drain any queued drift check,
    resolve the session, parse, syntax gate, policy, then one of two
    strategies (whole-line runtime, command tree).
    Failures fold into the line's ``IOResult`` via ``failure_result``,
    except the kinds that are the caller's problem (abort, drift,
    policy misconfiguration), which propagate.

    Args:
        ws (ExecuteEnv): the workspace the line runs in.
        handed (HandOff | None): the hand-off the line runs on, made by
            ``recurse`` for a nested evaluation; None for a typed line,
            which gets one of its own.
        frame (LineFrame | None): filled with the session and its
            status before the line, for ``Workspace.shell`` to restore
            ``$?`` from when the caller aborts.
        tty (Terminal | None): the terminal a per-call line writes to,
            its fork's own, as a typed line writes to its session's;
            None for a typed line, which takes its session's, and for a
            nested one, which has none.
    """
    if cancel is not None and cancel.is_set():
        raise MirageAbortError()
    await _preflight(ws)

    # A re-entrant execute (the evaluator's $(), eval, source, xargs, or
    # an embedder callback fired mid-line) continues in the live ambient
    # session unless it names a different one. An id cannot say that: it
    # names a registered session, never the ephemeral per-call fork the
    # outer line actually runs in, so re-resolving through the manager
    # would let a nested line escape the fork and its confinement.
    # Only this workspace's own binding counts: a session carries one
    # workspace's cwd, env and mount grants, so a callback reaching a
    # second workspace must resolve that workspace's session instead.
    # A substitution's shell ends with it. A host task still bound to one
    # (started in it, run after it) runs as a process a substitution
    # leaves behind does: in a subshell of the session as it is now,
    # beside the session's lines, and nothing it changes reaches them but
    # what its jobs write, which goes on to the session's terminal through
    # a job output of its own, so a statement of its never takes the
    # session's jobs' output.
    ambient = get_current_session_for(ws.sessions)
    if ambient is not None and session_id in (None, ambient.session_id):
        session = ambient
        session_id = ambient.session_id
        if ambient.vars.shell.closed:
            session = _beside(ws, ws.sessions.get(session_id))
    else:
        if session_id is None:
            session_id = ws.sessions.default_id
        session = ws.sessions.get(session_id)
        # A typed line writes to its session's terminal, and so do the
        # jobs it starts, as they write; the line answers with whatever
        # reached the terminal while it ran, a job's output from before
        # it first.
        tty = session.tty
    # A policy deciding reads the session and changes nothing, so a line
    # it runs ends with the copy it ran on.
    if handed is None and deciding():
        session = _beside(ws, session)
    seed_session_user(session)
    line_handle = line_handle or LineHandle(
        new_line_id(ws.registry.ids),
        session_id,
        command,
        now=ws.line_table.clock.now,
    )
    await line_handle.start()
    # Whole-invocation policies must approve the result before bytes escape,
    # so a line they judge writes to a terminal alone, within what
    # ``max_memory`` has left: its session's, or one of its own. ``early``
    # takes its judged answer when its tree did not end it.
    early: list[IOResult] | None = None
    onto = None
    if await ws.registry.policies.wants_for("post_execute", session_id):
        early = []
        if frame is not None:
            frame.judged = True
        if tty is None:
            onto = sink
            tty = Held()
        sink = None
        if record and line_handle.code_control is not None:
            line_handle.code_control = judged_control(
                line_handle.code_control, tty
            )
    run_line = partial(
        run_prepared_line,
        ws,
        command,
        session,
        stdin=stdin,
        cwd=cwd,
        env=env,
        cancel=cancel,
        record=record,
        machine=machine,
        routing_decision=routing_decision,
        handed=handed,
        frame=frame,
        argv=argv,
        cli_call=cli_call,
        sink=tty if tty is not None else sink,
        call_stack=call_stack,
        line_handle=line_handle,
        job_table=job_table,
        early=early,
    )
    try:
        if tty is not None:
            await tty.attach(sink)
        io = await _run_line(
            ws, command, session, cwd, run_line, line_handle, early
        )
        if record:
            io.span_context = line_handle.span_context
        if tty is None or early is not None:
            # A line its policies judge answers with what they let through
            # and nothing else: what a job wrote since, or before a line that
            # never ran, waits for the next line they judge.
            return io
        for channel, data in (
            (Channel.STDOUT, await io.materialize_stdout()),
            (Channel.STDERR, await io.materialize_stderr()),
        ):
            await tty.emit(channel, data)
    except BaseException as exc:
        if record:
            ws.observer._abort_line(str(line_handle.id))
        if early:
            await _hand_on(exc, early[0], onto)
        if tty is not None:
            tty.drop_line()
        raise
    out, err = tty.take()
    io.stdout = out
    io.stderr = err or None
    return io


async def _hand_on(
    exc: BaseException, left: IOResult, sink: JobConsole | None
) -> None:
    """Pass on what its policies let through of a line ``exc`` ended and
    goes on past: to where the line writes, or with the signal unwinding
    out of it when it writes nowhere of its own.

    A line that was stopped has an aborted line's grace for it, since who
    reads it may have been stopped too.

    Args:
        exc (BaseException): what ended the line.
        left (IOResult): its judged answer.
        sink (JobConsole | None): where the line writes.
    """
    note = current_caller().refusals
    if left.decision is not None and note is not None:
        note(left.decision)
    if isinstance(exc, MemoryExhausted) and isinstance(sink, Capture):
        # The line the value was for ends too.
        return
    if isinstance(exc, Unwinding):
        if sink is None:
            await carried(exc, left.stdout, left)
        else:
            await drain_to_sink(sink, left)
    elif sink is not None:
        try:
            await run_abort_cleanup(
                drain_to_sink(sink, left), ABORT_JOIN_SECONDS
            )
        except (PipeClosed, MemoryExhausted, TimeoutError) as failure:
            logger.debug("a stopped line's output was not taken: %s", failure)


async def _run_line(
    ws: ExecuteEnv,
    command: str,
    session: SessionState,
    cwd: str | None,
    run_line: Callable[[], Awaitable[IOResult]],
    line_handle: LineHandle,
    early: list[IOResult] | None = None,
) -> IOResult:
    """Run a line as the session's process, starting one if it has none.

    Every line of a session runs under one pid, its ``$$``, as one shell
    runs them all; the session runs one line at a time. A signal that
    stops the shell (``kill $$``) ends the line with 128 plus it, its jobs
    left running. The workspace's lease is taken first, so the pid comes
    after every one the workspace gave out (``JobTable.claim``).

    A line that starts the session's process is one of the workspace's
    lines (``line_table``), recorded until it ends: with its status, as
    stopped once a cancel or an abort ended it, or with the error that
    kept Mirage from running it. One the session runs inside another is
    part of that one.

    Args:
        ws (ExecuteEnv): the workspace.
        command (str): the line's text.
        session (SessionState): the session it runs on.
        cwd (str | None): the per-call directory, if any.
        run_line (Callable): the line.
        line_handle (LineHandle): the admitted line's identity.
        early (list[IOResult] | None): its judged answer once something
            besides its tree ended it; None when no policy judges it.

    Raises:
        WorkspaceHeldError: another daemon holds the workspace's lease.
    """
    await ws.job_table.claim()
    if session.process_id is not None:
        return await run_line()
    ws.line_table.start(line_handle)
    try:
        io = await _run_as_shell(
            ws, command, session, cwd, run_line, line_handle, early
        )
    except (asyncio.CancelledError, MirageAbortError):
        line_handle.stop(LINE_STOP_SIGNAL)
        line_handle.end(128 + LINE_STOP_SIGNAL)
        raise
    except Exception as exc:
        line_handle.end(None, f"{type(exc).__name__}: {exc}")
        raise
    line_handle.end(io.exit_code)
    return io


async def _run_as_shell(
    ws: ExecuteEnv,
    command: str,
    session: SessionState,
    cwd: str | None,
    run_line: Callable[[], Awaitable[IOResult]],
    line_handle: LineHandle,
    early: list[IOResult] | None,
) -> IOResult:
    """Run a line as a process the session starts for it, its ``$$``.

    Args:
        ws (ExecuteEnv): the workspace.
        command (str): the line's text.
        session (SessionState): the session it runs on.
        cwd (str | None): the per-call directory, if any.
        run_line (Callable): the line.
        line_handle (LineHandle): the line.
        early (list[IOResult] | None): see ``_run_line``.
    """
    results: list[IOResult] = []

    async def run() -> int:
        token = set_current_session(session, owner=ws.sessions)
        try:
            result = await run_line()
            results.append(result)
            return result.exit_code
        finally:
            reset_caller(token)

    def started(process: ProcessHandle) -> None:
        session.process_id = session.shell_pid = process.record.pid
        if not env_is_readonly(session, PPID):
            seed_parent(session, 0)
        seed_shell(session)

    try:
        process = ws.processes.start(
            session_id=session.session_id,
            command=command,
            cwd=PathSpec.from_str_path(cwd or session.cwd),
            run=run,
            limit=session.processes.max,
            line=line_handle.id,
            started=started,
            ignores=SHELL_IGNORED_SIGNALS,
            pid=session.shell_pid,
        )
    except BlockingIOError:
        record_status(session, FORK_FAILED_STATUS)
        return IOResult(exit_code=FORK_FAILED_STATUS, stderr=FORK_FAILED)
    try:
        code = await process.reap()
        if results:
            return results[0]
        io = early[0] if early else IOResult(exit_code=code)
        record_status(session, io.exit_code)
        return io
    finally:
        session.process_id = None


async def _shown(io: IOResult, sink: JobConsole | None) -> IOResult:
    """What a line showed, for its record: what waits on its terminal
    for it to take, then what it answers with besides.

    Args:
        io (IOResult): the line's result.
        sink (JobConsole | None): where the line wrote.
    """
    if not isinstance(sink, Terminal):
        return io
    if sink.reader is not None:
        out, err = sink.stdout_prefix, sink.stderr_prefix
    else:
        out, err = sink.drain()
        sink.put_back(out, err)
    return IOResult(
        stdout=out + await io.materialize_stdout(),
        stderr=err + await io.materialize_stderr(),
        exit_code=io.exit_code,
    )


def _captured(capture: Capture) -> tuple[bytes, bytes]:
    """What a substitution wrote, or the failed allocation bash ends the
    shell with for a value past its limit.

    Args:
        capture (Capture): where the substitution wrote.

    Raises:
        ExitSignal: the value passed the limit.
    """
    out, err = capture.take()
    if capture.over and capture.limit is not None:
        raise env_exhausted(capture.limit + 1, capture.limit, err)
    return out, err


def _heredoc_warnings(
    ast: TSNodeLike, session: SessionState, first_line: int
) -> bytes:
    """What bash warns of while it reads a line's heredocs, each in the
    session's voice: of the rows before the one a refusal belongs to,
    when lines run before it, since bash reads that row on as a line of
    its own, which warns of its own heredocs.

    Args:
        ast (TSNodeLike): the line's root node.
        session (SessionState): the session reading it.
        first_line (int): the line the input's first row is.
    """
    worded = getattr(ast, "warnings", None)
    if worded is None:
        return b""
    said: bytes = worded(
        encode_text(f"{voice_name(session)}: "), first_line, refused_row(ast)
    )
    return said


async def _unreadable_line(
    unreadable: IOResult,
    session: SessionState,
    effective_session: SessionState,
    call_stack: CallStack | None,
) -> IOResult:
    """End a line bash cannot read, as where it was read says.

    Args:
        unreadable (IOResult): the refusal the line's syntax earned.
        session (SessionState): the session the line acquired.
        effective_session (SessionState): the line's fork of it.
        call_stack (CallStack | None): the running frames; None for a
            line no shell read.
    """
    if effective_session.errexit_holds:
        # Where `set -e` acts, bash prints a refusal's first line
        # alone and ends the shell with 2.
        message = await unreadable.materialize_stderr()
        first = message[: message.find(b"\n") + 1]
        if call_stack is not None:
            raise ExitSignal(2, first)
        record_status(session, 2)
        return IOResult(exit_code=2, stderr=first)
    if call_stack is not None and unreadable.exit_code == 127:
        # A substitution bash cannot parse ends the shell, from
        # `eval` and `source` too: 127, or 1 out of a child.
        ended = ExitSignal(
            127,
            await unreadable.materialize_stderr(),
            contained_code=1,
        )
        ended.refused = True
        raise ended
    if (
        call_stack is not None
        and call_stack.subshell
        and unreadable.exit_code == 1
    ):
        # An array bash cannot read discards its line: `eval`
        # and `source` return 1, and a child shell ends there.
        raise DiscardSignal(await unreadable.materialize_stderr())
    record_status(session, unreadable.exit_code)
    return unreadable


class _Plan(NamedTuple):
    """What one plan of a line found.

    Attributes:
        nodes: the nodes it read.
        installs: the installed CLIs they run, by name.
        names: the managed names to fetch.
    """

    nodes: Sequence[TSNodeLike]
    installs: Mapping[str, CLIInstall]
    names: frozenset[str]


async def _fill_managed(
    ws: ExecuteEnv,
    ast: TSNodeLike,
    effective_session: SessionState,
    decision: RouteDecision[RuntimeIdentity],
    handed: HandOff,
    cancel: asyncio.Event | None,
) -> None:
    """Fetch the managed variables a tree line reads.

    Filled only after the line-tier admission and before the
    tree's expansion reads the vars. The walked set carries
    stored function bodies too, so a function invoked by bare
    name still fills what its body reads. The prejudge pass
    leaves single-command lines to the per-command gate, so
    the fetch asks the same text-tier question itself, over
    the same walked set the names came from: a node already
    denied on its literal words never reaches a source, and a
    rule that asks is answered before the fetch, with the
    approval left for the gate to spend. A deny only the
    value gate can see still follows the fetch, because
    expansion is what consumes the values.

    Args:
        ws (ExecuteEnv): the workspace the line runs in.
        ast (TSNodeLike): the parsed line.
        effective_session (SessionState): the line's session.
        decision (RouteDecision[RuntimeIdentity]): where the line runs.
        handed (HandOff): the line's hand-off.
        cancel (asyncio.Event | None): the caller's event.
    """
    budget = YieldBudget()
    as_program = is_program_invocation(effective_session)

    async def plan(
        given: Sequence[TSNodeLike] | None = None, turns: YieldBudget = budget
    ) -> _Plan:
        # For ``given``, or for all that the line walks to.
        session = planning_session(effective_session)
        tools = ws.registry.tools.revision
        nodes = given or await line_nodes(ast, session, turns)
        guest = await guest_bound(nodes, decision, turns)
        clis = await cli_reads(nodes, session, ws.registry, as_program, turns)
        names = await fill_names(
            session, nodes, turns, whole=guest, cli_env_names=clis.names
        )
        current = tools is ws.registry.tools.revision and is_current(
            session, effective_session
        )
        # The host changed what the plan read, at one of its turns.
        if not current:
            return await plan(given, AtOnce())
        return _Plan(nodes, clis.installs, names)

    planned = await plan()
    # A fetch starts only right after a policy pass that refused no node of
    # the plan. A new plan follows either way, of the whole line: the host
    # can replace a CLI or a function while the pass or the fetch waits, and
    # a fetched value can name another managed variable (the arithmetic
    # chase recurses through values). After a refusal it is of the nodes
    # left: a question that nobody answered would be asked again.
    # A replaced CLI is judged again, but not twice in a row: a host that
    # replaces one in every pass would hold the line forever. So each second
    # pass drops a node or fetches a pending name, and the loop ends.
    refused = replaced = False
    while planned.names:
        served = await unrefused_nodes(
            planned.nodes,
            effective_session,
            ws.registry,
            ws.namespace,
            handed,
            budget,
            as_program,
            cancel,
        )
        if not served:
            return
        held = still_run(
            planned.installs, effective_session, ws.registry, as_program
        )
        if len(served) < len(planned.nodes):
            refused = True
        elif held or replaced:
            # Built here, not above the plan: the declarations
            # are read only once an admitted node actually
            # wants a value, so a line the per-command gate
            # refuses never reaches a bootstrap source either.
            # An unknown source name already fails at
            # construction; what is left for this to discover
            # is an unreadable dotenv or a config the source
            # refuses, which is the same treatment an
            # unreachable store gets. Memoized, so the loop's
            # later passes cost one await.
            sources = await ws.secret_sources()
            await run_with_network(
                ws.registry.network,
                fill_env(
                    effective_session,
                    planned.names,
                    sources,
                    ws.sessions,
                ),
            )
        replaced = not held
        planned = await plan(served if refused else None)


async def _run_on_line_runtime(
    ws: ExecuteEnv,
    command: str,
    ast: TSNodeLike,
    stdin: ByteSource | None,
    effective_session: SessionState,
    line_runtime: LineExecutorMixin[Any],
    decision: RouteDecision[RuntimeIdentity],
    handed: HandOff,
    cancel: asyncio.Event | None,
    sink: JobConsole | None,
    history: LineHistory | None,
    judged: Callable[[], Awaitable[list[tuple[Walked, list[Judged]]]]],
    nested: NestedDecision,
    context: EvaluationContext,
    top_level: bool,
    budget_start: float,
    early: list[IOResult] | None,
) -> IOResult:
    """Run a line a runtime takes whole, once it is admitted.

    Args:
        ws (ExecuteEnv): the workspace the line runs in.
        command (str): the line's text.
        ast (TSNodeLike): the parsed line.
        stdin (ByteSource | None): the line's input.
        effective_session (SessionState): the line's session.
        line_runtime (LineExecutorMixin[Any]): the runtime the line is bound
            to.
        decision (RouteDecision[RuntimeIdentity]): where the line runs.
        handed (HandOff): the line's hand-off.
        cancel (asyncio.Event | None): the caller's event.
        sink (JobConsole | None): where the line's output goes as it runs.
        history (LineHistory | None): the line's history, command by command.
        judged (Callable): the line's commands, judged once.
        nested (NestedDecision): the latest refusal a nested line earned.
        context (EvaluationContext): the line's evaluation.
        top_level (bool): it is the outermost line, whose deadline a
            nested one runs inside.
        budget_start (float): when the line's budget began.
        early (list[IOResult] | None): see ``run_prepared_line``.
    """
    # A whole line is a command like any other: the same
    # visibility and admission gate as the tree, per parsed
    # command, before the runtime sees a byte of it. No gate
    # follows, so the pass claims on the hand-off and the
    # sweep below spends what it claimed, or keeps it for
    # the retry of a line held on a question.
    refused = await admit_line(
        ast,
        effective_session,
        ws.registry,
        ws.namespace,
        cancel,
        handed,
        partial(ws.router.off_line, decision=decision),
    )
    if refused is not None:
        return IOResult(
            exit_code=refused.exit_code,
            stderr=refused.stderr,
            decision=refused.decision,
        )
    if ws.has_managed_env():
        # Filled only after the line is admitted (a refused
        # line must never reach a secret store) and before the
        # runtime snapshots the env; a whole-line program may
        # read any name, so the walk is not consulted. A
        # SecretsError raises through to the generic fold
        # below: the line exits 1 and never runs.
        whole_names = await fill_names(
            effective_session,
            [ast],
            YieldBudget(),
            whole=True,
            cli_env_names=frozenset(),
        )
        # Names first, and the declarations only if there are
        # any: both arguments would otherwise be evaluated, so
        # a session with nothing pending (a profile hiding
        # every managed name) still read a bootstrap source.
        # The TypeScript twin shares one helper with the
        # per-command path and skipped this by construction.
        # A store answers under the workspace's network, as
        # the line does.
        if whole_names:
            await run_with_network(
                ws.registry.network,
                fill_env(
                    effective_session,
                    whole_names,
                    await ws.secret_sources(),
                    ws.sessions,
                ),
            )
    # A line a runtime runs whole is one command to it,
    # recorded as typed.
    if history is not None:
        await history.typed()
    line_seconds = context.frame.line_timeout if top_level else None
    limit = (
        resolve_limit(
            command_name(command),
            ws.registry.mounts(),
            workspace_limits=ws.registry.command_limits,
            profile_limits=effective_session.command_limits,
        )
        if effective_session.terminal_output
        else None
    )
    route = (
        None
        if early is None
        else ws.router.context(command, effective_session, await judged())
    )
    run = run_with_system_clock(
        ws.registry.system_clock,
        run_with_egress(
            ws.registry.network_of(effective_session.network),
            ws.registry.policies,
            run_with_memory(
                ws.registry.memory,
                run_whole_line(
                    line_runtime,
                    command,
                    ast,
                    stdin,
                    effective_session,
                    ws.registry,
                    limit if route is None else None,
                    route,
                    sink,
                    line_seconds,
                    budget_start,
                ),
                body=ws.registry.body_limit,
            ),
            effective_session.session_id,
        ),
    )
    with under_line_span(history.span if history is not None else None):
        if route is None or early is None:
            io = await run
        else:
            assert isinstance(sink, Terminal)
            io = await _run_judged(
                ws,
                run,
                command,
                ast,
                context,
                route,
                sink,
                handed,
                cancel,
                early,
                not top_level,
                line_seconds,
                budget_start,
                limit,
            )
    if io.decision is None:
        io.decision = nested.latest
    return io


async def _open_history(
    ws: ExecuteEnv,
    command: str,
    ast: Any,
    session: SessionState,
    line_handle: LineHandle,
    sink: JobConsole | None,
    split: bool,
) -> LineHistory | None:
    """Record a line as it starts.

    A line bash's reader reads as several commands records each as it
    reaches it; any other is recorded as it starts, how it ended following
    it, as is one a post_execute policy sees whole before any of its
    output escapes.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        command (str): the line's text.
        ast (Any): its parse.
        session (SessionState): the session it runs on.
        line_handle (LineHandle): the line's handle.
        sink (JobConsole | None): where its output streams.
        split (bool): it may record as several commands: it came as text
            rather than as an argv, and no policy judges it whole.

    Returns:
        The line's history, None when the line is logged whole.
    """
    session_id = session.session_id
    history = (
        LineHistory.open(
            ws.observer,
            command,
            ast,
            session_id,
            session,
            line_handle,
            sink,
        )
        if split
        else None
    )
    if history is None:
        await ws.observer.log_command(
            command, session_id, session.cwd, str(line_handle.id)
        )
    return history


async def _run_limited(
    ws: ExecuteEnv,
    session: SessionState,
    work: Awaitable[T],
    timeout: float | None,
    budget_start: float | None,
) -> T:
    """Run a line's tree, or the policies judging what it printed, under
    the workspace's clock and limits.

    No seam of its own: the whole line is one task under
    ``Workspace.shell``, and a cancel lands on whichever await the tree
    is in. A top-level line runs under its ``@line`` deadline, which a
    nested one shares, every object a line builds must fit in what the
    workspace's max_memory has left, and every connection it opens must
    clear its network.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        session (SessionState): the session it runs on.
        work (Awaitable[T]): the tree, or its policies' answer.
        timeout (float | None): its ``@line`` deadline.
        budget_start (float | None): when that deadline started; None for
            now.
    """
    return await run_with_system_clock(
        ws.registry.system_clock,
        run_with_egress(
            ws.registry.network_of(session.network),
            ws.registry.policies,
            run_with_memory(
                ws.registry.memory,
                run_with_env_limit(
                    ws.registry.max_env,
                    run_with_timeout(
                        work,
                        timeout,
                        LINE_NAME,
                        budget_start,
                        expire_caller,
                    ),
                ),
                body=ws.registry.body_limit,
            ),
            session.session_id,
        ),
    )


def _killed_by(ws: ExecuteEnv, process: ProcessHandle | None) -> int | None:
    """The signal that stopped the shell a line runs in, or the nearest one
    above it that was stopped.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        process (ProcessHandle | None): the shell's process.

    Returns:
        int | None: the signal; None when none of them was sent one.
    """
    if process is None:
        return None
    live = {one.record.pid: one.stopped_by for one in ws.processes.live()}
    shells = (process.record.pid, *reversed(process.record.ancestors))
    return next((live[pid] for pid in shells if live.get(pid)), None)


async def _stopped(
    ws: ExecuteEnv,
    exc: BaseException,
    command: str,
    cancel: asyncio.Event | None,
    nested: bool,
) -> IOResult | None:
    """How a line ended that ``exc`` ended before its tree did, as the
    policies judging it are told.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        exc (BaseException): what ended it.
        command (str): the line's text.
        cancel (asyncio.Event | None): the caller's event.
        nested (bool): another line runs it, which says that the memory
            left ended both.

    Returns:
        IOResult | None: its status, what it says about it and what it had
        yet to write; None for a line nobody waits for any more (its
        caller aborted it, the host stopped it) or whose error is its
        caller's.
    """
    caller = current_caller()
    process = caller.process
    if (
        any(e is not None and e.is_set() for e in (cancel, caller.stop))
        or (process is not None and process.revoked)
        or isinstance(
            exc,
            (
                MirageAbortError,
                ContentDriftError,
                RouteError,
                SyncModeNotImplementedError,
            ),
        )
    ):
        return None
    if isinstance(exc, asyncio.CancelledError):
        # A signal stopped its shell or one above, or a deadline passed.
        signal = _killed_by(ws, process)
        return IOResult(
            exit_code=TIMEOUT_STATUS if signal is None else 128 + signal
        )
    if isinstance(exc, Unwinding):
        return IOResult(
            stdout=await take_stdout(exc),
            stderr=await take_stderr(exc),
            exit_code=(
                exc.io.exit_code
                if isinstance(exc, LoopSignal)
                else exc.exit_code
            ),
        )
    if isinstance(exc, MemoryExhausted) and nested:
        return IOResult(exit_code=1)
    if isinstance(exc, Exception):
        return failure_result(exc, command)
    return None


def _only_command(ws: ExecuteEnv, route: RouteContext) -> Producer | None:
    """What a stopped line's output is put down to: its one command, on the
    mounts its paths name. None for a line of several, since only its end
    tells which of them ran last.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        route (RouteContext): what ``pre_execute`` saw of the line.
    """
    if len(route.commands) != 1:
        return None
    (one,) = route.commands
    mounts = [ws.registry.try_mount_for(path.virtual) for path in one.paths]
    prefixes = dict.fromkeys(m.prefix for m in mounts if m is not None)
    return Producer(command=one.command, prefixes=tuple(prefixes))


async def _run_apart(work: Coroutine[Any, Any, T], due: bool) -> T:
    """Run the policies judging a line that was stopped apart from what
    stopped it: in a task of their own, as a cancel may be ending the
    line's, and as no process, since what a policy reads or runs would
    answer to the signal the line's took.

    Args:
        work (Coroutine[Any, Any, T]): the policies' answer.
        due (bool): the line ended before the cancel that ends its task
            came, as ``kill $$`` ends one ahead of the cancel its signal
            queued: that one lands here, and stops nothing.

    Raises:
        asyncio.CancelledError: the caller was cancelled besides. The
            policies are stopped first.
    """
    token = bind_caller(current_caller().changed({"process": None}))
    try:
        task = owned_task(work)
    finally:
        reset_caller(token)
    while not task.done():
        try:
            await FirstDone([task])
        except asyncio.CancelledError:
            if due:
                due = False
                continue
            task.cancel()
            while not task.done():
                try:
                    await asyncio.wait({task})
                except asyncio.CancelledError:
                    logger.debug("a cancelled line waits for its policies")
            raise
    return task.result()


async def _run_judged(
    ws: ExecuteEnv,
    run: Awaitable[IOResult | tuple[IOResult, ExecutionNode]],
    command: str,
    ast: TSNodeLike,
    context: EvaluationContext,
    route: RouteContext,
    terminal: Terminal,
    handed: HandOff,
    cancel: asyncio.Event | None,
    early: list[IOResult],
    nested: bool,
    timeout: float | None = None,
    budget_start: float | None = None,
    limit: Limit | None = None,
) -> IOResult:
    """Run a line and answer with what its ``post_execute`` policies let
    through, however it ends.

    They are asked once, on all that reached the line's terminal and the
    status it ended with. Something besides its tree may end a line: a
    signal to its shell, its deadline, the memory left, an ``exit`` out of
    ``eval``. It is judged as any other, its policies having its ``@line``
    limit once more to answer in, and goes on ending the way it did, its
    judged answer in ``early``. Policies that fail or answer too late
    refuse it. A line its caller aborted returns nothing, so nobody is
    asked.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        run (Awaitable): the line's tree, or the runtime that takes it
            whole.
        command (str): the line's text.
        ast (TSNodeLike): its parse.
        context (EvaluationContext): its evaluation.
        route (RouteContext): what ``pre_execute`` saw of it.
        terminal (Terminal): where it writes, which nothing reads.
        handed (HandOff): its grants.
        cancel (asyncio.Event | None): the caller's event.
        early (list[IOResult]): takes its judged answer when it raises.
        nested (bool): another line runs it.
        timeout (float | None): its ``@line`` deadline.
        budget_start (float | None): when that deadline started.
        limit (Limit | None): what bounds its output besides them.
    """
    session = context.session
    node: ExecutionNode | None = None
    cause: BaseException | None = None
    try:
        ran = await run
        if isinstance(ran, IOResult):
            io = ran
        else:
            io, node = ran
    except BaseException as exc:
        stopped = await _stopped(ws, exc, command, cancel, nested)
        if stopped is None:
            raise
        cause, io = exc, stopped
        io.producer = _only_command(ws, route)
    selects = (
        terminal is session.tty
        and session.terminal_output
        and not terminal.has_job_stdout
        and is_terminal_command(ast)
    )
    out, err = terminal.drain()
    io.stdout = out + await io.materialize_stdout()
    io.stderr = err = err + await io.materialize_stderr()
    answer = judge_line(
        ws.registry,
        route,
        io,
        node
        or ExecutionNode(command=command, stderr=err, exit_code=io.exit_code),
        claimant_for(ast, handed),
        cancel,
        limit,
        selects,
        timeout,
        budget_start,
    )
    try:
        if cause is None:
            judged = await _run_limited(
                ws, session, answer, timeout, budget_start
            )
        else:
            task = asyncio.current_task()
            judged = await _run_apart(
                _run_limited(
                    ws, session, answer, context.frame.line_timeout, None
                ),
                isinstance(cause, asyncio.CancelledError)
                and task is not None
                and not task.cancelling(),
            )
        io = (
            judged
            if isinstance(judged, IOResult)
            else line_refused(judged, command)
        )
    except (MirageAbortError, asyncio.CancelledError):
        raise
    except Exception as exc:
        io = failure_result(exc, command)
        cause = cause or exc
    if cause is None:
        return io
    if io.decision and isinstance(cause, (ExitSignal, ReturnSignal)):
        # What a refused line leaves is the refusal's status.
        cause.exit_code = io.exit_code
        if isinstance(cause, ExitSignal):
            cause.contained_code = io.exit_code
    early.append(io)
    raise cause


async def _end_record(
    ws: ExecuteEnv,
    io: IOResult,
    records: list[OpRecord],
    history: LineHistory | None,
    session: SessionState,
    line_handle: LineHandle,
    sink: JobConsole | None,
) -> None:
    """Record how a line ended, on its history or as one result.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        io (IOResult): how it ended.
        records (list[OpRecord]): the ops it made.
        history (LineHistory | None): its history.
        session (SessionState): the session it ran on.
        line_handle (LineHandle): its handle.
        sink (JobConsole | None): where its output streamed.
    """
    if history is not None:
        await history.end(io, records)
        return
    await ws.observer.log_result(
        await _shown(io, sink),
        records,
        session.session_id,
        session.cwd,
        str(line_handle.id),
    )


async def _settle_grants(
    ws: ExecuteEnv, session_id: str, handed: HandOff, held: bool
) -> None:
    """Settle what a line's passes and gates claimed, however it ended.

    Args:
        ws (ExecuteEnv): the workspace running the line.
        session_id (str): its session.
        handed (HandOff): its grants.
        held (bool): a question holds it for its retry.
    """
    if held:
        ws.registry.decisions.release(session_id, handed)
    elif handed.parent is not None:
        # A nested evaluation's claims are the outer line's to keep for
        # the next evaluation from the same node and to spend at its
        # own end.
        ws.registry.decisions.hand_up(session_id, handed)
    else:
        await ws.registry.decisions.revoke(session_id, handed)


async def run_prepared_line(
    ws: ExecuteEnv,
    command: str,
    session: SessionState,
    *,
    stdin: ByteSource | None,
    cwd: str | None,
    env: dict[str, str] | None,
    cancel: asyncio.Event | None,
    record: bool,
    machine: str | None,
    routing_decision: RouteDecision[RuntimeIdentity] | None,
    handed: HandOff | None,
    frame: LineFrame | None,
    argv: tuple[str, ...] | None,
    sink: JobConsole | None,
    call_stack: CallStack | None,
    line_handle: LineHandle,
    job_table: JobTable | None = None,
    cli_call: CLIInvocation | None = None,
    early: list[IOResult] | None = None,
) -> IOResult:
    """Run a line on the session it acquired, after admission is published.

    Both paths of ``execute_line``, inside the managed process or not, end
    here; the other arguments are ``execute_line``'s.

    Args:
        ws (ExecuteEnv): the workspace the line runs in.
        command (str): the line's text.
        session (SessionState): the session the line acquired.
        early (list[IOResult] | None): None for a line no ``post_execute``
            policy judges. One they judge writes to the terminal ``sink``
            is, answers with what they let through, and leaves that here
            when something besides its tree ended it (``_run_judged``).
    """
    if cli_call is not None:
        # A queued tool may have been removed while waiting for this session.
        argv = cli_call.argv
        install = ws.registry.tools.registration(argv[0])
        if (
            not isinstance(install, CLIInstall)
            or install.activity is not cli_call.activity
        ):
            return IOResult(exit_code=127, stderr=b"tool unavailable\n")
        ws.registry = copy.copy(ws.registry)
        ws.registry.tools = ws.registry.tools.for_call(install)
    job_table = job_table or session.job_table
    cache_facts = ws.dispatcher.capture_cache_facts()
    effective_session = fork_for_call(session, cwd, env)
    parent = get_current_evaluation()
    if parent is not None and parent.session is not session:
        parent = None
    context = (
        parent
        if parent is not None and parent.session is effective_session
        else EvaluationContext(effective_session, parent=parent)
    )
    if context is not parent:
        context.frame.code_control = line_handle.code_control
        context.frame.shell = (
            parent.frame.shell
            if parent is not None
            else current_caller().process
        )
    io = IOResult()
    # The line-reader decision (GNU: history is appended where the
    # typed line is read, never inside the evaluator). Internal
    # evaluations get an inert scope.
    is_line = record
    # The `line` deadline is the outermost line's, recorded or not; a
    # nested one runs inside it.
    top_level = is_line or line_status_writer() is None
    # Its budget runs from here, through the passes that judge the line
    # and read its variables to whichever route runs it.
    budget_start = asyncio.get_running_loop().time()
    scope = RecordingScope(
        active=is_line, op_log=ws.records, clock=ws.registry.record_clock
    )
    parse_scope = ParseScope()
    # A nested line keeps versions against the records added to the
    # enclosing line's since it began, its reads left out.
    outer = None if is_line else active_records()
    nested_start = len(outer) if outer is not None else 0

    session_token = set_current_evaluation(context, owner=ws.sessions)
    # A line read now (`eval`, `source`, a trap action, `$( )`) expands
    # the aliases as they are now, not those of the function running it.
    outer_view = effective_session._alias_view
    effective_session._alias_view = None
    # A line run on its caller's evaluation (a CLI's own ``ws.shell``)
    # routes itself; the caller's route comes back when it ends.
    outer_routing = context.frame.routing
    # The `@line` limit the frame carries to the outermost line's deadline
    # and to every job the line starts, each from its own start.
    outer_timeout = context.frame.line_timeout
    context.frame.line_timeout = under_ceiling(
        line_timeout(
            ws.registry.command_limits, effective_session.command_limits
        ),
        ws.registry.ceilings.max_line_seconds,
    )
    # Taken before any statement stamps, so a cancelled line can put
    # `$?` back to what it found. Restored at the seam in
    # ``Workspace.shell``, after the last await of the line, so an
    # abort that lands on the flush or the record is covered too.
    if frame is not None:
        frame.session = session
        frame.status_before = snapshot_status(session)
        # This coroutine is the line's whole task, so every statement
        # and every nested evaluation under it inherits the identity, and
        # no other line can see it.
        bind_caller(current_caller().changed({"line_writer": frame.writer}))
    previous_alias_expansion = effective_session._alias_expansion
    borrowed = effective_session._borrowed
    effective_session._alias_expansion = None
    # bash adds a line to history only when it is non-empty (anything
    # before its newline): a blank line is skipped, while a
    # whitespace-only or comment-only line is kept.
    recorded = is_line and bool(command.strip("\n"))
    history: LineHistory | None = None
    span_scope = ExitStack()
    counted = ws.sessions.begin_line(session) if parent is None else None
    try:
        aliases = expanding_aliases(effective_session)
        ast = (
            await parse_scope.parse_line(
                command,
                aliases,
                effective_session.shopts.get("extglob", False),
            )
            if argv is None
            else literal_tree(argv)
        )
        if cancel is not None and cancel.is_set():
            raise MirageAbortError()
        if recorded:
            history = await _open_history(
                ws,
                command,
                ast,
                effective_session,
                line_handle,
                sink,
                argv is None and early is None,
            )
            if history is None:
                span = ws.observer.line_span(str(line_handle.id))
                if span is not None:
                    line_handle.span_context = span.get_span_context()
                    span_scope.enter_context(under_line_span(span))
        # Syntax gates before policy, mirroring the TS order and
        # bash: an unparsable line exits 2 and the policy is never
        # consulted about it. A refusal on a later line leaves the lines
        # before it to run first (``refused_row``), as bash reads its
        # input a line at a time.
        # The input's first row is the line its parse starts on, as
        # bash numbers an `eval` on from the line it runs on.
        first_line = (
            parse_rows(effective_session, call_stack is not None)[1] + 1
        )
        unreadable = (
            syntax_refusal(
                ast,
                syntax_head(effective_session),
                first_line,
                utf8_locale(visible_env(effective_session)),
            )
            if argv is None and refused_row(ast) is None
            else None
        )
        if unreadable is not None:
            # bash warns of each heredoc the input ended inside as it
            # reads it, before the end of the input refuses the line.
            warnings = _heredoc_warnings(ast, effective_session, first_line)
            if warnings:
                unreadable.stderr = (
                    warnings + await unreadable.materialize_stderr()
                )
            io = await _unreadable_line(
                unreadable, session, effective_session, call_stack
            )
            return io
        nested = NestedDecision()

        def note(decision: PolicyDecision) -> None:
            nested.latest = decision

        # The line's hand-off: the grants its passes and gates claim
        # for its commands, which the gates run on and the line's end
        # spends. A nested evaluation runs on one made under the
        # hand-off of the node that runs it, which the walker binds
        # into the entry point (execute_node), not this line's: a background
        # job's subtree runs on a hand-off of the job's own.
        if handed is None:
            handed = HandOff()
        line_handed = handed
        # The line's own layer of the caller, bound before placement, so
        # an op a policy script makes while the line is judged is inside
        # the line, never a question of its own. An op a policy refuses
        # inside a command prints the command's own GNU line, so the
        # dispatcher notes the record on the line's sink, for the line to
        # carry on its result. A session write on the line is a call of
        # the line's: its nod stands until the line ends, so a retry of a
        # line held on a later question (`x=1 cmd`, `export a=1; export
        # b=2`) finds it. A nested line keeps its caller's history, for
        # the root an input read again runs as to take over.
        caller = current_caller()
        line_token = bind_caller(
            caller.changed(
                {
                    "refusals": note,
                    "call": (
                        ws.registry.decisions,
                        handed,
                        effective_session.session_id,
                    ),
                    "history": caller.history if history is None else history,
                }
            )
        )
        judgments: list[list[tuple[Walked, list[Judged]]]] = []

        async def judged() -> list[tuple[Walked, list[Judged]]]:
            # The line's commands judged once, for placement and the
            # pass that refuses the line alike.
            if not judgments:
                judgments.append(
                    await line_judgments(
                        ast,
                        effective_session,
                        ws.registry,
                        ws.namespace,
                        line_handed,
                    )
                )
            return judgments[0]

        async def admission_holds() -> bool:
            return await line_held(
                await judged(), ws.registry, line_handed, cancel
            )

        held = False
        try:
            placed = await ws.router.decide(
                command,
                machine,
                effective_session,
                routing_decision,
                judged,
                admission_holds,
                claimant_for(ast, line_handed),
                cancel,
            )
            if isinstance(placed, (Deny, Pending)):
                # A question on the line as a whole holds it for its
                # retry like one on a command.
                held = isinstance(placed, Pending)
                io = line_refused(placed, command)
                record_status(session, io.exit_code)
                return io
            decision = placed
            # The walker reads it off the frame, which a child evaluation
            # forks with it: nested lines never re-route.
            context.frame.routing = decision
            context.frame.runs_on_machine = partial(
                runs_on_machine, ws.registry
            )
            # The walker binds the event, the hand-off and the handle
            # per node: a background job's nested lines run without the
            # caller's event, as the job itself does.
            deps = ExecuteNodeDeps(
                ws.dispatch,
                ws.registry,
                ws.namespace,
                job_table or ws.job_table,
                partial(
                    recurse,
                    ws,
                    routing_decision=decision,
                    nested=nested,
                    job_table=job_table,
                ),
                cancel=cancel,
                handed=handed,
                line_handle=line_handle,
                sink=sink,
            )
            line_runtime = whole_line_runtime(decision.bindings)
            if line_runtime is not None:
                io = await _run_on_line_runtime(
                    ws,
                    command,
                    ast,
                    stdin,
                    effective_session,
                    line_runtime,
                    decision,
                    handed,
                    cancel,
                    sink,
                    history,
                    judged,
                    nested,
                    context,
                    top_level,
                    budget_start,
                    early,
                )
                held = is_pending(io.decision)
                record_status(session, io.exit_code)
                return io
            # The line is the unit a rule judges, so every command in it is
            # judged before any of it runs. Nothing here replaces the
            # per-command gate below, which still binds each command's own
            # entry gate; this only stops a line a rule refuses from
            # running half-way. The grants the passes claim for the gates
            # ride the hand-off, swept in the finally however the line
            # ends: the sweep has to cover everything from the preflight
            # on, since a fetch that fails or a kill between it and the
            # run leaves a claimed grant just as unspent as a skipped gate
            # does.
            refused = (
                await prejudge_line(
                    ast,
                    effective_session,
                    ws.registry,
                    ws.namespace,
                    handed,
                    cancel,
                    await judged(),
                )
                if judgments
                or may_prejudge(
                    ast,
                    effective_session,
                    ws.registry,
                    ws.namespace,
                    line_handed,
                )
                else None
            )
            if refused is not None:
                # A question left waiting holds the line for its retry,
                # which has to find the grants standing, so they are
                # released rather than spent; any other refusal ends
                # the line.
                held = is_pending(refused.decision)
                io = IOResult(
                    exit_code=refused.exit_code,
                    stderr=refused.stderr,
                    decision=refused.decision,
                )
                record_status(session, io.exit_code)
                return io
            if ws.has_managed_env():
                await _fill_managed(
                    ws, ast, effective_session, decision, handed, cancel
                )
            # bash warns of a heredoc as it reads it, before the line's
            # commands run and write where the line writes.
            warnings = _heredoc_warnings(ast, effective_session, first_line)
            if warnings and sink is not None:
                await sink.emit(Channel.STDERR, warnings)
                warnings = b""
            timeout = context.frame.line_timeout if top_level else None
            route = (
                None
                if early is None
                else ws.router.context(
                    command, effective_session, await judged()
                )
            )
            run = _run_limited(
                ws,
                effective_session,
                run_command_tree(
                    deps, ast, context, stdin, call_stack=call_stack
                ),
                timeout,
                budget_start,
            )
            if route is None or early is None:
                io, _ = await run
            else:
                assert isinstance(sink, Terminal)
                io = await _run_judged(
                    ws,
                    run,
                    command,
                    ast,
                    context,
                    route,
                    sink,
                    handed,
                    cancel,
                    early,
                    not top_level,
                    timeout,
                    budget_start,
                )
            # A record a nested line earned is the line's to report when
            # its own tree earned none (see NestedDecision).
            if io.decision is None:
                io.decision = nested.latest
            # A question a gate left waiting holds the line exactly as
            # one the pass left waiting does: the retry has to find the
            # grants the pass claimed for the other commands standing,
            # or it asks for them again, and the answer to this one
            # would be taken by the first spelling the pass reads.
            held = is_pending(io.decision)
        finally:
            reset_caller(line_token)
            if early:
                early[0].decision = early[0].decision or nested.latest
                held = is_pending(early[0].decision)
            await _settle_grants(
                ws, effective_session.session_id, handed, held
            )
        # The program loop stamped each statement; the line as a whole
        # is a wrapper around them, like a group.
        if warnings:
            io.stderr = warnings + await io.materialize_stderr()
        record_status(session, io.exit_code, transparent=True)
        applied: list[OpRecord] | None = scope.records
        if not is_line:
            applied = None if outer is None else outer[nested_start:]
        # The line's own end keeps the versions its nested lines saw.
        if applied is not None:
            await ws.dispatcher.keep_versions(
                applied, cache_facts, nested=not is_line
            )
        return io
    except CommandTimeoutError as exc:
        # The caller's event is read, never written: a timeout is this
        # line's answer (exit 124), not an abort of the invocation, and
        # nothing below is still running once the tree has raised.
        logger.debug(
            "command %r timed out after %ss", exc.command, exc.seconds
        )
        io = early[0] if early else failure_result(exc, command)
        record_status(session, io.exit_code)
        return io
    except (MirageAbortError, asyncio.CancelledError) as exc:
        # An aborted invocation is the caller's outcome, not the shell's;
        # the record says so, and ``Workspace.shell`` restores `$?`.
        if early:
            io = early[0]
        elif cancel is not None and cancel.is_set():
            io = IOResult(
                exit_code=INTERRUPTED_STATUS, stderr=b"execute aborted\n"
            )
        else:
            io = failure_result(exc, command)
        raise
    except (ContentDriftError, RouteError, SyncModeNotImplementedError) as exc:
        io = failure_result(exc, command)
        raise
    except Exception as exc:
        if call_stack is not None and (
            isinstance(exc, Unwinding) or isinstance(exc, PipeClosed)
        ):
            # A line run in its caller's frame unwinds into the caller, a
            # write into a closed pipe too: SIGPIPE ends the caller's
            # process.
            raise
        if isinstance(exc, MemoryExhausted) and not top_level:
            # A shell object that does not fit in the workspace's
            # max_memory ends the line, as its deadline does, from a
            # nested one too.
            raise
        process = current_caller().process
        if (
            isinstance(exc, PipeClosed)
            and not isinstance(exc, LineEnded)
            and process is not None
            and process.record.pid == effective_session.process_id
        ):
            # The shell's own write met a closed pipe: SIGPIPE ends it,
            # and the process it is.
            process.program_signaled(SIGPIPE)
        # The fold is a failed command like any other (a SecretsError
        # folds here), so $? must report it, mirroring the TS catch.
        io = early[0] if early else failure_result(exc, command)
        record_status(session, io.exit_code)
        return io
    finally:
        # One rule on every path: an op that happened is always
        # accounted, in byte accounting (which feeds snapshot
        # fingerprints/drift) and as observer op events. The command
        # event's exit_code says whether the line that emitted them
        # succeeded.
        span_scope.close()
        effective_session._alias_expansion = previous_alias_expansion
        parse_scope.release()
        scope.close()
        effective_session._alias_view = outer_view
        context.frame.routing = outer_routing
        context.frame.line_timeout = outer_timeout
        if is_line:
            # A copy of the line's input that outlives it is the session's.
            effective_session._borrowed = borrowed
            # Every read of the line has ended, so what a read kept of the
            # aliases it changed goes with it.
            effective_session._alias_marks.clear()
            effective_session._expand_aliases_marks.clear()
        reset_caller(session_token)
        await ws.sessions.end_line(session, counted)
        ws.records.add(scope.records)
        if recorded:
            await _end_record(
                ws,
                io,
                scope.records,
                history,
                effective_session,
                line_handle,
                # A judged line is recorded as its policies left it.
                sink if early is None else None,
            )
