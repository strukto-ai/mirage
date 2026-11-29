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
import builtins
import io
import logging
import os
import shutil
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from types import ModuleType
from typing import Any, cast

from mirage.bridge.sync import handed
from mirage.cache.file.mixin import FileCacheMixin
from mirage.concurrency.limiter import run_blocking
from mirage.execution.job import JobTable
from mirage.execution.process.table import ProcessTable
from mirage.io.async_line_iterator import release_inputs
from mirage.machine.types import MachineMemory, MachineStart
from mirage.observe.store import ObserverStore
from mirage.runtime.python.host.fs import HostFs, make_rmtree, os_routing
from mirage.runtime.python.host.open import make_open
from mirage.workspace.files import WorkspaceFiles
from mirage.workspace.mount.namespace.store import NamespaceStore
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session.manager import SessionManager
from mirage.workspace.store import WorkspaceStateStore
from mirage.workspace.workspace.events import EventManager
from mirage.workspace.workspace.kernel_mounts import KernelMounts

logger = logging.getLogger(__name__)

# An attribute a ``with`` block replaced: the module, the name and what
# the name held before.
Patched = tuple[ModuleType, str, Callable[..., Any]]


@dataclass(slots=True)
class CloseDeps:
    """What closing a workspace releases (``close_workspace``).

    Attributes:
        sessions (SessionManager): settled first, so a pending write
            lands.
        events (EventManager): detached before anything it reads goes.
        cache (FileCacheMixin): cleared and closed last.
        owns_state_store (bool): the workspace built its state store.
        state_store (WorkspaceStateStore): where the state lives.
        closers (list[Callable[[], Awaitable[None]]]): the policy
            scripts and line runtimes, closed once the jobs stop.
        job_table (JobTable): the background jobs.
        processes (ProcessTable): the managed runners.
        registry (MountRegistry): the mounts.
        shared_mounts (set[int]): ids of the VFSes a sibling workspace
            still uses.
        kernel_mounts (KernelMounts): the FUSE mounts.
        drop_state (bool): delete the workspace's state from its store
            once nothing writes it any more, before the store closes.
        workspace_id (str): the workspace whose state is dropped.
        planes (Sequence[NamespaceStore | ObserverStore]):
            the stores the state lives in, however they were wired.
        blocked_loop (asyncio.AbstractEventLoop | None): the loop a sync
            ``with`` block is exiting inside, which runs nothing until
            the close returns.
        machine_memory (MachineMemory | None): where the workspace keeps
            the machines Mirage started; a delete keeps there the ones it
            could not remove.
    """

    sessions: SessionManager
    events: EventManager
    cache: FileCacheMixin
    owns_state_store: bool
    state_store: WorkspaceStateStore
    closers: list[Callable[[], Awaitable[None]]]
    job_table: JobTable
    processes: ProcessTable
    registry: MountRegistry
    shared_mounts: set[int]
    kernel_mounts: KernelMounts
    drop_state: bool
    workspace_id: str
    planes: Sequence[NamespaceStore | ObserverStore]
    blocked_loop: asyncio.AbstractEventLoop | None = None
    machine_memory: MachineMemory | None = None


def patch_process(
    files: WorkspaceFiles,
    loop: asyncio.AbstractEventLoop,
) -> list[Patched]:
    """Point ``open`` and ``os`` at the workspace for a ``with`` block.

    Each entry point is installed as an attribute on the module that owns the
    name, never as a replacement module in ``sys.modules``, because a
    module imported before the block holds its own reference to the
    real one: a script whose ``import os`` sits at the top of the file
    would never have seen a swapped entry, and neither would
    ``pathlib``, ``shutil`` or ``glob``. Patching the attribute reaches
    all of them, and ``os.path`` comes along for free because
    ``posixpath`` reads ``os.stat`` off that same module at call time.
    ``open`` needs the same treatment twice: it is also ``io.open``,
    which is the one ``pathlib`` calls. ``shutil.rmtree`` is the one name
    past those: it walks a tree by descriptor, and a mount has none (see
    ``make_rmtree``).

    The block gets ONE event loop, driven a call at a time, that every
    patched call and the closing ``close()`` share. Without it each call
    reached ``asyncio.run``, so a VFS holding a connection pool bound
    that pool to a loop that was closed before the next call, and the
    close at the end of the block died with "Event loop is closed" (redis
    is the one that shows it; any pooled async client would).

    Args:
        files (WorkspaceFiles): the workspace's ``ws.vfs``.
        loop (asyncio.AbstractEventLoop): the block's loop.

    Returns:
        list[Patched]: what the block replaced, for ``unpatch_process``.
    """
    router = HostFs(files, loop)
    opener = cast(Any, make_open(files, loop, router))
    routing = os_routing(router)
    patched: list[Patched] = [
        (builtins, "open", builtins.open),
        (io, "open", io.open),
        (shutil, "rmtree", shutil.rmtree),
        *((os, name, getattr(os, name)) for name in routing),
    ]
    builtins.open = opener
    io.open = opener
    shutil.rmtree = cast(Any, make_rmtree(files, loop))
    for name, fn in routing.items():
        setattr(os, name, fn)
    return patched


