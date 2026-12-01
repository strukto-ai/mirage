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
from typing import Protocol

from mirage.cache.types import Measured
from mirage.types import PathSpec, Visibility


@dataclass(slots=True)
class StagedFile:
    """One file a unit holds: what it lands with once the unit ends, and
    the version its write was based on.

    A file the unit only appended to holds just the bytes it added, which
    land as an append: what the store has by then stays in front of them,
    as two appends to one file both keep their lines. Any other write
    holds the whole content.

    Args:
        path (PathSpec): the file, as the dispatcher addressed it.
        prefix (str): the prefix of the mount it lands on.
        data (bytes): its whole content, or what an append adds.
        base (Measured | None): the version the session had seen of it
            when the unit first held it: ABSENT where it saw no file,
            None where it never looked or only appended, so the landing
            is checked against nothing.
        vis (Visibility | None): the session's view when it was written.
        appended (bool): ``data`` is what the unit appended, not the
            whole file.
        mount_id (str): the mount that held it, which must still serve
            its prefix for it to land; empty where none is bound.
    """

    path: PathSpec
    prefix: str
    data: bytes
    base: Measured | None
    vis: Visibility | None = None
    appended: bool = False
    mount_id: str = ""


@dataclass(frozen=True, slots=True)
class LandedFile:
    """One file of a landing the workspace records until every file of it
    is written, so a restart after a crash can finish it.

    Args:
        path (str): the file's virtual path.
        prefix (str): the prefix of the mount it lands on.
        before (Measured | None): the version the store held when the
            landing began: ABSENT for no file, None for a store that
            keeps none, so a restart cannot tell whether it landed.
        appended (bool): the file lands as an append of its bytes.
        location (str): where its mount keeps its bytes
            (``storage_location``), which the mount at its prefix must
            still name for a restart to write it; empty for a backend
            that names none, which a restart never writes.
        kept (str | None): the cache key its bytes are kept under, None
            when they are not kept: the cache does not outlive the
            process, or ``before`` is None.
    """

    path: str
    prefix: str
    before: Measured | None
    appended: bool
    location: str
    kept: str | None


@dataclass(frozen=True, slots=True)
class StagedLanding:
    """A landing under way: the files of one unit that passed its check
    and are being written.

    Args:
        unit (str): the landing's id.
        files (tuple[LandedFile, ...]): its files.
    """

    unit: str
    files: tuple[LandedFile, ...]


class LandingMemory(Protocol):
    """Where the workspace records the landings under way, so a restart
    after a crash finds the ones it cut off."""

    @property
    def keeps_landings(self) -> bool:
        """Whether a record outlives the process, so one is worth
        writing."""
        ...

    async def begin_landing(self, landing: StagedLanding) -> None:
        """Record ``landing`` as under way.

        Args:
            landing (StagedLanding): the landing.
        """
        ...

    async def end_landing(self, unit: str) -> None:
        """Forget the landing ``unit``, done or given up.

        Args:
            unit (str): the landing's id.
        """
        ...
