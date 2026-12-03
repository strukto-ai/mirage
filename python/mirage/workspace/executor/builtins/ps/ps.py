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

import logging
import shlex
from dataclasses import replace
from datetime import datetime

from mirage.commands.builtin.utils.identity import (
    UNKNOWN_NAME,
    Identity,
    group_label,
    owner_label,
    session_gid,
    session_uid,
)
from mirage.commands.builtin.utils.strftime import gnu_strftime
from mirage.context import current_caller
from mirage.execution.job import JobTable
from mirage.execution.process.types import (
    Process,
    ProcessState,
    ProcessTraits,
    ProcessUsage,
)
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.shell.bytes import encode_text
from mirage.shell.helpers import ends_line
from mirage.utils.clock import system_now
from mirage.utils.timezone import zone_from_env
from mirage.view.types import SessionView
from mirage.workspace.executor.builtins.constants import MAX_PID_OPERAND
from mirage.workspace.executor.builtins.jobspec import (
    grants_of,
    job_result,
    named_machines,
    on_machine,
    session_of,
)
from mirage.workspace.executor.builtins.ps import constants
from mirage.workspace.executor.builtins.ps.types import PsContext, PsOptions
from mirage.workspace.lookup.constants import LOWEST_PRIORITY
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)


def _ps_pids(value: str, option: str) -> set[int]:
    """One ``-p`` list, refused in procps's words.

    Args:
        value (str): the list, comma or blank separated.
        option (str): the option as typed, for the missing-list error.
    """
    tokens = value.replace(",", " ").split()
    if not tokens:
        raise ValueError(f"list of process IDs must follow {option}")
    pids: set[int] = set()
    for token in tokens:
        body = token[1:] if token[:1] in "+-" else token
        if not body.isascii() or not body.isdigit():
            raise ValueError("process ID list syntax error")
        number = int(token)
        if number <= 0 or number > MAX_PID_OPERAND:
            raise ValueError("process ID out of range")
        pids.add(number)
    return pids


def _ps_names(value: str, option: str) -> set[str]:
    """One ``-C`` list of command names, refused in procps's words.

    Args:
        value (str): the list, comma or blank separated.
        option (str): the option as typed, for the missing-list error.
    """
    if not value:
        raise ValueError(f"list of command names must follow {option}")
    names: set[str] = set()
    for item in value.split(","):
        if not item.strip():
            raise ValueError("improper list")
        names.update(item.split())
    return names


def _utf8_size(char: str) -> int:
    """How many bytes one character takes in UTF-8.

    Args:
        char (str): the character.
    """
    point = ord(char)
    if point < 0x80:
        return 1
    if point < 0x800:
        return 2
    return 3 if point < 0x10000 else 4


def _comm_cut(name: str) -> tuple[str, bool]:
    """A program's name as the kernel keeps it, its first 15 bytes of
    UTF-8, shown as procps shows it: a character the cut splits prints
    one ``?`` per byte kept.

    Args:
        name (str): the program's base name.

    Returns:
        tuple[str, bool]: the name as shown, and whether the cut split
        a character.
    """
    used = 0
    for at, char in enumerate(name):
        size = _utf8_size(char)
        if used + size > constants.COMM_WIDTH:
            left = constants.COMM_WIDTH - used
            return name[:at] + "?" * left, left > 0
        used += size
    return name, False


def _comm(info: Process) -> str:
    """A process's name as procps keeps it: the base name of its program,
    cut as the kernel cuts it. A command Mirage spells (a line as typed,
    a program's words joined) names the program in its first word, its
    quotes removed; a process a scan found carries the machine's
    arguments as read, spaces between, so its first word is the
    program's as it stands.

    Args:
        info (Process): the process.
    """
    words = info.command.split()
    if info.program or info.machine_pid is None:
        try:
            words = shlex.split(info.command)
        except ValueError as exc:
            logger.debug("ps: %r read word by word: %s", info.command, exc)
    head = words[0] if words else ""
    return _comm_cut(head.rsplit("/", 1)[-1])[0]


