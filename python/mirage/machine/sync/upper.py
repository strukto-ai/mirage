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

T = TypeVar("T")

# Set while a machine's own client reads the store under its mount: those
# reads are the lower layer it merges, so no marker refuses them.
LOWER_ONLY: ContextVar[bool] = ContextVar("mirage_lower_only", default=False)


async def run_lower_only(work: Awaitable[T]) -> T:
    """Await ``work`` as the machine's own client reading the store.

    Args:
        work (Awaitable[T]): the call to make.

    Returns:
        T: what it returned.
    """
    token = LOWER_ONLY.set(True)
    try:
        return await work
    finally:
        LOWER_ONLY.reset(token)


def in_lower_only() -> bool:
    """Whether the current call is a machine's client reading the store."""
    return LOWER_ONLY.get()


@dataclass
class UpperLease:
    """One machine's upper layer as bound: its id, its epoch, and the
    paths it changed."""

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
    """The paths machines changed under one ``sync: never`` mount, kept
    for this host process only: a layer it does not know, holding
    changes, counts as changed at the mount root.

    Args:
        prefix (str): the mount's prefix, ending in ``/``.
    """

    def __init__(self, prefix: str) -> None:
        self.root = prefix.rstrip("/") or "/"
        self._leases: dict[str, UpperLease] = {}
        self._epoch = 0

    def bind(
        self, machine: str, incarnation: str, nonempty: bool
    ) -> tuple[int, list[str]]:
        """Bind ``machine``'s layer: the epoch its markers carry and the
        paths already covered.

        Args:
            machine (str): the machine's name.
            incarnation (str): the layer's id.
            nonempty (bool): whether the layer holds anything.
        """
        lease = self._leases.get(machine)
        if lease is None or lease.incarnation != incarnation:
            self._epoch += 1
            lease = UpperLease(incarnation, self._epoch)
            if nonempty:
                lease.covered.add(self.root)
            self._leases[machine] = lease
        return lease.epoch, sorted(lease.covered)

    def dirty(self, machine: str, epoch: int, paths: list[str]) -> list[str]:
        """Record ``paths`` as changed on ``machine``.

        Args:
            machine (str): the machine's name.
            epoch (int): the epoch its bind returned.
            paths (list[str]): absolute paths under the mount.

        Raises:
            OSError: ESTALE for another epoch, EINVAL for a path outside
                the mount.
        """
        lease = self._leases.get(machine)
        if lease is None or lease.epoch != epoch:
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
        for machine, lease in self._leases.items():
            if any(overlaps(path, marker) for marker in lease.covered):
                return machine
        return None

    def check(self, path: str) -> None:
        """Refuse a host call at ``path`` that a machine's changes overlap,
        unless the machine's own client is reading the store.

        Args:
            path (str): an absolute workspace path.

        Raises:
            DirtyOnMachineError: a machine changed it, or something under
                or above it.
        """
        if in_lower_only():
            return
        machine = self.holder(path)
        if machine is not None:
            raise DirtyOnMachineError(path, machine)
