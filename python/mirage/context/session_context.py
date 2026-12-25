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

from __future__ import annotations

import asyncio
import dataclasses
import operator
from abc import ABC, abstractmethod
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextvars import ContextVar
from dataclasses import dataclass
from functools import partial
from typing import Any, ClassVar, TypeVar

from mirage.cache.staged.stage import Stage
from mirage.cache.types import CacheInvalidator, Measured, WriteContext
from mirage.errors.fs import eacces, enoent, erofs
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.types import PLAIN_TRAITS, ProcessTraits
from mirage.execution.types import MachineName, ProcessId
from mirage.io.types import ByteSource, IOResult, OpenedStat
from mirage.observe.record import OpRecord, Recorder
from mirage.policy.types import (
    CommandContext,
    DecisionOwner,
    DryRun,
    EntryGate,
    HandOff,
    VfsExplanation,
)
from mirage.rs.document import from_units, units
from mirage.rs.policy import visibility_matcher
from mirage.shell.console import JobConsole
from mirage.shell.constants import DESCRIPTOR_ROOTS, FD_STDIN, OUTPUT_FDS
from mirage.shell.descriptors import OpenFiles, descriptor_of, opened_stats
from mirage.shell.helpers import ends_line
from mirage.shell.types import Redirect, TSNodeLike
from mirage.shell.voice import shell_voice, use_voice
from mirage.types import (
    Limit,
    MountMode,
    PathSpec,
    PolicyDecision,
    Visibility,
    WalkProbe,
    weaker_mode,
)
from mirage.utils.hidden import (
    leads_hidden,
    path_visible,
)
from mirage.utils.path import norm, owner_prefix, parent
from mirage.view.types import SessionAccess
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.history.line import LineHistory
from mirage.workspace.session.session import SessionState
from mirage.workspace.types import ExecutionNode, StatusWriter

T = TypeVar("T")

# Why execvp could not run a program it found no file for, as a program
# that execs one reports it.
ENOENT_REASON = "No such file or directory"


class SessionOwner(ABC):
    """Whoever binds sessions: one per workspace, compared by identity."""

    @abstractmethod
    def get(self, session_id: str) -> SessionState:
        """The session this owner holds under ``session_id``.

        Args:
            session_id (str): the session's id.
        """


# Where a refusal an entry point raises is noted for the line running it.
DecisionSink = Callable[[PolicyDecision], None]

# Runs a prepared command under ordered redirects, with a gate for
# each target and the command identity for the single-output fast path.
# The gate is shown the redirect that opens the last target, None when
# no one redirect does.
RedirectResult = tuple["ByteSource | None", "IOResult", "ExecutionNode"]
RedirectRun = Callable[
    ["ByteSource | None", "JobConsole | None", tuple[PathSpec, ...]],
    Awaitable[RedirectResult],
]
RedirectGuard = Callable[
    [tuple[PathSpec, ...], "ByteSource | None", Redirect | None],
    Awaitable[RedirectResult | None],
]
RedirectRunner = Callable[
    [RedirectRun, RedirectGuard | None, str, tuple[str, ...]],
    Awaitable[RedirectResult],
]


@dataclass(slots=True)
class PinnedHead:
    """A program a run already chose for its head, which the command
    search answers once (``pin_head``).

    Args:
        name (str): the head's name.
        spent (bool): the search has answered it.
    """

    name: str
    spent: bool = False


class CommandKey:
    """Identity for scratch data shared only by calls within one command."""


@dataclass(slots=True)
class ListingRead:
    """Whether this read may use a listing and whether it did.

    Args:
        direct (bool): ask the service, for what it holds now, past what
            the running command keeps of its earlier answers.
        reused (bool): a listing supplied bytes private to this command.
    """

    direct: bool = False
    reused: bool = False