def _selected_name(name: str) -> str:
    """What a ``-C`` name compares equal to: the name cut as the kernel
    cuts one, or, where that cut splits a character, the name whole,
    longer than any name the kernel keeps, so it selects nothing, as in
    procps.

    Args:
        name (str): the name as given.
    """
    cut, split = _comm_cut(name)
    return name if split else cut


def _ps_columns(value: str, option: str) -> list[tuple[str, str]]:
    """One ``-o`` list: ``key`` or ``key=header``, refused in procps's words.

    Args:
        value (str): the format list, comma or blank separated.
        option (str): the option as typed, for the missing-list error.
    """
    if not value.strip():
        raise ValueError(f"format specification must follow {option}")
    columns: list[tuple[str, str]] = []
    for item in value.split(","):
        if not item.strip():
            raise ValueError("improper format list")
        for token in item.split():
            key, equal, header = token.partition("=")
            if key not in constants.COLUMNS:
                raise ValueError(
                    f'unknown user-defined format specifier "{key}"'
                )
            columns.append(
                (key, header if equal else constants.COLUMNS[key][0])
            )
    return columns


def _parse_ps(words: list[str]) -> PsOptions:
    """Parse the procps selection and output options a runner answers.

    SysV letters after one dash, BSD letters with none, and the
    ``--pid``/``--format``/``--forest``/``--machine`` long forms; ``-p``,
    ``-C`` and ``-o`` repeat and accumulate. BSD ``f`` and ``--forest`` draw the forest;
    ``-f`` and BSD ``u``/``w`` pick a layout the processes do not have,
    so they leave the plain one.

    Args:
        words (list[str]): arguments after ps.
    """
    pids: set[int] = set()
    names: set[str] = set()
    columns: list[tuple[str, str]] = []
    select_all = False
    forest = False
    machine: str | None = None
    at = 0
    while at < len(words):
        word = words[at]
        at += 1
        if word == "--forest":
            forest = True
            continue
        if word.startswith("--"):
            option, equal, attached = word.partition("=")
            if option not in ("--pid", "--format", "--machine"):
                raise ValueError("unknown gnu long option")
            if not equal:
                attached = words[at] if at < len(words) else ""
                at += 1
            if option == "--machine":
                machine = attached
            elif option == "--pid":
                pids |= _ps_pids(attached, option)
            else:
                columns += _ps_columns(attached, option)
            continue
        if not word.startswith("-"):
            if not word or any(letter not in "auxwf" for letter in word):
                raise ValueError("unsupported option (BSD syntax)")
            select_all = select_all or any(letter in "ax" for letter in word)
            forest = forest or "f" in word
            continue
        letters = word[1:]
        while letters:
            flag, letters = letters[0], letters[1:]
            if flag in constants.ALL:
                select_all = True
                continue
            if flag == "f":
                continue
            if flag not in "pCo":
                raise ValueError("unsupported SysV option")
            value, letters = letters, ""
            if not value:
                value = words[at] if at < len(words) else ""
                at += 1
            if flag == "p":
                pids |= _ps_pids(value, "-p")
            elif flag == "C":
                names |= _ps_names(value, "-C")
            else:
                columns += _ps_columns(value, "-o")
    return PsOptions(
        frozenset(pids),
        select_all,
        tuple(columns),
        forest,
        machine,
        frozenset(_selected_name(name) for name in names),
    )


def _ps_row(keys: list[str], cells: list[str]) -> str:
    """One row in procps's layout: each column padded but the last.

    Args:
        keys (list[str]): the column keys, in output order.
        cells (list[str]): the rendered cells, one per key.
    """
    out: list[str] = []
    for at, (key, cell) in enumerate(zip(keys, cells)):
        _, width, right, _ = constants.COLUMNS[key]
        if right:
            out.append(cell.rjust(width))
        elif at == len(keys) - 1:
            out.append(cell)
        else:
            out.append(cell.ljust(width))
    return " ".join(out)