def unpatch_process(patched: list[Patched]) -> None:
    """Restore the process-level ``open`` and ``os`` patched on entry.

    Args:
        patched (list[Patched]): what ``patch_process`` replaced.
    """
    for module, name, fn in patched:
        setattr(module, name, fn)


async def _keep_machines(
    memory: MachineMemory | None,
    left: dict[str, str],
    starts: dict[str, MachineStart],
) -> None:
    """Keep, past a delete, each machine Mirage started that is still
    there: one whose removal failed, or whose entry the config no longer
    names; and each start still under way, whose tag is how a later
    delete finds the machine it may have made. A later build of the
    workspace that names it again removes it as that one is deleted.

    Args:
        memory (MachineMemory | None): where the workspace keeps them.
        left (dict[str, str]): the machines still kept, by name.
        starts (dict[str, MachineStart]): the starts still under way, by
            name.
    """
    for name, instance in left.items():
        logger.warning(
            "machine %s: %s was not removed with its workspace, and is "
            "kept so a later delete removes it",
            name,
            instance,
        )
        if memory is not None:
            await memory.remember(name, instance)
    for name, start in starts.items():
        logger.warning(
            "machine %s: the start tagged %s was not settled with its "
            "workspace, and is kept so a later delete finds what it made",
            name,
            start.tag,
        )
        if memory is not None:
            await memory.begin_start(name, start)


async def _drop_state(deps: CloseDeps) -> None:
    """Delete the workspace's state: its own planes, then its store scope.

    A plane store passed in directly is not the state store's, so the
    store's drop alone would leave it holding the workspace.

    Args:
        deps (CloseDeps): what the workspace owns.
    """
    for plane in deps.planes:
        await plane.clear()
    await deps.state_store.drop(deps.workspace_id)


async def close_workspace(deps: CloseDeps) -> list[BaseException]:
    """Release everything the workspace owns; the caller runs it once.

    Order matters: the event runtime goes first (it reads mounts), then
    background jobs, then the line runtimes, then mounts not shared
    with a sibling workspace, then the state store if this workspace
    built it, then the kernel mounts, and finally the cache.

    Jobs are settled here rather than merely cancelled. ``kill_all``
    records the outcome and finishes each console, which is what releases
    a reader parked on ``wait_finished``; a bare cancel leaves the job
    RUNNING with no ending chunk and that reader waits forever. The
    process table then joins the managed runners before their mounts are
    released, and the consoles close only after that join: a runner still
    unwinding writes its ending chunk as it settles, and a Redis console
    written after close reconnects a client that nothing closes again.

    Args:
        deps (CloseDeps): what the workspace owns.

    Returns:
        list[BaseException]: what failed, in order; teardown went on
        past each.
    """
    failures: list[BaseException] = []

    async def settle(*work: Awaitable[Any]) -> None:
        results = await asyncio.gather(*work, return_exceptions=True)
        failures.extend(
            result for result in results if isinstance(result, BaseException)
        )

    await settle(deps.sessions.settle())
    await settle(deps.events.detach())
    await settle(deps.job_table.kill_all())
    await settle(
        release_inputs(
            [
                source
                for session in deps.sessions.list()
                for source in session.open_inputs()
            ]
        ),
        *(
            session.end_substitutions(wait=False)
            for session in deps.sessions.list()
        ),
    )
    try:
        deps.processes.stop()
    except Exception as exc:
        failures.append(exc)
    for close in deps.closers:
        await settle(close())
    await settle(deps.processes.drain(deps.blocked_loop))
    # What a job's end handed the loop (``soon``) lands before the mounts go.
    await settle(handed())
    await settle(deps.job_table.close())
    await settle(
        *(
            asyncio.shield(task)
            for task in list(deps.registry.retiring_mounts.values())
        )
    )
    await settle(
        *(
            mount.vfs.close()
            for mount in deps.registry.mounts()
            if id(mount.vfs) not in deps.shared_mounts
        )
    )
    stores = {
        id(mount.index_store): mount.index_store
        for mount in deps.registry.mounts()
    }
    await settle(*(store.close() for store in stores.values()))
    if deps.drop_state:
        # The kernel mounts still serve requests until the sync parts
        # unmount them, and a request may write the very state being
        # deleted, so they go first. A failed drop must not skip the
        # rest of teardown: a mount left up keeps the process alive.
        try:
            await run_blocking(deps.kernel_mounts.close)
        except Exception as exc:
            failures.append(exc)
        # The machines' close removed the ones Mirage started and forgot
        # each; what the workspace still keeps outlives the drop.
        left: dict[str, str] = {}
        starts: dict[str, MachineStart] = {}
        if deps.machine_memory is not None:
            try:
                left = await deps.machine_memory.remembered()
                starts = await deps.machine_memory.machine_starts()
            except Exception as exc:
                failures.append(exc)
        await settle(_drop_state(deps))
        await settle(_keep_machines(deps.machine_memory, left, starts))
    if deps.owns_state_store:
        await settle(deps.state_store.close())
    try:
        await settle(run_blocking(deps.kernel_mounts.close))
    finally:
        for job in deps.job_table.all_running_jobs():
            job.cancel()
    await settle(deps.cache.clear())
    await settle(deps.cache.close())
    return failures
