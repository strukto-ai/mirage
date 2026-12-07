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

import os
from collections.abc import Iterable, Mapping, Sequence
from typing import Any
from urllib.parse import parse_qsl, unquote

from mirage.machine.sync.types import MountSyncConfig
from mirage.policy.profile import CompiledProfile, SessionProfile
from mirage.secrets.config import SecretRef
from mirage.secrets.sources import is_config_pointer
from mirage.types import MountMode
from mirage.utils.hidden import hidden_under, show_head
from mirage.utils.path import norm_dir, resolve_path
from mirage.vfs.base import BaseVFS
from mirage.vfs.sql.sql import SqlVFS
from mirage.workspace.session.resolve import compile_profile


def _is_memory_sqlite(path: str) -> bool:
    if path in ("", ":memory:"):
        return True
    if not path.startswith("file:"):
        return False
    filename, _, query = path[5:].partition("#")[0].partition("?")
    filename = unquote(filename).partition("\0")[0]
    if filename in ("", ":memory:", "//", "//localhost"):
        return True
    return any(
        (key.partition("\0")[0], value.partition("\0")[0])
        in (("mode", "memory"), ("vfs", "memdb"))
        for key, value in parse_qsl(query)
    )


def validate_sync_storage(prefix: str, config: Mapping[str, Any]) -> None:
    if "path" not in config and config.get("driver") is None:
        return
    driver = config.get("driver")
    location = getattr(driver, "location", None)
    path = (
        getattr(driver, "path", None)
        if driver is not None
        else config.get("path")
    )
    if isinstance(path, os.PathLike):
        path = os.fspath(path)
    if driver is None:
        if (
            (isinstance(path, str) and not _is_memory_sqlite(path))
            or isinstance(path, SecretRef)
            or is_config_pointer(path)
        ):
            return
    elif (
        isinstance(location, str)
        and not location.startswith(":memory:#")
        and not _is_memory_sqlite(location)
        and not (isinstance(path, str) and _is_memory_sqlite(path))
    ):
        return
    raise ValueError(f"mount {prefix!r}: sync requires persistent SQL storage")


def validate_sync_profile(
    name: str, profile: SessionProfile, prefixes: list[str]
) -> None:
    if not prefixes:
        return
    first = resolve_path(prefixes[0], "/")
    policy = profile.policy or {}
    for method in ("pre_vfs", "post_vfs"):
        if policy.get(method):
            raise ValueError(
                f"profile {name!r}: {method} is incompatible with synced mount "
                f"{first!r}"
            )
    validate_sync_narrowing(
        f"profile {name!r}",
        compile_profile(profile.model_copy(update={"policy": None})),
        prefixes,
    )


def validate_sync_narrowing(
    label: str, compiled: CompiledProfile, prefixes: Sequence[str]
) -> None:
    """Check the restrictions a session would apply to synced mounts.

    Args:
        label (str): the profile or session to name in a refusal.
        compiled (CompiledProfile): its effective restrictions.
        prefixes (Sequence[str]): the normalized synced mount roots.
    """
    if not prefixes:
        return
    first = resolve_path(prefixes[0], "/")
    for method in ("pre_vfs", "post_vfs"):
        if compiled.policies.scripts.get(method):
            raise ValueError(
                f"{label}: {method} is incompatible with synced mount "
                f"{first!r}"
            )
    visibility = compiled.visibility
    mode_paths = [
        path
        for path, mode in (compiled.policies.mount_modes or {}).items()
        if mode is not MountMode.EXEC
    ]
    if visibility.shown is not None:
        mode_paths.extend(
            entry.path
            for entry in visibility.shown.entries
            if entry.mode is not None and entry.mode is not MountMode.EXEC
        )
    mode_heads = [
        norm_dir(resolve_path(show_head(path), "/")) for path in mode_paths
    ]
    for stated in prefixes:
        prefix = resolve_path(stated, "/")
        if hidden_under(visibility, prefix) or (
            prefix != stated and hidden_under(visibility, stated)
        ):
            raise ValueError(
                f"{label}: hide is incompatible with synced mount {prefix!r}"
            )
        root = norm_dir(prefix)
        if any(
            root.startswith(head) or head.startswith(root)
            for head in mode_heads
        ):
            raise ValueError(
                f"{label}: mode cap is incompatible with synced mount "
                f"{prefix!r}"
            )


def validate_mounted_sync(prefix: str, vfs: BaseVFS) -> None:
    if not isinstance(vfs, SqlVFS):
        raise ValueError(f"mount {prefix!r}: sync requires vfs: sql")
    validate_sync_storage(prefix, {"driver": vfs.accessor.driver})


def validate_sync_prefixes(
    mounts: Iterable[str], synced: Mapping[str, MountSyncConfig]
) -> list[str]:
    if not synced:
        return []
    roots = [resolve_path(prefix, "/") for prefix in synced]
    if "/" in roots:
        raise ValueError("sync is not supported on the root mount")
    live = [
        resolve_path(prefix, "/") for prefix in mounts if prefix not in synced
    ]
    for index, prefix in enumerate(roots):
        root = norm_dir(prefix)
        for other in roots[:index]:
            peer = norm_dir(other)
            if root.startswith(peer) or peer.startswith(root):
                raise ValueError(
                    f"synced mounts {other!r} and {prefix!r} overlap"
                )
        for other in live:
            peer = norm_dir(other)
            if peer.startswith(root) or (
                other != "/" and root.startswith(peer)
            ):
                raise ValueError(
                    f"live mount {other!r} overlaps synced mount {prefix!r}"
                )
    return roots


def validate_sync_machine(
    name: str, mount_type: Any, synced: Sequence[MountSyncConfig]
) -> None:
    if any(sync.mode == "never" for sync in synced):
        if mount_type not in ("mirage", "both") and not (
            isinstance(mount_type, SecretRef) or is_config_pointer(mount_type)
        ):
            raise ValueError(
                f"machine {name!r}: sync: never requires mount_type mirage or both"
            )
    elif mount_type == "own" and synced:
        raise ValueError(
            f"machine {name!r}: mount_type own is incompatible with synced mounts"
        )
