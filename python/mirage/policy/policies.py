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
import errno
import inspect
import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import fields, replace
from typing import Any, TypeVar, overload

from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.usage import operand_exit_code
from mirage.context.session_context import (
    Caller,
    CallerToken,
    current_caller,
    reset_caller,
    set_explaining,
)
from mirage.errors.fs import eacces, erofs
from mirage.errors.posix import posix_errno, posix_phrase
from mirage.errors.render import fs_error_line
from mirage.errors.types import CommandTimeoutError, FsCondition
from mirage.observe.context import command_records
from mirage.policy.base import Policy
from mirage.policy.builtin.mount_mode import MountModePolicy
from mirage.policy.builtin.mount_root import MountRootPolicy
from mirage.policy.builtin.output_cap import LINE_NAME
from mirage.policy.builtin.permissions import PermissionsPolicy
from mirage.policy.composition import (
    Composition,
    CompositionResult,
    compose_settled,
)
from mirage.policy.decisions import Decisions, op_question
from mirage.policy.errors import Explained, PolicyDenied
from mirage.policy.match.decide import source_of
from mirage.policy.match.rule import operand_paths
from mirage.policy.mixin import CommandScopedMixin, SessionScopedMixin
from mirage.policy.types import (
    VALIDITY,
    Abandoned,
    Ask,
    Claimant,
    CommandContext,
    CommandResultContext,
    Deny,
    DryRun,
    ExecuteResultContext,
    LineSelector,
    NetworkContext,
    NetworkResultContext,
    Outcome,
    Pending,
    PolicyCaller,
    Route,
    RouteContext,
    VfsContext,
    VfsExplanation,
    VfsResultContext,
    WorkspaceContext,
    policy_caller,
)
from mirage.shell.bytes import encode_text
from mirage.shell.constants import CANNOT_EXECUTE_STATUS
from mirage.types import (
    FileType,
    Limit,
    MountMode,
    PathSpec,
    PolicyDecision,
    VfsCall,
)
from mirage.utils.abort import MirageAbortError
from mirage.view.types import FileView, SessionView
from mirage.workspace.session.session import SessionState

logger = logging.getLogger(__name__)

MethodContext = (
    CommandContext
    | RouteContext
    | VfsContext
    | VfsResultContext
    | ExecuteResultContext
    | WorkspaceContext
    | NetworkContext
)


def render_deny(subject: str, deny: Deny | Pending) -> tuple[bytes, int]:
    """The command plane's rendering of a refusal: stderr and exit code.

    The one place the outcome table for that plane is written down, so
    a document rule and a coded policy print alike, and the policy's
    reason is never mixed into what the terminal says: a Deny, or an
    unanswered ask, is bash's own ``<subject>: Permission denied`` at
    126, so stderr never tells an agent whether a retry might pass; a
    Deny about a path is the command's own GNU line for that path and
    EACCES; each leaves the reason (and an ask's id) on the result's
    ``decision`` record. A Deny carrying an error keeps
    ``<subject>: <reason>``, because there the reason is the diagnostic
    a built-in worded in POSIX's terms. A path or an error exits at the
    command's operand-refusal code (1, tar 2).

    Args:
        subject (str): the command name (or ``line`` at the boundary).
        deny (Deny | Pending): the action, or the decisions' open question.
    """
    if isinstance(deny, Deny) and deny.path is not None:
        line = fs_error_line(subject, deny.path, eacces(deny.path))
        return encode_text(line), operand_exit_code(subject)
    if isinstance(deny, Deny) and deny.error is not None:
        line = f"{subject}: {deny.reason}\n"
        return encode_text(line), operand_exit_code(subject)
    return encode_text(
        f"{subject}: Permission denied\n"
    ), CANNOT_EXECUTE_STATUS


async def render_command_deny(
    subject: str, deny: Deny | Pending, ctx: CommandContext
) -> tuple[bytes, int]:
    """``render_deny`` for a refused command whose context is at hand.

    A Deny about a cp or mv operand says what GNU says when the step
    that operand's role takes is refused, which the bare path line
    does not: the context says which operand is a source and which the
    target, and its file view whether each is a directory. Every other
    refusal renders as ``render_deny`` renders it.

    Args:
        subject (str): the command name.
        deny (Deny | Pending): the action, or the decisions' open question.
        ctx (CommandContext): the refused command.
    """
    if isinstance(deny, Deny) and deny.path is not None:
        lines = await transfer_lines(subject, deny.path, ctx)
        if lines is not None:
            return encode_text(lines), operand_exit_code(subject)
    return render_deny(subject, deny)


