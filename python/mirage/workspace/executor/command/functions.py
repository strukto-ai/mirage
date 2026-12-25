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

from dataclasses import replace
from functools import partial

from mirage.context import (
    clear_program_invocation,
    reset_caller,
    session_voice,
)
from mirage.io import IOResult
from mirage.io.async_line_iterator import share
from mirage.io.types import ByteSource
from mirage.policy.types import HandOff
from mirage.shell.bytes import encode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.constants import NESTING_MAX
from mirage.shell.errors import DiscardSignal, ExitSignal, ReturnSignal
from mirage.shell.helpers import parse_function
from mirage.shell.parse.scope import ParseScope
from mirage.types import PathSpec, word_text
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.alias.alias import body_aliases
from mirage.workspace.executor.builtins.shared import is_count_word
from mirage.workspace.executor.command.types import ExecuteNodeFn
from mirage.workspace.executor.control import execute_body, returning
from mirage.workspace.executor.deps import ExecuteNodeDeps, with_hand_off
from mirage.workspace.executor.statement import fd0_binding, statement_stdin
from mirage.workspace.executor.traps import (
    lift_function_traps,
    restore_function_traps,
)
from mirage.workspace.lookup.types import FunctionTarget
from mirage.workspace.session import SessionState
from mirage.workspace.session.budget import args_bytes, check_env, frames_bytes
from mirage.workspace.session.functions import called_lines
from mirage.workspace.types import ExecutionNode


def _funcnest_limit(session: SessionState) -> int:
    """How many functions may run nested: ``FUNCNEST`` when it is a
    number from 1 to ``NESTING_MAX``, ``NESTING_MAX`` otherwise, where
    bash would set no limit.

    Args:
        session (SessionState): the session whose ``FUNCNEST`` counts.
    """
    value = session.env.get("FUNCNEST")
    if value is None or not is_count_word(value):
        return NESTING_MAX
    limit = int(value.strip().lstrip("+-").lstrip("0") or "0")
    return (
        limit if "-" not in value and 0 < limit < NESTING_MAX else NESTING_MAX
    )


