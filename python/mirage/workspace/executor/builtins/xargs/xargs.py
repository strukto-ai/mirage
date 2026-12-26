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
import logging
import re
import struct
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
)
from dataclasses import dataclass, field
from typing import Any, Literal

from mirage.commands.builtin.general.interpreter import Relay
from mirage.commands.errors import UsageError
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
from mirage.context import (
    reset_caller,
    set_program_invocation,
)
from mirage.context.session_context import ENOENT_REASON
from mirage.errors.constants import FS_ERRORS, READ_FAILURES
from mirage.errors.fs import enoent, fs_strerror, is_unopened
from mirage.execution.process.table import ProcessTable
from mirage.io import IOResult
from mirage.io.cooperative import chunks
from mirage.io.errors import PipeClosed
from mirage.io.pipe import BytePipe
from mirage.io.stream import OutputStream, SharedStdin, yield_bytes
from mirage.io.types import (
    ByteSource,
    ClosedPipe,
    DeviceInput,
    OutputState,
)
from mirage.io.yield_budget import run_first
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import open_stream
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_view, decode_text, encode_text
from mirage.shell.console.job_console import JobConsole
from mirage.shell.console.pipe import PipeConsole
from mirage.shell.console.types import Channel, OwnedStream
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    NOT_FOUND_STATUS,
    SIGPIPE,
    SIGPIPE_STATUS,
)
from mirage.shell.join import shell_join
from mirage.shell.variable import ShellVar, VarAttr
from mirage.types import FileStat, JsonValue, PathSpec
from mirage.utils.quote import shell_quote
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.background import pump
from mirage.workspace.executor.broken_pipe import broken_pipe
from mirage.workspace.executor.builtins.constants import (
    EXEC_BYTES,
    STANDARD_WIDTH,
    UNUSED_BYTES,
)
from mirage.workspace.executor.builtins.script.script import read_script_bytes
from mirage.workspace.executor.builtins.shared import (
    abs_path,
    environment_bytes,
)
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.executor.fork import fork_command
from mirage.workspace.executor.statement import outside_of
from mirage.workspace.executor.traps import ignored_signals
from mirage.workspace.lookup.lookup import execs, shell_program
from mirage.workspace.lookup.search import exec_failure, executable, stat_by
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

# The smallest argument space POSIX allows, which --show-limits reports;
# -P takes at most a C int.
_POSIX_FLOOR = 4096
_MOST_JOBS = 2147483647

_INTEGER = re.compile(r"[ \t\n\v\f\r]*[+-]?[0-9]+")
_LETTER_ESCAPES = {
    0x61: 0x07,
    0x62: 0x08,
    0x66: 0x0C,
    0x6E: 0x0A,
    0x72: 0x0D,
    0x74: 0x09,
    0x76: 0x0B,
    0x5C: 0x5C,
}
_HEX_DIGITS = b"0123456789abcdefABCDEF"
_OCTAL_DIGITS = b"01234567"

_FLAG_MORE = 0x01
_FLAG_DONE = 0x02
_TAG_BATCH = 0x01
_TAG_WARNING = 0x02
_TAG_FAILURE = 0x03
_MAX_COUNT = (1 << 53) - 1
_EMPTY_CHUNK = b""

_NO_TTY = (
    "xargs: failed to open /dev/tty for reading: No such device or address\n"
)
_CANNOT_FORK = "xargs: cannot fork: Resource temporarily unavailable\n"
_SIGNALED_STATUS = 125
_CROWDED = "xargs: environment is too large for exec\n"
_Grouping = Literal["template", "lines", "group"]
# What a previous -I, -L or -n is called when a later one cancels it.
_CANCELLED: dict[_Grouping, str] = {
    "template": "--replace",
    "lines": "--max-lines",
    "group": "--max-args",
}


def _refusal(stderr: str | bytes, code: int = 1) -> Result:
    data = encode_text(stderr) if isinstance(stderr, str) else stderr
    return (
        None,
        IOResult(stderr=data, exit_code=code),
        ExecutionNode(command="xargs", exit_code=code),
    )


def _answer(option: str, notes: str) -> Result:
    # --help and --version answer where they stand, after the warnings of
    # the options before them.
    if option == "help":
        text = encode_text(
            render_help(
                "xargs", SHELL_SPECS["xargs"], synopsis=SYNOPSES["xargs"]
            )
        )
    else:
        text = version_line("xargs")
    return (
        yield_bytes(text),
        IOResult(stderr=encode_text(notes) or None),
        ExecutionNode(command="xargs", exit_code=0),
    )


def _conflict(option: str, previous: str) -> str:
    return (
        f"xargs: warning: options {previous} and {option} are mutually "
        f"exclusive, ignoring previous {previous} value\n"
    )