def _elapsed(seconds: int) -> str:
    """procps's etime: ``[[DD-]hh:]mm:ss``.

    Args:
        seconds (int): time since the runner started.
    """
    days, rest = divmod(seconds, 86400)
    hours, rest = divmod(rest, 3600)
    minutes, secs = divmod(rest, 60)
    if days:
        return f"{days}-{hours:02d}:{minutes:02d}:{secs:02d}"
    if hours:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def _started(fact: str, info: Process, ctx: PsContext) -> str:
    """One start-time column, lstart, start, stime or bsdstart, in the
    layouts measured from procps-ng 4.0.4's ``ps -o`` output: a day-old
    start prints its date, a recent one its clock.

    Args:
        fact (str): lstart, start, stime or bsdstart.
        info (Process): the runner.
        ctx (PsContext): the line's shared facts.
    """
    start = datetime.fromtimestamp(info.started_at, ctx.zone)
    if fact == "lstart":
        return gnu_strftime(start, "%a %b %e %H:%M:%S %Y")
    old = ctx.now - info.started_at > 86400
    if fact == "start":
        return gnu_strftime(start, "  %b %d" if old else "%H:%M:%S")
    if fact == "bsdstart":
        return gnu_strftime(start, "%b %e" if old else "%H:%M")
    now = datetime.fromtimestamp(ctx.now, ctx.zone)
    if now.year != start.year:
        return gnu_strftime(start, "%Y")
    if now.timetuple().tm_yday != start.timetuple().tm_yday:
        return gnu_strftime(start, "%b%d")
    return gnu_strftime(start, "%H:%M")


def _ps_cell(key: str, info: Process, ctx: PsContext, branch: str) -> str:
    """One -o cell for a process.

    The owner columns print the calling session's user and group, by
    name in the name columns and by number in the id columns, as ``id``
    does, and ``-`` for another session's runner, whose profile this one
    cannot name. A runner of the calling session belongs
    to the session ``$$`` leads; another session's to its own group. The
    machine column names the machine a program runs on, ``mirage`` for a
    process that is Mirage's own, and each pid column shows what the
    agent knows it by: a program's pid on its machine.

    Args:
        key (str): the column key.
        info (Process): the runner.
        ctx (PsContext): the line's shared facts.
        branch (str): what a forest draws before its command.
    """
    fact = constants.COLUMNS[key][3]
    if fact in constants.FIXED:
        return constants.FIXED[fact]
    if fact in constants.USAGE_FACTS:
        return _usage_cell(fact, info.usage)
    if fact == "machine":
        return info.shown_machine
    session = (
        info.leader
        if info.leader is not None
        else ctx.shell_pid
        if info.session_id == ctx.session_id and ctx.shell_pid is not None
        else info.group or info.pid
    )
    if fact == "nice":
        return str(info.niceness)
    if fact == "pri":
        return str(LOWEST_PRIORITY - info.niceness)
    if fact == "priority":
        return str(constants.PRIORITY_BASE + info.niceness)
    if fact == "opri":
        return str(constants.OLD_PRIORITY_BASE + info.niceness)
    if fact == "pid":
        return str(info.shown_pid)
    if fact == "ppid":
        # What outlives its parent is init's, as on any machine.
        if info.parent:
            return str(ctx.shown.get(info.parent, 1))
        return "1" if info.machine_pid is not None else "0"
    if fact == "pgid":
        group = info.group or info.pid
        return str(ctx.shown.get(group, group))
    if fact == "sid":
        return str(ctx.shown.get(session, session))
    if fact in ("stat", "state"):
        state = info.shown_state or (
            "R"
            if info.pid == ctx.running and info.state == ProcessState.RUNNING
            else constants.STATES[info.state]
        )
        return state + ("s" if fact == "stat" and info.pid == session else "")
    if fact == "comm":
        return branch + _comm(info)
    if fact in ("user", "uid", "group", "gid"):
        if info.session_id != ctx.session_id:
            return UNKNOWN_NAME
        if fact == "user":
            return owner_label(None, ctx.identity)
        if fact == "group":
            return group_label(None, ctx.identity)
        return str(
            session_uid(ctx.identity)
            if fact == "uid"
            else session_gid(ctx.identity)
        )
    elapsed = max(0, int(ctx.now - info.started_at))
    if fact == "etime":
        return _elapsed(elapsed)
    if fact == "etimes":
        return str(elapsed)
    if fact in ("lstart", "start", "stime", "bsdstart"):
        return _started(fact, info, ctx)
    return branch + info.command