async def transfer_lines(
    subject: str, path: str, ctx: CommandContext
) -> str | None:
    """GNU's lines for the cp or mv operand a path deny names; None for
    another command, or a path that is none of its operands.

    The deny lands before the command touches a file, so each line is
    the one GNU prints when that operand's step is refused: cp opens a
    source file for reading, reads a source directory and creates each
    copy, and mv moves each source onto its target, or swaps the two
    under ``--exchange``. A target given by ``-t``, after more than one
    source or that is a directory takes each source by its base name,
    unless ``-T``. A source named ``.`` or ``..``, or a link cp copies
    as a link, keeps ``render_deny``'s line: GNU's there depends on what
    the directory or the link holds.

    Args:
        subject (str): the command name.
        path (str): the operand the deny names.
        ctx (CommandContext): the refused command.
    """
    if subject not in ("cp", "mv"):
        return None
    spec = SPECS[subject]
    parsed = parse_command(spec, list(ctx.argv), ctx.cwd, subject)
    flags = FlagView(parse_to_kwargs(parsed), spec=spec)
    named = ctx.move_target
    operands = operand_paths(ctx)
    directory = next(
        (
            p
            for p in ctx.paths
            if named is not None and named in (p.raw_path, p.virtual)
        ),
        None,
    )
    if directory is not None:
        sources, target = operands, directory
    elif len(operands) > 1:
        sources, target = operands[:-1], operands[-1]
    else:
        return None
    named_source = next(
        (s for s in sources if path in (s.raw_path, s.virtual)), None
    )
    if named_source is not None:
        refused = [named_source]
    elif path in (target.raw_path, target.virtual):
        refused = list(sources)
    else:
        return None
    typed_target = parsed.raw_path_flags.get("target_directory")
    goal = (
        typed_target
        if directory is not None and isinstance(typed_target, str)
        else target.raw_path or target.virtual
    )
    into = directory is not None or (
        not flags.as_bool("no_target_directory")
        and (
            len(sources) > 1
            or await _file_type(ctx, target) == FileType.DIRECTORY
        )
    )

    def landing(name: str) -> str:
        if not into:
            return goal
        return f"{goal.rstrip('/')}/{name.rstrip('/').rsplit('/', 1)[-1]}"

    recursive = subject == "cp" and (
        flags.as_bool("recursive") or flags.as_bool("archive")
    )
    typed = (
        flags.typed_order("dereference", "no_dereference", "H", "d", "archive")
        if subject == "cp"
        else []
    )
    follows = typed[-1] in ("dereference", "H") if typed else not recursive
    exchange = subject == "mv" and flags.as_bool("exchange")
    lines = []
    for src in refused:
        shown = src.raw_path or src.virtual
        if shown.rstrip("/").rsplit("/", 1)[-1] in (".", ".."):
            return None
        if exchange:
            line = f"cannot exchange '{shown}' and '{landing(shown)}'"
        elif subject == "mv":
            line = f"cannot move '{shown}' to '{landing(shown)}'"
        elif (
            not follows
            and await _file_type(ctx, src, nofollow=True) == FileType.SYMLINK
        ):
            return None
        elif await _file_type(ctx, src) != FileType.DIRECTORY:
            line = (
                f"cannot open '{shown}' for reading"
                if named_source is not None
                else f"cannot create regular file '{landing(shown)}'"
            )
        elif not recursive:
            lines.append(
                f"cp: -r not specified; omitting directory '{shown}'\n"
            )
            continue
        else:
            line = (
                f"cannot access '{shown}'"
                if named_source is not None
                else f"cannot create directory '{landing(shown)}'"
            )
        lines.append(f"{subject}: {line}: Permission denied\n")
    return "".join(lines)


async def _file_type(
    ctx: CommandContext, operand: PathSpec, nofollow: bool = False
) -> FileType | None:
    if ctx.vfs is None:
        return None
    token = set_explaining(DryRun.DECIDING)
    try:
        found = await ctx.vfs.stat(operand, nofollow=nofollow)
    except Exception as exc:
        logger.debug(
            "no stat for refused operand %s: %s", operand.virtual, exc
        )
        return None
    finally:
        reset_caller(token)
    return found.type


def decision_of(action: Deny | Pending) -> PolicyDecision | None:
    """The record a refused result carries beside its bash-voiced stderr.

    None for a Deny carrying an error: that is the filesystem's own
    failure (a busy mount root, a name that exists), whose stderr line
    already says everything, so no policy refusal is recorded.

    Args:
        action (Deny | Pending): what the command plane refused with.
    """
    if isinstance(action, Deny) and action.error is not None:
        return None
    if isinstance(action, Pending):
        return PolicyDecision(
            kind="pending", reason=action.reason, ask_id=action.id
        )
    return PolicyDecision(
        kind="failed" if action.failed else "deny",
        reason=action.reason,
        policy=action.policy,
        matched=action.matched,
    )


def policy_denied(
    action: Deny | Pending,
    filename: str,
    strerror: str = posix_phrase(FsCondition.EACCES),
    caller: Caller | None = None,
) -> PolicyDenied:
    """The error an entry point raises for a policy's Deny, or for a question
    the host has not answered, its record noted for the line running it.

    The error says what the terminal would, EACCES and ``strerror``;
    the reason (or the ask id the agent quotes) rides the record, on the
    error for a caller that catches it and on the line's result for one
    that only reads what a command printed.

    Args:
        action (Deny | Pending): the policy's refusal or the decisions'
            answer.
        filename (str): the path or name refused.
        strerror (str): the terminal's words, ``Permission denied``
            unless the entry point words its own.
        caller (Caller | None): who was refused, whose line notes the
            record; None for the caller bound here.
    """
    decision = decision_of(action)
    sink = (caller if caller is not None else current_caller()).refusals
    if decision is not None and sink is not None:
        sink(decision)
    return PolicyDenied(
        posix_errno(FsCondition.EACCES), strerror, filename, decision=decision
    )


_T = TypeVar("_T")


async def _apart(answer: Awaitable[_T]) -> _T:
    """A VFS call's policy answer, the policy's own reads recorded apart.

    They still reach the decisions, but they are no records of the call
    being judged: counted as its, they would pass for the call's own
    record (a RAM unlink records none, so the facade records it) and be
    charged to the command the call runs in.

    Args:
        answer (Awaitable[_T]): the policies' answer, not yet awaited.
    """
    with command_records(own=True):
        return await answer


