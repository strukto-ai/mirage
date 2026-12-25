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
from collections.abc import (
    Awaitable,
    Callable,
    Iterator,
    Sequence,
)
from contextlib import aclosing, contextmanager
from dataclasses import dataclass
from functools import partial

from mirage.commands.spec.usage import read_fail_exit_code
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.errors.render import format_fs_error
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput
from mirage.io.cooperative import chunks
from mirage.io.errors import PipeClosed
from mirage.io.pipe import BytePipe
from mirage.io.spool import spooled_pair
from mirage.io.stream import async_chain, close_quietly, discard_streams
from mirage.io.types import ByteSource, UnreadableInput, materialize
from mirage.runtime.types import DispatchFn
from mirage.shell.barrier import BarrierPolicy, apply_barrier
from mirage.shell.bytes import encode_text
from mirage.shell.console import (
    Channel,
    JobConsole,
    Outside,
    OwnedStream,
    StreamOwner,
)
from mirage.shell.console.utils import interleaved
from mirage.shell.constants import (
    ERREXIT_EXEMPT_TYPES,
    NESTED_SHELLS,
    OUTPUT_FDS,
)
from mirage.shell.descriptors import (
    Descriptor,
    FileDescription,
    Inherited,
    Moved,
    Recorder,
    beyond,
    deliver,
)
from mirage.shell.helpers import (
    get_negated_command,
    get_parts,
    get_redirects,
)
from mirage.shell.node_kind import pipeline_transparent
from mirage.shell.parse.names import literal_text
from mirage.shell.printer import command_text
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.workspace.abort import line_status_writer
from mirage.workspace.frame import ExecutionFrame
from mirage.workspace.lookup.constants import BASH_BUILTINS
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode, StatusWriter


def record_status(
    session: SessionState, code: int, *, transparent: bool = False
) -> None:
    """Record a finished statement's exit status: ``$?`` and
    ``${PIPESTATUS[@]}`` together.

    The one function every status write goes through, so the two can never
    disagree. ``handle_pipe`` parks its per-segment statuses on the
    session, and the boundary that closes the pipeline claims them here;
    a boundary with nothing parked stamps its own one-element status,
    which is what a simple command, a function call or a subshell
    leaves in bash. A *transparent* statement (a group, a list, a loop,
    a negation, a redirected pipeline: see ``pipeline_transparent``)
    claims what was parked but never overwrites, because bash reports
    the last pipeline that ran *inside* it (``{ false | true; }`` keeps
    ``1 0``).

    Args:
        session (SessionState): shell session receiving the status.
        code (int): the statement's exit status.
        transparent (bool): whether the statement is not a pipeline of
            its own.
    """
    # Whose status this is, so a cancelled line puts back only what it
    # overwrote and never a concurrent line's finished result.
    session.status_writer = line_status_writer()
    session.last_exit_code = code
    pending = session._pipe_status_pending
    session._pipe_status_pending = None
    if pending is not None:
        session.pipe_status = pending
    elif not transparent:
        session.pipe_status = (code,)


@dataclass(frozen=True, slots=True)
class StatusSnapshot:
    """The status a line found, taken before its first statement runs
    and put back if the caller cancels the line.

    A cancelled invocation is the caller's outcome, not the shell's, so
    it must leave ``$?`` where it was. But the cancellation lands on one
    await inside the line, and every statement before that await has
    already stamped through ``record_status``; only a copy taken before
    the line can undo them.

    The three fields travel together because they are one shell fact:
    ``$?``, ``${PIPESTATUS[@]}``, and the per-segment statuses a
    pipeline parked for its boundary to claim. Restoring one without
    the others would leave a state no bash line produces.

    Attributes:
        last_exit_code (int): ``$?``.
        pipe_status (tuple[int, ...]): ``${PIPESTATUS[@]}``.
        pipe_status_pending (tuple[int, ...] | None): statuses a
            pipeline parked for the enclosing boundary.
    """

    last_exit_code: int
    pipe_status: tuple[int, ...]
    pipe_status_pending: tuple[int, ...] | None


def snapshot_status(session: SessionState) -> StatusSnapshot:
    """Capture ``$?`` and ``${PIPESTATUS[@]}`` before a line runs.

    Args:
        session (SessionState): shell session whose status is captured.
    """
    return StatusSnapshot(
        session.last_exit_code,
        session.pipe_status,
        session._pipe_status_pending,
    )


