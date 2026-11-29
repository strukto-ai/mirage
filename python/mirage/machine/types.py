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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, Protocol, TypeAlias

from mirage.runtime.types import ByteReader, PipeWriter

# How a machine sees the workspace: ``ssh`` serves every prefix from the
# host over SFTP, ``fuse`` leaves them to the machine's own mirage, and
# ``both`` serves from the host what the machine does not mount itself.
# Who serves the workspace's files to a machine: the host through sshfs
# (``ssh``) or mirage-fuse (``mirage``), the machine's own Mirage (``own``),
# or the machine's own mounts where it has them and mirage-fuse for the rest
# (``both``).
MountType: TypeAlias = Literal["ssh", "mirage", "own", "both"]

# How the host serves a machine the prefixes it serves.
Transport: TypeAlias = Literal["ssh", "mirage"]

# What a provider does to its machine when the workspace pauses.
PauseAction: TypeAlias = Literal["pause"]


@dataclass(frozen=True, slots=True)
class MachineOwner:
    """The process that holds a machine start under way: the host it runs
    on (its name and boot, empty where a host cannot say), its pid and
    when it started, so a pid the host gave to another process since is
    not taken for it.
    """

    host: str
    pid: int
    started: float


@dataclass(frozen=True, slots=True)
class MachineStart:
    """A start of a machine Mirage is making, kept before the provider is
    asked: ``tag`` is set on the machine the provider makes, so a later
    build finds it when the answer naming it never came; ``at`` is when
    the start was kept, in seconds since the epoch.
    """

    tag: str
    owner: MachineOwner
    at: float


class MachineMemory(Protocol):
    """Where a workspace keeps the machines Mirage started for it, each
    its provider's id by the machine's name, so a later build of the
    workspace reaches the one it started instead of starting another,
    and each start under way until the machine it made is kept.
    """

    @property
    def workspace_id(self) -> str:
        """The workspace's id, which names the mounts it serves into a
        machine (``source_name``)."""
        ...

    async def recall(self, name: str) -> str | None:
        """The machine Mirage started for ``name``; None when it started
        none."""
        ...

    async def remember(self, name: str, instance: str) -> None:
        """Keep ``instance`` as the machine Mirage started for ``name``,
        ending the start of ``name`` under way."""
        ...

    async def forget(self, name: str) -> None:
        """Drop the machine kept for ``name``, once it is gone, and the
        start of ``name`` under way."""
        ...

    async def owner(self) -> MachineOwner:
        """This process, as a start it keeps names its owner."""
        ...

    async def owner_runs(self, owner: MachineOwner) -> bool | None:
        """Whether ``owner`` still runs; None when this process cannot
        tell, as for one on another host."""
        ...

    async def remembered(self) -> dict[str, str]:
        """Every machine kept, its provider's id by the machine's name."""
        ...

    async def start_of(self, name: str) -> MachineStart | None:
        """The start of ``name`` under way; None when none is."""
        ...

    async def machine_starts(self) -> dict[str, MachineStart]:
        """Every start under way, by the machine's name."""
        ...

    async def begin_start(
        self, name: str, start: MachineStart
    ) -> MachineStart | None:
        """Keep ``start`` as the start of ``name`` under way unless one
        already is, answering the one kept: ``start`` itself, or the one
        another build began first; None, keeping nothing, when a machine
        is already kept for ``name``."""
        ...

    async def adopt(self, name: str, tag: str, instance: str) -> bool:
        """Keep ``instance``, which the start tagged ``tag`` made, as the
        machine for ``name``, ending that start; whether it is kept now.
        A start with another tag stays."""
        ...

    async def release_start(self, name: str, tag: str) -> None:
        """Keep the start of ``name`` tagged ``tag`` for a later build to
        find its machine by, owned by no process: its attempt ended not
        knowing whether it made one."""
        ...

    async def end_start(self, name: str, tag: str) -> None:
        """Drop the start of ``name`` tagged ``tag``, which made no
        machine; one with another tag stays."""
        ...


@dataclass(frozen=True, slots=True)
class RunStatus:
    """What a run's pid line says (``RUN_WRAPPER``): its program's pid
    and start in clock ticks, None when the line gives none.
    """

    pid: int
    started: float | None


@dataclass(frozen=True, slots=True)
class MachinePipe:
    """A command a machine runs with its stdin and stdout held open.

    Args:
        reader (ByteReader): what the command writes.
        writer (PipeWriter): what the command reads.
        stop (Callable[[], Awaitable[None]]): ends the command.
        diagnostic (Callable[[], Awaitable[str]] | None): bounded startup
            diagnostics, when available.
    """

    reader: ByteReader
    writer: PipeWriter
    stop: Callable[[], Awaitable[None]]
    diagnostic: Callable[[], Awaitable[str]] | None = None


@dataclass(frozen=True, slots=True)
class ScanFacts:
    """What turns a scan's raw figures into usage: ``up_seconds`` since
    the machine booted, its clock ``ticks`` a second, its ``page`` size
    in bytes and its ``memory`` in KiB.
    """

    up_seconds: float
    ticks: int
    page: int
    memory: int