async def pre_vfs_gate(
    policies: "Policies",
    call: VfsCall,
    path: PathSpec,
    write: bool,
    prefix: str,
    session_id: str = "",
    *,
    mode: MountMode | None = None,
    decisions: Decisions | None = None,
    final: bool = True,
    caller: Caller | None = None,
    machine: str | None = None,
) -> None:
    """Fire pre_vfs at a dispatcher; a Deny becomes EACCES.

    The one seam helper both entry points (``ws.vfs`` and the dispatcher)
    call, so a refusal is byte-identical however the mount is reached:
    PermissionError with errno EACCES and the virtual path as filename,
    which the shell renders as "<cmd>: <path>: Permission denied" and
    FUSE translates to -EACCES. Commands and runtimes pass the same
    file gates. A policy method's own read meets the hides, path rules
    and mount mode alone; its write is refused. An Ask is a question only
    where no line is running and the entry
    point holds the decisions (a file tool, the host's facade): they
    answer it from a standing grant or record it, and an unanswered
    one refuses with the ask id on the record. Inside a line an Ask
    refuses like a deny, since the line was admitted without it.

    The chain runs only where it can speak: when some policy will answer
    ``pre_vfs`` for this session (``Policies.wants_for``, asked on every
    call, so a policy added or a program a session's profile gains later
    is judged from the next op), or for a write on a mount with a mode,
    which the mount mode answers alone.

    Args:
        policies (Policies): the workspace's admission policies.
        call (VfsCall): the function called; a destination's with
            ``creates`` set.
        path (PathSpec): the resolved virtual path.
        write (bool): whether the call mutates this path.
        prefix (str): the owning mount's prefix.
        session_id (str): the session the dispatcher serves, empty for the
            unbound host view.
        mode (MountMode | None): the owning mount's mode, judged by the
            mount-mode built-in; None at an entry point that judges it itself.
        decisions (Decisions | None): the decisions, None at an
            entry point that cannot ask.
        final (bool): the op's last gate; False for a rename's source,
            whose destination is gated next.
        caller (Caller | None): who makes the call; None for the caller
            bound here.
        machine (str | None): the machine the owning mount says the call
            acts on (``VFS.call_machine``).

    Raises:
        Explained: in a dry run (``explaining``), once the gate's answer
            is noted and the op would refuse or has no gate left: the
            entry point stops before any backend or cache is touched.
        ReadOnlyError: a write a policy makes while it decides a dry
            run's op, which the dry run may not let change anything (an
            ask its read meets reads the decisions and records nothing).
    """
    if caller is None:
        caller = current_caller()
    trace = caller.explaining
    line = caller.refusals is not None
    if isinstance(trace, list):
        ctx = VfsContext(
            call=call,
            path=path,
            write=write,
            prefix=prefix,
            session_id=session_id,
            mode=mode,
            caller=policy_caller(caller.session, policies.account),
            machine=machine,
        )
        token = set_explaining(DryRun.DECIDING)
        try:
            noted = await _apart(_explained_op(policies, ctx, decisions, line))
        finally:
            reset_caller(token)
        trace.append(noted)
        if final or noted.error:
            raise Explained()
        return
    if trace is DryRun.DECIDING:
        if write:
            raise erofs(path.virtual)
        return
    wants = await policies.wants_for("pre_vfs", session_id)
    if not (wants or (write and mode is not None)):
        return
    ctx = VfsContext(
        call=call,
        path=path,
        write=write,
        prefix=prefix,
        session_id=session_id,
        mode=mode,
        caller=policy_caller(caller.session, policies.account),
        machine=machine,
    )
    answer = await _apart(policies.pre_vfs(ctx, rules_only=not wants))
    await _refuse_op(ctx, answer, None if line else decisions, caller)


async def _refuse_op(
    ctx: VfsContext,
    answer: Deny | Ask | None,
    decisions: Decisions | None,
    caller: Caller,
) -> None:
    if isinstance(answer, Ask):
        if decisions is None:
            raise policy_denied(
                Deny(answer.reason), ctx.path.virtual, caller=caller
            )
        refused = await decisions.resolve_op(ctx, answer, caller)
    else:
        refused = answer
    if isinstance(refused, Deny) and refused.error is not None:
        raise refused.error
    if refused is not None:
        raise policy_denied(refused, ctx.path.virtual, caller=caller)


async def _explained_op(
    policies: "Policies",
    ctx: VfsContext,
    decisions: Decisions | None,
    line: bool,
) -> VfsExplanation:
    """What the gate would answer one VFS call, as ``pre_vfs_gate``
    decides it and without its consequences: every policy's answer, the
    one that wins, and the error the entry point would raise. A question reads
    the decisions' settled records and records nothing.

    Args:
        policies (Policies): the workspace's admission policies.
        ctx (VfsContext): the call the gate sees.
        decisions (Decisions | None): the decisions, None at an
            entry point that cannot ask.
        line (bool): whether the call is a running line's, which asks
            no question.
    """
    said = await policies.answers("pre_vfs", ctx)
    answers = tuple(a for a in said if isinstance(a, (Deny, Ask)))
    winner = settled(answers)
    base = VfsExplanation(
        call=ctx.call.name, paths=(ctx.path.virtual,), answers=answers
    )
    if winner is None:
        return base
    action: Deny | Pending | None = (
        winner if isinstance(winner, Deny) else None
    )
    if isinstance(winner, Ask):
        action = (
            Deny(winner.reason, policy=winner.policy)
            if decisions is None or line
            else decisions.held_op(ctx, winner)
        )
    decided = replace(
        base,
        outcome=Outcome.ASK if isinstance(winner, Ask) else Outcome.DENY,
        reason=winner.reason,
        source="" if winner.rule is None else source_of(winner.rule),
    )
    if action is None:
        return decided
    error = action.error if isinstance(action, Deny) else None
    return replace(
        decided,
        decision=None if error is not None else decision_of(action),
        error=errno.errorcode.get(
            error.errno if error is not None and error.errno else errno.EACCES,
            "EACCES",
        ),
    )