@dataclass(frozen=True, slots=True, eq=False)
class Caller:
    """Who makes a call, and what every check on it needs to know: the
    session, and the line, job, command and file call it runs in.

    One record per call, never shared. Each layer is a copy of the one
    above with its own fields set, so two calls running at once each
    hold their own, and work that runs after its command returned (a
    stream pulled later, a runtime's callback) keeps the record it was
    made with.

    Args:
        session (SessionState | None): the session the call acts as.
        owner (SessionOwner | None): the session manager the session
            belongs to, one per workspace; None when the binder did not
            name one.
        evaluation (EvaluationContext | None): the evaluation running on
            the session, None outside one; a layer bound to another
            session never carries it.
        gate (EntryGate | None): the running command's admission gate.
        rule_gate (EntryGate | None): the gate the dispatcher judges the
            paths of this call by: the command's own calls carry it, the
            shell's own I/O around them does not.
        mount (tuple[str, MountMode] | None): the prefix and configured
            mode of the mount a command runs on.
        refusals (DecisionSink | None): where the running line notes a
            policy's refusal; None outside a line.
        explaining (list[VfsExplanation] | DryRun | None): a dry run's
            trace, DECIDING while its policies decide, None to run.
        walk_probe (tuple[str, WalkProbe] | None): the mount and its dot-walk probe.
        redirects (tuple | None): a statement's expanded redirect
            targets, keyed by its command node.
        program (SessionState | None): the session a program line (find
            -exec) runs in.
        exec_failure (str | None): what leads the report of a program a
            program line cannot run, in the words of the program that
            execs it (``timeout: failed to run command 'x'``); None for
            the shell's own.
        exec_reason (str): why, in those words: execvp's reason, or
            ``not found`` for the shell's ``exec``.
        pinned (PinnedHead | None): the head a run already chose, which
            the command search passes over once.
        call (tuple[DecisionOwner, HandOff, str] | None): the call an
            op-level answer covers: its decisions, hand-off and session.
        policy_read (bool): whether the call is a policy program's own
            read.
        stop (asyncio.Event | None): the running line's stop signal.
        aborts (tuple[asyncio.Event, ...] | None): the events that
            abort the line the running command belongs to, its caller's
            cancel and its stop, which the dispatcher starts no op of
            the command after. None outside a command, as the shell's
            own I/O around one is; empty in a background job, which no
            line's caller waits on.
        write_held (bool): whether the call already holds the
            workspace's write admission.
        line_writer (StatusWriter | None): the identity of the line
            running on this task.
        recorder (Recorder | None): where the running line records its
            calls, with the mount serving them.
        history (LineHistory | None): the typed line whose root program
            records its history a command read at a time.
        command_sink (tuple | None): the running command's own records,
            and those of the command it runs in.
        revisions (dict[str, str] | None): the revision pins reads honor.
        cache_manager (CacheInvalidator | None): the cache a backend's
            writes report to.
        read_facts (tuple | None): the tokens a fetch's bytes carried.
        listing_read (ListingRead | None): the current read's listing use.
        write_context (WriteContext | None): what a conditional write is
            checked against.
        stage (Stage | None): the writes the running unit (a command, a
            tool call) holds on its staged mounts until it ends; None
            outside one, where a write lands at once.
        landing_versions (Mapping[str, Measured | None] | None): the
            versions the files of the staged landing running were based
            on, by virtual path, which their writes send as a conditional
            write sends the session's; None outside a landing.
        held_as (list[str] | None): where one write of a staged
            ``batch_write`` notes the key its file was held under, as the
            dispatcher reached it, so a failed landing is told to the
            write that held it; None elsewhere.
        command_started (int | None): when the running command started.
        command_key (CommandKey | None): what scratch data of the running
            command's is kept under, for as long as a call or a stream of
            its own holds this caller.
        command (str | None): the running command's name, which its walks
            resolve their ``walk_limit`` by.
        declared (Limit | None): the running registered command's own
            limit, the layer under the workspace's its walks resolve by.
        enclosing (JobConsole | None): the recorder of the innermost
            level running a command, for a level whose output is a value
            (a substitution's) to send another level's stream bytes
            toward it.
        process (ProcessHandle | None): the managed runner the call runs
            in, which its records name and whose kill signal a native
            program it started receives.
        traits (ProcessTraits): what the wrappers around the call
            changed for the process it runs as.
        invocation (CommandContext | None): what ``pre_command`` judged
            the running command on, which a connection it opens reports.
        reading (tuple[OpenedStat, ...]): the stats of the files the
            redirects around the call opened to read, each moved along a
            rename the call makes of its file and kept when the call
            removes it, so the file a descriptor holds keeps its own.
        streamed (tuple[OpenFiles, ...]): the files the redirects and
            the shells around the call write, which an op that reaches
            one has commit first what went in.
        output_file (str | None): the regular file the running command's
            stdout writes, None when it writes anywhere else.
        machine (MachineName | None): the machine the running command's
            program runs on, where a name its redirects make lands; None
            for a command Mirage runs itself.
        preferred_machine (str | None): the machine a command Mirage runs
            itself is about, by its name under ``machines:``: the one the
            line names, else the one whose program writes the pipe it
            reads, else the one its folder is on. A new name it makes
            lands there, and of copies written at the same time it takes
            that machine's; None when nothing says.
        joins_errors (bool): whether the running program's stderr goes
            where its stdout goes (``2>&1``), so a machine joins the two
            where the program writes them.
        copied_from (set[str] | None): the machines whose files the copy
            being made by a read and a write has read (``copying``),
            where its write lands; None outside such a copy.
    """

    session: SessionState | None = None
    owner: SessionOwner | None = None
    evaluation: EvaluationContext | None = None
    gate: EntryGate | None = None
    rule_gate: EntryGate | None = None
    mount: tuple[str, MountMode] | None = None
    refusals: DecisionSink | None = None
    explaining: list[VfsExplanation] | DryRun | None = None
    walk_probe: tuple[str, WalkProbe] | None = None
    redirects: (
        tuple[
            int,
            tuple[PathSpec, ...],
            RedirectRunner | None,
            tuple[Redirect, ...],
        ]
        | None
    ) = None
    program: SessionState | None = None
    exec_failure: str | None = None
    exec_reason: str = ENOENT_REASON
    pinned: PinnedHead | None = None
    call: tuple[DecisionOwner, HandOff, str] | None = None
    policy_read: bool = False
    version_reads: bool = True
    stop: asyncio.Event | None = None
    aborts: tuple[asyncio.Event, ...] | None = None
    write_held: bool = False
    line_writer: StatusWriter | None = None
    recorder: Recorder | None = None
    history: LineHistory | None = None
    command_sink: tuple[list[OpRecord] | None, list[OpRecord]] | None = None
    revisions: dict[str, str] | None = None
    cache_manager: CacheInvalidator | None = None
    read_facts: tuple[str, list[tuple[bytes, str | None]]] | None = None
    listing_read: ListingRead | None = None
    write_context: WriteContext | None = None
    stage: Stage | None = None
    landing_versions: Mapping[str, Measured | None] | None = None
    held_as: list[str] | None = None
    command_started: int | None = None
    command_key: CommandKey | None = None
    command: str | None = None
    declared: Limit | None = None
    enclosing: JobConsole | None = None
    process: ProcessHandle | None = None
    traits: ProcessTraits = PLAIN_TRAITS
    invocation: CommandContext | None = None
    reading: tuple[OpenedStat, ...] = ()
    streamed: tuple[OpenFiles, ...] = ()
    output_file: str | None = None
    machine: MachineName | None = None
    preferred_machine: str | None = None
    joins_errors: bool = False
    copied_from: set[str] | None = None
    # Every field read at once, and each slot's setter, for a copy; set
    # once the class exists.
    _read: ClassVar[Callable[[Caller], tuple[Any, ...]]]
    _writes: ClassVar[tuple[Callable[[Caller, Any], None], ...]]

    @property
    def visibility(self) -> Visibility | None:
        """What the caller's session sees, None when unrestricted."""
        return self.session.visibility if self.session is not None else None

    def changed(self, changes: Mapping[str, Any]) -> Caller:
        """This caller with ``changes`` set, the rest kept.

        What ``dataclasses.replace`` returns, built by copying the slots:
        a command binds and resets its caller several times, and
        ``replace`` reads every field through ``fields()`` and runs the
        frozen ``__init__`` each time. The fields are read at once and
        written through their slots' own setters. A name that is not a
        field still fails, as no slot takes it.

        Args:
            changes (Mapping[str, Any]): the fields to set.
        """
        new = object.__new__(Caller)
        for write, value in zip(Caller._writes, Caller._read(self)):
            write(new, value)
        for name, value in changes.items():
            object.__setattr__(new, name, value)
        return new


