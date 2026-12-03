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
import weakref
from collections import defaultdict
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

from mirage.execution.machine.types import (
    Machine,
    MachineFinding,
    MachineProcess,
    MachineState,
    SleepState,
)
from mirage.execution.process.constants import MAX_PROCESSES
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.table import ProcessTable
from mirage.execution.process.types import Process, ProcessState
from mirage.execution.types import (
    MachineName,
    MachinePid,
    MachineResources,
    ProcessId,
)
from mirage.machine.handle import MachineHandle
from mirage.machine.registry import build_machine
from mirage.machine.types import MachineMemory
from mirage.shell.constants import CONTINUE_SIGNALS, STOP_SIGNALS
from mirage.workspace.record.types import RecordFields

logger = logging.getLogger(__name__)

# Reads what the host holds, given its id and whether to sample its
# processors.
HostResources = Callable[[str, bool], Awaitable[MachineResources]]

# The table that holds each machine handle, so a second workspace cannot
# take, and close, a handle another one runs on; a table's close lets go.
_HOLDERS: weakref.WeakKeyDictionary[
    MachineHandle, "weakref.ref[MachineTable]"
] = weakref.WeakKeyDictionary()


class MachineTable:
    """The machines one workspace runs programs on, each one's handle
    under the name ``machines:`` gives it. The workspace's own host is
    not among them: what runs there needs no handle to reach it.

    It also keeps the processes scans found (``scan``): the ones a run
    started there besides its program, each a process of the
    workspace's table while scans still see it.

    Args:
        machines (Mapping[str, MachineHandle | Mapping[str, Any]] |
            None): each machine's handle or its YAML entry, by name.
        scan_host (Callable[[Mapping[int, tuple[str, float]]],
            Awaitable[list[MachineProcess]]] | None): scans the host
            programs' process groups, given each program's pid and tag;
            None leaves the host unscanned.
        signal_host (Callable[[MachinePid, int], Awaitable[bool]] |
            None): sends a signal to a host process; None sends none.
        stop_host (Callable[[MachinePid, float | None, int],
            Awaitable[bool]] | None): stops a host program a lapsed
            workspace left; None reaches none.
        host_resources (Callable[[str, bool],
            Awaitable[MachineResources]] | None): reads what the host
            holds, given its id and whether to sample its processors;
            None reads nothing.
        host (MachineName | None): the host Mirage runs on, which every
            ``host`` machine is; None for a table that knows none.

    Raises:
        ValueError: an entry no provider builds.
    """

    def __init__(
        self,
        machines: Mapping[str, MachineHandle | Mapping[str, Any]]
        | None = None,
        scan_host: Callable[
            [Mapping[int, tuple[str, float]]],
            Awaitable[list[MachineProcess]],
        ]
        | None = None,
        signal_host: Callable[[MachinePid, int], Awaitable[bool]]
        | None = None,
        stop_host: Callable[[MachinePid, float | None, int], Awaitable[bool]]
        | None = None,
        host_resources: HostResources | None = None,
        host: MachineName | None = None,
    ) -> None:
        self._handles = {
            name: build_machine(name, spec)
            for name, spec in (machines or {}).items()
        }
        for name, handle in self._handles.items():
            held = _HOLDERS.get(handle)
            if held is not None and held() is not None:
                raise ValueError(
                    f"machine {name!r} is already in another workspace"
                )
        self._scan_host = scan_host
        self._signal_host = signal_host
        self._stop_host = stop_host
        self._host_resources = host_resources
        self._host = host
        # The processes scans found, by machine, pid and start, each
        # with the event that ends it once a scan no longer sees it and
        # the tag of the run that started it.
        self._found: dict[
            tuple[str, int, float], tuple[ProcessHandle, asyncio.Event, str]
        ] = {}
        # The runs whose program has ended that a scan has looked at
        # since, by tag; one not yet looked at is scanned once more for
        # what it left running.
        self._scanned_after_end: set[str] = set()
        # One scan at a time, so an older answer never lands after a
        # newer one and ends what the newer one found.
        self._scanning = asyncio.Lock()
        # One signal at a time on each machine, in the order they were
        # asked for, so a parent hears it before its children.
        self._signaling: defaultdict[str, asyncio.Lock] = defaultdict(
            asyncio.Lock
        )
        # The scans a run's end asked for (``ended``), and the machines
        # whose scan has not begun yet, which a later end joins.
        self._after_runs: set[asyncio.Task[None]] = set()
        self._owed: set[str] = set()
        self._closing = False

    def hold_handles(self) -> None:
        """Hold every handle for this table's workspace, once it is
        built: a workspace that failed to build holds none, and another
        cannot take one until ``close``."""
        for handle in self._handles.values():
            _HOLDERS[handle] = weakref.ref(self)

    def names(self) -> list[str]:
        """Every machine's name, in the order ``machines:`` lists them."""
        return list(self._handles)

    def handles(self) -> list[MachineHandle]:
        """Every machine's handle, in the order ``machines:`` lists them."""
        return list(self._handles.values())

    def get(self, name: str) -> MachineHandle:
        """The handle of the machine ``name`` names.

        Args:
            name (str): the machine's name under ``machines:``.

        Raises:
            ValueError: the workspace has no such machine.
        """
        handle = self._handles.get(name)
        if handle is None:
            known = ", ".join(repr(n) for n in self._handles) or "none"
            raise ValueError(
                f"unknown machine: {name!r} (workspace machines: {known})"
            )
        return handle

    def by_id(self, machine: str) -> MachineHandle | None:
        """The handle whose id is ``machine``, written ``docker:tools``.

        Args:
            machine (str): a machine name as a process record names it.
        """
        return next(
            (h for h in self._handles.values() if str(h.machine) == machine),
            None,
        )

    def instance(self, machine: MachineName) -> str:
        """What ``machine``'s provider calls it (``MachineHandle.instance``):
        the host's own name for a host machine, its name for another one
        the table holds no handle of.

        Args:
            machine (MachineName): the machine.
        """
        handle = self.by_id(str(machine))
        if handle is not None:
            return handle.instance
        if self._host is not None and machine.provider == self._host.provider:
            return self._host.name
        return machine.name

    async def resources(self, machine: str, cpu: bool) -> MachineResources:
        """What one machine holds now.

        Args:
            machine (str): its id as ``ps`` shows it, the host's among
                them.
            cpu (bool): sample its processors too.

        Raises:
            ValueError: no such machine, or a host nothing reads.
            Exception: the machine could not be reached.
        """
        handle = self.by_id(machine)
        if handle is not None:
            return await handle.resources(cpu)
        if self._host_resources is None:
            raise ValueError(f"unknown machine: {machine!r}")
        return await self._host_resources(machine, cpu)

    async def asleep(self, machine: str) -> bool:
        """Whether one machine is asleep (``MachineHandle.sleep_state``),
        told without reaching it; the host never is.

        Args:
            machine (str): its id as ``ps`` shows it.
        """
        handle = self.by_id(machine)
        return (
            handle is not None
            and await handle.sleep_state() is SleepState.ASLEEP
        )

    async def check(
        self, now: Callable[[], float], machine: str | None = None
    ) -> list[Machine]:
        """Check every machine at once, or the one ``machine`` names,
        and answer what each check found.

        Args:
            now (Callable[[], float]): the workspace's clock, which
                stamps each record when its check ends.
            machine (str | None): only the machine with this id, written
                ``docker:tools``; None for every one.
        """
        handles = [
            h
            for h in self._handles.values()
            if machine is None or str(h.machine) == machine
        ]
        return list(await asyncio.gather(*(_check(h, now) for h in handles)))

    async def doctor(self, machine: str | None = None) -> list[MachineFinding]:
        """Run the doctor on every machine at once, or on the one
        ``machine`` names, each machine's findings in turn
        (``MachineHandle.doctor``).

        Args:
            machine (str | None): only the machine with this id, written
                ``docker:tools``; None for every one.
        """
        handles = [
            h
            for h in self._handles.values()
            if machine is None or str(h.machine) == machine
        ]
        found = await asyncio.gather(*(h.doctor() for h in handles))
        return [each for findings in found for each in findings]

    async def scan(
        self,
        processes: ProcessTable,
        workspace: str,
        machines: frozenset[str] | None = None,
        wake: bool = False,
    ) -> frozenset[str]:
        """Bring ``processes`` in step with what each machine runs now.

        A machine is scanned while a run executes there or a process an
        earlier scan found there still shows, and after a run there ends
        until a scan of it answers, the host likewise. An asleep machine
        (``MachineHandle.sleep_state``) is left alone unless a run
        executes there or ``wake`` is given: its processes stay as last
        scanned, and so does what it still owes a scan. A run's first
        process is the
        Mirage process the run is, when that process is the program (a
        runtime started it) and still runs, and its machine pid is recorded.
        Every other process the run started joins the table as a process
        of its own, no program of a runtime, under the process whose machine pid
        is its parent's, else under the run's while it runs, else at the
        top, and leaves it once a scan no longer sees it. A machine that
        does not answer keeps what it showed.

        Args:
            processes (ProcessTable): the workspace's processes.
            workspace (str): the workspace's id, which each run's tag
                starts with.
            machines (frozenset[str] | None): only these machines, by id
                as ``ps`` shows them; None for every one.
            wake (bool): scan the machines asked for even when asleep,
                as a line that names them does.

        Returns:
            frozenset[str]: the machines left alone as asleep, by id.
        """
        async with self._scanning:
            live = {
                str(handle.record.id): handle for handle in processes.live()
            }
            runs = {
                str(record.id): record
                for record in processes.records()
                if record.program
            }
            ended = {tag for tag in runs if tag not in live}
            unscanned = ended - self._scanned_after_end
            still_scanned = self._scanned_after_end & ended
            found_tags = {tag for _, _, tag in self._found.values()}
            machines_to_scan = {machine for machine, _, _ in self._found}
            machines_to_scan |= {
                str(runs[tag].machine)
                for tag in unscanned
                if _reached(processes, runs[tag].machine) != processes.machine
            }
            roots: dict[MachineName, dict[int, tuple[str, float]]] = {}
            for tag, record in runs.items():
                pid = record.machine_pid
                if pid is not None and (
                    tag in live or tag in unscanned or tag in found_tags
                ):
                    roots.setdefault(_reached(processes, record.machine), {})[
                        pid.pid
                    ] = (tag, pid.started)
            reached = (
                {
                    str(_reached(processes, MachineName.parse(m)))
                    for m in machines
                }
                if machines is not None
                else set()
            )
            due = [
                handle
                for handle in self._handles.values()
                if handle.executing or str(handle.machine) in machines_to_scan
            ]
            held = {
                str(handle.machine)
                for handle in due
                if machines is not None and str(handle.machine) not in machines
            }
            asleep = (
                frozenset()
                if wake
                else await _asleep_of(
                    [
                        handle
                        for handle in due
                        if not handle.executing
                        and str(handle.machine) not in held
                    ]
                )
            )
            held |= asleep
            scans: list[
                tuple[MachineName, Awaitable[list[MachineProcess]]]
            ] = [
                (
                    handle.machine,
                    handle.status(workspace, roots.get(handle.machine, {})),
                )
                for handle in due
                if str(handle.machine) not in held
            ]
            if self._scan_host is not None:
                host = str(processes.machine)
                groups = roots.get(processes.machine, {})
                if groups or host in machines_to_scan:
                    if machines is None or host in reached:
                        scans.append(
                            (processes.machine, self._scan_host(groups))
                        )
                    else:
                        held.add(host)
            found = await asyncio.gather(
                *(scan for _, scan in scans), return_exceptions=True
            )
            # The machines that still owe a scan: those left alone, and
            # those that did not answer.
            unanswered: set[str] = set(held)
            finishing: list[ProcessHandle] = []
            for (machine, _), rows in zip(scans, found, strict=True):
                if isinstance(rows, Exception):
                    logger.debug("%s: scan failed: %s", machine, rows)
                    unanswered.add(str(machine))
                    continue
                if isinstance(rows, BaseException):
                    raise rows
                finishing.extend(
                    self._apply_scan(processes, machine, rows, live, runs)
                )
            self._scanned_after_end = still_scanned | {
                tag
                for tag in unscanned
                if str(_reached(processes, runs[tag].machine))
                not in unanswered
            }
            if finishing:
                await asyncio.wait([handle.task for handle in finishing])
            return asleep

    def ended(
        self, processes: ProcessTable, workspace: str, record: Process
    ) -> None:
        """Scan the machine a run's program ended on once more, soon, in the
        background: it is awake now, and may fall asleep before the next
        ``ps`` asks, which would then show nothing of what the run left
        running there. Only a machine that can fall asleep
        (``MachineHandle.may_sleep``) and that the run reached is asked;
        the next scan finds the rest. Runs that end before the scan
        begins share it.

        Args:
            processes (ProcessTable): the workspace's processes.
            workspace (str): the workspace's id.
            record (Process): the process that ended.
        """
        if self._closing or not record.program:
            return
        handle = self.by_id(str(record.machine))
        if handle is None or not handle.may_sleep or not handle.is_connected:
            return
        machine = str(handle.machine)
        if machine in self._owed:
            return
        self._owed.add(machine)
        task = asyncio.get_running_loop().create_task(
            self._scan_after_run(processes, workspace, machine)
        )
        self._after_runs.add(task)
        task.add_done_callback(self._after_runs.discard)

    async def _scan_after_run(
        self, processes: ProcessTable, workspace: str, machine: str
    ) -> None:
        """``ended``'s scan of one machine, which leaves it alone if it
        fell asleep meanwhile.

        Args:
            processes (ProcessTable): the workspace's processes.
            workspace (str): the workspace's id.
            machine (str): the machine, by id.
        """
        self._owed.discard(machine)
        try:
            await self.scan(processes, workspace, frozenset({machine}))
        except Exception:
            logger.debug("%s: scan after a run failed", machine, exc_info=True)

    def send(
        self, processes: ProcessTable, handle: ProcessHandle, signum: int
    ) -> Awaitable[bool] | None:
        """Send a signal to a process that is a program on a machine, or
        one a scan found, as ``kill`` sent it: what it does with it is
        its own, and it ends when it exits.

        A program no scan has placed yet is the first process its run's
        tag marks. One its machine no longer shows (it has not started
        yet, or just exited) is stopped by Mirage instead, unless the
        signal is one a process takes and goes on (WINCH, CONT, a stop).

        Args:
            processes (ProcessTable): the workspace's processes.
            handle (ProcessHandle): the process.
            signum (int): the signal.

        Returns:
            Awaitable[bool] | None: whether it ran, once sent; None for
            a process Mirage stops itself.
        """
        record = handle.record
        if record.state != ProcessState.RUNNING:
            return None
        target = record.machine_pid
        machine = _reached(processes, record.machine)
        if machine == processes.machine:
            if (
                self._signal_host is None
                or target is None
                or target.exited is not None
            ):
                return None
        elif self.by_id(str(record.machine)) is None or (
            target is None and not record.program
        ):
            return None
        return self._deliver(handle, machine, target or str(record.id), signum)

    async def _deliver(
        self,
        handle: ProcessHandle,
        machine: MachineName,
        target: str | MachinePid,
        signum: int,
    ) -> bool:
        """Send ``signum`` as ``send`` does, once. A process a scan found
        stays when its machine does not answer, for the next scan to
        settle; only one the machine no longer shows leaves.

        Args:
            handle (ProcessHandle): the process.
            machine (MachineName): where it runs.
            target (str | MachinePid): its run's tag, or its machine pid.
            signum (int): the signal.
        """
        try:
            sent = await self._signal_on(machine, target, signum)
        except Exception as exc:
            logger.debug("%s: signal %d not sent: %s", machine, signum, exc)
            if not handle.record.program:
                return False
            sent = False
        if sent:
            handle.program_signaled(signum)
            return True
        if not handle.record.program:
            self._end_found(handle)
            return False
        if signum in CONTINUE_SIGNALS or signum in STOP_SIGNALS:
            return True
        return handle.terminate(
            signum, children=handle.record.parent is not None
        )

    async def stop(
        self, processes: ProcessTable, record: RecordFields, signum: int
    ) -> bool:
        """Stop the program a lapsed workspace's process ran past the
        workspace: a host program by its pid when it ran on this host, a
        machine's run through the machine it ran on, by its process's tag.

        Args:
            processes (ProcessTable): this workspace's table.
            record (RecordFields): the process, as its workspace published
                it.
            signum (int): the first signal.

        Returns:
            bool: True once this workspace reached the program and it was
            stopped; False leaves it to a workspace that reaches its own.
        """
        machine, pid = record.get("machine"), record.get("pid")
        found, seen = record.get("machine_pid"), record.get("seen_at")
        if not isinstance(pid, int):
            return False
        host = processes.machine
        if (
            isinstance(machine, str)
            and machine.startswith(f"{host.provider}:")
            and record.get("machine_instance") == host.name
            and isinstance(found, dict)
        ):
            if self._stop_host is None:
                return False
            return await self._stop_host(
                MachinePid(found["pid"], found["started"], found["exited"]),
                seen,
                signum,
            )
        handle = self.by_id(machine) if isinstance(machine, str) else None
        if handle is None:
            return False
        return await handle.stop(
            str(ProcessId(processes.workspace_id, pid)),
            signum,
            MachinePid(found["pid"], found["started"], found["exited"])
            if isinstance(found, dict)
            else None,
        )

    async def _signal_on(
        self, machine: MachineName, target: str | MachinePid, signum: int
    ) -> bool:
        """Send ``signum`` to one process on ``machine``.

        Args:
            machine (MachineName): where it runs.
            target (str | MachinePid): its run's tag, or its machine pid.
            signum (int): the signal.
        """
        async with self._signaling[str(machine)]:
            handle = self.by_id(str(machine))
            if handle is not None:
                return await handle.signal(target, signum)
            if self._signal_host is None or not isinstance(target, MachinePid):
                return False
            return await self._signal_host(target, signum)

    def _apply_scan(
        self,
        processes: ProcessTable,
        machine: MachineName,
        rows: list[MachineProcess],
        live: dict[str, ProcessHandle],
        runs: dict[str, Process],
    ) -> list[ProcessHandle]:
        """Bring the table in step with one machine's scan, answering
        the processes it no longer shows, now ending. A run of another
        machine entry is left out: two entries that reach one machine
        both see its processes, which are the other run's.

        Args:
            processes (ProcessTable): the workspace's processes.
            machine (MachineName): the machine scanned.
            rows (list[MachineProcess]): what the scan found.
            live (dict[str, ProcessHandle]): the live processes, by tag.
            runs (dict[str, Process]): the programs' processes the
                table keeps, ended ones included, by tag.
        """
        seen: set[tuple[str, int, float]] = set()
        tagged: dict[str, list[MachineProcess]] = {}
        for row in rows:
            tagged.setdefault(row.tag, []).append(row)
        for tag, run in tagged.items():
            handle = live.get(tag)
            owner = handle.record if handle is not None else runs.get(tag)
            if (
                owner is not None
                and _reached(processes, owner.machine) != machine
            ):
                continue
            pids = {row.pid for row in run}
            placed: dict[int, int] = {}
            if (
                handle is not None
                and handle.record.program
                and _reached(processes, handle.record.machine) == machine
            ):
                root = _program_row(run, pids, handle.record.machine_pid)
                if root is not None:
                    handle.show_state(root.state)
                    handle.show_usage(root.usage)
                    placed[root.pid] = handle.record.pid
                    known = handle.record.machine_pid
                    if known is None or known.pid != root.pid:
                        handle.set_machine_pid(
                            MachinePid(root.pid, root.started)
                        )
            waiting = [row for row in run if row.pid not in placed]
            while waiting:
                left = {row.pid for row in waiting}
                ready = [row for row in waiting if row.ppid not in left]
                for row in ready or waiting:
                    parent = placed.get(row.ppid)
                    if parent is None and handle is not None:
                        parent = handle.record.pid
                    found = self._place_found(
                        processes, machine, row, parent, owner
                    )
                    if found is not None:
                        found.show_state(row.state)
                        found.show_usage(row.usage)
                        placed[row.pid] = found.record.pid
                        seen.add((str(machine), row.pid, row.started))
                waiting = [
                    row for row in waiting if row not in (ready or waiting)
                ]
        finishing: list[ProcessHandle] = []
        for key in [k for k in self._found if k[0] == str(machine)]:
            if key not in seen:
                found, gone, _ = self._found.pop(key)
                gone.set()
                finishing.append(found)
        return finishing

    def _place_found(
        self,
        processes: ProcessTable,
        machine: MachineName,
        row: MachineProcess,
        parent: int | None,
        owner: Process | None,
    ) -> ProcessHandle | None:
        """The process a scan found ``row`` to be: the one an earlier
        scan placed, else a new one under ``parent`` (at the top for
        None), in its run's session.

        Args:
            processes (ProcessTable): the workspace's processes.
            machine (MachineName): where it runs.
            row (MachineProcess): what the scan found.
            parent (int | None): the pid of the process it is under.
            owner (Process | None): the process its run is, ended or
                not; None for a run the table no longer keeps. A run
                whose session was closed or re-profiled since places
                nothing.
        """
        key = (str(machine), row.pid, row.started)
        known = self._found.get(key)
        if known is not None and known[0].record.state == ProcessState.RUNNING:
            return known[0]
        if owner is None or not processes.current(owner):
            return None
        session = owner.session_id
        placed = sum(
            1
            for handle in processes.live()
            if handle.record.session_id == session
            and not handle.record.program
            and handle.record.machine_pid is not None
        )
        if placed >= MAX_PROCESSES:
            logger.debug(
                "%s: process %d not placed: session %s holds %d found",
                machine,
                row.pid,
                session,
                placed,
            )
            return None
        gone = asyncio.Event()
        target = MachinePid(row.pid, row.started)
        held: list[ProcessHandle] = []

        async def run() -> int:
            try:
                await gone.wait()
            except asyncio.CancelledError:
                signum = held[0].signal if held else None
                await asyncio.shield(
                    self._stop_found(machine, target, signum or 15)
                )
                raise
            return 0

        try:
            handle = processes.start(
                session_id=owner.session_id,
                command=row.args,
                cwd=owner.cwd,
                run=run,
                parent=parent,
                line=owner.line,
                machine=owner.machine,
            )
        # start is synchronous, so its CancelledError is a stopping parent.
        except (RuntimeError, BlockingIOError, asyncio.CancelledError) as exc:
            logger.debug(
                "%s: process %d not placed: %s", machine, row.pid, exc
            )
            return None
        held.append(handle)
        handle.set_machine_pid(target)
        self._found[key] = (handle, gone, row.tag)
        return handle

    async def _stop_found(
        self, machine: MachineName, target: MachinePid, signum: int
    ) -> None:
        """Stop a process a scan found, as Mirage stops what it runs.

        Args:
            machine (MachineName): where it runs.
            target (MachinePid): the process.
            signum (int): the signal Mirage stops it with.
        """
        try:
            await self._signal_on(machine, target, signum)
        except Exception as exc:
            logger.debug(
                "%s: process %d not stopped: %s", machine, target.pid, exc
            )

    def _end_found(self, handle: ProcessHandle) -> None:
        """End a process a scan found, which its machine no longer runs.

        Args:
            handle (ProcessHandle): the process.
        """
        for key, (found, gone, _) in list(self._found.items()):
            if found is handle:
                del self._found[key]
                gone.set()

    def bind_memory(self, memory: MachineMemory) -> None:
        """Give every handle where the workspace keeps the machines Mirage
        started for it (``MachineHandle.bind_memory``).

        Args:
            memory (MachineMemory): the workspace's memory of the machines
                it started.
        """
        for handle in self._handles.values():
            handle.bind_memory(memory)

    async def close(
        self, pause: frozenset[str] | None = None, destroy: bool = False
    ) -> None:
        """Close every handle: unmount what each was served, and let go
        of it for another workspace. With ``pause``, each handle it names
        that this table held is then paused, every held handle staying
        held until then so no other workspace takes it first; a handle
        whose close failed is still paused. A machine Mirage started is
        paused either way, and with ``destroy`` (the workspace is being
        deleted) it is removed instead.

        Args:
            pause (frozenset[str] | None): the machines to pause after
                closing, by name; None closes only.
            destroy (bool): remove the machines Mirage started rather than
                pause them.
        """
        held = {
            name: handle
            for name, handle in self._handles.items()
            if (ref := _HOLDERS.get(handle)) is not None and ref() is self
        }
        results = await asyncio.shield(self._close_held(held, pause, destroy))
        failures = [r for r in results if isinstance(r, BaseException)]
        if failures:
            raise (
                failures[0]
                if len(failures) == 1
                else BaseExceptionGroup("machine close failed", failures)
            )

    async def _close_held(
        self,
        held: dict[str, MachineHandle],
        pause: frozenset[str] | None,
        destroy: bool,
    ) -> list[BaseException | None]:
        """``close``'s body, shielded, so a caller's cancel never leaves its
        machines running: a machine a connect is still starting is waited
        for first (``MachineHandle.settled``), so it counts as one Mirage
        started and is paused too.

        Args:
            held (dict[str, MachineHandle]): the handles this table held
                when its close began, by name.
            pause (frozenset[str] | None): the machines to pause, by name.
            destroy (bool): remove the machines Mirage started.
        """
        self._closing = True
        for task in list(self._after_runs):
            task.cancel()
        await asyncio.gather(*self._after_runs, return_exceptions=True)
        await asyncio.gather(
            *(h.settled() for h in held.values() if h.starts_on_connect)
        )
        started = frozenset(
            name for name, handle in held.items() if handle.started_by_mirage
        )
        if destroy:
            return await self._close_then_destroy(held)
        if pause is not None or started:
            return await self._close_then_pause(
                held, (pause or frozenset()) | started
            )
        for handle in held.values():
            _HOLDERS.pop(handle, None)
        return await asyncio.gather(
            *(handle.close() for handle in self._handles.values()),
            return_exceptions=True,
        )

    async def _close_then_destroy(
        self, held: dict[str, MachineHandle]
    ) -> list[BaseException | None]:
        """Close every handle, then remove each held one's machine that
        Mirage started (``MachineHandle.destroy``), once the signals still
        queued for its machines have run; the handles stay held until
        then. Shielded by ``close``.

        Args:
            held (dict[str, MachineHandle]): the handles this table held
                when its close began, by name.
        """
        for lock in list(self._signaling.values()):
            async with lock:
                pass
        try:
            results = await asyncio.gather(
                *(handle.close() for handle in self._handles.values()),
                return_exceptions=True,
            )
            results += await asyncio.gather(
                *(handle.destroy() for handle in held.values()),
                return_exceptions=True,
            )
            return results
        finally:
            for handle in held.values():
                _HOLDERS.pop(handle, None)

    async def _close_then_pause(
        self, held: dict[str, MachineHandle], pause: frozenset[str]
    ) -> list[BaseException | None]:
        """Close every handle and pause the held ones ``pause`` names,
        once the signals still queued for its machines have run, so none
        reaches a machine after it pauses; the handles stay held until
        then. Shielded by ``close``, so a caller's cancel never leaves its
        machines running.

        Args:
            held (dict[str, MachineHandle]): the handles this table held
                when its close began, by name.
            pause (frozenset[str]): the machines to pause, by name.
        """
        for lock in list(self._signaling.values()):
            async with lock:
                pass
        try:
            results = await asyncio.gather(
                *(handle.close() for handle in self._handles.values()),
                return_exceptions=True,
            )
            results += await asyncio.gather(
                *(
                    handle.pause()
                    for name, handle in held.items()
                    if name in pause
                ),
                return_exceptions=True,
            )
            return results
        finally:
            for handle in held.values():
                _HOLDERS.pop(handle, None)


