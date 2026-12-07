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

from typing import TYPE_CHECKING

from mirage.utils.loader import lazy_exports

if TYPE_CHECKING:
    from mirage.machine.sync.config import check_mount_sync
    from mirage.machine.sync.errors import (
        SyncConflictError,
        SyncModeNotImplementedError,
    )
    from mirage.machine.sync.types import (
        CapturedDelta,
        DurableSqlDriver,
        GuestChangeTracker,
        GuestHelperRequest,
        GuestHelperResponse,
        GuestSyncTransport,
        MountSyncConfig,
        MountSyncInput,
        MountSyncMode,
        ScratchPolicy,
        SyncScheduler,
    )

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirage.machine.sync.config": ("check_mount_sync",),
    "mirage.machine.sync.errors": (
        "SyncConflictError",
        "SyncModeNotImplementedError",
    ),
    "mirage.machine.sync.types": (
        "CapturedDelta",
        "DurableSqlDriver",
        "GuestChangeTracker",
        "GuestHelperRequest",
        "GuestHelperResponse",
        "GuestSyncTransport",
        "MountSyncConfig",
        "MountSyncInput",
        "MountSyncMode",
        "ScratchPolicy",
        "SyncScheduler",
    ),
}

__all__ = [
    "CapturedDelta",
    "DurableSqlDriver",
    "GuestChangeTracker",
    "GuestHelperRequest",
    "GuestHelperResponse",
    "GuestSyncTransport",
    "MountSyncConfig",
    "MountSyncInput",
    "MountSyncMode",
    "ScratchPolicy",
    "SyncConflictError",
    "SyncModeNotImplementedError",
    "SyncScheduler",
    "check_mount_sync",
]

__getattr__ = lazy_exports(__name__, _EXPORTS)