def _usage_cell(fact: str, usage: ProcessUsage | None) -> str:
    """One usage column of a program a scan read; what procps prints for
    nothing used where there is no reading, as for Mirage's own.

    Args:
        fact (str): the column's fact (``constants.USAGE_FACTS``).
        usage (ProcessUsage | None): what the scan read.
    """
    if usage is None:
        return constants.USAGE_FACTS[fact]
    if fact == "cpu_percent":
        return f"{usage.cpu_percent:.1f}"
    if fact == "mem_percent":
        return f"{usage.memory_percent:.1f}"
    if fact == "rss":
        return str(usage.rss)
    if fact == "vsz":
        return str(usage.vsz)
    total = int(usage.cpu_seconds)
    days, rest = divmod(total, 86400)
    hours, rest = divmod(rest, 3600)
    minutes, seconds = divmod(rest, 60)
    clock = f"{hours:02d}:{minutes:02d}:{seconds:02d}"
    return f"{days}-{clock}" if days else clock


def _as_bash_runs_them(
    listed: tuple[Process, ...],
    own: str,
    running: Process | None,
    next_pid: int,
    last_on_line: bool,
    traits: ProcessTraits,
) -> tuple[tuple[Process, ...], Process | None]:
    """The processes as bash runs them. A background pipeline's stages
    are its shell's children, with nothing between them, and ``ps`` is a
    program of its own: run last on a line, the shell replaced itself
    with it; run before more of the line, it is the shell's child. Its
    own row carries what its wrappers changed (``nice ps``, ``setsid
    ps``), as the program they exec.

    Args:
        listed (tuple[Process, ...]): the processes the view sees.
        own (str): the words ``ps`` was run with.
        running (Process | None): the process running ``ps``.
        next_pid (int): the pid ``ps`` has as a child.
        last_on_line (bool): whether ``ps`` is run last on its line.
        traits (ProcessTraits): what the wrappers around ``ps`` changed.

    Returns:
        tuple[tuple[Process, ...], Process | None]: the processes to
        list, and the one to show running.
    """
    jobs = {info.pid: info.parent for info in listed if info.stages}
    rows = tuple(
        replace(info, parent=jobs[info.parent])
        if info.parent in jobs
        else info
        for info in listed
        if not info.stages
    )
    alone = running is not None and not any(
        c in running.command for c in ";&|\n"
    )
    if running is None or (alone and not traits.wrappers):
        return rows, running
    if last_on_line or alone:
        shown = _wearing(replace(running, command=own), traits)
        return tuple(shown if r.pid == shown.pid else r for r in rows), shown
    child = _wearing(
        replace(
            running,
            id=replace(running.id, pid=next_pid),
            parent=running.pid,
            command=own,
        ),
        traits,
    )
    return (*rows, child), child


def _wearing(info: Process, traits: ProcessTraits) -> Process:
    """A row with what the wrappers around it changed.

    Args:
        info (Process): the row.
        traits (ProcessTraits): the wrappers' traits.
    """
    if traits.leads:
        return replace(
            info, niceness=traits.niceness, group=info.pid, leader=info.pid
        )
    return replace(info, niceness=traits.niceness)


def _forest(rows: list[Process]) -> list[tuple[Process, str]]:
    """The rows as procps draws a forest: each process under its
    parent, siblings by pid, a process whose parent is not listed a
    root; each with what goes before its command.

    Args:
        rows (list[Process]): the selected processes.
    """
    listed = {info.pid for info in rows}
    children: dict[int | None, list[Process]] = {}
    for info in sorted(rows, key=lambda info: info.pid):
        above = info.parent if info.parent in listed else None
        children.setdefault(above, []).append(info)
    drawn: list[tuple[Process, str]] = []

    def walk(parent: int | None, trail: str) -> None:
        kids = children.get(parent, [])
        for at, kid in enumerate(kids):
            later = at < len(kids) - 1
            drawn.append(
                (kid, "" if parent is None else trail + constants.BRANCH)
            )
            below = (
                ""
                if parent is None
                else trail + (constants.BAR if later else constants.GAP)
            )
            walk(kid.pid, below)

    walk(None, "")
    return drawn


