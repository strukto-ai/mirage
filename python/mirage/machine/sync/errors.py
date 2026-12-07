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

from collections.abc import Iterable
from typing import ClassVar, Literal

from mirage.machine.sync.types import MountSyncMode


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


class SyncConflictError(RuntimeError):
    """A guest delta conflicts with changes made after its base revision."""

    code: ClassVar[Literal["sync_conflict"]] = "sync_conflict"

    def __init__(
        self, prefix: str, base_rev: int, paths: Iterable[str]
    ) -> None:
        self.prefix = prefix
        self.base_rev = base_rev
        self.paths = tuple(paths)
        super().__init__(
            f"sync conflict on mount {prefix!r} at base revision {base_rev}: "
            f"{', '.join(self.paths)}"
        )
