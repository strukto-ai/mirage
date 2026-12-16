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

import asyncio
import inspect
from collections.abc import Callable, Iterable, Mapping, Sequence
from functools import partial

from mirage.cache.file.io import mutation_lock
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index import IndexConfig
from mirage.cache.index.store import IndexCacheStore
from mirage.execution.machine.table import MachineTable
from mirage.machine.sync.config import check_mount_sync
from mirage.machine.sync.validation import validate_mounted_sync
from mirage.policy.builtin.output_cap import check_command_limits
from mirage.shell.constants import BIN_PREFIX
from mirage.types import (
    DEFAULT_READ_SPEC,
    MountMode,
    ReadSpec,
    VFSName,
    WritePolicy,
)
from mirage.utils.path import norm, norm_dir
from mirage.vfs.base import BaseVFS
from mirage.vfs.history import HISTORY_PREFIX
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.constants import LOCAL_PREFIXES, MACHINE_MARK
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.read_policy import check_read_capability
from mirage.workspace.mount.spec import Mount
from mirage.workspace.mount.write_policy import (
    check_write_capability,
    coerce_write_policy,
)
from mirage.workspace.workspace.types import MountSpec, VFSMount


def check_vfs(prefix: str, vfs: BaseVFS) -> None:
    """Refuse a mount value that is not a VFS, naming the mount.

    ``MountSpec.VFS`` is annotated ``BaseVFS`` but the class is
    a plain dataclass, so nothing enforced it and the wrong value rode
    all the way to ``install_mounts``, where it surfaced as
    ``'X' object has no attribute 'set_index'`` -- a method the caller
    never called, in a file they never touched, with no mount named.

    The coroutine arm is spelled out because it is the mistake this
    function exists for: 0.0.5 briefly made ``build_vfs`` async, so
    every caller written against 0.0.3/0.0.4 handed the mount table an
    un-awaited coroutine.

    Args:
        prefix (str): the mount point the value was given for.
        vfs (BaseVFS): the value to check.

    Raises:
        TypeError: ``vfs`` is a coroutine or not a BaseVFS.
    """
    if inspect.iscoroutine(vfs):
        raise TypeError(
            f"mount {prefix!r}: got a coroutine, not a VFS. "
            "build_vfs() is synchronous; if you wrote "
            "`await build_vfs(...)` against 0.0.5, drop the await."
        )
    if not isinstance(vfs, BaseVFS):
        raise TypeError(
            f"mount {prefix!r}: expected a BaseVFS, got {type(vfs).__name__}"
        )


def local_mounts(
    mounts: Mapping[str, VFSMount | str], machines: Sequence[str]
) -> dict[str, VFSMount]:
    """The mount table with each ``"@<machine>"`` entry that machine's own
    files at the prefix, and, in a workspace with machines, ``/tmp`` and
    ``/dev/shm`` every machine's own unless a mount claims them.

    Args:
        mounts (Mapping[str, VFSMount | str]): the constructor mapping.
        machines (Sequence[str]): the workspace's machine names.

    Raises:
        ValueError: a string that is not ``"@<machine>"``, or names a
            machine the workspace lacks.
    """
    table: dict[str, VFSMount] = {}
    for prefix, value in mounts.items():
        if isinstance(value, str):
            name = value.removeprefix(MACHINE_MARK)
            if name == value or not name:
                raise ValueError(
                    f"mount {prefix!r}: {value!r} is not a VFS; a string "
                    f"names a machine, as {MACHINE_MARK + '<machine>'!r}"
                )
            if name not in machines:
                known = ", ".join(repr(m) for m in machines) or "none"
                raise ValueError(
                    f"mount {prefix!r}: no machine {name!r} "
                    f"(machines: {known})"
                )
            value = machine_mount(norm(prefix), name)
        table[prefix] = value
    if machines:
        claimed = {norm(prefix) for prefix in table}
        for prefix in LOCAL_PREFIXES:
            if prefix not in claimed:
                table[prefix] = machine_mount(prefix)
    return table


def machine_mount(root: str, machine: str | None = None) -> Mount:
    """The machines' own files at ``root``, recorded as the registry's
    ``machine`` VFS, so a snapshot rebuilds the mount from its config.

    Args:
        root (str): the path on each machine, the same as the prefix.
        machine (str | None): the one machine whose files it shows; None
            for every machine.
    """
    config = MachineVFSConfig(
        root=root, machines=None if machine is None else (machine,)
    )
    return Mount(vfs=MachineVFS(config), vfs_ref=VFSName.MACHINE)


def bind_machine_mounts(
    mounts: Iterable[MountEntry], machines: MachineTable, default: str | None
) -> None:
    """Hand every machine mount the workspace's machines.

    Args:
        mounts (Iterable[MountEntry]): the workspace's mounts.
        machines (MachineTable): its machines.
        default (str | None): where a new name lands when a mount's
            config names no ``default_machine``; None for a workspace
            without machines.

    Raises:
        ValueError: a machine mount names a machine the workspace lacks,
            or the workspace has none.
    """
    for entry in mounts:
        if not isinstance(entry.vfs, MachineVFS):
            continue
        if default is None:
            raise ValueError(
                f"mount {entry.prefix!r}: a machine mount needs a workspace "
                "with machines"
            )
        entry.vfs.bind_machines(machines, default)


