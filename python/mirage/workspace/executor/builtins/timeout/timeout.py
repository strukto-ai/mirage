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
import contextlib
import logging
import math
import re
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from typing import Any

from mirage.commands.builtin.utils.constants import INT_MAX, STRTOD
from mirage.commands.builtin.utils.strtod import strtod_double
from mirage.commands.builtin.utils.strtol import bounded_decimal
from mirage.commands.quote import quote_text
from mirage.commands.spec.help import render_help
from mirage.commands.spec.shell import SHELL_SPECS, parse_shell_options
from mirage.commands.spec.standard import version_line
from mirage.commands.spec.synopsis import SYNOPSES
from mirage.commands.spec.usage import (
    ambiguous_option_error,
    missing_value_error,
    unexpected_value_error,
    unknown_option_error,
    usage_hint,
)
from mirage.concurrency.limiter import owned_task
from mirage.context import (
    current_caller,
    reset_caller,
    set_current_evaluation,
    set_program_invocation,
)
from mirage.context.constants import ENOENT_REASON
from mirage.execution.job.constants import STOP_WAIT_SECONDS
from mirage.execution.process.config import (
    DEFAULT_PROCESS_PERMISSIONS,
)
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.table import ProcessTable
from mirage.execution.process.types import ProcessState
from mirage.io import IOResult
from mirage.io.stream import OutputStream, ensure_stream, yield_bytes
from mirage.io.types import ByteSource, OutputState, materialize
from mirage.shell.bytes import encode_text
from mirage.shell.console import Channel, JobConsole
from mirage.shell.console.pipe import PipeConsole
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    CONTINUE_SIGNALS,
    NOT_FOUND_STATUS,
    SHELL_IGNORED_SIGNALS,
    SIGCHLD,
    SIGCONT,
    SIGKILL,
    SIGNALS,
    SIGPIPE_STATUS,
    SIGRTMAX,
    SIGRTMIN,
    SIGSTOP,
    STOP_SIGNALS,
    TIMEOUT_STATUS,
)
from mirage.shell.helpers import ends_line, get_text
from mirage.shell.join import shell_join
from mirage.shell.signals import signal_report
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.types import PathSpec
from mirage.view.types import StatPath
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.background import program_text
from mirage.workspace.executor.broken_pipe import broken_pipe
from mirage.workspace.executor.builtins.timeout.constants import (
    FORK_FAILED,
    SELF_KILLING_SIGNALS,
    SIGNAL_ALIASES,
    TIMEOUT_NAMES,
)
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.executor.statement import (
    outside_of,
    redirected_body,
    reported_command,
)
from mirage.workspace.executor.traps import ignored_signals, own_action
from mirage.workspace.lookup.lookup import execs, shell_program
from mirage.workspace.lookup.search import exec_failure, stat_by
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

_UNIT_SECONDS = {"": 1.0, "s": 1.0, "m": 60.0, "h": 3600.0, "d": 86400.0}


def _usage_error(message: str) -> tuple[None, IOResult, ExecutionNode]:
    # GNU timeout reserves 125 for its own failures; 124 means the
    # command was killed at the deadline.
    return _refuse(
        encode_text(f"timeout: {message}\n{usage_hint('timeout')}\n")
    )


def _refuse(
    stderr: bytes, exit_code: int = 125
) -> tuple[None, IOResult, ExecutionNode]:
    return (
        None,
        IOResult(exit_code=exit_code, stderr=stderr),
        ExecutionNode(command="timeout", exit_code=exit_code),
    )


def timeout_failure(name: str) -> str:
    """What leads GNU's report of a command timeout cannot run, before
    the reason.

    Args:
        name (str): the command word.
    """
    return f"timeout: failed to run command '{quote_text(name)}'"


def timeout_missing(name: str) -> str:
    """GNU's report of a command timeout finds nothing to run for.

    Args:
        name (str): the command word.
    """
    return f"{timeout_failure(name)}: No such file or directory\n"


def duration_seconds(raw: str) -> float | None:
    """A timeout DURATION in seconds: a C float plus an optional s/m/h/d.

    GNU timeout 9.7 takes the longest C-locale floating-point number at
    the front of the word, leading whitespace, an exponent, a hex float
    and inf included; at most one suffix letter may follow, and a
    negative or NaN interval is refused.

    Args:
        raw (str): duration operand as typed.
    """
    match = STRTOD.match(raw)
    if match is None:
        return None
    suffix = raw[match.end() :]
    if suffix not in _UNIT_SECONDS:
        return None
    value = strtod_double(match)
    if not value >= 0:
        return None
    return value * _UNIT_SECONDS[suffix]


