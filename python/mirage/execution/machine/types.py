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

from dataclasses import dataclass
from enum import Enum

from mirage.execution.process.types import ProcessUsage
from mirage.execution.types import MachineName


class MachineState(str, Enum):
    """How far Mirage reaches a machine, as its last check found it.

    ``managed``: the check reached it, and Mirage sees and stops every
    process its programs start there: it has ``/proc`` and the ``sh``,
    ``tr`` and ``grep`` the scan runs, or it is the workspace's own host.
    ``reachable``: the check reached it, but Mirage sees and stops only
    what it started itself.
    ``unreachable``: the last check failed.
    ``asleep``: not checked, since reaching it would start or resume it
    (``SleepState.ASLEEP``).
    """

    MANAGED = "managed"
    REACHABLE = "reachable"
    UNREACHABLE = "unreachable"
    ASLEEP = "asleep"


class SleepState(str, Enum):
    """Whether reaching a machine now would start or resume it, as its
    handle tells without reaching it (``MachineHandle.sleep_state``).

    ``awake``: it runs, and a call reaches it as it is.
    ``asleep``: it is paused or never started, so a call would wake it.
    ``unknown``: the handle cannot tell, as for a sandbox the user brought;
    a call reaches it as any does.
    """

    AWAKE = "awake"
    ASLEEP = "asleep"
    UNKNOWN = "unknown"


@dataclass(frozen=True, slots=True)
class Machine:
    """One machine a workspace runs programs on, as its last check found
    it: ``checked_at`` is when that check ran.
    """

    name: MachineName
    state: MachineState
    checked_at: float


class FindingState(str, Enum):
    """What a doctor's check found on a machine.

    ``ok``: what the check looks for is there.
    ``missing``: it is not, and ``detail`` says what that costs.
    ``failed``: the check could not run: the machine did not answer.
    ``not_checked``: the doctor left the machine alone, since reaching it
    would start or resume it.
    """

    OK = "ok"
    MISSING = "missing"
    FAILED = "failed"
    NOT_CHECKED = "not_checked"


@dataclass(frozen=True, slots=True)
class MachineFinding:
    """One check a doctor ran on a machine: ``check`` names what it looks
    for (``reachable``, ``sshfs``, ``mirage-fuse``, ``/dev/fuse``,
    ``fusermount``, ``macFUSE``, ``cgroup``), ``detail`` what it found,
    and ``fix`` what to do about it, a command to run where one does it,
    None where nothing need be done or nothing can.
    """

    name: MachineName
    check: str
    state: FindingState
    detail: str
    fix: str | None = None


@dataclass(frozen=True, slots=True)
class MachineProcess:
    """One process a scan found that a workspace's run started: ``tag``
    is the Mirage process the run is, ``pid`` and ``ppid`` its own and
    its parent's pid on the machine, ``started`` when it started (clock
    ticks after boot on a machine, epoch seconds on the host), which
    tells it apart from a later process given the same pid, ``args``
    its arguments, space separated, ``state`` the letter ``ps`` shows for
    it, and ``usage`` what the scan read of its use of the machine, None
    where it read nothing.
    """

    tag: str
    pid: int
    ppid: int
    started: float
    args: str
    state: str = "R"
    usage: ProcessUsage | None = None
