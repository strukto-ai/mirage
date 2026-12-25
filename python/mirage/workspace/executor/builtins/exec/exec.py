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

import errno
import logging
from collections.abc import Awaitable, Callable
from itertools import groupby
from operator import itemgetter
from typing import Any

from mirage.commands.builtin.utils.paths import followed_target
from mirage.context import (
    current_caller,
    pin_head,
    reset_caller,
    set_program_invocation,
)
from mirage.context.session_context import RedirectGuard, RedirectResult
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import is_aborting, strerror_of
from mirage.io import IOResult
from mirage.io.async_line_iterator import PipeInput, SharedInput, share
from mirage.io.errors import PipeClosed
from mirage.io.stream import async_chain, close_quietly, discard_streams
from mirage.io.types import (
    ByteSource,
    DirectoryInput,
    PipeStream,
    UnreadableInput,
    materialize,
)
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.shell.console import Channel, JobConsole, JobOutput, OwnedStream
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    FD_BOTH,
    FD_CLOSE,
    FD_STDERR,
    FD_STDIN,
    FD_STDOUT,
    NOT_FOUND_STATUS,
    SIGPIPE_STATUS,
)
from mirage.shell.descriptors import (
    Descriptor,
    FileDescription,
    FileInput,
    Inherited,
    Recorder,
    bad_descriptor_line,
    named_descriptor,
    redirect_operations,
    unsupported_descriptor,
)
from mirage.shell.errors import ExitSignal
from mirage.shell.helpers import get_redirects
from mirage.shell.join import shell_join
from mirage.shell.types import NodeType as NT
from mirage.shell.types import Redirect, RedirectKind, TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.types import FileType, PathSpec
from mirage.utils.path import resolve_path
from mirage.view.types import StatPath
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.executor.builtins.exec.constants import (
    CLOSED,
    EXEC_STREAM_FIELDS,
    OPEN_FOR_READ_WRITE,
    OPEN_FOR_READING,
    OPENS_NO_FILE,
    TO_STDERR,
    TO_STDIN,
    TO_STDOUT,
)
from mirage.workspace.executor.builtins.getopt import scan_options
from mirage.workspace.executor.builtins.scope import _to_scope
from mirage.workspace.executor.builtins.script.script import (
    is_binary,
    read_script_bytes,
)
from mirage.workspace.executor.builtins.shared import (
    builtin_error,
    builtin_usage,
)
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.executor.create import (
    create_file,
    open_read,
    opened_stat,
    write_description,
)
from mirage.workspace.executor.find_action_dispatch import (
    program_head,
    ran_file,
)
from mirage.workspace.executor.statement import (
    Written,
    answer_closed,
    record_status,
    write_error_line,
    writer_forks,
)
from mirage.workspace.executor.traps import clear_traps
from mirage.workspace.lookup.search import stat_by
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)