def _whole_number(
    raw: str, letter: str, floor: int, ceiling: int | None = None
) -> int:
    """Read a count option as GNU does: blanks may lead, nothing may trail.

    Args:
        raw (str): the option's value.
        letter (str): the option letter the diagnostics name.
        floor (int): the smallest value taken.
        ceiling (int | None): the largest value taken; None has no bound,
            so GNU 4.10 runs ``-n 99999999999999999999``.
    """
    hint = usage_hint("xargs")
    if not _INTEGER.fullmatch(raw):
        raise UsageError(
            f'xargs: invalid number "{raw}" for -{letter} option\n{hint}\n', 1
        )
    value = int(raw)
    if value < floor:
        raise UsageError(
            f"xargs: value {raw} for -{letter} option should be "
            f">= {floor}\n{hint}\n",
            1,
        )
    if ceiling is not None and value > ceiling:
        raise UsageError(
            f"xargs: value {raw} for -{letter} option should be "
            f"<= {ceiling}\n{hint}\n",
            1,
        )
    return value


def _separator(spec: str) -> int:
    """The byte -d names: one character, or a backslash escape.

    A letter escape ignores what follows it (GNU 4.10 takes ``\\nX`` as
    newline); a numeric one (``\\x41``, ``\\101``) reads every digit of
    its base, so ``\\x411`` is out of range and ``\\x41z`` has a tail.

    Args:
        spec (str): the option's value.
    """
    raw = encode_text(spec)
    if len(raw) == 1:
        return raw[0]
    if not raw.startswith(b"\\"):
        raise UsageError(
            f"xargs: Invalid input delimiter specification {spec}: the "
            "delimiter must be either a single character or an escape "
            "sequence starting with \\.\n",
            1,
        )
    lead = raw[1]
    if lead in _LETTER_ESCAPES:
        return _LETTER_ESCAPES[lead]
    if lead == 0x78:
        digits, body, top = _HEX_DIGITS, raw[2:], ("ff", 16)
    elif 0x30 <= lead <= 0x39:
        digits, body, top = _OCTAL_DIGITS, raw[1:], ("377", 8)
    else:
        raise UsageError(
            f"xargs: Invalid escape sequence {spec} in input delimiter "
            "specification.\n",
            1,
        )
    width = 0
    while width < len(body) and body[width] in digits:
        width += 1
    value = int(body[:width], top[1]) if width else 0
    if value > 0xFF:
        raise UsageError(
            f"xargs: Invalid escape sequence {spec} in input delimiter "
            f"specification; character values must not exceed {top[0]}.\n",
            1,
        )
    if width < len(body):
        raise UsageError(
            f"xargs: Invalid escape sequence {spec} in input delimiter "
            "specification; trailing characters "
            f"{decode_text(body[width:])} not recognised.\n",
            1,
        )
    return value


def _limits_report(environment: int, room: int, width: int) -> str:
    return (
        f"Your environment variables take up {environment} bytes\n"
        "POSIX upper limit on argument length (this system): "
        f"{room}\n"
        "POSIX smallest allowable upper limit on argument length "
        f"(all systems): {_POSIX_FLOOR}\n"
        "Maximum length of command we could actually use: "
        f"{room - environment}\n"
        f"Size of command buffer we are actually using: {width}\n"
        "Maximum parallelism (--max-procs must be no greater): "
        f"{_MOST_JOBS}\n"
    )


def _tty_abort(name: bytes) -> str:
    # GNU 4.10 without a terminal: the child cannot reopen /dev/tty and
    # dies of SIGABRT, which xargs reports as 125.
    return (
        "xargs: '/dev/tty': No such device or address\n"
        "xargs: xargs.c:1648: wait_for_proc_all: Assertion "
        "`getpid () == parent' failed.\n"
        f"xargs: {decode_text(name)}: terminated by signal 6\n"
    )