async def run_shell_function(
    deps: ExecuteNodeDeps,
    execute_node: ExecuteNodeFn,
    cmd_name: str,
    target: FunctionTarget,
    parts: list[str | PathSpec],
    context: EvaluationContext,
    stdin: ByteSource | None,
    call_stack: CallStack | None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a user-defined shell function's body statement by statement.

    Locals declared with ``local``/``declare`` shadow and restore on
    exit, ``return`` stops the body via :class:`ReturnSignal`, ``$?``
    tracks each inner statement, and ``set -e`` aborts the body on the
    first failing statement exactly as it does at top level. The body
    sees no inherited ERR or RETURN action unless ``set -E`` / ``set
    -T``; one it sets itself it sees, and the RETURN action runs as it
    returns.

    The value's ``job_table`` is the job plane for a body statement
    ending in ``&``; its ``handed`` holds the approval claims a job
    inherits and its registry's ``decisions`` hold them for it; its
    ``sink`` is where each statement writes as it finishes
    (None returns the body's output). The body runs on one value of its
    own, on the function's hand-off, so its commands, its jobs and its
    ERR and RETURN actions are all judged under that hand-off; an action
    stands at its own text, not at the command that called the function.

    Args:
        deps (ExecuteNodeDeps): what the call runs against.
        execute_node (ExecuteNodeFn): the executor's statement runner.
        cmd_name (str): the function's name (already resolved).
        target (FunctionTarget): the selected definition and its site.
        parts (list[str | PathSpec]): classified command words; the
            tail becomes the function's positional arguments as typed.
        context (EvaluationContext): session whose env/arrays host the locals.
        stdin (ByteSource | None): stdin forwarded to each statement.
        call_stack (CallStack | None): the caller's stack, or a fresh
            one for a top-level call.
    """
    handed = deps.handed
    decisions = deps.registry.decisions
    sink = deps.sink
    session = context.session
    cs = (
        call_stack
        if call_stack is not None
        else CallStack(session.shell_nesting)
    )
    # bash refuses the call before it enters the function, and abandons
    # the rest of the line as it does after an expansion error.
    limit = _funcnest_limit(session)
    if cs.function_depth >= limit:
        raise DiscardSignal(
            encode_text(
                f"{session_voice(session)}{cmd_name}: maximum function "
                f"nesting level exceeded ({limit})\n"
            )
        )
    cs.admit(cmd_name)
    # Positional args carry the word as typed ($1 stays sub/a.txt), a
    # copy for the call's own frame, as bash's.
    text_args = [word_text(p) for p in parts[1:]]
    check_env(session, 0, args_bytes(text_args), frames_bytes(cs))
    site = target.site
    scope = ParseScope()
    try:
        func_body = parse_function(
            target.body,
            partial(scope.parse, aliases=body_aliases(session, site)),
        )
    except BaseException:
        scope.release()
        raise
    if sink is not None:
        execute_node = partial(execute_node, sink=sink)
    # The body's statements read the caller's stdin in turn.
    stdin = share(stdin)
    cs.push(text_args, function_name=cmd_name, call_line=session.line_number)
    lifted = lift_function_traps(session)
    outer_names = session.function_names
    if outer_names is not None:
        session.function_names = cs.function_names()
    outer_lines = session.call_lines
    session.call_lines = cs.call_lines()
    # The function's scope: a local shadows the whole record, so the
    # caller's value and attributes come back together when it returns.
    shell = session.vars.shell
    outer_scope = shell.enter()
    # The body is shell code: the builtins it runs are the shell's,
    # whatever `xargs` or `env` marked the line that called it.
    marked = clear_program_invocation()
    # The body is parsed again from its source, so its rows restart at
    # 0; its diagnostics number them from the definition's row, under the
    # name of where it was defined, and it expands the aliases its
    # definition saw, or reads them as a parse of its own when it came
    # from a stored session. It was read
    # apart from the alias that may have called it, whose guards do not
    # reach it (`alias a=f` still lets `f`'s body run its own `a`).
    outer_parse = (
        session._parse_current,
        session._parse_row,
        session._line_row,
        session._line_rows,
        session._parse_name,
        session._line_node,
    )
    outer_view = session._alias_view
    outer_expansion = session._alias_expansion
    session._alias_expansion = None
    if site is None:
        session._parse_seq += 1
        mark = (session._parse_seq, 0)
    else:
        mark = site.mark
    session._parse_current, session._parse_row = mark
    session._line_row = 0 if site is None else site.row
    session._line_rows = (
        None if site is None else called_lines(site.lines, func_body)
    )
    session._parse_name = "environment" if site is None else site.name
    outer_sources = session.source_files
    session.source_files = (session._parse_name, *outer_sources)
    session._alias_view = (
        dict(site.aliases)
        if site is not None and site.aliases is not None
        else None
    )
    # Its commands stand under the definition's place, on a hand-off of
    # their own as every re-parse does, so two definitions of one text
    # each need a nod and a second call runs on the first's.
    origin = site.origin if site is not None else None
    nested = (
        HandOff(parent=handed, origin=origin)
        if handed is not None and origin is not None
        else None
    )
    outer = deps if nested is None else with_hand_off(deps, nested)
    body_deps = replace(outer, entry=partial(outer.entry, node=None))
    execute_fn = body_deps.execute_fn
    if nested is not None:
        execute_node = partial(execute_node, handed=nested)
    bound = fd0_binding(session)
    try:
        try:
            stdout, merged_io, last_exec = await execute_body(
                body_deps,
                execute_node,
                func_body,
                context,
                stdin,
                cs,
            )
        except ReturnSignal as sig:
            stdout = sig.stdout
            merged_io = IOResult(
                stderr=sig.stderr or None, exit_code=sig.exit_code
            )
            last_exec = ExecutionNode(command=cmd_name)
        stdout, merged_io = await returning(
            execute_fn,
            session,
            statement_stdin(session, stdin, bound),
            cs,
            stdout,
            merged_io,
            sink,
        )
        last_exec.exit_code = merged_io.exit_code
        return stdout, merged_io, last_exec
    except ExitSignal as sig:
        # An `exec` let go of the shell's actions, whether its file then
        # ran or not, so the ones the body took from its caller do not
        # come back.
        if sig.cleared:
            lifted = (None, None)
        raise
    finally:
        (
            session._parse_current,
            session._parse_row,
            session._line_row,
            session._line_rows,
            session._parse_name,
            session._line_node,
        ) = outer_parse
        session._alias_view = outer_view
        session._alias_expansion = outer_expansion
        if nested is not None:
            decisions.hand_up(session.session_id, nested)
        scope.release()
        reset_caller(marked)
        cs.pop()
        if session.function_names is not None:
            session.function_names = outer_names
        session.source_files = outer_sources
        session.call_lines = outer_lines
        restore_function_traps(session, lifted)
        shell.leave(outer_scope)
