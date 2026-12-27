from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol

from mirage.execution.job.table import JobTable
from mirage.execution.process.handle import ProcessHandle
from mirage.io.async_line_iterator import SharedInput
from mirage.io.pipe import BytePipe
from mirage.io.types import ByteSource, IOResult
from mirage.policy.types import Ask, Claimant, CommandContext, Deny, Route
from mirage.runtime.types import CodeControl, RouteDecision, RuntimeIdentity
from mirage.shell.console import JobConsole
from mirage.shell.types import TSNodeLike
from mirage.workspace.session.session import SessionState


class ProcessSubLine(Protocol):
    async def __call__(
        self,
        text: str,
        *,
        stdin: ByteSource | None = None,
        sink: JobConsole | None = None,
        started: Callable[[ProcessHandle, SessionState], None] | None = None,
    ) -> IOResult: ...


@dataclass
class PipeWriter:
    """The one program writing a pipe a pipeline stage reads.

    Args:
        pipe (ByteSource): the pipe, as the stage is handed it.
        words (tuple[str | None, ...]): the program's words, None for
            one only known when it runs.
        cwd (str): the folder the pipeline started in, which the program
            runs from whatever folder its reader moves to.
        placed (bool): whether ``machine`` has been asked, which it is
            once for the pipe.
        machine (str | None): the machine the program runs on; None
            before it is asked, and for a program Mirage runs itself.
        pinned (bool): whether the config names that machine for the
            program (``config_pins``), rather than Mirage picking it;
            asked with ``machine``.
        upstream (PipeWriter | None): the writer of the pipe the program
            reads in turn, whose machine its run prefers, so it is placed
            as it runs (``gen | filter | sink``); None for a first stage
            reading no pipe.
    """

    pipe: ByteSource
    words: tuple[str | None, ...]
    cwd: str
    placed: bool = False
    machine: str | None = None
    pinned: bool = False
    upstream: PipeWriter | None = None


@dataclass(frozen=True)
class DryGate:
    """What the command gate said, asked dry, about a test a construct
    evaluates itself and then handed to the host to run: the test's own
    gate reads it in place of asking again, so a policy's
    ``pre_command`` is asked once per run.

    Args:
        command (tuple[str, ...]): the test's name and words.
        claimant (Claimant | None): the test and its line, None outside
            a line.
        answer (tuple[CommandContext, Deny | Ask | None, tuple[Deny | Ask |
            Route, ...]]): the context the chain was shown, its answer and
            every answer it came from.
    """

    command: tuple[str, ...]
    claimant: Claimant | None
    answer: tuple[
        CommandContext, Deny | Ask | None, tuple[Deny | Ask | Route, ...]
    ]