async def post_vfs_gate(
    policies: "Policies",
    call: VfsCall,
    path: PathSpec,
    write: bool,
    prefix: str,
    result: Any,
    session_id: str = "",
    *,
    mode: MountMode | None = None,
    decisions: Decisions | None = None,
    caller: Caller | None = None,
    machine: str | None = None,
) -> None:
    """Fire post_vfs at a dispatcher; a Deny, or an Ask the host has not
    approved, drops the result with EACCES.

    Nothing cuts what a call returns: a call that asks for a range, as
    a kernel or protocol mount does, must get it whole. Commands and
    runtimes pass the same gate; a policy method's own read is exempt.

    Args:
        policies (Policies): the workspace's admission policies.
        call (VfsCall): the function called.
        path (PathSpec): the resolved virtual path.
        write (bool): whether the call mutated this path.
        prefix (str): the owning mount's prefix.
        result (Any): the op's raw result, offered to the methods.
        session_id (str): the session the dispatcher serves.
        mode (MountMode | None): the owning mount's mode, as pre_vfs saw
            it.
        decisions (Decisions | None): the decisions, None at an
            entry point that cannot ask.
        caller (Caller | None): who made the call; None for the caller
            bound here.
        machine (str | None): the machine the owning mount said the call
            acts on, as pre_vfs saw it.
    """
    if caller is None:
        caller = current_caller()
    if caller.explaining is DryRun.DECIDING or not await policies.wants_for(
        "post_vfs", session_id
    ):
        return None
    ctx = VfsResultContext(
        call=call,
        path=path,
        write=write,
        prefix=prefix,
        session_id=session_id,
        mode=mode,
        caller=policy_caller(caller.session, policies.account),
        machine=machine,
        result=result,
    )
    await _refuse_op(
        ctx,
        await _apart(policies.post_vfs(ctx)),
        None if caller.refusals is not None else decisions,
        caller,
    )


async def pre_network_gate(
    policies: "Policies", ctx: NetworkContext
) -> tuple[tuple[Policy, ...] | None, Limit | None]:
    """Fire pre_network as a connection is about to open; a Deny, or an
    Ask, refuses it with EACCES, the host as the name refused.

    A connection opens under a command that was admitted without the
    question, so an Ask refuses like a deny. A dry run's policy deciding
    opens nothing to judge. Only the policies that let the connection
    through hear how it ends, so a refusal, or a cancel while they
    decide, ends it as refused for those already passed.

    Args:
        policies (Policies): the workspace's policies.
        ctx (NetworkContext): the connection about to open.

    Returns:
        tuple[tuple[Policy, ...] | None, Limit | None]: the policies
        that let it through, for ``post_network_gate``, None when none
        was asked, so every policy hears; and the tightest Limit they
        answered, None for none.

    Raises:
        PolicyDenied: a policy refused the connection.
    """
    caller = current_caller()
    if caller.explaining is DryRun.DECIDING or not await policies.wants_for(
        "pre_network", ctx.session_id
    ):
        return None, None
    ctx = replace(ctx, caller=policy_caller(caller.session, policies.account))
    passed: list[Policy] = []
    seen = {field.name: getattr(ctx, field.name) for field in fields(ctx)}
    try:
        answer, limit = await _apart(policies.pre_network(ctx, passed))
    except BaseException:
        await post_network_gate(
            policies,
            NetworkResultContext(**seen, ended="error"),
            tuple(passed),
        )
        raise
    if answer is not None:
        await post_network_gate(
            policies,
            NetworkResultContext(**seen, ended="refused"),
            tuple(passed),
        )
        refused = answer if isinstance(answer, Deny) else Deny(answer.reason)
        raise policy_denied(refused, ctx.host or ctx.address, caller=caller)
    return tuple(passed), limit


async def post_network_gate(
    policies: "Policies",
    ctx: NetworkResultContext,
    passed: tuple[Policy, ...] | None = None,
) -> None:
    """Fire post_network once a connection is over, for every policy
    among ``passed``, each asked past another's answer.

    Args:
        policies (Policies): the workspace's policies.
        ctx (NetworkResultContext): the connection and how it went.
        passed (tuple[Policy, ...] | None): what ``pre_network_gate``
            returned; None for every policy.
    """
    caller = current_caller()
    if caller.explaining is DryRun.DECIDING or not await policies.wants_for(
        "post_network", ctx.session_id
    ):
        return
    ctx = replace(ctx, caller=policy_caller(caller.session, policies.account))
    await _apart(policies.post_network(ctx, passed))


async def post_execute_gate(
    policies: "Policies",
    ctx: ExecuteResultContext,
    claimant: Claimant | None = None,
    cancel: asyncio.Event | None = None,
) -> tuple[Deny | Pending | None, Limit | None]:
    """Fire post_execute at the workspace boundary.

    Returns what drops the line's output (a Deny, or the decisions'
    answer to an Ask), else the merged Limit bound for the boundary to
    enforce. Nothing the line did is undone.

    Args:
        policies (Policies): the workspace's policies.
        ctx (ExecuteResultContext): the finished line's facts.
        claimant (Claimant | None): the line, so an approval is claimed
            on its hand-off like a ``pre_execute`` one; None outside a
            line.
        cancel (asyncio.Event | None): the run's kill channel.

    Raises:
        MirageAbortError: the run was killed while the host decided.
    """
    if not await policies.wants_for("post_execute", ctx.session_id):
        return None, None
    answer, bound = await policies.post_execute(ctx)
    if not isinstance(answer, Ask):
        return answer, bound
    said = await policies.decisions.resolve(
        *op_question(ctx, answer), cancel, claimant
    )
    if isinstance(said, Abandoned):
        raise MirageAbortError()
    return said, None if said is not None else bound