# The offset after RTMIN or RTMAX: C blanks, then an optional sign, then
# decimal digits and nothing more (`RTMIN 2`, `RTMAX-01`; not `RTMIN+ 2`).
_RT_OFFSET = re.compile(r"[ \t\n\v\f\r]*([+-]?)([0-9]+)")


def _decimal(digits: str) -> int | None:
    if not digits.isascii() or not digits.isdigit():
        return None
    return bounded_decimal(digits, INT_MAX + 1)


def _status_signal(value: int) -> int | None:
    """The signal a bare number names, as GNU timeout 9.7 reads one.

    0 to 64 name themselves; 128 to 192 are a ``$?`` of 128 plus the
    signal, and from 256 on only the low byte counts, which must then be
    0 to 64 (``265`` is KILL, ``384`` nothing).

    Args:
        value (int): the number.
    """
    if value <= SIGRTMAX:
        return value
    if value < 256:
        return value - 128 if 128 <= value <= 128 + SIGRTMAX else None
    low = value % 256
    return low if low <= SIGRTMAX else None


def _realtime(name: str) -> int | None:
    for base, start in (("RTMIN", SIGRTMIN), ("RTMAX", SIGRTMAX)):
        if not name.startswith(base):
            continue
        rest = name[len(base) :]
        if not rest:
            return start
        match = _RT_OFFSET.fullmatch(rest)
        offset = None if match is None else _decimal(match.group(2))
        if match is None or offset is None:
            return None
        value = start - offset if match.group(1) == "-" else start + offset
        return value if SIGRTMIN <= value <= SIGRTMAX else None
    return None


def parse_signal(operand: str) -> int | None:
    """The signal a ``-s`` value names, None if it names none.

    Measured on GNU timeout 9.7: a number (decimal digits only, no sign
    or blank) may carry a shell's 128 or 256 offset, as ``$?`` does; a
    name is read in any case, with or without ``SIG``, and ``SIG`` before
    digits takes only 0 to 64. ``RTMIN+n`` and ``RTMAX-n`` stay inside
    the realtime range.

    Args:
        operand (str): the -s value as typed.
    """
    if not operand.isascii():
        return None
    if operand.isdigit():
        value = _decimal(operand)
        return None if value is None else _status_signal(value)
    name = operand.upper()
    name = name[3:] if name.startswith("SIG") else name
    if name.isdigit():
        value = _decimal(name)
        return value if value is not None and value <= SIGRTMAX else None
    if name in SIGNAL_ALIASES:
        return SIGNAL_ALIASES[name]
    for number, known in SIGNALS.items():
        if known == name:
            return number
    return _realtime(name)


def signal_name(number: int) -> str:
    """A signal's name as ``timeout -v`` prints it, or its number.

    The realtime range is named from RTMIN up to its middle (RTMIN+15 is
    49) and from RTMAX above it (50 is RTMAX-14), as GNU 9.7 and bash do.

    Args:
        number (int): the signal number.
    """
    if number in TIMEOUT_NAMES:
        return TIMEOUT_NAMES[number]
    if number in SIGNALS:
        return SIGNALS[number]
    if not SIGRTMIN <= number <= SIGRTMAX:
        return str(number)
    if number == SIGRTMIN:
        return "RTMIN"
    if number == SIGRTMAX:
        return "RTMAX"
    if number - SIGRTMIN <= (SIGRTMAX - SIGRTMIN) // 2:
        return f"RTMIN+{number - SIGRTMIN}"
    return f"RTMAX-{SIGRTMAX - number}"