Caller._read = operator.attrgetter(*Caller.__slots__)
Caller._writes = tuple(
    getattr(Caller, name).__set__ for name in Caller.__slots__
)


@dataclass(frozen=True, slots=True)
class CallerToken:
    """What one binding changed, for its reset to put back.

    A reset restores only the fields its binding set, the ones ``after``
    holds apart from ``before``, so bindings undone out of order leave
    each other's fields alone. Undone in order, the caller is still the
    one the binding made, and ``before`` is the answer as it stands,
    so the fields are read only for a reset out of order.

    Args:
        before (Caller): the caller the binding replaced.
        after (Caller): the caller the binding made.
    """

    before: Caller
    after: Caller


_caller_storage: ContextVar[Caller] = ContextVar(
    "mirage_caller", default=Caller()
)


def current_caller() -> Caller:
    """The caller bound to the current async context."""
    return _caller_storage.get()


async def _nowhere(data: bytes) -> None:
    """Write a file that has lost its name, which nothing can read again.

    Args:
        data (bytes): the bytes.
    """


def named_open(
    path: str, caller: Caller | None = None
) -> PathSpec | Callable[[bytes], Awaitable[None]] | None:
    """What the running command has open under a descriptor's name
    (``/dev/stderr``, ``/dev/fd/3``): the path the file it has open there
    has now, which Linux opens anew, or what writes the stream. A file the
    line removed, or renamed another over, still takes what is written to
    it, and nothing reads it. None for any other path, and for a
    descriptor that is closed or holds neither.

    Args:
        path (str): the absolute path.
        caller (Caller | None): who names it; None for the current one.
    """
    if not path.startswith(DESCRIPTOR_ROOTS):
        return None
    if caller is None:
        caller = current_caller()
    session, console = caller.session, caller.enclosing
    if session is None or console is None:
        return None
    fd = descriptor_of(path, session.descriptors.__contains__)
    if fd is None or fd == FD_STDIN:
        return None
    held = session.descriptors.get(fd)
    if held is None or held.stream is not None:
        for channel, own in OUTPUT_FDS.items():
            if own == fd:
                return partial(console.emit, channel)
    if held is None:
        return None
    if held.stream is not None:
        return partial(console.emit_to, held.stream)
    if held.file is not None:
        return _nowhere if held.file.lost else held.file.where
    stats = opened_stats((held.source,))
    if stats:
        return stats[0].named()
    if held.source is None or held.source.path is None:
        return None
    return PathSpec.from_str_path(held.source.path)


async def while_paused(caller: Caller | None = None) -> None:
    """Wait while a ``kill -STOP`` holds the process making this call,
    which is how one Mirage runs itself pauses: at its next wait.

    Args:
        caller (Caller | None): who makes it; None for the current one.
    """
    process = (caller if caller is not None else current_caller()).process
    if process is not None and process.paused:
        await process.resumed()


def expire_caller() -> None:
    """Tell the process making this call its deadline is past
    (``ProcessHandle.expire``)."""
    process = current_caller().process
    if process is not None:
        process.expire()


def bind_caller(caller: Caller) -> CallerToken:
    """Bind a caller to the current async context: a layer's own copy,
    or the record a stream pulled or a callback run after its command
    returned was made with.

    Args:
        caller (Caller): the caller to bind.
    """
    before = _caller_storage.get()
    _caller_storage.set(caller)
    return CallerToken(before, caller)


def _bind_changes(**changes: Any) -> CallerToken:
    before = _caller_storage.get()
    after = before.changed(changes)
    _caller_storage.set(after)
    return CallerToken(before, after)


def copying() -> CallerToken:
    """Start noting the machines whose files a copy made by a read and a
    write reads (``Caller.copied_from``), so the write lands on that
    machine or is refused, as a copy one machine makes would be. Undone
    with ``reset_caller``.
    """
    return _bind_changes(copied_from=set())


def reset_caller(token: CallerToken) -> None:
    """Put back the fields a binding set.

    Args:
        token (CallerToken): the binding's token.
    """
    current = _caller_storage.get()
    if current is token.after:
        _caller_storage.set(token.before)
        return
    restored = {
        name: value
        for name, value, now in zip(
            Caller.__slots__,
            Caller._read(token.before),
            Caller._read(token.after),
        )
        if now is not value
    }
    _caller_storage.set(current.changed(restored))


def current_process_id() -> ProcessId | None:
    """The process the current call runs in, which its records name."""
    process = _caller_storage.get().process
    return process.record.id if process is not None else None


def set_traits(traits: ProcessTraits) -> CallerToken:
    """Run what follows as a wrapper's program: the process it runs as,
    and everything it starts, carries ``traits``.

    Args:
        traits (ProcessTraits): the traits.
    """
    return _bind_changes(traits=traits)


