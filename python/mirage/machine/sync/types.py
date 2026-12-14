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

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass
from typing import (
    Any,
    Literal,
    NotRequired,
    Protocol,
    TypeAlias,
    TypedDict,
    get_args,
)

from mirage.io.types import ByteSource
from mirage.runtime.types import RunAnswer, RunResult

MountSyncMode: TypeAlias = Literal["lifecycle", "command", "never"]
MOUNT_SYNC_MODES = get_args(MountSyncMode)


class MountSyncBlock(TypedDict):
    mode: MountSyncMode
    exclude: NotRequired[list[str] | tuple[str, ...]]
    include: NotRequired[list[str] | tuple[str, ...]]


MountSyncInput: TypeAlias = MountSyncMode | MountSyncBlock


@dataclass(frozen=True, slots=True, kw_only=True)
class ScratchPolicy:
    exclude: tuple[str, ...]
    include: tuple[str, ...]


@dataclass(frozen=True, slots=True, kw_only=True)
class MountSyncConfig(ScratchPolicy):
    mode: MountSyncMode


# A typed refusal from the guest: a code, a message and its details.
GuestFailure: TypeAlias = Mapping[str, Any]


@dataclass(frozen=True, slots=True)
class GuestTransfer:
    """Bulk bytes moved as numbered parts under the guest's
    ``transfers/<id>/``."""

    id: str
    parts: int
    size: int
    sha256: str

    def wire(self) -> dict[str, Any]:
        """The reference as the guest reads it."""
        return {
            "id": self.id,
            "parts": self.parts,
            "size": self.size,
            "sha256": self.sha256,
        }


@dataclass(frozen=True, slots=True)
class SealedCapture:
    """A run's sealed capture, as the guest reports it."""

    archive: GuestTransfer
    entries: int
    noop: bool
    image: bool
    exit: int | None
    proof: Literal["empty", "frozen"]
    blockers: tuple[Any, ...]
    carry: GuestTransfer | None
    scratch: tuple[str, ...]
    excluded: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class GuestRoot:
    """One replica the guest keeps. ``exec_active`` says whether the
    armed run's supervisor still runs; only ``state`` reports it."""

    root: str
    path: str
    incarnation: str
    cursor: int | None
    pending: int | None
    sealed: tuple[str, str] | None
    armed: str | None
    exec_active: bool


GuestClaim: TypeAlias = Literal["armed", "sealed", "finished"]
"""What a replica's root knows of a run it may have claimed."""

GUEST_CLAIMS = get_args(GuestClaim)


@dataclass(frozen=True, slots=True)
class GuestState:
    """What ``state`` reports: admission, the run groups and the
    replicas."""

    admission: Mapping[str, Any]
    group: Mapping[str, Any]
    roots: tuple[GuestRoot, ...]


@dataclass(frozen=True, slots=True)
class GuestProbe:
    """What ``probe`` reports of the guest build."""

    version: int
    msync: int
    package_version: str
    roots: tuple[GuestRoot, ...]


class GuestSyncTransport(Protocol):
    """How the host reaches one machine's guest: a control exchange, one
    request line for one reply line, and transfer parts each way."""

    async def exchange(self, line: str) -> str: ...

    async def upload(self, id: str, part: int, data: bytes) -> None: ...

    async def download(self, id: str, part: int) -> bytes: ...


@dataclass(frozen=True, slots=True)
class SyncFrame:
    """What one supervised run's sync frame reports.

    ``started`` says whether ``pre`` armed the run and its program
    started; ``exit`` is the program's status once it ran; ``sealed`` the
    run's sealed capture; ``failed`` why its capture failed after its
    program ran; ``error`` why ``pre`` refused the run, or why ``post``
    itself failed; ``claim`` what the guest already knew of a run it had
    claimed before; ``archive`` and ``carry`` the bytes the frame carried
    inline.
    """

    run: str
    started: bool
    exit: int | None
    sealed: SealedCapture | None
    failed: GuestFailure | None
    error: GuestFailure | None
    claim: Mapping[str, Any] | None
    archive: bytes | None
    carry: bytes | None


@dataclass(frozen=True, slots=True)
class GuestInstall:
    """Where one machine's guest is: a ``mirage-fuse`` that speaks sync,
    and its home. ``cgroup_home`` and ``cgroup_root`` name the run
    cgroups' home and the cgroup filesystem's root where they are not the
    machine's defaults."""

    fuse: str
    home: str
    cgroup_home: str | None = None
    cgroup_root: str | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class SyncExecRequest:
    """The host's half of one supervised run's request: its lease and
    boundary. ``ack`` acknowledges the last seal as published as
    ``(attempt, sha256, revision)``; ``discard`` drops the last seal,
    which was not published, as ``(attempt, sha256)``; ``patch`` is the
    host's changes since a base, uploaded, to apply before the program
    runs."""

    root: str
    incarnation: str
    run: str
    generation: int
    epoch: int
    head: int
    scratch: ScratchPolicy
    ack: tuple[str, str, int] | None = None
    discard: tuple[str, str] | None = None
    patch: tuple[int, GuestTransfer] | None = None
    freeze_ms: int | None = None


@dataclass(frozen=True, slots=True)
class SyncLaunch:
    """One supervised run: where the guest is, and the host's request.
    ``grace_seconds`` is how long the supervisor's exec is kept after the
    caller lets go, by cancelling (``abandoned`` is set) or a closed pipe,
    so it can still report the run's frame."""

    install: GuestInstall
    request: SyncExecRequest
    grace_seconds: float
    abandoned: asyncio.Event


@dataclass(frozen=True, slots=True)
class SyncedRun:
    """A supervised run's result, and the sync frame it wrote; None when
    none came whole."""

    result: RunResult
    frame: SyncFrame | None
    # Whether the program cannot have started: nothing reached the machine,
    # or the exec ended before the pid mark the guest writes ahead of the
    # program. A lost connection leaves it False.
    never_started: bool
    # Why the caller let go before the run ended, its cancel or the closed
    # pipe; None when it waited. The run's frame still settles the boundary.
    cut: BaseException | None = None


@dataclass(frozen=True, slots=True)
class SupervisedRun:
    """The run's own facts, which the handle settles as it starts the
    run: its own word, where the program starts, its tag (set in the
    program's environment alone), the cgroup the program joins (empty
    where runs join none), and the session's umask (None for the
    machine's own). ``joined`` joins the program's stderr to its stdout,
    for a caller that reads both as one stream (``2>&1``); the
    supervisor's own stderr keeps the frame."""

    nonce: str
    cwd: str
    tag: str
    group: str
    umask: int | None
    joined: bool = False


class RawExec(Protocol):
    """The calls a guest makes on its machine: Mirage's own lines,
    outside any run queue."""

    async def exec_line(
        self,
        line: str,
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        *,
        bounded: bool = False,
    ) -> RunAnswer: ...