async def handle_timeout(
    execute_fn: Callable[..., Any],
    args: list[str],
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    registry: MountRegistry | None = None,
    processes: ProcessTable | None = None,
    links: NamespaceReader | None = None,
    stat_path: StatPath | None = None,
    sink: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run `timeout [OPTION] DURATION COMMAND [ARG...]` (GNU timeout).

    The inner line is built with shell_join so already-expanded words
    survive re-parsing as one token each (GNU timeout execs the command
    without a shell). The command reads timeout's stdin and runs as a
    process of its own, a child of the caller's, so the jobs it starts
    are its children. At the deadline the command gets -s's signal (TERM
    by default), and a process here is a task, so the signal's default
    action decides: one that terminates ends the run, and 124 reports
    it, or the status a shell would show with --preserve-status; one
    that is ignored (0, CHLD, CONT, URG, WINCH) lets the run carry on,
    and -k's KILL ends it later with 137; a stop halts it until that
    KILL. timeout signals its own process group unless --foreground, so
    the jobs the command started get the signal too, and it dies of what
    it cannot ignore (KILL, 32, 33), stops itself on STOP, and never
    wakes after CHLD; each ends as GNU's does. -v says each signal on
    stderr.

    Args:
        execute_fn (Callable): shell evaluator for the inner line.
        args (list[str]): options, duration operand, then the command.
        context (EvaluationContext): the caller's evaluation, which the
            command's process forks.
        stdin (ByteSource | None): what the command reads.
        registry (MountRegistry | None): where the command name is
            looked up; None runs every name.
        processes (ProcessTable | None): the workspace's processes, which
            the command joins; None starts a table of its own.
        links (NamespaceReader | None): the session's links, which a
            path-spelled command word follows to its program.
        stat_path (StatPath | None): dispatcher stat, which searches
            PATH for the command as execvp does; None asks the name.
        sink (JobConsole | None): where the statement writes, which the
            command's stderr goes to in its order with its stdout; None
            settles it on the result.
    """
    session = context.session
    parse = parse_shell_options(SHELL_SPECS["timeout"], args or [])
    signal = 15
    kill_after = 0.0
    for name, value in parse.given:
        if name == "help":
            text = encode_text(
                render_help(
                    "timeout",
                    SHELL_SPECS["timeout"],
                    synopsis=SYNOPSES["timeout"],
                )
            )
            return (
                yield_bytes(text),
                IOResult(),
                ExecutionNode(command="timeout", exit_code=0),
            )
        if name == "version":
            return (
                yield_bytes(version_line("timeout")),
                IOResult(),
                ExecutionNode(command="timeout", exit_code=0),
            )
        if name == "k" and isinstance(value, str):
            after = duration_seconds(value)
            if after is None:
                return _usage_error(
                    f"invalid time interval '{quote_text(value)}'"
                )
            kill_after = after if after < math.inf else 0.0
        if name == "s" and isinstance(value, str):
            number = parse_signal(value)
            if number is None:
                return _usage_error(f"'{quote_text(value)}': invalid signal")
            signal = number
    if parse.invalid is not None:
        stderr, code = (
            ambiguous_option_error("timeout", parse.invalid, parse.candidates)
            if parse.candidates
            else unknown_option_error("timeout", parse.invalid)
        )
        return _refuse(stderr, code)
    if parse.unexpected_value is not None:
        return _refuse(
            *unexpected_value_error("timeout", parse.unexpected_value)
        )
    if parse.needs_value is not None:
        return _refuse(*missing_value_error("timeout", parse.needs_value))
    if len(parse.operands) < 2:
        return _refuse(encode_text(f"{usage_hint('timeout')}\n"))
    raw = parse.operands[0]
    seconds = duration_seconds(raw)
    if seconds is None:
        return _usage_error(f"invalid time interval '{quote_text(raw)}'")

    command = parse.operands[1:]
    failure = (
        None
        if registry is None
        else await exec_failure(
            command[0], session, registry, stat_path, links
        )
        if stat_path is not None
        else None
        if execs(command[0], session, registry)
        else ENOENT_REASON
    )
    if failure == ENOENT_REASON:
        return _refuse(
            encode_text(timeout_missing(command[0])), NOT_FOUND_STATUS
        )
    if failure is not None:
        return _refuse(
            encode_text(f"{timeout_failure(command[0])}: {failure}\n"),
            CANNOT_EXECUTE_STATUS,
        )
    return await _supervise(
        execute_fn,
        shell_join(command),
        context,
        stdin,
        seconds,
        _Supervision(
            signal=signal,
            kill_after=kill_after,
            foreground=parse.flags.get("f") is True,
            preserve=parse.flags.get("p") is True,
            verbose=parse.flags.get("v") is True,
            name=command[0],
        ),
        processes if processes is not None else ProcessTable(),
        shell_program(command[0], session, registry, links),
        broken_pipe(command, session) or (b"", SIGPIPE_STATUS),
        sink,
    )


@dataclass(frozen=True, slots=True)
class _Supervision:
    """How timeout signals the command and reports its exit."""

    signal: int
    kill_after: float
    foreground: bool
    preserve: bool
    verbose: bool
    name: str


async def _supervise(
    execute_fn: Callable[..., Any],
    inner: str,
    context: EvaluationContext,
    stdin: ByteSource | None,
    seconds: float,
    how: _Supervision,
    processes: ProcessTable,
    nested: bool,
    broken: tuple[bytes, int],
    sink: JobConsole | None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Start the inner line under the deadline and hand back its stdout
    as it writes it, as GNU's command writes to timeout's own stdout; the
    status, stderr and node settle once that stream ends, as GNU's
    answer does. Its stderr goes to ``sink`` as it writes it, once the
    stdout it wrote before has been handed on, so the two keep their
    order where they meet (``2>&1``).

    Args:
        execute_fn (Callable): shell evaluator for the inner line.
        inner (str): the joined command line.
        context (EvaluationContext): the caller's evaluation.
        stdin (ByteSource | None): what the command reads.
        seconds (float): the deadline; 0 (or inf) is none.
        how (_Supervision): signal, grace period and reporting options.
        processes (ProcessTable): where the command's process starts.
        nested (bool): the command is a nested shell (``shell_program``).
        broken (tuple[bytes, int]): the stderr and status the command
            ends with when its reader leaves before it does.
        sink (JobConsole | None): where the statement writes; None
            settles the command's stderr on the result.
    """
    foreground = how.foreground
    name = how.name
    session = context.session
    console = PipeConsole(
        errors=sink,
        ordered=sink is not None,
        outside=outside_of(session, sink),
    )
    held: list[IOResult] = []
    ran: list[tuple[bytes | None, IOResult]] = []
    child = child_context(context)
    syntax = session._line_node

    def killed(number: int) -> str:
        return _killed_report(context, syntax, process, number, foreground)

    def own_job() -> ProcessHandle | None:
        return _own_job(processes, process, syntax, session)

    async def run() -> int:
        token = set_current_evaluation(child)
        # timeout execs its command, so a builtin that is also a program
        # answers as the program.
        program = set_program_invocation(child.session, timeout_failure(name))
        try:
            ran.append(
                await _execute_drained(
                    execute_fn, inner, session.session_id, stdin, console, held
                )
            )
        finally:
            reset_caller(program)
            reset_caller(token)
            await child.session.close_inputs()
        return ran[0][1].exit_code

    def forked(process: ProcessHandle) -> None:
        child.session.process_id = process.record.pid
        # timeout execs its command, so a nested shell runs as this
        # process, and answers the signals it gets (`trap ... TERM`).
        child.frame.shell = None if nested else process

    try:
        process = processes.start(
            session_id=session.session_id,
            command=inner,
            cwd=PathSpec.from_str_path(session.cwd),
            parent=session.process_id,
            run=run,
            limit=session.processes.max,
            started=forked,
            ignores=SHELL_IGNORED_SIGNALS | ignored_signals(session),
            program_ignores=ignored_signals(session),
            own_group=not foreground,
            one_command=True,
            traits=current_caller().traits,
        )
    except BlockingIOError:
        return _refuse(FORK_FAILED)

    async def watch() -> Result:
        # The deadline's answer, then the run's stdout ends, whatever the
        # deadline answered.
        try:
            return await _deadline(
                processes,
                process,
                ran,
                console,
                held,
                seconds,
                how,
                killed,
                own_job,
            )
        finally:
            if process.record.state == ProcessState.STOPPING:
                # A second cancel would cut the stop it is making short.
                await asyncio.wait({process.task})
            elif not process.task.done():
                await _cancel(process.task)
            console.end()

    # Started at once: one cancelled before it began would stop nothing.
    watching = owned_task(watch())
    io = IOResult()
    io.output = state = OutputState()
    node = ExecutionNode(command="timeout")

    async def close() -> None:
        # A reader that stops early, or never starts, closes the pipe and
        # lets the run go, which ends as its next write to the closed pipe
        # would end it: 141, or under an ignored PIPE the program's own
        # write error (`broken`), as `run_output` ends a run its reader
        # left. A command that had already ended keeps its own answer:
        # the one it returned (`ran`), or the watch's once a signal ended
        # it (`bash -c 'kill $$'`), given as soon as the watch has read
        # what the command printed. The line ran under the command's
        # prefix assignments, which end as this settles. What it says
        # from here on stays on the console, for the answer to keep or
        # replace.
        console.quiet()
        console.close_reader()
        killed = None if ran else process.ended_by
        if killed is not None:
            await asyncio.wait({watching}, timeout=STOP_WAIT_SECONDS)
        if not watching.done():
            await _cancel(watching)
            if ran:
                _, result = ran[0]
                io.exit_code = node.exit_code = result.exit_code
                io.stderr = result.stderr
            elif killed is not None:
                io.exit_code = node.exit_code = 128 + killed
            else:
                said, status = broken
                io.exit_code = node.exit_code = status
                io.stderr = said or None
        elif watching.cancelled():
            logger.debug("timeout: the run was cancelled")
        elif watching.exception() is not None:
            logger.debug("timeout: the run ended: %s", watching.exception())
        else:
            _, result, _ = watching.result()
            io.exit_code = node.exit_code = result.exit_code
            io.stderr = result.stderr
        state.finish()

    return (
        OutputStream(_streamed(console, watching, io, node), close),
        io,
        node,
    )


