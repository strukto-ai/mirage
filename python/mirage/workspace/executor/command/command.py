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
from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import Any, assert_never

from mirage.commands.builtin.generic.crossmount import (
    handle_cross_mount,
    is_cross_mount,
)
from mirage.commands.builtin.generic.crossmount.constants import (
    FANOUT_COMMANDS,
    RELAY_COMMANDS,
)
from mirage.commands.builtin.generic.crossmount.detect import aggregate_for
from mirage.commands.builtin.generic.crossmount.search import searches_apart
from mirage.commands.builtin.generic.crossmount.sections import (
    lists_apart,
    run_listings,
)
from mirage.commands.builtin.generic.crossmount.types import (
    OperandMount,
    OperandOrigin,
)
from mirage.commands.builtin.generic.find import execdir_refusal
from mirage.commands.builtin.generic.program import (
    PROGRAM_FILE_COMMANDS,
    prepare_program,
    program_files,
    value_refusal,
)
from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.commands.builtin.utils.identity import find_ids, identity_from
from mirage.commands.builtin.utils.paths import dispatch_stat, vfs_stat_path
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.cli.types import CLI
from mirage.commands.cli.walk import (
    invoked_env_names,
    reaches_service,
    supplied_env_names,
)
from mirage.commands.config import Context
from mirage.commands.errors import IncompatibleSearchGrammar, UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.builtins import (
    is_builtin_grammar,
    is_search_command,
    registered_spec,
)
from mirage.commands.spec.constants import (
    BZIP2_FAMILY,
    FAILURE_EXIT,
    STANDARD_AFTER_SCAN,
)
from mirage.commands.spec.flag_view import FlagView, spread_operands
from mirage.commands.spec.standard import standard_request
from mirage.commands.spec.types import CommandSpec
from mirage.commands.spec.usage import failure_exit_code
from mirage.context import current_caller
from mirage.context.session_context import (
    ENOENT_REASON,
    missing_program,
    session_access,
)
from mirage.errors.fs import enoent
from mirage.errors.render import fs_error_line
from mirage.execution.process.table import ProcessTable
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.rs.find import FindExpr, parse_find
from mirage.runtime.types import DispatchFn, RuntimeIdentity
from mirage.shell.bytes import encode_text, utf8_locale
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole
from mirage.shell.constants import NOT_FOUND_STATUS
from mirage.shell.voice import shell_voice
from mirage.types import Follow, PathSpec, Producer
from mirage.utils.path import norm_dir
from mirage.view.types import FollowOperands, SessionView
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.disown.disown import handle_disown
from mirage.workspace.executor.builtins.jobs.jobs import handle_jobs
from mirage.workspace.executor.builtins.kill.kill import handle_kill
from mirage.workspace.executor.builtins.links.links import (
    follow_paths,
    operand_follow,
)
from mirage.workspace.executor.builtins.pgrep.killall import handle_killall
from mirage.workspace.executor.builtins.pgrep.pgrep import (
    handle_pgrep,
    handle_pkill,
)
from mirage.workspace.executor.builtins.pgrep.pidof import handle_pidof
from mirage.workspace.executor.builtins.ps.ps import handle_ps
from mirage.workspace.executor.builtins.resources.free import handle_free
from mirage.workspace.executor.builtins.resources.hostname import (
    handle_hostname,
)
from mirage.workspace.executor.builtins.resources.lscpu import handle_lscpu
from mirage.workspace.executor.builtins.resources.nproc import handle_nproc
from mirage.workspace.executor.builtins.resources.top import handle_top
from mirage.workspace.executor.builtins.resources.uptime import handle_uptime
from mirage.workspace.executor.builtins.wait.wait import handle_wait
from mirage.workspace.executor.command.cli import (
    CLIContext,
    LeafCall,
    handle_cli,
    handle_mount_cli,
    walk_leaf,
)
from mirage.workspace.executor.command.flags import (
    loop_option_error,
    option_error,
    parse_flags,
)
from mirage.workspace.executor.command.functions import run_shell_function
from mirage.workspace.executor.command.grammar import (
    read_alike,
    shared_reading,
)
from mirage.workspace.executor.command.handler import framed, mount_voice
from mirage.workspace.executor.command.resolved import (
    CommandWorker,
    HandlerTarget,
    MountTarget,
    ResolvedCommand,
    WorkerTarget,
)
from mirage.workspace.executor.command.routing import (
    CWD_DEFAULT_RAW,
    STDIN_FOLLOWERS,
    default_cwd_operand,
    followed_stdin,
    merge_scopes,
    operand_paths,
    operands_span_mounts,
    option_loop_exits,
    path_flag_scopes,
    routable_scopes,
    routed_operands,
    walked_stdin,
)
from mirage.workspace.executor.command.run import (
    exec_node,
    find_start_points,
    nested_shell,
    run_on_mount,
)
from mirage.workspace.executor.command.types import (
    ExecuteNodeFn,
    ParsedCommand,
    ProgramInput,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.executor.fanout import (
    _fan_out_traversal,
    _should_fan_out,
    reads_apart,
    requires_file_scopes,
    run_with_fanout,
)
from mirage.workspace.executor.find_action_dispatch import (
    _apply_find_actions,
    exec_width,
    open_find_files,
    run_listed_find,
)
from mirage.workspace.executor.find_refs import (
    entry_paths,
    resolve_newer_refs,
    resolve_same_files,
)
from mirage.workspace.expand.argv import Argv
from mirage.workspace.expand.globs import glob_options, resolve_globs
from mirage.workspace.expand.types import ExecuteFn
from mirage.workspace.files import Files, reader_of
from mirage.workspace.lookup import (
    Consumer,
    line_facts,
)
from mirage.workspace.lookup.constants import MACHINE_VIEW
from mirage.workspace.lookup.lookup import (
    CliTarget,
    lookup,
    picks_machine,
    runs_programs,
)
from mirage.workspace.lookup.types import FunctionTarget
from mirage.workspace.mount import (
    MountCommandUnsupported,
    MountEntry,
    MountRegistry,
)
from mirage.workspace.mount.errors import MountCommandAmbiguous
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.namespace.probe import path_stat
from mirage.workspace.mount.storage import make_check_unlink, make_storage_key
from mirage.workspace.session import SessionState
from mirage.workspace.session.state import (
    env_snapshot,
    session_view,
    visible_env,
)
from mirage.workspace.types import ExecutionNode

JOB_HANDLERS: dict[str, CommandWorker] = {
    "ps": handle_ps,
    "wait": handle_wait,
    "kill": handle_kill,
    "jobs": handle_jobs,
    "disown": handle_disown,
    "pgrep": handle_pgrep,
    "pkill": handle_pkill,
    "pidof": handle_pidof,
    "killall": handle_killall,
}

# The builtins that report on the machines programs run on; ``nproc``
# answers for them only once there are any.
MACHINE_HANDLERS: dict[str, CommandWorker] = {
    "free": handle_free,
    "uptime": handle_uptime,
    "top": handle_top,
    "nproc": handle_nproc,
    "hostname": handle_hostname,
    "lscpu": handle_lscpu,
}


def command_worker(
    argv: Argv,
    bindings: Mapping[str, RuntimeIdentity | None],
) -> CommandWorker | None:
    """Select a job or machine-view handler for the admitted words.

    Args:
        argv (Argv): the expanded words.
        bindings (Mapping[str, RuntimeIdentity | None]): the current placement.
    """
    name = argv.name
    machine = MACHINE_HANDLERS.get(name)
    if (
        machine is not None
        and (name == "free" or runs_programs(bindings))
        and not (
            name == "nproc"
            and {"--help", "--version"}.intersection(argv.operands)
        )
        and (
            name not in ("hostname", MACHINE_VIEW)
            or picks_machine([str(p) for p in argv.operands])
        )
    ):
        return machine
    return JOB_HANDLERS.get(name)


def spelled_words(parts: list[str | PathSpec]) -> tuple[str, ...]:
    """The command's words as the line spelled them, an operand as typed.

    Args:
        parts (list[str | PathSpec]): the classified words after the
            command name.
    """
    return tuple(p.raw_path if isinstance(p, PathSpec) else p for p in parts)


def _operand_mounts(
    registry: MountRegistry, cmd_name: str, scopes: list[PathSpec]
) -> list[OperandMount]:
    """Each path operand with what the cross-mount decision reads of it:
    the mount that owns it, the reducer of what ``cmd_name`` resolves to
    there, and whether a mount sits below it.

    Args:
        registry (MountRegistry): the workspace's mounts.
        cmd_name (str): the line's command.
        scopes (list[PathSpec]): its path operands, in line order.
    """
    found: list[OperandMount] = []
    for scope in scopes:
        mount = registry.try_mount_for(scope.virtual)
        handler = mount.resolve_command(cmd_name) if mount else None
        found.append(
            OperandMount(
                path=scope,
                mount=mount.prefix if mount else None,
                aggregate=handler.aggregate if handler else None,
                nests=bool(registry.descendant_mounts(scope.virtual)),
            )
        )
    return found


async def _finish_find(
    stdout: ByteSource | None,
    io: IOResult,
    expr: FindExpr,
    registry: MountRegistry,
    context: EvaluationContext,
    execute_fn: ExecuteFn | None,
    vfs: Files,
    dispatch: DispatchFn,
    stdin: ByteSource | None = None,
    starts: list[PathSpec] | None = None,
    sink: JobConsole | None = None,
    processes: ProcessTable | None = None,
) -> ByteSource | None:
    """Apply find's actions once, at the command boundary.

    Every runner below this point (one mount, a fan-out over nested
    mounts, one native run per cross-mount operand) only selects rows
    and hands them back as ``io.records``; the actions run here
    over all of them together, so a batched ``-exec {} +`` is one
    invocation across every start point, as GNU's is, and a per-match
    action runs in start-point order. They run as the rows returned are
    read, and ``io`` settles as those end (``_apply_find_actions``).

    Args:
        stdout (ByteSource | None): the rendered rows.
        io (IOResult): the selection's result, amended in place.
        expr (FindExpr): the parsed expression.
        registry (MountRegistry): used to route per-match dispatch.
        context (EvaluationContext): the session the line runs under.
        execute_fn (ExecuteFn | None): runs an ``-exec`` line.
        vfs (Files): the name plane's facts.
        dispatch (DispatchFn): the op dispatcher every matched row is
            deleted through.
        stdin (ByteSource | None): find's own input, for its ``-exec``
            children.
        starts (list[PathSpec] | None): the start operands, for the
            stat ``-ls`` renders after a ``-delete``.
        sink (JobConsole | None): where the command's statement writes,
            which an ``-exec`` run's stderr goes to in order.
        processes (ProcessTable | None): the workspace's processes, which
            each ``-exec`` run joins as a child of find's.
    """
    session = context.session
    return await _apply_find_actions(
        stdout,
        io,
        expr,
        registry,
        session.cwd,
        execute_fn=execute_fn,
        session_id=session.session_id,
        vfs=vfs,
        stat_path=functools.partial(path_stat, dispatch),
        dispatch=dispatch,
        identity=identity_from(
            session_view(
                session,
                diagnostics=context.frame.diagnostics,
            ),
        ),
        stdin=stdin,
        starts=starts,
        sink=sink,
        processes=processes,
    )


async def fill_tree_env(
    name: str,
    args: Sequence[str],
    session: SessionState,
    registry: MountRegistry,
    skip: frozenset[str] = frozenset(),
) -> bool:
    """Fetch the managed names the tree a mount serves under ``name`` reads.

    The line's fill covers installed CLIs only: which mount's tree a head
    word reaches is known only when the command runs, after any ``cd``
    before it on the line. The names are fetched ahead of the command's
    admission, as an installed CLI's are, so the gate walks the tree under
    the values the run reads; an env-filled required option would
    otherwise stop that walk short of the leaf, and a writing leaf would
    read as a reader. A name the invocation assigns (``TOKEN=x tok``) is
    the invocation's, so it is never fetched. A failed fetch raises
    SecretsError.

    Args:
        name (str): the head word.
        args (Sequence[str]): the words after it, expanded.
        session (SessionState): the session the command runs in.
        registry (MountRegistry): registry holding the mounts.
        skip (frozenset[str]): the names the invocation assigns.

    Returns:
        Whether a value was fetched, which changes how the words read.
    """
    if (
        registry.fill_env is None
        or registry.tools.get(name) is not None
        or lookup(name, session, registry) is not Consumer.MOUNT
    ):
        return False
    candidates = registry.invocation_candidates(
        name, [], session.cwd, args, session_access(session)
    )
    if len(candidates) != 1:
        return False
    mount = candidates[0]
    tree = mount.cli_for(name)
    if not isinstance(tree, CLI):
        return False
    verbs = frozenset(w for w in args if not w.startswith("-"))
    names = (
        invoked_env_names(tree.spec, verbs)
        - supplied_env_names(tree.spec, list(args))
        - skip
    )
    before = {n: session.vars.get(n) for n in names}
    await registry.fill_env(session, names)
    return any(session.vars.get(n) != before[n] for n in names)


def made_by_command(dispatch: DispatchFn) -> DispatchFn:
    """The dispatch a command's own ops go through: every op it issues
    is made by the command, its admission gate included, so a rule
    scoped to the command reaches the entries below its operands, and a
    CLI's own reads, those its output stream makes once it returned
    included.

    Args:
        dispatch (DispatchFn): the session's op dispatcher.
    """
    gate = current_caller().gate

    async def made(
        name: str, path: PathSpec, /, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        caller = current_caller().changed({"rule_gate": gate})
        return await dispatch(name, path, caller=caller, **kwargs)

    return made


def _failed(
    command: str, exit_code: int, stderr: bytes
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """The result of a line that ended before anything ran.

    Args:
        command (str): the command's text, for the record.
        exit_code (int): the line's status.
        stderr (bytes): what the line said.
    """
    return (
        None,
        IOResult(exit_code=exit_code, stderr=stderr),
        ExecutionNode(command=command, exit_code=exit_code, stderr=stderr),
    )


async def _bound_find(
    cmd_str: str,
    parts: list[str | PathSpec],
    context: EvaluationContext,
    registry: MountRegistry,
    dispatch: DispatchFn,
    namespace: Namespace | None,
    execute_fn: ExecuteFn | None,
    view: SessionView,
    stdin: ByteSource | None,
    sink: JobConsole | None = None,
) -> FindExpr | tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Parse and bind a find line's expression.

    Args:
        cmd_str (str): the command's text, for the record.
        parts (list[str | PathSpec]): the classified words.
        context (EvaluationContext): the line's evaluation context.
        registry (MountRegistry): registry holding the mounts.
        dispatch (DispatchFn): the command's op dispatcher.
        namespace (Namespace | None): the mount table and links.
        execute_fn (ExecuteFn | None): runs a line in the session.
        view (SessionView): the session plane's view.
        stdin (ByteSource | None): the line's input.

    Returns:
        The bound expression, or the result that ends the line: one find
        refuses, a -newer reference it cannot stat, a -files0-from run, or a
        file -fprint cannot create.
        sink (JobConsole | None): where the command's statement writes,
            which an ``-exec`` run's stderr goes to in order.
    """
    session = context.session
    try:
        utf8 = utf8_locale(env_snapshot(session))
        parsed = parse_find(
            spelled_words(parts[1:]), utf8, exec_width(session)
        )
        # Every -newer and -samefile reference is statted through the
        # dispatcher here, once, before the expression is bound; a date
        # GNU refuses stops the stats at the references typed before it,
        # and a batched -exec too wide for the line stops the reading of
        # the words there.
        bad_date = parsed.date_refusal()
        refs = (
            parsed.newer if bad_date is None else parsed.newer[: bad_date[0]]
        )
        newer_times: list[float] = []
        follows_refs = (
            line_facts("find", parts, session.cwd).follows is not Follow.NONE
        )
        # A -samefile reference is read where it was typed among the
        # -newer ones, so the first of either that is missing is the one
        # named: the -newer references typed before it are statted first.
        same = (
            parsed.samefile
            if bad_date is None
            else parsed.samefile[: bad_date[1]]
        )
        same_files: list[str] = []
        missed: tuple[int, bytes] | None = None
        if same and dispatch is not None:
            same_files, missed = await resolve_same_files(
                [ref for ref, _ in same],
                registry,
                session.cwd,
                functools.partial(path_stat, dispatch),
                namespace,
                follows_refs,
                utf8,
            )
        if missed is not None:
            refs = refs[: same[missed[0]][1]]
        if refs and dispatch is not None:
            newer_times, ref_err = await resolve_newer_refs(
                refs,
                registry,
                session.cwd,
                functools.partial(path_stat, dispatch),
                namespace,
                follows_refs,
                utf8,
            )
            if ref_err is not None:
                return _failed(cmd_str, 1, ref_err)
        if missed is not None:
            return _failed(cmd_str, 1, missed[1])
        if bad_date is not None:
            raise bad_date[2]
        too_wide = parsed.refusal()
        if too_wide is not None:
            raise too_wide
        # Only -L, the last of the leading options, or -follow has the
        # walk follow the links it meets; any other reads a link's own name.
        leading = [
            word
            for word in spelled_words(parts[1:])[: parsed.start]
            if word in ("-P", "-H", "-L")
        ]
        links = namespace.session_links() if namespace is not None else None
        real = (
            None
            if links is None
            else entry_paths(links, parsed.follow or leading[-1:] == ["-L"])
        )
        starts = [p.virtual for p in parts[1:] if isinstance(p, PathSpec)]
        on = registry.try_mount_for(starts[0] if starts else session.cwd)
        find_expr = parsed.bind(
            newer_times,
            env=env_snapshot(session),
            ids=find_ids(identity_from(view)),
            fs_type=on.vfs.name if on is not None else None,
            same_files=same_files,
            real=real,
        )
    except UsageError as exc:
        return _failed(cmd_str, exc.exit_code, encode_text(f"{exc}\n"))
    refused = execdir_refusal(find_expr, env_snapshot(session), utf8)
    if refused is not None:
        return _failed(cmd_str, 1, encode_text(refused))
    if find_expr.files0_from is not None:
        listed = await run_listed_find(
            find_expr,
            list(spelled_words(parts[1:])),
            session.cwd,
            dispatch,
            execute_fn,
            session.session_id,
            stdin,
            sink,
        )
        return (
            listed.stdout,
            listed,
            await exec_node(cmd_str, listed, []),
        )
    # The reference opens every file -fprint names while it parses, so one it
    # cannot create ends the line before any walk.
    unopened = await open_find_files(find_expr, session.cwd, dispatch)
    if unopened is not None:
        return _failed(cmd_str, 1, unopened)
    return find_expr


async def _expand_operand(
    registry: MountRegistry,
    namespace: Namespace | None,
    session: SessionState,
    path: PathSpec,
) -> list[PathSpec]:
    """One operand as the line's glob rules expand it: a glob into its
    matches, an unmatched one into itself, like bash.

    Args:
        registry (MountRegistry): registry holding the mounts.
        namespace (Namespace | None): the mount table and links.
        session (SessionState): the session, whose ``shopt`` options a
            glob takes.
        path (PathSpec): the operand.
    """
    expanded = await resolve_globs(
        [path],
        registry,
        links=None if namespace is None else namespace.session_links(session),
        options=glob_options(session),
    )
    return [p for p in expanded if isinstance(p, PathSpec)]


async def _run_cross_mount(
    cmd_name: str,
    cmd_str: str,
    parts: list[str | PathSpec],
    raw_argv: list[str],
    path_scopes: list[PathSpec],
    context: EvaluationContext,
    registry: MountRegistry,
    dispatch: DispatchFn,
    namespace: Namespace | None,
    execute_fn: ExecuteFn | None,
    files: Files,
    view: SessionView,
    follow: FollowOperands | None,
    cmd_mount: MountEntry | None,
    prepared: ParsedCommand | None,
    find_expr: FindExpr | None,
    stdin: ByteSource | None,
    sink: JobConsole | None = None,
    processes: ProcessTable | None = None,
    *,
    producer_scopes: list[PathSpec],
    builtin_search: bool,
    operand_origin: OperandOrigin | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a line whose operands span mounts.

    Args:
        cmd_name (str): the command's name.
        cmd_str (str): the command's text, for the record.
        parts (list[str | PathSpec]): the classified words.
        raw_argv (list[str]): the words after the name, as text.
        path_scopes (list[PathSpec]): the words classified as paths.
        producer_scopes (list[PathSpec]): the paths whose mounts bound
            the output, including a followed transfer destination.
        context (EvaluationContext): the line's evaluation context.
        registry (MountRegistry): registry holding the mounts.
        dispatch (DispatchFn): the command's op dispatcher.
        namespace (Namespace | None): the mount table and links.
        execute_fn (ExecuteFn | None): runs a line in the session.
        files (Files): the session's files, made by the command.
        view (SessionView): the session plane's view.
        follow (FollowOperands | None): the line's operand resolution.
        cmd_mount (MountEntry | None): the mount serving the command.
        prepared (ParsedCommand | None): a program line already parsed.
        find_expr (FindExpr | None): the bound expression of a find line.
        stdin (ByteSource | None): the line's input.
        sink (JobConsole | None): where the command's statement writes,
            which an ``-exec`` run's stderr goes to in order.
        processes (ProcessTable | None): the workspace's processes,
            which each ``-exec`` run of a find joins.
        builtin_search (bool): the line selected the builtin search grammar.
    """
    session = context.session
    # Cross-mount execution bypasses a VFS command handler. Parse
    # against the shared spec so flags and text operands do not depend on
    # the source mount. The bound single-mount runner lets the strategy
    # runners execute each operand natively on its owning mount.
    # Registered, not declared: the registry injects --help/--version
    # into every spec, so parsing the declaration here made the same
    # word mean two things by mount count -- `cat --vers=x /ram/a` was
    # `option '--version' doesn't allow an argument` and the two-mount
    # line was `unrecognized option '--vers=x'`.
    shared_spec = SPECS.get(cmd_name) or (
        cmd_mount.spec_for(cmd_name) if cmd_mount else None
    )
    cross_parsed = prepared or parse_flags(
        parts[1:],
        registered_spec(cmd_name, shared_spec)
        if shared_spec is not None
        else None,
        cmd_name,
        session.cwd,
    )
    cross_texts = (
        raw_argv[find_expr.start :]
        if find_expr is not None
        else cross_parsed.texts
    )
    env = env_snapshot(session)
    cross_refusal = await loop_option_error(
        cmd_name,
        cross_parsed,
        Context(
            stdin=stdin,
            cwd=PathSpec.from_str_path(session.cwd),
            env=env,
            vfs=files,
        ),
        functools.partial(_expand_operand, registry, namespace, session),
    )
    if cross_refusal is not None:
        refusal_msg, code = cross_refusal
        return _failed(cmd_str, code, refusal_msg)
    # A path option's value (sort -o, cp -t, csplit -f) routes to its
    # owning mount but is not an input. Use the parser's operands so
    # aliases and repeated paths keep their positions instead of
    # subtracting matching path strings afterward. find's expression
    # is not the spec's grammar, so its start points are the words
    # classified as paths.
    cross_scopes = path_scopes if find_expr is not None else cross_parsed.paths
    cross_flags = cross_parsed.flag_kwargs
    if cmd_name in RELAY_COMMANDS:
        # STREAM and FANOUT (and a custom command's reducer) run each
        # operand natively on its mount, which expands the operand's
        # glob. RELAY sees every operand at once
        # (wc's layout, cp's sources), so its glob operands must expand
        # here; an unmatched glob stays the literal word, like bash.
        # One operand at a time, so join's option loop sees each match
        # where its glob was typed.
        groups = [
            await _expand_operand(registry, namespace, session, scope)
            for scope in cross_scopes
        ]
        cross_scopes = [p for group in groups for p in group]
        cross_flags = spread_operands(
            cross_flags,
            [[p.raw_path or p.virtual for p in group] for group in groups],
        )
    run_single = functools.partial(
        run_on_mount,
        registry,
        context,
        dispatch,
        namespace,
        execute_fn=execute_fn,
        follow=follow,
        find=find_expr,
        env=env,
        builtin_flags=cmd_name in _COMPOSES_OWN,
        before_program=cross_parsed.before_program,
    )
    # A per-operand native run is single-mount by construction, so a
    # traversal operand holding nested mounts has to fan out inside
    # it, exactly as the same operand would on a line of its own.
    run_operand = (
        functools.partial(run_single, builtin_search=True)
        if builtin_search
        else functools.partial(
            run_with_fanout,
            run_single,
            registry,
            session.cwd,
            files,
            view,
            dispatch=dispatch,
            follow=follow,
            find=find_expr,
            words=parts,
        )
    )
    # What fails outside every mount's own run (a relay generic outgrowing
    # the workspace's memory) is this command's, in the voice one mount's
    # run gives it, before the output or while it streams.
    voice = mount_voice(cmd_name, path_scopes)
    try:
        if cmd_name == "ls" and any(
            reads_apart(registry, files, cmd_name, s.virtual)
            for s in cross_scopes
        ):
            stdout, io = await run_listings(
                cross_scopes, cross_flags, dispatch, run_operand, files, env
            )
        else:
            stdout, io = await handle_cross_mount(
                cmd_name,
                cross_scopes,
                cross_texts,
                cross_flags,
                dispatch,
                run_operand,
                stdin=stdin,
                storage_key=make_storage_key(registry),
                vfs=files,
                session_view=view,
                cwd=session.cwd,
                argv=spelled_words(parts[1:]),
                aggregate=aggregate_for(
                    cmd_name, _operand_mounts(registry, cmd_name, cross_scopes)
                ),
                check_unlink=make_check_unlink(registry),
                ids=registry.ids,
                follow=follow,
                shell=None
                if execute_fn is None
                else nested_shell(execute_fn, session.session_id),
                requires_file_scopes=functools.partial(
                    requires_file_scopes, registry, files, cmd_name
                )
                if builtin_search
                else None,
                searches_whole=functools.partial(
                    reads_apart, registry, files, cmd_name
                )
                if builtin_search
                else None,
                operand_origin=operand_origin,
            )
    except voice.passes:
        raise
    except Exception as exc:
        printed, stderr, code = voice.fail(exc)
        stdout, io = printed, IOResult(exit_code=code, stderr=stderr)
    if stdout is not None and not isinstance(stdout, bytes):
        stdout = framed(stdout, io, voice)
    if find_expr is not None:
        stdout = await _finish_find(
            stdout,
            io,
            find_expr,
            registry,
            context,
            execute_fn,
            files,
            dispatch,
            stdin=stdin,
            starts=cross_scopes,
            sink=sink,
            processes=processes,
        )
    # The native sub-runs carry their own mount's scope; the
    # cross-mount command as a whole is bounded by the strictest
    # cap across the operand mounts, regardless of which sub-run
    # merged last.
    mounts = []
    for s in producer_scopes:
        m = registry.try_mount_for(s.virtual)
        # a scope outside any mount contributes nothing here
        if m is not None:
            mounts.append(m)
    io.producer = Producer(
        command=cmd_name, prefixes=tuple(m.prefix for m in mounts)
    )
    return stdout, io, await exec_node(cmd_str, io, path_scopes)


async def _run_single_mount(
    cmd_name: str,
    cmd_str: str,
    parts: list[str | PathSpec],
    raw_argv: list[str],
    mount: MountEntry,
    context: EvaluationContext,
    registry: MountRegistry,
    dispatch: DispatchFn,
    namespace: Namespace | None,
    execute_fn: ExecuteFn | None,
    files: Files,
    view: SessionView,
    follow: FollowOperands | None,
    overrides_builtin_grammar: bool,
    prepared: ParsedCommand | None,
    find_expr: FindExpr | None,
    stdin: ByteSource | None,
    sink: JobConsole | None = None,
    processes: ProcessTable | None = None,
    operand_origin: OperandOrigin | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a line on the one mount it resolved to.

    Args:
        cmd_name (str): the command's name.
        cmd_str (str): the command's text, for the record.
        parts (list[str | PathSpec]): the classified words.
        raw_argv (list[str]): the words after the name, as text.
        mount (MountEntry): the mount the line runs on.
        context (EvaluationContext): the line's evaluation context.
        registry (MountRegistry): registry holding the mounts.
        dispatch (DispatchFn): the command's op dispatcher.
        namespace (Namespace | None): the mount table and links.
        execute_fn (ExecuteFn | None): runs a line in the session.
        files (Files): the session's files, made by the command.
        view (SessionView): the session plane's view.
        follow (FollowOperands | None): the line's operand resolution.
        overrides_builtin_grammar (bool): the mount supplies a different
            grammar for this builtin name.
        prepared (ParsedCommand | None): a program line already parsed.
        find_expr (FindExpr | None): the bound expression of a find line.
        stdin (ByteSource | None): the line's input.
        sink (JobConsole | None): where the command's statement writes,
            which an ``-exec`` run's stderr goes to in order.
        processes (ProcessTable | None): the workspace's processes,
            which each ``-exec`` run of a find joins.
    """
    session = context.session
    # Parse flags upstream: the mount receives clean args
    single_parsed = prepared or parse_flags(
        parts[1:], mount.spec_for(cmd_name), cmd_name, session.cwd
    )
    paths = single_parsed.paths
    texts = single_parsed.texts
    flag_kwargs = single_parsed.flag_kwargs
    refusal = await loop_option_error(
        cmd_name,
        single_parsed,
        Context(
            stdin=stdin,
            cwd=PathSpec.from_str_path(session.cwd),
            env=env_snapshot(session),
            vfs=files,
        ),
        functools.partial(_expand_operand, registry, namespace, session),
    )
    if refusal is not None:
        refusal_msg, code = refusal
        return _failed(cmd_str, code, refusal_msg)

    if overrides_builtin_grammar and cmd_name in _COMPOSES_OWN:
        # A joint command cannot split off a hidden operand or pass its
        # private options to the builtin. Refuse before calling the mount.
        reader = reader_of(files)
        hidden = [
            path
            for path in paths
            if not is_stdin(path) and not reader.visible(path)
        ]
        if hidden and is_search_command(cmd_name):
            # A private search may take a path where grep takes a pattern.
            # Only words both grammars read as search targets are files here.
            targets = {
                id(path)
                for path in operand_paths(cmd_name, parts[1:], session.cwd)
            }
            hidden = [path for path in hidden if id(path) in targets]
        if hidden:
            missing = "".join(
                fs_error_line(cmd_name, path, enoent(path)) for path in hidden
            )
            code = 2 if cmd_name == "ls" else failure_exit_code(cmd_name)
            return _failed(cmd_str, code, encode_text(missing))

    if find_expr is not None:
        texts = raw_argv[find_expr.start :]
        # The start points are the path words before the expression;
        # the spec's rest slot would otherwise read an -exec word as one.
        paths = find_start_points(
            parts[1:], find_expr.start, mount.spec_for(cmd_name), session.cwd
        )

    argv = spelled_words(parts[1:])
    fan_out = not overrides_builtin_grammar and _should_fan_out(
        cmd_name, paths, parts, session.cwd, registry, vfs=files
    )
    if fan_out:
        builtin_search = is_search_command(cmd_name) and single_parsed.builtin
        # The name plane's facts plus the dispatcher-backed start-point
        # stat. A start point only the namespace serves (a nested
        # mount's ancestor) has no backend listing, so without them the
        # primary run reports the operand missing.
        stdout, io = await _fan_out_traversal(
            cmd_name,
            paths,
            texts,
            flag_kwargs,
            registry,
            mount,
            session.cwd,
            stdin,
            vfs=files,
            session_view=view,
            dispatch=dispatch,
            native=functools.partial(
                run_on_mount,
                registry,
                context,
                dispatch,
                namespace,
                argv=argv,
                execute_fn=execute_fn,
                find=find_expr,
                builtin_search=builtin_search,
                builtin_flags=single_parsed.builtin
                and cmd_name in _COMPOSES_OWN,
                before_program=single_parsed.before_program,
            ),
            follow=follow,
            find=find_expr,
            operand_origin=operand_origin,
        )
    else:
        stdout, io = await run_on_mount(
            registry,
            context,
            dispatch,
            namespace,
            cmd_name,
            paths,
            texts,
            flag_kwargs,
            stdin=stdin,
            mount=mount,
            argv=argv,
            execute_fn=execute_fn,
            follow=follow,
            find=find_expr,
            builtin_flags=single_parsed.builtin and cmd_name in _COMPOSES_OWN,
            before_program=single_parsed.before_program,
        )
    if find_expr is not None:
        stdout = await _finish_find(
            stdout,
            io,
            find_expr,
            registry,
            context,
            execute_fn,
            files,
            dispatch,
            stdin=stdin,
            starts=paths,
            sink=sink,
            processes=processes,
        )

    return stdout, io, await exec_node(cmd_str, io, [] if fan_out else paths)


async def _standard_answer(
    cmd_name: str,
    cmd_str: str,
    cmd_spec: CommandSpec | None,
    standard_out: bytes,
    parts: list[str | PathSpec],
    session: SessionState,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Answer ``--help`` or ``--version``, unless a scanned option's value
    refuses the line first; a BZIP2_FAMILY program prints it on
    standard error.

    Args:
        cmd_name (str): the command.
        cmd_str (str): the line, for the node.
        cmd_spec (CommandSpec | None): the spec that answers it.
        standard_out (bytes): the page.
        parts (list[str | PathSpec]): the classified words.
        session (SessionState): the session.
    """
    if cmd_name in STANDARD_AFTER_SCAN and is_builtin_grammar(
        cmd_name, cmd_spec
    ):
        refused = value_refusal(
            cmd_name,
            parse_flags(
                parts[1:],
                registered_spec(cmd_name, SPECS[cmd_name]),
                cmd_name,
                session.cwd,
            ).flag_kwargs,
        )
        if refused is not None:
            return (None, refused, await exec_node(cmd_str, refused, []))
    if cmd_name in BZIP2_FAMILY and is_builtin_grammar(cmd_name, cmd_spec):
        node = ExecutionNode(command=cmd_str, exit_code=0, stderr=standard_out)
        return (None, IOResult(stderr=standard_out), node)
    return (
        standard_out,
        IOResult(),
        ExecutionNode(command=cmd_str, exit_code=0),
    )


def _routed_scopes(
    cmd_name: str,
    cmd_mount: MountEntry | None,
    raw_argv: list[str],
    parts: list[str | PathSpec],
    path_scopes: list[PathSpec],
    prepared: ParsedCommand | None,
    session: SessionState,
) -> tuple[list[PathSpec], list[PathSpec]]:
    """The paths that route a line, and the path-valued flags among them.

    Path-valued flags (e.g. shuf --output=/dst/out) own a mount just like
    positional operands, so they join routing and mount validation instead
    of being dropped whenever a positional path is also present. The empty
    name joins onto the working directory in `virtual` but names no path
    there, so it routes nowhere: the line runs where its other operands
    (or the cwd) put it, and that run's op guards refuse it. A line is not
    cross-mount because one of its words is empty. A prepared program line
    already holds its positional operands.

    Args:
        cmd_name (str): the command.
        cmd_mount (MountEntry | None): the mount that holds its spec.
        raw_argv (list[str]): its words.
        parts (list[str | PathSpec]): its classified words.
        path_scopes (list[PathSpec]): its path words.
        prepared (ParsedCommand | None): a parsed program line.
        session (SessionState): the session.
    """
    if option_loop_exits(
        cmd_name,
        cmd_mount.spec_for(cmd_name) if cmd_mount else None,
        raw_argv,
        session.cwd,
    ):
        return [], []
    routed = routable_scopes(
        cmd_name,
        path_scopes
        if prepared is not None
        else routed_operands(
            cmd_name, raw_argv, session.cwd, parts[1:], path_scopes
        ),
    )
    if prepared is not None and cmd_name in ("cp", "mv"):
        target = prepared.flag_kwargs.get("target_directory")
        flag_scopes = [target] if isinstance(target, PathSpec) else []
    else:
        flag_scopes = path_flag_scopes(cmd_name, raw_argv, session.cwd)
    return [
        s
        for s in merge_scopes(routed, flag_scopes)
        if s.walk_error != "ENOENT"
    ], flag_scopes


def _spanning(
    cmd_name: str,
    cmd_str: str,
    registry: MountRegistry,
    routing_scopes: list[PathSpec],
    private_grammar_mount: MountEntry | None,
    own_spec: CommandSpec | None,
    parts: list[str | PathSpec],
    session: SessionState,
    reader: NamespaceReader | None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode] | None:
    """Refuse a line whose paths span mounts its command cannot.

    A command with a grammar override runs on its predicted mount. Every
    path its spec declares, including an option's target, must belong to
    that mount.

    Args:
        cmd_name (str): the command.
        cmd_str (str): the line, for the node.
        registry (MountRegistry): the mounts.
        routing_scopes (list[PathSpec]): the paths that route it.
        private_grammar_mount (MountEntry | None): owner of the override.
        own_spec (CommandSpec | None): that mount's spec.
        parts (list[str | PathSpec]): the classified words.
        session (SessionState): the session.
        reader (NamespaceReader | None): visible owners for a local search.
    """
    span_scopes = routing_scopes
    mount_prefixes = set()
    if private_grammar_mount is not None:
        own = parse_flags(parts[1:], own_spec, cmd_name, session.cwd)
        span_scopes = list(own.paths)
        for value in own.flag_kwargs.values():
            items = value if isinstance(value, list) else [value]
            span_scopes += [
                i
                for i in items
                if isinstance(i, PathSpec)
                and i.virtual != STDIN_OPERAND.virtual
            ]
        if reader is None or reader.is_mount(private_grammar_mount.prefix):
            mount_prefixes.add(private_grammar_mount.prefix)
    for s in span_scopes:
        if reader is not None:
            owner = reader.mount_of(s) if reader.visible(s) else None
            if owner is not None:
                mount_prefixes.add(norm_dir(owner))
        else:
            m = registry.shown_mount_for(s.virtual, session_access(session))
            if m is not None:
                mount_prefixes.add(m.prefix)
    if len(mount_prefixes) <= 1:
        return None
    prefixes_str = ", ".join(sorted(mount_prefixes))
    span_err = (
        f"{cmd_name}: paths span multiple mounts "
        f"({prefixes_str}), cross-mount not supported\n"
    )
    code = failure_exit_code(cmd_name)
    return (
        None,
        IOResult(exit_code=code, stderr=encode_text(span_err)),
        ExecutionNode(command=cmd_str, exit_code=code),
    )


def _hides_beside(
    registry: MountRegistry,
    reader: NamespaceReader,
    cmd_name: str,
    operands: list[PathSpec],
) -> bool:
    """Whether a line names a file the session does not see beside one it
    does, on a mount with its own version of the command. That one takes the
    files it may be handed, and the line reports the others as missing.

    Args:
        registry (MountRegistry): the workspace's mounts.
        reader (NamespaceReader): the session's view of the namespace.
        cmd_name (str): the line's command.
        operands (list[PathSpec]): the files it names.
    """
    hidden = [
        path
        for path in operands
        if path.walk_error is None and not reader.visible(path)
    ]
    owners = [registry.try_mount_for(path.virtual) for path in hidden]
    return len(hidden) < len(operands) and any(
        owner is not None and owner.overrides(cmd_name) for owner in owners
    )


def _failed_before_run(
    name: str, cmd_str: str, paths: list[PathSpec], exc: Exception
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """The result of a command that failed before it ran: its own to report,
    as a failure met on an operand is. What ``mount_voice`` passes goes on
    to the line.

    Args:
        name (str): the command.
        cmd_str (str): the command's text, for the record.
        paths (list[PathSpec]): the operands as typed.
        exc (Exception): the failure.
    """
    voice = mount_voice(name, paths)
    if isinstance(exc, voice.passes):
        raise exc
    _, stderr, code = voice.fail(exc)
    return _failed(cmd_str, code, stderr)


def _failed_to_mount(
    name: str, cmd_str: str, paths: list[PathSpec], exc: Exception
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """The result of a command whose mount is not ready. One named in
    ``FAILURE_EXIT`` reports it; another's goes on to the line.

    Args:
        name (str): the command.
        cmd_str (str): the command's text, for the record.
        paths (list[PathSpec]): the operands as typed.
        exc (Exception): the failure.
    """
    if name not in FAILURE_EXIT:
        raise exc
    return _failed_before_run(name, cmd_str, paths, exc)


# The commands a line runs over mounts that register their own: each reads
# only its operands, and the parts of one add up to what a single run prints.
_COMPOSES_OWN = frozenset({"cat", "stat", "ls", "grep", "rg"})
# Commands whose mount's own version keeps its files where a line is split.
_RUNS_EACH = FANOUT_COMMANDS | {"cat", "grep", "rg"}


def _composed_reading(
    cmd_name: str,
    parts: list[str | PathSpec],
    registry: MountRegistry,
    files: Files,
    session: SessionState,
) -> ParsedCommand | tuple[bytes, int] | None:
    """A line over several mounts, one of which has its own command by this
    name, as the builtin's grammar reads it.

    The line runs a mount at a time only where every mount reads it alike
    (``read_alike``), so the words the session was let use as paths are the
    ones each command opens. None leaves it to one mount's command or to a
    refusal; a mount that lacks an option refuses the line in its own words.

    Args:
        cmd_name (str): the command.
        parts (list[str | PathSpec]): the line's words, name first.
        registry (MountRegistry): the mounts.
        files (Files): the session's files.
        session (SessionState): the session.
    """
    shared = shared_reading(cmd_name, parts, session.cwd)
    if shared is None:
        return None
    reader = reader_of(files)
    owners: dict[str, MountEntry] = {}
    unseen = False
    for path in shared.paths:
        if path.walk_error is not None or is_stdin(path):
            continue
        if not reader.visible(path):
            # Not there for the session, so on none of these mounts.
            unseen = True
            continue
        prefix = reader.mount_of(path)
        mount = (
            None
            if prefix is None
            else registry.try_mount_for_prefix(prefix, include_hidden=True)
        )
        if mount is not None:
            owners[mount.prefix] = mount
    if len(owners) + unseen < 2 and not _should_fan_out(
        cmd_name, shared.paths, parts, session.cwd, registry, vfs=files
    ):
        return None
    if (
        cmd_name == "ls"
        and len(shared.paths) > 1
        and not lists_apart(shared.flag_kwargs)
    ):
        return None
    if is_search_command(cmd_name) and not searches_apart(
        cmd_name, shared.flag_kwargs
    ):
        return None
    if any(
        mount.own_grammar(cmd_name) is None
        and not is_builtin_grammar(cmd_name, mount.spec_for(cmd_name))
        for mount in owners.values()
    ):
        return None
    alike = read_alike(cmd_name, parts, shared, owners.values(), session.cwd)
    if isinstance(alike, tuple):
        return alike
    return shared if alike else None


async def _validate_search_grammar(
    name: str,
    parsed: ParsedCommand,
    registry: MountRegistry,
    files: Files,
    composed: bool,
) -> None:
    """Probe explicit targets under the admission and VFS policies. A stat
    that fails decides nothing here: the search meets the same failure and
    reports it.

    Args:
        name (str): search command.
        parsed (ParsedCommand): invocation parsed with the builtin grammar.
        registry (MountRegistry): registrations for the visible owners.
        files (Files): session-filtered namespace and dispatcher.
        composed (bool): the mounts with their own command read the line as
            the builtin's grammar does.
    """
    reader = reader_of(files)
    stat = vfs_stat_path(files, preserve_loop=True)
    assert stat is not None
    passes: tuple[type[BaseException], ...] = (
        IncompatibleSearchGrammar,
        UsageError,
        *mount_voice(name, parsed.paths).passes,
    )
    for target in parsed.paths:
        if (
            target.walk_error is not None
            or (target.pattern and not target.resolved)
            or is_stdin(target)
            or not reader.visible(target)
        ):
            continue
        owner = reader.mount_of(target)
        mount = (
            registry.try_mount_for_prefix(owner) if owner is not None else None
        )
        if mount is None or (composed and mount.own_grammar(name)):
            continue
        try:
            await mount.validate_search_grammar(
                name, target, parsed.flag_kwargs, stat
            )
        except passes:
            raise
        except Exception:
            logging.getLogger(__name__).debug(
                "%s target metadata unavailable", name, exc_info=True
            )


async def handle_command(
    deps: ExecuteNodeDeps,
    execute_node: ExecuteNodeFn,
    command: ResolvedCommand[HandlerTarget],
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Execute a simple command.

    Parts are already classified: strings for text,
    PathSpec for paths. Dispatches to mount.run_command. The value's
    ``execute_fn`` runs a line in the session, which is how find's
    ``-exec`` runs its command, and its ``sink`` is where a function
    body writes its statements.

    Args:
        deps (ExecuteNodeDeps): what the command runs against.
        execute_node (ExecuteNodeFn): the node recursion, for a
            function body.
        command (ResolvedCommand[HandlerTarget]): the classified words
            and selected worker.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream.
        call_stack (CallStack | None): shell call stack.
    """
    dispatch = deps.dispatch
    registry = deps.registry
    job_table = deps.job_table
    namespace = deps.namespace
    execute_fn = deps.execute_fn
    sink = deps.sink
    session = context.session
    parts = command.argv.words
    target = command.target
    if not parts:
        return None, IOResult(), ExecutionNode(command="", exit_code=0)

    view = session_view(session, diagnostics=context.frame.diagnostics)
    cmd_name = command.argv.name
    cmd_str = " ".join(
        p.virtual if isinstance(p, PathSpec) else p for p in parts
    )
    follow = operand_follow(
        namespace.session_links(session),
        dispatch,
        cmd_name,
        parts,
        session.cwd,
    )

    if isinstance(target, WorkerTarget):
        text_parts = [
            (p.raw_path or p.virtual) if isinstance(p, PathSpec) else p
            for p in parts
        ]
        return await target.handler(job_table, text_parts, session, view)

    if isinstance(target, FunctionTarget):
        return await run_shell_function(
            deps,
            execute_node,
            cmd_name,
            target,
            parts,
            context,
            stdin,
            call_stack,
        )

    if target is Consumer.UNKNOWN:
        shown = session.vars.shell.shown(cmd_name)
        lead, why, _ = missing_program(shown)
        # With PATH empty or unset bash looks the name up where it is,
        # as the file it would be there, and finds no such file.
        if current_caller().exec_failure is None and not visible_env(
            session
        ).get("PATH"):
            why = ENOENT_REASON
        err = encode_text(f"{lead}: {why}\n")
        return _failed(cmd_str, NOT_FOUND_STATUS, err)

    dispatch = made_by_command(dispatch)
    files = Files(
        dispatch,
        namespace.readers(lambda _session: session.visibility),
        follow=follow,
        log_ops=False,
    )

    def cli_context() -> CLIContext:
        return CLIContext(
            shell=nested_shell(execute_fn, session.session_id),
            ids=registry.ids,
            vfs=files,
            session=view,
            processes=registry.session_processes(session)
            if registry.session_processes is not None
            else None,
        )

    # Installed CLIs: dispatch by name, never by operand path. Sits
    # below functions (a user can wrap an installed CLI, bash-style)
    # and above every mount branch (a CLI consults no mount). A CLI that
    # works on files rather than an API (`git`) reaches them through
    # `ctx.vfs`, the session's files made by the command; the rest
    # never look.
    if isinstance(target, CliTarget):
        cli_install = target.install
        return await handle_cli(
            cli_install,
            parts,
            session,
            stdin,
            replace(
                cli_context(),
                entries=registry.runtime_entries,
                settle=registry.settle,
            ),
            drop_caches=(
                functools.partial(registry.drop_caches, cli_install.client)
                if reaches_service(cli_install.cli)
                else None
            ),
        )

    # A wrapper execs the program it names, past every function and CLI;
    # the session's command trees judge the name it typed.
    if not isinstance(target, MountTarget):
        assert_never(target)
    if target.wrapper is not None:
        cmd_name, option = target.wrapper
        parts = [cmd_name, option, *parts[1:]]
    parts = followed_stdin(
        await walked_stdin(
            parts,
            stdin,
            functools.partial(dispatch_stat, dispatch),
            namespace.session_links(session).follow,
        ),
        stdin,
        line_facts(cmd_name, parts, session.cwd).follows
        if cmd_name in STDIN_FOLLOWERS
        else Follow.NONE,
    )

    async def run_tree(
        mount: MountEntry, cli: CLI, prepared_leaf: LeafCall | None = None
    ) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
        try:
            await mount.ensure_ready()
        except Exception as exc:
            return _failed_to_mount(cmd_name, cmd_str, [], exc)
        return await handle_mount_cli(
            mount,
            cli,
            parts,
            session,
            stdin,
            cli_context(),
            registry.try_mount_for,
            follow,
            prepared_leaf,
        )

    # A command tree a mount serves runs by name on that mount, like an
    # installed CLI: its walk, not a spec parse, reads the words, so it
    # sits ahead of the help, cross-mount and flag-parsing branches below,
    # and of the operand a bare ls, du, tree, find or grep implies.
    tree_mount = registry.invocation_mount(
        cmd_name,
        [],
        session.cwd,
        spelled_words(parts[1:]),
        session_access(session),
    )
    tree = tree_mount.cli_for(cmd_name) if tree_mount is not None else None
    prepared_leaf = None
    if tree_mount is not None and isinstance(tree, CLI):
        walked = await walk_leaf(cmd_name, tree, parts, session, files)
        if not isinstance(walked, LeafCall) and walked[1].exit_code == 0:
            return walked
        try:
            selected = registry.execution_mount(
                cmd_name,
                [],
                session.cwd,
                spelled_words(parts[1:]),
                session_access(session),
            )
        except MountCommandAmbiguous as exc:
            err = encode_text(f"{exc}\n")
            return _failed(cmd_str, 1, err)
        if selected is not None:
            if not isinstance(walked, LeafCall):
                return walked
            prepared_leaf = walked if selected is tree_mount else None
            tree_mount = selected
            tree = tree_mount.cli_for(cmd_name)
    if tree_mount is not None and isinstance(tree, CLI):
        return await run_tree(tree_mount, tree, prepared_leaf)

    # A mount may register its own command under a builtin's name. The
    # steps below that read the line with the builtin's grammar then skip
    # a line whose operands (or cwd) pick such a mount, as resolve_mount
    # picks it, and the line routes by those operands alone. Only a word
    # classified as a path in a path operand slot picks one: not a file an
    # option reads (`grep -f`), a pattern, or a word the cwd's spec left
    # as text.
    search_grammar = command.argv.search_grammar
    reader = reader_of(files)
    operands = [
        s
        for s in operand_paths(cmd_name, parts[1:], session.cwd)
        if s.walk_error != "ENOENT"
        and (search_grammar is None or reader.visible(s))
    ]
    # Admission fixes the grammar, but the followed operands choose where
    # a builtin search runs.
    mixed_search = search_grammar is not None and (
        search_grammar.mixed_search
        or (
            is_builtin_grammar(cmd_name, search_grammar.spec)
            and operands_span_mounts(
                routable_scopes(cmd_name, operands), reader
            )
        )
    )
    # These ask every owner for its grammar, so a path the session does not
    # see picks no mount for the others.
    binding = operands
    if cmd_name in {"cat", "ls", "stat"}:
        binding = [s for s in operands if reader.visible(s)] or operands
    own_mount = (
        search_grammar.search_mount
        if search_grammar is not None
        and search_grammar.search_mount is not None
        else registry.invocation_mount(
            cmd_name,
            binding,
            session.cwd,
            spelled_words(parts[1:]),
            session_access(session),
        )
    )
    own_spec = (
        search_grammar.spec
        if search_grammar is not None
        else own_mount.spec_for(cmd_name)
        if own_mount is not None
        else None
    )
    overrides_builtin_grammar = (
        not mixed_search
        and cmd_name in SPECS
        and own_spec is not None
        and not is_builtin_grammar(cmd_name, own_spec)
    )
    composed: ParsedCommand | None = None
    hidden_operand = False
    implied = parts
    if cmd_name in CWD_DEFAULT_RAW:
        operand = default_cwd_operand(
            parts, cmd_name, registry, session.cwd, stdin
        )
        if operand is not None:
            # Where GNU's implied `.` sits: after the pattern for
            # grep/rg (the first positional is the pattern), right
            # after the command name for find/tree/du/ls (find's
            # expression tokens must stay behind the path).
            if is_search_command(cmd_name):
                implied = [*parts, operand]
            else:
                implied = [parts[0], operand, *parts[1:]]
    if cmd_name in _COMPOSES_OWN and any(
        reads_apart(registry, files, cmd_name, s.virtual)
        for s in implied[1:]
        if isinstance(s, PathSpec)
    ):
        reading = _composed_reading(
            cmd_name, implied, registry, files, session
        )
        if isinstance(reading, tuple):
            refusal_msg, code = reading
            return _failed(cmd_str, code, refusal_msg)
        composed = reading
        overrides_builtin_grammar &= composed is None
        # Dispatch a hidden operand separately even when all operands
        # belong to one mount. Its handler must only see visible paths.
        hidden_operand = composed is not None and any(
            path.walk_error is None
            and not is_stdin(path)
            and not reader.visible(path)
            for path in composed.paths
        )
    elif not overrides_builtin_grammar and cmd_name in _RUNS_EACH:
        hidden_operand = _hides_beside(
            registry,
            reader,
            cmd_name,
            routable_scopes(
                cmd_name, operand_paths(cmd_name, parts[1:], session.cwd)
            ),
        )
    mixed_search |= hidden_operand and is_search_command(cmd_name)
    if not overrides_builtin_grammar:
        parts = implied

    # Cross-mount: paths span different mounts (e.g. cp /ram/a /disk/b).
    # Use dispatch to read/write across mounts directly.
    path_scopes = [p for p in parts[1:] if isinstance(p, PathSpec)]
    raw_argv = [p.virtual if isinstance(p, PathSpec) else p for p in parts[1:]]
    # --help and --version answer from the package, never from a backend,
    # so they are served before mount permission checks and cross-mount
    # routing: otherwise `rm --version /ro/x` hits the read-only refusal,
    # `cat --version /ram/a /disk/b` parses against the shared spec,
    # which carries no injected --version, and fails as an unknown
    # option, and `mv --help /ram/a /disk/b` reaches the cross-mount
    # relay, which bypasses the registered wrapper that answers help and
    # MOVED THE FILE instead of printing the page.
    cmd_mount = own_mount or registry.mount_for_command(cmd_name)
    cmd_spec = (
        search_grammar.spec
        if search_grammar is not None
        else cmd_mount.spec_for(cmd_name)
        if cmd_mount
        else None
    )
    standard_out = standard_request(cmd_name, cmd_spec, raw_argv)
    if standard_out is not None:
        return await _standard_answer(
            cmd_name, cmd_str, cmd_spec, standard_out, parts, session
        )

    # A followed link can retarget a local search. For a file command
    # spanning mounts, check every owner before a native run or relay
    # can consume the first operand under the wrong grammar.
    grammar_targets: list[PathSpec] = []
    if (
        composed is None
        and search_grammar is not None
        and search_grammar.search_mount is not None
        and not mixed_search
        and not overrides_builtin_grammar
    ):
        grammar_targets = [p for p in operands if not is_stdin(p)]
    elif (
        composed is None
        and cmd_name in {"cat", "ls", "stat"}
        and len(operands) > 1
    ):
        targets = routable_scopes(cmd_name, operands)
        if operands_span_mounts(targets, reader):
            grammar_targets = targets
    for operand in grammar_targets:
        if operand.walk_error is not None:
            continue
        prefix = reader.mount_of(operand)
        if prefix is None:
            continue
        owner = registry.try_mount_for_prefix(prefix)
        if owner is None or (
            search_grammar is not None and owner is search_grammar.search_mount
        ):
            continue
        spec = owner.spec_for(cmd_name)
        if spec is not None and not is_builtin_grammar(cmd_name, spec):
            error = IncompatibleSearchGrammar(
                cmd_name, operand.raw_path or operand.virtual
            )
            return _failed(cmd_str, 2, encode_text(f"{error}\n"))

    prepared: ParsedCommand | None = composed
    if (
        not overrides_builtin_grammar
        and cmd_name in ("cp", "mv")
        and cmd_spec is not None
    ):
        # An attached -t has no operand for the shell to follow. Resolve
        # the directory before routing so the transfer uses its mount.
        prepared = parse_flags(parts[1:], cmd_spec, cmd_name, session.cwd)
        path_scopes = prepared.paths
        destination = prepared.flag_kwargs.get("target_directory")
        if namespace.nodes and isinstance(destination, PathSpec):
            prepared.flag_kwargs["target_directory"] = follow_paths(
                namespace.session_links(session), [destination]
            )[0]
    if not overrides_builtin_grammar and cmd_name in PROGRAM_FILE_COMMANDS:
        candidate = composed or parse_flags(
            parts[1:],
            cmd_spec
            if mixed_search
            else registered_spec(cmd_name, SPECS[cmd_name]),
            cmd_name,
            session.cwd,
        )
        composed_search = mixed_search or (
            is_search_command(cmd_name)
            and _should_fan_out(
                cmd_name,
                candidate.paths,
                parts,
                session.cwd,
                registry,
                vfs=files,
            )
        )
        type_list = (
            mixed_search
            and cmd_name == "rg"
            and FlagView(candidate.flag_kwargs, spec=SPECS[cmd_name]).as_bool(
                "type_list"
            )
        )
        has_program_files = bool(
            program_files(cmd_name, candidate.flag_kwargs)
        )
        if composed_search or has_program_files:
            prepared = candidate
            refusal = option_error(cmd_name, prepared)
            if refusal is not None:
                program_msg, code = refusal
                return _failed(cmd_str, code, program_msg)
            path_scopes = prepared.paths
        if composed_search and not type_list:
            if (
                invalid := value_refusal(cmd_name, candidate.flag_kwargs)
            ) is not None:
                return (
                    None,
                    invalid,
                    await exec_node(cmd_str, invalid, path_scopes),
                )
            try:
                await _validate_search_grammar(
                    cmd_name, candidate, registry, files, composed is not None
                )
            except IncompatibleSearchGrammar as exc:
                return _failed(cmd_str, 2, encode_text(f"{exc}\n"))
        if has_program_files:
            assert prepared is not None
            original = ProgramInput(prepared.flag_kwargs)

            def capture_stdin(data: bytes) -> None:
                original.stdin = data

            try:
                result = await prepare_program(
                    cmd_name,
                    prepared.texts,
                    prepared.flag_kwargs,
                    stdin,
                    dispatch,
                    prepared.paths,
                    capture_stdin if composed_search else None,
                )
            except Exception as exc:
                return _failed_before_run(
                    cmd_name, cmd_str, prepared.paths, exc
                )
            program_texts, program_flags, stdin, program_error = result
            if program_error is not None:
                return (
                    None,
                    program_error,
                    await exec_node(cmd_str, program_error, prepared.paths),
                )
            prepared = replace(
                prepared,
                texts=program_texts,
                flag_kwargs=program_flags,
                before_program=original,
            )

    routing_scopes, flag_scopes = (
        (operands, [])
        if overrides_builtin_grammar
        else _routed_scopes(
            cmd_name,
            cmd_mount,
            raw_argv,
            parts,
            path_scopes,
            prepared,
            session,
        )
    )
    if search_grammar is not None:
        routing_scopes = [p for p in routing_scopes if reader.visible(p)]

    find_expr: FindExpr | None = None
    if not overrides_builtin_grammar and cmd_name == "find":
        found = await _bound_find(
            cmd_str,
            parts,
            context,
            registry,
            dispatch,
            namespace,
            execute_fn,
            view,
            stdin,
            sink,
        )
        if not isinstance(found, FindExpr):
            return found
        find_expr = found

    # Path-valued flags count: `cp -t /other/mount/dir src` spans mounts
    # exactly like a positional destination would.
    if (
        hidden_operand
        or mixed_search
        or (
            not is_search_command(cmd_name)
            and not overrides_builtin_grammar
            and is_cross_mount(
                cmd_name,
                _operand_mounts(registry, cmd_name, routing_scopes),
                flag_scopes,
            )
        )
    ):
        return await _run_cross_mount(
            cmd_name,
            cmd_str,
            parts,
            raw_argv,
            path_scopes,
            context,
            registry,
            dispatch,
            namespace,
            execute_fn,
            files,
            view,
            follow,
            cmd_mount,
            prepared,
            find_expr,
            stdin,
            sink,
            job_table.processes if job_table is not None else None,
            producer_scopes=routing_scopes
            if cmd_name in ("cp", "mv")
            else path_scopes,
            builtin_search=mixed_search,
            operand_origin=command.operand_origin,
        )

    span_reader = (
        reader if search_grammar is not None and not mixed_search else None
    )
    visible_routing = (
        routing_scopes
        if span_reader is None
        else [
            path
            for path in routing_scopes
            if span_reader.visible(path)
            and span_reader.mount_of(path) is not None
        ]
    )
    spanning = _spanning(
        cmd_name,
        cmd_str,
        registry,
        visible_routing,
        own_mount if overrides_builtin_grammar else None,
        own_spec,
        parts,
        session,
        span_reader,
    )
    if spanning is not None:
        return spanning

    mount: MountEntry | None
    try:
        if (
            overrides_builtin_grammar
            and search_grammar is not None
            and search_grammar.search_mount is not None
        ):
            mount = search_grammar.search_mount
            await mount.ensure_ready()
        else:
            mount = await registry.resolve_mount(
                cmd_name,
                visible_routing,
                session.cwd,
                spelled_words(parts[1:]),
                session_access(session),
            )
    except (MountCommandUnsupported, MountCommandAmbiguous) as exc:
        err = encode_text(f"{exc}\n")
        return _failed(cmd_str, failure_exit_code(cmd_name), err)
    except Exception as exc:
        return _failed_to_mount(cmd_name, cmd_str, path_scopes, exc)
    if mount is None:
        return (
            None,
            IOResult(
                exit_code=NOT_FOUND_STATUS,
                stderr=encode_text(
                    f"{shell_voice()}{cmd_name}: command not found"
                ),
            ),
            ExecutionNode(command=cmd_str, exit_code=NOT_FOUND_STATUS),
        )

    selected_tree = mount.cli_for(cmd_name)
    if selected_tree is not None:
        return await run_tree(mount, selected_tree)

    return await _run_single_mount(
        cmd_name,
        cmd_str,
        parts,
        raw_argv,
        mount,
        context,
        registry,
        dispatch,
        namespace,
        execute_fn,
        files,
        view,
        follow,
        overrides_builtin_grammar,
        prepared,
        find_expr,
        stdin,
        sink,
        job_table.processes if job_table is not None else None,
        operand_origin=command.operand_origin,
    )