def normalize_mounts(
    mounts: dict[str, VFSMount],
    default_mode: MountMode,
    default_read: ReadSpec,
    index: IndexConfig | None = None,
    *,
    default_write: WritePolicy = WritePolicy.UNCONDITIONAL,
    caching: bool = True,
) -> list[MountSpec]:
    """Narrow every accepted ``mounts`` spelling to one shape.

    Every spelling converges here, which is why this is where a mount's
    read policy is checked against what its backend can honour: one
    verdict per mount, whatever entry point declared it.

    Args:
        mounts (dict[str, VFSMount]): the constructor mapping.
        default_mode (MountMode): mode for entries that name none.
        default_read (ReadSpec): read policy for entries that name none.
        index (IndexConfig | None): the workspace index a mount that
            names none is given, which a listing-only fresh is judged on.
        default_write (WritePolicy): write policy for entries that name
            none.
        caching (bool): whether the workspace's file cache keeps anything
            (a zero limit keeps nothing, so no write would have a version).

    Raises:
        TypeError: a tuple entry is not (VFS, mode) or
            (VFS, mode, command_limits), or an entry's VFS is
            not a :class:`BaseVFS`.
        ValueError: a mount declares a read policy its backend cannot
            honour.
    """
    specs: list[MountSpec] = []
    for prefix, value in mounts.items():
        if isinstance(value, Mount):
            specs.append(
                MountSpec(
                    prefix=prefix,
                    vfs=value.vfs,
                    mode=value.mode
                    if value.mode is not None
                    else default_mode,
                    backend=value.backend,
                    mountpoint=value.mountpoint,
                    command_limits=dict(value.command_limits or {}),
                    vfs_ref=value.vfs_ref,
                    sync=check_mount_sync(value.sync)
                    if value.sync is not None
                    else None,
                    index=value.index,
                    read=value.read
                    if value.read is not None
                    else default_read,
                    write=coerce_write_policy(value.write)
                    if value.write is not None
                    else default_write,
                )
            )
        elif isinstance(value, tuple):
            if len(value) not in (2, 3):
                raise TypeError(
                    "VFS tuples must be (VFS, mode) or "
                    "(VFS, mode, command_limits)"
                )
            command_limits = (
                dict(value[2]) if len(value) == 3 and value[2] else {}
            )
            specs.append(
                MountSpec(
                    prefix=prefix,
                    vfs=value[0],
                    mode=value[1],
                    command_limits=command_limits,
                    read=default_read,
                    write=default_write,
                )
            )
        else:
            specs.append(
                MountSpec(
                    prefix=prefix,
                    vfs=value,
                    mode=default_mode,
                    read=default_read,
                    write=default_write,
                )
            )
    for spec in specs:
        check_vfs(spec.prefix, spec.vfs)
        check_read_capability(
            spec.prefix,
            spec.vfs,
            spec.read,
            spec.index if spec.index is not None else index,
        )
        check_write_capability(
            spec.prefix,
            spec.vfs,
            spec.write,
            spec.mode,
            caching and spec.vfs.caches_reads,
        )
        if spec.sync is not None:
            validate_mounted_sync(spec.prefix, spec.vfs)
    return specs


def install_mounts(
    registry: MountRegistry,
    specs: list[MountSpec],
    index: IndexConfig | None,
    default_mode: MountMode,
) -> bool:
    """Mount every spec, adding an implicit scratch root if none claims /.

    A workspace-level ``index`` builds every mount's store, its TTL
    included: the config names the store the whole workspace shares, so
    a VFS that declares ``index_ttl = 0`` caches its listings for the
    workspace's TTL under it, capped by the mount's read ``ttl`` (the
    redis index example relies on exactly
    that to share a RAM mount's listing between two processes). A mount
    that names its own ``index`` keeps it; with neither, the mount runs
    a RAM store at the driver's ``index_ttl``.

    Args:
        registry (MountRegistry): the workspace's mount table.
        specs (list[MountSpec]): the normalized mount specs.
        index (IndexConfig | None): the workspace's index config, or
            None for a per-mount RAM store.
        default_mode (MountMode): mode for the implicit root.

    Returns:
        bool: whether the root mount was synthesized.
    """
    for spec in specs:
        registry.check_vfs_available(spec.vfs)
        entry = registry.mount(
            spec.prefix,
            spec.vfs,
            spec.mode,
            spec.read,
            write=spec.write,
            index=spec.index if spec.index is not None else index,
            vfs_ref=spec.vfs_ref,
            sync=spec.sync,
        )
        if spec.command_limits:
            check_command_limits(
                spec.command_limits, f"mount {spec.prefix}", takes_line=False
            )
            entry.command_limits.update(spec.command_limits)
        registry.settle_walk_limit(entry)
    implicit_root = registry.root_mount is None
    if implicit_root:
        # Pinned bounded, not inherited. This anchor is synthesized after
        # `normalize_mounts` has run, so it never meets the capability
        # verdict -- and RAM does not cache reads, so a workspace-level
        # `fresh` would stamp on it exactly the combination the verdict
        # exists to refuse. It is snapshotted like any other mount, so
        # that stray policy came back as a refusal on restore.
        registry.anchor_root(
            registry.mount(
                "/",
                RAMVFS(),
                default_mode,
                DEFAULT_READ_SPEC,
                write=WritePolicy.UNCONDITIONAL,
            )
        )
    return implicit_root


