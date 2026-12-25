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
import logging
from collections.abc import Awaitable, Callable, Iterable
from contextlib import aclosing
from functools import partial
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
from mirage.execution.job.waits import Held
from mirage.io import IOResult
from mirage.io.async_line_iterator import PipeInput, SharedInput, share
from mirage.io.cooperative import chunks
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
from mirage.shell.console import Channel, JobConsole, JobOutput
from mirage.shell.console.types import OwnedStream
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    FD_BOTH,
    FD_CLOSE,
    FD_STDERR,
    FD_STDIN,
    FD_STDOUT,
    NOT_FOUND_STATUS,
    OUTPUT_FDS,
    SIGPIPE_STATUS,
)
from mirage.shell.descriptors import (
    Descriptor,
    FileDescription,
    FileInput,
    Inherited,
    Recorder,
    bad_descriptor_line,
    deliver,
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
    EXEC_STREAM_UNBOUND,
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
    FileWriters,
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
    StatementRecorder,
    Written,
    answer_closed,
    land,
    record_status,
    statement_output,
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
    session.kept = ()
    settle_holds(session)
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
        settle_holds(session)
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
        if identity in (TO_STDOUT, TO_STDERR):
            # A forked shell copies its stream as it has it, wherever the
            # shell around it had moved that one.
            stream = _own_stream(session, target) or stream
        if stream is not None and stream.owner is session.terminal:
            identity = (
                TO_STDOUT if stream.channel == Channel.STDOUT else TO_STDERR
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
    moved = session.rebound(FD_STDERR)
    for name, value in saved.items():
        setattr(session, name, value)
    if moved is None:
        return _exec_failure(err)
    if moved.stream is None:
        try:
            await write_moved(dispatch, session, moved, err)
        except PipeClosed:
            raise
        except Exception as exc:
            if isinstance(exc, SyncModeNotImplementedError) or is_aborting(
                exc
            ):
                raise
            logger.debug("exec write failed for %s: %s", moved.identity, exc)
    elif not await deliver(
        None, moved.stream, err, current_caller().enclosing
    ):
        return (
            _exec_failure(None, err)
            if moved.stream.channel == Channel.STDOUT
            else _exec_failure(err)
        )
    return _exec_failure(None)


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
    if fd == FD_STDIN:
        identity = session.exec_stdin_identity
        return (TO_STDIN if identity is None else identity), False
    descriptor = session.descriptors.get(fd)
    if descriptor is not None:
        return descriptor.identity, descriptor.append
    own = {FD_STDOUT: TO_STDOUT, FD_STDERR: TO_STDERR}
    return own.get(fd, CLOSED), False


def held_stream(session: SessionState, fd: int) -> Inherited | None:
    """The stream a descriptor of a shell writes, whatever redirects it was
    copied under (``Inherited.origin``): the shell's own stdout or stderr
    as it was given them, or another shell's; None for a file or a closed
    one.

    Args:
        session (SessionState): the shell.
        fd (int): the descriptor.
    """
    own = _own_stream(session, fd)
    if own is not None:
        return own
    descriptor = session.descriptors.get(fd)
    stream = None if descriptor is None else descriptor.stream
    return stream if stream is None or stream.origin is None else stream.origin


def _own_stream(session: SessionState, fd: int) -> Inherited | None:
    """The shell's own stdout or stderr as it was given them; None for
    another descriptor, or one a redirect or an ``exec`` pointed elsewhere.

    Args:
        session (SessionState): the shell.
        fd (int): the descriptor.
    """
    taken = any(fd in level.shadowed for level in session.levels)
    for channel, own in OUTPUT_FDS.items():
        if own == fd and not taken and session.moved(fd) is None:
            return Inherited(session.terminal, channel)
    return None


def settle_holds(session: SessionState) -> None:
    """Let go of each capture the shell holds open as a child once none
    of its descriptors leads into it any more (``exec 2>/dev/null``, a
    job's own ``> f``): fd 0 too (``exec 0>&1``), and the ones set aside
    for a redirect (``set_aside``).

    Args:
        session (SessionState): the shell, its descriptors just rebound.
    """
    if not session.holds:
        return
    streams = [
        *session.set_aside(),
        *(
            held_stream(session, fd)
            for fd in {FD_STDOUT, FD_STDERR, *session.descriptors}
        ),
    ]
    held = {
        own
        for stream in streams
        if (own := _held_as(session, stream)) is not None
    }
    for hold in session.holds:
        hold.settle(held)


def _held_as(session: SessionState, stream: Inherited | None) -> Held | None:
    """How the holds a shell shares name a stream it writes; None for no
    stream, and for its stdout or stderr when it was given a file as that.

    Args:
        session (SessionState): the shell.
        stream (Inherited | None): the stream.
    """
    if stream is None:
        return None
    owner = None if stream.owner is session.terminal else stream.owner
    return session.held_as.get(
        (stream.owner, stream.channel), (owner, stream.channel)
    )


def share_holds(session: SessionState, child: SessionState) -> None:
    """Have a subshell that takes its shell's place hold what the shell
    holds: its stdout and stderr are what the shell's are now
    (``( cmd ) 2>/dev/null &``), and a copy of the shell's own names them
    still (``( cmd >&3 ) 3>&1 &``).

    Args:
        session (SessionState): the shell.
        child (SessionState): the subshell.
    """
    child.holds = session.holds
    child.held_as = dict(session.held_as)
    for channel, fd in OUTPUT_FDS.items():
        for owner, stream in (
            (session.terminal, Inherited(session.terminal, channel)),
            (child.terminal, held_stream(session, fd)),
        ):
            child.held_as[owner, channel] = _held_as(session, stream)


class ForkRoute(JobOutput):
    """Where a child a shell starts (a job, a process substitution), or a
    redirect it runs, writes: the shell's stdout and stderr as they stood
    then. A later ``exec`` moves the shell's own streams, not the child's,
    which goes on writing the stream it was given (``cmd & exec 2>log``
    leaves the job's stderr on the terminal), as a forked child keeps its
    descriptors. What stands as the redirect running the shell left it goes
    on to that (``JobRoute``).

    Args:
        target (JobConsole): where the shell's jobs write.
        session (SessionState): the shell.
        dispatch (DispatchFn): op dispatcher, for a file an ``exec`` of
            the shell had moved a stream to.
    """

    def __init__(
        self, target: JobConsole, session: SessionState, dispatch: DispatchFn
    ) -> None:
        super().__init__(target)
        self.session = session
        self.dispatch = dispatch
        self.under = bool(session.levels)
        self.given = {
            channel: session.rebound(fd) for channel, fd in OUTPUT_FDS.items()
        }

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Write what the child wrote on the stream it was given: with the
        shell's own output while the shell still has it there, among what
        its statement writes. Between the shell's lines no program routes
        its terminal, which is then where its jobs write (``bash -c 'exec
        > >(cat); echo b'`` draining once its last line ended).

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        given = self.given.get(channel)
        if given is not None and given.stream is None:
            await write_moved(self.dispatch, self.session, given, data)
        elif given is not None and given.stream is not None:
            await super().emit_to(given.stream, data)
        elif (
            self.under
            or self.session.closed
            or not self.session._line_open
            or self.session.moved(OUTPUT_FDS[channel], 0) is None
        ):
            await super().emit(channel, data)
        else:
            await super().emit_to(
                Inherited(self.session.terminal, channel), data
            )

    def passes(
        self, streams: set[Channel | OwnedStream]
    ) -> set[Channel | OwnedStream]:
        """Which of the shell's streams the child's reach, as it was given
        them.

        Args:
            streams (set[Channel | OwnedStream]): what the child writes.
        """
        reached: set[Channel | OwnedStream] = set()
        for stream in streams:
            given = self.given[stream] if isinstance(stream, Channel) else None
            if given is None:
                reached.add(stream)
            elif given.stream is not None:
                reached.add(given.stream)
        return reached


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
        session.borrow_input(source)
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

    Stdout or stderr back where the shell, or the redirect running it,
    has it (``_as_given``) is stored as None, the undiverted state every
    reader of `exec_stdout`/`exec_stderr` already knows.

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
    bound = Descriptor(
        identity,
        append,
        read_end,
        read_end.description if isinstance(read_end, FileInput) else file,
        stream,
    )
    session.descriptors[fd] = bound
    if fd > FD_STDERR:
        return
    kept = fd != FD_STDIN and _as_given(session, fd, bound)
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
        session.exec_stderr = None if kept else identity
        session.exec_stderr_input = read_end
    else:
        session.exec_stdout = None if kept else identity
        session.exec_stdout_input = read_end


def _as_given(session: SessionState, fd: int, bound: Descriptor) -> bool:
    """Whether a binding of stdout or stderr is what the innermost running
    redirect that took it over points it at, or the shell's own terminal
    where none did (``exec 3>&1 >f; exec >&3``). A closed one never is, as
    it holds nothing to tell it by.

    Args:
        session (SessionState): the shell.
        fd (int): the descriptor, 1 or 2.
        bound (Descriptor): what an ``exec`` points it at.
    """
    for level in reversed(session.levels):
        if fd in level.shadowed:
            given = level.shadowed[fd].given
            return (
                bound.file is given.file
                and bound.stream is given.stream
                and bound.source is given.source
                and CLOSED not in (bound.identity, given.identity)
            )
    own = Channel.STDOUT if fd == FD_STDOUT else Channel.STDERR
    return (
        bound.stream is not None
        and bound.stream.owner is session.terminal
        and bound.stream.channel == own
    )


def own_output(session: SessionState, fds: Iterable[int]) -> None:
    """Point a forked shell's stdout, or stderr, at the pipe or the capture
    it was forked onto, in place of what the shell around it had there.

    Args:
        session (SessionState): the forked shell.
        fds (Iterable[int]): the descriptors, 1 or 2.
    """
    for fd in fds:
        for name, value in EXEC_STREAM_UNBOUND[fd].items():
            setattr(session, name, value)
        session.descriptors.pop(fd, None)


async def write_moved(
    dispatch: DispatchFn,
    session: SessionState,
    moved: Descriptor,
    data: ByteSource,
) -> bool:
    """Write what went to a stream an ``exec`` moved to a file or away;
    False when the descriptor takes no write: one bound to stdin
    (`exec 1>&0`) or to a file's read end (`exec 1<f`), which is bash's
    `write error: Bad file descriptor`.

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): shell session state.
        moved (Descriptor): where the stream points.
        data (ByteSource): what was written on it.
    """
    if moved.file is not None:
        await write_description(dispatch, session, moved.file, data)
        return True
    await discard_streams(data)
    return moved.identity == CLOSED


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
        return file
    return sink.output_file if isinstance(sink, Recorder) else None


async def divert_statement(
    recorder: StatementRecorder,
    written: list[Written],
    io: IOResult,
    statement: TSNodeLike,
    command: str,
) -> list[Written]:
    """Send what one statement returned where the shell's `exec` bindings
    point, and answer for what it wrote there as it ran.

    Called after each statement of a shell's own loop; with no `exec`
    redirect in force the output passes through. What a stream bound to
    a file takes is written there (the file was truncated at `exec`
    time), and is all in place before the next statement runs. One bound
    to another stream crosses over (`exec 2>&1` puts stderr on stdout),
    and a closed one is dropped. One bound to stdin fails with bash's
    `write error: Bad file descriptor`, and a file whose store refused
    the bytes with the words a redirect onto it has, which is reported on
    stderr through stderr's own binding and makes the statement's status
    1, which `$?` shows. An unwritable stderr fails only a statement that
    sent its own stdout there (``>&2``); a lost diagnostic leaves the
    status the command earned. A closed pipe is SIGPIPE for the writer: a
    program or subshell ends with 141, the shell's own write ends the
    shell. Returns what is left for the terminal, in the order it was
    written.

    Args:
        recorder (StatementRecorder): what the statement wrote into.
        written (list[Written]): the statement's output in order.
        io (IOResult): the statement's result; its exit status is
            amended in place.
        statement (TSNodeLike): the statement that wrote it.
        command (str): the statement's recorded line; its first word
            names the writer in a write error.
    """
    session, files = recorder.session, recorder.files
    if (
        session.exec_stdout is None
        and session.exec_stderr is None
        and not recorder.dropped
        and not files.busy
        and files.failure is None
    ):
        return written
    earned = io.exit_code
    rest: list[Written] = []
    runs = [
        (channel, async_chain([chunk[1] for chunk in run]), settled)
        for (channel, settled), run in groupby(written, key=itemgetter(0, 2))
    ]
    for index, (channel, data, settled) in enumerate(runs):
        try:
            await _routed(recorder, channel, data, settled, rest)
        except PipeClosed:
            # SIGPIPE keeps what the writer already said on stderr.
            for later, more, fixed in runs[index + 1 :]:
                if later == Channel.STDERR:
                    await _routed(recorder, later, more, fixed, rest)
            if channel == Channel.STDOUT and await answer_closed(
                io,
                lambda said, data: _routed(recorder, said, data, False, rest),
            ):
                break
            if not writer_forks(statement, session, io):
                raise ExitSignal(SIGPIPE_STATUS) from None
            io.exit_code = SIGPIPE_STATUS
            break
    say = partial(_routed, recorder, Channel.STDERR, settled=False, rest=rest)
    failed = await land_files(files, session, say)
    unwritable = {on for on, name in recorder.dropped if name != CLOSED}
    recorder.dropped.clear()
    if Channel.STDOUT in failed | unwritable:
        io.exit_code = 1
        if not failed:
            await say(write_error_line(command))
    elif (
        failed | unwritable
        and io.exit_code == 0
        and _stdout_to_stderr(statement)
    ):
        io.exit_code = 1
    if io.exit_code != earned:
        record_status(session, io.exit_code)
    return rest


async def land_files(
    files: FileWriters,
    session: SessionState,
    say: Callable[[bytes], Awaitable[None]],
) -> set[Channel]:
    """Commit what a statement wrote to the files a shell's ``exec`` moved
    its streams to, and say of one whose store refused the bytes what a
    redirect onto it says.

    Args:
        files (FileWriters): the statement's files.
        session (SessionState): the shell.
        say (Callable[[bytes], Awaitable[None]]): writes its stderr, left
            alone when that is what the file takes.

    Returns:
        set[Channel]: the streams that were refused.
    """
    await files.finish()
    if files.failure is None:
        return set()
    (file, reason), files.failure = files.failure, None
    refused = {
        channel
        for channel, fd in OUTPUT_FDS.items()
        if (bound := session.moved(fd)) is not None and bound.file is file
    }
    if Channel.STDERR not in refused:
        await say(_error_line(file.scope.raw_path, reason))
    return refused or {Channel.STDOUT}


async def _routed(
    recorder: StatementRecorder,
    channel: Channel,
    data: ByteSource,
    settled: bool,
    rest: list[Written],
) -> None:
    """Send one run of output where its stream points, adding what
    reaches the terminal to ``rest``.

    Args:
        recorder (StatementRecorder): what the statement wrote into.
        channel (Channel): the stream the statement wrote on.
        data (ByteSource): the bytes, in the order they were written.
        settled (bool): they stay on the channel.
        rest (list[Written]): what is left for the terminal so far.
    """
    moved = None if settled else recorder.moved(channel)
    if moved is None:
        rest.append((channel, data, True))
    elif moved.stream is not None:
        if not await recorder.send(moved.stream, data):
            rest.append((moved.stream.channel, data, True))
    elif moved.file is not None:
        async with aclosing(chunks(data)) as source:
            async for part in source:
                await recorder.files.write(moved.file, part)
    else:
        await discard_streams(data)
        recorder.dropped.add((channel, moved.identity))


async def land_late(
    recorder: StatementRecorder,
    leave: Callable[..., None],
    all_stdout: list[ByteSource | None],
    merged_io: IOResult,
) -> IOResult:
    """Drain late job output in order. Only pending writes need a barrier.

    Args:
        recorder (StatementRecorder): the statement's recorder.
        leave (Callable[..., None]): ends the recording.
        all_stdout (list[ByteSource | None]): stdout the shell returns.
        merged_io (IOResult): the shell's result so far.
    """
    rest: list[Written] = []
    say = partial(_routed, recorder, Channel.STDERR, settled=False, rest=rest)
    await land_files(recorder.files, recorder.session, say)
    if rest:
        merged_io = await land(rest, recorder.sink, all_stdout, merged_io)
    if not recorder.busy:
        leave()
        return merged_io

    landed: asyncio.Future[None] = asyncio.get_running_loop().create_future()
    leave(landed)
    try:
        while recorder.busy:
            rest = []
            for channel, data, settled in await statement_output(
                recorder, None, IOResult()
            ):
                await _routed(recorder, channel, data, settled, rest)
            merged_io = await land(rest, recorder.sink, all_stdout, merged_io)
    finally:
        landed.set_result(None)
    return merged_io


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