async def run_as_process(
    run: Callable[[], Awaitable[T]],
    process: ProcessHandle,
) -> T:
    """Run ``run`` as the managed runner ``process``. A process that a
    ``setsid`` started leads its session from its start; what it starts
    joins that session through its record, so it leads none of its own.

    Args:
        run (Callable[[], Awaitable[T]]): what runs in it.
        process (ProcessHandle): the managed runner it is.
    """
    traits = _caller_storage.get().traits
    token = _bind_changes(
        process=process,
        traits=(
            dataclasses.replace(traits, leads=False)
            if traits.leads
            else traits
        ),
    )
    try:
        return await run()
    finally:
        reset_caller(token)


def calls_as(caller: Caller, fn: Callable[..., T]) -> Callable[..., T]:
    """``fn`` run as ``caller`` wherever it is called from: a runtime's
    guest asks its questions from a thread of its own, which carries no
    caller.

    Args:
        caller (Caller): who the calls are made as.
        fn (Callable[..., T]): a synchronous function.
    """

    def call(*args: Any, **kwargs: Any) -> T:
        before = _caller_storage.get()
        _caller_storage.set(caller)
        try:
            return fn(*args, **kwargs)
        finally:
            _caller_storage.set(before)

    return call


def awaits_as(
    caller: Caller, fn: Callable[..., Awaitable[T]]
) -> Callable[..., Awaitable[T]]:
    """``fn`` run as ``caller`` whoever awaits it.

    Args:
        caller (Caller): who the calls are made as.
        fn (Callable[..., Awaitable[T]]): an asynchronous function.
    """

    async def call(*args: Any, **kwargs: Any) -> T:
        before = _caller_storage.get()
        _caller_storage.set(caller)
        try:
            return await fn(*args, **kwargs)
        finally:
            _caller_storage.set(before)

    return call


# Set while what a stopped run wrote lands, apart from the caller, which a
# layer below may bind to the run's own.
_landing: ContextVar[bool] = ContextVar("mirage_landing", default=False)


async def run_landing(call: Awaitable[T]) -> T:
    """``call`` awaited as a landing of what a stopped run wrote, which
    goes however the run ended, as a killed process's writes stay in its
    files. Mirrors TypeScript's ``runLanding``.

    Args:
        call (Awaitable[T]): the landing.
    """
    token = _landing.set(True)
    try:
        return await call
    finally:
        _landing.reset(token)


def in_landing() -> bool:
    """Whether the current call is part of a landing. Mirrors
    TypeScript's ``inLanding``."""
    return _landing.get()


async def with_caller(
    it: AsyncIterator[T], caller: Caller
) -> AsyncIterator[T]:
    """``it`` pulled and closed as ``caller``.

    A stream keeps the caller it was made with: whoever pulls it and
    however late (a reader further down a pipeline, a host draining a
    line's output), what each pull runs (a backend's lazy read, the
    record it makes, the pins and cache scope it reads) is that caller's,
    and so is the close a reader that stops early sends. What a pull
    binds stays the stream's for its next pull and never reaches the
    reader.

    Args:
        it (AsyncIterator[T]): the stream.
        caller (Caller): the caller it was made with.
    """
    iterator = it.__aiter__()
    own = caller
    try:
        while True:
            before = _caller_storage.get()
            _caller_storage.set(own)
            try:
                item = await iterator.__anext__()
            except StopAsyncIteration:
                return
            finally:
                own = _caller_storage.get()
                _caller_storage.set(before)
            yield item
    finally:
        close = getattr(iterator, "aclose", None)
        if close is not None:
            before = _caller_storage.get()
            _caller_storage.set(own)
            try:
                await close()
            finally:
                _caller_storage.set(before)


def set_current_session(
    session: SessionState | None,
    owner: SessionOwner | None = None,
    *,
    evaluation: EvaluationContext | None = None,
) -> CallerToken:
    """Bind ``session`` to the current async context.

    Args:
        session (SessionState | None): the session to bind.
        owner (SessionOwner | None): the manager the session belongs
            to. None keeps the owner already bound, so a nested bind
            inside a line (a background job's fork) stays attributed to
            the workspace running it.
        evaluation (EvaluationContext | None): the evaluation running
            on the session. None keeps the one already bound when it
            runs on this same session; another session's is dropped.
    """
    current = _caller_storage.get()
    if owner is None:
        owner = current.owner
    if evaluation is None and current.session is session:
        evaluation = current.evaluation
    return _bind_changes(session=session, owner=owner, evaluation=evaluation)


def get_current_session() -> SessionState | None:
    """Return the session bound to the current async context, if any."""
    return _caller_storage.get().session


def set_current_evaluation(
    context: EvaluationContext, owner: SessionOwner | None = None
) -> CallerToken:
    """Bind an evaluation with its session, as one binding; undone by
    :func:`reset_caller`.

    Args:
        context (EvaluationContext): the evaluator entering this task.
        owner (SessionOwner | None): the workspace owner; inherited if
            omitted.
    """
    return set_current_session(context.session, owner, evaluation=context)


def get_current_evaluation() -> EvaluationContext | None:
    """Return the evaluation bound with the current session, if any."""
    return _caller_storage.get().evaluation


def get_current_session_for(owner: SessionOwner) -> SessionState | None:
    """Return the bound session only when ``owner`` published it.

    A session carries one workspace's cwd, env and mount grants, so a
    second workspace re-entered mid-line must resolve its own session
    rather than adopt this one.

    Args:
        owner (SessionOwner): the asking workspace's session manager.
    """
    caller = _caller_storage.get()
    if caller.owner is not owner:
        return None
    return caller.session