async def _streamed(
    console: PipeConsole,
    watch: asyncio.Future[Result],
    io: IOResult,
    node: ExecutionNode,
) -> AsyncIterator[bytes]:
    """The inner line's stdout as it writes it; once it ends, timeout's
    status and stderr settle on `io` and `node`.

    Args:
        console (PipeConsole): where the line writes.
        watch (asyncio.Future[Result]): the deadline's watch over the
            run.
        io (IOResult): timeout's result, settled at the end.
        node (ExecutionNode): timeout's node, settled at the end.
    """
    async for chunk in console.stream():
        yield chunk
    _, result, _ = await watch
    io.exit_code = node.exit_code = result.exit_code
    io.stderr = result.stderr


async def _race_deadline(
    task: asyncio.Task[int],
    seconds: float,
    own_job: Callable[[], ProcessHandle | None],
) -> tuple[bool, ProcessHandle | None]:
    """Wait until the command ends or timeout can act on its alarm."""
    deadline = seconds if 0 < seconds < math.inf else None
    done, _ = await asyncio.wait({task}, timeout=deadline)
    job = own_job()
    if task not in done and job is not None and job.paused:
        # A stopped timeout takes its alarm once it goes on.
        resumed = asyncio.ensure_future(job.resumed())
        either: set[asyncio.Task[Any]] = {task, resumed}
        done, _ = await asyncio.wait(
            either, return_when=asyncio.FIRST_COMPLETED
        )
        resumed.cancel()
    return task in done, job


