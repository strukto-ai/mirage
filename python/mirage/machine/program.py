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
import json
import logging
import os
import signal
import socket
import stat
import sys
import threading
import time
from collections import Counter
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextvars import Context
from dataclasses import replace

import aiofiles
import aiofiles.os

from mirage.context.session_context import current_caller
from mirage.execution.machine.types import MachineProcess
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.types import ProcessUsage
from mirage.execution.types import MachinePid, MachineResources
from mirage.io.stream import async_chain, close_quietly, feed
from mirage.io.types import ByteSource
from mirage.machine.constants import (
    BOOT_ID_PATH,
    EXEC_PRELUDE,
    FAKETIME_LIBRARIES,
    HOST_START_SLACK_SECONDS,
    HOST_STATES,
    PID_NAMESPACE_PATH,
    PIPE_DIAGNOSTIC_BYTES,
    PIPE_DIAGNOSTIC_WAIT_SECONDS,
    RUN_DRAIN_SECONDS,
    STOP_GRACE_SECONDS,
    STOP_POLL_SECONDS,
    darwin_resources_line,
    env_argv,
    env_input,
    faketime_env,
    resources_line,
    stop_signal,
)
from mirage.machine.errors import ConnectionLostError
from mirage.machine.resources import (
    parse_darwin_resources,
    parse_resources,
)
from mirage.machine.types import MachineOwner, MachinePipe
from mirage.runtime.types import OutputFn, RunAnswer, RunResult
from mirage.shell.constants import CANNOT_EXECUTE_STATUS, SIGNALS
from mirage.utils.clock import bound_system_clock

logger = logging.getLogger(__name__)

# Each running child with its transport, which closes our ends of its
# pipes, and the loop it runs on, which alone may wait for it.
Children = dict[
    asyncio.subprocess.Process,
    tuple[asyncio.SubprocessTransport, asyncio.AbstractEventLoop],
]

# What a pipe's reader buffers, as asyncio.create_subprocess_exec sets it.
STREAM_LIMIT = 2**16


async def system_time_env(env: Mapping[str, str]) -> dict[str, str]:
    """What a process on this host needs to read the running workspace's
    system time (``faketime_env``). Empty when the workspace keeps the
    host's time, and when this host has no libfaketime, where the process
    runs on the host's clock. Mirrors TypeScript's ``systemTimeEnv``.

    Args:
        env (Mapping[str, str]): the process's environment, whose
            ``LD_PRELOAD`` libraries load after libfaketime.
    """
    if bound_system_clock() is None:
        return {}
    library = await _faketime_library() if sys.platform == "linux" else None
    if library is None:
        logger.debug(
            "libfaketime: none found, so the process runs on the host clock"
        )
        return {}
    return faketime_env(library, env)


async def _faketime_library() -> str | None:
    """The first libfaketime this host has, None for none. Off the loop,
    so a candidate on a folder this process serves never blocks the loop
    that answers it; one that cannot be read is passed over."""
    for path in FAKETIME_LIBRARIES:
        if await asyncio.to_thread(os.path.isfile, path):
            return path
    return None


# Host folders a kernel mount in this process serves. A child started in
# one, or from one, would wait inside its spawn on the loop that answers
# for the folder, the very loop spawning it, so it starts outside and
# exec.sh takes it in once the spawn has returned. Each name counts
# the mounts recording it, so one going down leaves another at its path.
SERVED: Counter[str] = Counter()


