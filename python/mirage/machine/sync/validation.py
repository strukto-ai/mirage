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

import inspect
import os
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, cast
from urllib.parse import parse_qsl, unquote

from mirage.concurrency.limiter import run_blocking
from mirage.machine.sync.types import MountSyncConfig
from mirage.policy.profile import CompiledProfile, SessionProfile
from mirage.secrets.config import SecretRef
from mirage.secrets.sources import is_config_pointer
from mirage.types import MountMode
from mirage.utils.hidden import hidden_under, show_head
from mirage.utils.path import norm, norm_dir, resolve_path
from mirage.vfs.base import BaseVFS
from mirage.vfs.sql.sql import SqlVFS
from mirage.vfs.sql.types import SqlDialect, SqlDriver, SyncSqlDriver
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
    root = config.get("root")
    if isinstance(root, str) and norm(root) != "/":
        raise ValueError(
            f"mount {prefix!r}: sync requires SQL storage rooted at '/'"
        )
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
    else:
        dialect = getattr(driver, "dialect", None)
        if dialect is not None and dialect != SqlDialect.SQLITE:
            raise ValueError(f"mount {prefix!r}: sync requires SQLite storage")
        if (
            isinstance(location, str)
            and not location.startswith(":memory:#")
            and not _is_memory_sqlite(location)
            and not (isinstance(path, str) and _is_memory_sqlite(path))
        ):
            return
    raise ValueError(f"mount {prefix!r}: sync requires persistent SQL storage")


def _backing_key_of(driver: SqlDriver) -> str | None:
    backing_id = getattr(driver, "backing_id", None)
    return backing_id if isinstance(backing_id, str) else None


async def activate_sync_driver(
    prefix: str, driver: SqlDriver
) -> SyncSqlDriver:
    """Bootstrap and confirm a SQL driver for sync activation, then verify
    exclusive persistent SQLite ownership.

    Args:
        prefix (str): the synced mount prefix.
        driver (SqlDriver): the driver to activate.
    """
    if getattr(driver, "dialect", None) != SqlDialect.SQLITE:
        raise ValueError(f"mount {prefix!r}: sync requires SQLite storage")
    validate_sync_storage(prefix, {"driver": driver})
    sync = getattr(driver, "sync", None)
    if (
        not callable(sync)
        or inspect.iscoroutinefunction(sync)
        or inspect.iscoroutinefunction(getattr(sync, "__call__", None))
    ):
        raise ValueError(
            f"mount {prefix!r}: sync requires a synchronous driver sync() confirmation"
        )
    result = await run_blocking(sync)
    if inspect.isawaitable(result):
        if inspect.iscoroutine(result):
            result.close()
        raise ValueError(
            f"mount {prefix!r}: sync requires a synchronous driver sync() confirmation"
        )
    if result is not None:
        raise ValueError(
            f"mount {prefix!r}: driver sync() confirmation must return None"
        )
    if not driver.exclusive:
        raise ValueError(
            f"mount {prefix!r}: sync requires an exclusive SQLite driver"
        )
    return cast(SyncSqlDriver, driver)


def validate_sync_backings(
    mounts: Mapping[str, BaseVFS],
    synced: Mapping[str, MountSyncConfig],
) -> None:
    """Verify no synced SQL mount shares a backing driver or database identity
    with another mount (synced or unsynced, including subroot views).

    Args:
        mounts (Mapping[str, BaseVFS]): all mounted VFS instances by prefix.
        synced (Mapping[str, MountSyncConfig]): synced mount configurations by prefix.
    """
    if not synced:
        return
    synced_by_driver: dict[int, str] = {}
    synced_by_backing: dict[str, str] = {}
    synced_by_location: dict[str, str] = {}
    synced_no_backing_by_location: dict[str, str] = {}
    for stated in synced:
        vfs = mounts.get(stated)
        if not isinstance(vfs, SqlVFS):
            continue
        prefix = resolve_path(stated, "/")
        driver = vfs.accessor.driver
        driver_id = id(driver)
        backing = _backing_key_of(driver)
        owner = synced_by_driver.get(driver_id) or (
            synced_by_backing.get(backing)
            or synced_no_backing_by_location.get(driver.location)
            if backing is not None
            else synced_by_location.get(driver.location)
        )
        if owner is not None:
            raise ValueError(
                f"mounts {owner!r} and {prefix!r} share "
                "a synced SQL database backing"
            )
        synced_by_driver[driver_id] = prefix
        synced_by_location[driver.location] = prefix
        if backing is not None:
            synced_by_backing[backing] = prefix
        else:
            synced_no_backing_by_location[driver.location] = prefix
    for stated, vfs in mounts.items():
        if stated in synced or not isinstance(vfs, SqlVFS):
            continue
        prefix = resolve_path(stated, "/")
        driver = vfs.accessor.driver
        backing = _backing_key_of(driver)
        owner = synced_by_driver.get(id(driver)) or (
            synced_by_backing.get(backing)
            or synced_no_backing_by_location.get(driver.location)
            if backing is not None
            else synced_by_location.get(driver.location)
        )
        if owner is not None:
            raise ValueError(
                f"mount {prefix!r} shares a SQL database backing with synced "
                f"mount {owner!r}"
            )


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
    mount_modes = compiled.policies.mount_modes or {}
    show_entries = (
        visibility.shown.entries if visibility.shown is not None else ()
    )
    show_heads = [
        norm_dir(resolve_path(show_head(entry.path), "/"))
        for entry in show_entries
        if entry.mode is not None and entry.mode is not MountMode.EXEC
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
        cap = mount_modes.get(norm(stated), MountMode.EXEC)
        if cap is not MountMode.EXEC or any(
            root.startswith(head) or head.startswith(root)
            for head in show_heads
        ):
            raise ValueError(
                f"{label}: mode cap is incompatible with synced mount "
                f"{prefix!r}"
            )


def validate_mounted_sync(prefix: str, vfs: BaseVFS) -> None:
    if not isinstance(vfs, SqlVFS):
        raise ValueError(f"mount {prefix!r}: sync requires vfs: sql")
    validate_sync_storage(
        prefix, {"driver": vfs.accessor.driver, "root": vfs.accessor.root}
    )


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