def restore_status(
    session: SessionState,
    snapshot: StatusSnapshot,
    writer: StatusWriter | None,
) -> None:
    """Put back the status a line found, for a line the caller aborted.

    Statements inside the line may already have stamped their own
    status before the abort landed, and an aborted invocation is the
    caller's outcome, not the shell's.

    Only what this line overwrote, though. Two ``execute()`` calls can
    share a session, and a snapshot taken before a concurrent line
    finished is older than that line's result: putting it back would
    resurrect a value the shell had already moved past. So the restore
    happens only while the last stamp is still this line's. When nobody
    has stamped since the snapshot the status already equals it and
    declining is the same thing; when someone else did, declining is
    the point.

    Args:
        session (SessionState): shell session receiving the status.
        snapshot (StatusSnapshot): what ``snapshot_status`` captured.
        writer (StatusWriter | None): the restoring line's identity.
    """
    if session.status_writer is not writer:
        return
    session.last_exit_code = snapshot.last_exit_code
    session.pipe_status = snapshot.pipe_status
    session._pipe_status_pending = snapshot.pipe_status_pending


def carry_status(session: SessionState) -> None:
    """Park the status just recorded again, for the boundary that closes
    the enclosing statement to claim rather than stamp over.

    A conditional list that short-circuits has closed its left pipeline
    and runs nothing else, and bash reports the list as that pipeline:
    ``true | false && true`` keeps ``0 1``. The list is not a pipeline
    of its own, so without this its boundary would stamp the aggregate
    ``1``.

    Args:
        session (SessionState): shell session carrying the status.
    """
    session._pipe_status_pending = session.pipe_status


@contextmanager
def ignoring_errexit(session: SessionState) -> Iterator[None]:
    """Run a test, the left of ``&&``/``||`` or a negated command where
    bash ignores ``set -e``: nothing it runs exits for a failure, a
    function body or a subshell included.

    Args:
        session (SessionState): the shell running it.
    """
    saved = session.errexit_ignored
    session.errexit_ignored = True
    try:
        yield
    finally:
        session.errexit_ignored = saved


def errexit_acts(node: TSNodeLike, status: int, session: SessionState) -> bool:
    """Whether ``set -e`` ends the shell after this statement, marking
    the shell as ending when it does.

    Args:
        node (TSNodeLike): the statement that finished.
        status (int): its status.
        session (SessionState): the shell it ran in.
    """
    acts = (
        status != 0
        and bool(session.shell_options.get("errexit"))
        and node.type not in ERREXIT_EXEMPT_TYPES
        and not session.errexit_immune
        and not session.errexit_ignored
    )
    if acts:
        session.errexit_exiting = True
    return acts


def forks(
    command: TSNodeLike | None,
    session: SessionState,
    words: Sequence[str] | None = None,
) -> bool:
    """Whether bash forks to run a command: a subshell or a program, whose
    redirects expand in the child and whose closed pipe ends it alone; a
    builtin, a function or a compound command runs in the shell itself.
    ``command -v`` is the builtin, ``command X`` masks functions. The
    expanded words decide once there are any; before, a name only an
    expansion spells (``$cmd``) counts as a program.

    Args:
        command (TSNodeLike | None): the command, None for none.
        session (SessionState): whose functions a name may call.
        words (Sequence[str] | None): what the command's words expanded
            to, its name first, once they have.
    """
    if command is None or command.type != NT.COMMAND:
        return command is not None and command.type == NT.SUBSHELL
    invoked = _invoked(command, words)
    if invoked is None:
        return False
    name, functions = invoked
    return name is None or (
        name not in BASH_BUILTINS
        and not (functions and name in session.functions)
    )


def _invoked(
    command: TSNodeLike, words: Sequence[str] | None
) -> tuple[str | None, bool] | None:
    """The word a command runs once ``command`` and its options are read
    off, and whether a function may answer it (``command X`` masks
    functions); None for ``command -v``, which is the builtin, and for
    no word left to run. Words past that one are never spelled.

    Args:
        command (TSNodeLike): the command.
        words (Sequence[str] | None): what its words expanded to, its name
            first, once they have.
    """
    spelled = (
        (word,)
        for word in (
            words
            if words is not None
            else (
                _spelled(part)
                for part in get_parts(command)
                if part.type != NT.VARIABLE_ASSIGNMENT
            )
        )
    )
    functions = True
    head = next(spelled, None)
    while head is not None and head[0] == "command":
        functions = False
        head = next(spelled, None)
        while head is not None and (head[0] or "").startswith("-"):
            option = head[0] or ""
            head = next(spelled, None)
            if option == "--":
                break
            if "v" in option or "V" in option:
                return None
    return None if head is None else (head[0], functions)