async def _deadline(
    processes: ProcessTable,
    process: ProcessHandle,
    ran: list[tuple[bytes | None, IOResult]],
    console: JobConsole,
    held: list[IOResult],
    seconds: float,
    how: _Supervision,
    killed: Callable[[int], str],
    own_job: Callable[[], ProcessHandle | None],
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Wait for the run, and at the deadline do what the signal does.

    Args:
        processes (ProcessTable): the table the command runs in.
        process (ProcessHandle): the command's process.
        ran (list[tuple[bytes | None, IOResult]]): its drained output
            and result, once it ended on its own.
        console (JobConsole): what it printed so far.
        held (list[IOResult]): its result, once it existed.
        seconds (float): the deadline; 0 (or inf) is none.
        how (_Supervision): signal, grace period and reporting options.
        killed (Callable[[int], str]): bash's report of timeout dying of
            a signal.
        own_job (Callable[[], ProcessHandle | None]): the job that is
            timeout alone, which a stop of timeout itself holds.
    """
    task = process.task
    signal, kill_after = how.signal, how.kill_after
    foreground, preserve = how.foreground, how.preserve
    finished, job = await _race_deadline(task, seconds, own_job)
    if finished and task.cancelled():
        # A signal from elsewhere ended the command, a nested shell that
        # runs as it included (`bash -c 'kill $$'`).
        return await _ended(console, held, [], 128 + (process.ended_by or 9))
    if finished:
        task.result()
        stdout, io = ran[0]
        return (
            stdout,
            io,
            ExecutionNode(command="timeout", exit_code=io.exit_code),
        )

    said: list[str] = []

    def say(number: int) -> None:
        if how.verbose:
            said.append(
                f"timeout: sending signal {signal_name(number)} to "
                f"command '{quote_text(how.name)}'\n"
            )

    say(signal)
    stops = signal in STOP_SIGNALS and (foreground or signal == SIGSTOP)
    ignored = signal in process.ignores
    # A foreground command Mirage runs itself stops at a terminal stop as
    # at STOP; an asynchronous one ignores those.
    sent = SIGSTOP if stops and not process.record.is_program else signal
    await _signal(processes, process, sent, foreground)
    loop = asyncio.get_running_loop()
    grace: float | None = kill_after or None
    if not foreground and signal == SIGSTOP and job is None:
        await loop.create_future()
    if not foreground and signal == SIGSTOP and job is not None:
        # timeout stopped itself: a job goes on at CONT, what it stopped
        # with it too, and -k's KILL comes no sooner, when it is due.
        sent_at = loop.time()
        processes.pause(job)
        await job.resumed()
        await _signal(processes, process, SIGCONT, foreground)
        if grace is not None:
            grace = max(grace - (loop.time() - sent_at), 0)
    elif not foreground and signal == SIGCHLD:
        # timeout never wakes: only -k's KILL ends the wait.
        if kill_after == 0:
            await loop.create_future()
        await asyncio.sleep(kill_after)
        if not task.done():
            await _signal(processes, process, SIGKILL, foreground)
        say(SIGKILL)
        said.append(killed(SIGKILL))
        return await _ended(console, held, said, 137)
    done, _ = await asyncio.wait({task}, timeout=grace)
    if task not in done:
        await _signal(processes, process, SIGKILL, foreground)
        say(SIGKILL)
        said.append(killed(SIGKILL))
        return await _ended(console, held, said, 137)
    carried = signal in CONTINUE_SIGNALS or signal in STOP_SIGNALS or ignored
    if (
        not carried
        and signal in SELF_KILLING_SIGNALS
        and (not foreground or signal == SIGKILL)
    ):
        said.append(killed(signal))
        return await _ended(console, held, said, 128 + signal)
    if not task.cancelled():
        # A native program the command is may still have died of a signal
        # (``program_signaled``), whose KILL stands as one Mirage sent.
        ended = process.ended_by
        code = (
            task.result()
            if preserve
            else TIMEOUT_STATUS
            if ended is None
            else _signalled_status(ended, preserve)
        )
        return await _ended(console, held, said, code, finished=True)
    return await _ended(
        console, held, said, _signalled_status(process.ended_by, preserve)
    )


def _signalled_status(ended: int | None, preserve: bool) -> int:
    """timeout's status once a signal ended the command after the
    deadline: 128 plus KILL whatever --preserve-status says, as GNU's
    is, 128 plus the signal that ended it under --preserve-status, and
    124 otherwise.

    Args:
        ended (int | None): the signal that ended the command; None
            for a stop that named none, KILL's.
        preserve (bool): --preserve-status.
    """
    signal = ended or SIGKILL
    return 128 + signal if preserve or signal == SIGKILL else TIMEOUT_STATUS


def _killed_report(
    context: EvaluationContext,
    node: TSNodeLike | None,
    process: ProcessHandle,
    number: int,
    foreground: bool,
) -> str:
    """bash's report of timeout dying of the signal it sent its own
    group, which --foreground does not. None where the shell would not
    tell it here: in a substitution, under the command's own redirect,
    or for a line's last command, which bash runs in its own place.

    Args:
        context (EvaluationContext): the caller's evaluation.
        node (TSNodeLike | None): the timeout command.
        process (ProcessHandle): the command's process.
        number (int): the signal.
        foreground (bool): --foreground.
    """
    if (
        foreground
        or node is None
        or context.frame.substitution
        or redirected_body(node)
        or ends_line(node)
    ):
        return ""
    row = (process.record.pid, 128 + number, number, reported_command(node))
    trapped = own_action(context.session, number)
    return signal_report(shell_voice(), [row], True, trapped)


def _own_job(
    processes: ProcessTable,
    process: ProcessHandle,
    syntax: TSNodeLike | None,
    session: SessionState,
) -> ProcessHandle | None:
    # A job that is timeout alone is the process timeout is, which shows
    # the statement as its job started it (``program_text``).
    record = process.record
    job = (
        None
        if record.parent is None
        else processes.target(
            record.parent, record.session_id, DEFAULT_PROCESS_PERMISSIONS
        )
    )
    if job is None or not job.background or syntax is None:
        return None
    above = syntax.parent
    whole = (
        above
        if above is not None and above.type == NT.REDIRECTED_STATEMENT
        else syntax
    )
    shown = program_text(whole, session) or get_text(whole)
    return job if job.record.command == shown else None


async def _signal(
    processes: ProcessTable,
    process: ProcessHandle,
    signal: int,
    foreground: bool,
) -> None:
    # What `kill` does to the command, or to its process group unless
    # --foreground, so what the command started gets it too. That group
    # then gets CONT, so one that was stopped takes the signal.
    if foreground:
        await processes.signal(process, signal, group=True)
        return
    group = process.record.group
    await processes.signal_group(group, signal)
    if signal not in (SIGKILL, SIGCONT, SIGSTOP):
        await processes.signal_group(group, SIGCONT)


async def _cancel(task: asyncio.Future[Any]) -> None:
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task


async def _ended(
    console: JobConsole,
    held: list[IOResult],
    said: list[str],
    exit_code: int,
    finished: bool = False,
) -> tuple[bytes | None, IOResult, ExecutionNode]:
    """What a run the deadline reached leaves behind.

    What the command printed before it ended is its output, as GNU
    leaves it on the terminal; only the run past that is lost. That goes
    for stderr too: a `tail -F missing` has already said it cannot open
    the file by the time the deadline kills it. timeout's own -v lines
    follow it.

    Args:
        console (JobConsole): what the command printed.
        held (list[IOResult]): the inner result, once it existed.
        said (list[str]): timeout's own -v lines.
        exit_code (int): timeout's exit status.
        finished (bool): whether the run ended on its own, so its result
            holds its whole stderr, what it wrote into the console too.
    """
    stderr = held[0].stderr if held else None
    if finished:
        head = await materialize(stderr)
    else:
        head = await console.snapshot(Channel.STDERR) + (
            stderr if isinstance(stderr, bytes) else b""
        )
    tail = encode_text("".join(said))
    out = await console.snapshot(Channel.STDOUT) or None
    return (
        out,
        IOResult(exit_code=exit_code, stderr=head + tail or None),
        ExecutionNode(command="timeout", exit_code=exit_code),
    )


async def _execute_drained(
    execute_fn: Callable[..., Any],
    inner: str,
    session_id: str,
    stdin: ByteSource | None,
    console: JobConsole,
    held: list[IOResult],
) -> tuple[bytes | None, IOResult]:
    """Run the inner line and drain its output under the same deadline.

    The line writes into ``console`` as it runs, a program as it prints
    and a list statement by statement, so a run the deadline cuts short
    keeps what it had printed, as GNU's leaves it on the terminal. A
    lazy stdout it still returns drains inside the deadline too. The
    inner result lands in ``held`` as soon as it exists.

    Args:
        execute_fn (Callable): shell evaluator for the inner line.
        inner (str): the joined command line.
        session_id (str): session to run in.
        stdin (ByteSource | None): what the command reads.
        console (JobConsole): where the line writes as it runs.
        held (list[IOResult]): one-slot box the inner result lands in.
    """
    extra = {"stdin": stdin} if stdin is not None else {}
    io = await execute_fn(inner, session_id=session_id, sink=console, **extra)
    held.append(io)
    if io.stdout is not None:
        async for chunk in ensure_stream(io.stdout):
            await console.emit(Channel.STDOUT, chunk)
    io.stderr = (
        await console.snapshot(Channel.STDERR)
        + (await io.materialize_stderr())
        or None
    )
    out = await console.snapshot(Channel.STDOUT)
    return out if out or io.stdout is not None else None, io


async def timeout_builtin(call: BuiltinCall) -> Result:
    """The ``timeout`` arm.

    Args:
        call (BuiltinCall): the invocation.
    """
    return await handle_timeout(
        call.execute_fn,
        list(call.argv.args),
        call.context,
        call.stdin,
        call.registry,
        call.job_table.processes if call.job_table is not None else None,
        call.namespace.session_links(call.context.session),
        stat_by(call.dispatch),
        call.sink,
    )
