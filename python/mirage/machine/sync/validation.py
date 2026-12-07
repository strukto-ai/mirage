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
from urllib.parse import parse_qsl, urlsplit

from mirage.machine.sync.config import check_mount_sync
from mirage.machine.sync.types import MountSyncConfig
from mirage.policy.profile import SessionProfile
from mirage.secrets.config import SecretRef
from mirage.secrets.sources import is_config_pointer
from mirage.utils.hidden import hidden_under, show_head
from mirage.utils.path import norm, norm_dir
from mirage.vfs.base import BaseVFS
from mirage.vfs.sql.sql import SqlVFS
from mirage.workspace.session.resolve import compile_profile


def _is_memory_sqlite(path: str) -> bool:
    if path in ("", ":memory:"):
        return True
    if path.startswith("file:"):
        uri = urlsplit(path)
        return uri.path == ":memory:" or ("mode", "memory") in parse_qsl(
            uri.query
        )
    return False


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
    policy = profile.policy or {}
    for method in ("pre_vfs", "post_vfs"):
        if policy.get(method):
            raise ValueError(
                f"profile {name!r}: {method} is incompatible with synced mount "
                f"{prefixes[0]!r}"
            )
    compiled = compile_profile(profile.model_copy(update={"policy": None}))
    visibility = compiled.visibility
    modes = compiled.policies.mount_modes or {}
    shown_caps = [
        norm_dir(show_head(entry.path))
        for entry in (visibility.shown.entries if visibility.shown else ())
        if entry.mode is not None
    ]
    for prefix in prefixes:
        if hidden_under(visibility, prefix):
            raise ValueError(
                f"profile {name!r}: hide is incompatible with synced mount {prefix!r}"
            )
        root = norm_dir(prefix)
        if prefix in modes or any(
            root.startswith(head) or head.startswith(root)
            for head in shown_caps
        ):
            raise ValueError(
                f"profile {name!r}: mode cap is incompatible with synced mount "
                f"{prefix!r}"
            )


def validate_mounted_sync(
    prefix: str, vfs: BaseVFS, sync: MountSyncConfig
) -> MountSyncConfig:
    if not isinstance(vfs, SqlVFS):
        raise ValueError(f"mount {prefix!r}: sync requires vfs: sql")
    validate_sync_storage(prefix, {"driver": vfs.accessor.driver})
    if not isinstance(sync, MountSyncConfig):
        raise ValueError(f"mount {prefix!r}: sync must be a MountSyncConfig")
    if sync.mode == "never" and sync.ignore == () and sync.include == ():
        return check_mount_sync(sync.mode)
    return check_mount_sync(
        {"mode": sync.mode, "ignore": sync.ignore, "include": sync.include}
    )


def validate_sync_prefixes(
    mounts: Iterable[str], synced: Mapping[str, MountSyncConfig]
) -> list[str]:
    if not synced:
        return []
    roots = [norm(prefix) for prefix in synced]
    live = [norm(prefix) for prefix in mounts if prefix not in synced]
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