def _reached(processes: ProcessTable, machine: MachineName) -> MachineName:
    """The machine a scan or a signal reaches ``machine`` as: the host for
    every host machine, each the name a ``host`` entry gives it.

    Args:
        processes (ProcessTable): the workspace's processes, whose own
            machine is the host.
        machine (MachineName): the machine a record names.
    """
    host = processes.machine
    return host if machine.provider == host.provider else machine


def _program_row(
    run: list[MachineProcess], pids: set[int], known: MachinePid | None
) -> MachineProcess | None:
    """The program of a run: the one carrying its tag whose parent
    carries none, the one already known while it still shows, else the
    first to start. A program that has gone is none of what it left
    running.

    Args:
        run (list[MachineProcess]): the run's processes.
        pids (set[int]): their pids.
        known (MachinePid | None): the program's machine pid, as known.
    """
    roots = [row for row in run if row.ppid not in pids]
    if known is not None:
        return next((row for row in roots if row.pid == known.pid), None)
    return min(roots, key=lambda row: row.started, default=None)


async def _asleep_of(handles: list[MachineHandle]) -> frozenset[str]:
    """The machines of ``handles`` that are asleep, by id, each asked at
    once and none reached.

    Args:
        handles (list[MachineHandle]): the machines.
    """
    states = await asyncio.gather(*(h.sleep_state() for h in handles))
    return frozenset(
        str(handle.machine)
        for handle, state in zip(handles, states, strict=True)
        if state is SleepState.ASLEEP
    )


async def _check(handle: MachineHandle, now: Callable[[], float]) -> Machine:
    """One machine's record, as a check of it finds it now: an asleep
    one (``MachineHandle.sleep_state``) is left alone, as checking it would
    wake it.

    Args:
        handle (MachineHandle): the machine.
        now (Callable[[], float]): the workspace's clock.
    """
    if await handle.sleep_state() is SleepState.ASLEEP:
        return Machine(handle.machine, MachineState.ASLEEP, now())
    try:
        managed = await handle.check()
    except Exception as exc:
        logger.debug("%s: check failed: %s", handle.machine, exc)
        state = MachineState.UNREACHABLE
    else:
        state = MachineState.MANAGED if managed else MachineState.REACHABLE
    return Machine(handle.machine, state, now())
