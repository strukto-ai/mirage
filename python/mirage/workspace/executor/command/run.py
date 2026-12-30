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

import functools
import logging
from dataclasses import replace
from typing import Any

from mirage.commands.builtin.generic.crossmount.constants import (
    DISPATCH_BUILDERS,
)
from mirage.commands.builtin.generic.rg import messages_silenced
from mirage.commands.builtin.generic_bind.dispatch import run_dispatch
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.errors import IncompatibleSearchGrammar, UsageError
from mirage.commands.spec import SPECS, FlagView
from mirage.commands.spec.types import CommandSpec, FlagValue
from mirage.commands.spec.usage import (
    failure_exit_code,
    input_fail_exit_code,
    read_fail_exit_code,
)
from mirage.commands.types import Context, WalkScopeCharge
from mirage.context.session_context import (
    clear_program_invocation,
    reset_caller,
    session_access,
)
from mirage.errors.fs import enoent, fs_strerror, walk_refusal
from mirage.errors.render import format_fs_error
from mirage.errors.types import (
    CommandTimeoutError,
    NoMountError,
    WalkLimitError,
)
from mirage.execution.constants import PROCESS_DEPTH_LIMIT
from mirage.io import IOResult
from mirage.io.errors import PipeClosed
from mirage.io.types import ByteSource
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.policy.builtin.output_cap import configured_walk_bound, walk_bound
from mirage.rs.find import FindExpr
from mirage.runtime.base import Runtime
from mirage.runtime.mixin import CodeModeMixin
from mirage.runtime.stored import StoredValues
from mirage.runtime.types import (
    CommandRuntime,
    DispatchFn,
    FunctionCall,
    RouteDecision,
    RuntimeIdentity,
    ShellFn,
)
from mirage.runtime.workspace import WorkspaceRuntime
from mirage.shell.bytes import encode_text
from mirage.shell.constants import CANNOT_EXECUTE_STATUS, NOT_FOUND_STATUS
from mirage.shell.voice import shell_voice
from mirage.types import Limit, PathSpec
from mirage.utils.errors import MirageAbortError
from mirage.view.types import FollowOperands
from mirage.workspace.code_mode.limits import ProgramBudget
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.command.flags import parse_flags
from mirage.workspace.executor.command.grammar import respelled
from mirage.workspace.executor.command.types import ProgramInput
from mirage.workspace.expand.types import ExecuteFn
from mirage.workspace.files import Files
from mirage.workspace.mount import (
    MountCommandUnsupported,
    MountEntry,
    MountRegistry,
)
from mirage.workspace.mount.errors import MountCommandAmbiguous
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.planner.types import WalkFileCharge
from mirage.workspace.session import (
    SessionState,
    env_snapshot,
    session_view,
)
from mirage.workspace.tools.functions import bound_functions
from mirage.workspace.tools.types import CLIInvocation, CLIShell
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)


async def exec_node(
    cmd_str: str, io: IOResult, paths: list[PathSpec]
) -> ExecutionNode:
    """Build the recorded execution node, materializing any streamed stderr.

    Args:
        cmd_str (str): Original command text for the record.
        io (IOResult): Command result whose stderr/exit_code the node carries.
        paths (list[PathSpec]): Classified path operands, carried so the
            lazy-stream drain can respell filesystem errors as typed.
    """
    # The node is a recorded artifact (compared by value, serialized via a
    # sync to_dict, sometimes read twice), so the live lazy io.stderr is
    # materialized to concrete bytes here, and the bytes stay on io so the
    # caller still reads them. On the cross-mount path it is bytes. A
    # result whose fields fill in as its output drains (a runtime's run)
    # brings the node up to date once they have.
    node = ExecutionNode(
        command=cmd_str,
        stderr=await io.materialize_stderr(),
        exit_code=io.exit_code,
        paths=paths,
    )
    state = io.output
    if state is not None and not state.settled:
        state.callbacks.append(functools.partial(_settled, node, io))
    return node


