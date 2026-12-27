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
import dataclasses
import errno
import logging
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from enum import Enum, auto
from functools import partial
from typing import Any

from mirage.commands.builtin.utils.paths import followed_target
from mirage.context import reset_caller, set_redirect_paths
from mirage.context.session_context import (
    RedirectGuard,
    RedirectResult,
    bind_caller,
    current_caller,
    run_landing,
)
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import is_aborting, strerror_of
from mirage.errors.posix import posix_phrase
from mirage.errors.types import CommandTimeoutError, FsCondition
from mirage.execution.types import MachineName
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput, share
from mirage.io.cooperative import chunks as byte_chunks
from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.io.pipe import BytePipe
from mirage.io.spool import spooled_pair
from mirage.io.stream import async_chain, discard_streams
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    PipeStream,
    UnreadableInput,
    materialize,
)
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import (
    Channel,
    JobConsole,
    JobOutput,
    OwnedStream,
    StreamOwner,
)
from mirage.shell.constants import (
    FD_BOTH,
    FD_CLOSE,
    FD_STDERR,
    FD_STDIN,
    FD_STDOUT,
    OUTPUT_FDS,
    OUTPUT_ONLY_BUILTINS,
    SIGPIPE,
    SIGPIPE_STATUS,
)
from mirage.shell.descriptors import (
    Descriptor,
    FileDescription,
    FileInput,
    Inherited,
    Level,
    Recorder,
    Shadowed,
    bad_descriptor_line,
    deliver,
    descriptor_of,
    named_descriptor,
    opened_stats,
    redirect_operations,
    unsupported_descriptor,
)
from mirage.shell.errors import ExitSignal, ReturnSignal
from mirage.shell.helpers import get_text, literal_word
from mirage.shell.types import NodeType as NT
from mirage.shell.types import Redirect, RedirectKind, TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.abort import MirageAbortError
from mirage.utils.path import ends_at_dot, owner_prefix
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.background import drained, pump
from mirage.workspace.executor.broken_pipe import broken_pipe
from mirage.workspace.executor.builtins import _to_scope
from mirage.workspace.executor.builtins.exec import (
    ForkRoute,
    held_stream,
    settle_holds,
)
from mirage.workspace.executor.builtins.exec.constants import (
    CLOSED,
    EXEC_STREAM_UNBOUND,
    OPEN_FOR_READ_WRITE,
    OPEN_FOR_READING,
    TO_STDERR,
    TO_STDIN,
    TO_STDOUT,
)
from mirage.workspace.executor.control import (
    Unwinding,
    carried,
    take_stderr,
    take_stdout,
)
from mirage.workspace.executor.create import (
    FileWriters,
    create_file,
    open_read,
    opened_stat,
    uncancelled,
    write_description,
)
from mirage.workspace.executor.statement import (
    answer_closed,
    fd0_binding,
    statement_stdin,
    write_error_line,
)
from mirage.workspace.executor.traps import ignored_signals, run_exit_trap
from mirage.workspace.mount.registry import DEV_PREFIX
from mirage.workspace.session.session import SessionState
from mirage.workspace.session.shell_dirs import tilde_homes
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

# The commands that are nothing but words to expand, which expand before
# their redirects apply.
EXPANDS_FIRST = frozenset(
    {
        NT.DECLARATION_COMMAND,
        NT.VARIABLE_ASSIGNMENT,
        NT.VARIABLE_ASSIGNMENTS,
    }
)

# What these return streams into a redirect's file as it is read; a file
# one reads or writes meanwhile (awk's `print > f`, sed's `w f`, tee's
# operands) first takes what streamed (`FileWriters.hold`). What any other
# command returns is replayed once it ends.
STREAM_OUTPUT_BUILTINS = frozenset(
    {
        "cat",
        "head",
        "tail",
        "wc",
        "grep",
        "rg",
        "cut",
        "tr",
        "uniq",
        "nl",
        "paste",
        "comm",
        "join",
        "base64",
        "base32",
        "expand",
        "unexpand",
        "fold",
        "fmt",
        "od",
        "hexdump",
        "hd",
        "strings",
        "rev",
        "tac",
        "ls",
        "dir",
        "vdir",
        "find",
        "du",
        "stat",
        "readlink",
        "realpath",
        "curl",
        "wget",
        "seq",
        "jq",
        "sort",
        "shuf",
        "xxd",
        "diff",
        "cmp",
        "column",
        "numfmt",
        "tree",
        "file",
        "iconv",
        "zcat",
        "md5sum",
        "b2sum",
        "sha1sum",
        "sha224sum",
        "sha256sum",
        "sha384sum",
        "sha512sum",
        "cksum",
        "sum",
        "awk",
        "sed",
        "tee",
    }
)


class _Fd(Enum):
    """Where a descriptor points when no file redirect has claimed it.

    An enum, not a sentinel object: the same variable also holds a
    virtual path string once a redirect lands, and a member can never
    collide with one. CLOSED is where `>&-` points a descriptor: bytes
    written there are dropped, and a command whose stdout was closed
    reports the write failure the way GNU echo does.
    """

    TO_STDOUT = auto()
    TO_STDERR = auto()
    CLOSED = auto()


_TO_STDOUT = _Fd.TO_STDOUT
_TO_STDERR = _Fd.TO_STDERR
_CLOSED = _Fd.CLOSED
_FdDest = _Fd | FileDescription | Inherited


class _Unreadable(Enum):
    """A descriptor a read cannot use: closed, or open for writing only."""

    TOKEN = auto()


_UNREADABLE = _Unreadable.TOKEN
_Input = ByteSource | None | _Unreadable