def get_current_session_unless_foreign(
    owner: SessionOwner,
) -> SessionState | None:
    """The bound session, unless another owner published it.

    An entry point keeps the session it is reached under, so it never
    widens a caller's view: a command's runtime, a kernel mount and a
    guest runtime all bind before they call. A binding that names an
    owner other than ``owner`` is another workspace's, and its session
    describes that workspace's hides and grants, so the entry point must not
    adopt it. A binding that names no owner is a deliberate placement
    (a kernel mount, a guest runtime, an embedder binding by hand) and
    is kept.

    Args:
        owner (SessionOwner): the asking workspace's session manager.
    """
    caller = _caller_storage.get()
    if caller.owner is not None and caller.owner is not owner:
        return None
    return caller.session


def _session_mode(mount_prefix: str) -> MountMode:
    """The current session's mode cap for this mount.

    ``MountMode.EXEC`` (no narrowing) when no session is bound, when the
    profile names no mount, or when it names none for this one: a profile's
    mount sections narrow what the mount already offers and never
    decide whether it exists. A profile that must not reach a mount hides
    it, which answers ENOENT rather than a permission error naming
    something the profile cannot see.

    Args:
        mount_prefix (str): the mount's prefix, e.g. ``/s3``.
    """
    return _session_mode_of(get_current_session(), mount_prefix)


def _session_mode_of(
    sess: SessionState | SessionAccess | None, mount_prefix: str
) -> MountMode:
    if sess is None or sess.mount_modes is None:
        return MountMode.EXEC
    return sess.mount_modes.get(norm(mount_prefix), MountMode.EXEC)


DEFAULT_UMASK = 0o022


def session_umask(access: SessionAccess | None = None) -> int:
    """The owner's creation mask, or the current session's; bash's default if absent.

    Args:
        access (SessionAccess | None): explicit owner, else the current context.
    """
    if access is not None:
        return access.umask
    sess = get_current_session()
    return DEFAULT_UMASK if sess is None else sess.umask


def session_voice(session: SessionState | None) -> str:
    """The voice of ``session``'s shell (``shell_voice``). The name is the
    file a sourced script, or a function defined in one, came from;
    ``environment`` for a function defined in the shell's own input; else
    the nested shell's ``$0``, else ``bash``. A builtin run as a program
    (``env``, ``xargs``) is not the shell and leads with nothing.

    Args:
        session (SessionState | None): the shell, None outside one.
    """
    if session is None:
        return "bash: "
    if is_program_invocation(session):
        return ""
    return f"{voice_name(session)}: line {session.line_number}: "


def voice_name(session: SessionState) -> str:
    """The name ``session``'s shell leads its diagnostics with: the file a
    sourced script, or a function defined in one, came from;
    ``environment`` for a function defined in the shell's own input; else
    the nested shell's ``$0``, else ``bash``.

    Args:
        session (SessionState): the shell.
    """
    return session._parse_name or session.script_name or "bash"


def syntax_head(session: SessionState) -> str:
    """What a syntax error in ``session``'s running parse leads with, its
    line after it: ``bash: -c: `` for the shell's own input, as bash -c
    reads its command string; ``bash: eval: `` in ``eval``; ``name: `` in
    a sourced file or a script.

    Args:
        session (SessionState): the shell.
    """
    if session._parse_head is not None:
        return session._parse_head
    return f"{session.script_name or 'bash'}: -c: "


def _running_voice() -> str:
    return session_voice(get_current_session())


use_voice(_running_voice)


def dotglob_active(access: SessionAccess | None = None) -> bool:
    """Whether the owner's pathname expansion includes leading dots; off if absent.

    Args:
        access (SessionAccess | None): explicit owner, else the current context.
    """
    if access is not None:
        return access.shopts.get("dotglob", False)
    sess = get_current_session()
    return sess is not None and bool(sess.shopts.get("dotglob"))


def extglob_active(access: SessionAccess | None = None) -> bool:
    """Whether the owner's patterns use extglob grammar; off if absent.

    Args:
        access (SessionAccess | None): explicit owner, else the current context.
    """
    if access is not None:
        return access.shopts.get("extglob", False)
    sess = get_current_session()
    return sess is not None and bool(sess.shopts.get("extglob"))


def session_visibility(
    access: SessionAccess | None = None,
) -> Visibility | None:
    """The owner's visibility, or the current session's; None if unrestricted.

    Args:
        access (SessionAccess | None): explicit owner, else the current context.
    """
    if access is not None:
        return access.visibility
    sess = get_current_session()
    return sess.visibility if sess is not None else None


def hidden_refusal(
    vis: Visibility | None,
    virtual: str,
    create: bool,
    links: Mapping[str, str] | None = None,
) -> OSError:
    """The error a hidden path answers, in POSIX's own terms.

    ENOENT names a component that does not exist and EACCES an entry
    the caller may not write, so a create is EACCES only when the
    directory it lands in is visible: a hidden name under a visible
    parent reads as an existing file the session cannot write, which
    is the one answer that neither reveals the content nor invites a
    create that would clobber it. A create under a hidden directory is
    ENOENT, the same answer every read gives for that directory, so a
    write cannot detect a hide a read could not. Everything that is
    not a create is ENOENT.

    Args:
        vis (Visibility | None): the session's visibility.
        virtual (str): the hidden virtual path.
        create (bool): whether the op creates the path it names; a
            rename or copy destination is one.
        links (Mapping[str, str] | None): the namespace's links, so a
            directory reached through a link into hidden space counts
            as hidden; None when no link is in question.
    """
    above = parent(virtual.rstrip("/") or "/")
    if (
        create
        and path_visible(vis, above)
        and not leads_hidden(vis, above, links or {})
    ):
        return eacces(virtual)
    return enoent(virtual)