@dataclass
class _Plan:
    """What the options asked for, in the order they were given.

    -I (``template``), -L/-l (``lines``) and -n (``group``) exclude one
    another: the last one given holds, with a warning for the one it
    cancels, except that ``-n 1`` after -I is ignored silently.

    Args:
        room (int): what -s may reach once the environment is counted.
        crowded (bool): the environment alone leaves no room.
    """

    room: int
    crowded: bool
    notes: str = ""
    width: int = 0
    separator: int | None = None
    end_word: str | None = None
    template: str | None = None
    lines: int = 0
    group: int = 0
    jobs: int = 1
    source: str = "-"
    slot_var: str | None = None
    flags: set[str] = field(default_factory=set)

    def active(self) -> _Grouping | None:
        if self.template is not None:
            return "template"
        if self.lines:
            return "lines"
        return "group" if self.group else None

    def warn_over(self, option: str, *kinds: _Grouping) -> None:
        held = self.active()
        if held is not None and held in kinds:
            self.notes += _conflict(option, _CANCELLED[held])

    def take(self, name: str, value: str | None) -> None:
        if name == "0":
            self.separator = 0
        elif name == "d" and value is not None:
            self.separator = _separator(value)
        elif name in ("E", "e"):
            self.end_word = value or None
        elif name in ("t", "p", "x", "o", "r", "show-limits"):
            self.flags.add(name)
        elif name == "a" and value is not None:
            self.source = value
        elif name == "process-slot-var" and value is not None:
            self.take_slot_var(value)
        elif name == "s" and value is not None:
            self.take_width(value)
        elif name in ("I", "i"):
            self.warn_over("--replace/-I/-i", "group", "lines")
            self.template = "{}" if value is None else value
            self.lines = self.group = 0
        elif name in ("L", "l"):
            count = _whole_number("1" if value is None else value, name, 1)
            label = "-L" if name == "L" else "--max-lines/-l"
            self.warn_over(label, "group", "template")
            self.template, self.lines, self.group = None, count, 0
        elif name == "n" and value is not None:
            self.take_group(_whole_number(value, "n", 1))
        elif name == "P" and value is not None:
            self.jobs = _whole_number(value, "P", 0, _MOST_JOBS)

    def take_group(self, count: int) -> None:
        held = self.active()
        if held == "template" and count == 1:
            # GNU reads `-I {} -n1` as plain -I.
            return
        self.warn_over("--max-args/-n", "lines", "template")
        self.template, self.lines, self.group = None, 0, count

    def take_width(self, value: str) -> None:
        if self.crowded:
            raise UsageError(_CROWDED, 1)
        if not _INTEGER.fullmatch(value):
            raise UsageError(
                f'xargs: invalid number "{value}" for -s option\n'
                f"{usage_hint('xargs')}\n",
                1,
            )
        width = int(value)
        if width < 1:
            self.notes += (
                f"xargs: value {value} for -s option should be >= 1\n"
            )
            width = 1
        elif width > self.room:
            self.notes += (
                f"xargs: value {value} for -s option should be "
                f"<= {self.room}\n"
            )
            width = self.room
        self.width = width

    def take_slot_var(self, value: str) -> None:
        if "=" in value:
            raise UsageError(
                "xargs: option --process-slot-var may not be set to a value "
                "which includes `='\n",
                1,
            )
        if not value:
            raise UsageError(
                "xargs: failed to unset environment variable : Invalid "
                "argument\n",
                1,
            )
        self.slot_var = value