async def post_command_gate(
    policies: "Policies",
    ctx: CommandResultContext,
    claimant: Claimant | None = None,
    cancel: asyncio.Event | None = None,
) -> Deny | Pending | None:
    """Fire post_command once a command or CLI ran and its output drained.

    Returns what refuses it after the fact (a Deny, or the decisions'
    answer to an Ask), which the caller turns into exit 126 and a
    decision record. Nothing the command did is undone.

    Args:
        policies (Policies): the workspace's policies.
        ctx (CommandResultContext): the command and what came back.
        claimant (Claimant | None): the command and its line, None
            outside a line.
        cancel (asyncio.Event | None): the run's kill channel.

    Raises:
        MirageAbortError: the run was killed while the host decided.
    """
    if not await policies.wants_for("post_command", ctx.session_id):
        return None
    answer = await policies.post_command(ctx)
    if not isinstance(answer, Ask):
        return answer
    said = await policies.decisions.resolve(ctx, answer, cancel, claimant)
    if isinstance(said, Abandoned):
        raise MirageAbortError()
    return said


def agreed(routes: list[Route]) -> Deny | Route | None:
    """The placement the policies agree on: their one runtime, None
    when none placed the line, and a Deny when two disagree.

    Args:
        routes (list[Route]): every Route the stage answered, in order.
    """
    result = compose_settled(tuple(routes), "agreed")
    assert result is None or isinstance(result, (Deny, Route))
    return result


def command_route(answers: Sequence[Deny | Ask | Route]) -> Route | None:
    """The Route a command's ``pre_command`` answers agree on: None when
    none places it, and when two disagree, which refuses the command
    (``settled``).

    Args:
        answers (Sequence[Deny | Ask | Route]): the command's answers.
    """
    placed = agreed([a for a in answers if isinstance(a, Route)])
    return placed if isinstance(placed, Route) else None


@overload
def settled(answers: tuple[Deny | Ask, ...]) -> Deny | Ask | None: ...


@overload
def settled(
    answers: tuple[Deny | Ask | Route, ...],
) -> Deny | Ask | Route | None: ...


def settled(
    answers: tuple[Deny | Ask | Route, ...],
) -> Deny | Ask | Route | None:
    """What a stage's answers come to, by kind: the first Deny, else the
    first Ask, else the Route every placing answer agrees on.

    Args:
        answers (tuple[Deny | Ask | Route, ...]): every answer, in order.
    """
    return compose_settled(answers, "settled")


class LineSelection:
    """Collect host callbacks for one terminal result."""

    def __init__(self) -> None:
        self._selectors: list[LineSelector] = []

    @staticmethod
    def for_result(
        ctx: ExecuteResultContext, standalone: bool
    ) -> "LineSelection | None":
        if (
            not standalone
            or ctx.exit_code
            or len(ctx.commands) != 1
            or "command" not in ctx.results
            or ctx.producer.command != ctx.commands[0].command
        ):
            return None
        return LineSelection()

    def register(self, select: LineSelector) -> None:
        self._selectors.append(select)

    async def apply(
        self, output: bytes, timeout: float | None, start: float | None
    ) -> bytes | Deny:
        """Return only original lines, in the order the host chose."""
        if (
            not self._selectors
            or not output.endswith(b"\n")
            or b"\0" in output
        ):
            return output
        failure: str | None = None
        token = set_explaining(DryRun.DECIDING)
        try:
            for select in tuple(self._selectors):
                order = select(output)
                if inspect.isawaitable(order):
                    order = await order
                if order is None:
                    continue
                if not isinstance(order, Sequence) or isinstance(
                    order, (str, bytes, bytearray)
                ):
                    raise TypeError("expected a sequence of line positions")
                indices = tuple(order)
                if not indices:
                    output = b""
                    break
                parts = output.split(b"\n")
                if any(
                    type(i) is not int or not 0 <= i < len(parts) - 1
                    for i in indices
                ) or len(set(indices)) != len(indices):
                    raise ValueError("expected distinct output line indices")
                output = b"\n".join(parts[i] for i in indices) + b"\n"
        except Exception as exc:
            failure = type(exc).__name__
        finally:
            reset_caller(token)
        if (
            start is not None
            and timeout is not None
            and timeout > 0
            and asyncio.get_running_loop().time() >= start + timeout
        ):
            raise CommandTimeoutError(LINE_NAME, timeout)
        if failure is not None:
            logger.error("post_execute line selection failed (%s)", failure)
            return Deny(
                "line selection failed", policy="post_execute", failed=True
            )
        return output


