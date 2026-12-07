from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

from mirage.execution.process.constants import WORKSPACE_MACHINE
from mirage.execution.types import LineId, MachineName, MachinePid, ProcessId
from mirage.types import PathSpec


class ProcessState(str, Enum):
    RUNNING = "running"
    STOPPING = "stopping"
    EXITED = "exited"


@dataclass(frozen=True, slots=True)
class ProcessUsage:
    """What a scan read of a program's use of its machine: ``cpu_seconds``
    of CPU time so far, ``cpu_percent`` that time over the time it has
    run, ``memory_percent`` its resident memory over the machine's, and
    ``rss`` and ``vsz`` its resident and virtual size in KiB.
    """

    cpu_seconds: float
    cpu_percent: float
    memory_percent: float
    rss: int
    vsz: int


@dataclass(frozen=True, slots=True)
class Process:
    """One managed runner, as every instance on its store reads it: not
    an OS process or a shell job number. Its machine is where its
    program runs, ``machine_instance`` what its provider called it then,
    and ``program`` whether a runtime started it there; a native program's
    own pid there is ``machine_pid``, and the letter ``ps``
    shows for what it is doing, when something knows, is ``shown_state``,
    and what the last scan read of its use of the machine ``usage``.

    ``ended_at`` is set exactly when ``state`` is final, with ``exit``
    the status, ``signal`` the signal that ended it, if one did, and
    ``error`` why its runner failed, if it did. ``ancestors`` are the
    pids above it, its parent last, so a process stays under an ancestor
    whose own record has gone. ``stages`` are the pids of the pipeline a
    background job runs; bash starts those from its shell, so the job's
    own process has no row in ``ps``.

    What it reads from other processes names their pids: ``stdin`` the
    one whose stdout is its stdin (the stage before it in a pipeline),
    ``fd`` the one writing each descriptor a ``<( )`` gave it, by number,
    and ``argv`` each whose output a ``$( )`` made its arguments of.

    What a wrapper changed for it (``ProcessTraits``): its ``niceness``,
    and the pid of the ``leader`` of its own session (``setsid``), None
    in its shell's.
    """

    id: ProcessId
    session_id: str
    line: LineId | None
    parent: int | None
    group: int
    command: str
    cwd: PathSpec
    machine: MachineName
    started_at: float
    program: bool = False
    machine_pid: MachinePid | None = None
    state: ProcessState = ProcessState.RUNNING
    ended_at: float | None = None
    exit: int | None = None
    signal: int | None = None
    error: str | None = None
    ancestors: tuple[int, ...] = ()
    shown_state: str | None = None
    stages: tuple[int, ...] = ()
    usage: ProcessUsage | None = None
    machine_instance: str | None = None
    stdin: int | None = None
    fd: dict[int, int] = field(default_factory=dict)
    argv: tuple[int, ...] = ()
    niceness: int = 0
    leader: int | None = None

    @property
    def pid(self) -> int:
        """Mirage's own number for it, which its tag holds."""
        return self.id.pid

    @property
    def is_program(self) -> bool:
        """Whether it is a program on a machine, not Mirage's own."""
        return self.program or self.machine_pid is not None

    @property
    def shown_pid(self) -> int:
        """The pid the agent sees: its program's on its machine, else
        Mirage's own."""
        return (
            self.machine_pid.pid if self.machine_pid is not None else self.pid
        )

    @property
    def shown_machine(self) -> str:
        """Where the agent sees it running."""
        return str(self.machine) if self.is_program else WORKSPACE_MACHINE


@dataclass(frozen=True, slots=True)
class ProcessTraits:
    """What a process runs as beyond its words, which a wrapper changes
    for the program it runs and everything that program starts in turn:
    ``nice`` its ``niceness``, ``nohup`` the signals it ``ignores``,
    ``setsid`` whether it ``leads`` a group and session of its own.
    ``wrappers`` are the words that changed them, which a machine with
    processes of its own is handed before the program, so its own
    wrappers make the change there.

    Args:
        niceness (int): the niceness, 0 to 19.
        ignores (frozenset[int]): the signals it ignores.
        leads (bool): it leads a group and session of its own.
        wrappers (tuple[str, ...]): the wrapper words, outermost first.
    """

    niceness: int = 0
    ignores: frozenset[int] = frozenset()
    leads: bool = False
    wrappers: tuple[str, ...] = ()


# The traits of a process no wrapper changed.
PLAIN_TRAITS = ProcessTraits()


ProcessRunner = Callable[[], Coroutine[Any, Any, int]]


@dataclass(frozen=True, slots=True)
class SpawnRequest:
    argv: tuple[str, ...]
    cwd: PathSpec | None = None
    env: dict[str, str] | None = None
    replace_env: bool = False
    merge_stderr: bool = False


def names_machine(shown: str, name: str | None = None) -> bool:
    """Whether ``-m`` picks a machine: ``name`` as ``ps`` shows it, or
    without the provider.

    Args:
        shown (str): the machine as ``ps`` shows it.
        name (str | None): the option's value, None for no ``-m``.
    """
    return name is None or name in (shown, shown.rpartition(":")[2])