def _settled(node: ExecutionNode, io: IOResult) -> None:
    """Record what a result settled as its output drained.

    Args:
        node (ExecutionNode): the command's record.
        io (IOResult): its result, settled.
    """
    node.exit_code = io.exit_code
    if isinstance(io.stderr, bytes):
        node.stderr = io.stderr


def admission_denial(cmd_name: str) -> IOResult:
    """The 126 result for a command no runtime accepted.

    Args:
        cmd_name (str): the refused command.
    """
    msg = f"{cmd_name}: no runtime accepted this line\n"
    return IOResult(exit_code=CANNOT_EXECUTE_STATUS, stderr=encode_text(msg))


def line_runtime_for(
    cmd_name: str,
    routing: RouteDecision[RuntimeIdentity],
) -> tuple[Runtime[Any] | None, IOResult | None]:
    """Resolve a command against the line's routing decision.

    The command's runtime is looked up in the decision: its binding,
    or the decision's fallback when no entry captures it. A resolved
    WorkspaceRuntime means the executor serves the command itself (the
    workspace runtime has no interpreter entry point); None means no runtime
    accepted it: exit 126, like a shell refusing to exec.

    Args:
        cmd_name (str): the command being dispatched.
        routing (RouteDecision): the typed line's decision.
    """
    runtime = routing.bindings.get(cmd_name, routing.fallback)
    if runtime is None:
        return None, admission_denial(cmd_name)
    if isinstance(runtime, WorkspaceRuntime):
        return None, None
    return Runtime.require(runtime), None


def find_start_points(
    argv: list[str | PathSpec],
    start: int,
    spec: CommandSpec | None,
    cwd: str,
) -> list[PathSpec]:
    """find's start points: the path operands typed before its expression.

    The expression tail is the parser's, so a word inside it (an
    ``-exec`` command word, a ``-newer`` reference) is never a start
    point even when the rest slot's PATH kind would have read it as one.
    Only the head is parsed against the spec, so what it yields as path
    operands is exactly the start points.

    Args:
        argv (list[str | PathSpec]): the classified words after `find`.
        start (int): where mirage-rs found the expression to begin in the
            same words.
        spec (CommandSpec | None): find's spec on the mount.
        cwd (str): the session's working directory.
    """
    head = argv[:start]
    return parse_flags(head, spec, "find", cwd).paths


def nested_shell(execute_fn: ExecuteFn, session_id: str) -> ShellFn:
    """The entry point a command handler runs a nested line through
    (``ctx.shell``): a line it asks for runs in the handler's session,
    reading the input it is handed, None for the ambient one. It is the
    shell's own line, as ``sh -c`` runs one, so a failure in it is not
    reported in the words of the program that started the handler
    (``nohup``, ``env``).

    Args:
        execute_fn (ExecuteFn): runs a line in a session.
        session_id (str): the session the calling command runs under.
    """

    async def shell(line: str, stdin: ByteSource | None = None) -> IOResult:
        token = clear_program_invocation()
        try:
            return await execute_fn(line, session_id=session_id, stdin=stdin)
        finally:
            reset_caller(token)

    return shell


def call_shell(execute_fn: ExecuteFn, session: SessionState) -> CLIShell:
    """The entry point a program's function calls run their lines
    through: the program's session one process deeper, so a call that
    starts a program of its own (a functions file's ``python3``) runs as
    the caller's child and never waits for the worker the caller holds.
    A call past ``PROCESS_DEPTH_LIMIT`` fails, as a spawn there does, so
    a function that calls itself cannot start programs without end.

    Args:
        execute_fn (ExecuteFn): runs a line in a session.
        session (SessionState): the session the calling program runs in.
    """

    async def shell(
        line: str, cli_call: CLIInvocation | None = None
    ) -> IOResult:
        if session.process_depth >= PROCESS_DEPTH_LIMIT:
            said = f"process nesting limit ({PROCESS_DEPTH_LIMIT}) reached\n"
            return IOResult(exit_code=1, stderr=said.encode())
        return await execute_fn(
            line,
            session_id=session.session_id,
            session=session.fork(process_depth=session.process_depth + 1),
            cli_call=cli_call,
        )

    return shell