async def handle_exec_command(
    args: list[str],
    session: SessionState,
    execute_fn: Callable[..., Any] | None = None,
    registry: MountRegistry | None = None,
    stdin: ByteSource | None = None,
    sink: JobConsole | None = None,
    stat_path: StatPath | None = None,
    links: NamespaceReader | None = None,
    dispatch: DispatchFn | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """The `exec` builtin without redirects.

    Bare `exec` is a no-op that succeeds. `exec CMD ...` runs CMD as a
    program and ends the shell with its status, as bash replaces the
    shell with it: the rest of the scope (the line at top level, a
    subshell, a substitution, a nested shell) does not run, and the
    replaced shell's actions go with it, EXIT included. A head no
    program answers to (a builtin of the shell's own, a function,
    nothing) is `exec: NAME: not found`, which ends the shell with 127
    and runs its EXIT action, as bash's does; a path that names no file
    is the loader's `No such file or directory` under the path it
    resolves to, also 127, and a file PATH finds or a path names
    without an execute bit ends it with 126, as the loader refuses it,
    as does a directory, which bash names one (`Is a directory`); bash
    has let go of the shell's actions by then, so each of these ends it
    without its EXIT action. A
    binary file is 126 too, which bash's exec says twice: the loader's
    `cannot execute binary file` and the file again with the errno it is
    left with, `Success`, or `Exec format error` under `-c`. `-c` runs
    CMD with an empty environment; `-a` and `-l` name an argv[0] that
    mirage's programs do not read, and are refused. The
    redirect-only form (`exec > file`) never reaches here: it is a
    redirected statement, handled where redirects are applied.

    CMD writes where the statement writes, as it runs, the way `eval`'s
    line does: `exec yes | head -n1` ends once head has read its line,
    and `exec cat big` never holds the file. What it returns instead (a
    statement with nowhere to write) rides the signal as it is, read by
    whichever boundary the signal reaches.

    Args:
        args (list[str]): the words after `exec`.
        session (SessionState): shell session state.
        execute_fn (Callable[..., Any] | None): runs CMD as a line of
            the shell; None where nothing can run one.
        registry (MountRegistry | None): where the head is looked up.
        stdin (ByteSource | None): the shell's standard input, CMD's.
        sink (JobConsole | None): where the statement writes, and so
            CMD; None returns its output on the signal.
        stat_path (StatPath | None): dispatcher stat, which searches
            PATH for CMD as the loader does; None leaves it to the name.
        links (NamespaceReader | None): the session's links, which PATH's
            entries are followed through.
        dispatch (DispatchFn | None): reads the file CMD names, which a
            binary one bash refuses; None runs it unread.
    """
    scan = scan_options(args, "acl")
    refused = next((f for f in scan.letters if f in "al"), None)
    if scan.bad is not None or refused is not None:
        err = (
            builtin_error("exec", f"{scan.bad}: invalid option")
            + encode_text(builtin_usage("exec"))
            if scan.bad is not None
            else builtin_error("exec", f"-{refused}: not supported")
        )
        return (
            None,
            IOResult(exit_code=2, stderr=err),
            ExecutionNode(command="exec", exit_code=2, stderr=err),
        )
    words = scan.operands
    if not words or execute_fn is None or registry is None:
        return None, IOResult(), ExecutionNode(command="exec", exit_code=0)
    head = words[0]
    answer = await program_head(
        head, session, registry, session.cwd, stat_path, links, environ=False
    )
    if answer.failure == "Permission denied" and answer.file is not None:
        refused = answer.file
        row = await stat_path(refused) if stat_path is not None else None
        why = (
            "Is a directory"
            if row is not None and row.type is FileType.DIRECTORY
            else answer.failure
        )
        # bash lets go of the shell's actions once it has a file to run, so
        # the exec it refuses ends the shell without its EXIT action.
        clear_traps(session)
        denied = ExitSignal(
            CANNOT_EXECUTE_STATUS,
            stderr=encode_text(f"{shell_voice()}{refused}: {why}\n")
            + builtin_error("exec", f"{refused}: cannot execute: {why}"),
        )
        denied.cleared = True
        raise denied
    if answer.failure is not None:
        missing = ExitSignal(
            NOT_FOUND_STATUS,
            stderr=(
                encode_text(
                    f"{shell_voice()}{answer.file}: {answer.failure}\n"
                )
                if "/" in head and answer.file is not None
                else builtin_error("exec", f"{head}: not found")
            ),
        )
        if "/" in head and answer.file is not None:
            clear_traps(session)
            missing.cleared = True
        raise missing
    # The file the loader is handed, by the path it resolves to.
    loaded = resolve_path(head, session.cwd) if "/" in head else answer.file
    if loaded is not None and dispatch is not None:
        try:
            data = await read_script_bytes(
                dispatch, loaded, session.cwd, sample=True
            )
        except FS_ERRORS as exc:
            # The run reads it again and answers for a file it cannot.
            logger.debug("exec: %s reads as %r", loaded, exc)
            data = b""
        if is_binary(data):
            clear_traps(session)
            voice = shell_voice()
            left = "Exec format error" if "c" in scan.letters else "Success"
            binary = ExitSignal(
                CANNOT_EXECUTE_STATUS,
                stderr=encode_text(
                    f"{voice}{loaded}: cannot execute binary file: "
                    f"Exec format error\n{voice}{loaded}: {left}\n"
                ),
            )
            binary.cleared = True
            raise binary
    if answer.file is not None:
        # The file bash's search found runs by its path, as bash execs it.
        words = (ran_file(answer.file), *words[1:])
    line = ("command " if answer.shadowed else "") + shell_join(words)
    clear_traps(session)
    # CMD replaces a forked shell, so its process is CMD's from here on:
    # a signal that ends CMD ends it.
    runner = current_caller().process
    if runner is not None and runner.record.parent is not None:
        runner.one_command = True
    token = set_program_invocation(
        session, f"{shell_voice()}exec: {head}", "not found"
    )
    # `-c` empties the environment with Mirage's own `env`, which PATH is
    # not searched for.
    pinned = pin_head("env") if "c" in scan.letters else None
    try:
        io = await execute_fn(
            ("env -i " if "c" in scan.letters else "") + line,
            session_id=session.session_id,
            stdin=stdin,
            sink=sink,
        )
    finally:
        if pinned is not None:
            reset_caller(pinned)
        reset_caller(token)
    replaced = ExitSignal(
        io.exit_code, stderr=await io.materialize_stderr(), stdout=io.stdout
    )
    replaced.replaced, replaced.unrouted, replaced.cleared = head, True, True
    raise replaced


async def install_exec_redirects(
    dispatch: DispatchFn,
    session: SessionState,
    redirects: list[Redirect],
    stdin: ByteSource | None = None,
    expand: Callable[[Redirect], Awaitable[Redirect]] | None = None,
    guard: RedirectGuard | None = None,
    follow: Callable[[str], str] | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Point the shell's own streams at files for the rest of the shell.

    The redirect-only `exec` form: `exec > file` sends every later
    statement's stdout to `file`, `exec 2> file` its stderr, `exec <
    file` feeds its stdin, and `exec >> file` appends. `2>&1` and `>&2`
    copy one stream's current target onto the other, and `>&-` / `<&-`
    close one. The output file is opened (created, and truncated unless
    appending) now, as bash opens it at `exec` time, so `exec > f`
    leaves an empty `f` even if nothing is written afterwards. A target
    that cannot be opened is bash's shell-attributed error and leaves
    the redirects unchanged, every earlier one on the line included
    (`_roll_back`). Numbered descriptors use the same bindings and
    share open file descriptions when duplicated, and a copy of a
    terminal stream stays that stream when the shell later rebinds its
    own (`exec 3>&1; exec >f`).

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): shell session state.
        redirects (list[Redirect]): the redirects in source order.
        stdin (ByteSource | None): current input for duplication.
        expand (Callable | None): expand each target immediately before opening.
        guard (RedirectGuard | None): admit each file target before it
            opens; a refusal rolls back as a failed open does, its
            decision kept on the result.
        follow (Callable[[str], str] | None): resolves a path's links,
            which name the directory an ``exec <`` opened.
    """
    bad_fd = unsupported_descriptor(redirects)
    if bad_fd is not None:
        return _exec_failure(bad_descriptor_line(bad_fd))
    before = session.open_inputs()
    owned: list[SharedInput] = []
    saved = {name: getattr(session, name) for name in EXEC_STREAM_FIELDS}
    saved["descriptors"] = dict(session.descriptors)
    try:
        err = await _install(
            owned, dispatch, session, redirects, stdin, expand, guard, follow
        )
    except BaseException:
        for name, value in saved.items():
            setattr(session, name, value)
        await session.release_inputs(owned)
        raise
    if err is None:
        await session.release_inputs(before + owned)
        await session.let_go_substitutions()
        _settle_holds(session)
        return None, IOResult(), ExecutionNode(command="exec", exit_code=0)
    try:
        if isinstance(err, bytes):
            return await _roll_back(dispatch, session, saved, err)
        refused = err[1]
        rolled = await _roll_back(
            dispatch, session, saved, await materialize(refused.stderr)
        )
        rolled[1].decision = refused.decision
        return rolled
    finally:
        await session.release_inputs(before + owned)


async def _install(
    owned: list[SharedInput],
    dispatch: DispatchFn,
    session: SessionState,
    redirects: list[Redirect],
    stdin: ByteSource | None,
    expand: Callable[[Redirect], Awaitable[Redirect]] | None,
    guard: RedirectGuard | None,
    follow: Callable[[str], str] | None,
) -> bytes | RedirectResult | None:
    for raw in redirects:
        redirect = raw if expand is None else await expand(raw)
        named = named_descriptor(
            redirect, lambda fd: fd in session.descriptors
        )
        if (
            named is not None
            and _identity(session, named[0].target)[0] == CLOSED
        ):
            label = (
                redirect.target.raw_path
                if isinstance(redirect.target, PathSpec)
                else str(redirect.target)
            )
            missing = FileNotFoundError(
                errno.ENOENT, "No such file or directory"
            )
            return _error_line(label, missing)
        target = redirect.target
        if (
            named is None
            and guard is not None
            and isinstance(target, (str, PathSpec))
            and redirect.kind not in OPENS_NO_FILE
        ):
            scope = _to_scope(target) if isinstance(target, str) else target
            refused = await guard((scope,), stdin, raw)
            if refused is not None:
                return refused
        for operation in named or redirect_operations(redirect):
            error = await _install_descriptor(
                owned, dispatch, session, operation, stdin, follow
            )
            if error is not None:
                return error
    return None


async def _install_descriptor(
    owned: list[SharedInput],
    dispatch: DispatchFn,
    session: SessionState,
    redirect: Redirect,
    stdin: ByteSource | None,
    follow: Callable[[str], str] | None,
) -> bytes | None:
    fd = redirect.fd
    target = redirect.target
    if redirect.kind == RedirectKind.UNEXPANDED and isinstance(
        target, ExitSignal
    ):
        return target.stderr
    if redirect.kind == RedirectKind.AMBIGUOUS:
        word = target.raw_path if isinstance(target, PathSpec) else str(target)
        return encode_text(f"{word}: ambiguous redirect\n")
    if redirect.kind in (RedirectKind.HEREDOC, RedirectKind.HERESTRING):
        text = str(target) + (
            "\n" if redirect.kind == RedirectKind.HERESTRING else ""
        )
        _bind(
            session,
            fd,
            OPEN_FOR_READING,
            False,
            SharedInput(encode_text(text)),
        )
        return None
    if isinstance(target, int):
        if target == fd:
            return None
        identity, append = (
            (CLOSED, False)
            if target == FD_CLOSE
            else _identity(session, target)
        )
        if identity == CLOSED and target != FD_CLOSE:
            return bad_descriptor_line(target)
        source = _read_end(session, target, stdin)
        original = session.descriptors.get(target)
        stream = original.stream if original is not None else None
        if (
            stream is None
            and fd > FD_STDERR
            and (original is None or original.file is None)
            and identity in (TO_STDOUT, TO_STDERR)
        ):
            stream = Inherited(
                session.terminal,
                Channel.STDOUT if identity == TO_STDOUT else Channel.STDERR,
            )
        _bind(
            session,
            fd,
            identity,
            append,
            source,
            original.file if original is not None else None,
            stream,
        )
        return None
    scope = _to_scope(target) if isinstance(target, str) else target
    try:
        if redirect.kind in (RedirectKind.STDIN, RedirectKind.READWRITE):
            directory = False
            fstat = opened_stat(dispatch, scope, follow)
            data: ByteSource
            try:
                data, endless = await open_read(dispatch, scope)
            except FileNotFoundError:
                if redirect.kind != RedirectKind.READWRITE:
                    raise
                data, endless = b"", False
            except IsADirectoryError:
                if redirect.kind == RedirectKind.READWRITE:
                    raise
                data = DirectoryInput(followed_target(scope, follow), fstat)
                endless, directory = False, True
            if redirect.kind == RedirectKind.READWRITE:
                file = FileDescription(scope, opened=True)
                file.source = FileInput(
                    file, data or b"", fstat, followed_target(scope, follow)
                )
                owned.append(file.source)
                await create_file(dispatch, session, scope, b"", append=True)
                _bind(
                    session,
                    fd,
                    OPEN_FOR_READ_WRITE + scope.virtual,
                    False,
                    file.source,
                )
            else:
                reading: ByteSource | PipeInput = data
                if isinstance(data, PipeStream):
                    # The descriptor keeps the pipe; each read takes it anew.
                    await close_quietly(data)
                    reading = PipeInput(data.path, data.end)
                source = SharedInput(
                    reading,
                    seekable=not (
                        endless or directory or isinstance(data, PipeStream)
                    ),
                    fstat=None if isinstance(data, PipeStream) else fstat,
                    path=(
                        None
                        if isinstance(data, PipeStream)
                        else followed_target(scope, follow)
                    ),
                )
                if not isinstance(data, PipeStream):
                    owned.append(source)
                _bind(
                    session,
                    fd,
                    OPEN_FOR_READING + scope.virtual,
                    False,
                    source,
                )
        else:
            pipe = await create_file(
                dispatch, session, scope, b"", append=redirect.append
            )
            target = pipe or scope
            file = FileDescription(
                target,
                append=redirect.append,
                opened=True,
                pipe=pipe is not None,
            )
            for claimed in [1, 2] if fd == FD_BOTH else [fd]:
                _bind(
                    session,
                    claimed,
                    target.virtual,
                    redirect.append,
                    file=file,
                )
    except PipeClosed:
        raise
    except Exception as exc:
        if isinstance(exc, SyncModeNotImplementedError) or is_aborting(exc):
            raise
        return _error_line(scope.raw_path, exc)
    return None


async def _roll_back(
    dispatch: DispatchFn,
    session: SessionState,
    saved: dict[str, str | bytes | bool | None],
    err: bytes,
) -> tuple[bytes | None, IOResult, ExecutionNode]:
    """Undo a redirect list that failed part-way, the way bash does.

    bash keeps the side effect of opening each earlier target (`exec
    >f </missing` leaves an empty `f`) but puts every descriptor back
    where it stood before the line, so an `echo` after it still reaches
    the terminal. The diagnostic itself goes through the descriptors as
    they stood at the failure, which is why `exec 2>e </missing` writes
    it into `e` and `exec 2>&1 </missing` prints it on stdout.

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): shell session state.
        saved (dict[str, str | bytes | bool | None]): the stream fields
            as they stood before the line.
        err (bytes): the diagnostic of the redirect that failed.
    """
    partial = session.exec_stderr
    for name, value in saved.items():
        setattr(session, name, value)
    out, err_bytes, _ = await _route(
        dispatch, session, partial, err, TO_STDERR
    )
    return _exec_failure(
        await materialize(err_bytes) or None, await materialize(out) or None
    )


def _error_line(label: str, exc: Exception) -> bytes:
    """bash's line for a redirect target it could not open.

    Args:
        label (str): the target as typed.
        exc (Exception): what the dispatcher raised.
    """
    return encode_text(f"{shell_voice()}{label}: {strerror_of(exc)}\n")


def _exec_failure(
    err: bytes | None,
    out: bytes | None = None,
) -> tuple[bytes | None, IOResult, ExecutionNode]:
    """The shell-attributed refusal of an `exec` redirect line.

    Args:
        err (bytes | None): the diagnostic, already in the shell's
            voice, or None once it was written where the line's own
            stderr redirect pointed.
        out (bytes | None): the diagnostic again, when that redirect
            pointed at the terminal's stdout.
    """
    return (
        out,
        IOResult(exit_code=1, stderr=err),
        ExecutionNode(command="exec", exit_code=1, stderr=err or b""),
    )


def _identity(session: SessionState, fd: int) -> tuple[str, bool]:
    """What a descriptor points at right now, named so a dup can copy it.

    A path with its append flag, `CLOSED`, a file's read end
    (`OPEN_FOR_READING` then the path), or one of the terminal's own
    streams (`&0`, `&1`, `&2`). The terminal streams are named
    rather than left as None because a dup copies the *target*, not
    the role: after `exec 1>&2`, fd 1 is the terminal's stderr whatever
    fd 2 is later pointed at, and `exec 2>&1` after that puts stderr
    back on the terminal's stderr, as bash does. Stdin is always the
    read end, so a stream bound to it (`exec 1>&0`) has nowhere to
    write, and fd 0 names its own read end unless an `exec` rebound it
    (`exec 0<&1`), which a later dup from fd 0 copies.

    Args:
        session (SessionState): shell session state.
        fd (int): the descriptor being copied.
    """
    if fd > FD_STDERR:
        descriptor = session.descriptors.get(fd)
        return (
            (descriptor.identity, descriptor.append)
            if descriptor
            else (CLOSED, False)
        )
    if fd == FD_STDIN:
        identity = session.exec_stdin_identity
        return (TO_STDIN if identity is None else identity), False
    if fd == FD_STDERR:
        return (
            TO_STDERR if session.exec_stderr is None else session.exec_stderr,
            session.exec_stderr_append,
        )
    return (
        TO_STDOUT if session.exec_stdout is None else session.exec_stdout,
        session.exec_stdout_append,
    )


def descriptor_name(session: SessionState, fd: int) -> str:
    """What a writing descriptor of a shell points at, named as a dup
    copies it (``_identity``): ``&1`` or ``&2`` for the terminal's own
    streams, a path, or ``CLOSED``.

    Args:
        session (SessionState): the shell.
        fd (int): the descriptor.
    """
    return _identity(session, fd)[0]


def _settle_holds(session: SessionState) -> None:
    """Let go of each capture the shell holds open as a child once none
    of its descriptors leads into it any more (``exec 2>/dev/null``): fd
    0 too (``exec 0>&1``), and the ones a running redirect shadows.

    Args:
        session (SessionState): the shell, its descriptors just rebound.
    """
    if not session.holds:
        return
    named = {
        descriptor_name(session, fd)
        for fd in {FD_STDIN, FD_STDOUT, FD_STDERR, *session.descriptors}
    }
    named.update(session.shadowed)
    for hold in session.holds:
        hold.settle(named)


def _passed(at: JobConsole, channel: Channel) -> bool:
    """Whether every level on the way from ``at`` passes ``channel`` on
    as it is, so no redirect between a child and its shell's terminal
    routes it.

    Args:
        at (JobConsole): where the child writes.
        channel (Channel): stdout or stderr.
    """
    left: set[Channel | OwnedStream] = {channel}
    while isinstance(at, JobOutput):
        left = at.passes(left)
        at = at.target
    return left == {channel}


class ForkRoute(JobOutput):
    """Where a child a shell starts (a job, a process substitution)
    writes: the shell's stdout and stderr as they stood then. A later
    ``exec`` moves the shell's own streams, not the child's, which goes on
    writing the terminal stream it was given (``cmd & exec 2>log`` leaves
    the job's stderr on the terminal), as a forked child keeps its
    descriptors. A channel a redirect on the way routes (``JobRoute``) is
    left to it.

    Args:
        target (JobConsole): where the shell's jobs write.
        session (SessionState): the shell.
    """

    def __init__(self, target: JobConsole, session: SessionState) -> None:
        super().__init__(target)
        self.session = session
        self.given = {
            channel: descriptor_name(session, fd)
            for fd, channel in (
                (FD_STDOUT, Channel.STDOUT),
                (FD_STDERR, Channel.STDERR),
            )
            if _passed(target, channel)
        }

    def _moved(self, channel: Channel) -> Inherited | None:
        """The terminal stream the child was given on ``channel`` once the
        shell has pointed its own elsewhere; None while it has not, once it
        has ended, or when the child was given no terminal stream there.
        Between the shell's lines no program routes its terminal, which is
        then where its jobs write (``bash -c 'exec > >(cat); echo b'``
        draining once its last line ended).

        Args:
            channel (Channel): stdout or stderr.
        """
        name = self.given.get(channel)
        fd = FD_STDOUT if channel == Channel.STDOUT else FD_STDERR
        if (
            name is None
            or self.session.closed
            or not self.session._line_open
            or descriptor_name(self.session, fd) == name
        ):
            return None
        if name == TO_STDOUT:
            return Inherited(self.session.terminal, Channel.STDOUT)
        if name == TO_STDERR:
            return Inherited(self.session.terminal, Channel.STDERR)
        return None

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Write what the child wrote on the stream it was given.

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        stream = self._moved(channel)
        if stream is None:
            await super().emit(channel, data)
        else:
            await super().emit_to(stream, data)


def _read_end(
    session: SessionState, fd: int, stdin: ByteSource | None = None
) -> SharedInput | None:
    """A new descriptor on the read end a descriptor holds, as a dup
    makes one: it shares the offset, so a read through either moves
    both. None when the descriptor holds no file's read end.

    Args:
        session (SessionState): shell session state.
        fd (int): the descriptor being copied.
    """
    if fd == FD_STDIN and stdin is not None:
        source = share(stdin)
        if not isinstance(source, SharedInput):
            return None
        # Whoever handed this input over closes it, not this copy.
        session._borrowed = [*session._borrowed, source]
        return source
    if fd > FD_STDERR:
        descriptor = session.descriptors.get(fd)
        return descriptor.source if descriptor else None
    held = (
        session.exec_stdin
        if fd == FD_STDIN
        else session.exec_stderr_input
        if fd == FD_STDERR
        else session.exec_stdout_input
    )
    return held.dup() if held is not None else None


def _bind(
    session: SessionState,
    fd: int,
    identity: str,
    append: bool,
    read_end: SharedInput | None = None,
    file: FileDescription | None = None,
    stream: Inherited | None = None,
) -> None:
    """Point a writing stream at an identity.

    A stream on its own terminal end is stored as None, the undiverted
    state every reader of `exec_stdout`/`exec_stderr` already knows.

    Args:
        session (SessionState): shell session state.
        fd (int): the descriptor being bound, 1 or 2.
        identity (str): what `_identity` named, or `CLOSED`.
        append (bool): whether writes append, for a path.
        read_end (SharedInput | None): the file's read end, for an
            `OPEN_FOR_READING` identity.
        file (FileDescription | None): the open file it shares.
        stream (Inherited | None): the terminal stream it copies.
    """
    session.descriptors[fd] = Descriptor(
        identity,
        append,
        read_end,
        read_end.description if isinstance(read_end, FileInput) else file,
        stream,
    )
    if fd > FD_STDERR:
        return
    if fd == FD_STDIN:
        session.exec_stdin = read_end
        session.exec_stdin_identity = (
            None if identity == TO_STDIN else identity
        )
        session.exec_stdin_unreadable = (
            UnreadableInput(closed=identity == CLOSED)
            if read_end is None and identity != TO_STDIN
            else None
        )
    elif fd == FD_STDERR:
        session.exec_stderr = None if identity == TO_STDERR else identity
        session.exec_stderr_append = append
        session.exec_stderr_input = read_end
    else:
        session.exec_stdout = None if identity == TO_STDOUT else identity
        session.exec_stdout_append = append
        session.exec_stdout_input = read_end


async def _route(
    dispatch: DispatchFn,
    session: SessionState,
    binding: str | None,
    data: ByteSource,
    own: str,
) -> tuple[ByteSource | None, ByteSource | None, bool]:
    """Deliver one stream's bytes where its binding points.

    To the terminal's stdout, to the terminal's stderr, into a file, or
    nowhere. Returns the bytes for each terminal stream and whether the
    write failed: a stream bound to stdin (`exec 1>&0`) or to a file's
    read end (`exec 1<f`) cannot be written, which is bash's
    `write error: Bad file descriptor`.

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): shell session state.
        binding (str | None): the stream's `exec` binding.
        data (bytes): what the statement wrote on it.
        own (str): the stream's own terminal end, used when undiverted.
    """
    target = own if binding is None else binding
    descriptor = session.descriptors.get(1 if own == TO_STDOUT else 2)
    if (
        descriptor is not None
        and descriptor.file is not None
        and descriptor.identity == target
    ):
        await write_description(dispatch, session, descriptor.file, data)
        return None, None, False
    if target.startswith(OPEN_FOR_READ_WRITE):
        source = (
            session.exec_stdout_input
            if own == TO_STDOUT
            else session.exec_stderr_input
        )
        if isinstance(source, FileInput):
            await write_description(
                dispatch, session, source.description, data
            )
            return None, None, False
    if target == TO_STDOUT:
        return data, None, False
    if target == TO_STDERR:
        return None, data, False
    if target == TO_STDIN or target.startswith(OPEN_FOR_READING):
        await discard_streams(data)
        return None, None, True
    if target == CLOSED:
        await discard_streams(data)
    else:
        await _append(dispatch, target, data)
    return None, None, False


async def route_rebound(
    dispatch: DispatchFn,
    session: SessionState,
    channel: Channel,
    data: bytes,
) -> tuple[ByteSource | None, ByteSource | None, bool] | None:
    """Send one write where an ``exec`` binding points its channel, for
    a redirect level whose own descriptor the binding shadows: None
    while the channel is unbound, else what is left for the level's
    stdout and stderr (``exec >&2`` crosses over, a file takes it all)
    and whether the binding refused the write (``exec 1<f``).

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): shell session state.
        channel (Channel): the stream the write is on.
        data (bytes): the bytes written.
    """
    stdout = channel == Channel.STDOUT
    binding = session.exec_stdout if stdout else session.exec_stderr
    if binding is None:
        return None
    return await _route(
        dispatch, session, binding, data, TO_STDOUT if stdout else TO_STDERR
    )


def _stdout_to_stderr(node: TSNodeLike) -> bool:
    """Whether a statement sends its own stdout to stderr (``>&2``).

    What tells a writer's failed write from a lost diagnostic under an
    unwritable stderr: bash's ``echo hi >&2`` reports 1 when the write
    fails, while a program whose diagnostic could not be delivered keeps
    its own status.

    Args:
        node (TSNodeLike): the statement's parsed node.
    """
    if node.type != NT.REDIRECTED_STATEMENT:
        return False
    _, redirects = get_redirects(node)
    return any(
        isinstance(r.target, int)
        and r.target == FD_STDERR
        and r.fd in (FD_STDOUT, FD_BOTH)
        for r in redirects
    )


def diverted_file(
    session: SessionState, sink: JobConsole | None
) -> str | FileDescription | None:
    """The regular file a statement of a shell's own loop writes its
    stdout to: where ``exec`` bound the shell's stdout while that binding
    stands (``exec >g``), as ``divert_statement`` sends it, else where
    the loop's sink writes (``Recorder.output_file``), a streamed
    redirect's description shared as it is.

    Args:
        session (SessionState): the shell.
        sink (JobConsole | None): where the loop writes.
    """
    if session.exec_stdout is not None:
        bound = session.descriptors.get(FD_STDOUT)
        file = None if bound is None else bound.file
        if file is None or file.source is not None or file.pipe:
            return None
        return file.scope.virtual
    return sink.output_file if isinstance(sink, Recorder) else None


async def divert_statement(
    dispatch: DispatchFn | None,
    session: SessionState,
    written: list[Written],
    io: IOResult,
    statement: TSNodeLike,
    command: str,
) -> list[Written]:
    """Send one statement's output where the shell's `exec` bindings point.

    Called after each statement of a shell's own loop; with no `exec`
    redirect in force the output passes through. A stream bound to a
    file is appended to it (the first write to each target having
    truncated it at `exec` time), one bound to the other terminal
    stream crosses over (`exec 2>&1` puts stderr on stdout), a closed
    one is dropped, and one bound to stdin fails with bash's `write
    error: Bad file descriptor`, which is reported on stderr through
    stderr's own binding and makes the statement's status 1, which `$?`
    shows. An unwritable stderr fails only a statement that sent its own
    stdout there (``>&2``); a lost diagnostic leaves the status the
    command earned. A closed pipe is SIGPIPE for the writer: a program or
    subshell ends with 141, the shell's own write ends the shell. Returns
    what is left for the terminal, in the order it was written.

    Args:
        dispatch (DispatchFn | None): op dispatcher, None for a loop
            that diverts nothing.
        session (SessionState): shell session state.
        written (list[Written]): the statement's output in order; what
            went to the terminal through a copy keeps its place.
        io (IOResult): the statement's result; its exit status is
            amended in place.
        statement (TSNodeLike): the statement that wrote it.
        command (str): the statement's recorded line; its first word
            names the writer in a write error.
    """
    if dispatch is None or (
        session.exec_stdout is None and session.exec_stderr is None
    ):
        return written
    earned = io.exit_code
    rest: list[Written] = []
    failed = unwritable = False
    runs = [
        (channel, kept, async_chain([chunk[1] for chunk in run]))
        for (channel, kept), run in groupby(written, key=itemgetter(0, 2))
    ]
    for index, (channel, kept, data) in enumerate(runs):
        if kept:
            rest.append((channel, data, True))
            continue
        try:
            refused = await _routed(dispatch, session, channel, data, rest)
        except PipeClosed:
            # SIGPIPE keeps what the writer already said on stderr.
            for later, kept_later, more in runs[index + 1 :]:
                if later != Channel.STDERR:
                    continue
                if kept_later:
                    rest.append((later, more, True))
                else:
                    await _routed(dispatch, session, later, more, rest)
            if channel == Channel.STDOUT and await answer_closed(
                io,
                lambda said, data: _routed(
                    dispatch, session, said, data, rest
                ),
            ):
                break
            if not writer_forks(statement, session, io):
                raise ExitSignal(SIGPIPE_STATUS) from None
            io.exit_code = SIGPIPE_STATUS
            break
        if refused:
            failed = failed or channel == Channel.STDOUT
            unwritable = unwritable or channel == Channel.STDERR
    if failed:
        line = write_error_line(command)
        io.exit_code = 1
        await _routed(dispatch, session, Channel.STDERR, line, rest)
    elif unwritable and io.exit_code == 0 and _stdout_to_stderr(statement):
        io.exit_code = 1
    if io.exit_code != earned:
        record_status(session, io.exit_code)
    return rest


async def _routed(
    dispatch: DispatchFn,
    session: SessionState,
    channel: Channel,
    data: ByteSource,
    rest: list[Written],
) -> bool:
    """Route one run of output through its stream's binding, adding what
    reaches the terminal to ``rest``; True when the write failed.

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): shell session state.
        channel (Channel): the stream the statement wrote on.
        data (bytes): the bytes, in the order they were written.
        rest (list[Written]): what is left for the terminal so far.
    """
    stdout = channel == Channel.STDOUT
    out, err, failed = await _route(
        dispatch,
        session,
        session.exec_stdout if stdout else session.exec_stderr,
        data,
        TO_STDOUT if stdout else TO_STDERR,
    )
    rest.extend(
        (stream, part, False)
        for stream, part in ((Channel.STDOUT, out), (Channel.STDERR, err))
        if part
    )
    return failed


async def _append(dispatch: DispatchFn, target: str, data: ByteSource) -> None:
    """Append bytes to an `exec` target, or drop them if it is closed.

    Args:
        dispatch (DispatchFn): op dispatcher.
        target (str): the target path, or `""` for a closed stream.
        data (bytes): the bytes to write.
    """
    if target == CLOSED:
        return
    scope = _to_scope(target)
    try:
        await dispatch("append", scope, data=data)
    except PipeClosed:
        raise
    except Exception as exc:
        if isinstance(exc, SyncModeNotImplementedError) or is_aborting(exc):
            raise
        logger.debug("exec write failed for %s: %s", target, exc)


async def exec_builtin(call: BuiltinCall) -> Result:
    """The ``exec`` arm.

    The redirect-only form is intercepted where redirects are applied;
    a bare ``exec`` reaching here has no redirects, and ``exec cmd`` is
    the form that runs the command and ends the shell.

    Args:
        call (BuiltinCall): the invocation.
    """
    return await handle_exec_command(
        list(call.argv.args),
        call.context.session,
        call.execute_fn,
        call.registry,
        call.stdin,
        call.sink,
        stat_by(call.dispatch),
        call.namespace.session_links(call.context.session),
        call.dispatch,
    )
