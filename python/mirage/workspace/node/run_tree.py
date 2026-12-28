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
from dataclasses import fields, replace
from functools import partial
from typing import Any

from mirage.commands.builtin.utils.limit import guard_output
from mirage.context import reset_caller, set_admission
from mirage.execution.context import new_line_id
from mirage.execution.line.handle import LineHandle
from mirage.io import IOResult
from mirage.io.types import ByteSource, materialize
from mirage.policy import (
    Claimant,
    Deny,
    ExecuteResultContext,
    LineSelection,
    Pending,
    post_execute_gate,
)
from mirage.policy.types import RouteContext
from mirage.shell.barrier import BarrierPolicy, apply_barrier
from mirage.shell.call_stack import CallStack
from mirage.shell.console import Channel, Terminal
from mirage.shell.helpers import get_text, input_substitution_redirect
from mirage.types import Limit, OnExceed, PathSpec, Producer
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.scope import _to_scope
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.redirect import handle_redirect
from mirage.workspace.expand.redirects import expand_redirect
from mirage.workspace.mount import MountRegistry
from mirage.workspace.node.admission import Refused, admit
from mirage.workspace.node.execute_node import execute_node
from mirage.workspace.node.occurrence import claimant_for
from mirage.workspace.types import ExecutionNode


async def run_command_tree(
    deps: ExecuteNodeDeps,
    ast: Any,
    context: EvaluationContext,
    stdin: Any,
    command_substitution: bool = False,
    read: list[str] | None = None,
    call_stack: CallStack | None = None,
) -> tuple[IOResult, ExecutionNode]:
    """Run a parsed command tree and finalize its output stream.

    Executes the AST root, then applies the value barrier. This is the
    seam between the Workspace shell (sessions, drift, recording) and the
    command executor: a caller hands in a parsed tree plus its
    dependencies and gets back the resolved result. Byte recording is the
    caller's responsibility, so the active recorder spans the stream
    consumption that happens inside the barrier here.

    Args:
        deps (ExecuteNodeDeps): what the tree runs against: the line's
            hand-off, threaded to every command's gate, its abort event,
            its sink and its handle (None makes one for the tree).
        ast (Any): parsed root node.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (Any): input stream.
        command_substitution (bool): capture a lone input redirect's data
            using the same expansion, dispatcher and output gates.
        read (list[str] | None): the words the shell expanding the
            substitution expanded the lone input redirect's file name to,
            glob marks kept; None expands the redirect's own.
        call_stack (CallStack | None): the frames of the caller the tree
            runs in place of (``eval``), None for a line of its own.

    Returns:
        tuple[IOResult, ExecutionNode]: the finalized result (with
        ``io.stdout`` set to the barrier-resolved value, None once it
        went to the terminal the tree writes to) and the execution node.
    """
    session = context.session
    registry = deps.registry
    namespace = deps.namespace
    cancel = deps.cancel
    handed = deps.handed
    sink = deps.sink
    run = partial(
        execute_node,
        deps
        if deps.line_handle is not None
        else replace(
            deps,
            line_handle=LineHandle(
                new_line_id(registry.ids), session.session_id, get_text(ast)
            ),
        ),
    )
    redirect = (
        input_substitution_redirect(ast) if command_substitution else None
    )
    if redirect is None:
        stdout, io, exec_node = await run(ast, context, stdin, call_stack)
    else:
        expanded = await expand_redirect(
            redirect,
            context,
            deps.execute_fn,
            registry,
            links=namespace.session_links(session),
            words=read,
        )
        # Bash's implicit file read has cat's policy identity, without
        # invoking a function/alias or expanding the filename a second time.
        target = expanded.target
        paths = (
            [target]
            if isinstance(target, PathSpec)
            else [_to_scope(target)]
            if isinstance(target, str)
            else []
        )
        verdict = await admit(
            "cat",
            [],
            [],
            session,
            registry,
            namespace,
            redirects=paths,
            cancel=cancel,
            claimant=claimant_for(ast, handed),
            intrinsic=True,
        )
        if isinstance(verdict, Refused):
            stdout = None
            io = IOResult(
                exit_code=verdict.exit_code,
                stderr=verdict.stderr,
                decision=verdict.decision,
            )
            exec_node = ExecutionNode(
                command="cat",
                exit_code=verdict.exit_code,
                stderr=verdict.stderr,
                refused=True,
            )
        else:
            token = set_admission(verdict)
            try:
                stdout, io, exec_node = await handle_redirect(
                    run,
                    deps.dispatch,
                    None,
                    [expanded],
                    context,
                    stdin,
                    capture_input=True,
                    sink=sink,
                )
            finally:
                reset_caller(token)
    stdout = await apply_barrier(stdout, io, BarrierPolicy.VALUE)
    if isinstance(sink, Terminal) and sink.reader is None:
        # A line written to a terminal (a typed line's, a substitution's)
        # answers with what reached it, its jobs' output included.
        await sink.emit(Channel.STDERR, await materialize(io.stderr))
        await sink.emit(Channel.STDOUT, await materialize(stdout))
        stdout = io.stderr = None
    io.stdout = stdout
    return io, exec_node


