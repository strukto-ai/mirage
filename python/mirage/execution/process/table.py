import asyncio
import errno
import logging
from collections.abc import Awaitable, Callable
from concurrent.futures import Future
from functools import partial
from threading import RLock

from mirage.execution.constants import (
    HISTORY_MAX_RECORDS,
    HISTORY_SECONDS,
    LOCAL_MACHINE,
)
from mirage.execution.process.config import ProcessPermissions
from mirage.execution.process.constants import FIRST_PID, KEPT_SIGNALS
from mirage.execution.process.handle import ExecutionBind, ProcessHandle
from mirage.execution.process.session import SessionProcesses
from mirage.execution.process.types import (
    PLAIN_TRAITS,
    Process,
    ProcessRunner,
    ProcessState,
    ProcessTraits,
)
from mirage.execution.types import (
    LineId,
    MachineName,
    MachineResources,
    ProcessId,
)
from mirage.shell.constants import (
    SIGCHLD,
    SIGCONT,
    SIGHUP,
    SIGINT,
    SIGKILL,
    SIGSTOP,
)
from mirage.types import PathSpec, ProcessScope, under_ceiling
from mirage.utils.clock import system_now

logger = logging.getLogger(__name__)


def _deliver(handle: ProcessHandle, signal: int) -> None:
    """Deliver a signal to one runner of a group: one that ignores it
    hands it to the program it runs right now, any other stops with it.

    Args:
        handle (ProcessHandle): the runner.
        signal (int): the signal.
    """
    if signal in handle.ignores:
        handle.interrupt(signal)
    else:
        handle.terminate(signal, children=False)


