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
import time
from collections.abc import Awaitable, Callable
from contextlib import nullcontext
from dataclasses import replace
from functools import partial
from typing import Any, Unpack

from mirage.cache.index.scope import command_scope
from mirage.concurrency.limiter import shallow
from mirage.context import (
    current_caller,
    is_program_invocation,
    redirect_paths_for,
    redirect_runner_for,
    reset_caller,
    set_current_evaluation,
    set_program_invocation,
    set_redirect_paths,
)
from mirage.context.session_context import (
    RedirectGuard,
    RedirectResult,
    RedirectRun,
    redirect_syntax_for,
    runs_in_place,
)
from mirage.execution.context import new_line_id
from mirage.execution.job import JobTable
from mirage.execution.line.handle import LineHandle
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.table import ProcessTable
from mirage.io import IOResult
from mirage.io.async_line_iterator import share
from mirage.io.errors import PipeClosed
from mirage.io.types import ByteSource
from mirage.policy import Claimant, HandOff, PolicyDenied
from mirage.shell.barrier import BarrierPolicy, apply_barrier
from mirage.shell.bytes import encode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import Channel, JobConsole
from mirage.shell.constants import (
    SIGPIPE,
    SIGPIPE_STATUS,
)
from mirage.shell.errors import ArithError, ExitSignal, ReadonlyVariableError
from mirage.shell.helpers import (
    command_redirects,
    get_case_items,
    get_case_word,
    get_cfor_parts,
    get_for_parts,
    get_function_body,
    get_function_name,
    get_function_source,
    get_if_branches,
    get_list_parts,
    get_negated_command,
    get_pipeline_stages,
    get_redirects,
    get_text,
    get_while_parts,
    may_substitute,
    read_row,
    with_own_redirects,
)
from mirage.shell.node_kind import (
    NodeKind,
    ScopeKind,
    node_kind,
    pipeline_transparent,
    scope_kind,
)
from mirage.shell.printer import case_head, loop_head
from mirage.shell.types import NodeType as NT
from mirage.shell.types import (
    PipelineStages,
    Redirect,
    RedirectKind,
    TSNodeLike,
)
from mirage.shell.voice import shell_voice
from mirage.shell.xtrace import trace_line
from mirage.types import PathSpec
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.background import (
    drained,
    in_place,
    report_jobs,
    report_reaped,
    start_shell,
    tell,
)
from mirage.workspace.executor.broken_pipe import broken_pipe
from mirage.workspace.executor.builtins import handle_test, handle_unset
from mirage.workspace.executor.builtins.alias import alias_mark, alias_view
from mirage.workspace.executor.builtins.exec import (
    install_exec_redirects,
    share_holds,
)
from mirage.workspace.executor.builtins.shared import (
    fail,
    is_valid_name,
    result,
)
from mirage.workspace.executor.command.types import ExecuteNodeOpts
from mirage.workspace.executor.control import (
    LoopSignal,
    Unwinding,
    execute_body,
    handle_case,
    handle_cfor,
    handle_for,
    handle_if,
    handle_line,
    handle_select,
    handle_while,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps, with_opts
from mirage.workspace.executor.pipes import (
    forked_statement,
    handle_connection,
    handle_pipe,
    handle_subshell,
)
from mirage.workspace.executor.redirect import handle_redirect
from mirage.workspace.executor.statement import (
    assignment_status,
    forks,
    ignoring_errexit,
    nested_shell,
    record_status,
    redirected_body,
)
from mirage.workspace.executor.traps import end_shell
from mirage.workspace.expand import (
    expand_and_classify,
    expand_node,
    expand_redirect,
)
from mirage.workspace.expand.globs import glob_options, resolve_globs
from mirage.workspace.expand.node import expand_arith
from mirage.workspace.expand.types import ExecuteFn
from mirage.workspace.frame import DryGate
from mirage.workspace.lookup import Consumer
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.admission import (
    admit_redirect,
    admit_test,
    is_bare_exec,
    loop_command_gate,
    loop_command_held,
)
from mirage.workspace.node.assignment import execute_assignment
from mirage.workspace.node.command_dispatch import execute_command
from mirage.workspace.node.declaration import (
    execute_declaration,
    unset_words,
)
from mirage.workspace.node.diagnostics import diagnostic_stderr
from mirage.workspace.node.occurrence import claimant_for, defined_at
from mirage.workspace.node.process_sub import ProcessSubScope
from mirage.workspace.node.program import execute_program
from mirage.workspace.node.test_expr import (
    expand_double_bracket,
)
from mirage.workspace.node.timing import timed_by, timing_report
from mirage.workspace.node.types import ExpandedWords
from mirage.workspace.session.budget import check_env, entry_bytes
from mirage.workspace.session.functions import FunctionSite, site_lines
from mirage.workspace.session.session import SessionState
from mirage.workspace.session.state import (
    bind_last_word,
    positional_params,
    session_arith,
)
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

STREAMING_KINDS = frozenset(
    {
        NodeKind.PROGRAM,
        NodeKind.COMPOUND,
        NodeKind.LIST,
        NodeKind.SUBSHELL,
        NodeKind.IF,
        NodeKind.FOR,
        NodeKind.CFOR,
        NodeKind.SELECT,
        NodeKind.WHILE,
        NodeKind.UNTIL,
        NodeKind.CASE,
        NodeKind.NEGATED,
    }
)


async def _recurse_reassociated(
    deps: ExecuteNodeDeps,
    recurse: Callable[..., Awaitable[RedirectResult]],
    redirects: list[Redirect],
    processes: ProcessTable | None,
    right: TSNodeLike,
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Recurse wrapper for a re-associated trailing redirect.

    Runs the list's right operand under the hoisted redirects, bound by
    the same rule in turn (``_run_redirected``), so a pipeline there
    hands them to its last command and a nested list to its own right
    operand; targets expand only at that point (after the left side
    ran, so cwd changes apply). Every other node recurses normally.

    Args:
        deps (ExecuteNodeDeps): what the redirected operand runs against.
        recurse (Callable): the plain execute_node recursion.
        redirects (list): parsed redirects hoisted off the list.
        processes (ProcessTable | None): where the stages run as
            managed processes.
        right (Any): the list's right operand.
        node (Any): node being executed by handle_connection.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (Any): input stream.
        call_stack (CallStack | None): shell call stack.
        sink (JobConsole | None): where this call's output goes as it
            arrives, None for the list's own sink.
    """
    if sink is not None:
        deps = with_opts(deps, {"sink": sink})
    if node.id != right.id:
        return await recurse(node, context, stdin, call_stack, sink=deps.sink)
    return await _run_redirected(
        deps,
        recurse,
        right,
        with_own_redirects(right, redirects),
        processes,
        context,
        stdin,
        call_stack,
    )


async def _no_command(
    given: ByteSource | None,
    sink: JobConsole | None,
    paths: tuple[PathSpec, ...],
) -> RedirectResult:
    """The empty command a redirect with no command name runs under.

    Args:
        given (ByteSource | None): its stdin.
        sink (JobConsole | None): where it would write.
        paths (tuple[PathSpec, ...]): the redirects' resolved paths.
    """
    return None, IOResult(), ExecutionNode(command="", exit_code=0)


async def _recurse_lifted(
    deps: ExecuteNodeDeps,
    recurse: Callable[..., Awaitable[RedirectResult]],
    stages: PipelineStages,
    processes: ProcessTable | None,
    right: TSNodeLike,
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Recurse wrapper for a list the parse pulled into a pipeline's first
    stage: the list's right operand, where the pipeline starts, runs the
    pipeline; every other node recurses normally.

    Args:
        deps (ExecuteNodeDeps): what the pipeline runs against.
        recurse (Callable): the plain execute_node recursion.
        stages (PipelineStages): the pipeline, its lead already taken.
        processes (ProcessTable | None): where the stages run as
            managed processes.
        right (Any): the list's right operand.
        node (Any): node being executed by handle_connection.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (Any): input stream.
        call_stack (CallStack | None): shell call stack.
        sink (JobConsole | None): where this call's output goes as it
            arrives, None to return it.
    """
    deps = with_opts(deps, {"sink": sink})
    if node is not right:
        return await recurse(node, context, stdin, call_stack, sink=deps.sink)
    return await _run_pipeline(
        deps,
        recurse,
        stages,
        context,
        stdin,
        call_stack,
        processes,
    )


async def _recurse_stage(
    deps: ExecuteNodeDeps,
    recurse: Callable[..., Awaitable[RedirectResult]],
    stages: PipelineStages,
    targets: list[Any],
    processes: ProcessTable | None,
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    *,
    sink: JobConsole | None = None,
    job_table: JobTable | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Recurse wrapper for one pipeline stage.

    A stage the parse hoisted redirects off runs under them, with the
    ``2>&1`` of a ``|&`` after it applied last, as bash applies it after
    the command's own redirections; a stage holding its own redirects
    gets that ``2>&1`` from ``_recurse_pipe_stderr``.

    Args:
        deps (ExecuteNodeDeps): what the stage runs against.
        recurse (Callable): the plain execute_node recursion.
        stages (PipelineStages): the pipeline being run.
        targets (list[Any]): the stages a ``|&`` follows.
        processes (ProcessTable | None): where the stages run as
            managed processes.
        node (Any): the stage handle_pipe asks for.
        context (EvaluationContext): the stage's session.
        stdin (Any): input stream.
        call_stack (CallStack | None): shell call stack.
        sink (JobConsole | None): the stage's pipe console.
        job_table (JobTable | None): the stage's own jobs, None for one
            the shell runs itself.
    """
    opts: ExecuteNodeOpts = {"sink": sink}
    if job_table is not None:
        opts["job_table"] = job_table
        recurse = partial(recurse, job_table=job_table)
    deps = with_opts(deps, opts)
    for command, hoisted in zip(stages.commands, stages.redirects):
        if command is not node or not hoisted:
            continue
        bound = list(hoisted)
        if any(target is node for target in targets):
            bound.append(
                Redirect(fd=2, target=1, kind=RedirectKind.STDERR_TO_STDOUT)
            )
        return await _run_redirected(
            deps,
            recurse,
            node,
            bound,
            processes,
            context,
            stdin,
            call_stack,
        )
    return await _recurse_pipe_stderr(
        deps,
        recurse,
        targets,
        node,
        context,
        stdin,
        call_stack,
        sink=deps.sink,
    )


async def _run_pipeline(
    deps: ExecuteNodeDeps,
    recurse: Callable[..., Awaitable[RedirectResult]],
    stages: PipelineStages,
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
    processes: ProcessTable | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a pipeline as bash reads it (``get_pipeline_stages``).

    A list the parse pulled into the first stage runs as the list it
    is, its right operand standing for the pipeline, so the pipeline
    runs only when the list's operator says it does and its status is
    the list's. A leading ``!`` negates the whole pipeline's status.

    Args:
        deps (ExecuteNodeDeps): what the pipeline runs against; its
            sink is where the output goes as it arrives.
        recurse (Callable): the plain execute_node recursion.
        stages (PipelineStages): the pipeline's stages.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (Any): input stream.
        call_stack (CallStack | None): shell call stack.
        processes (ProcessTable | None): where the stages run as
            managed processes.
    """
    execute_fn = deps.execute_fn
    session = context.session
    if stages.lead is not None:
        left, op, right = stages.lead
        wrapped = partial(
            _recurse_lifted,
            deps,
            recurse,
            replace(stages, lead=None),
            processes,
            right,
        )
        return await handle_connection(
            wrapped,
            left,
            op,
            right,
            context,
            stdin,
            call_stack,
            execute_fn,
            deps.sink,
        )
    commands = list(stages.commands)
    stderr_flags = list(stages.stderr_flags)
    targets = [
        command
        for i, command in enumerate(commands)
        if i < len(stderr_flags) and stderr_flags[i]
    ]
    pipe_recurse = partial(
        _recurse_stage,
        deps,
        recurse,
        stages,
        targets,
        processes,
    )
    with ignoring_errexit(session) if stages.negated else nullcontext():
        stdout, io, exec_node = await handle_pipe(
            pipe_recurse,
            commands,
            stderr_flags,
            context,
            deps.dispatch,
            stdin,
            call_stack,
            deps.job_table,
            execute_fn,
            deps.registry.io.buffer_bytes,
            deps.sink,
        )
    if stages.negated:
        io = IOResult(
            exit_code=0 if io.exit_code != 0 else 1,
            stderr=io.stderr,
            decision=io.decision,
        )
        exec_node.exit_code = io.exit_code
        session.errexit_immune = True
    return stdout, io, exec_node


async def _recurse_pipe_stderr(
    deps: ExecuteNodeDeps,
    recurse: Callable[..., Awaitable[RedirectResult]],
    targets: list[Any],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    *,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    deps = with_opts(deps, {"sink": sink})
    if node not in targets or node_kind(node) != NodeKind.REDIRECT:
        return await recurse(node, context, stdin, call_stack, sink=deps.sink)
    command, redirects = get_redirects(node)
    redirects.append(
        Redirect(fd=2, target=1, kind=RedirectKind.STDERR_TO_STDOUT)
    )
    return await _run_redirected(
        deps,
        recurse,
        command,
        redirects,
        None,
        context,
        stdin,
        call_stack,
    )


async def _negated(
    stdout: ByteSource | None,
    io: IOResult,
    exec_node: ExecutionNode,
    context: EvaluationContext,
    inner: Any,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """What ``!`` makes of the statement it wraps once that has run.

    Args:
        stdout (Any): the wrapped statement's stdout.
        io (IOResult): its result, the status still its own.
        exec_node (ExecutionNode): its record.
        context (EvaluationContext): the evaluation's session and frame.
        inner (Any): the wrapped statement's node.
    """
    session = context.session
    # Lazy exit codes (grep's) must be final before
    # inverting, or `! grep miss f` negates the provisional 0.
    stdout = await apply_barrier(stdout, io, BarrierPolicy.VALUE)
    # bash reports the negated pipeline's own statuses in PIPESTATUS
    # (`! false` leaves `1`), so what `!` wraps is closed as a statement
    # of its own before `$?` inverts.
    record_status(
        session, io.exit_code, transparent=pipeline_transparent(inner)
    )
    io = IOResult(
        exit_code=0 if io.exit_code != 0 else 1,
        stderr=io.stderr,
        decision=io.decision,
    )
    exec_node.exit_code = io.exit_code
    session.errexit_immune = True
    return stdout, io, exec_node


async def _run_redirected(
    deps: ExecuteNodeDeps,
    recurse: Callable[..., Awaitable[RedirectResult]],
    command: TSNodeLike | None,
    redirects: list[Redirect],
    processes: ProcessTable | None,
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a redirected statement: the command under its redirects.

    The parse hoists a trailing redirect over whatever precedes it, so
    the redirects are bound where bash binds them first: past a list to
    its right operand, past a pipeline to its last stage, and inside a
    ``!`` to the command it negates, recursively, until they reach the
    command they follow.

    Args:
        deps (ExecuteNodeDeps): what the statement runs against; its
            sink is where the redirect writes what it routes as it goes,
            None to return it.
        recurse (Callable): the plain execute_node recursion.
        command (Any): the redirected command node, None for a bare
            redirect.
        redirects (list[Redirect]): the statement's parsed redirects.
        processes (ProcessTable | None): where the stages run as
            managed processes.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (Any): input stream.
        call_stack (CallStack | None): shell call stack.
    """
    dispatch = deps.dispatch
    sink = deps.sink
    execute_fn = deps.execute_fn
    registry = deps.registry
    namespace = deps.namespace
    session = context.session
    if command is not None and command.type == NT.REDIRECTED_STATEMENT:
        inner, own = get_redirects(command)
        return await _run_redirected(
            deps,
            recurse,
            inner,
            [*own, *redirects],
            processes,
            context,
            stdin,
            call_stack,
        )
    if command is not None and command.type == NT.FUNCTION_DEFINITION:
        # The redirects belong to the function, applied at each call
        # (get_function_body), not to the definition.
        return await recurse(command, context, stdin, call_stack)
    if command is not None and command.type == NT.LIST:
        # the parser hoists a trailing redirect over the whole
        # &&/|| list; bash binds it to the last command:
        #   redirected(list(L, op, R), r) == list(L, op, redirected(R, r))
        # Re-associate and defer target expansion until R runs, so
        # `cd /x && echo hi > f` writes under /x. R is bound by this
        # same rule, so `a && b | c < f` reaches `c`, not the pipeline.
        # Compound and subshell bodies keep the whole-body redirect
        # (bash group semantics).
        left, op, right = get_list_parts(command)
        wrapped = partial(
            _recurse_reassociated,
            deps,
            recurse,
            redirects,
            processes,
            right,
        )
        return await handle_connection(
            wrapped,
            left,
            op,
            right,
            context,
            stdin,
            call_stack,
            execute_fn,
            deps.sink,
        )
    if command is not None and command.type == NT.PIPELINE:
        return await _run_pipeline(
            deps,
            recurse,
            get_pipeline_stages(command, redirects),
            context,
            stdin,
            call_stack,
            processes,
        )
    if command is not None and command.type == NT.NEGATED_COMMAND:
        # `! cmd < f` parses as redirected(negated(cmd), < f), but the
        # redirect is the command's: bash negates what `cmd < f` returns,
        # a redirect that failed to open included.
        inner = get_negated_command(command)
        with ignoring_errexit(session):
            stdout, io, exec_node = await _run_redirected(
                deps,
                recurse,
                inner,
                redirects
                if inner is None
                else with_own_redirects(inner, redirects),
                processes,
                context,
                stdin,
                call_stack,
            )
        return await _negated(
            stdout, io, exec_node, context, command if inner is None else inner
        )
    forked = forks(command, context.session)
    expand = partial(
        expand_redirect,
        context=context,
        execute_fn=execute_fn,
        registry=registry,
        call_stack=call_stack,
        forked=forked,
        links=namespace.session_links(context.session),
    )
    # The targets and a simple command's words expand before the redirects.
    if stdin is not None and (
        any(
            isinstance(r.target, str) and may_substitute(r.target)
            for r in redirects
        )
        or (command is not None and may_substitute(get_text(command)))
    ):
        stdin = share(stdin)
    context.frame.fd0 = stdin
    if is_bare_exec(command):
        if any(
            r.kind == RedirectKind.READWRITE
            and r.target_node is not None
            and _names_process_sub(r.target_node)
            for r in redirects
        ):
            # bash opens the pipe both ways, so its reader waits on itself
            # for an end that never comes (`exec 3<> <(cmd)`).
            err = encode_text(
                f"{shell_voice()}exec: a process substitution opened for "
                "reading and writing: not supported\n"
            )
            return (
                None,
                IOResult(exit_code=2, stderr=err),
                ExecutionNode(command="exec", exit_code=2, stderr=err),
            )
        return await install_exec_redirects(
            dispatch,
            session,
            redirects,
            stdin,
            expand=expand,
            guard=_redirect_gate(context, registry, namespace),
            follow=namespace.session_links(context.session).follow,
        )
    # A heredoc's operator line reads the routed stdout, so then it is
    # returned rather than written. A simple command expands its words
    # before its redirects apply, so what that printed (a substitution's
    # stderr) goes around them; a compound body expands inside them.
    simple = command is not None and command.type in (
        NT.COMMAND,
        NT.DECLARATION_COMMAND,
        NT.VARIABLE_ASSIGNMENT,
        NT.VARIABLE_ASSIGNMENTS,
    )
    outer = context.frame.diagnostics
    if simple:
        context.frame.diagnostics = []
    try:
        if command is not None and command.type == NT.COMMAND:

            async def under_redirects(
                run: RedirectRun,
                guard: RedirectGuard | None,
                name: str,
                args: tuple[str, ...],
            ) -> RedirectResult:
                async def prepared(
                    node: TSNodeLike,
                    current: EvaluationContext,
                    given: ByteSource | None,
                    stack: CallStack | None,
                    *,
                    sink: JobConsole | None = None,
                ) -> RedirectResult:
                    return await run(
                        given, sink, redirect_paths_for(command.id)
                    )

                # What the head ran as decides whether bash forks:
                # `$cmd` naming a builtin is the shell's own.
                ran_forked = forks(command, context.session, (name, *args))
                return await handle_redirect(
                    prepared,
                    dispatch,
                    command,
                    redirects,
                    context,
                    stdin,
                    call_stack,
                    sink=sink,
                    expand=partial(expand, forked=ran_forked),
                    guard=guard,
                    name=name,
                    args=args,
                    forked=ran_forked,
                    follow=namespace.session_links(context.session).follow,
                )

            token = set_redirect_paths(
                command.id, (), under_redirects, tuple(redirects)
            )
            try:
                stdout, io, exec_node = await recurse(
                    command,
                    context,
                    stdin,
                    call_stack,
                    sink=sink,
                    own_diagnostics=False,
                )
            finally:
                reset_caller(token)
        else:
            stdout, io, exec_node = await handle_redirect(
                partial(recurse, own_diagnostics=False) if simple else recurse,
                dispatch,
                command,
                redirects,
                context,
                stdin,
                call_stack,
                sink=sink,
                expand=expand,
                gate=_redirect_gate(context, registry, namespace),
                forked=forked,
                follow=namespace.session_links(context.session).follow,
            )
        if simple and command is not None and context.frame.diagnostics:
            err = diagnostic_stderr(command, context)
            io.stderr = err + await io.materialize_stderr()
            exec_node.stderr = err + (exec_node.stderr or b"")
    except ExitSignal as exc:
        if simple and command is not None:
            exc.stderr = diagnostic_stderr(command, context) + exc.stderr
        raise
    finally:
        context.frame.diagnostics = outer
    return stdout, io, exec_node


def _redirect_gate(
    context: EvaluationContext, registry: MountRegistry, namespace: Namespace
) -> RedirectGuard:
    """The gate of a redirect no command owns (a compound's, a bare
    one, ``exec``'s): the session's trees judge each target before it
    opens (``admit_redirect``), and a refusal replaces the statement's
    run as a failed open does. The opener passes every target so far;
    only the last is new, and one already judged is not asked again.
    Each target is judged at the redirect that opens it, so two opens
    on one line each need a nod of their own.

    Args:
        context (EvaluationContext): the evaluation's session.
        registry (MountRegistry): registry holding the decisions.
        namespace (Namespace): the link table.
    """

    async def gate(
        paths: tuple[PathSpec, ...],
        given: ByteSource | None,
        opening: Redirect | None,
    ) -> RedirectResult | None:
        refused = await admit_redirect(
            paths[-1:],
            context.session,
            registry,
            namespace,
            None if opening is None else opening.target_node,
        )
        if refused is None:
            return None
        io = IOResult(
            exit_code=refused.exit_code,
            stderr=refused.stderr,
            decision=refused.decision,
        )
        node = ExecutionNode(
            command="redirect",
            exit_code=refused.exit_code,
            stderr=refused.stderr,
            refused=True,
        )
        node.unopened = True
        return None, io, node

    return gate


async def execute_node(
    deps: ExecuteNodeDeps,
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    **opts: Unpack[ExecuteNodeOpts],
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run one node of the tree, with the caller's overrides layered on.

    Args:
        deps (ExecuteNodeDeps): what the walk runs against.
        node (TSNodeLike): parsed node to execute.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        call_stack (CallStack | None): shell call stack.
        **opts (ExecuteNodeOpts): the caller's overrides (``with_opts``).
    """
    session = context.session
    deps = with_opts(deps, opts)
    line_handle = deps.line_handle
    if line_handle is None:
        line_handle = LineHandle(
            new_line_id(deps.registry.ids), session.session_id, get_text(node)
        )
        deps = replace(deps, line_handle=line_handle)
    # The node is the whole of a child shell (a background job), which
    # runs its EXIT action when the node ends, its evaluator bound the
    # way `_execute_node_body` binds it for the node's own lines.
    if opts.get("ends_shell", False):
        if node.type == NT.REDIRECTED_STATEMENT:
            whole = get_redirects(node)[0]
            context.frame.ending = None if whole is None else whole.id
        run = partial(execute_node, deps, node, context, stdin, call_stack)
        return await end_shell(
            deps.execute_fn,
            session,
            stdin,
            call_stack,
            run()
            if deps.sink is None
            else forked_statement(
                lambda console: run(sink=console),
                session,
                deps.dispatch,
                deps.sink,
            ),
        )
    await line_handle.checkpoint(deps.cancel)
    job_table = deps.job_table
    sink = deps.sink
    # A construct's statements and a word's substitutions share one input.
    if stdin is not None and (
        node_kind(node) in STREAMING_KINDS or may_substitute(get_text(node))
    ):
        stdin = share(stdin)
    run = partial(_execute_node_body, deps, node, context, stdin, call_stack)
    # The node's own `<(...)` files go when it ends, so a command still
    # reading one is read out first.
    process_subs = ProcessSubScope(
        context, deps.registry, job_table, deps.dispatch, sink
    )
    previous = context.frame.process_sub
    context.frame.process_sub = process_subs.open
    writers = context.frame.writers
    context.frame.writers = [w for w in writers if w[0] is not None]
    fd0 = context.frame.fd0
    # A redirect's own command keeps what `_run_redirected` set.
    if opts.get("own_diagnostics", True):
        context.frame.fd0 = stdin
    try:
        # What expanding the node printed (a substitution's stderr) goes
        # out with the node's own stderr, unless its caller collects it: a
        # simple command's words expand before its redirects apply.
        if not opts.get("own_diagnostics", True):
            stdout, io, exec_node = await shallow(run(own_diagnostics=False))
        else:
            outer = context.frame.diagnostics
            outer_reports = context.frame.reports
            outer_errors, outer_spoken = (
                context.frame.errors,
                context.frame.spoken,
            )
            context.frame.diagnostics = []
            context.frame.reports = []
            context.frame.errors = None if sink is None else (node, sink)
            context.frame.spoken = []
            try:
                stdout, io, exec_node = await shallow(run())
                if context.frame.diagnostics:
                    err = diagnostic_stderr(node, context)
                    if sink is None:
                        io.stderr = err + await io.materialize_stderr()
                    else:
                        await sink.emit(Channel.STDERR, err)
                    context.frame.spoken.append(err)
                if context.frame.spoken:
                    err = b"".join(context.frame.spoken)
                    exec_node.stderr = err + (exec_node.stderr or b"")
                # A child it reaped is told of after its stderr, with the
                # jobs a signal ended meanwhile, as bash tells once it
                # reaped one.
                if context.frame.reports and redirected_body(node):
                    outer_reports.extend(context.frame.reports)
                elif context.frame.reports:
                    report = b"".join(context.frame.reports) + report_jobs(
                        context, job_table
                    )
                    if report:
                        await tell(report, io, exec_node, sink)
            except ExitSignal as exc:
                exc.stderr = diagnostic_stderr(node, context) + exc.stderr
                raise
            finally:
                context.frame.diagnostics = outer
                context.frame.reports = outer_reports
                context.frame.errors = outer_errors
                context.frame.spoken = outer_spoken
        return process_subs.own(stdout), io, exec_node
    except Unwinding:
        # `exit`, `return` or `break` ends the node as its last command
        # did: output consumers finish, rather than being cut off.
        await process_subs.close()
        raise
    except BaseException:
        await process_subs.close(True)
        raise
    finally:
        context.frame.process_sub = previous
        context.frame.writers = writers
        context.frame.fd0 = fd0


def _names_process_sub(word: TSNodeLike) -> bool:
    """Whether a redirect target names a process substitution of its own,
    alone or in a longer word; one inside a command substitution is done
    with before the target is spelled (`exec >"$(cat <(echo f))"`).

    Args:
        word (TSNodeLike): the redirect's target word.
    """
    if word.type == NT.PROCESS_SUBSTITUTION:
        return True
    if scope_kind(word) == ScopeKind.SUBSTITUTION:
        return False
    return any(_names_process_sub(child) for child in word.children)


async def _run_timed(
    stream: Callable[..., Awaitable[RedirectResult]],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    cs: CallStack,
    sink: JobConsole | None = None,
) -> RedirectResult:
    """Run a ``time`` pipeline and report how long it took.

    With a sink the pipeline writes there as it runs, and the report
    follows what it wrote before the next statement runs.

    Args:
        stream (Callable[..., Awaitable[RedirectResult]]): runs the timed pipeline.
        node (TSNodeLike): the timed node.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        cs (CallStack): shell call stack.
        sink (JobConsole | None): where the statement writes; None
            returns the report on the result.
    """
    session = context.session
    started = time.monotonic()
    portable = timed_by(node)

    def report(portable: bool) -> bytes:
        return timing_report(
            time.monotonic() - started,
            portable,
            session.env.get("TIMEFORMAT"),
        )

    body = node.named_children
    try:
        if body:
            stdout, io, exec_node = await stream(body[0], context, stdin, cs)
            stdout = await apply_barrier(stdout, io, BarrierPolicy.VALUE)
        else:
            stdout, io = None, IOResult()
            exec_node = ExecutionNode(command="", exit_code=0)
    except (ExitSignal, LoopSignal) as sig:
        # bash reports the time of a pipeline that `exit`, `break`,
        # `continue` or an error discarding the line leaves, though
        # not of one `return` leaves.
        if portable is not None:
            if isinstance(sig, ExitSignal):
                sig.stderr += report(portable)
            else:
                sig.io.stderr = (await sig.io.materialize_stderr()) + report(
                    portable
                )
        raise
    if portable is not None:
        io.stderr = (await io.materialize_stderr()) + report(portable)
    if sink is not None:
        return await drained(sink, stdout, io, exec_node)
    return stdout, io, exec_node


async def _assign_then_open(
    recurse: Callable[..., Awaitable[RedirectResult]],
    redirected: Callable[..., Awaitable[RedirectResult]],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    cs: CallStack,
) -> RedirectResult:
    """Run a command of assignments and redirects with no command name.

    Args:
        recurse (Callable[..., Awaitable[RedirectResult]]): runs an assignment.
        redirected (Callable): opens the redirects with no command.
        node (TSNodeLike): the command node.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        cs (CallStack): shell call stack.
    """
    session = context.session
    # Assignments with redirects among them and no command name
    # (`a=1 > f b=$a`): bash assigns in order, as an assignment
    # statement does, then opens the redirects with no command; one
    # that fails fails the line, the assignments standing, and else the
    # status is the last substitution's, a redirect's included.
    sub_seq = context.frame.cmdsub_seq
    merged_io = IOResult()
    for assignment in node.named_children:
        if assignment.type == NT.VARIABLE_ASSIGNMENT:
            _, io, _ = await recurse(
                assignment, context, stdin, cs, own_diagnostics=False
            )
            merged_io = await merged_io.merge(io)
    runner = redirect_runner_for(node.id)
    if runner is None:
        _, opened, _ = await redirected(None, command_redirects(node), None)
    else:
        _, opened, _ = await runner(_no_command, None, "", ())
    merged_io = await merged_io.merge(opened)
    merged_io.exit_code = opened.exit_code or assignment_status(
        context.frame, sub_seq
    )
    bind_last_word(session, ())
    return (
        None,
        merged_io,
        ExecutionNode(command=get_text(node), exit_code=merged_io.exit_code),
    )


async def _fork_subshell(
    deps: ExecuteNodeDeps,
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    cs: CallStack,
) -> RedirectResult:
    """Run a subshell, its own shell, as bash forks one.

    The statements of the body run on the line's handle, as part of
    the line. The lines it evaluates (``eval``, ``source``, ``$( )``, its
    EXIT action) see the subshell's job list, as bash's do.

    Args:
        deps (ExecuteNodeDeps): what the subshell node runs against.
        node (TSNodeLike): the subshell node.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        cs (CallStack): shell call stack.
    """
    session = context.session
    # A subshell is its own shell: background jobs started inside
    # live in a private job table (`$!`/`wait`/`kill` in the body
    # see them; the parent's table never does), mirroring bash's
    # forked process.
    sub_table = deps.job_table.child()
    sub_deps = with_opts(deps, {"job_table": sub_table})
    sub_recurse = partial(execute_node, replace(sub_deps, sink=None))
    child = child_context(context, stdin=stdin)
    as_program = is_program_invocation(session)
    results: list[tuple[ByteSource | None, IOResult, ExecutionNode]] = []

    async def run_subshell() -> int:
        token = set_current_evaluation(child)
        program_token = (
            set_program_invocation(child.session) if as_program else None
        )
        try:
            result = await handle_subshell(
                sub_deps,
                sub_recurse,
                list(node.children),
                child,
                stdin,
                cs,
            )
            results.append(result)
            return result[1].exit_code
        finally:
            reset_caller(token)
            if program_token is not None:
                reset_caller(program_token)
            await child.session.close_inputs()

    # A body that is one nested shell (`( sh -c ... )`) is the
    # subshell itself, as bash execs it there.
    statements = [c for c in node.named_children if c.type != NT.COMMENT]
    execs = len(statements) == 1 and nested_shell(statements[0], session)

    def forked(process: ProcessHandle) -> None:
        child.session.process_id = process.record.pid
        child.frame.shell = None if execs else process

    if session.holds and in_place(node, session):
        share_holds(session, child.session)
    owner = current_caller().process
    if context.frame.shell is None and owner is not None:
        # The whole of what its runner runs (`( sleep 3; echo x ) &`)
        # is the runner itself, as bash forks a job's subshell once:
        # it keeps the INT its job ignores, and the captures it holds.
        share_holds(session, child.session)
        forked(owner)
        await run_subshell()
        return results[0]
    process = start_shell(
        sub_table.processes,
        session,
        get_text(node),
        run_subshell,
        session.process_id,
        forked,
    )
    code = await process.reap(owner)
    report_reaped(context, [(process, code, node)])
    if results:
        return results[0]
    return result(get_text(node), exit_code=code)


async def _run_arith(
    node: TSNodeLike,
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    cs: CallStack,
) -> RedirectResult:
    """Run a ``((...))`` command.

    Args:
        node (TSNodeLike): the arithmetic node.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (ExecuteFn): recursive execute (for substitutions).
        cs (CallStack): shell call stack.
    """
    session = context.session
    text = get_text(node)
    expr = await expand_arith(node, context, execute_fn, cs)
    if session.shell_options.get("xtrace"):
        context.frame.diagnostics.append(trace_line(f"(( {expr} ))"))
    try:
        value = await session_arith(session, expr, cs)
    except PolicyDenied as exc:
        return fail(text, f"{shell_voice()}{exc.strerror}\n")
    except (ArithError, ReadonlyVariableError) as exc:
        if exc.in_subscript:
            raise exc.signal() from exc
        voice = "((: " if isinstance(exc, ArithError) else ""
        return fail(text, f"{shell_voice()}{voice}{exc}\n")
    return result(text, exit_code=0 if value != 0 else 1)


async def _loop_command_admitted(
    deps: ExecuteNodeDeps,
    context: EvaluationContext,
    claimants: dict[tuple[int, int], Claimant | None],
    name: str,
    words: list[str],
    node: TSNodeLike | None,
    consumer: Consumer,
) -> tuple[bool, bool]:
    """Whether a command a construct runs on the shell itself may run
    there, as the line's placement reads it: the gate answers nothing
    about it, or no policy watches it at all, which the second answer
    says. One the gate answers goes to the host with that answer, which
    its own gate reads rather than asking again; one of a function body
    the construct runs goes to the host whenever a policy watches it.

    Args:
        deps (ExecuteNodeDeps): what the construct runs against.
        context (EvaluationContext): the evaluation's session and frame.
        claimants (dict[tuple[int, int], Claimant | None]): each
            command's claimant by its statement's span, found once for
            the construct.
        name (str): the command's name.
        words (list[str]): its words, expanded.
        node (TSNodeLike | None): its statement, None for one of a
            function body.
        consumer (Consumer): what the name must resolve to: the shell's
            own builtin, or a function the construct calls.
    """
    session = context.session
    registry = deps.registry
    if await loop_command_held(
        name, session, registry, context.frame.routing, consumer
    ):
        return False, True
    if not await registry.policies.watches_command(name, session.session_id):
        return True, False
    if node is None:
        return False, True
    span = (node.start_byte, node.end_byte)
    if span in claimants:
        claimant = claimants[span]
    else:
        claimant = claimants[span] = claimant_for(node, deps.handed)
    answer = await loop_command_gate(
        name, words, session, registry, deps.namespace, claimant
    )
    _, asked, answers = answer
    if asked is None and not answers:
        return True, True
    context.frame.dry_gate = DryGate((name, *words), claimant, answer)
    return False, True


async def _walk_line(
    deps: ExecuteNodeDeps,
    context: EvaluationContext,
    call_stack: CallStack,
    statements: list[TSNodeLike],
    stdin: ByteSource | None,
    sink: JobConsole,
) -> tuple[ByteSource | None, IOResult, ExecutionNode, int | None]:
    """Run a line's statements on the session's shell (``handle_line``),
    writing where the line's loop gives.

    Args:
        deps (ExecuteNodeDeps): what the line runs against.
        context (EvaluationContext): the evaluation's session and frame.
        call_stack (CallStack): shell call stack.
        statements (list[TSNodeLike]): the line's statements.
        stdin (ByteSource | None): what they read.
        sink (JobConsole): where they write.
    """
    deps = with_opts(deps, {"sink": sink})
    run_body = partial(
        execute_body,
        deps,
        partial(execute_node, deps),
        context=context,
        stdin=stdin,
        call_stack=call_stack,
    )
    return await handle_line(
        run_body,
        statements,
        context,
        deps.execute_fn,
        call_stack,
        partial(_loop_command_admitted, deps, context, {}),
        stdin,
    )


async def _run_for(
    deps: ExecuteNodeDeps,
    kind: NodeKind,
    node: TSNodeLike,
    run_body: Callable[..., Awaitable[RedirectResult]],
    context: EvaluationContext,
    stdin: ByteSource | None,
    cs: CallStack,
) -> RedirectResult:
    """Run a ``for`` or ``select`` over its expanded words.

    Args:
        deps (ExecuteNodeDeps): what the loop node runs against; its
            sink is where ``select`` writes its menu.
        kind (NodeKind): which of the two the node is.
        node (TSNodeLike): the loop node.
        run_body (Callable): runs the loop's statements.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        cs (CallStack): shell call stack.
    """
    session = context.session
    execute_fn = deps.execute_fn
    registry = deps.registry
    var, values, body = get_for_parts(node)
    if not is_valid_name(var):
        return fail(
            kind.value, f"{shell_voice()}`{var}': not a valid identifier\n"
        )
    if values is None:
        classified: list[str | PathSpec] = list(positional_params(session, cs))
    else:
        async with command_scope():
            classified = await expand_and_classify(
                values,
                context,
                execute_fn,
                registry,
                session.cwd,
                cs,
            )
            # The loop word list is consumed by the shell
            # (WordPolicy.SHELL): globs resolve to matches before
            # iteration starts.
            classified = await resolve_globs(
                classified,
                registry,
                noglob=bool(session.shell_options.get("noglob")),
                links=deps.namespace.session_links(session),
                options=glob_options(session),
            )
    head = loop_head(node)
    with cs.loop():
        if kind == NodeKind.SELECT:
            return await handle_select(
                run_body,
                var,
                classified,
                head,
                body,
                context,
                stdin,
                sink=deps.sink,
            )
        return await handle_for(
            run_body,
            var,
            classified,
            head,
            body,
            context,
            execute_fn,
            cs,
            admit_command=partial(_loop_command_admitted, deps, context, {}),
            stdin=stdin,
        )


def _define_function(
    node: TSNodeLike, session: SessionState, handed: HandOff | None
) -> RedirectResult:
    """Store a function definition on the session.

    Args:
        node (TSNodeLike): the definition node.
        session (SessionState): the session it is defined in.
        handed (HandOff | None): the hand-off the definition runs on.
    """
    name = get_function_name(node)
    if name in session.readonly_functions:
        # `readonly -f f` froze the body: either definition syntax
        # refuses with `f: readonly function`, exit 1, and the old
        # body stays, pinned on 5.2.37.
        return fail(
            f"function {name}",
            f"{shell_voice()}{name}: readonly function\n",
        )
    source = get_function_source(node)
    held = session.functions.get(name)
    check_env(
        session,
        0 if held is None else entry_bytes(name, held),
        entry_bytes(name, source),
    )
    session.functions[name] = source
    row = session.line_number - 1
    session._function_sites[name] = FunctionSite(
        source,
        alias_mark(session, node.start_point[0]),
        defined_at(node, handed),
        alias_view(session, node, alias_mark(session, read_row(node))),
        session._parse_name or "environment",
        row,
        None
        if session._line_rows is None
        else site_lines(
            session._line_rows,
            row - session._line_row,
            get_function_body(node),
        ),
    )
    return result(f"function {name}")


async def _assign_all(
    recurse: Callable[..., Awaitable[RedirectResult]],
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None,
    cs: CallStack,
) -> RedirectResult:
    """Run an assignment statement's assignments in order.

    Args:
        recurse (Callable[..., Awaitable[RedirectResult]]): runs an assignment.
        node (TSNodeLike): the statement.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        cs (CallStack): shell call stack.
    """
    sub_seq = context.frame.cmdsub_seq
    merged_io = IOResult()
    for assignment in node.named_children:
        if assignment.type != NT.VARIABLE_ASSIGNMENT:
            continue
        _, io, _ = await recurse(
            assignment, context, stdin, cs, own_diagnostics=False
        )
        merged_io = await merged_io.merge(io)
    # The statement's status follows the last command substitution
    # performed across ALL its assignments, not the last child's.
    code = assignment_status(context.frame, sub_seq)
    merged_io.exit_code = code
    return (
        None,
        merged_io,
        ExecutionNode(command=get_text(node), exit_code=code),
    )


async def _execute_node_body(
    deps: ExecuteNodeDeps,
    node: TSNodeLike,
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    own_diagnostics: bool = True,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Walk the parsed tree and dispatch each node.

    ``set -n`` stops every node at any depth, as GNU answers ``if true;
    then set -n; echo BAD; fi`` with nothing; the program loop's own stop
    is what silences ``set -v`` for the lines it never reads.

    The node's ``cancel`` is bound into ``execute_fn`` with ``handed``,
    so a ``$(...)`` in a background job never dies of the caller's
    abort. Its ``handed`` is carried to every command's gate so it runs
    on the grants claimed for this line and never another's, and bound
    into ``execute_fn`` so every line the subtree evaluates stands under
    it too, a line a background job evaluates after the typed line ended
    included. A ``sink`` makes the node write its output as it is
    produced and return no stdout; with none it returns stdout as a
    value, which is what capture sites (command substitution, pipe
    stages, redirects) rely on.

    Args:
        deps (ExecuteNodeDeps): what the node runs against.
        node (TSNodeLike): parsed node to execute.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        call_stack (CallStack | None): shell call stack.
        own_diagnostics (bool): whether a node drained into the sink
            flushes its own diagnostics; a redirect's simple command
            leaves them for the redirect to put outside it.
    """
    dispatch = deps.dispatch
    registry = deps.registry
    namespace = deps.namespace
    job_table = deps.job_table
    cancel = deps.cancel
    handed = deps.handed
    sink = deps.sink
    session = context.session
    if session.shell_options.get("noexec"):
        return None, IOResult(), ExecutionNode(command="", exit_code=0)
    cs = (
        call_stack
        if call_stack is not None
        else CallStack(session.shell_nesting)
    )
    session.errexit_immune = False
    if node.type != NT.PROGRAM:
        # The command whose line bash numbers diagnostics and `$LINENO` by.
        session._line_node = node
    execute_fn = deps.execute_fn
    recurse = (
        partial(execute_node, deps)
        if sink is None
        else partial(execute_node, deps, sink=None)
    )

    kind = node_kind(node)
    scope = scope_kind(node, kind)

    # A sink turns this walk from "return your output" into "write your
    # output". Sequencing constructs pass it to their children so each
    # statement lands as it finishes, and so do a command (a function
    # body, a nested shell), a pipeline (its last stage), a timed one
    # (whose report follows what it wrote) and a redirect (what it
    # routes), draining whatever they return after; everything else runs
    # unchanged and has its result drained here. Only these kinds
    # inherit a sink, so capture sites keep receiving their output as a
    # value.
    if (
        sink is not None
        and kind not in STREAMING_KINDS
        and kind
        not in (
            NodeKind.COMMAND,
            NodeKind.PIPELINE,
            NodeKind.TIMED,
            NodeKind.REDIRECT,
            NodeKind.VAR_ASSIGN,
            NodeKind.VAR_ASSIGNS,
        )
    ):
        return await drained(
            sink,
            *await recurse(
                node, context, stdin, cs, own_diagnostics=own_diagnostics
            ),
        )

    stream = partial(execute_node, deps) if sink is not None else recurse

    def redirected(
        command: TSNodeLike | None,
        redirects: list[Redirect],
        to: JobConsole | None,
    ) -> Awaitable[RedirectResult]:
        return _run_redirected(
            with_opts(deps, {"sink": to}),
            recurse,
            command,
            redirects,
            job_table.processes,
            context,
            stdin,
            cs,
        )

    if kind == NodeKind.TIMED:
        return await _run_timed(stream, node, context, stdin, cs, sink)

    if kind == NodeKind.COMMENT:
        return None, IOResult(), ExecutionNode(command="", exit_code=0)

    if kind == NodeKind.PROGRAM:
        pending = redirect_syntax_for(node.id)
        program_recurse = recurse
        if pending:
            statements = [
                child
                for child in node.named_children
                if child.type != NT.COMMENT
            ]
            if not statements:
                return await redirected(None, list(pending), sink)
            program_recurse = partial(
                _recurse_reassociated,
                deps,
                recurse,
                list(pending),
                job_table.processes,
                statements[-1],
            )
        # A root run in a caller's frame is the caller's own line (eval,
        # an alias); one given none is a shell of its own.
        return await execute_program(
            deps,
            program_recurse,
            node,
            context,
            stdin,
            cs,
            inline=call_stack is not None,
            walk=None if pending else partial(_walk_line, deps, context, cs),
        )

    if kind == NodeKind.COMMAND and not any(
        child.type == NT.COMMAND_NAME for child in node.children
    ):
        ran = await _assign_then_open(
            recurse, redirected, node, context, stdin, cs
        )
        return ran if sink is None else await drained(sink, *ran)

    own = (
        command_redirects(node)
        if kind == NodeKind.COMMAND and redirect_runner_for(node.id) is None
        else []
    )
    if own:
        ran = await redirected(node, own, sink)
        return ran if sink is None else await drained(sink, *ran)

    if kind == NodeKind.COMMAND:
        expanded = ExpandedWords()
        made: ExecutionNode | None = None
        try:
            async with command_scope():
                ran = await execute_command(
                    deps,
                    recurse,
                    node,
                    context,
                    stdin,
                    cs,
                    expanded=expanded,
                )
            made = ran[2]
            return ran if sink is None else await drained(sink, *ran)
        except PipeClosed:
            # SIGPIPE ends a program alone; a builtin or a function writes
            # as the shell, which dies. When the shell ignores PIPE the
            # write fails instead: a builtin says so as the shell and ends
            # with 1, a program in its own words with its own status
            # (`broken_pipe`), and the shell goes on. What the head
            # expanded to decides (`$cmd` naming printf is the shell's); a
            # command that never expanded (an alias) leaves it to its
            # caller.
            if expanded.words is None:
                raise
            said = b"" if made is None else made.stderr
            program = forks(node, session, expanded.words)
            broken = broken_pipe(expanded.words, session, program)
            if broken is None:
                if not program:
                    raise
                # The signal ends the process the program runs as, when
                # it is the shell's own (``xargs``'s child, ``exec``) or
                # one a runtime took for it (``ProcessHandle.take``).
                runner = current_caller().process
                if runner is not None and (
                    runner.record.program
                    or runs_in_place(runner, session, node)
                ):
                    runner.program_signaled(SIGPIPE)
                return (
                    None,
                    IOResult(exit_code=SIGPIPE_STATUS),
                    ExecutionNode(
                        command=get_text(node),
                        exit_code=SIGPIPE_STATUS,
                        stderr=said,
                    ),
                )
            stderr, status = broken
            failed = (
                None,
                IOResult(exit_code=status, stderr=stderr or None),
                ExecutionNode(
                    command=get_text(node),
                    exit_code=status,
                    stderr=said + stderr,
                ),
            )
            if sink is None:
                return failed
            try:
                return await drained(sink, *failed)
            except PipeClosed:
                # Its stderr is the closed pipe too (`{ echo; } 2>&1`):
                # the message is lost, as bash's is.
                logger.debug(
                    "%s: its stderr is the closed pipe", expanded.words[0]
                )
                return None, IOResult(exit_code=status), failed[2]

    if scope == ScopeKind.PIPELINE:
        # `! a | b` parses as pipeline(negated_command(a), b), and a
        # redirect followed by `|` closes over everything to its left, so
        # the stages are read the way bash reads them rather than as the
        # parse nested them (see get_pipeline_stages).
        ran = await _run_pipeline(
            deps,
            recurse,
            get_pipeline_stages(node),
            context,
            stdin,
            cs,
            job_table.processes,
        )
        return ran if sink is None else await drained(sink, *ran)

    if kind == NodeKind.LIST:
        left, op, right = get_list_parts(node)
        return await handle_connection(
            stream, left, op, right, context, stdin, cs, execute_fn, sink
        )

    if kind == NodeKind.REDIRECT:
        command, redirects = get_redirects(node)
        try:
            ran = await redirected(command, redirects, sink)
        finally:
            # A line of redirects alone clears `$_` once they are
            # opened, so a target may still name it (`>"$_"`).
            if command is None:
                bind_last_word(session, ())
        return ran if sink is None else await drained(sink, *ran)

    if scope == ScopeKind.FORK:
        return await _fork_subshell(deps, node, context, stdin, cs)

    if kind == NodeKind.ARITH:
        return await _run_arith(node, context, execute_fn, cs)

    run_body = partial(
        execute_body,
        deps,
        stream,
        context=context,
        stdin=stdin,
        call_stack=cs,
    )

    if kind == NodeKind.COMPOUND:
        return await run_body(list(node.named_children))

    admit_loop_command = partial(_loop_command_admitted, deps, context, {})

    if kind == NodeKind.IF:
        branches, else_body = get_if_branches(node)
        return await handle_if(
            run_body,
            branches,
            else_body,
            context,
            execute_fn,
            cs,
            admit_command=admit_loop_command,
        )

    if scope == ScopeKind.REPEATED:
        if kind == NodeKind.CFOR:
            exprs, body = get_cfor_parts(node)
            with cs.loop():
                return await handle_cfor(
                    run_body,
                    exprs,
                    body,
                    context,
                    execute_fn,
                    cs,
                    admit_command=admit_loop_command,
                    stdin=stdin,
                )

        if kind in (NodeKind.FOR, NodeKind.SELECT):
            return await _run_for(
                deps,
                kind,
                node,
                run_body,
                context,
                stdin,
                cs,
            )
        test, body = get_while_parts(node)
        with cs.loop():
            return await handle_while(
                run_body,
                test,
                body,
                context,
                execute_fn,
                cs,
                until=kind == NodeKind.UNTIL,
                admit_command=admit_loop_command,
                stdin=stdin,
            )

    if kind == NodeKind.CASE:
        if session.shell_options.get("xtrace"):
            context.frame.diagnostics.append(trace_line(case_head(node)))
        word_node = get_case_word(node)
        word = await expand_node(word_node, context, execute_fn, cs)
        return await handle_case(
            run_body,
            word,
            get_case_items(node),
            context,
            execute_fn,
            cs,
            admit_command=admit_loop_command,
            stdin=stdin,
        )

    if scope == ScopeKind.DEFERRED:
        return _define_function(node, session, handed)

    if kind == NodeKind.DECLARATION:
        declared = ExpandedWords()
        async with command_scope():
            ran = await execute_declaration(
                node,
                context,
                execute_fn,
                registry,
                namespace,
                cs,
                declared,
            )
        bind_last_word(session, declared.words or ())
        return ran

    if kind == NodeKind.UNSET:
        async with command_scope():
            args = await unset_words(
                node, context, execute_fn, registry, namespace, cs
            )
            unset = await handle_unset(args, context, execute_fn, cs)
        bind_last_word(session, ["unset", *args])
        return unset

    if kind == NodeKind.TEST:
        # The shell's own `[[`, which no command gate admits: it is
        # admitted by its own name on what it tests.
        admitted = partial(
            admit_test,
            "[[",
            session=session,
            registry=registry,
            namespace=namespace,
            cancel=cancel,
            claimant=claimant_for(node, handed),
        )
        tree = await expand_double_bracket(node, context, execute_fn, cs)
        return await handle_test(
            dispatch,
            namespace,
            tree,
            session,
            name="[[",
            admit=admitted,
            stdin=stdin,
        )

    if kind == NodeKind.NEGATED:
        inner = get_negated_command(node)
        if inner is None:
            # A bare `!` negates the empty command, which succeeds.
            return await _negated(
                None,
                IOResult(),
                ExecutionNode(command="", exit_code=0),
                context,
                node,
            )
        with ignoring_errexit(session):
            stdout, io, exec_node = await stream(inner, context, stdin, cs)
        return await _negated(stdout, io, exec_node, context, inner)

    if kind == NodeKind.VAR_ASSIGN:
        assigned = await execute_assignment(
            node, context, execute_fn, registry, namespace, cs
        )
        bind_last_word(session, ())
        return assigned

    if kind == NodeKind.VAR_ASSIGNS:
        return await _assign_all(recurse, node, context, stdin, cs)

    # Constructs the parser accepts but the executor cannot honor
    # (future grammar additions).
    return fail(
        get_text(node),
        f"{shell_voice()}{node.type}: not supported\n",
        2,
    )