def set_admission(gate: EntryGate) -> CallerToken:
    """Bind the admitted command's entry gate to the current async
    context, for the run of that one command.

    Set by the dispatcher once the gate let the command through and
    reset when the command returns, so a nested line (``xargs``,
    ``find -exec``, ``eval``) binds its own and the outer command gets
    its gate back, and a pipeline stage in its own task never sees a
    sibling's.

    Args:
        gate (EntryGate): the admitted command's gate.
    """
    return _bind_changes(gate=gate)


def get_admission() -> EntryGate | None:
    """The entry gate of the command running in this context, None
    when no admitted command is bound (a command constructed outside
    the dispatcher, or a line no gate judged)."""
    return _caller_storage.get().gate


def set_mount_gate(prefix: str, mode: MountMode) -> CallerToken:
    """Bind the executing mount's prefix and configured mode to the
    current async context, for the run of one command.

    The mount's command scope binds the same caller field around its
    handler; file calls read it through ``current_caller().mount``.

    Args:
        prefix (str): the mount's prefix.
        mode (MountMode): the mount's configured mode.
    """
    return _bind_changes(mount=(prefix, mode))


def set_decision_sink(sink: DecisionSink) -> CallerToken:
    """Bind where the entry points note a policy's refusal, for one line's run.

    Set by the workspace around a typed line: a command renders an op
    refusal in its own GNU words, which say nothing of the policy, so
    the entry point notes the record here and the line carries it on its
    result. Every task and nested line the line starts inherits the
    binding, so a stream drained after its command returned still
    reaches it.

    Args:
        sink (DecisionSink): takes each record as an entry point raises it.
    """
    return _bind_changes(refusals=sink)


def line_running() -> bool:
    """Whether a typed line is running in this context: the entry point it
    reaches is inside a command, not a file tool's or the host's own
    call."""
    return _caller_storage.get().refusals is not None


def set_explaining(
    trace: list[VfsExplanation] | DryRun | None,
) -> CallerToken:
    """Make the calls in this context a dry run: the op gate notes on
    ``trace`` what it would answer and stops the op before any backend
    or cache is touched. ``DryRun.DECIDING`` is what a policy does while
    it decides the op explained: its reads run, nothing changes.

    Args:
        trace (list[VfsExplanation] | DryRun | None): where the gate notes
            its answers, DECIDING for a deciding policy's ops, None to
            run.
    """
    return _bind_changes(explaining=trace)


def explaining() -> list[VfsExplanation] | DryRun | None:
    """The dry run's trace when the calls in this context only explain,
    DECIDING while its policies decide, None when they run."""
    return _caller_storage.get().explaining


def note_decision(decision: PolicyDecision) -> None:
    """Hand an entry point's refusal to the line running in this context; an
    entry point reached outside any line (a programmatic op) has no line to
    tell, and the record rides the raised error alone.

    Args:
        decision (PolicyDecision): the policy's record.
    """
    sink = _caller_storage.get().refusals
    if sink is not None:
        sink(decision)


def walk_probe_for(virtual: str) -> WalkProbe | None:
    """The current mount's walk probe when it owns the operand.

    Args:
        virtual (str): the operand's virtual path.
    """
    bound = _caller_storage.get().walk_probe
    if bound is None or owner_prefix((bound[0],), virtual) is None:
        return None
    return bound[1]


def set_redirect_paths(
    node_id: int,
    paths: tuple[PathSpec, ...],
    runner: RedirectRunner | None = None,
    syntax: tuple[Redirect, ...] = (),
) -> CallerToken:
    """Bind a statement's expanded redirect targets to the command node
    they belong to, for that node's run.

    The redirect layer expands the targets before the command executes
    (a ``$()`` in one runs exactly once there), so the admission gate
    deep in command dispatch cannot re-derive them; it reads them here
    instead. Keyed by the node id so a nested line expanded
    on the way to the command (a ``$()`` operand, an ``eval``) never
    inherits the outer statement's targets.

    The runner applies redirects after command words expand, admitting
    each resolved target before opening it. Nested expansions retain
    their own command identity and never inherit this runner.

    Args:
        node_id (int): the command node the targets belong to.
        paths (tuple[PathSpec, ...]): the expanded targets.
        runner (RedirectRunner | None): runs the command under its redirects.
        syntax (tuple[Redirect, ...]): pending redirects to carry through a rewrite.
    """
    return _bind_changes(redirects=(node_id, paths, runner, syntax))


def redirect_paths_for(node_id: int) -> tuple[PathSpec, ...]:
    """The redirect targets bound to this command node, empty for any
    other node or when none are bound.

    Args:
        node_id (int): the command node about to be admitted.
    """
    bound = _caller_storage.get().redirects
    if bound is None or bound[0] != node_id:
        return ()
    return bound[1]


def redirect_syntax_for(node_id: int) -> tuple[Redirect, ...]:
    """Pending redirects, before a rewritten command reaches admission.

    Args:
        node_id (int): the command or rewritten program holding the redirects.
    """
    bound = _caller_storage.get().redirects
    return bound[3] if bound is not None and bound[0] == node_id else ()


def redirect_runner_for(node_id: int) -> RedirectRunner | None:
    """The runner bound with this command node's redirect targets, None
    for any other node or when none is bound.

    Args:
        node_id (int): the command node just admitted.
    """
    bound = _caller_storage.get().redirects
    if bound is None or bound[0] != node_id:
        return None
    return bound[2]


def set_program_invocation(
    session: SessionState,
    failure: str | None = None,
    reason: str = ENOENT_REASON,
) -> CallerToken:
    """Mark the line about to run in a session as a program run.

    ``find -exec`` hands its words to ``execvp``, so the head it runs is
    the coreutils program, not the shell's builtin of the same name:
    ``printf -v`` is a format string there, not an assignment. Keyed
    by the session object, which the child shells it starts inherit,
    and cleared again by a nested shell the line starts (``-exec sh -c
    ...``), so that shell's builtins are its own.

    Args:
        session (SessionState): the session the program line runs in.
        failure (str | None): what leads the report of a program the
            line cannot run, in the words of the program that execs it
            (``timeout: failed to run command 'x'``); None keeps the
            shell's.
        reason (str): why, in those words: execvp's ``No such file or
            directory``, or ``not found`` for the shell's ``exec``.
    """
    return _bind_changes(
        program=session, exec_failure=failure, exec_reason=reason
    )