async def run_program(
    executable: str,
    hint: str | None,
    args: list[str],
    stdin: ByteSource | None,
    *,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    children: Children | None = None,
    output: OutputFn,
    errors: OutputFn,
    direct: bool = False,
    connection: bool = False,
    extra_input: tuple[str, bytes] | None = None,
) -> RunResult:
    """One process run to its end: its output handed to the sinks as it
    arrives, and its exit status.

    The child leads a process group of its own, and a cancelled call
    kills the whole group and closes our ends of the pipes before it
    re-raises: a grandchild left alive, or one that left the group,
    holds the output pipes open, so the wait would last until it exited
    on its own. A line abandoned to a timeout returns at once. When a
    ``kill`` stopped the runner with a signal other than KILL, the group
    gets that signal first (``end_tree``), so the program's handlers get
    to run, and a ``direct`` child that exits on its own then leaves its
    status with the runner. A cancel that arrives while the child starts
    takes the same path once the start is done, since the child already
    runs its program by then.

    Args:
        executable (str): the program (``docker``, ``sandlock``, a host
            program).
        hint (str | None): the message a missing executable raises,
            saying how to get it; None lets the OSError through.
        args (list[str]): arguments after the executable.
        stdin (ByteSource | None): input for the command, or None for
            none.
        cwd (str | None): the working directory; None keeps this
            process's.
        env (dict[str, str] | None): the whole environment; None
            inherits this process's.
        children (Children | None): where the child is kept while it
            runs, for ``close_children``.
        output (OutputFn): receives stdout as it arrives.
        errors (OutputFn): receives stderr as it arrives.
        direct (bool): the child is the program itself, not a client
            that runs it elsewhere and exits on its own terms (``docker
            exec`` answers a TERM with 0 and leaves the program running).
        connection (bool): the child is the client a machine is reached
            through, so its own end on a signal is the connection's.
        extra_input (tuple[str, bytes] | None): a flag and data the child
            reads from the path that flag names, put first in ``args``;
            the data rides a pipe, never a file or the arguments.

    Raises:
        RuntimeError: the executable is missing and ``hint`` names it.
        ConnectionError: a ``connection`` child ended on a signal.
    """
    loop = asyncio.get_running_loop()
    runner = current_caller().process
    machine_pid: MachinePid | None = None
    ended = asyncio.Event()

    def exited() -> None:
        ended.set()
        if machine_pid is not None and runner is not None:
            runner.set_machine_pid(replace(machine_pid, exited=time.time()))

    args, handed = _extra_channel(extra_input, args)
    try:
        process, transport, cancel = await _spawn(
            executable,
            args,
            cwd=cwd,
            env=env,
            exited=exited,
            pass_fds=handed,
            stdin=(
                asyncio.subprocess.PIPE
                if stdin is not None
                else asyncio.subprocess.DEVNULL
            ),
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError:
        if hint is None:
            raise
        raise RuntimeError(hint) from None
    finally:
        for fd in handed:
            os.close(fd)
    if children is not None:
        children[process] = (transport, loop)
        # A program run directly is its runner's process on this host,
        # which leads its own group, and when it started, so a pid the
        # host reused is never taken for it.
        if runner is not None and direct:
            machine_pid = MachinePid(process.pid, time.time())
            runner.set_machine_pid(machine_pid)
            if process.returncode is not None:
                exited()
    assert process.stdout is not None and process.stderr is not None

    sinking = 0

    def watched(sink: OutputFn) -> OutputFn:
        async def write(chunk: bytes) -> None:
            nonlocal sinking
            sinking += 1
            try:
                await sink(chunk)
            finally:
                sinking -= 1

        return write

    async def let_go() -> None:
        # What a direct program left running can hold its output open for
        # as long as it likes, and the program's own end is what a `wait`
        # reports, so its output gets a moment and no more, counting only
        # time no sink was taking what had been read.
        await ended.wait()
        idle = 0.0
        while idle < RUN_DRAIN_SECONDS:
            await asyncio.sleep(STOP_POLL_SECONDS)
            if not sinking:
                idle += STOP_POLL_SECONDS
        transport.close()

    letting_go = asyncio.create_task(let_go()) if direct else None

    writer = process.stdin

    async def write(chunk: bytes) -> None:
        assert writer is not None
        writer.write(chunk)
        await writer.drain()

    async def end() -> None:
        if writer is not None:
            writer.close()

    feeding = asyncio.create_task(
        feed(stdin, write, end, lambda: process.returncode is not None)
    )

    async def wait_exit() -> None:
        await process.wait()
        if not feeding.done():
            feeding.cancel()

    waiting = asyncio.create_task(wait_exit())
    reading = asyncio.create_task(read_into(process.stdout, watched(output)))
    erring = asyncio.create_task(read_into(process.stderr, watched(errors)))
    try:
        if cancel is not None:
            raise cancel
        await asyncio.gather(reading, erring, feeding, waiting)
    except BaseException:
        signum = stop_signal(runner)
        try:
            # The input ends first, as a pipe whose writer went away
            # does: a handler reading it to the end gets there in the
            # grace instead of waiting on a source that never ends.
            await end()
            if signum is not None:
                for reader in (reading, erring):
                    reader.cancel()
                await asyncio.gather(reading, erring, return_exceptions=True)
                await end_tree(process, signum, runner)
        finally:
            stop_tree(process, transport)
            await process.wait()
        code = process.returncode
        if (
            direct
            and runner is not None
            and signum is not None
            and code is not None
            and code >= 0
        ):
            runner.program_exited(code)
        raise
    finally:
        if letting_go is not None:
            letting_go.cancel()
        for task in (feeding, reading, erring, waiting):
            if not task.done():
                task.cancel()
        await asyncio.gather(
            feeding, reading, erring, waiting, return_exceptions=True
        )
        await end()
        await close_quietly(stdin)
        if children is not None:
            children.pop(process, None)
    code = process.returncode if process.returncode is not None else 1
    if connection and code < 0:
        raise ConnectionLostError(f"{executable} ended on signal {-code}")
    killed_by = mirage_signal(-code) if code < 0 else None
    if direct and runner is not None and killed_by is not None:
        runner.program_signaled(killed_by)
    return RunResult(
        exit_code=128 + killed_by if killed_by is not None else code
    )


def host_signal(number: int) -> int | None:
    """The number this host gives a signal, which Mirage numbers as
    Linux does: others differ (USR1 is 30 on macOS, and 10 is BUS there).

    Args:
        number (int): the signal, as Linux numbers it.

    Returns:
        int | None: the host's number, None for a signal it lacks.
    """
    if number == 0 or sys.platform == "linux":
        return number
    name = SIGNALS.get(number)
    found = None if name is None else getattr(signal, f"SIG{name}", None)
    return None if found is None else int(found)


def _nearest_signal(number: int) -> int:
    native = host_signal(number)
    return int(signal.SIGTERM) if native is None else native


def mirage_signal(number: int) -> int:
    """The number Mirage gives a signal this host reported.

    Args:
        number (int): the signal, as this host numbers it.
    """
    if sys.platform == "linux":
        return number
    try:
        name = signal.Signals(number).name[3:]
    except ValueError:
        return number
    return next((n for n, known in SIGNALS.items() if known == name), number)


async def _ps(*args: str) -> str:
    """What ``ps`` prints given ``args``, in the C locale.

    Args:
        *args (str): its options.

    Raises:
        OSError: the host has no ``ps``, or it ended on a signal before
            it printed everything.
    """
    ps = await asyncio.create_subprocess_exec(
        "ps",
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={**os.environ, "LC_ALL": "C"},
    )
    out, _ = await ps.communicate()
    if ps.returncode is not None and ps.returncode < 0:
        raise OSError(f"ps ended on signal {-ps.returncode}")
    return out.decode()


def _lstart(text: str) -> float:
    """A start time as ``ps -o lstart`` prints it, in epoch seconds.

    Args:
        text (str): the printed time.

    Raises:
        ValueError: the text is not such a time.
    """
    return time.mktime(time.strptime(text, "%a %b %d %H:%M:%S %Y"))


async def _started_at(pid: int) -> float | None:
    """When a host process started, in epoch seconds; None once no
    process has the PID.

    Args:
        pid (int): the process.

    Raises:
        OSError: the host has no ``ps``.
    """
    text = (await _ps("-o", "lstart=", "-p", str(pid))).strip()
    return _lstart(text) if text else None


async def _host_boot() -> str:
    """This host's name and the boot it is in, which a process's pid and
    start name it within, and on Linux the PID namespace too, since
    containers on one kernel share a boot; empty on a host that cannot
    say them. Mirrors TypeScript's ``hostBoot``."""
    if sys.platform.startswith("linux"):
        try:
            async with aiofiles.open(BOOT_ID_PATH) as f:
                boot = (await f.read()).strip()
            namespace = await aiofiles.os.readlink(PID_NAMESPACE_PATH)
        except OSError:
            logger.debug("host boot unread", exc_info=True)
            return ""
        boot = f"{boot}:{namespace}" if boot else ""
    elif sys.platform == "darwin":
        sysctl = await asyncio.create_subprocess_exec(
            "sysctl",
            "-n",
            "kern.boottime",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await sysctl.communicate()
        boot = out.decode().partition(",")[0].strip()
    else:
        return ""
    return f"{socket.gethostname()}:{boot}" if boot else ""


async def host_owner() -> MachineOwner:
    """This process, as the owner of a machine start it keeps: this
    host's name and boot, its pid and when it started. Mirrors
    TypeScript's ``hostOwner``."""
    pid = os.getpid()
    try:
        started = await _started_at(pid)
    except OSError:
        logger.debug("own start unread", exc_info=True)
        started = None
    host = await _host_boot() if started is not None else ""
    return MachineOwner(host, pid, started or 0.0)


async def owner_runs(owner: MachineOwner) -> bool | None:
    """Whether the process a machine start names still runs: its pid
    names a process started when it did, to the second ``ps`` shows
    (``HOST_START_SLACK_SECONDS``). None when this host cannot tell: the
    owner ran on another host or boot, or this host has no ``ps``.
    Mirrors TypeScript's ``ownerRuns``.

    Args:
        owner (MachineOwner): the process the start names.
    """
    if not owner.host or owner.host != await _host_boot():
        return None
    try:
        started = await _started_at(owner.pid)
    except OSError:
        logger.debug("owner start unread", exc_info=True)
        return None
    if started is None:
        return False
    return abs(started - owner.started) <= HOST_START_SLACK_SECONDS


async def _group_started(group: int) -> list[float]:
    """When each process of a process group started, in epoch seconds.

    Args:
        group (int): the group's id.

    Raises:
        OSError: the host has no ``ps``.
    """
    starts: list[float] = []
    for line in (await _ps("-A", "-o", "pgid=,lstart=")).splitlines():
        found, _, start = line.strip().partition(" ")
        if found == str(group):
            starts.append(_lstart(start.strip()))
    return starts


def _host_usage(fields: Sequence[str]) -> ProcessUsage | None:
    """A host process's use of the host, from ``ps``'s ``%cpu``,
    ``%mem``, ``rss``, ``vsz`` and ``time`` columns.

    Args:
        fields (Sequence[str]): those columns, in that order.
    """
    try:
        cpu, memory, rss, vsz = (
            float(fields[0]),
            float(fields[1]),
            int(fields[2]),
            int(fields[3]),
        )
    except ValueError as exc:
        logger.debug("host usage unread: %s", exc)
        return None
    head, _, rest = fields[4].rpartition(":")
    days, _, clock = head.rpartition("-")
    seconds = float(rest) if rest else 0.0
    for part, scale in zip(reversed(clock.split(":")), (60, 3600)):
        seconds += int(part) * scale
    if days:
        seconds += int(days) * 86400
    return ProcessUsage(seconds, cpu, memory, rss, vsz)


async def scan_host(
    groups: Mapping[int, tuple[str, float]],
) -> list[MachineProcess]:
    """Every process of the host programs' process groups, as ``ps``
    lists them now: each program leads a group of its own, and every
    member is tagged as the Mirage process whose program leads it. A
    group led by a process that started at another time
    (``HOST_START_SLACK_SECONDS``) is left out: the program's pid went
    to another program. Mirrors TypeScript's ``scanHost``.

    Args:
        groups (Mapping[int, tuple[str, float]]): each program's pid,
            which is its group's, the tag of the Mirage process it is
            and when it started, in epoch seconds.

    Raises:
        OSError: the host has no ``ps``.
    """
    if not groups or sys.platform == "win32":
        return []
    found: list[tuple[int, MachineProcess]] = []
    reused: set[int] = set()
    text = await _ps(
        "-A",
        "-o",
        "pid=,ppid=,pgid=,stat=,lstart=,%cpu=,%mem=,rss=,vsz=,time=,args=",
    )
    for line in text.splitlines():
        fields = line.split(None, 14)
        if len(fields) < 14 or not fields[2].isdigit():
            continue
        group = int(fields[2])
        held = groups.get(group)
        if held is None:
            continue
        tag, began = held
        try:
            started = _lstart(" ".join(fields[4:9]))
        except ValueError as exc:
            logger.debug("process %s: no start: %s", fields[0], exc)
            continue
        pid = int(fields[0])
        if pid == group and abs(started - began) > HOST_START_SLACK_SECONDS:
            reused.add(group)
        found.append(
            (
                group,
                MachineProcess(
                    tag,
                    pid,
                    int(fields[1]),
                    started,
                    fields[14] if len(fields) > 14 else "",
                    HOST_STATES.get(fields[3][0], fields[3][0]),
                    usage=_host_usage(fields[9:14]),
                ),
            )
        )
    return [row for group, row in found if group not in reused]


async def host_resources(machine: str, cpu: bool) -> MachineResources:
    """What the host holds now, through the line its system answers
    (``resources_line``, or ``darwin_resources_line`` on a Mac). Mirrors
    TypeScript's ``hostResources``.

    Args:
        machine (str): the host, as ``ps`` shows it.
        cpu (bool): read the processors' time and the process counts.

    Raises:
        OSError: the host has no such line to run.
    """
    if sys.platform == "win32":
        raise OSError("this host says nothing of its resources")
    darwin = sys.platform == "darwin"
    line = darwin_resources_line(cpu) if darwin else resources_line(cpu)
    shell = await asyncio.create_subprocess_exec(
        "/bin/sh",
        "-c",
        line,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={**os.environ, "LC_ALL": "C"},
    )
    out, _ = await shell.communicate()
    text = out.decode(errors="replace")
    if darwin:
        return parse_darwin_resources(text, machine)
    return parse_resources(text, machine)


async def signal_host(target: MachinePid, signum: int) -> bool:
    """Send ``signum`` to the host process ``target`` names, as ``kill``
    sent it, while its pid still names the process that started then, to
    the second ``ps`` shows (``HOST_START_SLACK_SECONDS``). Mirrors
    TypeScript's ``signalHost``.

    Args:
        target (MachinePid): the process.
        signum (int): the signal.

    Returns:
        bool: True once sent; False when no such process runs.

    Raises:
        OSError: the host has no ``ps``, or refused the signal.
    """
    native = host_signal(signum)
    if sys.platform == "win32" or native is None:
        return False
    started = await _started_at(target.pid)
    if (
        started is None
        or abs(started - target.started) > HOST_START_SLACK_SECONDS
    ):
        return False
    try:
        os.kill(target.pid, native)
    except ProcessLookupError:
        return False
    return True


async def stop_host_run(
    machine_pid: MachinePid, seen_at: float | None, signum: int
) -> bool:
    """Stop a host program a lapsed workspace left, the one its process
    record names on this host: its process group gets ``signum``, then
    KILL after ``STOP_GRACE_SECONDS``. Mirrors TypeScript's
    ``stopHostRun``.

    It is reached only while its PID still names a process started when
    the program did, to the second ``ps`` shows, so a PID the host
    reused is left alone. A PID that names no process may still name the
    program's group, whose leader exited before the programs it started.
    That group is the program's while one of its members started by the
    last time the group was known to be: when the leader exited
    (``exited``), else when its workspace last vouched for the process
    (``seen_at``), with the leader still unreaped.
    The host gives no new process the id of a group that has members,
    and hands a number out again only after a full round of the others,
    so a group that took the id later has only members started since.
    One none of whose members proves it is not reached: its members may
    all have started since, the run's descendants, so its record stays.
    A group this workspace may not signal is not reached while its
    leader still runs (macOS answers EPERM for one that only exited
    unreaped).

    Args:
        machine_pid (MachinePid): the program's pid and start, and when
            it exited, if it did.
        seen_at (float | None): when its workspace last vouched for it.
        signum (int): the first signal.

    Returns:
        bool: True once the program is stopped or gone; False when this
        workspace cannot reach it.
    """
    pid, recorded = machine_pid.pid, machine_pid.started
    if sys.platform == "win32":
        return False
    try:
        started = await _started_at(pid)
        members = await _group_started(pid) if started is None else []
    except (OSError, ValueError) as exc:
        logger.debug("process %d not checked: %s", pid, exc)
        return False
    if started is not None:
        if abs(started - recorded) > HOST_START_SLACK_SECONDS:
            return True
    else:
        if not members:
            return True
        known = (
            machine_pid.exited if machine_pid.exited is not None else seen_at
        )
        if known is None or not any(
            start <= known + HOST_START_SLACK_SECONDS for start in members
        ):
            return False
    try:
        os.killpg(pid, _nearest_signal(signum))
        async with asyncio.timeout(STOP_GRACE_SECONDS):
            while True:
                await asyncio.sleep(STOP_POLL_SECONDS)
                os.killpg(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return await _started_at(pid) is None
    except TimeoutError:
        logger.debug("process group %d outlived signal %d", pid, signum)
    try:
        os.killpg(pid, 9)
    except ProcessLookupError:
        logger.debug("process group %d has already exited", pid)
    except PermissionError:
        return await _started_at(pid) is None
    return True


async def read_into(stream: asyncio.StreamReader, sink: OutputFn) -> None:
    """Read a program's output to its end, handing each chunk to
    ``sink`` as it arrives.

    Args:
        stream (asyncio.StreamReader): the program's stdout or stderr.
        sink (OutputFn): where each chunk goes.
    """
    while chunk := await stream.read(STREAM_LIMIT):
        await sink(chunk)


class _ExitWatch(asyncio.subprocess.SubprocessStreamProtocol):
    """A child's stream protocol that also says when the child exits:
    ``Process.wait`` answers only once every pipe closed, which a program
    the child started may hold open long after.

    Args:
        exited (Callable[[], None] | None): called once the child exits.
        limit (int): what each pipe's reader buffers.
        loop (asyncio.AbstractEventLoop): the child's loop.
    """

    def __init__(
        self,
        exited: Callable[[], None] | None,
        limit: int,
        loop: asyncio.AbstractEventLoop,
    ) -> None:
        super().__init__(limit=limit, loop=loop)
        self._exited = exited

    def process_exited(self) -> None:
        super().process_exited()
        if self._exited is not None:
            self._exited()


async def _spawn(
    executable: str,
    args: list[str],
    *,
    stdin: int,
    stderr: int,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    exited: Callable[[], None] | None = None,
    pass_fds: tuple[int, ...] = (),
) -> tuple[
    asyncio.subprocess.Process,
    asyncio.SubprocessTransport,
    asyncio.CancelledError | None,
]:
    """Start a child leading a process group of its own, keeping the
    transport that closes our ends of its pipes (``stop_tree``), and the
    cancel that arrived while it started, if one did. One in or from a
    ``SERVED`` folder starts through the packaged ``exec.sh``.

    The child runs its program before asyncio has connected its pipes,
    and a cancel during that wait has asyncio kill the child outright,
    so a signal the program handles never reaches it and its runner
    never learns how it ended. That wait runs to its end instead, and
    the caller stops the child as it stops one cancelled while running.
    The start runs eagerly, so the child forks before anything else on
    the loop runs, as an awaited start does.
    A cancel before the child exists, during the interpreter check,
    raises at once, and so does one whose start failed.

    Args:
        executable (str): the program.
        args (list[str]): arguments after the executable.
        stdin (int): ``asyncio.subprocess.PIPE`` or ``DEVNULL``.
        stderr (int): ``asyncio.subprocess.PIPE`` or ``DEVNULL``.
        cwd (str | None): the working directory; None keeps this
            process's.
        env (dict[str, str] | None): the whole environment; None
            inherits this process's.
        exited (Callable[[], None] | None): called the moment the child
            exits, which ``wait`` answers only once its pipes closed.
        pass_fds (tuple[int, ...]): descriptors the child inherits as
            they are numbered here.
    """
    if sys.platform != "win32" and (
        _served(executable) or (cwd is not None and _served(cwd))
    ):
        await asyncio.to_thread(_check_interpreter, executable, cwd)
        script = os.path.join(os.path.dirname(__file__), "exec.sh")
        args = [script, cwd or ".", executable, *args]
        executable, cwd = "/bin/sh", None
    loop = asyncio.get_running_loop()
    starting = asyncio.Task(
        loop.subprocess_exec(
            lambda: _ExitWatch(exited, limit=STREAM_LIMIT, loop=loop),
            executable,
            *args,
            cwd=cwd,
            env=env,
            stdin=stdin,
            stdout=asyncio.subprocess.PIPE,
            stderr=stderr,
            start_new_session=True,
            pass_fds=pass_fds,
        ),
        loop=loop,
        eager_start=True,
    )
    cancel: asyncio.CancelledError | None = None
    while not starting.done():
        try:
            await asyncio.wait([starting])
        except asyncio.CancelledError as exc:
            cancel = exc
    if cancel is not None and starting.exception() is not None:
        raise cancel
    transport, protocol = starting.result()
    process = asyncio.subprocess.Process(transport, protocol, loop)
    return process, transport, cancel


def _extra_channel(
    extra_input: tuple[str, bytes] | None, args: list[str]
) -> tuple[list[str], tuple[int, ...]]:
    """``args`` with the flag naming a pipe the child reads the data from,
    and that pipe's read end for the child to inherit; the caller closes
    it once the child started. A thread writes the data, so data larger
    than the pipe holds never blocks the loop.

    Args:
        extra_input (tuple[str, bytes] | None): the flag the path follows
            and the data; None hands nothing.
        args (list[str]): the arguments after the executable.
    """
    if extra_input is None:
        return args, ()
    flag, data = extra_input
    read, write = os.pipe()
    threading.Thread(
        target=_write_all, args=(write, data), daemon=True
    ).start()
    return [f"{flag}/dev/fd/{read}", *args], (read,)


def _write_all(fd: int, data: bytes) -> None:
    try:
        with os.fdopen(fd, "wb") as pipe:
            pipe.write(data)
    except BrokenPipeError:
        logger.debug("a child closed its extra input before reading it all")


def _check_interpreter(executable: str, cwd: str | None) -> None:
    """Raise as the spawn would for a program that is no regular file, or
    a script whose ``#!`` interpreter is missing or cannot run: through
    ``exec.sh`` the shell's exec fails instead, with the shell's
    status and words. Opened without waiting, so a FIFO fails rather
    than hangs.

    Args:
        executable (str): the program.
        cwd (str | None): where it starts, which a relative path names
            from; None for this process's.
    """
    base = cwd or ""
    try:
        fd = os.open(
            os.path.join(base, executable), os.O_RDONLY | os.O_NONBLOCK
        )
    except OSError as exc:
        logger.debug("opening %s failed: %r", executable, exc)
        return
    try:
        regular = stat.S_ISREG(os.fstat(fd).st_mode)
        head = os.read(fd, 256) if regular else b""
    except OSError as exc:
        logger.debug("reading %s's first line failed: %r", executable, exc)
        return
    finally:
        os.close(fd)
    if not regular:
        raise PermissionError(
            errno.EACCES, os.strerror(errno.EACCES), executable
        )
    words = head[2:].split(b"\n", 1)[0].split() if head[:2] == b"#!" else []
    if not words:
        return
    interpreter = os.path.join(base, os.fsdecode(words[0]))
    if not os.path.exists(interpreter):
        raise FileNotFoundError(
            errno.ENOENT, os.strerror(errno.ENOENT), executable
        )
    if not os.access(interpreter, os.X_OK):
        raise PermissionError(
            errno.EACCES, os.strerror(errno.EACCES), executable
        )


def serve(folder: str) -> list[str]:
    """Record ``folder`` in ``SERVED`` under each name a child's path may
    give it: as given, made absolute, and with its parent's links
    resolved. Only the parent is read, never the mount itself.

    Args:
        folder (str): a host folder a kernel mount here serves.

    Returns:
        list[str]: the names added, for ``unserve`` once the mount is gone.
    """
    given = os.path.abspath(folder)
    parent, name = os.path.split(given)
    names = [given, os.path.join(os.path.realpath(parent), name)]
    SERVED.update(names)
    return names


def unserve(names: list[str]) -> None:
    """Take one mount's names out of ``SERVED``; a name another mount
    still records stays.

    Args:
        names (list[str]): what ``serve`` returned.
    """
    SERVED.subtract(names)
    for name in names:
        if SERVED[name] <= 0:
            SERVED.pop(name, None)


def _served(path: str) -> bool:
    """Whether ``path`` lies in a folder a kernel mount here serves.

    Args:
        path (str): a host path.
    """
    return any(
        path == folder or path.startswith(folder.rstrip("/") + "/")
        for folder in tuple(SERVED)
    )


def reported_state(
    result: RunAnswer, command: str, path: Sequence[str | int]
) -> str:
    """The state a machine's status command printed as JSON, at ``path``.

    Args:
        result (RunAnswer): the status command's answer.
        command (str): the command, for the message (``docker inspect``).
        path (Sequence[str | int]): the keys and indexes down to the state.

    Raises:
        RuntimeError: the command failed, or its JSON holds no state.
    """
    if result.exit_code != 0:
        said = result.stderr.decode().strip()
        raise RuntimeError(f"{command} failed: {said}")
    try:
        state = json.loads(result.stdout)
        for key in path:
            state = state[key]
    except (ValueError, LookupError, TypeError) as exc:
        raise RuntimeError(
            f"{command} returned unreadable json: {exc}"
        ) from exc
    return str(state)


def exec_args(
    head: Sequence[str],
    tail: Sequence[str],
    env: Mapping[str, str],
    cwd: str | None,
    argv: Sequence[str],
) -> list[str]:
    """A machine program's exec arguments, the same for every program that runs
    a command in a box: the program's own words, ``/`` as the working
    directory, the target or ``--``, then the command.

    A ``cwd`` runs the command there through the prelude, which exits
    126 when the box lacks it, and defers the chdir until the shell
    starts, so an agent that blocks on a chdir into a passive sshfs
    prefix still serves the mount's pipe. None runs it from ``/`` as
    given, for a helper pipe. Variables never ride the arguments, which
    every account on the host can read while the client runs: the
    command goes under ``ENV_PRELUDE``, and its input starts with them
    (``env_stdin``, ``open_program_pipe``).

    Args:
        head (Sequence[str]): the program's exec words before the working
            directory (``exec -i``, smolvm's ``machine exec --name M``).
        tail (Sequence[str]): what follows the flags: the target, or
            ``--`` where the command is a trailing var arg, so a line
            starting with a dash is not read as a flag.
        env (Mapping[str, str]): the command's environment.
        cwd (str | None): the working directory, passed through verbatim;
            None for a helper pipe.
        argv (Sequence[str]): the command.
    """
    command = (
        tuple(argv)
        if cwd is None
        else ("/bin/sh", "-c", EXEC_PRELUDE, "sh", cwd, *argv)
    )
    return [*head, "-w", "/", *tail, *env_argv(env, command)]


def env_stdin(
    env: Mapping[str, str], stdin: ByteSource | None, hold_open: bool = False
) -> ByteSource | None:
    """A run's input behind the variables ``ENV_PRELUDE`` reads first
    (``env_input``); ``stdin`` as given when ``env`` holds none.

    Args:
        env (Mapping[str, str]): the run's variables.
        stdin (ByteSource | None): the run's own input; None for none.
        hold_open (bool): with no input of its own, keep the exec's open
            after the variables until the run ends, for a client that
            fails a run whose input ends early (msb); the program then
            reads an empty pipe the machine makes.
    """
    if not env:
        return stdin
    first = env_input(env)
    if stdin is not None:
        return async_chain((first, stdin))
    if not hold_open:
        return first

    async def held() -> AsyncIterator[bytes]:
        yield first
        await asyncio.Event().wait()

    return held()


async def cwd_refusal(
    name: str, cwd: str, errors: OutputFn
) -> RunResult | None:
    """Refuse a host program whose working directory this host lacks.

    The session cwd is a workspace path; running elsewhere instead would
    point a relative path at the wrong files.

    Args:
        name (str): the program, for the message.
        cwd (str): the session's working directory.
        errors (OutputFn): where the refusal is said.
    """
    if await asyncio.to_thread(os.path.isdir, cwd):
        return None
    await errors(
        f"{name}: the working directory {cwd} is not on this host\n".encode()
    )
    return RunResult(exit_code=CANNOT_EXECUTE_STATUS)


def kill_tree(process: asyncio.subprocess.Process, signum: int = 9) -> None:
    """Signal a child and everything it started: its process group.

    Windows has no process group to signal, and no signal but a kill, so
    only the child goes there, killed. A group whose members have all
    exited but are not yet reaped answers EPERM on macOS where Linux
    answers ESRCH; either way nothing in it is left to signal.

    Args:
        process (asyncio.subprocess.Process): a child ``run_program`` started.
        signum (int): the signal, KILL (9) by default.
    """
    if sys.platform == "win32":
        if process.returncode is None:
            process.kill()
        return
    try:
        os.killpg(process.pid, _nearest_signal(signum))
    except (ProcessLookupError, PermissionError):
        logger.debug("process group %d has already exited", process.pid)


async def end_tree(
    process: asyncio.subprocess.Process,
    signum: int,
    runner: ProcessHandle | None = None,
) -> None:
    """Signal a child's process group and give the group
    ``STOP_GRACE_SECONDS`` to end, reading and dropping the child's
    output meanwhile, so a handler that writes is not held on a full
    pipe. The grace is the group's: a descendant still handling the
    signal after the child exited keeps it, unless a KILL reaches the
    runner first. What is left after it is the caller's to kill
    (``stop_tree``). Mirrors TypeScript's ``endTree``.

    Args:
        process (asyncio.subprocess.Process): a child ``run_program`` started,
            with nothing else reading its output.
        signum (int): the signal.
        runner (ProcessHandle | None): the runner the signal stopped,
            whose KILL ends the grace.
    """
    kill_tree(process, signum)
    drops = [
        asyncio.create_task(_drop(stream))
        for stream in (process.stdout, process.stderr)
        if stream is not None
    ]
    try:
        async with asyncio.timeout(STOP_GRACE_SECONDS):
            while runner is None or runner.signal != 9:
                if sys.platform == "win32":
                    if process.returncode is not None:
                        return
                else:
                    try:
                        os.killpg(process.pid, 0)
                    except (ProcessLookupError, PermissionError):
                        return
                await asyncio.sleep(STOP_POLL_SECONDS)
    except TimeoutError:
        logger.debug(
            "process group %d outlived signal %d", process.pid, signum
        )
    finally:
        for drop in drops:
            drop.cancel()
        await asyncio.gather(*drops, return_exceptions=True)


async def _drop(stream: asyncio.StreamReader) -> None:
    """Read a stream to its end, keeping nothing.

    Args:
        stream (asyncio.StreamReader): a child's output.
    """
    while await stream.read(STREAM_LIMIT):
        pass


def stop_tree(
    process: asyncio.subprocess.Process,
    transport: asyncio.SubprocessTransport,
) -> None:
    """Kill a child's tree and close our ends of its pipes, which a
    descendant that left the group (a session of its own) survives the
    kill holding. Mirrors TypeScript's ``stopTree``.

    Args:
        process (asyncio.subprocess.Process): a child ``run_program`` started.
        transport (asyncio.SubprocessTransport): the child's transport.
    """
    kill_tree(process)
    transport.close()


async def close_children(children: Children) -> None:
    """Kill every child still running, so none outlives the workspace.

    Each child's pipes are closed on our side too, so a descendant that
    left the group cannot hold the close open. Only a child on the
    closing loop is waited for. One a sync ``with`` block left running
    belongs to the loop that block exits inside, which runs nothing
    until the close returns; that loop closes its pipes and reaps it
    once it runs again.

    Args:
        children (Children): a runtime's running children.
    """
    running = list(children.items())
    loop = asyncio.get_running_loop()
    for child, (transport, owner) in running:
        if owner is loop:
            stop_tree(child, transport)
            continue
        kill_tree(child)
        if not owner.is_closed():
            owner.call_soon_threadsafe(transport.close)
    await asyncio.gather(
        *(child.wait() for child, (_, owner) in running if owner is loop)
    )


async def open_program_pipe(
    executable: str,
    args: list[str],
    extra_input: tuple[str, bytes] | None = None,
    env: Mapping[str, str] | None = None,
) -> MachinePipe:
    """Hold a byte transport to a machine helper until stopped.

    The tail of what the helper says on stderr is kept for
    ``diagnostic``, so a mount that fails can say why. Stopping ends
    the helper's input; one that has not closed 0.1 s later, or whose
    stop is cancelled first, loses its process group and our ends of its
    pipes, which output nobody read would otherwise hold open.

    Args:
        executable (str): the provider's program.
        args (list[str]): arguments starting a foreground helper.
        extra_input (tuple[str, bytes] | None): a flag and data the helper
            reads from the path that flag names, as for ``run_program``.
        env (Mapping[str, str] | None): the variables a command under
            ``ENV_PRELUDE`` reads first, written ahead of anything else;
            None for none.
    """
    first = env_input(env) if env else b""
    args, handed = _extra_channel(extra_input, args)
    try:
        child, transport, cancel = await _spawn(
            executable,
            args,
            stdin=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            pass_fds=handed,
        )
    finally:
        for fd in handed:
            os.close(fd)
    if cancel is not None:
        stop_tree(child, transport)
        await child.wait()
        raise cancel
    assert child.stdin is not None and child.stdout is not None
    if first:
        child.stdin.write(first)
    said = bytearray()

    async def keep_tail() -> None:
        assert child.stderr is not None
        try:
            while chunk := await child.stderr.read(STREAM_LIMIT):
                said.extend(chunk)
                del said[:-PIPE_DIAGNOSTIC_BYTES]
        except Exception:
            logger.debug("%s helper stderr closed", executable, exc_info=True)

    draining = asyncio.create_task(keep_tail(), context=Context())

    async def diagnostic() -> str:
        if not draining.done():
            try:
                await asyncio.wait_for(
                    asyncio.shield(draining), PIPE_DIAGNOSTIC_WAIT_SECONDS
                )
            except TimeoutError:
                logger.debug("%s helper is still running", executable)
        return said.decode(errors="replace").strip()

    async def stop() -> None:
        assert child.stdin is not None
        child.stdin.close()
        try:
            await asyncio.wait_for(child.wait(), 0.1)
        except TimeoutError:
            stop_tree(child, transport)
        except asyncio.CancelledError:
            stop_tree(child, transport)
            raise
        await child.wait()
        draining.cancel()
        await asyncio.gather(draining, return_exceptions=True)

    return MachinePipe(child.stdout, child.stdin, stop, diagnostic)