def nested_shell(node: TSNodeLike, session: SessionState) -> bool:
    """Whether a statement runs a nested shell (``sh -c``), which bash
    execs in place of a shell that forked to run it alone, so a signal
    to that shell ends it.

    Args:
        node (TSNodeLike): the statement.
        session (SessionState): the shell running it.
    """
    command = (
        get_redirects(node)[0]
        if node.type == NT.REDIRECTED_STATEMENT
        else node
    )
    if command is None or command.type != NT.COMMAND:
        return False
    invoked = _invoked(command, None)
    if invoked is None:
        return False
    name, functions = invoked
    return name in NESTED_SHELLS and not (
        functions and name in session.functions
    )


def redirected_body(node: TSNodeLike) -> bool:
    """Whether a node is what a redirected statement runs under its
    redirects: a fork's redirects are its own, so the report of how it
    ended goes around them (``( kill -9 $BASHPID ) 2>/dev/null``).

    Args:
        node (TSNodeLike): the node.
    """
    parent = node.parent
    if parent is None or parent.type != NT.REDIRECTED_STATEMENT:
        return False
    body = parent.child_by_field_name("body")
    return body is not None and body.id == node.id


def reported_command(node: TSNodeLike) -> str:
    """How bash's report names a command its shell forked: as its
    printer renders it, with the redirects of the statement the command
    is the body of.

    Args:
        node (TSNodeLike): the command.
    """
    parent = node.parent
    return command_text(
        parent if parent is not None and redirected_body(node) else node
    )


def _spelled(word: TSNodeLike) -> str | None:
    """A word's text when it is literal, None when an expansion spells it.

    Args:
        word (TSNodeLike): one word of a command.
    """
    if word.type == NT.COMMAND_NAME and word.named_children:
        word = word.named_children[0]
    return literal_text(word)


def writer_forks(
    statement: TSNodeLike | None, session: SessionState, io: IOResult
) -> bool:
    """Whether what a statement wrote came from a child bash forks for
    it, so a closed pipe ends that writer alone: a program, a subshell or
    a pipeline, redirected or negated too. A command is judged by the
    producer its output names, what its head ran as (``$cmd``).

    Args:
        statement (TSNodeLike | None): the statement that wrote.
        session (SessionState): whose functions a name may call.
        io (IOResult): its result, whose producer names the command.
    """
    if statement is None:
        return False
    if statement.type == NT.REDIRECTED_STATEMENT:
        return writer_forks(get_redirects(statement)[0], session, io)
    if statement.type == NT.NEGATED_COMMAND:
        return writer_forks(get_negated_command(statement), session, io)
    if statement.type == NT.PIPELINE:
        return True
    words = None if io.producer is None else (io.producer.command,)
    return forks(statement, session, words)


async def answer_closed(
    io: IOResult, emit: Callable[[Channel, bytes], Awaitable[bool | None]]
) -> bool:
    """Deliver a writer's own answer to its stdout's reader going away
    (``tee -p``) in place of SIGPIPE, if it has one.

    Args:
        io (IOResult): the writer's result, whose status takes the
            answer's.
        emit (Callable[[Channel, bytes], Awaitable[bool | None]]): where
            what it says goes.
    """
    closed = io.closed_stdout
    if closed is None:
        return False
    if closed.stderr:
        await emit(Channel.STDERR, closed.stderr)
    if closed.exit_code is not None:
        io.exit_code = closed.exit_code
    return True


async def finish_statement(
    stdout: ByteSource | None,
    io: IOResult,
    session: SessionState,
    node: TSNodeLike | None = None,
    exec_node: ExecutionNode | None = None,
) -> ByteSource | None:
    """Finalize a completed statement and seed $? for the next one.

    Every statement boundary must do the same dance: apply a VALUE
    barrier so lazily finalized exit codes (grep's) are
    concrete, then record the status the next statement's $? expands
    to. Statement-list loops (program, subshell, brace group, if/loop/
    case bodies, function bodies, && / || / ; lists) call this instead
    of hand-rolling the triple, so a new construct cannot forget it.

    The barrier is the first pull of a lazy stream, so a read that
    fails there (``cat`` on a closed stdin, a size guard) is the
    statement's failure, in the command's own words, rather than an
    exception that escapes the body and kills the line; the program
    loop drains the same way.

    Args:
        stdout (ByteSource | None): the statement's possibly-lazy stdout.
        io (IOResult): the statement's result; exit_code may still be
            provisional until the barrier runs.
        session (SessionState): shell session receiving the status.
        node (TSNodeLike | None): the statement that finished,
            which decides whether it stamps ``PIPESTATUS`` itself; None
            (a caller without the node) stamps.
        exec_node (ExecutionNode | None): the statement's record, whose
            command names a failed read and whose operands respell its
            path as typed.
    """
    try:
        result = await apply_barrier(stdout, io, BarrierPolicy.VALUE)
    except OSError as exc:
        await failed_read(io, exc, exec_node)
        result = None
    record_status(
        session,
        io.exit_code,
        transparent=node is not None and pipeline_transparent(node),
    )
    return result