def _stream_config(
    plan: _Plan, base: list[bytes], room: int
) -> dict[str, JsonValue]:
    """Normalize host options into the ``mirage-rs`` ``xargs`` stream config.

    Args:
        plan (_Plan): parsed xargs options.
        base (list[bytes]): command name and initial arguments as raw bytes.
        room (int): POSIX argument space left after the environment.
    """
    return {
        "base": [byte_view(word) for word in base],
        "width": plan.width,
        "group": min(plan.group, _MAX_COUNT),
        "lines": min(plan.lines, _MAX_COUNT),
        "strict": "x" in plan.flags,
        "no_run_if_empty": "r" in plan.flags,
        # GNU 4.10 tries at most room / 8 - 2 words in one line (with
        # -s 2095097 and 300000 empty -0 items it tries 261885, then
        # halves what exec refuses; that retry is not modelled).
        "most_words": max(0, room // 8 - 2),
        "template": (
            byte_view(plan.template) if plan.template is not None else None
        ),
        "separator": plan.separator,
        "end_word": (
            byte_view(plan.end_word)
            if plan.separator is None and plan.end_word is not None
            else None
        ),
    }


def _decode_frame(
    raw: bytes, prefix: list[bytes]
) -> tuple[int, list[str | list[bytes] | tuple[str, int]]]:
    """Decode one binary frame emitted by the ``mirage-rs`` ``xargs`` stream.

    Args:
        raw (bytes): frame returned by ``feed`` or ``finish``.
        prefix (list[bytes]): initial argv prefix prepended to each batch.
    """
    if not raw:
        return 0, []
    flags = raw[0]
    at = 1
    size = len(raw)
    events: list[str | list[bytes] | tuple[str, int]] = []
    while at < size:
        tag = raw[at]
        at += 1
        if tag == _TAG_BATCH:
            (argc,) = struct.unpack_from("<I", raw, at)
            at += 4
            words = list(prefix)
            for _ in range(argc):
                (length,) = struct.unpack_from("<I", raw, at)
                at += 4
                words.append(raw[at : at + length])
                at += length
            events.append(words)
        elif tag == _TAG_WARNING:
            (length,) = struct.unpack_from("<I", raw, at)
            at += 4
            events.append(raw[at : at + length].decode())
            at += length
        elif tag == _TAG_FAILURE:
            status = raw[at]
            at += 1
            (length,) = struct.unpack_from("<I", raw, at)
            at += 4
            events.append((raw[at : at + length].decode(), status))
            at += length
        else:
            raise RuntimeError(f"xargs: unexpected stream tag {tag}")
    return flags, events


def _prompt_failure(plan: _Plan, line: list[bytes]) -> tuple[str, int] | None:
    """Host-side refusal for -p and -o, which need a controlling terminal.

    Args:
        plan (_Plan): parsed xargs options.
        line (list[bytes]): ready argv line about to run.
    """
    if "p" in plan.flags:
        # GNU shows the line it would prompt for, then cannot read the answer.
        return _trace(line)[:-1] + _NO_TTY, 1
    if "o" in plan.flags:
        shown = _trace(line) if "t" in plan.flags else ""
        return shown + _tty_abort(line[0]), _SIGNALED_STATUS
    return None


def _trace(line: list[bytes]) -> str:
    return " ".join(shell_quote(decode_text(word)) for word in line) + "\n"


def xargs_missing(name: str) -> str:
    """GNU's report of a command xargs finds nothing to run for.

    Args:
        name (str): the command word.
    """
    return f"xargs: {name}: No such file or directory\n"


def _not_run(name: str, status: int, said: bytes) -> bool:
    """Whether a command came back as one xargs could not run at all: a
    machine reports a program it has no file for in the words xargs
    handed the run for that command (``xargs: NAME: No such file or
    directory``) and 127, which stops xargs with GNU's 127 as an exec
    failure does. A program that ran and exited 127 counts as a failed
    command, a nested xargs reporting its own command included.

    Args:
        name (str): the command word xargs ran.
        status (int): the command's status.
        said (bytes): what it wrote on stderr.
    """
    return status == NOT_FOUND_STATUS and said == encode_text(
        xargs_missing(name)
    )


async def _unrunnable(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    dispatch: DispatchFn | None,
    links: NamespaceReader | None,
) -> tuple[str, int] | None:
    """What xargs says, and the status it stops with, when it cannot
    exec its command: 127 for nothing to run, 126 for a path the loader
    does not run (a directory, a pipe, a file without an execute bit),
    a file PATH finds without one, or a path exec refuses
    (``./file/child`` is not a directory), as GNU's exec answers; None
    when the command runs.

    Args:
        name (str): the command word.
        session (SessionState): the session it would run in.
        registry (MountRegistry): mount registry (command registration).
        dispatch (DispatchFn | None): stats a path the word names, and
            each file PATH holds for a name.
        links (NamespaceReader | None): the session's links, which PATH's
            entries are followed through.
    """
    if "/" not in name or dispatch is None:
        failure = (
            await exec_failure(
                name, session, registry, stat_by(dispatch), links
            )
            if dispatch is not None
            else (None if execs(name, session, registry) else ENOENT_REASON)
        )
        if failure is None:
            return None
        if failure != ENOENT_REASON:
            return f"xargs: {name}: {failure}\n", CANNOT_EXECUTE_STATUS
        return xargs_missing(name), NOT_FOUND_STATUS
    spec = PathSpec.from_str_path(abs_path(name, session.cwd))
    try:
        row, _ = await dispatch("stat", spec)
    except FileNotFoundError:
        return xargs_missing(name), NOT_FOUND_STATUS
    except FS_ERRORS as exc:
        said = fs_strerror(exc)
        if said is None:
            raise
        return f"xargs: {name}: {said}\n", CANNOT_EXECUTE_STATUS
    if isinstance(row, FileStat) and not executable(row):
        return f"xargs: {name}: Permission denied\n", CANNOT_EXECUTE_STATUS
    return None


class _ChildConsole(JobConsole):
    """A command's stdout and stderr, which are xargs's own, as a forked
    child's are: what it writes goes out among what the other commands
    write, in the order they write it. The start of its stderr is kept,
    as much as ``_not_run`` reads, and ``refused`` marks a write to its
    stderr that a closed pipe refused.

    Args:
        out (PipeConsole): xargs's own stdout, which takes stderr in its
            order with it.
        room (int): how many bytes of the stderr to keep.
    """

    def __init__(self, out: PipeConsole, room: int) -> None:
        super().__init__()
        self._out = out
        self._room = room
        self.said = b""
        self.refused = False

    async def emit(self, channel: Channel, data: bytes) -> None:
        if channel != Channel.STDOUT and len(self.said) < self._room:
            self.said += data[: self._room - len(self.said)]
        try:
            await self._out.emit(channel, data)
        except PipeClosed:
            self.refused = self.refused or channel != Channel.STDOUT
            raise

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        await self._out.emit_to(stream, data)

    def pipe_for(self, channel: Channel) -> BytePipe | None:
        return self._out.pipe_for(channel)

    @property
    def closed_reader(self) -> bool:
        return self._out.closed_reader


async def _drain_child(
    child: Awaitable[IOResult],
    console: _ChildConsole,
    words: list[str],
    session: SessionState,
) -> tuple[int, bool]:
    """Run one command into xargs's own stdout; one cut short before
    answering died of SIGPIPE.

    A command whose write meets the pipe after xargs's reader left dies
    of SIGPIPE, as GNU's child does; where the shell ignores SIGPIPE
    (``trap '' PIPE``) its write fails instead, and it says so and ends
    as that program does (``broken_pipe``). A program that dies of it as
    the command's own process says so on that process
    (``fork_command``); a status of 141 is no more than a status. A write
    to its stderr that a closed pipe refuses (`2> >(...)` whose reader
    left) kills it the same way, where the shell does not ignore
    SIGPIPE: one it made as it ran ended it with 141, and one it handed
    back with its result would have; what it wrote to stdout still goes
    on.

    Args:
        child (Awaitable[IOResult]): the command's evaluation.
        console (_ChildConsole): where the command writes.
        words (list[str]): the command's words, argv[0] first.
        session (SessionState): the session xargs runs in.

    Returns:
        tuple[int, bool]: the command's status, and whether it died of
        SIGPIPE.
    """
    io: IOResult | None = None
    broke = False
    handed_back = False
    try:
        io = await child
        try:
            await pump(console, Channel.STDERR, io.stderr)
        except PipeClosed:
            handed_back = True
        await pump(console, Channel.STDOUT, io.stdout)
    except PipeClosed:
        broke = True
    status = SIGPIPE_STATUS if io is None else io.exit_code
    if (
        console.refused
        and (handed_back or status == SIGPIPE_STATUS)
        and SIGPIPE not in ignored_signals(session)
    ):
        return SIGPIPE_STATUS, True
    if not (broke and console.closed_reader):
        return status, False
    broken = broken_pipe(words, session)
    if broken is not None:
        said, status = broken
        try:
            await console.emit(Channel.STDERR, said)
        except PipeClosed:
            # Its stderr is the closed pipe too (`2>&1`): that write
            # fails as well, and the program ends as it would.
            logger.debug("xargs: %s's stderr refused %r", words[0], said)
        return status, False
    return SIGPIPE_STATUS, True


async def _run_lines(
    execute_fn: Callable[..., Any],
    events: AsyncGenerator[str | list[bytes], None],
    context: EvaluationContext,
    procs: int,
    out: PipeConsole,
    *,
    trace: bool = False,
    slot_var: str | None = None,
    registry: MountRegistry | None = None,
    dispatch: DispatchFn | None = None,
    links: NamespaceReader | None = None,
    stdin: ByteSource | None = None,
    processes: ProcessTable | None = None,
) -> tuple[int | None, bool]:
    """Run the builder's command lines as they arrive, at most ``procs``
    at a time, as GNU's xargs runs them.

    Each command writes to xargs's own stdout and stderr (``out``), as a
    forked child does, so what the commands write goes out in the order
    they write it, and xargs's own lines go out among it as it says them:
    a message from the reader as the input is read, which goes on while a
    command runs, and a trace just before its command starts. Each
    command is tried before the next is taken in: one nobody provides
    stops xargs with GNU's 127, and one the loader refuses with 126,
    before it runs. A command that ended is seen, as GNU reaps it, while
    xargs waits for a free slot, after it traced the next command and
    before it tries it, and once the input is done: one that exited 255
    stops xargs with 124 and one a signal ended with 125, each after
    GNU's diagnostic. The commands already running finish, each said if
    it too exits 255 or dies of a signal: a signal's 125 outranks 255's
    124, which outranks a command xargs could not run. Each command is a
    process xargs forks, a child of xargs's own, which its program then
    is (a nested shell's ``$$``), on a fork of the session, so one cannot
    see another's variables; its slot is free once xargs has seen it end.
    A command starts once the reader has taken what the ones before it
    wrote, so one started after the reader left writes into the closed
    pipe, and once those still running have had their turn, so commands
    that end at once end in the order they started.

    Args:
        execute_fn (Callable): shell evaluator for each line.
        events (AsyncGenerator[str | list[bytes], None]): messages and
            command lines, read one command line ahead.
        context (EvaluationContext): the session the lines run in.
        procs (int): the -P count; 0 runs every line at once.
        out (PipeConsole): xargs's own stdout, which takes its stderr in
            order with it.
        trace (bool): -t, print each command line before it runs.
        slot_var (str | None): --process-slot-var, the variable that
            carries each command's slot number.
        registry (MountRegistry | None): where a command name is looked
            up; None runs every name.
        dispatch (DispatchFn | None): stats a command named by a path.
        links (NamespaceReader | None): the session's links, which PATH's
            entries and a path-spelled command word are followed through.
        stdin (ByteSource | None): input shared by all commands (-a);
            without it each reads /dev/null, as GNU's does.
        processes (ProcessTable | None): the workspace's processes, which
            each command joins; None starts a table of its own.

    Returns:
        tuple[int | None, bool]: the status xargs stopped with, None when
        it ran to the end, and whether a command failed.
    """
    session = context.session
    table = processes if processes is not None else ProcessTable()
    feed = SharedStdin(stdin) if stdin is not None else DeviceInput()
    stop: int | None = None
    failed = False
    taken: set[int] = set()
    running: dict[
        asyncio.Task[tuple[int, int | None]], tuple[str, int, _ChildConsole]
    ] = {}
    ended: list[asyncio.Task[tuple[int, int | None]]] = []
    settled = asyncio.Event()
    # Done once a command raises, so what it raised goes on at once, even
    # while xargs waits for input.
    crashed: asyncio.Future[None] = asyncio.get_running_loop().create_future()

    async def say(text: str) -> None:
        # A write a closed pipe refuses kills xargs with SIGPIPE, as it
        # kills GNU's; where its shell ignores the signal the write fails
        # and xargs goes on.
        try:
            await out.emit(Channel.STDERR, encode_text(text))
        except PipeClosed:
            if SIGPIPE not in ignored_signals(session):
                raise
            logger.debug("xargs: its stderr refused %r", text)

    async def run(
        words: list[str], slot: int, console: _ChildConsole
    ) -> tuple[int, int | None]:
        # The command's status and the signal that ended it, None for one
        # that exited.
        nonlocal stop
        line = shell_join(words)
        extra = {
            "session_id": session.session_id,
            "stdin": feed,
            "sink": console,
        }
        # xargs execs its command, so a builtin that is also a program
        # answers as the program, and one it cannot run is reported in
        # xargs's words.
        failure = f"xargs: {words[0]}"
        broke = False

        async def command(evaluation: EvaluationContext) -> int:
            nonlocal broke
            child = evaluation.session
            if slot_var is not None:
                child.vars[slot_var] = ShellVar(
                    str(slot), frozenset({VarAttr.EXPORT})
                )
            marked = set_program_invocation(child, failure)
            try:
                status, broke = await _drain_child(
                    execute_fn(line, **extra), console, words, child
                )
            finally:
                reset_caller(marked)
            return status

        try:
            status, signaled = await fork_command(
                context,
                table,
                line,
                command,
                in_place=shell_program(words[0], session, registry, links),
            )
        except BlockingIOError:
            await say(_CANNOT_FORK)
            if stop is None:
                stop = 1
            return 1, None
        if signaled is None and broke:
            return status, SIGPIPE
        return status, signaled

    def done(task: asyncio.Task[tuple[int, int | None]]) -> None:
        ended.append(task)
        settled.set()
        if (
            not task.cancelled()
            and task.exception() is not None
            and not crashed.done()
        ):
            crashed.set_result(None)

    async def reap() -> None:
        # Each command that ended since xargs last looked, in the order
        # they ended.
        nonlocal stop, failed
        while ended:
            task = ended.pop(0)
            name, slot, console = running.pop(task)
            taken.discard(slot)
            status, signaled = task.result()
            failed = failed or status != 0
            if stop is None and _not_run(name, status, console.said):
                stop = NOT_FOUND_STATUS
            if signaled is not None or status == 255:
                # Said once the reader has taken what came before it and
                # the commands still running have had their turn, as GNU's
                # says it once its command is gone.
                await out.drain()
                await run_first()
            if signaled is not None:
                await say(f"xargs: {name}: terminated by signal {signaled}\n")
                stop = _SIGNALED_STATUS
            elif status == 255:
                await say(f"xargs: {name}: exited with status 255; aborting\n")
                if stop != _SIGNALED_STATUS:
                    stop = 124

    async def next_event() -> str | list[bytes] | None:
        return await anext(events, None)

    async def one_ends() -> None:
        while not ended:
            settled.clear()
            await settled.wait()
        await reap()

    # An input that fails ends the reading: the commands it started end
    # first, and its error goes on after them.
    failure: Exception | None = None
    pull: asyncio.Task[str | list[bytes] | None] | None = None
    try:
        while True:
            # The read runs at once, as one of input that is ready does,
            # before a command started just now; only one that has to wait
            # races a command that raises.
            pull = asyncio.Task(
                next_event(), loop=asyncio.get_running_loop(), eager_start=True
            )
            if not pull.done():
                racing: set[asyncio.Future[Any]] = {pull, crashed}
                await asyncio.wait(racing, return_when=asyncio.FIRST_COMPLETED)
            if not pull.done():
                # A command raised while xargs waited for input: its error
                # goes on now, not once more input comes.
                pull.cancel()
                await asyncio.gather(pull, return_exceptions=True)
                await reap()
                break
            try:
                event = pull.result()
            except Exception as exc:
                failure = exc
                break
            if event is None:
                break
            if isinstance(event, str):
                await say(event)
                continue
            while procs and len(running) >= procs and stop is None:
                await one_ends()
            if stop is not None:
                break
            words = [decode_text(word) for word in event]
            if trace:
                await say(_trace(event))
            await reap()
            if stop is not None:
                break
            refused = (
                await _unrunnable(words[0], session, registry, dispatch, links)
                if registry is not None
                else None
            )
            if refused is not None:
                said, stop = refused
                await say(said)
                break
            # The reader takes what the commands wrote before this one
            # starts, as a reader waiting on the pipe takes it before a
            # forked command gets to write, and the commands still running
            # get their turn first, as they run while xargs forks.
            await out.drain()
            await run_first()
            slot = next(n for n in range(len(taken) + 1) if n not in taken)
            taken.add(slot)
            console = _ChildConsole(
                out, len(encode_text(xargs_missing(words[0]))) + 1
            )
            task = asyncio.ensure_future(run(words, slot, console))
            running[task] = (words[0], slot, console)
            task.add_done_callback(done)
        while running:
            await one_ends()
    except BaseException:
        for task in running:
            task.cancel()
        for outcome in await asyncio.gather(*running, return_exceptions=True):
            if isinstance(outcome, Exception) and not isinstance(
                outcome, PipeClosed
            ):
                logger.debug("xargs command raised at teardown: %r", outcome)
        raise
    finally:
        if pull is not None and not pull.done():
            # Stopped while it waited for input: the read ends first, which
            # closes the input as it unwinds, and the input is no longer
            # being read when it is closed.
            pull.cancel()
            await asyncio.gather(pull, return_exceptions=True)
        await events.aclose()
    if failure is not None:
        raise failure
    return stop, failed


async def handle_xargs(
    execute_fn: Callable[..., Any],
    args: list[str],
    context: EvaluationContext,
    stdin: ByteSource | None,
    *,
    dispatch: DispatchFn | None = None,
    registry: MountRegistry | None = None,
    processes: ProcessTable | None = None,
    links: NamespaceReader | None = None,
    statement: JobConsole | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a command with words read from stdin (GNU xargs).

    The words are appended to the initial arguments, or with -I each
    input line takes the place of the string in them. Options act in
    the order given: -I, -L and -n cancel each other with GNU's warning,
    and --help or --version answers where it stands. The spec declares
    every option GNU's table has, so an abbreviated long option
    resolves exactly as GNU's does.

    The limits are GNU's on a Linux system with an 8 MiB stack: the
    environment counts against ARG_MAX (2 MiB) as GNU measures it, and
    a command line holds 128 KiB unless -s says otherwise. There is no
    terminal, so -p and -o fail the way GNU does without one.

    GNU xargs execs the command directly, so every input word must
    reach it as exactly one argv token. The inner line is built with
    shell_join: a plain join would be re-parsed by the shell, splitting
    words with whitespace and executing $(...) found in input.

    Args:
        execute_fn (Callable): shell evaluator for the inner line.
        args (list[str]): options, then command name and initial
            arguments; the command defaults to ["echo"] like GNU.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input whose words become arguments.
        dispatch (DispatchFn | None): op dispatcher, which reads -a.
        registry (MountRegistry | None): where command names are looked
            up; None runs every name.
        processes (ProcessTable | None): the workspace's processes, which
            each command joins; None starts a table of its own.
        links (NamespaceReader | None): the session's links, which PATH's
            entries and a path-spelled command word are followed through.
        statement (JobConsole | None): where the statement writes: what
            xargs and its commands say on stderr goes there as they say
            it, as onto GNU's own fd 2; None keeps it on the result, among
            the output.
    """
    session = context.session
    parse = parse_shell_options(SHELL_SPECS["xargs"], args or [])
    environment = environment_bytes(session)
    room = EXEC_BYTES - environment - UNUSED_BYTES
    plan = _Plan(room=room, crowded=UNUSED_BYTES + environment >= EXEC_BYTES)
    plan.width = min(STANDARD_WIDTH, room)
    try:
        for name, value in parse.given:
            if name in ("help", "version"):
                return _answer(name, plan.notes)
            plan.take(name, value if isinstance(value, str) else None)
    except UsageError as refused:
        return _refusal(plan.notes + str(refused), refused.exit_code)
    notes = encode_text(plan.notes)
    if parse.invalid is not None:
        stderr, code = (
            ambiguous_option_error("xargs", parse.invalid, parse.candidates)
            if parse.candidates
            else unknown_option_error("xargs", parse.invalid)
        )
        return _refusal(notes + stderr, code)
    if parse.unexpected_value is not None:
        stderr, code = unexpected_value_error("xargs", parse.unexpected_value)
        return _refusal(notes + stderr, code)
    if parse.needs_value is not None:
        stderr, code = missing_value_error("xargs", parse.needs_value)
        return _refusal(notes + stderr, code)
    if plan.end_word is not None and plan.separator is not None:
        plan.notes += (
            "xargs: warning: the -E option has no effect if -0 or -d "
            "is used.\n\n"
        )
    if plan.crowded:
        return _refusal(plan.notes + _CROWDED)

    child_stdin: ByteSource | None = None
    if plan.source == "-":
        data = stdin if stdin is not None else b""
    else:
        try:
            if dispatch is None:
                raise enoent(plan.source)
            data = await read_script_bytes(dispatch, plan.source, session.cwd)
        except READ_FAILURES as exc:
            # The file opened and its read failed (a directory), which GNU
            # xargs takes for the end of its input.
            logger.debug("xargs: -a input ends at %r", exc)
            data = b""
        except FS_ERRORS as exc:
            return _refusal(
                plan.notes + "xargs: Cannot open input file "
                f"'{quote_text(plan.source)}': {fs_strerror(exc)}\n"
            )
        child_stdin = stdin
    if "show-limits" in plan.flags:
        plan.notes += _limits_report(environment, room, plan.width)

    base = [encode_text(word) for word in parse.operands or ["echo"]]
    prefix = [base[0]] if plan.template is not None else base
    stream_failure: tuple[str, int] | None = None
    unclosed: list[OSError] = []

    async def events() -> AsyncGenerator[str | list[bytes], None]:
        nonlocal stream_failure
        # With a statement to write to, its notes are said there first,
        # as xargs says them before it reads.
        if plan.notes and statement is not None:
            yield plan.notes
        try:
            stream = open_stream("xargs", _stream_config(plan, base, room))
        except StreamRefusal as refused:
            stream_failure = (f"{refused.message}\n", refused.status)
            yield stream_failure[0]
            return
        source = chunks(data)
        halted = False
        try:
            while not halted:
                try:
                    chunk = await anext(source, None)
                except READ_FAILURES as exc:
                    # Standard input whose read fails (a directory) ends
                    # there, and GNU says so only on its way out.
                    logger.debug("xargs: standard input ends at %r", exc)
                    unclosed.append(exc)
                    chunk = None
                # Each command goes to the runner as soon as it is built,
                # before the rest of the chunk is read.
                if chunk is None:
                    finishing = True
                    raw = stream.finish()
                else:
                    if not chunk:
                        continue
                    finishing = False
                    raw = stream.feed(chunk)
                while True:
                    flags, items = _decode_frame(raw, prefix)
                    for item in items:
                        if isinstance(item, list):
                            prompted = _prompt_failure(plan, item)
                            if prompted is not None:
                                stream_failure = prompted
                                halted = True
                                break
                            yield item
                        elif isinstance(item, str):
                            yield item
                        else:
                            if stream_failure is None:
                                stream_failure = item
                            halted = True
                    if flags & _FLAG_DONE:
                        halted = True
                    if halted or not (flags & _FLAG_MORE):
                        break
                    raw = (
                        stream.finish()
                        if finishing
                        else stream.feed(_EMPTY_CHUNK)
                    )
                if finishing:
                    break
        finally:
            try:
                stream.close()
            finally:
                await source.aclose()
        # The error that ended the input is said as the reader meets it,
        # while the commands built before it may still run.
        if stream_failure is not None:
            yield stream_failure[0]

    notes = encode_text(plan.notes)
    # xargs itself writes nothing to its stdout: once its reader leaves,
    # the commands it runs are the ones a write kills, and xargs ends
    # with what it makes of that (``output``).
    merged = IOResult(
        stderr=notes if notes and statement is None else None,
        closed_stdout=ClosedPipe(),
    )
    merged.output = state = OutputState()
    node = ExecutionNode(command="xargs")

    outside = outside_of(context.session, statement)

    async def said(data: bytes) -> None:
        merged.add_stderr(data)

    async def output() -> AsyncIterator[bytes]:
        # xargs's own stdout, which every command writes to as a forked
        # child does; what they and xargs say goes to its stderr once the
        # output written before it has been handed on, so the two keep
        # the order they were written in (`2>&1`), and with a statement
        # to write to, goes there as it is said.
        out = PipeConsole(
            errors=Relay(said, said) if statement is None else statement,
            ordered=True,
            outside=outside,
        )

        async def drive() -> tuple[int | None, bool]:
            try:
                return await _run_lines(
                    execute_fn,
                    events(),
                    context,
                    plan.jobs,
                    out,
                    trace="t" in plan.flags,
                    slot_var=plan.slot_var,
                    registry=registry,
                    dispatch=dispatch,
                    links=links,
                    stdin=child_stdin,
                    processes=processes,
                )
            except BaseException as exc:
                out.end(exc)
                raise
            finally:
                out.end()

        driving = asyncio.ensure_future(drive())
        settled = False
        try:
            async for chunk in out.stream():
                reader = asyncio.current_task()
                try:
                    yield chunk
                except GeneratorExit:
                    # A reader that was stopped did not leave.
                    if reader and reader.cancelling():
                        raise
                    # Once the reader leaves, xargs goes on as GNU's does:
                    # what it runs writes into the closed pipe and dies of
                    # it (or, with SIGPIPE ignored, fails its write), which
                    # stops xargs with 125 (or 123).
                    out.close_reader()
                    break
            stop, failed = await driving
            settled = True
        except PipeClosed:
            # Its own write onto a stderr whose reader left (`2>&1` into a
            # pipe) killed xargs with SIGPIPE, as it kills GNU's.
            merged.exit_code = node.exit_code = SIGPIPE_STATUS
            return
        finally:
            if not settled:
                driving.cancel()
                await asyncio.gather(driving, return_exceptions=True)
        if stop is not None:
            merged.exit_code = stop
        elif stream_failure is not None:
            # A command that failed outranks xargs's own error: GNU 4.10
            # exits 123 on `X1 'c` when X1 fails.
            merged.exit_code = 123 if failed else stream_failure[1]
        else:
            merged.exit_code = 123 if failed else 0
        # A standard input that failed to read fails its close as GNU
        # exits, after all else, and exits 1; GNU leaves the 123 of a
        # command that failed as it is. Only a descriptor never open
        # (`<&-`) has a reason of its own: the close itself fails.
        if unclosed and merged.exit_code != 123:
            reason = (
                f": {fs_strerror(unclosed[0])}"
                if is_unopened(unclosed[0])
                else ""
            )
            merged.add_stderr(
                encode_text(f"xargs: error closing file{reason}\n")
            )
            merged.exit_code = 1
        node.exit_code = merged.exit_code

    async def close() -> None:
        # The commands run as the output is read, under xargs's prefix
        # assignments (`PATH=/opt/bin xargs tool`), which end as this
        # settles: once the reader is done, stops early or never starts.
        state.finish()

    return OutputStream(output(), close, runs_on=True), merged, node


async def xargs_builtin(call: BuiltinCall) -> Result:
    """The ``xargs`` arm.

    Args:
        call (BuiltinCall): the invocation.
    """
    return await handle_xargs(
        call.execute_fn,
        list(call.argv.args),
        call.context,
        call.stdin,
        dispatch=call.dispatch,
        registry=call.registry,
        processes=(
            call.job_table.processes if call.job_table is not None else None
        ),
        links=call.namespace.session_links(call.context.session),
        statement=call.sink,
    )
