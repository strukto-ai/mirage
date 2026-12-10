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

from collections.abc import Iterable, Mapping
from fnmatch import fnmatchcase
from typing import Any, cast

from mirage.machine.sync.types import (
    MOUNT_SYNC_MODES,
    MountSyncBlock,
    MountSyncConfig,
    MountSyncMode,
)

SCHEMA = frozenset({"mode", "exclude", "include"})

# What a synced mount excludes when its config names no ``exclude``.
DEFAULT_EXCLUDE = ("node_modules", "__pycache__", ".venv")


def glob_error(pattern: str) -> str | None:
    """Why ``pattern`` is outside the glob grammar the guest matches, or
    None when it is inside.

    Args:
        pattern (str): one ``exclude`` or ``include`` glob.
    """
    if not pattern:
        return "must not be empty"
    if pattern.startswith("!"):
        return "must not start with '!'"
    if "\0" in pattern:
        return "must not contain NUL"
    if pattern.startswith("/") or pattern.endswith("/"):
        return "must not start or end with '/'"
    for part in pattern.split("/"):
        if part in ("", ".", ".."):
            return "must not have an empty, '.' or '..' component"
        if part != "**" and "**" in part:
            return "may use '**' only as a whole component"
    return None


def _matches_root_git(patterns: Iterable[str]) -> bool:
    # A pattern matches the one-component path ``.git`` when its parts other
    # than ``**`` are at most one component that matches ``.git``.
    for pattern in patterns:
        parts = [part for part in pattern.split("/") if part != "**"]
        if not parts or (len(parts) == 1 and fnmatchcase(".git", parts[0])):
            return True
    return False


def excludes_git(exclude: Iterable[str], include: Iterable[str]) -> bool:
    """Whether these rules would make the replica's own ``.git`` scratch.

    Args:
        exclude (Iterable[str]): the ``exclude`` globs.
        include (Iterable[str]): the ``include`` globs.
    """
    return _matches_root_git(exclude) and not _matches_root_git(include)


def _globs(value: Mapping[str, Any], field: str) -> tuple[str, ...]:
    patterns = value.get(field, ())
    if not isinstance(patterns, (list, tuple)) or not all(
        isinstance(pattern, str) for pattern in patterns
    ):
        raise ValueError(f"sync.{field} must be a list of strings")
    for pattern in patterns:
        if error := glob_error(pattern):
            raise ValueError(f"sync.{field} globs {error}")
    return tuple(patterns)


def check_mount_sync(value: Any) -> MountSyncConfig:
    """Normalize the two forms of a mount's sync declaration.

    Args:
        value (Any): the mode string, mapping, or normalized declaration.

    Raises:
        ValueError: the declaration does not match the sync schema.
    """
    if value is False:
        raise ValueError("sync: false is invalid; use sync: never")
    if isinstance(value, MountSyncConfig):
        value = {
            "mode": value.mode,
            "exclude": value.exclude,
            "include": value.include,
        }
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

    include = _globs(value, "include")
    if "exclude" in value:
        exclude = _globs(value, "exclude")
    elif mode == "never":
        exclude = ()
    else:
        exclude = DEFAULT_EXCLUDE
    if mode == "never" and (exclude or include):
        raise ValueError(
            "sync: never does not accept non-empty exclude or include"
        )
    if excludes_git(exclude, include):
        raise ValueError(
            "sync.exclude must not exclude .git unless sync.include keeps it"
        )
    return MountSyncConfig(
        mode=cast(MountSyncMode, mode), exclude=exclude, include=include
    )


def dump_mount_sync(sync: MountSyncConfig) -> MountSyncBlock:
    """Serialize a validated sync declaration for config and snapshots.

    Args:
        sync (MountSyncConfig): the normalized declaration.
    """
    return {
        "mode": sync.mode,
        "exclude": list(sync.exclude),
        "include": list(sync.include),
    }