async def judge_line(
    registry: MountRegistry,
    route: RouteContext,
    io: IOResult,
    exec_node: ExecutionNode,
    claimant: Claimant | None = None,
    cancel: asyncio.Event | None = None,
    limit: Limit | None = None,
    selects: bool = False,
    timeout: float | None = None,
    budget_start: float | None = None,
) -> IOResult | Deny | Pending:
    """Put what a line wrote to its ``post_execute`` policies and answer
    with what they let through, or with what refuses it.

    The boundary consultation, the one way what a line wrote leaves under
    such a policy: what pre_execute saw, the envelope's producer facts,
    both streams and each command's result become the post_execute context;
    the policies answer with Limits (tightest merged), enforced by
    guard_output on each stream. One that errors leaves the line no output
    when either stream is past it. A Deny or an Ask the host has not approved
    drops both; an Ask is claimed on the line's hand-off as a pre_execute
    one is.

    Args:
        registry (MountRegistry): the workspace's policies and decisions.
        route (RouteContext): what ``pre_execute`` saw of the line.
        io (IOResult): how the line ended and what it wrote.
        exec_node (ExecutionNode): what each command of it returned.
        claimant (Claimant | None): the line on its hand-off, where an
            approval is claimed.
        cancel (asyncio.Event | None): the run's kill channel.
        limit (Limit | None): what bounds its stdout besides the
            policies' (a line a runtime runs whole).
        selects (bool): the line is one command on its session's own
            terminal, whose lines a policy may select.
        timeout (float | None): the line's deadline, a selection's too.
        budget_start (float | None): loop time when that deadline began.
    """
    output = await io.materialize_stdout()
    errors = await io.materialize_stderr()
    result = ExecuteResultContext(
        **{f.name: getattr(route, f.name) for f in fields(route)},
        producer=io.producer or Producer(command=""),
        exit_code=io.exit_code,
        output=output,
        stderr=errors,
        results=exec_node.to_dict(),
    )
    selection = LineSelection.for_result(result, selects)
    if selection:
        result = replace(result, select_lines=selection.register)
    refused, bound = await post_execute_gate(
        registry.policies, result, claimant, cancel
    )
    stdout: ByteSource | None = None
    stderr, exit_code = b"", io.exit_code
    if refused is None:
        said, cut, exit_code = await guard_output(
            errors, None, exit_code, bound
        )
        if cut and bound and bound.on_exceed is OnExceed.ERROR:
            output = b""
        stdout, notice, exit_code = await guard_output(
            output, None, exit_code, Limit.aggr([limit, bound])
        )
        stderr = await materialize(said) + await materialize(notice or cut)
        if selection and not exit_code and isinstance(stdout, bytes):
            selected = await selection.apply(stdout, timeout, budget_start)
            if isinstance(selected, bytes):
                stdout = selected
            else:
                refused = selected
    if refused is not None:
        return refused
    return IOResult(
        exit_code=exit_code,
        stdout=stdout,
        stderr=stderr,
        producer=io.producer,
        decision=io.decision,
    )