async def failed_read(
    io: IOResult, exc: OSError, exec_node: ExecutionNode | None
) -> None:
    """A read the statement's output stream failed, as its own failure:
    ``cat: -: Bad file descriptor`` on its stderr and status.

    Args:
        io (IOResult): the statement's result, amended in place.
        exc (OSError): what the read raised.
        exec_node (ExecutionNode | None): the statement's record, whose
            command names the failure and whose operands respell its
            path as typed.
    """
    command = exec_node.command if exec_node is not None else ""
    cmd_name = command.split()[0] if command else ""
    paths = exec_node.paths if exec_node is not None else []
    existing = await materialize(io.stderr)
    io.stderr = existing + format_fs_error(cmd_name, exc, paths)
    io.exit_code = read_fail_exit_code(cmd_name, exc)


def fd0_binding(
    session: SessionState,
) -> tuple[SharedInput | None, UnreadableInput | None]:
    """What the shell's fd 0 is bound to: the descriptor ``exec <``
    opened, and the input an ``exec`` that left it unreadable gives
    (``exec <&-``).

    A construct takes this as it starts, so ``statement_stdin`` can tell
    an ``exec`` made inside it from one made before it.

    Args:
        session (SessionState): shell session.
    """
    return session.exec_stdin, session.exec_stdin_unreadable


def statement_stdin(
    session: SessionState,
    stdin: ByteSource | None,
    bound: tuple[SharedInput | None, UnreadableInput | None],
) -> ByteSource | None:
    """The stdin one statement of a construct reads.

    bash's fd 0 is one descriptor, so an ``exec <`` replaces whatever a
    construct was handed: ``printf z | { exec < f; read a; }`` reads
    ``f``. Every statement-list loop asks this before each statement.
    The construct's own stdin stands while fd 0 is still what it was
    when the construct started; a construct handed none reads fd 0,
    the descriptor ``exec <`` opened or EBADF after ``exec <&-``.

    Args:
        session (SessionState): shell session.
        stdin (ByteSource | None): the construct's stdin.
        bound (tuple[SharedInput | None, UnreadableInput | None]):
            ``fd0_binding`` as the construct started.
    """
    if stdin is not None and fd0_binding(session) == bound:
        return stdin
    if session.exec_stdin_unreadable is not None:
        return session.exec_stdin_unreadable
    if session.exec_stdin is not None:
        return session.exec_stdin
    return stdin


def assignment_status(frame: ExecutionFrame, seq_before: int) -> int:
    """Exit status of an assignment-only statement.

    Bash: an assignment statement exits 0 unless expanding it ran
    command substitutions, in which case the status of the last
    substitution performed becomes the statement's own.

    Args:
        frame (ExecutionFrame): counters owned by this evaluation.
        seq_before (int): frame.cmdsub_seq snapshot taken before the
            assignment expanded its value.
    """
    if frame.cmdsub_seq != seq_before:
        return frame.cmdsub_status
    return 0


# One piece of what a statement wrote, in order: its channel, as an
# `exec` had moved it when it did (`Moved`), its bytes, and whether it is
# settled on the channel, wherever an `exec` moves that one.
Written = tuple[Channel | Moved, ByteSource, bool]