class Policies:
    """Ordered policies; at every method the first Deny wins, and every
    Ask is put to the host.

    The mount-root built-in comes first (MountRegistry hands it over as
    ``root``), then the document's deny rules compiled by the
    workspace, then user policies in registration order
    (``Workspace(policies=...)``, then anything added later through
    ``add``). There is no allow arm, so adding a policy can only
    tighten the workspace, never loosen it; order decides which refusal
    message is shown, never whether a refusal holds.

    A policy that raises fails closed: the command is refused with a
    whole-command Deny naming the policy, and the error's type is
    logged. A policy that returns something the method may not return
    (VALIDITY) raises PolicyError: that is a programming error, not a
    refusal.

    A method may be ``async def`` or a plain ``def``; the seam awaits
    whatever it returns, the way the TypeScript seam accepts a value
    or a promise. Without that a plain ``def`` raised inside the
    fail-closed arm and every command read ``policy X failed``.

    The chain holds the decisions an Ask is put to
    (``decisions``), ``views``, which the workspace sets to fill a
    method's read-only ``session`` and ``vfs``, and ``account``, which a
    server sets to the account it holds the workspace for, for every
    method's ``caller``.

    Args:
        policies (list[Policy] | None): initial policies, consulted in
            order before anything registered later through add().
        root (MountRootPolicy | None): the mount-root built-in, held
            apart from the registered policies as the mount-mode one is,
            and asked before all of them.
    """

    def __init__(
        self,
        policies: list[Policy] | None = None,
        root: MountRootPolicy | None = None,
    ) -> None:
        self._policies: list[Policy] = list(policies or [])
        self._root = root
        self._placement: Policy | None = None
        self._wanted: frozenset[str] = frozenset()
        self._generation = 0
        self._orders: dict[tuple[str, bool, bool], tuple[int, ...]] = {}
        self._rescan()
        self._mode = MountModePolicy()
        self.decisions = Decisions()
        self.views: (
            Callable[
                [str, SessionState | None],
                tuple[SessionView, FileView, PolicyCaller] | None,
            ]
            | None
        ) = None
        self.account: str | None = None

    def place(self, placement: Policy | None) -> None:
        """Install the built-in placement, the workspace's ``route_policy``
        compiled as a policy, which answers ``pre_execute`` ahead of every
        registered one.

        It sits outside the fail-closed fold: a misconfigured route
        policy raises ``RouteError`` to the caller rather than refusing
        the line, since the mistake is the deployment's to fix.

        Args:
            placement (Policy | None): the built-in, None for none.
        """
        self._placement = placement
        self._rescan()

    def has_placement(self) -> bool:
        """Whether a route policy is placed, which can name a runtime a
        capture listed earlier would otherwise take."""
        return self._placement is not None

    def add(self, policy: Policy) -> None:
        """Register a policy after the existing ones.

        Code only: a declarative rule belongs in the permissions
        document (a ``commands`` tree), which the workspace compiles.

        Args:
            policy (Policy): the policy to consult after the rest.
        """
        self._policies.append(policy)
        self._rescan()

    def remove(self, policy: Policy) -> bool:
        """Remove one registration by identity; return whether it existed.

        Host-side only, like add(). Other policies keep their order.

        Args:
            policy (Policy): the exact instance passed to add().
        """
        for index, entry in enumerate(self._policies):
            if entry is policy:
                del self._policies[index]
                self._rescan()
                return True
        return False

    def wants(self, method: str) -> bool:
        """True when any policy overrides ``method``.

        O(1), the static answer: true for every session as soon as one
        policy overrides the method. The VFS op gate asks ``wants_for``
        instead, so a session no policy speaks for pays nothing per op.

        Args:
            method (str): method name (pre_command, pre_vfs, post_vfs).
        """
        return method in self._wanted

    async def wants_for(
        self, method: str, session_id: str, coded_only: bool = False
    ) -> bool:
        """True when some policy will speak at ``method`` for this session.

        The per-session refinement of ``wants``: a policy that overrides
        the method counts, unless it speaks per session
        (``SessionScopedMixin``) and says this is not one of its. A
        profile's policy at an entry point is one profile's, not every
        session's, so a seam that gates on it or pays ahead for a method
        charges only the sessions it speaks for. It is asked afresh on
        each call: a policy added or a program a session gains later
        counts from the next.

        Args:
            method (str): method name (pre_command, pre_vfs, pre_network).
            session_id (str): the session, empty when none is bound.
            coded_only (bool): leave the profile's rules out, for a
                caller whose line's gate already answers for them.
        """
        base = getattr(Policy, method)
        for policy in (*self._policies, *filter(None, [self._placement])):
            if coded_only and isinstance(policy, PermissionsPolicy):
                continue
            if getattr(type(policy), method) is base:
                continue
            if not isinstance(policy, SessionScopedMixin):
                return True
            if await policy.wants_for(method, session_id):
                return True
        return False

    async def watches_command(self, command: str, session_id: str) -> bool:
        """Whether some policy's ``pre_command`` may answer for a command
        in one session, whatever its words.

        A policy that overrides the method counts, unless it speaks per
        command (``CommandScopedMixin``) or per session
        (``SessionScopedMixin``) and says this is not one of its. A
        command-scoped answer counts only from the class that defines the
        ``pre_command`` in force: a subclass overriding ``pre_command``
        without ``watches_command`` beside it watches every command.
        A command no policy watches is allowed by the chain whatever its
        words, so a test the shell evaluates inside a loop runs there
        unread. It is asked afresh on each call, as ``wants_for`` is.

        Args:
            command (str): the command name, as the line runs it.
            session_id (str): the session, empty when none is bound.
        """
        base = Policy.pre_command
        for policy in (
            *filter(None, [self._root]),
            *self._policies,
            *filter(None, [self._placement]),
        ):
            if type(policy).pre_command is base:
                continue
            if isinstance(policy, CommandScopedMixin):
                owner = next(
                    cls
                    for cls in type(policy).__mro__
                    if "pre_command" in vars(cls)
                )
                if "watches_command" in vars(owner):
                    if policy.watches_command(command, session_id):
                        return True
                    continue
            if not isinstance(
                policy, SessionScopedMixin
            ) or await policy.wants_for("pre_command", session_id):
                return True
        return False

    @property
    def generation(self) -> int:
        """Identifies the current set of registered policies."""
        return self._generation

    def _rescan(self) -> None:
        self._generation += 1
        wanted = set()
        self._orders = {}
        policies = [
            *filter(None, [self._root]),
            *self._policies,
            *filter(None, [self._placement]),
        ]
        for method in VALIDITY:
            base = getattr(Policy, method)
            for policy in policies:
                if getattr(type(policy), method) is not base:
                    wanted.add(method)
                    break
        self._wanted = frozenset(wanted)

    async def _evaluate(
        self,
        method: str,
        ctx: MethodContext,
        every: bool,
        placed: bool = False,
        rules_only: bool = False,
        projection: str = "fire",
        *,
        among: tuple[Policy, ...] | None = None,
        passed: list[Policy] | None = None,
    ) -> CompositionResult:
        """Ask the policies at ``method`` and settle their answers in
        mirage-rs, which also decides who is asked and in what order.

        An evaluation of every policy in which each answered nothing
        leaves the order mirage-rs asked in under its key (the method and
        the flags), and the next evaluation with that key asks the
        policies in that order itself: when all of them answer nothing
        again it is settled without mirage-rs, else the answers already
        given are replayed to it, so no policy runs twice. A change to
        the policies forgets every order. The dry-run flag a deciding
        policy runs under is bound once for the whole evaluation.

        Args:
            method (str): the method in python spelling.
            ctx (MethodContext): the context the policies see.
            every (bool): ask every policy, past a Deny.
            placed (bool): the caller placed the line.
            rules_only (bool): ask the profile's rules alone.
            projection (str): ``fire`` or ``answers``.
            among (tuple[Policy, ...] | None): ask only these; such an
                evaluation always goes to mirage-rs.
            passed (list[Policy] | None): filled, as they answer, with
                the policies that answered nothing or only a Limit, and
                those without the method.
        """
        snapshot = (*filter(None, [self._root]), *self._policies)
        placement = self._placement
        orders = self._orders
        policies = (
            *snapshot,
            *((placement,) if placement is not None else ()),
            self._mode,
        )
        if all(
            getattr(type(policy), method) is getattr(Policy, method)
            for policy in policies
        ):
            return CompositionResult((), None, None, None)
        key = (method, placed, rules_only)
        if passed is not None:
            passed.extend(
                policy
                for policy in policies
                if getattr(type(policy), method) is getattr(Policy, method)
            )
        ran: dict[int, tuple[Any, ...]] = {}
        token: CallerToken | None = None

        async def answer(slot: int) -> tuple[Any, ...]:
            nonlocal ctx, token
            if slot in ran:
                return ran[slot]
            policy = policies[slot]
            handles = (
                self.views(ctx.session_id, None)
                if not rules_only
                and self.views is not None
                and not isinstance(ctx, WorkspaceContext)
                and ctx.session is None
                else None
            )
            if handles is not None:
                session, vfs, caller = handles
                assert not isinstance(ctx, WorkspaceContext)
                ctx = replace(ctx, session=session, vfs=vfs, caller=caller)
            if token is None:
                token = set_explaining(DryRun.DECIDING)
            try:
                if (
                    isinstance(ctx, ExecuteResultContext)
                    and isinstance(policy, SessionScopedMixin)
                    and not await policy.wants_for(method, ctx.session_id)
                ):
                    answered = None
                else:
                    answered = getattr(policy, method)(ctx)
                if inspect.isawaitable(answered):
                    answered = await answered
            except Exception as exc:
                if policy is placement:
                    raise
                name = type(policy).__name__
                # Its type alone: the message can quote what was judged.
                failure = type(exc).__name__
                logger.error("%s policy %s raised %s", method, name, failure)
                answered = Deny(f"{name} failed", policy=name, failed=True)
            ran[slot] = (
                answered if isinstance(answered, tuple) else (answered,)
            )
            if passed is not None and all(
                item is None or isinstance(item, Limit) for item in ran[slot]
            ):
                passed.append(policy)
            return ran[slot]

        composition: Composition | None = None
        try:
            order = orders.get(key) if among is None else None
            if order is not None:
                for slot in order:
                    if any(item is not None for item in await answer(slot)):
                        break
                else:
                    return CompositionResult((), None, None, None)
            composition = Composition()
            descriptors = []
            for slot, policy in enumerate(policies):
                role = (
                    "registered"
                    if slot < len(snapshot)
                    else "mount_mode"
                    if policy is self._mode
                    else "placement"
                )
                if role == "registered" and isinstance(
                    policy, PermissionsPolicy
                ):
                    role = "permissions"
                asked = getattr(type(policy), method) is not getattr(
                    Policy, method
                )
                if among is not None and all(p is not policy for p in among):
                    asked = False
                descriptors.append(
                    {
                        "slot": slot,
                        "role": role,
                        "hooks": [method] if asked else [],
                    }
                )
                composition.names[slot] = type(policy).__name__
            composition.feed(
                {
                    "op": "evaluate",
                    "evaluation": composition.evaluation,
                    "hook": method,
                    "projection": projection,
                    "every": every,
                    "placed": placed,
                    "rules_only": rules_only,
                    "policies": descriptors,
                }
            )
            composition.stream.finish()
            requested: list[int] = []
            pending: tuple[Any, ...] = ()
            cursor = 0
            while effect := composition.request():
                if composition.respond_effect(
                    effect,
                    None if isinstance(ctx, WorkspaceContext) else ctx,
                ):
                    continue
                requested_slot = effect["slot"]
                assert isinstance(requested_slot, int)
                policy = policies[requested_slot]
                if effect["op"] == "run_policy":
                    requested.append(requested_slot)
                    pending = await answer(requested_slot)
                    cursor = 0
                item = pending[cursor] if cursor < len(pending) else None
                cursor += 1
                composition.respond(
                    effect, item, type(policy).__name__, cursor < len(pending)
                )
            result = composition.result(method)
            if among is None and all(
                item is None for slot in requested for item in ran[slot]
            ):
                orders[key] = tuple(requested)
            return result
        finally:
            if token is not None:
                reset_caller(token)
            if composition is not None:
                composition.close()

    async def _fire(
        self,
        method: str,
        ctx: MethodContext,
        placed: bool = False,
        rules_only: bool = False,
    ) -> tuple[Deny | Ask | None, Limit | None, Route | None]:
        result = await self._evaluate(method, ctx, False, placed, rules_only)
        return result.action, result.limit, result.route

    async def answers(
        self,
        method: str,
        ctx: MethodContext,
        every: bool = True,
        rules_only: bool = False,
    ) -> tuple[Deny | Ask | Route, ...]:
        """The policies' answers at one stage, in the order the stage
        asks them, each naming its policy: what ``explain`` shows, from
        the same loop the entry point runs.

        With ``every`` no answer stops the loop, so a Deny does not hide
        the answers after it; without it the answers end at the first
        Deny, as the entry point's do. A hide never answers here, since
        the walk answers a hidden path before any policy; the built-in
        placement answers first
        at ``pre_execute`` and the built-in mount mode last at
        ``pre_vfs``, as they do at the entry point.

        Args:
            method (str): the method in python spelling.
            ctx (MethodContext): the context the stage would see.
            every (bool): ask every policy, past a Deny.
            rules_only (bool): ask the profile's rules alone.
        """
        result = await self._evaluate(
            method, ctx, every, rules_only=rules_only, projection="answers"
        )
        return result.answers

    async def pre_command(self, ctx: CommandContext) -> Deny | Ask | None:
        """Fire pre_command across the policies; first Deny wins, else
        the first Ask.

        Args:
            ctx (CommandContext): the classified command.
        """
        action, _, _ = await self._fire("pre_command", ctx)
        return action

    async def post_command(
        self, ctx: CommandResultContext
    ) -> Deny | Ask | None:
        """Fire post_command across the policies; first Deny wins, else
        the first Ask.

        Args:
            ctx (CommandResultContext): the command and what came back.
        """
        action, _, _ = await self._fire("post_command", ctx)
        return action

    async def pre_execute(
        self, ctx: RouteContext, placed: bool = False
    ) -> tuple[Deny | Ask | None, Route | None]:
        """Fire pre_execute: a Deny wins, else the first Ask, which
        holds the line until the host approves it; and the Route every
        placing policy agrees on, two placing the line on different
        machines refusing it.

        Args:
            ctx (RouteContext): the line about to run.
            placed (bool): the caller placed the line (the machine
                argument), so the built-in placement is not asked and a
                Route is moot; a Deny or an Ask still holds the line.
        """
        action, _, route = await self._fire("pre_execute", ctx, placed)
        return action, route

    async def pre_vfs(
        self,
        ctx: VfsContext,
        *,
        rules_only: bool = False,
    ) -> Deny | Ask | None:
        """Fire pre_vfs across the policies; first Deny wins, else the
        first Ask, which the entry point decides how to put.

        A hidden path never gets here: the dispatcher's walk answers it as
        absent first (``sees``), so a refusal never tells a session a
        hidden name exists. The built-in mount mode answers after the
        policies, whether or not any policy overrides the method.

        Args:
            ctx (VfsContext): the op about to run.
            rules_only (bool): ask the profile's rules alone, for an op
                no registered policy speaks for in this session; the
                mount mode answers either way.
        """
        action, _, _ = await self._fire("pre_vfs", ctx, rules_only=rules_only)
        return action

    async def pre_workspace(self, ctx: WorkspaceContext) -> Deny | None:
        """Fire pre_workspace across the policies; the first Deny wins.

        Args:
            ctx (WorkspaceContext): the workspace about to be built.
        """
        action, _, _ = await self._fire("pre_workspace", ctx)
        return action if isinstance(action, Deny) else None

    async def post_vfs(self, ctx: VfsResultContext) -> Deny | Ask | None:
        """Fire post_vfs; a Deny or an Ask holds the result back.

        Args:
            ctx (VfsResultContext): the op and its raw result.
        """
        action, _, _ = await self._fire("post_vfs", ctx)
        return action

    async def pre_network(
        self, ctx: NetworkContext, passed: list[Policy]
    ) -> tuple[Deny | Ask | None, Limit | None]:
        """Fire pre_network across the policies; first Deny wins, else
        the first Ask, and Limits merge to the tightest.

        Args:
            ctx (NetworkContext): the connection about to open.
            passed (list[Policy]): filled, as they answer, with the
                policies that let the connection through, and those with
                no pre_network.
        """
        result = await self._evaluate("pre_network", ctx, False, passed=passed)
        return result.action, result.limit

    async def post_network(
        self,
        ctx: NetworkResultContext,
        among: tuple[Policy, ...] | None = None,
    ) -> None:
        """Fire post_network across the policies, every one asked;
        none answers, since the connection is already over.

        Args:
            ctx (NetworkResultContext): the connection and how it went.
            among (tuple[Policy, ...] | None): the policies that let the
                connection through, None for every one.
        """
        await self._evaluate("post_network", ctx, True, among=among)

    async def post_execute(
        self, ctx: ExecuteResultContext
    ) -> tuple[Deny | Ask | None, Limit | None]:
        """Fire post_execute; a Deny or an Ask holds the output back,
        Limits merge to the boundary bound.

        Args:
            ctx (ExecuteResultContext): the finished line's facts.
        """
        action, limit, _ = await self._fire("post_execute", ctx)
        return action, limit