class ProcessTable:
    """Own live runners independently of shell job-table membership.

    IDs are workspace-local and never reused. For now one daemon runs a
    workspace at a time, the one holding its lease, and numbers its pids
    on from the highest the workspace's store recorded
    (``continue_after``). Exited runners leave this live registry;
    holders of their handles retain the final result.

    Args:
        workspace_id (str): the workspace whose pids these are.
        machine (MachineName): where a process runs unless its caller
            names another, the workspace's own machine.
        bind (ExecutionBind | None): runs each process under its host's
            execution context; None runs its body as supplied.
        changed (Callable[[], None] | None): called once a runner is
            started, so whoever publishes the live runners knows to.
        now (Callable[[], float]): the epoch seconds a process starts
            at, which ``ps`` shows; the running workspace's system time
            by default.
        ended (Callable[[Process], None] | None): told each process's
            record as it ends.
        note (Callable[[Process], None] | None): told each process's
            record as it starts and each time it changes, as the
            workspace's store keeps it.
    """

    def __init__(
        self,
        workspace_id: str = "",
        machine: MachineName = LOCAL_MACHINE,
        bind: ExecutionBind | None = None,
        changed: Callable[[], None] | None = None,
        now: Callable[[], float] = system_now,
        ended: Callable[[Process], None] | None = None,
        note: Callable[[Process], None] | None = None,
    ) -> None:
        self.workspace_id = workspace_id
        self._note = note
        self.machine = machine
        self._now = now
        self._bind = bind
        self._changed = changed
        self._ended_hook = ended
        self._next_pid = FIRST_PID
        self._live: dict[int, tuple[int, ProcessHandle]] = {}
        self._ended: dict[int, tuple[int, Process]] = {}
        self._ancestors: dict[int, tuple[int, ...]] = {}
        self._generations: dict[str, int] = {}
        self._lock = RLock()
        self._stopped = False
        # What ``kill -STOP`` holds, by pid, each done at the
        # ``kill -CONT``, and the signal each was sent meanwhile.
        self._pauses: dict[int, Future[None]] = {}
        self._held_signals: dict[int, tuple[int, bool, bool]] = {}
        # What delivers the INT a shell holds while it waits for a child, by
        # the shell's pid.
        self._interrupts: dict[int, Callable[[], bool]] = {}
        # The host's ceiling on any session's limit, a lifted one
        # included, whatever profile, snapshot or store set it.
        self.ceiling: int | None = None
        # Brings the table in step with what each machine runs now: the
        # processes a scan finds there join it, and leave once a scan no
        # longer sees them. The workspace sets it, since it holds the
        # machines.
        self.scanner: Callable[[str | None], Awaitable[None]] | None = None
        # Sends a signal to a process that is a program on a machine as
        # ``kill`` sent it, answering whether it ran, or None for a
        # process Mirage stops itself. The workspace sets it.
        self.sender: (
            Callable[[ProcessHandle, int], Awaitable[bool] | None] | None
        ) = None
        # The machines the workspace runs programs on, by id as ``ps``
        # shows them, and what one of them holds now.
        self.machine_names: Callable[[], list[str]] | None = None
        self.machine_resources: (
            Callable[[str, bool], Awaitable[MachineResources]] | None
        ) = None
        # What a machine's provider calls it, kept on each process that
        # starts there. The workspace sets it.
        self.machine_instance: Callable[[MachineName], str] | None = None

    def start(
        self,
        *,
        session_id: str,
        command: str,
        cwd: PathSpec,
        run: ProcessRunner,
        parent: int | None = None,
        limit: int | None = None,
        line: LineId | None = None,
        started: Callable[[ProcessHandle], None] | None = None,
        ignores: frozenset[int] = frozenset(),
        pid: int | None = None,
        own_group: bool = False,
        machine: MachineName | None = None,
        program: bool = False,
        one_command: bool = False,
        program_ignores: frozenset[int] = frozenset(),
        background: bool = False,
        awaited: bool = False,
        stdin: int | None = None,
        fd: dict[int, int] | None = None,
        argv: tuple[int, ...] = (),
        traits: ProcessTraits = PLAIN_TRAITS,
    ) -> ProcessHandle:
        """Track a runner; its caller owns admission before command effects.

        Args:
            session_id (str): owner session, never a profile label.
            command (str): display text, never parsed by this layer.
            cwd (PathSpec): working directory at launch.
            run (ProcessRunner): asynchronous execution and cleanup.
            parent (int | None): the pid of the runner this one is a
                child of.
            limit (int | None): the most runners the session may hold,
                this one included, held under ``ceiling``; None for no
                cap. Stopping runners count until they finish cleanup and
                leave the live registry. A process a scan found on a
                machine (no program, a machine pid) counts against its
                machine's own limits, not this one.
            line (LineId | None): the line the runner runs for; None
                takes its parent's.
            started (Callable[[ProcessHandle], None] | None): what the
                caller sets up from the process before its runner runs
                (the session's ``$$``, the shell its programs run in). A
                caller that passes it has nothing left to do first, so
                the runner then starts at once, eagerly, unless a runner
                started before it has yet to begin: runners begin in the
                order they were started, so none started later runs ahead
                of one started before it. Without it the runner starts on
                the loop's next turn.
            ignores (frozenset[int]): the signals the runner ignores,
                which stop neither it nor what it started.
            pid (int | None): the pid to run under, a session's ``$$``
                that each of its lines takes in turn; a fresh one when
                None or when a live runner holds it.
            own_group (bool): lead a process group of its own, as
                timeout's command does, instead of joining its parent's.
            machine (MachineName | None): where its program runs; None for
                the table's machine.
            program (bool): a runtime starts its program there; False
                for Mirage itself.
            one_command (bool): it runs exactly one command, whose
                program it is (``ProcessHandle.take``).
            program_ignores (frozenset[int]): what that program ignores
                as well, where ``ignores`` is more than a shell's.
            background (bool): it is a background job, as what it starts
                is too.
            awaited (bool): its parent's shell waits for it as for a
                command (``ProcessHandle.awaited``).
            stdin (int | None): the pid whose stdout is its stdin.
            fd (dict[int, int] | None): the pid writing each descriptor a
                ``<( )`` gave it, by number.
            argv (tuple[int, ...]): the pids whose output became its
                arguments.
            traits (ProcessTraits): what the wrappers it runs under
                changed: its niceness, the signals it ignores as well, and
                whether it leads a group and session of its own.

        Raises:
            BlockingIOError: the session already holds ``limit``
                runners, the EAGAIN fork(2) answers at ``ulimit -u``.
            asyncio.CancelledError: the parent is stopping; a killed
                process never forks, so the fork ends it as its kill
                does, a turn before the cancel ``terminate`` queued.
            RuntimeError: the parent has exited or is not in the table.
        """
        with self._lock:
            if self._stopped:
                raise RuntimeError("process table is stopped")
            above = self._live.get(parent) if parent is not None else None
            if (
                above is not None
                and above[1].record.state == ProcessState.STOPPING
            ):
                # A killed process never forks: the cancel terminate queued.
                raise asyncio.CancelledError
            limit = under_ceiling(limit, self.ceiling)
            if (
                limit is not None
                and sum(
                    1
                    for _, handle in self._live.values()
                    if handle.record.session_id == session_id
                    and (
                        handle.record.program
                        or handle.record.machine_pid is None
                    )
                )
                >= limit
            ):
                raise BlockingIOError(
                    errno.EAGAIN, "Resource temporarily unavailable"
                )
            if pid is None or pid in self._live:
                pid = self._next_pid
            self._next_pid = max(self._next_pid, pid + 1)
            if parent is not None and (
                above is None or above[1].record.state != ProcessState.RUNNING
            ):
                raise RuntimeError(
                    "parent process is no longer accepting children"
                )
            ancestry = (
                ()
                if parent is None
                else (*self._ancestors.get(parent, ()), parent)
            )
            handle = ProcessHandle(
                Process(
                    ProcessId(self.workspace_id, pid),
                    session_id,
                    line
                    if line is not None or above is None
                    else above[1].record.line,
                    parent,
                    above[1].record.group
                    if above is not None and not own_group and not traits.leads
                    else pid,
                    command,
                    cwd,
                    machine or self.machine,
                    self._now(),
                    program,
                    ancestors=ancestry,
                    machine_instance=(
                        None
                        if self.machine_instance is None
                        else self.machine_instance(machine or self.machine)
                    ),
                    stdin=stdin,
                    fd=fd or {},
                    argv=argv,
                    niceness=traits.niceness,
                    leader=(
                        pid
                        if traits.leads
                        else above[1].record.leader
                        if above is not None
                        else None
                    ),
                ),
                run,
                lambda done: self._retire(done, handle),
                lambda signal: self.terminate_children(pid, signal),
                self._bind,
                ignores | traits.ignores,
                self._now,
            )
            handle.one_command = one_command
            handle.pauses = self._pauses
            handle.program_ignores = program_ignores | traits.ignores
            handle.awaited = awaited
            handle.background = background or (
                above is not None and above[1].background
            )
            eager = started is not None and not self.queued()
            self._live[pid] = (self._generations.get(session_id, 0), handle)
            self._ancestors[pid] = ancestry
        if self._note is not None:
            handle.noted = self._note
            self._note(handle.record)
        if started is not None:
            started(handle)
        handle.start(eager=eager)
        if self._changed is not None:
            self._changed()
        return handle

    @property
    def last_pid(self) -> int:
        """The highest pid handed out so far, the one before
        ``FIRST_PID`` before the first."""
        return self._next_pid - 1

    def continue_after(self, pid: int) -> None:
        """Hand out the pids that follow past ``pid``.

        The highest pid the workspace's store recorded, read once when
        this table's daemon takes the workspace's lease, so a pid another
        daemon, or this one before a restart, gave out never repeats.

        Args:
            pid (int): the highest pid already given out.
        """
        with self._lock:
            self._next_pid = max(self._next_pid, pid + 1)

    def terminate_children(self, pid: int, signal: int = 9) -> None:
        """Request cancellation of every live runner under ``pid``.

        A runner is under ``pid`` when ``pid`` is its parent or an
        ancestor further up, so grandchildren are reached after an
        intermediate runner has exited. A hangup stays in ``pid``'s
        session: a runner ``setsid`` gave a session of its own
        (``leader``), and what it started, never takes it, as a
        terminal's hangup never reaches another session.

        Args:
            pid (int): the parent or ancestor.
            signal (int): what the stop stands for, as the parent's.
        """
        with self._lock:
            live = self._live.get(pid)
            ended = self._ended.get(pid)
        own = (
            live[1].record.leader
            if live is not None
            else ended[1].leader
            if ended is not None
            else None
        )
        for child in self._under(pid):
            if signal == SIGHUP and child.record.leader != own:
                continue
            child.terminate(signal)

    async def scan(self, machine: str | None = None) -> None:
        """Bring the table in step with what each machine runs now
        (``scanner``), as ``ps`` does before it lists.

        Args:
            machine (str | None): only the machine to scan, if named.
        """
        if self.scanner is not None:
            await self.scanner(machine)

    def pause(self, handle: ProcessHandle) -> None:
        """Hold a process Mirage runs itself, and what it started, at
        their next wait, as ``kill -STOP`` holds a program.

        Args:
            handle (ProcessHandle): the process.
        """
        with self._lock:
            self._pauses.setdefault(handle.record.pid, Future())
        for member in (handle, *self._under(handle.record.pid)):
            member.show_state("T")
            member.tell_held()

    def resume(self, handle: ProcessHandle) -> int | None:
        """Let a held process go on, as ``kill -CONT`` does.

        Args:
            handle (ProcessHandle): the process.

        Returns:
            int | None: the signal it was sent while held, which it
            takes now; None for none.
        """
        held = self._resume(handle)
        return None if held is None else held[0]

    def _resume(self, handle: ProcessHandle) -> tuple[int, bool, bool] | None:
        """Let a held process go on (``resume``), with the signal it was
        sent while held and how it was sent: as one of a group, and to
        the whole group.

        Args:
            handle (ProcessHandle): the process.
        """
        pid = handle.record.pid
        with self._lock:
            paused = self._pauses.pop(pid, None)
            held = self._held_signals.pop(pid, None)
        if paused is not None:
            paused.set_result(None)
            for member in (handle, *self._under(pid)):
                member.show_state(None)
                member.tell_held()
        return held

    def hold_signal(
        self,
        handle: ProcessHandle,
        signal: int,
        group: bool = False,
        whole: bool = False,
    ) -> bool:
        """Keep a signal for a held process, which takes it when it goes
        on, as it was sent: only KILL ends a stopped program.

        Args:
            handle (ProcessHandle): the process.
            signal (int): the signal.
            group (bool): it was sent as one of a group.
            whole (bool): it was sent to the whole group.

        Returns:
            bool: whether the process is held.
        """
        pid = handle.record.pid
        with self._lock:
            if pid not in self._pauses:
                return False
            self._held_signals[pid] = (signal, group, whole)
            return True

    def send(
        self, handle: ProcessHandle, signal: int
    ) -> Awaitable[bool] | None:
        """Send a signal to a program on a machine as ``kill`` sent it
        (``sender``): what it does with it is its own, and it ends when
        it exits.

        Args:
            handle (ProcessHandle): the runner.
            signal (int): the signal.

        Returns:
            Awaitable[bool] | None: whether it ran, once sent; None for a
            runner Mirage stops itself (``deliver``).
        """
        if self.sender is None or signal in handle.ignores:
            return None
        return self.sender(handle, signal)

    async def signal(
        self, handle: ProcessHandle, signal: int, group: bool = False
    ) -> bool:
        """Signal one process, the one way ``kill`` and ``timeout`` do: a
        program on a machine gets it as sent, and what Mirage runs itself
        does what the signal does (``_signal_own``).

        Args:
            handle (ProcessHandle): the process.
            signal (int): the signal; 0 only probes.
            group (bool): it gets the signal as one of a group would.

        Returns:
            bool: whether the process was there to signal.
        """
        sending = None if signal == 0 else self.send(handle, signal)
        if sending is not None:
            return await sending
        found = self._signal_own(handle, signal, group)
        if signal in (SIGSTOP, SIGCONT) and not group:
            await self._signal_stages(handle, signal)
        return found

    async def _signal_stages(self, handle: ProcessHandle, signal: int) -> None:
        """Send STOP or CONT to the programs on machines that are the
        stages of a background pipeline, which no gate of Mirage's holds:
        bash stops every stage of such a job, and of a subshell job only
        the subshell.

        Args:
            handle (ProcessHandle): the pipeline's process.
            signal (int): the signal.
        """
        sends = [
            sending
            for stage in handle.stages
            if (sending := self.send(stage, signal)) is not None
        ]
        for sent in await asyncio.gather(*sends, return_exceptions=True):
            if isinstance(sent, Exception):
                logger.debug("signal %d not sent: %s", signal, sent)

    def _signal_own(
        self,
        handle: ProcessHandle,
        signal: int,
        group: bool,
        whole: bool = False,
    ) -> bool:
        """What a signal does to a process Mirage runs itself. It pauses
        at STOP and goes on at CONT, taking then the signal it was sent
        while paused as it was sent, since only KILL ends a stopped
        program; a kept
        signal leaves it as it is, and any other stops it unless the shell
        running a statement in it traps or ignores it (``catcher``), or
        takes it to run its EXIT action first (``exit_catcher``), which
        a KILL to it or a shell above it cuts short. An INT waits for
        the child the shell waits for (``_hold_interrupt``). One of
        a group
        leaves what it started to their own delivery and, if it ignores
        the signal, hands it to the program it runs right now
        (``_deliver``); one signalled alone stops what it started too,
        and if it ignores the signal nothing happens. A signal sent to
        the whole group (``killpg``) reaches the program its shell runs
        right now even when the shell traps it, as that program, a child
        in the same group, takes the signal at its default.

        Args:
            handle (ProcessHandle): the process.
            signal (int): the signal.
            group (bool): it gets the signal as one of a group would.
            whole (bool): the whole group gets it, the program the
                process runs right now included.

        Returns:
            bool: whether the process was there to signal.
        """
        if signal in KEPT_SIGNALS:
            # A kept signal the shell traps runs its action all the same
            # (``trap ... WINCH``), CONT going on as well; STOP is never
            # caught, and CHLD only for a child that ended.
            if signal not in (0, SIGSTOP, SIGCHLD) and handle.catcher:
                handle.catcher(signal, handle.record.pid)
            if signal == SIGSTOP:
                self.pause(handle)
            elif signal == SIGCONT:
                held = self._resume(handle)
                if held is not None:
                    return self._signal_own(handle, *held)
            return True
        if signal != SIGKILL and self.hold_signal(
            handle, signal, group, whole
        ):
            return True
        catcher = handle.catcher
        if signal != SIGKILL and catcher is not None:
            # A shell's ignore of a signal its process ignores anyway
            # leaves it to that, a group's included.
            caught = catcher(signal, handle.record.pid)
            if caught and whole:
                handle.interrupt(signal)
            if caught or (caught is False and signal not in handle.ignores):
                return True
        if signal == SIGINT and self._hold_interrupt(handle, group, whole):
            return True
        ending = handle.exit_catcher
        if (
            signal != SIGKILL
            and signal not in handle.ignores
            and ending is not None
            and ending(signal, handle.record.pid)
        ):
            # The shell leaves at once: the program it runs right now
            # stops, the shells it started go on.
            handle.exiting = True
            handle.interrupt(signal)
            return True
        if signal == SIGKILL:
            # KILL waits for no cleanup: a shell under this one running its
            # EXIT action stops with it.
            for child in self._under(handle.record.pid):
                if child.exiting:
                    child.terminate(SIGKILL)
        if group:
            _deliver(handle, signal)
            found = True
        else:
            found = signal in handle.ignores or handle.terminate(
                signal, children=handle.record.parent is not None
            )
        self.resume(handle)
        return found

    async def signal_group(self, group_id: int, signal: int) -> bool:
        """Signal every live runner of a process group, as killpg(2)
        does. The machines are scanned first, so what a program started
        there is in the group.

        Args:
            group_id (int): the group.
            signal (int): the signal; 0 only probes.

        Returns:
            bool: whether the group had a live runner.
        """
        await self.scan()
        members = self._members(group_id)
        await self.signal_members(members, signal)
        return bool(members)

    async def signal_members(
        self, members: list[ProcessHandle], signal: int
    ) -> None:
        """Signal each runner of a group: the programs on machines as
        sent, a parent before its children so a shell does not see its
        child die first, and Mirage's own at once (``_signal_own``),
        deepest first, so a native program knows the signal before the
        shell that waits for it stops. A runner that ignores it, or traps
        it, a shell, hands it to the program it runs right now, unless a
        process of that program, a child a scan found or a native program
        it started, got it as sent and answers it itself.

        Args:
            members (list[ProcessHandle]): the runners, deepest first.
            signal (int): the signal; 0 only probes.
        """
        if signal == 0:
            return
        sending = {
            member.record.pid: self.send(member, signal)
            for member in reversed(members)
        }
        reached = {pid for pid, sent in sending.items() if sent is not None}
        for member in members:
            if member.record.pid in reached:
                continue
            took = any(
                other.record.parent == member.record.pid
                and other.record.pid in reached
                for other in members
            )
            if signal not in member.ignores or not took:
                self._signal_own(member, signal, True, whole=not took)
        await asyncio.gather(*(s for s in sending.values() if s is not None))

    def _sees(
        self,
        handle: ProcessHandle,
        session_id: str,
        scope: ProcessScope,
        generation: int,
    ) -> bool:
        entry = self._live.get(handle.record.pid)
        return (
            self._generations.get(session_id, 0) == generation
            and (
                handle.record.session_id != session_id
                or entry is None
                or entry[0] == generation
            )
            and (
                scope == "workspace" or handle.record.session_id == session_id
            )
        )

    def visible(
        self, session_id: str, permissions: ProcessPermissions
    ) -> tuple[Process, ...]:
        """The live processes a session's profile lets it see. Seeing one
        grants no output access.

        Args:
            session_id (str): the session asking.
            permissions (ProcessPermissions): what its profile grants.
        """
        with self._lock:
            generation = self._generations.get(session_id, 0)
            return tuple(
                handle.record
                for _, handle in self._live.values()
                if self._sees(handle, session_id, permissions.list, generation)
            )

    def target(
        self,
        pid: int,
        session_id: str,
        permissions: ProcessPermissions,
        generation: int | None = None,
    ) -> ProcessHandle | None:
        """The process a session names to signal.

        Args:
            pid (int): the process, by Mirage's own number for it.
            session_id (str): the session asking.
            permissions (ProcessPermissions): what its profile grants.
            generation (int | None): the session's incarnation the asker
                belongs to; None for the one now.

        Returns:
            ProcessHandle | None: the process, None for one absent or
            one the session does not see.

        Raises:
            PermissionError: the session sees it but may not stop it.
        """
        with self._lock:
            entry = self._live.get(pid)
            current = self._generations.get(session_id, 0)
            if entry is None or not self._sees(
                entry[1],
                session_id,
                permissions.list,
                current if generation is None else generation,
            ):
                return None
            if (
                permissions.kill != "workspace"
                and entry[1].record.session_id != session_id
            ):
                raise PermissionError(errno.EPERM, "Operation not permitted")
            return entry[1]

    def group(
        self,
        group_id: int,
        session_id: str,
        permissions: ProcessPermissions,
    ) -> list[ProcessHandle] | None:
        """The members of a process group a session sees, deepest first.

        Args:
            group_id (int): the group.
            session_id (str): the session asking.
            permissions (ProcessPermissions): what its profile grants.

        Returns:
            list[ProcessHandle] | None: the members, None for no member
            the session sees.

        Raises:
            PermissionError: it sees a member it may not stop.
        """
        with self._lock:
            generation = self._generations.get(session_id, 0)
            members = [
                handle
                for handle in self._members(group_id)
                if self._sees(handle, session_id, permissions.list, generation)
            ]
        if not members:
            return None
        if permissions.kill != "workspace" and any(
            handle.record.session_id != session_id for handle in members
        ):
            raise PermissionError(errno.EPERM, "Operation not permitted")
        return members

    def _members(self, group_id: int) -> list[ProcessHandle]:
        with self._lock:
            return sorted(
                (
                    handle
                    for _, handle in self._live.values()
                    if handle.record.group == group_id
                ),
                key=lambda handle: (
                    -len(self._ancestors.get(handle.record.pid, ()))
                ),
            )

    def _under(self, pid: int) -> list[ProcessHandle]:
        with self._lock:
            return [
                handle
                for _, handle in self._live.values()
                if pid in self._ancestors.get(handle.record.pid, ())
            ]

    def _awaits(self, pid: int) -> bool:
        return any(
            handle.awaited and handle.record.parent == pid
            for _, handle in self._live.values()
        )

    def _hold_interrupt(
        self, handle: ProcessHandle, group: bool, whole: bool
    ) -> bool:
        """Hold an INT sent to a shell that waits for a child, as bash does:
        the shell ends of it only if that child, or the last of a pipeline to
        end, died of one, and goes on if not (``_retire``).

        Args:
            handle (ProcessHandle): the shell's process.
            group (bool): it was sent as one of a group.
            whole (bool): it was sent to the whole group.

        Returns:
            bool: whether it is held.
        """
        pid = handle.record.pid
        with self._lock:
            if SIGINT in handle.ignores or not self._awaits(pid):
                return False
            self._interrupts[pid] = partial(
                self._signal_own, handle, SIGINT, group, whole
            )
            return True

    def _retire(self, pid: int, handle: ProcessHandle) -> None:
        with self._lock:
            entry = self._live.get(pid)
            if entry is None or entry[1] is not handle:
                return
            del self._live[pid]
            self._ended.pop(pid, None)
            self._ended[pid] = (entry[0], handle.record)
            self._prune()
            parent = handle.record.parent
            interrupt = (
                self._interrupts.pop(parent)
                if parent in self._interrupts and not self._awaits(parent)
                else None
            )
        self.resume(handle)
        if interrupt is not None and handle.record.signal == SIGINT:
            interrupt()
        if self._ended_hook is not None:
            try:
                self._ended_hook(handle.record)
            except Exception as exc:
                logger.debug("process %d: ended hook failed: %s", pid, exc)

    def for_session(
        self,
        session_id: str,
        permissions: Callable[[], ProcessPermissions] = ProcessPermissions,
    ) -> SessionProcesses:
        """What a command's handler gets of a session's processes, good for
        the session as it is now: one closed or re-profiled since sees
        nothing and starts nothing.

        Args:
            session_id (str): the session.
            permissions (Callable[[], ProcessPermissions]): what its
                profile grants, read at each use.
        """
        with self._lock:
            generation = self._generations.get(session_id, 0)

        def check_spawn() -> None:
            if self._generations.get(session_id, 0) != generation:
                raise PermissionError("process spawn is not permitted")

        def probe(pid: int) -> bool:
            granted = permissions()
            return any(
                self.target(number, session_id, granted, generation)
                is not None
                for number in self._named_by(pid, session_id, granted)
            )

        return SessionProcesses(check_spawn=check_spawn, probe=probe)

    def _named_by(
        self, pid: int, session_id: str, permissions: ProcessPermissions
    ) -> list[int]:
        """Mirage's own numbers for the processes a pid names: under
        ``FIRST_PID``, the programs the session sees that have it on
        their machines.

        Args:
            pid (int): the pid as typed.
            session_id (str): the session asking.
            permissions (ProcessPermissions): what its profile grants.
        """
        if not 0 < pid < FIRST_PID:
            return [pid]
        return [
            record.pid
            for record in self.visible(session_id, permissions)
            if record.machine_pid is not None
            and record.machine_pid.pid == pid
            and record.machine_pid.exited is None
        ]

    def revoke_session(self, session_id: str) -> None:
        """Revoke the session's views and cancel its runners.

        A closed session's ID can be reused and a replaced profile grants
        a new view, so neither may keep an entry point, or a runner admitted
        under the old grants. A runner already stopping keeps the signal
        that stops it, so what a hangup stops ends as a hangup ends it, not
        killed as its session closes.

        Args:
            session_id (str): session being closed or re-profiled.
        """
        with self._lock:
            self._generations[session_id] = (
                self._generations.get(session_id, 0) + 1
            )
        for process in self.live():
            if process.record.session_id == session_id:
                process.revoked = True
                if process.record.state != ProcessState.STOPPING:
                    process.terminate()

    def current(self, record: Process) -> bool:
        """Whether the record the table keeps under ``record``'s pid,
        live or ended, started in its session as it is now: one closed or
        re-profiled since is not, so a session that reuses the id sees
        none of its predecessor's.

        Args:
            record (Process): the process.
        """
        with self._lock:
            live = self._live.get(record.pid)
            entry = (
                (live[0], live[1].record)
                if live is not None
                else self._ended.get(record.pid)
            )
            return (
                entry is not None
                and entry[1].session_id == record.session_id
                and entry[0] == self._generations.get(record.session_id, 0)
            )

    def live(self) -> tuple[ProcessHandle, ...]:
        """Host-only inventory, including disowned and stopping runners."""
        with self._lock:
            return tuple(handle for _, handle in self._live.values())

    def records(self) -> list[Process]:
        """The records the table keeps, by pid: every live process's,
        and the newest ended ones, ``HISTORY_MAX_RECORDS`` of them for
        ``HISTORY_SECONDS`` at most. A pid a session's lines run under
        in turn keeps its latest."""
        with self._lock:
            self._prune()
            kept = {pid: record for pid, (_, record) in self._ended.items()}
            kept.update(
                (pid, handle.record) for pid, (_, handle) in self._live.items()
            )
        return [kept[pid] for pid in sorted(kept)]

    def tree(self, pid: int) -> set[int]:
        """The pid and those of every process under it the table keeps,
        live or ended. Each is found by its whole ancestry, kept for as
        long as its record is, so a process stays under an ancestor
        whose own record has gone.

        Args:
            pid (int): the process at the root.
        """
        with self._lock:
            self._prune()
            kept = self._ended.keys() | self._live.keys()
            return {pid} | {
                other
                for other in kept
                if pid in self._ancestors.get(other, ())
            }

    def _prune(self) -> None:
        """Drop the oldest ended records past the history's bounds, and
        the ancestry of each a live process does not reuse; they are kept
        in the order they ended."""
        cutoff = self._now() - HISTORY_SECONDS
        while self._ended:
            pid, (_, record) = next(iter(self._ended.items()))
            if (
                len(self._ended) <= HISTORY_MAX_RECORDS
                and (record.ended_at or 0) > cutoff
            ):
                break
            del self._ended[pid]
            if pid not in self._live:
                self._ancestors.pop(pid, None)

    def queued(self) -> bool:
        """Whether a runner that was started has yet to begin."""
        with self._lock:
            return any(not handle.begun for _, handle in self._live.values())

    async def drain(
        self, blocked: asyncio.AbstractEventLoop | None = None
    ) -> None:
        """Join managed runners before releasing their workspace resources.

        Args:
            blocked (asyncio.AbstractEventLoop | None): a loop that is
                waiting for this drain to return (a sync ``with`` block
                exiting inside it). Its runners cannot run until then, so
                they are left to unwind from their cancellation instead
                of being joined.
        """
        await asyncio.gather(
            *(
                process.join()
                for process in self.live()
                if process.task.get_loop() is not blocked
            )
        )

    def stop(self) -> None:
        """Close admission and request cancellation of all remaining runners.

        This does not join: uncooperative runners remain visible as stopping.
        """
        with self._lock:
            self._stopped = True
        errors: list[Exception] = []
        for process in self.live():
            process.revoked = True
            try:
                process.terminate()
            except Exception as exc:
                errors.append(exc)
        if errors:
            raise ExceptionGroup("process cancellation failed", errors)
