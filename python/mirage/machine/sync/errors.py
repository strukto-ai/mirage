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

import errno
from typing import ClassVar, Literal

from mirage.machine.sync.types import GuestFailure, MountSyncMode


class SyncModeNotImplementedError(RuntimeError):
    """The selected mode has no execution engine for this mount."""

    code: ClassVar[Literal["sync_mode_not_implemented"]] = (
        "sync_mode_not_implemented"
    )

    def __init__(self, mode: MountSyncMode, prefix: str) -> None:
        self.mode = mode
        self.prefix = prefix
        super().__init__(
            f"sync mode {mode!r} is not implemented for mount {prefix!r}"
        )


class DirtyOnMachineError(OSError):
    """A host call reaches a path a machine changed under a ``sync: never``
    mount: the machine holds the only current copy, so the store's would
    be stale and a host write would be lost behind the machine's."""

    def __init__(self, path: str, machine: str) -> None:
        self.machine = machine
        super().__init__(
            errno.EBUSY,
            f"changed on machine {machine!r}, which keeps it (sync: never)",
            path,
        )


class GuestChannelLost(Exception):
    """The control channel dropped before a reply came; a repeat may
    succeed. ``status`` is the guest's exit status when it ran but
    answered no reply line, as a binary without ``sync`` does; None when
    the control line failed.

    Args:
        message (str): what was lost.
        status (int | None): the guest's exit status, when it ran.
    """

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class GuestProtocolError(Exception):
    """The guest answered with something that is not its protocol."""


class GuestHelperError(Exception):
    """The guest refused an operation; ``detail`` is its typed refusal."""

    def __init__(self, detail: GuestFailure) -> None:
        super().__init__(f"{detail['code']}: {detail['message']}")
        self.detail = detail

    @property
    def code(self) -> str:
        return str(self.detail["code"])
