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
from mirage.errors.types import CommandTimeoutError
from mirage.execution.context import new_line_id
from mirage.execution.line.handle import LineHandle
from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.policy import (
    ExecuteResultContext,
    LineSelection,
    decision_of,
    post_execute_gate,
    render_deny,
)
from mirage.policy.types import RouteContext
from mirage.shell.barrier import BarrierPolicy, apply_barrier
from mirage.shell.call_stack import CallStack
from mirage.shell.console import Terminal
from mirage.shell.helpers import get_text, input_substitution_redirect
from mirage.shell.parse.names import is_terminal_command
from mirage.types import PathSpec, Producer
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.scope import _to_scope
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.redirect import handle_redirect
from mirage.workspace.expand.redirects import expand_redirect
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
    route: RouteContext | None = None,
    budget_start: float | None = None,
) -> tuple[IOResult, ExecutionNode]:
    """Run a parsed command tree and finalize its output stream.

    Executes the AST root, then applies the value barrier and the
    command limit, folding the limit's stderr and exit code
    into the result. This is the seam between the Workspace shell
    (sessions, drift, recording) and the command executor: a caller
    hands in a parsed tree plus its dependencies and gets back the
    resolved result. Byte recording is the caller's responsibility, so
    the active recorder spans the stream consumption that happens
    inside the barrier here.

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
        route (RouteContext | None): what ``pre_execute`` saw of the
            line, which ``post_execute`` sees with what came back; None
            when no policy reads ``post_execute``.
        budget_start (float | None): loop time when this line's timeout began.

    Returns:
        tuple[IOResult, ExecutionNode]: the finalized result (with
        ``io.stdout`` set to the barrier-resolved value) and the
        execution node.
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
    # A line written to a terminal (a typed line's, a substitution's)
    # is bounded as what reached it, its jobs' output included, and
    # what the bound leaves goes back ahead of anything later.
    screen = (
        sink if isinstance(sink, Terminal) and sink.reader is None else None
    )
    selectable = (
        route is not None
        and screen is not None
        and session.terminal_output
        and not command_substitution
        and not screen.has_job_stdout
    )
    if screen is not None:
        out, err = screen.drain()
        stdout = out + (await materialize(stdout))
        io.stderr = err + (await materialize(io.stderr)) or None
    # The boundary consultation: what pre_execute saw, the envelope's
    # producer facts, the output and each command's result become the
    # post_execute context; the built-in cap and any user policies
    # answer with Limits (tightest merged), enforced by guard_output. A
    # Deny or an Ask the host has not approved drops the output; an Ask
    # is claimed on the line's hand-off as a pre_execute one is.
    refused, bound = None, None
    producer = io.producer or Producer(command="")
    selection = None
    if route is not None:
        stdout = await materialize(stdout)
        result = ExecuteResultContext(
            **{f.name: getattr(route, f.name) for f in fields(route)},
            producer=producer,
            exit_code=io.exit_code,
            output=stdout or b"",
            results=exec_node.to_dict(),
        )
        if selectable:
            selection = LineSelection.for_result(
                result, is_terminal_command(ast)
            )
            if selection:
                result = replace(result, select_lines=selection.register)
        refused, bound = await post_execute_gate(
            registry.policies, result, claimant_for(ast, handed), cancel
        )
    if refused is None:
        stdout, io.stderr, io.exit_code = await guard_output(
            stdout, io.stderr, io.exit_code, bound
        )
        if selection and not io.exit_code and isinstance(stdout, bytes):
            try:
                selected = await selection.apply(
                    stdout, context.frame.line_timeout, budget_start
                )
            except (asyncio.CancelledError, CommandTimeoutError):
                if screen is not None and isinstance(io.stderr, bytes):
                    screen.put_back(b"", io.stderr)
                raise
            if isinstance(selected, bytes):
                stdout = selected
            else:
                refused = selected
    if refused is not None:
        existing = await materialize(io.stderr) if io.stderr else b""
        subject = producer.command or "line"
        err, code = render_deny(subject, refused)
        io.stderr = existing + err
        io.exit_code = code
        io.stdout = None
        io.decision = decision_of(refused)
        if screen is not None:
            screen.put_back(b"", io.stderr)
            io.stderr = None
        return io, exec_node
    if screen is not None:
        screen.put_back(
            await materialize(stdout),
            await materialize(io.stderr),
        )
        stdout = io.stderr = None
    io.stdout = stdout
    return io, exec_node
