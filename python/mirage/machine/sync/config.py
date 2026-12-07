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

from collections.abc import Mapping
from typing import Any, cast

from mirage.machine.sync.constants import MOUNT_SYNC_MODES
from mirage.machine.sync.types import MountSyncConfig, MountSyncMode

SCHEMA = frozenset({"mode", "ignore", "include"})


def check_mount_sync(value: Any) -> MountSyncConfig:
    """Normalize the two forms of a mount's sync declaration.

    Args:
        value (Any): the mode string or mapping as written.

    Raises:
        ValueError: the declaration does not match the sync schema.
    """
    if value is False:
        raise ValueError("sync: false is invalid; use sync: never")
    if isinstance(value, str):
        value = {"mode": value}
    if not isinstance(value, Mapping):
        raise ValueError("sync must be a mode string or mapping")
    unknown = sorted(str(key) for key in value if key not in SCHEMA)
    if unknown:
        raise ValueError(f"sync has unknown keys: {', '.join(unknown)}")
    mode = value.get("mode")
    if mode not in MOUNT_SYNC_MODES:
        raise ValueError(
            f"sync.mode must be one of {', '.join(MOUNT_SYNC_MODES)}"
        )

    if mode == "never" and ("ignore" in value or "include" in value):
        raise ValueError("sync: never does not accept ignore or include")

    def globs(field: str) -> tuple[str, ...]:
        patterns = value.get(field, ())
        if not isinstance(patterns, (list, tuple)) or not all(
            isinstance(pattern, str) for pattern in patterns
        ):
            raise ValueError(f"sync.{field} must be a list of strings")
        if field == "include" and any(
            pattern.startswith("!") for pattern in patterns
        ):
            raise ValueError("sync.include globs must not start with '!'")
        return tuple(patterns)

    return MountSyncConfig(
        mode=cast(MountSyncMode, mode),
        ignore=globs("ignore"),
        include=globs("include"),
    )