def clear_program_invocation() -> CallerToken:
    """Mark the line about to run as a shell's own again: a nested shell
    (``-exec sh -c ...``) is a program, and the builtins it runs are its
    builtins, ``printf -v`` included."""
    return _bind_changes(
        program=None,
        exec_failure=None,
        exec_reason=ENOENT_REASON,
        pinned=None,
    )


def pin_head(name: str) -> CallerToken:
    """Run what follows with its head already chosen: the command search
    leaves the first word named ``name`` to Mirage's layers, as a program
    run by its path (``/usr/bin/grep``) or one ``command -p`` looked for
    on the standard PATH runs without being searched for again. Undone
    with ``reset_caller``.

    Args:
        name (str): the head's name.
    """
    return _bind_changes(pinned=PinnedHead(name))


def takes_pinned_head(name: str) -> bool:
    """Whether ``name`` is the head the running line already chose, which
    is answered once: a later word of the same name is searched.

    Args:
        name (str): the command word about to be searched for.
    """
    pinned = _caller_storage.get().pinned
    if pinned is None or pinned.spent or pinned.name != name:
        return False
    pinned.spent = True
    return True


def missing_program(name: str) -> tuple[str, str, str]:
    """How a program the line cannot run is reported: what leads the line
    before its colon, why for a name no folder on PATH holds, and what
    leads a file PATH holds that cannot run, which bash names by its path
    (empty to lead with the first). The shell's voice and ``command not
    found``; in a line a program execs (``timeout``), that program's
    words, which name the word, and execvp's reason.

    Args:
        name (str): the program's word.
    """
    caller = current_caller()
    failure = caller.exec_failure
    if failure is None:
        voice = shell_voice()
        return f"{voice}{name}", "command not found", voice
    return failure, caller.exec_reason, ""


def is_program_invocation(session: SessionState) -> bool:
    """Whether the line running in this session is a program run.

    Args:
        session (SessionState): the session a builtin is answering in.
    """
    caller = _caller_storage.get()
    marked = caller.program
    if marked is None:
        return False
    if session is marked:
        return True
    if caller.session is not session:
        return False
    evaluation = caller.evaluation
    parent = evaluation.parent if evaluation is not None else None
    while parent is not None:
        if parent.session is marked:
            return True
        parent = parent.parent
    return False


def runs_in_place(
    shell: ProcessHandle, session: SessionState, node: TSNodeLike | None
) -> bool:
    """Whether the program a shell runs now runs as the shell's own
    process, as bash execs it in the shell's place: the one command the
    process was started for (``ProcessHandle.take``), or the last a
    forked shell runs (``ends_line``). A line's own process is its
    session's ``$$``, which each of its lines takes in turn, so it stays
    the shell; and only the shell's own input runs its last command in
    place, not a line ``eval``, ``source`` or a trap runs, each of which
    names its own parse, nor a shell with an action of its own for EXIT
    or a signal, which it still has to run.

    Args:
        shell (ProcessHandle): the process the shell runs as.
        session (SessionState): the shell.
        node (TSNodeLike | None): the program's command.
    """
    return shell.one_command or (
        node is not None
        and shell.record.parent is not None
        and session._parse_head
        in (None, f"{voice_name(session)}: command substitution: ")
        and (session.exit_trap is None or session.exit_trap_inherited)
        and (
            session.signal_traps_inherited
            or not any(session.signal_traps.values())
        )
        and not is_program_invocation(session)
        and ends_line(node)
    )


def effective_mount_mode(
    mount_prefix: str,
    mount_mode: MountMode,
    access: SessionAccess | None = None,
) -> MountMode:
    """The mount mode after narrowing by the current session's cap.

    The mount's own mode is the strongest one available; a profile's mode
    can only weaken it (a READ mount stays read-only whatever the profile
    says). A mount the profile does not name keeps its own mode.

    Args:
        mount_prefix (str): the mount's prefix, e.g. ``/s3``.
        mount_mode (MountMode): the mount's configured mode.
    """
    cap = (
        _session_mode(mount_prefix)
        if access is None
        else _session_mode_of(access, mount_prefix)
    )
    return weaker_mode(mount_mode, cap)


def effective_path_mode(
    virtual: str,
    mount_prefix: str,
    mount_mode: MountMode,
    access: SessionAccess | None = None,
) -> MountMode:
    """The mode in force at one path: the whole VFS axis on the one
    anchor-depth rule.

    The mount's configured mode is narrowed by the deepest session
    statement covering the path, where a statement is the profile's
    per-mount mode (scored at the mount prefix's own depth) or a
    mode-carrying show entry (scored at its anchor depth). Deeper wins,
    so ``mounts: {/repo: r}`` with ``show: {"/repo/build": rw}`` reads
    the repo and writes only the build tree; an equal-depth pair takes
    the weaker, failing toward refusal. The configured mode stays the
    strongest answer possible: the document never grants past it.

    Args:
        virtual (str): absolute virtual path the op touches.
        mount_prefix (str): the owning mount's prefix.
        mount_mode (MountMode): the mount's configured mode.
        access (SessionAccess | None): explicit owner, else the current context.
    """
    return _path_mode_under(
        access if access is not None else get_current_session(),
        virtual,
        mount_prefix,
        mount_mode,
    )