class PipeRecorder(Recorder):
    """Send FIFO writes immediately; preserve ordinary redirect recording.

    While ``live``, terminal output goes out as it is written, through a
    copied descriptor too, so it keeps the command's order and a command
    cut short has shown what it wrote. A write into a pipe whose reader
    has gone raises ``PipeClosed``.
    A channel ``stream_to`` binds goes into its file as it is written
    (``FileWriters``), and so does one an ``exec`` of the shell moved to
    a file, or one that copies a descriptor the shell had open on one
    (``held``). ``depth`` is how many redirects the shell runs the command
    under, this one the last, ``began`` where an ``exec`` had stdout and
    stderr as it began, and ``before`` the shell's descriptors as the
    redirect found them. ``own`` is the terminal of a shell forked for what
    is recorded, whose streams are the ones it was given. What is written to
    a ``shut`` stdout goes nowhere, and ``unwritten`` is set for the command
    to be told of.

    Args:
        dispatch (DispatchFn): op dispatcher the pipe writes go through.
        session (SessionState): the shell, whose ``exec`` may move a
            channel.
        streams (dict[Channel, PathSpec]): channels bound to output pipes.
        forward (dict[Channel, Channel | Inherited]): terminal channels,
            or the copied streams, sent through.
        sink (JobConsole | None): where the level writes.
        live (bool): whether terminal output goes out as it is written.
    """

    def __init__(
        self,
        dispatch: DispatchFn,
        session: SessionState,
        streams: dict[Channel, PathSpec],
        forward: dict[Channel, Channel | Inherited],
        sink: JobConsole | None,
        live: bool,
    ) -> None:
        super().__init__()
        self.dispatch = dispatch
        self.streams = streams
        self.forward = forward
        self.sink = sink
        self.live = live
        self.bound: dict[Channel, FileDescription] = {}
        self.held: dict[Channel, FileDescription] = {}
        self.files = FileWriters(dispatch, session)
        self.session = session
        self.own: StreamOwner | None = None
        self.depth = 0
        self.began: dict[int, Descriptor | None] = {}
        self.before: dict[int, Descriptor] = {}
        self.claimed: frozenset[Channel] = frozenset()
        self.route: JobRoute | None = None
        self.shut = False
        self.unwritten = False

    def stream_to(
        self, file: FileDescription, channel: Channel = Channel.STDOUT
    ) -> None:
        self.bound[channel] = file
        self.files.open(file)

    async def finish_writer(self) -> None:
        """Commit what each channel wrote to its file; what comes after is
        recorded, for the level's end to write. A bound channel whose
        write failed stays bound, so the rest of its bytes go nowhere."""
        await self.files.finish()
        self.held.clear()
        self.bound = {
            channel: file
            for channel, file in self.bound.items()
            if self.files.holds(file)
        }

    def _through(self, channel: Channel) -> Channel | None:
        """The sink's own channel a write on ``channel`` goes through to
        untouched (``forward``); None for a channel that goes into a file,
        a copied stream or the level's own record, or where an ``exec``
        moved it.

        Args:
            channel (Channel): the stream written.
        """
        to = self.forward.get(channel)
        return (
            None
            if self._moved(channel)
            or not isinstance(to, Channel)
            or channel in self.bound
            or channel in self.claimed
            or channel in self.streams
            else to
        )

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        """The pipe reading what the level writes on ``channel`` when it
        goes ``_through``, which a writer drains to keep pace with its
        reader as it does with no redirect at all (``cmd 2>/dev/null |
        head``).

        Args:
            channel (Channel): the stream written.
        """
        to = self._through(channel)
        if self.sink is None or to is None:
            return None
        return self.sink.pipe_for(to)

    def unread(self, channel: Channel) -> bool:
        to = self._through(channel)
        return (
            self.sink is not None and to is not None and self.sink.unread(to)
        )

    def _moved(self, channel: Channel) -> bool:
        fd = OUTPUT_FDS[channel]
        return self.session.moved(fd, self.depth) is not self.began.get(fd)

    async def emit(self, channel: Channel, data: bytes) -> None:
        # An `exec` the command runs moves a channel until the command ends
        # (`{ exec >g; echo B; } > f`), or for the shell when the redirect
        # does not hold the channel (`{ exec 2>&1; cmd; } > f`).
        fd = OUTPUT_FDS[channel]
        moved = self.session.moved(fd, self.depth)
        if moved is self.began.get(fd):
            await self.emit_level(channel, data)
        elif not await self._emit_moved(moved, channel, data):
            self.refused = self.refused or channel == Channel.STDOUT

    async def _emit_moved(
        self, moved: Descriptor | None, channel: Channel, data: bytes
    ) -> bool:
        """Write where an ``exec`` of the shell has a channel; False when
        the descriptor takes no write.

        Args:
            moved (Descriptor | None): where it points, None for where the
                shell was given it.
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        if moved is None:
            await self.emit_to(Inherited(self.session.terminal, channel), data)
        elif moved.stream is not None:
            await self.emit_to(moved.stream, data)
        elif moved.file is not None:
            await self.files.write(moved.file, data)
        else:
            return moved.identity == CLOSED
        return True

    async def emit_level(self, channel: Channel, data: bytes) -> None:
        """Write bytes through the level's own descriptors, as a write
        through the description it opened does whatever ``exec`` did.

        A write that waited while ``finish_writer`` committed the file
        goes back through the job route: the level may have taken what
        it recorded for the last time, and nothing would read it here.

        Args:
            channel (Channel): the stream the write is on.
            data (bytes): the bytes written.
        """
        if self.shut and channel == Channel.STDOUT:
            if data:
                self.unwritten = True
                self.files.ended_shell |= self.session.errexit_holds
            return
        file = self.bound.get(channel)
        if file is not None:
            if await self.files.stream(file, data):
                return
            if self.route is not None:
                await self.route.emit(channel, data)
                return
        held = self.held.get(channel)
        if held is not None:
            await self.files.write(held, data)
            return
        scope = self.streams.get(channel)
        if scope is None:
            to = self.forward.get(channel)
            if self.sink is None or to is None:
                await super().emit(channel, data)
            elif isinstance(to, Inherited):
                await self.emit_to(to, data)
            else:
                await self._emit_given(self.sink, to, data)
        elif data:
            await self.dispatch("append", scope, data=data)

    async def _emit_given(
        self, sink: JobConsole, channel: Channel, data: bytes
    ) -> None:
        """Write on the stdout or stderr the level was given, which a copy
        it made goes on naming once an ``exec`` it runs moves the shell's
        own (``{ exec >f; echo a >&2; } 2>&1``).

        Args:
            sink (JobConsole): where the level writes.
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        if self._moved(channel):
            await self._emit_moved(
                self.before.get(OUTPUT_FDS[channel]), channel, data
            )
        else:
            await sink.emit(channel, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        if (
            self.live
            and self.sink is not None
            and isinstance(stream, Inherited)
        ):
            if stream.owner is self:
                await self._emit_given(self.sink, stream.channel, data)
                return
            if stream.owner is self.own:
                await self.sink.emit(stream.channel, data)
                return
            if await deliver(
                self.sink, stream, data, current_caller().enclosing
            ):
                return
        await super().emit_to(stream, data)


class JobRoute(JobOutput):
    """Where a background job started under a redirect writes.

    Into the redirected command's recorder while the command runs, so
    it goes through the descriptors with what the command writes; after
    that straight through them, to the file the redirect opened or the
    stream it pointed at, as bash's job keeps the descriptors it was
    started with.

    Args:
        recorder (Recorder): the redirected command's recorder.
        outputs (dict[int, _FdDest]): where the redirect pointed stdout
            and stderr.
        outer (JobConsole): where a job writes outside the redirect.
        dispatch (DispatchFn): dispatcher, for a file the job writes later.
        session (SessionState): the shell, for file creation.
    """

    def __init__(
        self,
        recorder: Recorder,
        outputs: dict[int, _FdDest],
        outer: JobConsole,
        dispatch: DispatchFn,
        context: EvaluationContext,
    ) -> None:
        session = context.session
        super().__init__(outer)
        self.owner: StreamOwner = recorder
        self.outputs = outputs
        self.dispatch = dispatch
        self.session = session

    async def emit(self, channel: Channel, data: bytes) -> None:
        """Route what a job wrote: through the level's own descriptors,
        which the job holds whatever ``exec`` its shell runs later
        (``{ cmd & exec >g; } >f`` leaves the job writing ``f``).

        Args:
            channel (Channel): stdout or stderr.
            data (bytes): the bytes.
        """
        recorder = self.recorder
        if isinstance(recorder, PipeRecorder):
            await recorder.emit_level(channel, data)
        elif recorder is not None:
            await recorder.emit(channel, data)
        else:
            await self._write(channel, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        """Route what a job wrote to a stream a level owns.

        Args:
            stream (OwnedStream): the stream the bytes were written to.
            data (bytes): the bytes.
        """
        if self.recorder is not None:
            await self.recorder.emit_to(stream, data)
        elif isinstance(stream, Inherited):
            await self._write(stream, data)
        else:
            await self._write(stream.channel, data)

    def passes(
        self, streams: set[Channel | OwnedStream]
    ) -> set[Channel | OwnedStream]:
        """Which of the level's own writes, or the streams above it, a
        job's streams reach.

        Args:
            streams (set[Channel | OwnedStream]): what the job writes.
        """
        reached: set[Channel | OwnedStream] = set()
        for stream in streams:
            dest: _Fd | FileDescription | OwnedStream | None
            if isinstance(stream, Channel):
                dest = self.outputs.get(1 if stream == Channel.STDOUT else 2)
            else:
                dest = stream
            if dest is _TO_STDOUT:
                reached.add(Channel.STDOUT)
            elif dest is _TO_STDERR:
                reached.add(Channel.STDERR)
            elif isinstance(dest, Inherited):
                reached.add(dest.channel if dest.owner is self.owner else dest)
        return reached

    async def release(self) -> None:
        """Send on, in order, what jobs wrote while the redirect wrote its
        command's output, then let them write straight through. The
        command wrote first. A held write that fails is the job's, which
        has moved on, so it never stops the line that released it."""
        try:
            held = self.recorder
            while isinstance(held, Recorder) and held.busy:
                self.recorder = Recorder()
                for key, source in await held.take():
                    try:
                        async with aclosing(byte_chunks(source)) as stream:
                            async for data in stream:
                                await self._write(key, data)
                    except FS_ERRORS as exc:
                        logger.debug("held job write failed: %s", exc)
                held = self.recorder
        finally:
            self.recorder = None

    async def _write(self, key: Channel | Inherited, data: bytes) -> None:
        """Write through the redirect's descriptors.

        Args:
            key (Channel | Inherited): the channel, or a level's stream.
            data (bytes): the bytes.
        """
        if isinstance(key, Inherited):
            if key.owner is self.owner:
                await self.target.emit(key.channel, data)
            else:
                await self.target.emit_to(key, data)
            return
        dest = self.outputs[1 if key == Channel.STDOUT else 2]
        if dest is _TO_STDOUT:
            await self.target.emit(Channel.STDOUT, data)
        elif dest is _TO_STDERR:
            await self.target.emit(Channel.STDERR, data)
        elif isinstance(dest, Inherited):
            await self.target.emit_to(dest, data)
        elif isinstance(dest, FileDescription):
            await write_description(self.dispatch, self.session, dest, data)


async def _keep_output(
    recorder: PipeRecorder,
    outputs: dict[int, _FdDest],
    dispatch: DispatchFn,
    session: SessionState,
) -> None:
    """Keep in its files what a cancelled command wrote, as a program a
    signal ends leaves its writes in them: the stream going to one is
    committed, and the output held for one is written. What was bound
    for the terminal goes nowhere, since the command's line or job has
    ended.

    Args:
        recorder (PipeRecorder): the command's recorder.
        outputs (dict[int, _FdDest]): where the redirect pointed each
            descriptor.
        dispatch (DispatchFn): operation dispatcher.
        session (SessionState): file creation mode.
    """
    await recorder.finish_writer()
    for key, data in await recorder.take():
        dest = (
            outputs[1 if key == Channel.STDOUT else 2]
            if isinstance(key, Channel)
            else None
        )
        if not isinstance(dest, FileDescription):
            await discard_streams(data)
            continue
        try:
            await write_description(dispatch, session, dest, data)
        except FS_ERRORS as exc:
            logger.debug("kept output not written: %s", exc)


def _persistently_closed(context: EvaluationContext) -> set[int]:
    """The descriptors an ``exec`` closed for the shell, which a line's
    dup from refuses before the command runs.

    Args:
        context (EvaluationContext): the evaluation's session and frame.
    """
    session = context.session
    closed: set[int] = set()
    if session.exec_stdin_identity == CLOSED:
        closed.add(FD_STDIN)
    if session.exec_stdout == CLOSED:
        closed.add(FD_STDOUT)
    if session.exec_stderr == CLOSED:
        closed.add(FD_STDERR)
    return closed


def _stdin_dest(context: EvaluationContext) -> _Fd | str:
    """Where a write through fd 0 lands, read off the shell's bindings.

    Its own read end, a closed descriptor and a file's read end take
    no write (`echo x >&0` is bash's `write error: Bad file descriptor`
    with stdin a pipe); a terminal stream dup'd onto it (`exec 0<&1`)
    writes where that stream goes; a file opened for writing
    (`exec 0>f`) is the file.

    Args:
        context (EvaluationContext): the evaluation's session and frame.
    """
    session = context.session
    identity = session.exec_stdin_identity
    if (
        identity is None
        or identity == CLOSED
        or identity.startswith(OPEN_FOR_READING)
    ):
        return _CLOSED
    if identity == TO_STDOUT:
        return _TO_STDOUT
    if identity == TO_STDERR:
        return _TO_STDERR
    return identity


async def handle_redirect(
    execute_node: Callable[..., Awaitable[RedirectResult]],
    dispatch: DispatchFn,
    command: TSNodeLike | None,
    redirects: list[Redirect],
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    capture_input: bool = False,
    sink: JobConsole | None = None,
    expand: Callable[[Redirect], Awaitable[Redirect]] | None = None,
    guard: RedirectGuard | None = None,
    name: str = "",
    args: tuple[str, ...] = (),
    forked: bool = False,
    follow: Callable[[str], str] | None = None,
    gate: RedirectGuard | None = None,
    execute_fn: Callable[..., Any] | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Apply ordered descriptor bindings for one command and restore them.

    Each target expands, is admitted, and opens before the next target
    expands. Earlier opens therefore affect later globs and substitutions,
    and a failure stops the remaining redirects. The last target of an
    output-only builtin, a ``>`` one, is opened by the write of its output
    instead (``_output_only``), so a store that replaces whole objects
    takes one write and never shows the file emptied. Descriptors alias shared
    file descriptions, including their read/write offsets. A stream the
    statement redirects is its own while it runs, in the lines it runs too
    (``eval``, ``exec CMD``, ``bash -c``): an earlier ``exec >`` binding
    of it waits until the statement ends. What the command wrote on its
    way out goes where it writes, and only adjacent writes to one file
    combine, as distinct descriptions may reach it through aliases. A job
    it started writes after its output, or straight through once it
    raised. When the program an ``exec`` ran cannot write its output, that
    failure's status is the shell's.

    Args:
        execute_node (Callable): executor for the redirected command.
        dispatch (DispatchFn): workspace operation dispatcher.
        command (TSNodeLike | None): command, or a redirect-only statement.
        redirects (list[Redirect]): redirects in source order.
        context (EvaluationContext): enclosing descriptor bindings.
        stdin (ByteSource | None): inherited input.
        call_stack (CallStack | None): function stack.
        capture_input (bool): capture a redirect-only substitution's input.
        sink (JobConsole | None): destination for terminal output.
        expand (Callable | None): expand one target immediately before opening.
        guard (RedirectGuard | None): admit each resolved target before I/O.
        name (str): command name for the output-only fast path.
        args (tuple[str, ...]): expanded command arguments.
        forked (bool): whether bash forks to run the command, so a
            closed pipe ends it alone.
        follow (Callable[[str], str] | None): resolves a path's links,
            to tell whether two targets are one file.
        gate (RedirectGuard | None): admit each resolved target of a
            statement no command owns, by the target alone. It does not
            judge the statement's input, so the input is not classified
            for it as it is for ``guard``.
        execute_fn (Callable | None): runs the EXIT action of a shell
            that ends with the command, which its redirects still hold.
    """
    owned: list[SharedInput] = []
    try:
        return await _run_redirects(
            owned,
            execute_node,
            dispatch,
            command,
            redirects,
            context,
            stdin,
            call_stack,
            capture_input,
            sink,
            expand,
            guard,
            name,
            args,
            forked,
            follow,
            gate,
            execute_fn,
        )
    finally:
        await context.session.release_inputs(owned)
        await context.session.let_go_substitutions()


def _open_descriptors(
    context: EvaluationContext, stdin: ByteSource | None
) -> tuple[dict[int, _Input], dict[int, _FdDest], set[int]]:
    """The descriptors a command starts from, before its redirections.

    Args:
        context (EvaluationContext): the line's evaluation context.
        stdin (ByteSource | None): the command's input.

    Returns:
        What each descriptor reads, where each writes, and the closed ones.
    """
    session = context.session
    inputs: dict[int, _Input] = {
        0: share(stdin),
        1: _UNREADABLE,
        2: _UNREADABLE,
    }
    outputs: dict[int, _FdDest] = {
        0: _CLOSED,
        1: _TO_STDOUT,
        2: _TO_STDERR,
    }
    stdin_dest = _stdin_dest(context)
    outputs[0] = (
        FileDescription(_ensure_scope(stdin_dest), append=True, opened=True)
        if isinstance(stdin_dest, str)
        else stdin_dest
    )
    bound = session.descriptors.get(FD_STDIN)
    if bound is not None and bound.file is not None:
        outputs[0] = bound.file
    elif bound is not None and bound.stream is not None:
        outputs[0] = bound.stream
    if isinstance(stdin, FileInput):
        outputs[0] = stdin.description
    if isinstance(session.exec_stdin, FileInput):
        outputs[0] = session.exec_stdin.description
    for fd, binding, held_input in (
        (1, session.exec_stdout, session.exec_stdout_input),
        (2, session.exec_stderr, session.exec_stderr_input),
    ):
        if binding is not None and binding.startswith(OPEN_FOR_READING):
            inputs[fd] = held_input
        elif binding == TO_STDIN:
            inputs[fd] = inputs[0]
    closed = _persistently_closed(context)
    for fd, descriptor in session.descriptors.items():
        if fd <= 2:
            continue
        inputs[fd] = (
            descriptor.source if descriptor.source is not None else _UNREADABLE
        )
        outputs[fd] = _descriptor_output(descriptor)
        if descriptor.identity == CLOSED:
            closed.add(fd)
    return inputs, outputs, closed


def _output_recorder(
    dispatch: DispatchFn,
    outputs: dict[int, _FdDest],
    files: list[FileDescription],
    deferred: FileDescription | None,
    sink: JobConsole | None,
    command: TSNodeLike | None,
    follow: Callable[[str], str] | None,
    session: SessionState,
) -> PipeRecorder:
    """The recorder a command's output goes through, bound to its files.

    Args:
        dispatch (DispatchFn): the session's op dispatcher.
        outputs (dict[int, _FdDest]): where each descriptor writes.
        files (list[FileDescription]): the files the redirections opened.
        deferred (FileDescription | None): the final target the write
            of an output-only command opens.
        sink (JobConsole | None): the enclosing console, if any.
        command (TSNodeLike | None): the redirected command, if any.
        follow (Callable[[str], str] | None): resolves a path's links.
        session (SessionState): the session, whose ``exec`` bindings an
            enclosing join holds under.
    """
    streams: dict[Channel, PathSpec] = {}
    forward: dict[Channel, Channel | Inherited] = {}
    for fd, channel in ((1, Channel.STDOUT), (2, Channel.STDERR)):
        target = outputs[fd]
        if target is _TO_STDOUT or target is _TO_STDERR:
            forward[channel] = (
                Channel.STDOUT if target is _TO_STDOUT else Channel.STDERR
            )
        elif isinstance(target, Inherited):
            forward[channel] = target
        elif isinstance(target, FileDescription) and target.pipe:
            streams[channel] = target.scope
    # Held for a deferred open: bash never runs a command whose open fails.
    live = deferred is None
    recorder = PipeRecorder(
        dispatch, session, streams, forward if live else {}, sink, live
    )
    recorder.shut = outputs[1] is _CLOSED
    # The level's stderr goes where its stdout goes: one description for
    # both (``2>&1``, ``&>f``), or the enclosing level's join where the
    # level leaves both where they were.
    recorder.joins_errors = outputs[1] is not _CLOSED and (
        outputs[2] is outputs[1]
        or (
            outputs[1] is _TO_STDOUT
            and outputs[2] is _TO_STDERR
            and sink is not None
            and sink.joined(session.exec_stdout, session.exec_stderr)
        )
    )
    for file in files:
        if file.source is None:
            for fd, channel in ((1, Channel.STDOUT), (2, Channel.STDERR)):
                if outputs[fd] is file:
                    file.emit = partial(recorder.emit_level, channel)
                    break
    # What the command writes as it runs (a group's, a loop's, a
    # function's statements) goes into its files as it is written; an op
    # that reaches one first commits what went in (`hold`). A stderr that
    # opened stdout's file again (`> f 2> f`) keeps both waiting, so each
    # write lands at its own description's offset.
    out, errs = outputs[1], outputs[2]
    twice = (
        isinstance(out, FileDescription)
        and isinstance(errs, FileDescription)
        and errs is not out
        and _one_file(errs.scope, out.scope, follow)
    )
    for channel, dest in ((Channel.STDOUT, out), (Channel.STDERR, errs)):
        if (
            not isinstance(dest, FileDescription)
            or dest not in files
            or dest.source is not None
            or dest.pipe
        ):
            continue
        landed = followed_target(dest.scope, follow)
        streamed = command is not None and dest.opened and not twice
        if channel == Channel.STDOUT:
            recorder.output_file = dest if streamed else landed
        if streamed:
            dest.landed = PathSpec.from_str_path(landed)
            recorder.stream_to(dest, channel)
    if live:
        for channel, fd in OUTPUT_FDS.items():
            held = outputs[fd]
            if (
                isinstance(held, FileDescription)
                and not held.pipe
                and not any(held is file for file in files)
            ):
                recorder.held[channel] = held
        if recorder.output_file is None:
            recorder.output_file = recorder.held.get(Channel.STDOUT)
    return recorder


def _producing_machine(io: IOResult) -> MachineName | None:
    """The machine whose program produced a command's output, bound as
    the running command's machine while the output lands in its files: a
    command Mirage handed to a machine (``cat /srv/a/x > /tmp/x``)
    lands its output there, as a program's does, and never on another
    machine (``place.refuse_crossing``). None where Mirage produced the
    output, or that machine is bound already.

    Args:
        io (IOResult): the command's result.
    """
    producer = io.producer
    if (
        producer is None
        or producer.machine is None
        or producer.machine == current_caller().machine
    ):
        return None
    return producer.machine


async def _before_drain(
    recorder: PipeRecorder,
    result: RedirectResult,
    outputs: dict[int, _FdDest],
    files: list[FileDescription],
    name: str,
) -> None:
    """Settle how the command's output reaches its files as it drains.

    Args:
        recorder (PipeRecorder): the command's recorder.
        result (RedirectResult): what the command returned.
        outputs (dict[int, _FdDest]): where each descriptor writes.
        files (list[FileDescription]): the files the redirections opened.
        name (str): the command's name.
    """
    refused = result[2].refused
    errs = outputs[2]
    target = outputs[1]
    # A command reading the file it writes (`cat f >> f`, `grep
    # -r x d > d/f`) would read its own output back.
    producer = result[1].producer
    if refused:
        await recorder.finish_writer()
    elif (
        isinstance(target, FileDescription)
        and result[0] is not None
        and result[0] != b""
        and not (
            (
                name in STREAM_OUTPUT_BUILTINS
                or (producer is not None and producer.native)
            )
            and owner_prefix(
                (p.virtual for p in result[2].paths),
                target.scope.virtual,
            )
            is None
        )
    ):
        await recorder.finish_writer()
    # A program's stderr goes into its own file as it is
    # written too.
    if (
        not refused
        and producer is not None
        and producer.native
        and not recorder.chunks
        and isinstance(errs, FileDescription)
        and errs is not target
        and errs in files
        and errs.source is None
        and not errs.pipe
    ):
        recorder.stream_to(errs, Channel.STDERR)


async def _deliver_routed(
    routed: list[tuple[Channel | Inherited, ByteSource]],
    sink: JobConsole | None,
    io: IOResult,
) -> ByteSource | None:
    """Hand a command's routed output to its console, or keep it.

    Args:
        routed (list[tuple[Channel | Inherited, ByteSource]]): the output
            that left no file behind, by destination.
        sink (JobConsole | None): the enclosing console, if any.
        io (IOResult): where kept stderr lands.

    Returns:
        The stdout the caller still has to take.
    """
    stdout: ByteSource | None = None
    io.stderr = None
    kept: list[tuple[Channel, ByteSource]] = []
    for key, data in routed:
        if isinstance(key, Inherited):
            if not await deliver(sink, key, data, current_caller().enclosing):
                kept.append((key.channel, data))
        elif sink is not None:
            async with aclosing(byte_chunks(data)) as source:
                async for part in source:
                    await sink.emit(key, part)
        else:
            kept.append((key, data))
    if sink is not None:
        for channel, data in kept:
            async with aclosing(byte_chunks(data)) as source:
                async for part in source:
                    await sink.emit(channel, part)
    else:
        stdout, io.stderr = await spooled_pair(
            async_chain(d for c, d in kept if c == Channel.STDOUT),
            async_chain(d for c, d in kept if c != Channel.STDOUT),
        )
    return stdout


@dataclasses.dataclass
class _Opened:
    """A redirect list as its operators have opened it so far.

    Args:
        dispatch (DispatchFn): the op dispatcher.
        session (SessionState): the session running the command.
        sink (JobConsole | None): where the command's output streams.
        stdin (ByteSource | None): the command's input.
        inputs (dict[int, _Input]): what each descriptor reads.
        outputs (dict[int, _FdDest]): where each descriptor writes.
        closed (set[int]): the closed descriptors.
        files (list[FileDescription]): the files opened to write.
        targets (tuple[PathSpec, ...]): the paths named so far.
        read_paths (dict[int, str]): the file each descriptor reads.
        piped (set[int]): the descriptors reading a pipe, or an endless
            device, whose output goes out as it is written.
        deferred (FileDescription | None): the final target, opened by
            the write of the command's output.
        opening_stderr (_FdDest): where stderr pointed when the deferred
            target would have opened.
        complete_output (FileDescription | None): the final target of an
            output-only command.
    """

    dispatch: DispatchFn
    session: SessionState
    sink: JobConsole | None
    stdin: ByteSource | None
    inputs: dict[int, _Input]
    outputs: dict[int, _FdDest]
    closed: set[int]
    files: list[FileDescription] = dataclasses.field(default_factory=list)
    targets: tuple[PathSpec, ...] = ()
    read_paths: dict[int, str] = dataclasses.field(default_factory=dict)
    piped: set[int] = dataclasses.field(default_factory=set)
    deferred: FileDescription | None = None
    opening_stderr: _FdDest = _TO_STDERR
    complete_output: FileDescription | None = None

    def holds(self, fd: int) -> bool:
        """Whether a descriptor is open here.

        Args:
            fd (int): the descriptor.
        """
        return fd in self.outputs and fd not in self.closed

    def reopen(self, fd: int) -> None:
        """Forget what a descriptor had closed or was reading.

        Args:
            fd (int): the descriptor an operator takes over.
        """
        self.closed.discard(fd)
        self.read_paths.pop(fd, None)

    async def failed(
        self,
        result: RedirectResult,
        failed_file: FileDescription | None = None,
    ) -> RedirectResult:
        """Send a refusal where stderr points by now.

        Args:
            result (RedirectResult): the refusal.
            failed_file (FileDescription | None): the file it is about.
        """
        stdout, io, node = result
        data = await io.materialize_stderr()
        target = (
            self.opening_stderr
            if failed_file is not None
            and failed_file is self.deferred
            and not failed_file.opened
            else self.outputs[2]
        )
        if target is _TO_STDERR:
            return result
        io.stderr = None
        if target is _TO_STDOUT:
            stdout = data
        else:
            try:
                if isinstance(target, FileDescription):
                    if (
                        failed_file is None
                        or target.scope.virtual != failed_file.scope.virtual
                    ):
                        await write_description(
                            self.dispatch, self.session, target, data
                        )
                elif isinstance(target, Inherited):
                    if not await deliver(
                        self.sink, target, data, current_caller().enclosing
                    ):
                        if target.channel == Channel.STDOUT:
                            stdout = data
                        else:
                            io.stderr = data
            except PipeClosed:
                raise
            except Exception as exc:
                if isinstance(exc, SyncModeNotImplementedError) or is_aborting(
                    exc
                ):
                    raise
                logger.debug("redirect error reporting failed: %s", exc)
        return stdout, io, node


def _unusable(r: Redirect) -> RedirectResult | None:
    """What a target that expanded to nothing usable says, else None.

    Args:
        r (Redirect): the expanded operator.
    """
    if r.kind == RedirectKind.AMBIGUOUS:
        word = (
            r.target.raw_path
            if isinstance(r.target, PathSpec)
            else str(r.target)
        )
        return _shell_failure(
            encode_text(f"{shell_voice()}{word}: ambiguous redirect\n")
        )
    if r.kind == RedirectKind.UNEXPANDED and isinstance(r.target, ExitSignal):
        return _shell_failure(r.target.stderr, r.target.exit_code)
    return None


def _duplicate(opened: _Opened, r: Redirect, target: int) -> int | None:
    """Apply ``N>&M`` or ``N>&-``.

    Args:
        opened (_Opened): the descriptors so far.
        r (Redirect): the operator.
        target (int): the descriptor it copies, or FD_CLOSE.

    Returns:
        The descriptor that refuses it, None when it applied.
    """
    inputs, outputs = opened.inputs, opened.outputs
    if target == FD_CLOSE:
        opened.closed.add(r.fd)
        opened.read_paths.pop(r.fd, None)
        inputs[r.fd], outputs[r.fd] = _UNREADABLE, _CLOSED
    elif target != r.fd:
        if target in opened.closed or target not in outputs:
            return target
        source = inputs[target]
        if not isinstance(source, _Unreadable):
            source = share(source if source is not None else b"")
            inputs[target] = source
        inputs[r.fd], outputs[r.fd] = source, outputs[target]
        if target in opened.read_paths:
            opened.read_paths[r.fd] = opened.read_paths[target]
        else:
            opened.read_paths.pop(r.fd, None)
        opened.closed.discard(r.fd)
    return None


def _here_input(opened: _Opened, r: Redirect) -> None:
    """Point a descriptor at a here-document or here-string.

    Args:
        opened (_Opened): the descriptors so far.
        r (Redirect): the operator.
    """
    opened.reopen(r.fd)
    opened.outputs[r.fd] = _CLOSED
    data = r.target
    if isinstance(data, str):
        if r.kind == RedirectKind.HERESTRING:
            if len(data) >= 2 and data[0] == data[-1] and data[0] in "\"'":
                data = data[1:-1]
            data += "\n"
        data = encode_text(data)
    opened.inputs[r.fd] = data if r.fd == 0 else SharedInput(data)


async def _open_input(
    opened: _Opened,
    r: Redirect,
    scope: PathSpec,
    owned: list[SharedInput],
    follow: Callable[[str], str] | None = None,
) -> RedirectResult | None:
    """Open ``<`` or ``<>``.

    Args:
        opened (_Opened): the descriptors so far.
        r (Redirect): the operator.
        scope (PathSpec): its file.
        owned (list[SharedInput]): the inputs the line closes.
        follow (Callable[[str], str] | None): resolves a path's links,
            which name the directory a ``<`` opened.

    Returns:
        The refusal, None when it opened.
    """
    dispatch, session = opened.dispatch, opened.session
    inputs, outputs = opened.inputs, opened.outputs
    directory = False
    data: ByteSource
    try:
        data, endless = await open_read(dispatch, scope)
    except FileNotFoundError as exc:
        if r.kind != RedirectKind.READWRITE:
            return await opened.failed(_redirect_failure(scope, exc))
        data, endless = b"", False
    except IsADirectoryError as exc:
        if r.kind == RedirectKind.READWRITE:
            return await opened.failed(_redirect_failure(scope, exc))
        data = DirectoryInput(
            followed_target(scope, follow),
            opened_stat(dispatch, scope, follow),
        )
        endless = False
        directory = True
    except Exception as exc:
        if is_aborting(exc):
            raise
        return await opened.failed(_redirect_failure(scope, exc))
    opened.reopen(r.fd)
    outputs[r.fd] = _CLOSED
    if r.kind == RedirectKind.READWRITE:
        file = FileDescription(scope, append=True, opened=True)
        file.source = FileInput(
            file,
            data or b"",
            opened_stat(dispatch, scope, follow),
            followed_target(scope, follow),
        )
        owned.append(file.source)
        try:
            await create_file(dispatch, session, scope, b"", append=True)
        except PipeClosed:
            raise
        except Exception as exc:
            if is_aborting(exc):
                raise
            return await opened.failed(_redirect_failure(scope, exc))
        opened.files.append(file)
        inputs[r.fd], outputs[r.fd] = file.source, file
        return None
    opened.read_paths[r.fd] = scope.virtual
    if directory:
        # A directory reaches the command as itself, as a device does, so
        # one that asks learns what is attached; each read of it fails.
        inputs[r.fd] = data
        return None
    if endless or isinstance(data, PipeStream):
        opened.piped.add(r.fd)
    seekable = not (endless or isinstance(data, PipeStream))
    landed = (
        None
        if isinstance(data, PipeStream)
        else followed_target(scope, follow)
    )
    fstat = (
        None
        if isinstance(data, PipeStream)
        else opened_stat(dispatch, scope, follow)
    )
    reading = SharedInput(
        data or b"",
        seekable=seekable,
        fstat=fstat,
        path=landed,
    )
    if not isinstance(data, PipeStream):
        owned.append(reading)
    if (
        not isinstance(data, PipeStream)
        and not await reading.lines.peek()
        and await _stat_type(dispatch, scope) == FileType.CHAR_DEVICE
    ):
        await reading.discard()
        inputs[r.fd] = DeviceInput(fstat, landed)
        return None
    inputs[r.fd] = reading
    return None


async def _open_output(
    opened: _Opened,
    r: Redirect,
    scope: PathSpec,
    last: bool,
    command: TSNodeLike | None,
    guard: RedirectGuard | None,
) -> RedirectResult | None:
    """Open ``>`` or ``>>``.

    Args:
        opened (_Opened): the descriptors so far.
        r (Redirect): the operator.
        scope (PathSpec): its file.
        last (bool): the final operator of an output-only command.
        command (TSNodeLike | None): the redirected command.
        guard (RedirectGuard | None): the admission gate of its targets.

    Returns:
        The refusal, None when it opened.
    """
    file: FileDescription
    if (
        last
        and not r.append
        and not scope.virtual.startswith(DEV_PREFIX)
        and not opened.piped
        and not any(f.pipe for f in opened.files)
    ):
        file = opened.deferred = FileDescription(scope)
        opened.opening_stderr = opened.outputs[2]
    else:
        token = (
            set_redirect_paths(command.id, opened.targets)
            if command is not None and guard is not None
            else None
        )
        try:
            pipe = await create_file(
                opened.dispatch, opened.session, scope, b"", append=r.append
            )
        except PipeClosed:
            raise
        except Exception as exc:
            if is_aborting(exc):
                raise
            return await opened.failed(_redirect_failure(scope, exc))
        finally:
            if token is not None:
                reset_caller(token)
        file = FileDescription(
            pipe or scope,
            append=r.append or pipe is not None,
            opened=True,
            pipe=pipe is not None,
        )
    if not r.append:
        emptied = SharedInput(b"")
        for fd, path in opened.read_paths.items():
            if path == scope.virtual:
                opened.inputs[fd] = emptied
    if last:
        opened.complete_output = file
    opened.files.append(file)
    for fd in [1, 2] if r.fd == FD_BOTH else [r.fd]:
        opened.reopen(fd)
        opened.inputs[fd], opened.outputs[fd] = _UNREADABLE, file
    return None


async def _tell_failure(opened: _Opened, recorder: PipeRecorder) -> bool:
    """Tell of the write into a file that failed, once, where the redirect
    points stderr.

    Args:
        opened (_Opened): the descriptors the operators left.
        recorder (PipeRecorder): what the command wrote.

    Returns:
        bool: whether one failed since the last call.
    """
    if recorder.files.failure is None:
        return False
    failed, failure = recorder.files.failure
    recorder.files.failure = None
    out, error, _ = await opened.failed(
        _redirect_failure(failed.scope, failure), failed_file=failed
    )
    # It comes as stdout where stderr is a copy of that (`2>&1 >f`).
    message = await materialize(out) + await error.materialize_stderr()
    if message:
        await recorder.emit(Channel.STDERR, message)
    return True


async def _land_output(
    opened: _Opened,
    recorder: PipeRecorder,
    route: JobRoute,
    io: IOResult,
    redirects: list[Redirect],
    command: TSNodeLike | None,
    refused: bool,
    unwound: Exception | None,
    forked: bool,
) -> tuple[ByteSource | None, Exception | None]:
    """Write what the command said to the files its operators opened and
    route the rest.

    Args:
        opened (_Opened): the descriptors the operators left.
        recorder (PipeRecorder): what the command wrote.
        route (JobRoute): the route its jobs write through.
        io (IOResult): the command's result, whose status a failed write
            sets.
        redirects (list[Redirect]): the expanded operators.
        command (TSNodeLike | None): the redirected command.
        refused (bool): a policy refused the command.
        unwound (Exception | None): the signal unwinding it.
        forked (bool): bash forks to run it.

    Returns:
        The stdout left for the caller, and what still unwinds.
    """
    dispatch, session = opened.dispatch, opened.session
    stdout: ByteSource | None = None
    route.recorder = Recorder()
    if await _tell_failure(opened, recorder):
        io.exit_code = 1
    chunks: list[tuple[Channel | Inherited, ByteSource]] = []
    try:
        chunks = await recorder.take()
        if refused:
            outputs: dict[int, _FdDest] = {
                0: _CLOSED,
                1: _TO_STDOUT,
                2: _TO_STDERR,
            }
            for r in redirects:
                if isinstance(r.target, int):
                    outputs[r.fd] = outputs.get(r.target, _CLOSED)
            opened.outputs = outputs
        if recorder.unwritten and command is not None:
            chunks.append(
                (Channel.STDERR, _closed_write_line(command, unwound))
            )
            io.exit_code = 1

        def dest(key: Channel | Inherited) -> _FdDest:
            if not isinstance(key, Inherited):
                return opened.outputs[1 if key == Channel.STDOUT else 2]
            if key.owner is not recorder:
                return key
            return _TO_STDOUT if key.channel == Channel.STDOUT else _TO_STDERR

        routed: list[tuple[Channel | Inherited, ByteSource]] = []
        write_token = (
            set_redirect_paths(command.id, opened.targets)
            if command is not None
            else None
        )

        async def write(
            file: FileDescription, data: ByteSource, *, replace: bool = False
        ) -> bool:
            nonlocal unwound
            try:
                await write_description(
                    dispatch, session, file, data, replace=replace
                )
            except PipeClosed:
                # The deferred open reached a pipe (a link to one): its
                # closed reader is the writer's SIGPIPE, as an open would be.
                if file is not opened.deferred:
                    raise
                if forked:
                    io.exit_code = SIGPIPE_STATUS
                elif unwound is None:
                    unwound = ExitSignal(SIGPIPE_STATUS)
                return False
            except Exception as exc:
                if is_aborting(exc):
                    raise
                out, error, _ = await opened.failed(
                    _redirect_failure(file.scope, exc), failed_file=file
                )
                if out:
                    routed.append((Channel.STDOUT, await materialize(out)))
                diagnostic = await error.materialize_stderr()
                if diagnostic:
                    routed.append((Channel.STDERR, diagnostic))
                io.exit_code = 1
                return False
            return True

        try:
            if (
                opened.deferred is not None
                and not (
                    chunks
                    and not refused
                    and all(dest(key) is opened.deferred for key, _ in chunks)
                )
                and not await write(opened.deferred, b"")
            ):
                await discard_streams(*(data for _, data in chunks))
                chunks = []
            pending = iter(chunks)
            chunk = next(pending, None)
            while chunk is not None:
                key, data = chunk
                target = dest(key)
                chunk = next(pending, None)
                if isinstance(target, FileDescription):
                    parts = [data]
                    while chunk is not None and dest(chunk[0]) is target:
                        parts.append(chunk[1])
                        chunk = next(pending, None)
                    await write(
                        target,
                        parts[0] if len(parts) == 1 else async_chain(parts),
                        replace=not refused
                        and target is opened.complete_output
                        and len(parts) == len(chunks),
                    )
                elif target is _TO_STDOUT:
                    routed.append((Channel.STDOUT, data))
                elif target is _TO_STDERR:
                    routed.append((Channel.STDERR, data))
                elif isinstance(target, Inherited):
                    routed.append((target, data))
                else:
                    await discard_streams(data)
        finally:
            if write_token is not None:
                reset_caller(write_token)
        stdout = await _deliver_routed(routed, opened.sink, io)
    except BaseException:
        await discard_streams(*(data for _, data in chunks))
        raise
    finally:
        await route.release()
    return stdout, unwound


async def _capture_file(
    recorder: PipeRecorder, source: _Input, redirect: Redirect
) -> IOResult:
    """Write out the file of a redirect-only substitution, ``$(<file)``.

    As in bash, a directory gives nothing and no message. A store that
    stops answering keeps what came before, and is reported as one that
    does not open is, where bash says nothing of a disk that fails.

    Args:
        recorder (PipeRecorder): what takes the substitution's output.
        source (_Input): the file, open.
        redirect (Redirect): the redirect that names it.

    Returns:
        IOResult: the substitution's status.
    """
    if isinstance(source, _Unreadable):
        return IOResult()
    try:
        await pump(recorder, Channel.STDOUT, source)
    except IsADirectoryError:
        return IOResult()
    except (PipeClosed, MemoryExhausted):
        raise
    except Exception as exc:
        if is_aborting(exc):
            raise
        line = _redirect_error_line(_ensure_scope(redirect.target), exc)
        await recorder.emit(Channel.STDERR, line)
        return IOResult(exit_code=1)
    return IOResult()


async def _run_redirects(
    owned: list[SharedInput],
    execute_node: Callable[..., Awaitable[RedirectResult]],
    dispatch: DispatchFn,
    command: TSNodeLike | None,
    redirects: list[Redirect],
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    capture_input: bool = False,
    sink: JobConsole | None = None,
    expand: Callable[[Redirect], Awaitable[Redirect]] | None = None,
    guard: RedirectGuard | None = None,
    name: str = "",
    args: tuple[str, ...] = (),
    forked: bool = False,
    follow: Callable[[str], str] | None = None,
    gate: RedirectGuard | None = None,
    execute_fn: Callable[..., Any] | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    session = context.session
    bad_fd = unsupported_descriptor(redirects)
    if bad_fd is not None:
        return _shell_failure(bad_descriptor_line(bad_fd))
    captured = redirects[0] if capture_input else None
    inputs, outputs, closed = _open_descriptors(context, stdin)
    opened = _Opened(dispatch, session, sink, stdin, inputs, outputs, closed)
    expanded: list[Redirect] = []
    names_stdin = False
    admission_stdin = (
        await redirect_stdin(dispatch, redirects, context, stdin)
        if guard is not None
        else stdin
    )
    for raw in redirects:
        r = await expand(raw) if expand is not None else raw
        named = named_descriptor(r, opened.holds)
        if named is not None and not opened.holds(named[0].target):
            return await opened.failed(_unnamed(r.target))
        if named is not None:
            expanded.extend(named)
            for operation in named:
                bad = _duplicate(opened, operation, operation.target)
                if bad is not None:
                    return await opened.failed(
                        _shell_failure(bad_descriptor_line(bad))
                    )
            continue
        # `N>&N` moves nothing, so an `exec` under it outlasts it.
        if r.target != r.fd:
            expanded.extend(redirect_operations(r))
        elif r.fd == FD_STDIN:
            names_stdin = True
        unusable = _unusable(r)
        if unusable is not None:
            return await opened.failed(unusable)
        if isinstance(r.target, int):
            for operation in redirect_operations(r):
                bad = _duplicate(opened, operation, operation.target)
                if bad is not None:
                    return await opened.failed(
                        _shell_failure(bad_descriptor_line(bad))
                    )
            continue
        if r.kind in (RedirectKind.HEREDOC, RedirectKind.HERESTRING):
            _here_input(opened, r)
            continue
        scope = _ensure_scope(r.target)
        opened.targets = (*opened.targets, scope)
        for admits in (guard, gate):
            if admits is None:
                continue
            denied = await admits(opened.targets, admission_stdin, raw)
            if denied is not None:
                return denied
        refusal = await _open_refusal(dispatch, context, [r])
        if refusal is not None:
            return await opened.failed(refusal)
        if r.kind in (RedirectKind.STDIN, RedirectKind.READWRITE):
            failure = await _open_input(opened, r, scope, owned, follow)
        else:
            last = len(expanded) == len(redirects) and _output_only(name, args)
            failure = await _open_output(
                opened, r, scope, last, command, guard or gate
            )
        if failure is not None:
            return failure
    redirects = expanded
    files, targets = opened.files, opened.targets

    recorder = _output_recorder(
        dispatch,
        outputs,
        files,
        opened.deferred,
        sink,
        command,
        follow,
        session,
    )
    unwound: Exception | None = None
    refused = False
    saved = session.descriptors
    claimed = {
        fd for r in redirects for fd in ([1, 2] if r.fd == FD_BOTH else [r.fd])
    }
    # What the claimed descriptors pointed at stays open under the
    # redirect, unless the shell ends with the command (a job's own) or
    # the command is a shell of its own, which applies it to itself.
    ends = command is not None and context.frame.ending == command.id
    ending = ends or (command is not None and command.type == NT.SUBSHELL)
    moved = {fd: session.moved(fd) for fd in OUTPUT_FDS.values()}
    own = {
        channel: Inherited(recorder, channel, held_stream(session, fd))
        for channel, fd in OUTPUT_FDS.items()
    }
    level = Level(
        {
            fd: Shadowed(
                None if ending else held_stream(session, fd),
                moved.get(fd),
                _describe(outputs[fd], inputs[fd], own),
                None if ends else saved.get(fd),
            )
            for fd in claimed
        },
        {fd: None if fd in claimed else to for fd, to in moved.items()},
        saved,
    )
    job_output = session.job_output
    route = JobRoute(
        recorder,
        outputs,
        ForkRoute(job_output or session.tty.jobs, session, dispatch),
        dispatch,
        context,
    )
    if FD_STDIN in claimed and isinstance(stdin, SharedInput):
        session.borrow_input(stdin)
    session.descriptors = dict(saved)
    recorder.began, recorder.before = level.began, saved
    recorder.claimed = frozenset(
        Channel.STDOUT if fd == 1 else Channel.STDERR
        for fd in claimed
        if fd in (1, 2)
    )
    for fd in outputs:
        if fd > 2:
            session.descriptors[fd] = _describe(outputs[fd], inputs[fd], own)
    for fd, shadow in level.shadowed.items():
        session.descriptors[fd] = shadow.given
    token = (
        set_redirect_paths(command.id, targets)
        if command is not None
        else None
    )
    terminal_output = session.terminal_output
    session.terminal_output = terminal_output and outputs[1] is _TO_STDOUT
    recorder.route = route
    leave = route.record(recorder)
    # An assignment expands before its redirects apply, so a job its
    # substitution starts writes around them.
    if command is None or command.type not in EXPANDS_FIRST:
        session.job_output = route
    outer = current_caller()
    enclosing = bind_caller(
        outer.changed(
            {
                "enclosing": recorder,
                "reading": (
                    *outer.reading,
                    *opened_stats(
                        source
                        for source in inputs.values()
                        if not isinstance(source, _Unreadable)
                    ),
                ),
                "streamed": (*outer.streamed, recorder.files),
            }
        )
    )
    unbound = {
        field: value
        for fd, fields in EXEC_STREAM_UNBOUND.items()
        if fd in claimed
        for field, value in fields.items()
    }
    held = {field: getattr(session, field) for field in unbound}
    borrowed = session._borrowed
    inherited = context.frame.inherited
    if names_stdin or FD_STDIN in claimed:
        # A program is given the input its line names (`<&3`).
        context.frame.inherited = None
    if FD_STDIN in claimed:
        # The input it replaced stays open till the redirect ends.
        session._borrowed = [
            *borrowed,
            *(
                source
                for source in (session.exec_stdin, stdin)
                if isinstance(source, SharedInput)
            ),
        ]
    for field, value in unbound.items():
        setattr(session, field, value)
    recorder.exec_streams = (session.exec_stdout, session.exec_stderr)
    depth = len(session.levels)
    session.levels.append(level)
    recorder.depth = depth + 1
    settle_holds(session)
    handed = inputs[FD_STDIN]
    reads: ByteSource | None = (
        UnreadableInput(closed=FD_STDIN in closed)
        if isinstance(handed, _Unreadable)
        else handed
    )
    # A command the ending shell runs itself may leave it an EXIT action,
    # which reads on where the command stopped.
    acts = ends and not forked
    if acts:
        reads = share(reads)
    fd0 = fd0_binding(session)

    async def write_failed() -> bool | None:
        """Tell of a write that failed since the last call: one into a
        file, once committed, or onto a closed stdout. A message that meets
        a closed pipe ends the shell by SIGPIPE, once its EXIT action ran,
        unless the shell ignores that; one lost any other way is told of
        to no one.

        Returns:
            bool | None: whether `set -e` ended the shell there, None when
                no write failed.
        """
        writers = recorder.files
        await writers.settle()
        unwritten, recorder.unwritten = recorder.unwritten, False
        if writers.failure is None and not unwritten:
            return None
        ended = writers.ended_shell
        try:
            await _tell_failure(opened, recorder)
            if unwritten and command is not None:
                await recorder.emit(
                    Channel.STDERR, _closed_write_line(command, unwound)
                )
            await writers.settle()
        except PipeClosed:
            if SIGPIPE not in ignored_signals(session):
                session.fatal_signal = SIGPIPE
                session.status_before_signal = 1
        writers.failure, writers.ended_shell = None, False
        if ended:
            # A `set +e` that came after it never ran, for the EXIT action.
            session.shell_options["errexit"] = True
        return ended

    async def exit_action(status: int) -> int:
        fatal = session.fatal_signal
        cleanup = await run_exit_trap(
            execute_fn,
            session,
            status,
            statement_stdin(session, reads, fd0),
            call_stack,
            recorder,
        )
        if cleanup is None:
            return status if fatal is None else 128 + fatal
        await pump(recorder, Channel.STDOUT, cleanup.stdout)
        await pump(recorder, Channel.STDERR, cleanup.stderr)
        # A write of its own that fails leaves the status, unless `set -e`
        # ends the shell there, or telling of it does.
        ended = await write_failed()
        if session.fatal_signal is not None:
            session.fatal_signal = None
            return SIGPIPE_STATUS
        return 1 if ended and fatal is None else cleanup.exit_code

    cancelled: (
        asyncio.CancelledError | CommandTimeoutError | MirageAbortError | None
    ) = None
    produced: MachineName | None = None
    try:
        if command is None:
            io = (
                IOResult()
                if captured is None
                else await _capture_file(recorder, inputs[0], captured)
            )
        else:
            result: (
                tuple[ByteSource | None, IOResult, ExecutionNode] | None
            ) = None
            try:
                result = await execute_node(
                    command, context, reads, call_stack, sink=recorder
                )
                refused = result[2].refused
                produced = _producing_machine(result[1])
                bound = (
                    None
                    if produced is None
                    else bind_caller(
                        current_caller().changed({"machine": produced})
                    )
                )
                try:
                    await _before_drain(recorder, result, outputs, files, name)
                    _, io, exec_node = await drained(recorder, *result)
                    if acts:
                        if await write_failed() is not None:
                            io.exit_code = 1
                        io.exit_code = await exit_action(io.exit_code)
                    await recorder.finish_writer()
                finally:
                    if bound is not None:
                        reset_caller(bound)

            except PipeClosed:
                # SIGPIPE ends a forked writer alone; a builtin's write,
                # in a function or a group too, is the shell's, which dies,
                # unless the shell ignores PIPE: then the write fails, and
                # the command says so on its own stderr, a builtin as the
                # shell with 1, a program in its own words with its own
                # status (`broken_pipe`). A writer that answers the closed
                # pipe itself (``tee -p``, xargs, whose commands are the
                # ones that die) ends with its own answer.
                broken = (
                    broken_pipe((name, *args), session, forked)
                    if name
                    else None
                )
                if result is not None and await answer_closed(
                    result[1], recorder.emit
                ):
                    io = result[1]
                    await pump(recorder, Channel.STDERR, io.stderr)
                    io.stderr = None
                elif broken is not None:
                    stderr, status = broken
                    try:
                        if stderr:
                            await recorder.emit(Channel.STDERR, stderr)
                    except PipeClosed:
                        logger.debug("%s: its stderr is the closed pipe", name)
                    io = IOResult(exit_code=status)
                elif forked:
                    io = IOResult(exit_code=SIGPIPE_STATUS)
                else:
                    raise ExitSignal(SIGPIPE_STATUS) from None
                await recorder.finish_writer()
    except Unwinding as sig:
        unwound, io = sig, IOResult()
        await pump(recorder, Channel.STDOUT, await take_stdout(sig))
        if not (
            isinstance(sig, ExitSignal)
            and command is not None
            and sig.expanding == command.id
        ):
            diagnostic = await take_stderr(sig)
            if diagnostic:
                await recorder.emit(Channel.STDERR, diagnostic)
        if acts and await write_failed() is not None:
            io.exit_code = 1
        if acts and isinstance(sig, ExitSignal):
            status = await exit_action(sig.contained_code)
            if status != sig.contained_code:
                sig.exit_code = sig.contained_code = status
        elif acts and isinstance(sig, ReturnSignal):
            sig.exit_code = await exit_action(sig.exit_code)
        await recorder.finish_writer()
    except (
        asyncio.CancelledError,
        CommandTimeoutError,
        MirageAbortError,
    ) as exc:
        cancelled = exc
    except BaseException:
        await recorder.close()
        raise
    finally:
        if cancelled is None:
            await recorder.files.abort()
        for field, value in held.items():
            setattr(session, field, value)
        if FD_STDIN in claimed:
            session._borrowed = borrowed
        context.frame.inherited = inherited
        del session.levels[depth:]
        reset_caller(enclosing)
        leave()
        session.job_output = job_output
        for file in files:
            file.emit = None
        session.terminal_output = terminal_output
        if token is not None:
            reset_caller(token)
        for fd in claimed:
            # An exec can replace a temporary descriptor with a new reader.
            rebound = session.descriptors.get(fd)
            source = rebound.source if rebound is not None else None
            given = inputs[FD_STDIN]
            if (
                source is not None
                and source is not inputs.get(fd)
                and not (
                    isinstance(given, SharedInput)
                    and source.lines is given.lines
                )
            ):
                owned.append(source)
            if fd in saved:
                session.descriptors[fd] = saved[fd]
            else:
                session.descriptors.pop(fd, None)
    if cancelled is not None:
        kept = (
            None
            if produced is None
            else bind_caller(current_caller().changed({"machine": produced}))
        )
        try:
            await run_landing(
                uncancelled(_keep_output(recorder, outputs, dispatch, session))
            )
        except Exception as exc:
            logger.debug("kept output not written: %s", exc)
        finally:
            if kept is not None:
                reset_caller(kept)
        raise cancelled
    produced = _producing_machine(io)
    bound = (
        None
        if produced is None
        else bind_caller(current_caller().changed({"machine": produced}))
    )
    try:
        stdout, unwound = await _land_output(
            opened,
            recorder,
            route,
            io,
            redirects,
            command,
            refused,
            unwound,
            forked,
        )
    finally:
        if bound is not None:
            reset_caller(bound)
    if unwound is not None:
        if (
            isinstance(unwound, ExitSignal)
            and unwound.replaced
            and io.exit_code
        ):
            unwound.exit_code = unwound.contained_code = io.exit_code
        raise await carried(unwound, stdout, IOResult(stderr=io.stderr))
    return (
        stdout,
        io,
        ExecutionNode(
            command="redirect", exit_code=io.exit_code, refused=refused
        ),
    )


def _one_file(
    first: PathSpec, second: PathSpec, follow: Callable[[str], str] | None
) -> bool:
    """Whether two targets name one file, through links too.

    Args:
        first (PathSpec): one target.
        second (PathSpec): the other.
        follow (Callable[[str], str] | None): resolves a path's links.
    """
    return first.virtual == second.virtual or followed_target(
        first, follow
    ) == followed_target(second, follow)


def _output_only(name: str, args: tuple[str, ...]) -> bool:
    """Whether an admitted command reads and writes no file of its own.

    Its final write target can be opened by the write of its output: no
    read it makes can see a target emptied early, and a target that
    cannot be opened fails that write with the error the open would have
    met, the output dropped and the status 1, which is what bash shows
    for a command it never ran. ``printf -v`` assigns a variable a
    refused open must stop, so an option ahead of the format opens first.

    Args:
        name (str): the admitted command's name.
        args (tuple[str, ...]): its expanded arguments.
    """
    if name not in OUTPUT_ONLY_BUILTINS:
        return False
    return name != "printf" or not args or not args[0].startswith("-")


def _descriptor_output(descriptor: Descriptor) -> _FdDest:
    if descriptor.stream is not None:
        return descriptor.stream
    if descriptor.file is not None:
        return descriptor.file
    if descriptor.identity == TO_STDOUT:
        return _TO_STDOUT
    if descriptor.identity == TO_STDERR:
        return _TO_STDERR
    if descriptor.identity.startswith("/"):
        return FileDescription(
            _ensure_scope(descriptor.identity), append=True, opened=True
        )
    return _CLOSED


def _describe(
    output: _FdDest, source: _Input, own: dict[Channel, Inherited]
) -> Descriptor:
    """The binding a descriptor holds for the command a level runs.

    Args:
        output (_FdDest): where it writes.
        source (_Input): what it reads.
        own (dict[Channel, Inherited]): the level's own stdout and
            stderr, which a copy of one (``3>&1``) names, so it keeps
            reaching that stream when the command rebinds its own
            (``>f``).
    """
    if isinstance(output, Inherited):
        return Descriptor(
            TO_STDOUT if output.channel == Channel.STDOUT else TO_STDERR,
            stream=output,
        )
    if output is _TO_STDOUT:
        return Descriptor(TO_STDOUT, stream=own[Channel.STDOUT])
    if output is _TO_STDERR:
        return Descriptor(TO_STDERR, stream=own[Channel.STDERR])
    if isinstance(output, FileDescription):
        return Descriptor(
            (OPEN_FOR_READ_WRITE if isinstance(source, FileInput) else "")
            + output.scope.virtual,
            output.append,
            source if isinstance(source, SharedInput) else None,
            output,
        )
    if isinstance(source, SharedInput):
        return Descriptor(OPEN_FOR_READING, source=source)
    return Descriptor(CLOSED)


def _redirect_error_line(scope: PathSpec, exc: Exception) -> bytes:
    """GNU stderr line for a redirect target that could not be opened.

    GNU bash 5.2.37 answers both ``cat < missing`` and
    ``echo x > /nosuchdir/f`` with
    ``bash: line 1: <target>: No such file or directory`` and exit 1: the
    error belongs to the shell, not the command, and the rest of the line
    keeps running (``;`` continues, ``&&`` short-circuits, ``||`` runs).

    The label is the target's own spelling, never the exception's message:
    backends raise write failures with prose in ``str(exc)`` (``parent
    directory does not exist: /nodir``), which is not the path. A
    store's own error (an SDK's, an HTTP status on upload)
    names no condition, so its message is the only cause there is.

    Args:
        scope (PathSpec): The redirect target that could not be opened.
        exc (Exception): The error raised by the read or write.
    """
    return encode_text(
        f"{shell_voice()}{scope.raw_path}: {strerror_of(exc)}\n"
    )


def _closed_write_line(
    command: TSNodeLike, unwound: Exception | None = None
) -> bytes:
    """GNU's line for a write onto a closed stdout, in the name of what
    wrote: the command, or the program an ``exec`` in it replaced the
    shell with.

    Args:
        command (TSNodeLike): the command whose stdout was closed.
        unwound (Exception | None): the signal it left by, if any.
    """
    if isinstance(unwound, ExitSignal) and unwound.replaced is not None:
        return write_error_line(unwound.replaced, program=True)
    return write_error_line(get_text(command))


def _redirect_failure(
    scope: PathSpec, exc: Exception
) -> tuple[None, IOResult, ExecutionNode]:
    """Shell-attributed IOResult for a redirect target that cannot be opened.

    Args:
        scope (PathSpec): The redirect target that could not be opened.
        exc (Exception): The error raised by the open.
    """
    if isinstance(exc, SyncModeNotImplementedError):
        raise exc
    _, io, node = _shell_failure(_redirect_error_line(scope, exc))
    node.unopened = True
    return None, io, node


def _unnamed(
    target: str | int | PathSpec,
) -> tuple[None, IOResult, ExecutionNode]:
    """The failure of a redirect onto the path of a descriptor the command
    has closed (``0<&- </dev/fd/0``): bash opens the path, which names
    nothing then, where ``0<&0`` copies a closed descriptor onto itself.

    Args:
        target (str | int | PathSpec): the descriptor's path.
    """
    missing = FileNotFoundError(errno.ENOENT, "No such file or directory")
    return _redirect_failure(_ensure_scope(target), missing)


def _shell_failure(
    line: bytes, status: int = 1
) -> tuple[None, IOResult, ExecutionNode]:
    """Shell-attributed IOResult that replaces the command's whole run.

    bash never runs the command and stops processing redirects at the
    first failure, so this replaces the whole result. Returning an
    IOResult rather than letting the error propagate is what keeps the
    rest of the line alive; it also stops the workspace-level ``OSError``
    handler from stamping the line's first word onto the message
    (``cd /data && cat < missing`` would report ``cd:``).

    Args:
        line (bytes): the diagnostic, already in the shell's voice.
        status (int): the status the command fails with.
    """
    io = IOResult(exit_code=status, stderr=line)
    return None, io, ExecutionNode(command="redirect", exit_code=status)


async def redirect_stdin(
    dispatch: DispatchFn,
    redirects: list[Redirect],
    context: EvaluationContext,
    stdin: ByteSource | None,
) -> ByteSource | None:
    """Classify input for admission without expanding or reading targets.

    Literal files are stat'd, including symlinks and replaced devices.
    An unreadable or computed binding conservatively retains the cwd
    search scope until the actual redirect can be resolved in order.

    Args:
        dispatch (DispatchFn): workspace operation dispatcher.
        redirects (list[Redirect]): redirects in source order.
        context (EvaluationContext): enclosing descriptor bindings.
        stdin (ByteSource | None): inherited input.
    """
    session = context.session
    sources: dict[int, ByteSource | None] = {
        fd: d.source for fd, d in session.descriptors.items()
    }
    sources[0] = stdin
    for r in redirects:
        if isinstance(r.target, int):
            sources[r.fd] = sources.get(r.target, DeviceInput())
        elif r.kind in (
            RedirectKind.HEREDOC,
            RedirectKind.HERESTRING,
            RedirectKind.READWRITE,
        ):
            sources[r.fd] = b""
        elif r.kind == RedirectKind.STDIN:
            target = (
                literal_word(r.target_node, tilde_homes(session))
                if r.target_node is not None
                else r.target
            )
            if target is None:
                sources[r.fd] = DeviceInput()
                continue
            scope = PathSpec.from_str_path(target, cwd=session.cwd)
            if descriptor_of(scope.virtual, _none_open) == FD_STDIN:
                sources[r.fd] = stdin
                continue
            kind = await _stat_type(dispatch, scope)
            sources[r.fd] = (
                DeviceInput()
                if kind == FileType.CHAR_DEVICE
                else DirectoryInput()
                if kind == FileType.DIRECTORY
                else b""
            )
        else:
            sources[r.fd] = DeviceInput()
    return sources.get(FD_STDIN)


def _none_open(fd: int) -> bool:
    """No descriptor past the standard three is open: what the admission
    pass, which opens none, asks of ``/dev/fd/N``.

    Args:
        fd (int): the descriptor.
    """
    return False


async def _stat_type(dispatch: DispatchFn, scope: PathSpec) -> FileType | None:
    """What a redirect target is, None when nothing answers there.

    Args:
        dispatch (DispatchFn): VFS op dispatcher.
        scope (PathSpec): the redirect target.
    """
    try:
        stat, _ = await dispatch("stat", scope)
    except Exception as exc:
        if isinstance(exc, SyncModeNotImplementedError) or is_aborting(exc):
            raise
        logger.debug(
            "redirect probe found nothing at %s: %s", scope.raw_path, exc
        )
        return None
    return stat.type if isinstance(stat, FileStat) else None


async def _open_refusal(
    dispatch: DispatchFn,
    context: EvaluationContext,
    redirects: list[Redirect],
) -> tuple[None, IOResult, ExecutionNode] | None:
    """Refuse the whole statement when one of its opens cannot happen.

    Returned *instead of* running the command, because that is what bash
    does: it opens every redirect before it forks, so a refusal means
    the command never runs. `set -C; touch marker > existing` leaves no
    marker behind. Deciding this after the fact only matched the file
    contents, and on `rm f > f` it did not even do that -- the command
    deleted its own target first, so the probe found nothing there and
    let the line succeed.

    Two opens refuse. A target typed with a trailing slash is one
    whatever is there: open(2) with O_CREAT answers `missing/` and
    `reg/` alike with EISDIR before looking anything up, so bash prints
    `missing/: Is a directory` and creates nothing, where writing the
    normalized name would have left a regular file called `missing`.
    That test is on the spelling alone and costs no round trip, which is
    a deliberate divergence for a slashed target under a parent that is
    itself absent: bash reports the parent first (ENOENT), this reads
    `Is a directory` too. The other is `set -C`, described next.

    `set -C` refuses a truncating open onto a regular file that already
    exists -- an empty one counts, since the test is existence and not
    size -- while `>>` is always allowed and `>|` overrides for that one
    redirect without clearing the option. A directory reached under the
    option is refused too, in GNU's own wording for that case rather
    than the noclobber one; a device or a pipe (`/dev/null`, a process
    substitution) opens as any write does, as bash's noclobber open lets
    it. bash stops at the first target it cannot open, so the scan
    reports one line and stops.

    Targets are stat'd through the op dispatcher rather than a backend,
    so a redirect that lands on another mount is answered by the mount
    that owns it.

    Args:
        dispatch (DispatchFn): op dispatcher.
        context (EvaluationContext): the session holding the shell options.
        redirects (list[Redirect]): the statement's redirects, in the
            order they were written.

    Returns:
        The refusal result, or None when every open is allowed.
    """
    session = context.session
    noclobber = bool(session.shell_options.get("noclobber"))
    for r in redirects:
        if r.kind in (
            RedirectKind.STDIN,
            RedirectKind.READWRITE,
            RedirectKind.HEREDOC,
            RedirectKind.HERESTRING,
        ) or isinstance(r.target, int):
            continue
        scope = _ensure_scope(r.target)
        # Behind a dot (`x/./`) the open's own walk answers instead.
        if scope.raw_path.endswith("/") and not ends_at_dot(scope.raw_path):
            return _shell_failure(
                encode_text(
                    f"{shell_voice()}{scope.raw_path}: Is a directory\n"
                )
            )
        is_dir = False
        exists = False
        if noclobber and not exists:
            try:
                stat, _ = await dispatch("stat", scope)
            except FS_ERRORS as exc:
                logger.debug(
                    "noclobber probe found no target at %s: %s",
                    scope.raw_path,
                    exc,
                )
                stat = None
            except Exception as exc:
                if is_aborting(exc):
                    raise
                return _redirect_failure(scope, exc)
            exists = stat is not None and stat.type in (
                FileType.FILE,
                FileType.DIRECTORY,
            )
            is_dir = stat is not None and stat.type == FileType.DIRECTORY
        if noclobber and exists and not r.append and not r.clobber:
            detail = (
                posix_phrase(FsCondition.EISDIR)
                if is_dir
                else "cannot overwrite existing file"
            )
            return _shell_failure(
                encode_text(f"{shell_voice()}{scope.raw_path}: {detail}\n")
            )
    return None


def _ensure_scope(target: str | int | PathSpec) -> PathSpec:
    if isinstance(target, PathSpec):
        return target
    if isinstance(target, str):
        return _to_scope(target)
    return _to_scope(str(target))