async def clear_mount_cache(
    cache: FileCacheMixin | None, prefix: str, indices: list[IndexCacheStore]
) -> None:
    """Drop a mount's cache state atomically with deferred file-cache fills."""

    async def clear_indices() -> None:
        for index in dict.fromkeys(indices):
            await index.invalidate_prefix(prefix.rstrip("/"))

    if cache is None:
        await clear_indices()
        return
    async with mutation_lock(cache):
        await cache.remove(prefix.rstrip("/") or "/", subtree=True)
        await clear_indices()


def prepare_added_mount(
    registry: MountRegistry, entry: MountEntry, previous: list[MountEntry]
) -> None:
    """Keep synchronous registration; I/O awaits removal of shadowed state."""
    indices = [entry.index_store]
    indices.extend(
        m.index_store for m in previous if entry.prefix.startswith(m.prefix)
    )
    entry.before_use = partial(
        clear_mount_cache, registry.file_cache, entry.prefix, indices
    )


async def unmount_prefix(
    registry: MountRegistry,
    prefix: str,
    is_shutting_down: Callable[[], bool],
    shared_mounts: set[int],
    on_unmount: Callable[[str], None],
) -> None:
    """Remove one mount and close its VFS.

    The virtual root, the device mount, and the history view are
    permanent. A VFS another workspace shares stays open. Admitted
    calls and streams finish first; callers must consume or close
    streams. Closed instances cannot be mounted again. Commands and
    operations belong to each mount, so removing one leaves other
    mounts of the same kind intact.

    Args:
        registry (MountRegistry): the workspace's mount table.
        prefix (str): the mount's virtual prefix.
        is_shutting_down: live admission check after asynchronous cleanup.
        shared_mounts: instances owned by another workspace.
        on_unmount (Callable[[str], None]): publish the detached prefix
            before waiting for admitted calls to finish.

    Raises:
        ValueError: the prefix names a permanent mount.
    """
    norm = norm_dir(prefix)
    if norm == "/":
        raise ValueError(f"cannot unmount the virtual root: {prefix!r}")
    if norm == "/dev/":
        raise ValueError("cannot unmount reserved prefix: '/dev/'")
    if norm == HISTORY_PREFIX + "/":
        raise ValueError(f"cannot unmount history view: {HISTORY_PREFIX!r}")
    if norm == BIN_PREFIX + "/":
        raise ValueError(f"cannot unmount program view: {BIN_PREFIX!r}")
    entry = registry.try_mount_for_prefix(prefix, include_hidden=True)
    if entry is None:
        raise ValueError(f"no mount at prefix: {norm!r}")
    if entry.retiring:
        raise ValueError(f"mount is being unmounted: {norm!r}")
    entry.retiring = True
    try:
        await clear_mount_cache(registry.file_cache, norm, [entry.index_store])
        if is_shutting_down():
            raise RuntimeError("Workspace is closed")
        if (
            registry.try_mount_for_prefix(prefix, include_hidden=True)
            is not entry
        ):
            raise ValueError(f"mount changed while unmounting: {prefix!r}")
        removed = registry.unmount(prefix)
    except BaseException:
        entry.retiring = False
        raise
    # The mount owns its op table, so dropping the mount drops the ops
    # with it; the facade keeps no second registry to clean up.
    identity = id(removed.vfs)
    shared = identity in shared_mounts
    if not shared:
        registry.retired_mounts[identity] = removed.vfs
    closing = asyncio.create_task(_close_vfs(registry, removed, shared))
    registry.retiring_mounts[identity] = closing

    def release(task: asyncio.Task[None]) -> None:
        registry.retiring_mounts.pop(identity, None)
        # The caller may have been cancelled while shield kept cleanup alive.
        if not task.cancelled():
            task.exception()

    closing.add_done_callback(release)
    on_unmount(norm)
    await asyncio.shield(closing)


async def _close_vfs(
    registry: MountRegistry, entry: MountEntry, shared: bool
) -> None:
    try:
        await entry.activity.wait()
        try:
            if not shared:
                await entry.vfs.close()
        finally:
            await entry.index_store.close()
    finally:
        registry.release_clock(entry.vfs)