def _path_mode_under(
    sess: SessionState | SessionAccess | None,
    virtual: str,
    mount_prefix: str,
    mount_mode: MountMode,
) -> MountMode:
    if sess is None:
        return mount_mode
    prefix = norm(mount_prefix)
    cap = (
        sess.mount_modes.get(prefix) if sess.mount_modes is not None else None
    )
    shown = sess.visibility.shown if sess.visibility is not None else None
    if cap is None and shown is None:
        return mount_mode
    return MountMode(
        visibility_matcher(sess.visibility).ask(
            "effective_mode",
            path=units(virtual),
            prefix=units(prefix),
            configured=mount_mode,
            cap=cap,
        )
    )


def strongest_under_session(
    sess: SessionState | SessionAccess,
    mount_prefix: str,
    mount_mode: MountMode,
) -> MountMode:
    """The strongest mode one session reaches anywhere under a mount:
    its mount-wide mode, or a deeper show grant, still capped by the
    mount's configured mode.

    Args:
        sess (SessionState | SessionAccess): the session.
        mount_prefix (str): the mount's prefix.
        mount_mode (MountMode): the mount's configured mode.
    """
    prefix = norm(mount_prefix)
    cap = (
        sess.mount_modes.get(prefix) if sess.mount_modes is not None else None
    )
    shown = sess.visibility.shown if sess.visibility is not None else None
    if cap is None and shown is None:
        return mount_mode
    return MountMode(
        visibility_matcher(sess.visibility).ask(
            "strongest_mode",
            prefix=units(prefix),
            configured=mount_mode,
            cap=cap,
        )
    )


def strongest_mode_under(
    mount_prefix: str,
    mount_mode: MountMode,
    access: SessionAccess | None = None,
) -> MountMode:
    """The strongest mode the current session reaches anywhere under a
    mount (:func:`strongest_under_session`), the mount's own mode when no
    session is bound.

    What the whole-mount gates read: a write command stays runnable on
    a mount whose only writable region is a show entry (the dispatcher
    then refuses per path), and the interpreters' any-``x`` rule counts
    a show grant the way it counts a whole mount.

    Args:
        mount_prefix (str): the mount's prefix.
        mount_mode (MountMode): the mount's configured mode.
    """
    if access is not None:
        return strongest_under_session(access, mount_prefix, mount_mode)
    sess = get_current_session()
    if sess is None:
        return mount_mode
    return strongest_under_session(sess, mount_prefix, mount_mode)


def readonly_below(
    virtual: str,
    mount_prefix: str,
    mount_mode: MountMode,
    access: SessionAccess | None = None,
) -> str | None:
    """The path to blame when a subtree mutation reaches into a
    read-only region below its operand, None when nothing below is
    weaker.

    The dual of the per-path check, for the ops that mutate a whole
    subtree in one backend call (``rm -r``, a directory rename, a
    native ``cp -r``): the operand's own region may grant writes while
    a mode-carrying show entry holds a deeper subtree to ``r``, and the
    backend cannot honor that boundary mid-call, so the caller refuses
    the operand up front. An exact entry is blamed by its anchor, the
    row GNU would report the refusal on; a pattern names no single
    anchor, so the operand itself is blamed whenever the pattern's
    match space could reach below it, failing toward refusal.

    Args:
        virtual (str): absolute virtual path the mutation covers.
        mount_prefix (str): the owning mount's prefix.
        mount_mode (MountMode): the mount's configured mode.
        access (SessionAccess | None): explicit owner, else the current context.
    """
    return _readonly_below_under(
        access if access is not None else get_current_session(),
        virtual,
        mount_prefix,
        mount_mode,
    )


def _readonly_below_under(
    sess: SessionState | SessionAccess | None,
    virtual: str,
    mount_prefix: str,
    mount_mode: MountMode,
) -> str | None:
    if (
        sess is None
        or sess.visibility is None
        or sess.visibility.shown is None
    ):
        return None
    prefix = norm(mount_prefix)
    cap = (
        sess.mount_modes.get(prefix) if sess.mount_modes is not None else None
    )
    result = visibility_matcher(sess.visibility).ask(
        "readonly_below",
        path=units(virtual),
        prefix=units(prefix),
        configured=mount_mode,
        cap=cap,
    )
    return None if result is None else from_units(result)


def require_paths_writable(
    paths: Sequence[PathSpec],
    mount_prefix: str,
    mount_mode: MountMode,
    *,
    subtree: bool = False,
    access: SessionAccess | None = None,
) -> None:
    """Apply the same mode ceiling to command, dispatcher and namespace writes.

    Args:
        paths (Sequence[PathSpec]): written endpoints, excluding copy sources.
        mount_prefix (str): the governing mount prefix.
        mount_mode (MountMode): the configured authorization ceiling.
        subtree (bool): whether each endpoint's descendants are mutated.
        access (SessionAccess | None): explicit owner, else the current context.
    """
    for path in paths:
        if (
            effective_path_mode(path.virtual, mount_prefix, mount_mode, access)
            == MountMode.READ
        ):
            raise erofs(path.virtual)
    if subtree:
        for path in paths:
            blame = readonly_below(
                path.virtual, mount_prefix, mount_mode, access
            )
            if blame is not None:
                raise erofs(blame)


def session_access(session: SessionState | None) -> SessionAccess:
    """Bind access to its owner before an asynchronous operation suspends.

    Args:
        session (SessionState | None): the owner; None answers as an
            unrestricted session with bash's default mask.
    """
    return SessionAccess(
        session_id=session.session_id if session is not None else "",
        visibility=session.visibility if session is not None else None,
        umask=session.umask if session is not None else DEFAULT_UMASK,
        shopts=session.shopts if session is not None else {},
        mount_modes=session.mount_modes if session is not None else None,
        command_limits=session.command_limits if session is not None else {},
    )