async def handle_ps(
    job_table: JobTable,
    parts: list[str],
    session: SessionState | None = None,
    view: SessionView | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """List processes with procps's selection and ``-o`` columns.

    The machines are scanned first, so what a program started there
    shows as processes of its own. Without ``-o`` the columns are
    ``PID MACHINE CMD`` (``constants.PLAIN``); ``-o`` lays out
    procps-ng 4.0.4's columns, every key a process can answer
    (``constants.COLUMNS``), ``machine`` among them; a
    header row prints unless every header is empty. BSD ``f`` and
    ``--forest`` draw each command under its parent's. A ``-p`` number
    is a pid as ``ps`` shows it; a ``-C`` name selects the processes
    whose command name, its first 15 bytes as the kernel keeps it, is
    the name cut the same way; a cut that splits a character selects
    nothing. ``-p`` and ``-C`` add up. Selecting nothing (``-p`` of
    an absent PID) exits 1, as procps does, and an option error is
    procps's message and usage. A program's CPU and memory columns are
    what the scan read of it (``USAGE_FACTS``); Mirage's own processes
    have no such accounting and no process has a TTY. ps never broadens
    the profile's view.

    The daemon running the line holds the workspace's lease, so its
    processes are every one the workspace has.

    Args:
        job_table (JobTable): the workspace's job table.
        parts (list[str]): the command words, `ps` first.
        session (SessionState | None): the shell session, if any.
        view (SessionView | None): the gated session view.
    """
    cmd_str = " ".join(parts)
    try:
        options = _parse_ps(parts[1:])
    except ValueError as exc:
        return job_result(cmd_str, f"error: {exc}\n{constants.USAGE}", 1)
    sid = session_of(session)
    named = named_machines(job_table.processes, options.machine)
    asleep = await job_table.processes.scan(named, wake=named is not None)
    every = options.all or not (options.pids or options.names)
    caller = current_caller()
    runner = caller.process
    node = session._line_node if session is not None else None
    listed, running = _as_bash_runs_them(
        job_table.processes.visible(sid, grants_of(session)),
        cmd_str,
        runner.record if runner is not None else None,
        job_table.processes.last_pid + 1,
        node is not None and ends_line(node),
        caller.traits,
    )
    rows = [
        info
        for info in listed
        if (
            every
            or info.shown_pid in options.pids
            or _comm(info) in options.names
        )
        and on_machine(info, options.machine)
    ]
    columns = options.columns or constants.PLAIN
    keys = [key for key, _ in columns]
    ctx = PsContext(
        now=system_now(),
        zone=zone_from_env(session.env if session is not None else None),
        identity=Identity(
            profile=session.profile if session is not None else None
        ),
        session_id=sid,
        shell_pid=session.shell_pid if session is not None else None,
        running=running.pid if running is not None else None,
        shown={info.pid: info.shown_pid for info in listed},
    )
    drawn = (
        _forest(rows)
        if options.forest
        else [(info, "") for info in sorted(rows, key=lambda r: r.pid)]
    )
    lines = [
        _ps_row(keys, [_ps_cell(key, info, ctx, branch) for key in keys])
        for info, branch in drawn
    ]
    if any(header for _, header in columns):
        lines.insert(0, _ps_row(keys, [h for _, h in columns]))
    code = 0 if rows else 1
    out = encode_text("\n".join(lines) + "\n") if lines else b""
    err = encode_text("".join(_asleep_note(m) for m in sorted(asleep)))
    return (
        out,
        IOResult(exit_code=code, stderr=err or None),
        ExecutionNode(command=cmd_str, exit_code=code, stderr=err),
    )


def _asleep_note(machine: str) -> str:
    """What ``ps`` says of a machine it left asleep: its rows are as last
    scanned, and which option scans it.

    Args:
        machine (str): the machine, by id as ``ps`` shows it.
    """
    name = machine.rpartition(":")[2]
    return (
        f"ps: {machine}: asleep, rows as last scanned "
        f"(ps --machine {name} scans it)\n"
    )
