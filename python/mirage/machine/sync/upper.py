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

"""What the host knows of each machine's upper layer under one ``sync:
never`` mount: the layer's id, the epoch its markers are fenced by, and
the paths the machine changed, each covering what is under it."""

import errno
from collections.abc import Awaitable
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TypeVar

from mirage.machine.sync.errors import DirtyOnMachineError
from mirage.types import MountMode

T = TypeVar("T")

# The machine whose own client is reading the store under its mount, while
# it does: those reads are the lower layer it merges, so its own markers do
# not refuse them.
LOWER_ONLY: ContextVar[str | None] = ContextVar(
    "mirage_lower_only", default=None
)


async def run_lower_only(machine: str, work: Awaitable[T]) -> T:
    """Await ``work`` as ``machine``'s own client reading the store.

    Args:
        machine (str): the machine whose client reads.
        work (Awaitable[T]): the call to make.

    Returns:
        T: what it returned.
    """
    token = LOWER_ONLY.set(machine)
    try:
        return await work
    finally:
        LOWER_ONLY.reset(token)


def lower_reader() -> str | None:
    """The machine whose client is reading the store in this call, if any."""
    return LOWER_ONLY.get()


@dataclass
class UpperLease:
    """The machine whose upper layer a mount is bound to: its name, the
    layer's id, the epoch its markers carry, and the paths it changed."""

    machine: str
    incarnation: str
    epoch: int
    covered: set[str] = field(default_factory=set)


def overlaps(path: str, marker: str) -> bool:
    """Whether ``path`` is ``marker``, under it, or above it.

    Args:
        path (str): an absolute workspace path.
        marker (str): an absolute workspace path a machine changed.
    """
    a, b = path.rstrip("/") or "/", marker.rstrip("/") or "/"
    if a == b or a == "/" or b == "/":
        return True
    return a.startswith(b + "/") or b.startswith(a + "/")


class MachineChanges:
    """The paths a machine changed under one ``sync: never`` mount, kept
    for this host process only. One machine holds the mount's lease at a
    time; a layer the host does not know, holding changes, counts as
    changed at the mount root.

    Args:
        prefix (str): the mount's prefix, ending in ``/``.
        mode (MountMode): the mount's mode, the most a machine may change
            under it.
    """

    def __init__(self, prefix: str, mode: MountMode) -> None:
        self.root = prefix.rstrip("/") or "/"
        self.mode = mode
        self.lease: UpperLease | None = None
        self._epoch = 0

    def bind(
        self, machine: str, incarnation: str, nonempty: bool
    ) -> tuple[int, list[str]]:
        """Bind ``machine``'s layer under a new epoch, so a request from an
        earlier serve is refused: the epoch and the paths already covered.

        Args:
            machine (str): the machine's name.
            incarnation (str): the layer's id.
            nonempty (bool): whether the layer holds anything.

        Raises:
            OSError: EBUSY while another machine holds changes here.
        """
        lease = self.lease
        if lease is not None and lease.machine != machine and lease.covered:
            raise OSError(
                errno.EBUSY, f"changed on machine {lease.machine!r}", self.root
            )
        self._epoch += 1
        if (
            lease is None
            or lease.machine != machine
            or lease.incarnation != incarnation
        ):
            lease = UpperLease(machine, incarnation, self._epoch)
            if nonempty:
                lease.covered.add(self.root)
            self.lease = lease
        lease.epoch = self._epoch
        return lease.epoch, sorted(lease.covered)

    def dirty(self, machine: str, epoch: int, paths: list[str]) -> list[str]:
        """Record ``paths`` as changed on ``machine``.

        Args:
            machine (str): the machine's name.
            epoch (int): the epoch its bind returned.
            paths (list[str]): absolute paths under the mount.

        Raises:
            OSError: ESTALE unless the machine holds the lease at that
                epoch, EINVAL for a path outside the mount.
        """
        lease = self.lease
        if lease is None or lease.machine != machine or lease.epoch != epoch:
            raise OSError(errno.ESTALE, "the layer was bound again", machine)
        for path in paths:
            if not path.startswith("/") or not (
                path == self.root
                or self.root == "/"
                or path.startswith(self.root + "/")
            ):
                raise OSError(errno.EINVAL, "not under the mount", path)
        lease.covered.update(paths)
        return paths

    def holder(self, path: str) -> str | None:
        """The machine whose changes ``path`` overlaps, if any.

        Args:
            path (str): an absolute workspace path.
        """
        lease = self.lease
        if lease is not None and any(
            overlaps(path, marker) for marker in lease.covered
        ):
            return lease.machine
        return None

    def check(self, path: str) -> None:
        """Refuse a call at ``path`` that a machine's changes overlap,
        unless that machine's own client is reading the store.

        Args:
            path (str): an absolute workspace path.

        Raises:
            DirtyOnMachineError: a machine changed it, or something under
                or above it.
        """
        machine = self.holder(path)
        if machine is not None and machine != lower_reader():
            raise DirtyOnMachineError(path, machine)