@dataclass
class ExecutionFrame:
    """Temporary state of one evaluation; never part of a session record.

    ``shell`` is the process whose shell the evaluation runs in (a line,
    a subshell, a pipeline stage, a nested shell, a job that runs
    commands of its own), each program of which a signal the shell
    ignores still reaches; None where the evaluation is one program run
    in place (``sleep 3 &``). ``reports`` are the report lines of the
    jobs a signal ended that the running command reaped, which go out
    after its stderr, around a redirect of its own; a command
    substitution's shell, and the shells it forks, make none
    (``substitution``). ``writers`` are the processes the running
    command's substitutions started, each with the ``/dev/fd`` path a
    ``<( )`` gave it, None for a ``$( )``, which its program reads; the
    commands a command runs (a function's body) keep its ``<( )``, as
    bash's inherit the descriptor. ``substitution_pipes`` are the pipes
    of the ``<( )`` the running nodes hold open, which a command they run
    may read by path (``f <(cmd)`` running ``cat "$1"``).
    ``stdin`` is the pipe a pipeline stage reads, which a program the
    stage starts reads too while its standard input is still that pipe.
    ``fd0`` is what a ``$( )`` or ``<( )`` in the running node's words
    reads. ``inherited`` is the input a substitution only inherited
    (``for_program``).
    ``stdin_writer`` is the one program that writes that pipe
    (``gen | tee log``), None when the stage before is anything else,
    and in a pipeline with no process table: what the stage writes is
    about the machine that program runs on. A child shell that reads the
    same pipe keeps it (``gen | (tee log)``).
    ``ending`` is the id of the command a job or a pipeline stage runs as
    a whole, or one a subshell is replaced by, whose redirects its shell
    never puts back: it ends with the command, so bash keeps no copy of
    what they replace.
    ``stage_jobs`` is the job list of a pipeline stage that is one
    command, which lists its shell's jobs until the command runs
    (``drops_jobs``).
    ``folder_holders`` are the machines holding each folder a command of
    the line stood in, by folder, asked once for the whole line and
    shared by every frame it forks (``folder_holders``).
    ``dry_gate`` is what the gate said about the test a construct handed
    over, until that test's own gate takes it.
    ``diagnostics`` are what the running statement's words have to say;
    ``errors`` is the statement and where it writes that, around its own
    redirects, and ``spoken`` what it wrote there already (``speak``).
    None keeps it all for the statement's end.
    """

    diagnostics: list[str | bytes] = field(default_factory=list)
    errors: tuple[TSNodeLike, JobConsole] | None = None
    spoken: list[bytes] = field(default_factory=list)
    reports: list[bytes] = field(default_factory=list)
    cmdsub_seq: int = 0
    cmdsub_status: int = 0
    process_sub: (
        Callable[[TSNodeLike, ProcessSubLine], Awaitable[str]] | None
    ) = None
    routing: RouteDecision[RuntimeIdentity] | None = None
    runs_on_machine: Callable[..., bool] | None = None
    line_timeout: float | None = None
    shell: ProcessHandle | None = None
    code_control: CodeControl | None = None
    substitution: bool = False
    writers: list[tuple[str | None, int]] = field(default_factory=list)
    substitution_pipes: list[BytePipe] = field(default_factory=list)
    stdin: ByteSource | None = None
    fd0: ByteSource | None = None
    inherited: SharedInput | None = None
    stdin_writer: PipeWriter | None = None
    ending: int | None = None
    stage_jobs: JobTable | None = None
    folder_holders: dict[str, list[str]] = field(default_factory=dict)
    dry_gate: DryGate | None = None

    def take_dry_gate(
        self, command: tuple[str, ...], claimant: Claimant | None
    ) -> (
        tuple[
            CommandContext, Deny | Ask | None, tuple[Deny | Ask | Route, ...]
        ]
        | None
    ):
        """What the gate said about ``command`` where ``claimant`` stands,
        asked dry by the construct that handed it over; None when what
        was handed over is about another command. Either way it is gone
        after, so it answers one run.

        Args:
            command (tuple[str, ...]): the command's name and words.
            claimant (Claimant | None): the command and its line, None
                outside a line.
        """
        held, self.dry_gate = self.dry_gate, None
        if held is None or held.command != command:
            return None
        mine = held.claimant.occurrence if held.claimant else None
        theirs = claimant.occurrence if claimant else None
        return held.answer if mine == theirs else None

    def fork(self, stdin: ByteSource | None = None) -> ExecutionFrame:
        """A child evaluation's frame, which starts empty but for the
        line's routing decision, since nested lines never re-route, its
        time limit, which a job it starts runs under from its own start,
        the process whose shell it is part of, whether that shell is a
        substitution's, the writer of the pipe it reads when that is
        the pipe this frame's stage reads, and the machines the line
        found holding its folders.

        TypeScript's also carries the abort signal; here cancellation is
        the asyncio task's and is ambient.

        Args:
            stdin (ByteSource | None): the input a child shell reads in
                its parent's place (a subshell, a pipeline's first
                stage); None for one whose programs read none of it (a
                substitution, a job).
        """
        return ExecutionFrame(
            routing=self.routing,
            runs_on_machine=self.runs_on_machine,
            line_timeout=self.line_timeout,
            shell=self.shell,
            code_control=self.code_control,
            substitution=self.substitution,
            stdin_writer=self.pipe_writer_of(stdin),
            inherited=self.inherited,
            folder_holders=self.folder_holders,
        )

    def pipe_writer_of(self, stdin: ByteSource | None) -> PipeWriter | None:
        """The program writing the pipe this frame's stage reads, while
        ``stdin`` is still that pipe; None once a redirect, a here-document
        or a closed descriptor replaced it.

        Args:
            stdin (ByteSource | None): the input a command reads.
        """
        given = stdin.lines.input if isinstance(stdin, SharedInput) else stdin
        writer = self.stdin_writer
        return writer if writer is not None and given is writer.pipe else None

    def for_program(
        self, stdin: ByteSource | None, session: SessionState | None
    ) -> ByteSource | None:
        """What a program or a CLI is given of ``stdin``: nothing of the
        input a substitution only inherited. Many take all of their input
        whether they need it or not, which would end the loop around the
        substitution (``while read f; do n=$(git log "$f"); done``).

        Args:
            stdin (ByteSource | None): the input its command reads.
            session (SessionState | None): its shell, whose own ``exec <``
                input it is given.
        """
        if session is not None and stdin is session.exec_stdin:
            return stdin
        # shortcut: none at all, until programs read only what they ask for.
        source = stdin
        while self.inherited is not None and isinstance(source, SharedInput):
            if source.lines is self.inherited.lines:
                return None
            source = source.lines.input
        return stdin

    def inherit(self, stdin: ByteSource | None, session: SessionState) -> None:
        """Start a substitution's frame on the input it inherits. What
        ``exec <`` opened is its session's own, programs' included.

        Args:
            stdin (ByteSource | None): what the shell expanding it reads.
            session (SessionState): the substitution's session.
        """
        if isinstance(stdin, SharedInput) and stdin is not session.exec_stdin:
            self.inherited = stdin