async def run_on_mount(
    registry: MountRegistry,
    context: EvaluationContext,
    dispatch: DispatchFn,
    namespace: Namespace | None,
    cmd_name: str,
    paths: list[PathSpec],
    texts: list[str],
    flag_kwargs: dict[str, FlagValue],
    stdin: ByteSource | None = None,
    resolve_hint: PathSpec | None = None,
    mount: MountEntry | None = None,
    argv: tuple[str, ...] = (),
    execute_fn: ExecuteFn | None = None,
    follow: FollowOperands | None = None,
    find: FindExpr | None = None,
    walk_root: str | None = None,
    charge_walk_read: WalkScopeCharge | None = None,
    charge_walk_file: WalkFileCharge | None = None,
    builtin_search: bool = False,
    env: dict[str, str] | None = None,
    builtin_flags: bool = False,
    before_program: ProgramInput | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Run one already-parsed command on the mount that owns its paths.

    The shared single-mount execution tail: mount resolution, session
    mode checks, ``run_command``, filesystem-error formatting and ls/find
    post-processing. ``handle_command`` uses it for the normal path, and
    passes it (bound) to the cross-mount runners so each operand executes
    natively on its owning mount.

    Args:
        registry (MountRegistry): Mount registry.
        context (EvaluationContext): its session gives cwd, env and session_id.
        dispatch (Callable): Workspace operation dispatcher.
        namespace (Namespace | None): Addressing authority for ls symlinks.
        cmd_name (str): Command name.
        paths (list[PathSpec]): Positional path operands (may hold globs;
            the mount wrapper expands them natively).
        texts (list[str]): Positional text operands.
        flag_kwargs (dict): Parsed flags forwarded to the mount command.
        stdin (ByteSource | None): Standard input for the command.
        resolve_hint (PathSpec | None): The path whose mount runs the
            command, ahead of the first of ``paths``: a stream command in
            stdin mode has none, and awk over operands on several mounts
            runs where its first file lives.
        mount: Pre-resolved mount; skips resolution and session mode
            checks, which the caller already performed.
        argv (tuple[str, ...]): The words after the command name, as the
            line spelled them; empty for a run split out of a line.
        execute_fn (ExecuteFn | None): Runs a nested line, which the
            handler reaches as ``opts.shell``; None outside a workspace.
        follow (FollowOperands | None): the line's operand resolution,
            which the command's globs give their matches.
        find (FindExpr | None): find's expression, parsed once for the
            line, which its handler reads in place of ``texts``.
        walk_root (str | None): the operand whose walk a run split out
            of a cross-mount search carries on.
        charge_walk_read (WalkScopeCharge | None): native directory reads count
            against a walk the compositor already started.
        charge_walk_file (WalkFileCharge | None): account for a walked file
            once its native handler is known.
        builtin_search (bool): the compositor prepared the builtin grammar.
        env (dict[str, str] | None): the environment captured before a
            cross-mount command starts its deferred operand runs.
        builtin_flags (bool): the flags go by the builtin's names, as those
            of a line over several mounts do; a mount whose own command
            declares them otherwise is handed them by its names
            (``respelled``).
        before_program (ProgramInput | None): options and stdin before the
            builtin read its pattern files.
    """
    session = context.session
    stdin_search = builtin_search and bool(paths) and is_stdin(paths[0])
    silent = False
    if builtin_search:
        view = FlagView(flag_kwargs, spec=SPECS[cmd_name])
        silent = (
            messages_silenced(view)
            if cmd_name == "rg"
            else view.as_bool("no_messages")
        )
    if builtin_search and paths and not stdin_search:
        target = paths[0]
        failure: OSError | None = None
        if target.walk_error is not None:
            failure = walk_refusal(target)
        elif namespace is not None and not namespace.session_links(
            session
        ).visible(target):
            failure = enoent(target)
        if failure is not None:
            return None, IOResult(
                exit_code=input_fail_exit_code(cmd_name, failure),
                stderr=None
                if silent
                else format_fs_error(cmd_name, failure, paths),
            )
    if mount is None and not stdin_search:
        resolve_paths = [resolve_hint] if resolve_hint else paths
        try:
            mount = await registry.resolve_mount(
                cmd_name,
                resolve_paths,
                session.cwd,
                argv,
                session_access(session),
            )
        except (MountCommandUnsupported, MountCommandAmbiguous) as exc:
            return None, IOResult(
                exit_code=failure_exit_code(cmd_name),
                stderr=encode_text(f"{exc}\n"),
            )
        if mount is None:
            return None, IOResult(
                exit_code=NOT_FOUND_STATUS,
                stderr=encode_text(
                    f"{shell_voice()}{cmd_name}: command not found"
                ),
            )

    routing = context.frame.routing
    assert routing is not None
    line_runtime, denial = line_runtime_for(cmd_name, routing)
    if denial is not None:
        return None, denial

    vfs = Files(
        dispatch,
        namespace.readers(lambda _session: session.visibility)
        if namespace is not None
        else None,
        follow=follow,
        log_ops=False,
    )
    shell = (
        nested_shell(execute_fn, session.session_id)
        if execute_fn is not None
        else None
    )
    try:
        if stdin_search:
            return await run_dispatch(
                replace(DISPATCH_BUILDERS[cmd_name], streams=True),
                paths,
                texts,
                flag_kwargs,
                dispatch,
                session.cwd,
                vfs,
                stdin=stdin,
                env=env.copy() if env is not None else env_snapshot(session),
                shell=shell,
            )
        assert mount is not None
        own = (
            mount.own_grammar(cmd_name)
            if builtin_search or builtin_flags
            else None
        )
        # Neither a merged input nor a hidden path belongs to this handler.
        merged = stdin is not None and (not paths or is_stdin(paths[0]))
        if own is not None and (
            merged
            or (
                namespace is not None
                and any(
                    not namespace.session_links(session).visible(path)
                    for path in paths
                )
            )
        ):
            builder = DISPATCH_BUILDERS[cmd_name]
            return await run_dispatch(
                replace(builder, streams=True) if merged else builder,
                paths,
                texts,
                flag_kwargs,
                dispatch,
                session.cwd,
                vfs,
                stdin=stdin,
                env=env.copy() if env is not None else env_snapshot(session),
                shell=shell,
            )
        if own is not None:
            if builtin_search and resolve_hint is not None and len(paths) == 1:
                # It opens the file a link leads to by its own key, and names
                # it as the link.
                paths = [replace(resolve_hint, raw_path=paths[0].raw_path)]
            # A search with no operand names its files from the cwd, which
            # is how a command of the mount's own is told it has none.
            paths = [path for path in paths if path.raw_path]
            said = respelled(
                cmd_name,
                own,
                flag_kwargs,
                texts,
                paths,
                session.cwd,
                before_program.flags if before_program is not None else None,
            )
            if said is None:
                operand = paths[0].raw_path if paths else mount.prefix
                refused = IncompatibleSearchGrammar(cmd_name, operand)
                if builtin_search:
                    raise refused
                return None, IOResult(
                    exit_code=failure_exit_code(cmd_name),
                    stderr=encode_text(f"{refused}\n"),
                )
            texts, flag_kwargs = said.texts, said.flag_kwargs
            if before_program is not None and before_program.stdin is not None:
                stdin = before_program.stdin
        owner_limit = (
            configured_walk_bound(
                mount,
                cmd_name,
                registry.command_limits,
                session.command_limits,
            )
            if charge_walk_file is not None or charge_walk_read is not None
            else -1
        )
        charge_file = None
        if charge_walk_file is not None:
            if owner_limit >= 0 and not charge_walk_file.check_owner(
                owner_limit
            ):
                return None, IOResult(exit_code=2)
            limits = functools.partial(
                walk_bound,
                mount,
                cmd_name,
                workspace_limits=registry.command_limits,
                profile_limits=session.command_limits,
            )

            def charge_file(declared: Limit | None) -> bool:
                return charge_walk_file.charge_handler(
                    owner_limit if owner_limit >= 0 else limits(declared),
                )

        def charge_read(
            scope: PathSpec, limit: int, read: int, separate: bool
        ) -> None:
            if charge_walk_read is not None:
                charge_walk_read(
                    scope, limit, read, owner_limit >= 0, separate
                )

        run = (
            functools.partial(
                mount.run_command,
                builtin_search=own is None,
                resolve_hint=resolve_hint,
                charge_walk_file=charge_file,
            )
            if builtin_search
            else mount.run_command
        )
        functions: dict[str, FunctionCall]
        functions, catalog = (
            bound_functions(
                registry,
                session,
                call_shell(execute_fn, session),
                python=type(line_runtime).name == "monty",
            )
            if isinstance(line_runtime, CodeModeMixin)
            and execute_fn is not None
            else ({}, None)
        )
        return await run(
            cmd_name,
            paths,
            texts,
            flag_kwargs,
            Context(
                ids=registry.ids,
                stdin=stdin,
                cwd=PathSpec.from_str_path(session.cwd),
                vfs=vfs,
                env=env.copy() if env is not None else env_snapshot(session),
                session=session_view(
                    session,
                    diagnostics=context.frame.diagnostics,
                ),
                processes=registry.session_processes(session)
                if registry.session_processes is not None
                else None,
                runtime=CommandRuntime(
                    bound=line_runtime,
                    exec_allowed=registry.is_exec_allowed(),
                    exec_path_allowed=registry.exec_allowed_at,
                    settle=(
                        functools.partial(registry.settle, line_runtime)
                        if line_runtime is not None
                        else None
                    ),
                    functions=functions,
                    code_control=context.frame.code_control,
                    budget=ProgramBudget(
                        registry.code_mode_limits, context.frame.code_control
                    )
                    if isinstance(line_runtime, CodeModeMixin)
                    else None,
                    catalog=catalog,
                    code_mode=registry.code_mode,
                    stored=registry.stored.setdefault(
                        session.session_id, StoredValues(registry.max_env)
                    ),
                ),
                shell=shell,
                argv=argv,
                find=find,
                walk_root=walk_root,
                charge_walk_read=charge_read
                if charge_walk_read is not None
                else None,
            ),
        )
    except UsageError as exc:
        # Command-owned usage errors (extra operands, missing patterns)
        # become this command's IOResult so the rest of the line keeps
        # running, like a real shell (#452).
        return None, IOResult(
            exit_code=exc.exit_code, stderr=encode_text(f"{exc}\n")
        )
    except (
        CommandTimeoutError,
        MirageAbortError,
        PipeClosed,
        SyncModeNotImplementedError,
        IncompatibleSearchGrammar,
    ):
        # A limit timeout is answered by the workspace-level handler
        # (exit 124), an abort ends the line, and a write into a pipe
        # whose reader has gone is SIGPIPE, which the executor answers for
        # the writer: none is this command's error to word.
        raise
    except Exception as exc:
        # Every other thrown command error (a backend RuntimeError, a
        # ValueError, or a filesystem OSError) becomes this command's
        # IOResult, prefixed with the command name like GNU (prog: message)
        # and the TypeScript executor.
        logger.debug("%s failed", cmd_name, exc_info=True)
        if builtin_search and isinstance(exc, WalkLimitError):
            return None, IOResult(
                exit_code=2,
                stderr=None if silent else encode_text(f"{cmd_name}: {exc}\n"),
            )
        exit_code = (
            input_fail_exit_code if builtin_search else read_fail_exit_code
        )
        quiet_error = silent and (
            isinstance(exc, NoMountError) or fs_strerror(exc) is not None
        )
        return None, IOResult(
            exit_code=exit_code(cmd_name, exc),
            stderr=None
            if quiet_error
            else format_fs_error(cmd_name, exc, paths),
        )