class StatementRecorder(Recorder):
    """What one statement of a shell writes, sent on as it is written.

    What an ``exec`` of the shell moved to a file waits with the
    descriptor it was written on, in order, for ``divert_statement`` to
    write once the statement ends; a write another descriptor of that
    file, or a program loop inside the statement (``eval``), makes
    meanwhile waits in its place among them. Everything else goes to
    ``sink`` at once, or waits too when there is none.

    Args:
        session (SessionState): the shell.
        sink (JobConsole | None): where it writes, if anywhere.
        own (StreamOwner | None): the shell's terminal, None for a nested
            program of the same shell, whose own loop settles what goes
            there.
        dispatch (DispatchFn): op dispatcher, for the files.
    """

    def __init__(
        self,
        session: SessionState,
        sink: JobConsole | None,
        own: StreamOwner | None,
        dispatch: DispatchFn,
    ) -> None:
        super().__init__()
        self.session = session
        self.sink = sink
        self.own = own
        self.dispatch = dispatch
        self._enclosing = current_caller().enclosing
        self._depth = len(session.levels)
        self._taken: list[FileDescription] = []

    def moved(self, channel: Channel) -> Descriptor | None:
        """Where the shell's own ``exec`` has the channel now
        (``SessionState.moved``), beneath the redirects the statement
        runs.

        Args:
            channel (Channel): stdout or stderr.
        """
        return self.session.moved(OUTPUT_FDS[channel], self._depth)

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        if self.sink is None or self.moved(channel) is not None:
            return None
        return self.sink.pipe_for(channel)

    async def emit(self, channel: Channel, data: bytes) -> None:
        moved = self.moved(channel)
        if moved is None:
            await self._settle(channel, data)
        elif moved.stream is not None:
            await self.emit_to(moved.stream, data)
        else:
            await self._wait(channel, moved, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        if self.sink is None or not isinstance(stream, Inherited):
            await super().emit_to(stream, data)
        elif not await self.send(stream, data):
            await self.sink.emit(stream.channel, data)

    async def send(self, stream: Inherited, data: ByteSource) -> bool:
        """Send bytes on to a stream of a shell or a level around this
        one; False when the stream is this shell's own, or there is
        nothing around it.

        Args:
            stream (Inherited): the stream.
            data (ByteSource): the bytes.
        """
        return stream.owner is not self.own and await deliver(
            self.sink, stream, data, self._enclosing
        )

    async def _settle(self, channel: Channel, data: bytes) -> None:
        if self.sink is None:
            await self._record(channel, data)
        else:
            await self.sink.emit(channel, data)

    async def _wait(
        self, channel: Channel, moved: Descriptor, data: bytes
    ) -> None:
        last = self.chunks[-1][0] if self.chunks else None
        key = (
            last
            if isinstance(last, Moved)
            and last.channel == channel
            and last.descriptor is moved
            else Moved(self.session.terminal, channel, descriptor=moved)
        )
        if moved.file is not None and moved.file.emit is None:
            moved.file.emit = partial(self._wait, channel, moved)
            self._taken.append(moved.file)
        await self._record(key, data)

    def let_go(self) -> None:
        """Have the files an ``exec`` opened written straight again."""
        for file in self._taken:
            file.emit = None
        self._taken.clear()

    async def take(self) -> list[tuple[Channel | Inherited, ByteSource]]:
        self.let_go()
        return await super().take()

    async def close(self) -> None:
        self.let_go()
        await super().close()


def as_written(
    stdout: ByteSource | None, stderr: bytes | None
) -> list[Written]:
    """Output written as it is, stdout then stderr, none of it through a
    copy of the terminal.

    Args:
        stdout (ByteSource | None): what went to standard output.
        stderr (bytes | None): what went to standard error.
    """
    return [
        (channel, data, False)
        for channel, data in (
            (Channel.STDOUT, stdout),
            (Channel.STDERR, stderr),
        )
        if data
    ]


def outside_of(
    session: SessionState, sink: JobConsole | None
) -> Outside | None:
    """What is around a pipe or a capture a shell starts a child on: the
    child writes to the shell's terminal, and to the streams the shell's
    descriptors copied, past it, and holds open the ones set aside for a
    redirect.

    Args:
        session (SessionState): the shell.
        sink (JobConsole | None): where the shell writes.
    """
    console = beyond(sink, current_caller().enclosing)
    if console is None:
        return None
    streams = (
        *(descriptor.stream for descriptor in session.descriptors.values()),
        *session.set_aside(),
    )
    owners = {session.terminal}
    for stream in streams:
        while stream is not None:
            owners.add(stream.owner)
            stream = stream.origin
    return Outside(console, frozenset(owners))


@contextmanager
def recording(recorder: Recorder) -> Iterator[None]:
    """Run a statement into ``recorder``: what it writes to an enclosing
    level's stream lands among what it writes.

    Args:
        recorder (Recorder): where it writes.
    """
    enclosing = bind_caller(current_caller().changed({"enclosing": recorder}))
    try:
        yield
    finally:
        reset_caller(enclosing)


def record_jobs(
    session: SessionState, recorder: Recorder
) -> Callable[..., None]:
    """Record job output alongside the statement until ``land_late`` ends it.

    The returned callback can hold subsequent writes behind a future.

    Args:
        session (SessionState): the shell running the statement.
        recorder (Recorder): where the statement writes.
    """
    jobs = session.job_output or session.tty.jobs
    leave = jobs.record(recorder)

    def end(after: asyncio.Future[None] | None = None) -> None:
        leave()
        if after is not None:
            jobs.hold_until(after)

    return end


async def statement_output(
    recorder: StatementRecorder,
    stdout: ByteSource | None,
    io: IOResult,
) -> list[Written]:
    """What a statement wrote that stays with the shell running it,
    taken off ``recorder``.

    Bytes written to the shell's terminal through a copy (``exec 3>&1``)
    stay, settled there; bytes written to an enclosing level's stream go
    on there. What the statement returned rather than wrote comes last,
    its stderr taken off ``io``.

    Args:
        recorder (StatementRecorder): what the statement wrote.
        stdout (ByteSource | None): what it returned.
        io (IOResult): its result.
    """
    written: list[Written] = []
    for key, data in await recorder.take():
        if isinstance(key, Moved):
            written.append((key, data, False))
        elif not isinstance(key, Inherited):
            written.append((key, data, True))
        elif not await recorder.send(key, data):
            written.append((key.channel, data, True))
    returned: list[tuple[Channel | Inherited, ByteSource | None]]
    try:
        if stdout is None or isinstance(stdout, bytes):
            out, err = await spooled_pair(stdout, io.stderr)
            returned = [(Channel.STDOUT, out), (Channel.STDERR, err)]
        else:
            order = Recorder()
            try:
                async with aclosing(interleaved(stdout, io)) as pairs:
                    async for channel, chunk in pairs:
                        await order.emit(channel, chunk)
            except BaseException:
                await close_quietly(stdout)
                await order.close()
                raise
            returned = [
                *await order.take(),
                (Channel.STDERR, await materialize(io.stderr)),
            ]
    except BaseException:
        await discard_streams(*(data for _, data, _ in written))
        raise
    io.stderr = None
    for owner, piece in returned:
        if piece and isinstance(owner, Channel):
            written.append((owner, piece, False))
    return written


def write_error_line(command: str, program: bool = False) -> bytes:
    """Bash's line for a write its descriptor refused, in the name of
    what wrote, its command's first word: a builtin speaks in the
    shell's voice (``bash: line 1: echo: write error: ...``), a program
    in its own.

    Args:
        command (str): the writer's command.
        program (bool): the writer is a program ``exec`` ran, which
            speaks in its own voice whatever its name.
    """
    words = command.split()
    name = words[0] if words else "bash"
    voice = shell_voice() if name in BASH_BUILTINS and not program else ""
    return encode_text(f"{voice}{name}: write error: Bad file descriptor\n")


async def land(
    written: list[Written],
    sink: JobConsole | None,
    all_stdout: list[ByteSource | None],
    merged_io: IOResult,
) -> IOResult:
    """Put a statement's output where its shell's goes: the sink, in
    order, or the stdout and stderr the shell returns. The result keeps
    its status.

    Args:
        written (list[Written]): the statement's output in order.
        sink (JobConsole | None): the shell's sink, if it has one.
        all_stdout (list[ByteSource | None]): stdout so far, extended.
        merged_io (IOResult): the result so far.
    """
    pieces = [
        (key.channel if isinstance(key, Moved) else key, data)
        for key, data, _ in written
    ]
    if sink is not None:
        for index, (channel, data) in enumerate(pieces):
            try:
                async with aclosing(chunks(data)) as source:
                    async for part in source:
                        await sink.emit(channel, part)
            except PipeClosed:
                # SIGPIPE keeps what the writer already said on stderr.
                for later, more in pieces[index + 1 :]:
                    if later != Channel.STDERR:
                        await discard_streams(more)
                        continue
                    async with aclosing(chunks(more)) as source:
                        async for part in source:
                            await sink.emit(later, part)
                raise
        return merged_io
    all_stdout.extend(d for c, d in pieces if c == Channel.STDOUT)
    errors = [d for c, d in pieces if c == Channel.STDERR]
    if errors:
        merged_io.stderr = async_chain([merged_io.stderr, *errors])
    return merged_io
