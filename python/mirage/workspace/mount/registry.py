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
import errno
import json
import logging
from collections.abc import Awaitable, Callable, Iterable, Iterator, Sequence
from typing import Any, Protocol
from weakref import WeakValueDictionary

from mirage.cache.file.io import mutation_lock
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index import NULL_INDEX, IndexCacheStore, IndexConfig
from mirage.cache.index.config import Evicted
from mirage.cache.index.factory import build_index
from mirage.cache.index.scope import command_started
from mirage.cache.manager import CacheManager
from mirage.cache.staged.constants import STAGED_LIMIT
from mirage.cache.staged.stage import Stage, StagedRoom
from mirage.cache.staged.types import StagedFile
from mirage.commands.builtin.general import COMMANDS as GENERAL_COMMANDS
from mirage.commands.builtin.generic_bind.factory import GENERIC_COMMANDS
from mirage.commands.cli.walk import leaf_options, walk
from mirage.commands.spec import parse_command
from mirage.context import (
    Caller,
    current_caller,
    effective_path_mode,
    session_visibility,
    strongest_mode_under,
)
from mirage.core.api.base import BackendClient
from mirage.core.api.responses import ListingBodies
from mirage.errors.fs import no_mount
from mirage.errors.types import NoMountError
from mirage.execution.process.session import SessionProcesses
from mirage.io.config import IOConfig
from mirage.io.constants import MAX_BODY_BYTES
from mirage.io.memory import MemoryBudget
from mirage.io.network import (
    NetworkRule,
    NetworkSetting,
    narrowed,
    network_layer,
    network_routes,
)
from mirage.machine.sync.types import MountSyncConfig
from mirage.mount.changes import SERVED_BY, RecentChanges
from mirage.mount.constants import KERNEL_CACHE_SECONDS
from mirage.observe.observer import Observer
from mirage.policy import Decisions, MountRootPolicy, Policies
from mirage.policy.constants import ALL_COMMANDS
from mirage.runtime.base import Runtime
from mirage.runtime.constants import CODE_MODE
from mirage.runtime.stored import StoredValues
from mirage.runtime.types import CodeMode, DispatchFn
from mirage.types import (
    DEFAULT_READ_SPEC,
    Ceilings,
    FileChangeKind,
    Limit,
    MountMode,
    PathSpec,
    ReadPolicy,
    ReadSpec,
    VFSName,
    WritePolicy,
)
from mirage.utils.clock import Clock, SystemClock
from mirage.utils.hidden import path_visible
from mirage.utils.ids import IdSource, SystemIdSource
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import norm_dir
from mirage.utils.size import parse_limit
from mirage.vfs.base import VFS
from mirage.vfs.bin import BinViewVFS
from mirage.vfs.dev import DevVFS
from mirage.vfs.ram import RAMVFS
from mirage.view.types import SessionAccess
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.lookup.constants import line_facts
from mirage.workspace.mount.backends import backend_commands
from mirage.workspace.mount.constants import DEV_PREFIX
from mirage.workspace.mount.errors import (
    MountCommandAmbiguous,
    MountCommandUnsupported,
    SharedStorageError,
)
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.write_policy import keeps_versions
from mirage.workspace.session.session import SessionState
from mirage.workspace.tools.registry import ToolRegistry
from mirage.workspace.types import MountRow

logger = logging.getLogger(__name__)


class ReadReconciler(Protocol):
    """What the registry needs from a reconciler.

    Depending on this local interface (not the concrete ``Reconciler``)
    keeps the dependency pointing down: ``reconcile`` imports the mount
    layer, not the other way round. The Reconciler satisfies it structurally.
    """

    async def on_gone(
        self, gone: list[Evicted], excluded: tuple[str, ...] = ()
    ) -> None: ...

    async def may_serve_listing(
        self, mount: MountEntry, folder: str, version: str | None
    ) -> bool: ...


WriteOut = Callable[[Stage, Caller, list[StagedFile] | None], Awaitable[None]]


def _owning_mount(mounts: list[MountEntry], path: str) -> MountEntry | None:
    """The mount owning ``path`` by ``owner_prefix``'s rule, every lookup
    of a file call going through it: a mount keeps its prefix in the form
    the rule compares.

    Args:
        mounts (list[MountEntry]): the mounts that may own it.
        path (str): an absolute virtual path.
    """
    target = norm_dir(path)
    found: MountEntry | None = None
    for mount in mounts:
        if target.startswith(mount.prefix) and (
            found is None or len(mount.prefix) > len(found.prefix)
        ):
            found = mount
    return found


class MountRegistry:
    """Longest-prefix-match router.

    Given a virtual path like "/s3-prod/data/file.json",
    resolves to the mount at "/s3-prod/" and returns the
    stripped VFS path "/data/file.json".

    Args:
        io (IOConfig | None): the workspace's IO knobs; None keeps the
            defaults.
        clock (Clock | None): the clock every index store this registry
            builds reads time through; None means the system clock.
        ids (IdSource | None): where the mounts this registry places
            and the commands it runs draw generated ids and random
            values; None means the system source, stamping ids from
            ``clock``.
    """

    def __init__(
        self,
        io: IOConfig | None = None,
        clock: Clock | None = None,
        ids: IdSource | None = None,
    ) -> None:
        self.io = io if io is not None else IOConfig()
        self.clock: Clock = clock if clock is not None else SystemClock()
        self._clocks_bound = False
        self.ids: IdSource = (
            ids if ids is not None else SystemIdSource(self.clock)
        )
        # The file changes a machine's kernel may still hold, which a
        # program waits out before it starts there.
        self.changes = RecentChanges(self.clock, KERNEL_CACHE_SECONDS)
        # Scopes the redis index stores this registry builds; the
        # workspace sets it.
        self.workspace_id: str | None = None
        self.session_processes: (
            Callable[[SessionState], SessionProcesses] | None
        ) = None
        # Fetches the managed names a tree a mount serves reads, once the
        # executor has picked that mount; the workspace sets it.
        self.fill_env: (
            Callable[[SessionState, frozenset[str]], Awaitable[None]] | None
        ) = None
        self.observer: Observer | None = None
        self._mounts: list[MountEntry] = []
        self._ram_stores: list[RAMVFS] | None = None
        # Moves with every change to the mount table, so a copy of it
        # knows when to take it again; and whether any mount's callback
        # decides who is told of it.
        self._version = 0
        self._viewed = False
        # Each mount's nested prefixes until the mount table changes.
        self._excluded: dict[str, tuple[str, ...]] = {}
        # ``mount_rows`` as last built; a mount, an unmount or the
        # anchor changing clears it.
        self._rows: list[MountRow] | None = None
        self.retiring_mounts: dict[int, asyncio.Task[None]] = {}
        self.retired_mounts: WeakValueDictionary[int, VFS] = (
            WeakValueDictionary()
        )
        self._root: MountEntry | None = None
        # The root the workspace adds when no mount claims `/`.
        self._anchor: MountEntry | None = None
        # Workspace-level command -> runtime bindings (first listed
        # capturer wins). The two runtime fields below are written
        # only by the workspace's Runtimes, on construction and on every
        # add_machine/remove_machine. The dispatcher injects the
        # bound runtime only for commands that have one, so it cannot
        # tell python3 from grep.
        self.runtime_bindings: dict[str, Runtime[Any]] = {}
        # The ordered runtime world. The CLI script arm
        # selects an interpreter from it (a machine: pin or the
        # script's language), which the bindings dict cannot answer:
        # an entry behind another capturer never binds a command.
        self.runtime_entries: list[Runtime[Any]] = []
        self.command_limits: dict[str, Limit] = {}
        # The workspace's max_memory, over the bytes its RAM mounts hold;
        # None for no cap.
        self.memory: MemoryBudget | None = None
        # The most rows each RAM index it builds holds, from max_memory;
        # None for no bound.
        self.index_rows: int | None = None
        self.body_limit = MAX_BODY_BYTES
        # The workspace's max_env, the bytes each session's shell state
        # may hold; None for no cap.
        self.max_env: int | None = None
        # The host's ceilings, which hold what the workspace sets.
        self.ceilings = Ceilings()
        # The rule the workspace's connections are judged by; None for no
        # limit.
        self.network: NetworkRule | None = None
        # The workspace's system_time on its clock, which what the agent
        # sees reads; None for the host's time.
        self.system_clock: Clock | None = None
        # The rule each profile's ``network`` narrows it to, by the layer
        # it adds, with the rule it narrowed.
        self._networks: dict[
            str, tuple[NetworkRule | None, NetworkRule | None]
        ] = {}
        # Command admission policies. Policies itself is a bare
        # mechanism; the registry hands it the POSIX mount-root rule
        # (mount-root semantics are mount semantics), and user policies
        # follow it (the document's deny rules, then Workspace policies=).
        # Registry-hosted like runtime_bindings so the executor reaches
        # them without new parameter threading.
        self.policies = Policies(root=MountRootPolicy(self))

        # Installed CLIs. Not mount state: CLIs are fully separate from
        # mounts (a CLI exists because it was installed, never because
        # storage was mounted). The registry object is just the vehicle
        # that already reaches every dispatch site, same as the
        # runtime fields above.
        self.tools = ToolRegistry(
            lambda: [m.vfs.client for m in self._mounts], self.clock
        )
        # Whose code mode a program's functions answer as; the workspace
        # sets it.
        self.code_mode: CodeMode = CODE_MODE
        self.code_mode_limits = CodeModeLimits()
        # What each session's programs keep for a later one (`store` and
        # `load`), by session id; a session's go when it closes.
        self.stored: dict[str, StoredValues] = {}
        # The workspace-level default a mount overrides, kept so the
        # runtime entry point (`Workspace.add_mount`) has something to resolve
        # an unset policy against.
        self._default_read: ReadSpec = DEFAULT_READ_SPEC
        self._default_write: WritePolicy = WritePolicy.UNCONDITIONAL
        self._file_cache: FileCacheMixin | None = None
        self._reconciler: ReadReconciler | None = None
        self._dispatch: DispatchFn | None = None
        # The room every unit's stage holds its files in, and the
        # dispatcher's landing of a stage, wired in by the workspace.
        self.staged_room = StagedRoom(
            parse_limit(STAGED_LIMIT, "staged_limit")
        )
        self._write_out: WriteOut | None = None
        # Explicit at the construction site: /dev does not cache reads,
        # so its policy can only ever be bounded, and it keeps no index,
        # since a path-only index would expose one session's descriptors
        # to another.
        self.mount(
            DEV_PREFIX,
            DevVFS(),
            MountMode.WRITE,
            DEFAULT_READ_SPEC,
            write=WritePolicy.UNCONDITIONAL,
            store=NULL_INDEX,
        )

    async def drop_caches(self, by: BackendClient | None = None) -> None:
        """Drop what a write past the dispatcher may have made stale.

        Native code (an external program, a remote runtime line) or an
        account CLI changed its service with no path the dispatcher saw,
        so per-path invalidation has nothing to aim at: after `gws sheets
        spreadsheets create` the new file has no cache entry to expire,
        which is exactly the case that matters. Every mount the write may
        have reached drops what it keeps (``MountEntry.drop_caches``). A
        write verb is rare next to reads, and the cost is one cold listing
        on a mount's next read, never a wrong answer.

        A host that drops them itself, outside any line, says what later
        commands may be served and names no change: one already running
        keeps the answers it has asked for, as a program keeps what it has
        read, and none of them is kept for another command.

        Args:
            by (BackendClient | None): the client that wrote, whose ``reaches``
                names the mounts it may have changed; None for every mount.
        """
        outside = (
            by is None
            and current_caller().session is None
            and command_started() is None
        )
        await self._drop_reached(by, outside)

    async def _drop_reached(
        self, by: BackendClient | None, outside: bool
    ) -> None:
        """Drop what the mounts ``by`` reaches keep.

        Args:
            by (BackendClient | None): the client that wrote, None for every
                mount.
            outside (bool): a host dropped them, outside any line.
        """
        mounts = self.mounts()
        reached = [m for m in mounts if by is None or by.reaches(m.vfs.client)]
        for mount in reached:
            self.changes.note(mount.prefix, dropped=outside)
        cache = self._file_cache
        # Every mount: one clear of the file cache, not a scan per mount.
        every = cache is not None and len(reached) == len(mounts)
        if every and cache is not None:
            # Under the lock a fill checks its read generation with, so a
            # read begun before the write keeps nothing on any mount, as
            # each mount's own drop retires and evicts in one step.
            async with mutation_lock(cache):
                for mount in reached:
                    if mount.cache_manager is not None:
                        mount.cache_manager.retire(outside=outside)
                await cache.clear()
        for mount in reached:
            await mount.drop_caches(bodies=not every, outside=outside)

    async def settle(self, runtime: Runtime[Any]) -> None:
        """Land a runtime's writes when its line ends, however it ended,
        and drop the caches when they went past the dispatcher.

        A runtime serving the workspace over SFTP sent each write through
        the dispatcher, which invalidated that path as it went
        (``file_effects_dispatched``). Any other may have written anywhere
        in its view of the workspace, so every mount drops its caches and
        the next command refetches instead of serving pre-line state.

        Example: `cat /data/x` caches "old"; `python3 job.py` runs in a
        sandbox and writes "new" straight to S3 through its own FUSE
        mount, which the dispatcher never saw; without the drop the next
        `cat /data/x` would serve the stale "old".

        The drop is the runtime's machine's own change, which that
        machine's kernel needs no wait for.

        Args:
            runtime (Runtime): the runtime the line ran on.
        """
        await runtime.settle()
        if not runtime.file_effects_dispatched:
            machine = runtime.machine
            token = SERVED_BY.set(None if machine is None else machine.name)
            try:
                await self._drop_reached(None, outside=False)
            finally:
                SERVED_BY.reset(token)

    @property
    def record_clock(self) -> Clock:
        """The clock a record of what ran is stamped on: the system clock
        when the workspace has one, so the times history shows are what
        the agent sees as now, else the workspace clock. Its monotonic
        time is the workspace clock's either way."""
        return self.clock if self.system_clock is None else self.system_clock

    def network_of(self, setting: NetworkSetting | None) -> NetworkRule | None:
        """The rule a session's lines are held to: the workspace's,
        narrowed by the ``network`` its profile states, its routes over
        the workspace's, built once per setting.

        Args:
            setting (NetworkSetting | None): the session's profile's
                ``network``; None for none.
        """
        layer = None if setting is None else network_layer(setting)
        routes = {} if setting is None else network_routes(setting)
        if layer is None and not routes:
            return self.network
        key = json.dumps([layer, routes], sort_keys=True)
        held = self._networks.get(key)
        if held is None or held[0] is not self.network:
            held = (
                self.network,
                narrowed(self.network, True if setting is None else setting),
            )
            self._networks[key] = held
        return held[1]

    def set_default_read(self, read: ReadSpec) -> None:
        """Install the workspace-level read policy a mount overrides.

        Args:
            read (ReadSpec): the default for mounts that declare none.
        """
        self._default_read = read

    def set_default_write(self, write: WritePolicy) -> None:
        """Install the workspace-level write policy a mount overrides.

        Args:
            write (WritePolicy): the default for mounts that declare none.
        """
        self._default_write = write

    def set_reconciler(self, reconciler: ReadReconciler) -> None:
        self._reconciler = reconciler

    @property
    def dispatch(self) -> DispatchFn | None:
        """The workspace's dispatcher, which a shell glob lists and stats
        through; None until the workspace wires it in, and for a bare
        registry with no workspace behind it."""
        return self._dispatch

    def set_dispatch(self, dispatch: DispatchFn) -> None:
        """Wire in the workspace's dispatcher.

        Args:
            dispatch (DispatchFn): the dispatcher's ``dispatch``.
        """
        self._dispatch = dispatch

    def set_write_out(self, write_out: WriteOut) -> None:
        """Wire in the dispatcher's landing of a unit's stage.

        Args:
            write_out (WriteOut): the dispatcher's ``write_out``.
        """
        self._write_out = write_out

    def open_stage(self) -> Stage | None:
        """The stage for a unit about to run, None when no mount holds
        writes, so the unit's writes land at once."""
        if not any(m.write is WritePolicy.STAGED for m in self._mounts):
            return None
        return Stage(self.staged_room)

    async def write_out(self, stage: Stage, caller: Caller) -> None:
        """End a unit and land every file its stage holds.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller.

        Raises:
            StaleWriteError: a file changed since the session read it.
        """
        stage.close()
        if self._write_out is None:
            stage.drop()
            return
        await self._write_out(stage, caller, None)

    def attach_file_cache(self, cache: FileCacheMixin | None) -> None:
        """Attach the workspace file cache and build per-mount
        CacheManagers.

        Called once by Workspace after the cache store exists. Mounts
        added later get their manager in ``mount()``.

        Args:
            cache (FileCacheMixin | None): Workspace file cache store.
        """
        self._file_cache = cache
        for m in self._mounts:
            self._attach_manager(m)

    async def _may_serve_listing(
        self, m: MountEntry, folder: str, version: str | None
    ) -> bool:
        """Run the shared listing verdict for one mount's cached listing.

        The reconciler is read at call time because ``attach_file_cache``
        runs before ``set_reconciler``, and a manager with none trusts its
        listings. A retiring mount answers False without asking, and EBUSY
        from a mount that began retiring mid-check answers False too.

        Args:
            m (MountEntry): the mount whose listing is in question.
            folder (str): mount-absolute listing key.
            version (str | None): the version stored with the listing.
        """
        reconciler = self._reconciler
        if reconciler is None:
            return True
        if m.retiring:
            return False
        try:
            return await reconciler.may_serve_listing(m, folder, version)
        except OSError as exc:
            if exc.errno != errno.EBUSY:
                raise
            return False

    def _attach_manager(self, m: MountEntry) -> None:
        async def listing_gate(folder: str, version: str | None) -> bool:
            return await self._may_serve_listing(m, folder, version)

        async def cleanup(gone: list[Evicted]) -> None:
            # Read at call time, as the listing gate is; a retiring
            # mount's leftovers go with its teardown instead.
            reconciler = self._reconciler
            if reconciler is not None and not m.retiring:
                await reconciler.on_gone(
                    gone,
                    tuple(
                        e.prefix.rstrip("/")
                        for e in self.descendant_mounts(m.prefix)
                    ),
                )

        kept = tuple(m.client.caches())

        def forget(path: str | None, kind: FileChangeKind) -> None:
            for cache in kept:
                cache.changed(path, kind)

        m.cache_manager = CacheManager(
            self._file_cache,
            m.index_store,
            m.prefix,
            m.vfs.caches_reads
            and self._file_cache is not None
            and self._file_cache.cache_limit > 0,
            lambda path: not m.retiring and self.try_mount_for(path) is m,
            read_ttl=m.read.ttl,
            conditional=keeps_versions(m.write),
            on_gone=cleanup,
            may_serve_listing=(
                listing_gate if m.read.policy is ReadPolicy.FRESH else None
            ),
            excluded_prefixes=lambda: self.excluded_prefixes(m),
            owns_by_prefix=True,
            listing_bodies=any(
                isinstance(cache, ListingBodies) for cache in kept
            ),
            forget=forget if kept else None,
        )

    def check_vfs_available(self, vfs: VFS) -> None:
        """A removed VFS instance cannot start a second lifecycle."""
        if id(vfs) in self.retiring_mounts or any(
            m.vfs is vfs and m.retiring for m in self._mounts
        ):
            raise ValueError("VFS is being unmounted")
        if vfs.is_closed or self.retired_mounts.get(id(vfs)) is vfs:
            raise ValueError("VFS is closed; create a new VFS instance")

    def check_storage_unshared(
        self, prefix: str, vfs: VFS, mounts: Iterable[MountEntry]
    ) -> None:
        """Refuse a mount that would place one VFS object at a second
        prefix, or a disk on a folder a mounted disk already has.

        Args:
            prefix (str): the normalized prefix being placed.
            vfs (VFS): the driver being placed.
            mounts (Iterable[MountEntry]): the mounts already placed.

        Raises:
            SharedStorageError: ``vfs`` is already mounted, or it is a disk
                whose resolved root a mounted disk already has.
        """
        location = vfs.storage_location() if vfs.name == VFSName.DISK else None
        for other in mounts:
            if other.vfs is vfs or (
                location is not None
                and other.vfs.storage_location() == location
            ):
                # shortcut: realpath only; a bind mount or macOS case spelling
                # passes, upgrade to (st_dev, st_ino).
                raise SharedStorageError(
                    prefix,
                    other.prefix,
                    None if other.vfs is vfs else location,
                )

    def mount(
        self,
        prefix: str,
        vfs: VFS,
        mode: MountMode = MountMode.READ,
        read: ReadSpec | None = None,
        *,
        write: WritePolicy | None = None,
        index: IndexConfig | None = None,
        vfs_ref: str | None = None,
        store: IndexCacheStore | None = None,
        sync: MountSyncConfig | None = None,
    ) -> MountEntry:
        """Place a VFS and return its mount.

        The mount is built with everything the tree needs to run the
        driver: its index store (``store``, else built from ``index`` or
        the driver's ``index_ttl``), the driver's op and command tables, and
        the reference it was built from. Once the workspace is built, the
        VFS takes the workspace clock before anything is placed.

        Args:
            prefix (str): the virtual prefix.
            vfs (VFS): the driver.
            mode (MountMode): the mount's ceiling.
            read (ReadSpec | None): the mount's read policy; None takes
                the workspace default.
            write (WritePolicy | None): the mount's write policy; None
                takes the workspace default.
            index (IndexConfig | None): the index store to build; None
                takes a RAM store at the driver's ``index_ttl``.
            vfs_ref (str | None): the ``vfs:`` value the driver was
                built from, recorded for snapshots.
            store (IndexCacheStore | None): a store the placement
                supplies itself, as the reserved /dev mount does.
            sync (MountSyncConfig | None): local replica settings for this mount.

        Raises:
            SharedStorageError: the VFS is already mounted, or it is a
                disk on a folder a mounted disk already has.
            ValueError: the prefix is taken, or another workspace holds
                the VFS on another clock.
        """
        self.check_vfs_available(vfs)
        norm_prefix = norm_dir(prefix)
        for existing in self._mounts:
            if existing.prefix == norm_prefix:
                raise ValueError(f"duplicate mount prefix: {norm_prefix!r}")
        self.check_storage_unshared(norm_prefix, vfs, self._mounts)
        if self._clocks_bound:
            vfs.client.bind_clock(self.clock, self)
        try:
            if isinstance(vfs, DevVFS):
                store = NULL_INDEX
            elif store is None:
                store = build_index(
                    index,
                    vfs.index_ttl,
                    self.clock,
                    self.workspace_id,
                    self.ids,
                    self.index_rows,
                )
            m = MountEntry(
                norm_prefix,
                vfs,
                mode,
                read if read is not None else self._default_read,
                store,
                vfs_ref,
                index,
                write if write is not None else self._default_write,
                self.ids,
                sync=sync,
            )
            # The shared set first, so a command the VFS replaces keeps its own
            # spec, not the generic one of that name.
            for cmd in (*GENERIC_COMMANDS, *GENERAL_COMMANDS):
                m.register_general(cmd)
            # Mirage's own commands for the backend, then the ones the VFS was
            # handed, which are user commands and win.
            m._register_builtins(backend_commands(vfs))
            m.register_commands(vfs.commands())
            self.settle_walk_limit(m)
            self._attach_manager(m)
            self._mounts.append(m)
            self._mounts.sort(key=lambda x: len(x.prefix), reverse=True)
            self._table_changed()
            self.changes.note(norm_prefix)
            if norm_prefix == "/":
                self._root = m
            return m
        except BaseException:
            if self._clocks_bound:
                vfs.client.release_clock(self)
            raise

    def bind_clocks(self) -> None:
        """Hand every mount's and CLI install's client the workspace
        clock, once the workspace is built; a mount placed later takes it
        as it is placed.

        Raises:
            ValueError: another workspace holds one of the VFSes on
                another clock; nothing stays bound.
        """
        try:
            for m in self._mounts:
                m.vfs.client.bind_clock(self.clock, self)
            self.tools.bind_clocks()
        except BaseException:
            self.release_clocks()
            raise
        self._clocks_bound = True

    def release_clock(self, vfs: VFS) -> None:
        """Let go of the workspace clock on ``vfs``, as an unmounted
        mount finishes its last call.

        Args:
            vfs (VFS): the driver an unmount removed.
        """
        vfs.client.release_clock(self)

    def release_clocks(self) -> None:
        """Let go of the workspace clock on every mount and CLI install,
        as the workspace closes or fails to come to be, so another
        workspace may mount its VFSes on its own."""
        self._clocks_bound = False
        for m in self._mounts:
            m.vfs.client.release_clock(self)
        self.tools.release_clocks()

    def unmount(self, prefix: str) -> MountEntry:
        """Remove a mount by exact prefix and return it.

        Per-mount commands and ops live on the Mount instance and die with
        it. The /dev/ mount is reserved and cannot be removed.

        Args:
            prefix (str): mount prefix.
        """
        norm_prefix = norm_dir(prefix)
        if norm_prefix == DEV_PREFIX:
            raise ValueError(
                f"cannot unmount reserved prefix: {norm_prefix!r}"
            )
        for i, m in enumerate(self._mounts):
            if m.prefix == norm_prefix:
                del self._mounts[i]
                self._table_changed()
                self.changes.note(norm_prefix)
                if m is self._root:
                    self._root = None
                if m is self._anchor:
                    self._anchor = None
                return m
        raise ValueError(f"no mount at prefix: {norm_prefix!r}")

    def resolve(
        self,
        path: str,
    ) -> tuple[VFS, str, MountMode]:
        """Returns (VFS, vfs_path, mode)."""
        m = self.mount_for(path)
        had_trailing = path.endswith("/")
        norm = "/" + path.strip("/")
        vfs_path = "/" + norm[len(m.prefix) :]
        if had_trailing and not vfs_path.endswith("/"):
            vfs_path += "/"
        return m.vfs, vfs_path, m.mode

    def mount_for_prefix(self, prefix: str) -> MountEntry:
        """The mount at exactly this prefix; raises NoMountError for none.

        Callers that expect the miss branch on ``try_mount_for_prefix``
        returning None instead of catching.
        """
        m = self.try_mount_for_prefix(prefix)
        if m is None:
            raise NoMountError(f"no mount with prefix {prefix!r}")
        return m

    def try_mount_for_prefix(
        self, prefix: str, *, include_hidden: bool = False
    ) -> MountEntry | None:
        """The mount at exactly this prefix, or None when none matches.

        The argument is normalized like ``mount``/``unmount`` take it, so
        the registration spelling ("/data", "data/") finds the stored
        "/data/" entry (mirrors the TS twin).
        """
        norm = norm_dir(prefix)
        for m in self._mounts if include_hidden else self.visible_mounts():
            if m.prefix == norm:
                return m
        return None

    def settle_walk_limit(self, entry: MountEntry) -> None:
        """Set the mount's ``walk_limit``, which decides how its backend
        searches (its own search API under a cap, every file without):
        the mount's ``"@all"`` entry, else the workspace's, else the
        backend's default, a None one lifting the cap. A command's own
        ``walk_limit`` changes only how far that command walks.

        Args:
            entry (MountEntry): the mount, its own limits applied.
        """
        found = Limit.layered(
            (
                entry.command_limits.get(ALL_COMMANDS),
                self.command_limits.get(ALL_COMMANDS),
                Limit(walk_limit=entry.backend_walk_limit),
            )
        )
        if found is None:
            entry.vfs.walk_limit = entry.backend_walk_limit
        else:
            entry.vfs.walk_limit = (
                -1 if found.walk_limit is None else found.walk_limit
            )
        entry.calls = entry.answered_calls()
        self._rows = None

    def limit_mount(self, prefix: str) -> MountEntry | None:
        """The mount a command's output guard resolves a stamped prefix
        to; None for a prefix that matches no mount (unmounted between
        stamp and boundary).

        Args:
            prefix (str): the mount prefix as stamped at dispatch.
        """
        for m in self._mounts:
            if m.prefix == prefix or m.prefix.rstrip("/") == prefix:
                return m
        return None

    def is_mount_root(self, path: str) -> bool:
        return self.try_mount_for_prefix(path) is not None

    def descendant_mounts(self, path: str) -> list[MountEntry]:
        """Mounts whose prefix is strictly under `path`.

        Used by traversal commands (find, tree, du, grep -r) to fan out
        across nested mounts. Excludes the mount that contains `path`
        itself; callers should add that mount via `mount_for(path)`.

        Args:
            path (str): parent path to scan beneath.
        """
        norm = norm_dir(path)
        out: list[MountEntry] = []
        for m in self.visible_mounts():
            if m.prefix == norm:
                continue
            if not m.prefix.startswith(norm):
                continue
            out.append(m)
        out.sort(key=lambda m: m.prefix)
        return out

    def mount_for(self, path: str) -> MountEntry:
        """The mount that handles this path; raises NoMountError for none.

        The lookup contract pair: ``mount_for`` is for callers whose path
        must be mounted (a miss is a broken invariant and propagates as a
        typed NoMountError), ``try_mount_for`` is for callers with a real
        fallback for the miss. Never catch around this method — call the
        try variant instead.
        """
        m = self.try_mount_for(path)
        if m is None:
            raise no_mount(path)
        return m

    def try_mount_for(self, path: str) -> MountEntry | None:
        """The mount that handles this path, or None when none does."""
        return _owning_mount(self.visible_mounts(), path)

    def mount_holding(self, path: str) -> MountEntry | None:
        """The mount whose storage holds ``path``: the mount that shows
        it, or, where that mount is a view leaving ``path`` to what lies
        beneath, the mount beneath; None when no mount shows it.

        Args:
            path (str): an absolute virtual path.
        """
        entry = self.try_mount_for(path)
        if entry is None or not isinstance(entry.vfs, BinViewVFS):
            return entry
        if not entry.vfs.leaves(mount_key(path, entry.prefix.rstrip("/"))):
            return entry
        return self.mount_beneath(entry, path) or entry

    def mount_beneath(self, entry: MountEntry, path: str) -> MountEntry | None:
        """The mount that would handle ``path`` were ``entry`` not mounted:
        where a view that leaves a name to what lies under it (the
        ``/usr/bin`` view) hands that name; None when nothing lies there.

        Args:
            entry (MountEntry): the mount on top.
            path (str): an absolute virtual path under it.
        """
        return _owning_mount(
            [m for m in self.visible_mounts() if m is not entry], path
        )

    def is_exec_allowed(self, access: SessionAccess | None = None) -> bool:
        for m in self._mounts:
            if m.prefix == DEV_PREFIX:
                continue
            # strongest_mode_under, not effective_mode: a session whose
            # only x grant is a show entry still counts as having one.
            if (
                strongest_mode_under(m.prefix, m.mode, access)
                == MountMode.EXEC
            ):
                return True
        return False

    def exec_allowed_at(self, virtual: str) -> bool:
        """Whether code may be loaded from this path: the per-script
        form of ``is_exec_allowed``, read by an interpreter running a
        file operand (``python3 path.py``, ``js app.js``, or a
        ``./script`` whose shebang names one). Shell scripts (``bash
        script.sh``, ``source``, a ``./script`` with no shebang or an sh
        one) never ask: they run in the shell, which checks each of
        their commands like a typed one.

        Args:
            virtual (str): the script's absolute virtual path.
        """
        m = self.try_mount_for(virtual)
        if m is None:
            return False
        return effective_path_mode(virtual, m.prefix, m.mode) == MountMode.EXEC

    def mount_for_command(self, cmd_name: str) -> MountEntry | None:
        """Find a mount that has this command registered.

        Prefers the virtual root mount, then searches other mounts. The
        /dev/ mount never claims a command: it carries the general set
        like every mount, and letting it win would route pathless
        commands to the device mount (mirrors the TS scan).
        """
        return next(self._fallbacks(cmd_name), None)

    def _fallback_candidates(
        self,
        cmd_name: str,
        access: SessionAccess | None = None,
        visible: list[MountEntry] | None = None,
    ) -> list[MountEntry]:
        return list(self._fallbacks(cmd_name, access, visible))

    def _fallbacks(
        self,
        cmd_name: str,
        access: SessionAccess | None = None,
        visible: list[MountEntry] | None = None,
    ) -> Iterator[MountEntry]:
        """The mounts a pathless run of ``cmd_name`` can reach, the root
        first, each read only once the one before it is passed over.

        Args:
            cmd_name (str): command name.
            access (SessionAccess | None): owner, else the current session.
            visible (list[MountEntry] | None): the mounts the session
                sees; None reads them.
        """
        if visible is None:
            visible = self.visible_mounts(
                access.session_id if access is not None else None
            )
        candidates = (
            [self._root]
            if self._root is not None and self._root in visible
            else []
        )
        candidates.extend(m for m in visible if m is not self._root)
        visibility = session_visibility(access)
        for m in candidates:
            if (
                m.prefix != DEV_PREFIX
                and path_visible(visibility, m.prefix)
                and m.resolve_command(cmd_name) is not None
            ):
                yield m

    def serves_tree(self, cmd_name: str) -> bool:
        """Whether some mount serves a command tree under ``cmd_name``,
        visible or not: where none does, no invocation of the name walks
        one, whichever mount it selects.

        Args:
            cmd_name (str): command name.
        """
        if self._root is not None and self._root.cli_for(cmd_name) is not None:
            return True
        return any(m.cli_for(cmd_name) is not None for m in self._mounts)

    def match_command_prefix(
        self, words: list[str], access: SessionAccess | None = None
    ) -> int:
        """How many leading words form a registered command name.

        Command names may span several words (``gws docs documents
        get``), git-style. A nested name resolves from anywhere its
        owning mount is reachable, so this scans every mount (mirroring
        ``mount_for_command``) and returns the longest prefix any mount the
        session sees recognises, or 1 (bare first token) when none does.

        Args:
            words (list[str]): expanded leading words of a command line.
            access (SessionAccess | None): owner, else the current session.
        """
        if not words:
            return 0
        # An installed CLI head wins over any multiword mount command
        # under the same first word (`himalaya message send`): dispatch
        # is by name and the subcommand words belong to the tree walk,
        # so the head alone is the command name.
        if self.tools.get(words[0]) is not None:
            return 1
        best = 1
        visibility = session_visibility(access)
        candidates = list(self._mounts)
        if self._root is not None:
            candidates.append(self._root)
        for mount in candidates:
            found = mount.longest_command_match(words)
            if found > best and path_visible(visibility, mount.prefix):
                best = found
        return best

    def command_mount(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        access: SessionAccess | None = None,
    ) -> MountEntry | None:
        """Find a command's grammar without selecting a write destination.

        The mount of the first path operand, else of the working
        directory, when it registers the command; else the first mount
        that does. None where none does, or where the first operand's
        mount lacks it, a line ``resolve_mount`` refuses.

        Args:
            cmd_name (str): command name.
            path_scopes (list[PathSpec]): path arguments.
            cwd (str): current working directory.
            access (SessionAccess | None): owner, else the current session.
        """
        candidates = self.command_candidates(
            cmd_name, path_scopes, cwd, access
        )
        return candidates[0] if candidates else None

    def command_candidates(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        access: SessionAccess | None = None,
    ) -> list[MountEntry]:
        """The bound mount, or the ordered mounts a pathless run can reach.

        A bound path keeps its owner so the dispatcher answers operands that
        are not there; visibility filters the fallback search, and an owner
        the session does not see that has a command of its own by the name,
        or none (``_stand_in``).

        Args:
            cmd_name (str): command name.
            path_scopes (list[PathSpec]): routing paths, first one binds.
            cwd (str): working directory, binding when it serves the name.
            access (SessionAccess | None): owner, else the current session.
        """
        visible = self.visible_mounts(
            access.session_id if access is not None else None
        )
        at = path_scopes[0].virtual if path_scopes else cwd
        mount = _owning_mount(visible, at)
        if (
            mount is not None
            and (
                mount.overrides(cmd_name)
                or (path_scopes and mount.resolve_command(cmd_name) is None)
            )
            and not path_visible(session_visibility(access), mount.prefix)
        ):
            mount = self._stand_in(
                cmd_name, mount, path_scopes, visible, access
            )
        if mount is not None and mount.resolve_command(cmd_name) is not None:
            return [mount]
        if mount is not None and path_scopes:
            return []
        return self._fallback_candidates(cmd_name, access, visible)

    def _stand_in(
        self,
        cmd_name: str,
        owner: MountEntry,
        path_scopes: list[PathSpec],
        visible: list[MountEntry],
        access: SessionAccess | None,
    ) -> MountEntry:
        """The mount a line binds to where ``owner`` is not shown: one that
        runs mirage's own command, which asks the dispatcher for the path and
        reports it missing. For a name mirage has no command by, the mount
        that would hold the path, else ``owner``, which refuses to run it. No
        mount's own command is handed the path (``MountEntry._unseen``).

        Args:
            cmd_name (str): command name.
            owner (MountEntry): the mount that holds the path.
            path_scopes (list[PathSpec]): the line's paths, first one binds.
            visible (list[MountEntry]): the mounts to choose from.
            access (SessionAccess | None): owner, else the current session.
        """
        shown = (
            self.shown_mount_for(path_scopes[0].virtual, access)
            if path_scopes
            else None
        )
        for mount in (shown, *visible):
            if (
                mount is not None
                and not mount.overrides(cmd_name)
                and mount.resolve_command(cmd_name) is not None
            ):
                return mount
        return shown if shown is not None else owner

    def invocation_candidates(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        argv: Sequence[str] = (),
        access: SessionAccess | None = None,
    ) -> list[MountEntry]:
        """The runnable choices for one invocation, before backend work.

        Tree leaves are identified before fetching their environment. A
        writable writer wins over readers; otherwise the first reader
        wins. Keep one original candidate when none can run so its normal
        parser or read-only refusal explains the failure.

        Args:
            cmd_name (str): command name.
            path_scopes (list[PathSpec]): routing paths.
            cwd (str): working directory.
            argv (Sequence[str]): words after the command, for tree leaves.
            access (SessionAccess | None): owner, else the current session.
        """
        candidates, _ = self._invocation_choices(
            cmd_name, path_scopes, cwd, argv, access
        )
        return candidates

    def _invocation_choices(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        argv: Sequence[str],
        access: SessionAccess | None,
    ) -> tuple[list[MountEntry], MountEntry | None]:
        candidates = self.command_candidates(
            cmd_name, path_scopes, cwd, access
        )
        if len(candidates) < 2:
            return candidates, candidates[0] if candidates else None
        builtins = line_facts(cmd_name, [cmd_name, *argv], cwd).writes
        writable: list[MountEntry] = []
        readers: list[MountEntry] = []
        named_trees: set[MountEntry] = set()
        for mount in candidates:
            tree = mount.cli_for(cmd_name)
            if tree is not None:
                result = walk(cmd_name, tree.spec, argv, cwd, defer_env=True)
                if result.leaf is None:
                    continue
                writes = tree.handlers[" ".join(result.path)].writes(
                    leaf_options(tree, result, cwd)
                )
                if result.path:
                    named_trees.add(mount)
            else:
                writes = mount.may_write(cmd_name, builtins=builtins)
            if not writes:
                readers.append(mount)
            elif (
                strongest_mode_under(mount.prefix, mount.mode, access)
                != MountMode.READ
            ):
                writable.append(mount)
        selected = writable or (readers or candidates)[:1]
        named_tree = any(mount in named_trees for mount in selected)
        if (
            not path_scopes
            and candidates[0].cli_for(cmd_name) is None
            and not named_tree
        ):
            grammar = (
                selected[0]
                if selected[0].cli_for(cmd_name) is None
                else candidates[0]
            )
            spec = grammar.spec_for(cmd_name)
            if spec is not None:
                parsed = parse_command(spec, list(argv), cwd, cmd_name)
                named = [
                    path
                    for (path, kind), (raw, _) in zip(
                        parsed.args, parsed.raw_operands, strict=True
                    )
                    if kind == "path" and raw != "-"
                ] + parsed.path_flag_values
                if named:
                    bound = self.command_candidates(
                        cmd_name,
                        [PathSpec.from_str_path(named[0], cwd=cwd)],
                        cwd,
                        access,
                    )
                    if len(bound) < 2:
                        return bound, bound[0] if bound else None
        grammar = next(
            (mount for mount in selected if mount in named_trees),
            selected[0],
        )
        return selected, grammar

    def invocation_mount(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        argv: Sequence[str] = (),
        access: SessionAccess | None = None,
    ) -> MountEntry | None:
        """The invocation's grammar, keeping ambiguity for execution.

        Args:
            cmd_name (str): command name.
            path_scopes (list[PathSpec]): routing paths.
            cwd (str): working directory.
            argv (Sequence[str]): words after the command.
            access (SessionAccess | None): owner, else the current session.
        """
        _, grammar = self._invocation_choices(
            cmd_name, path_scopes, cwd, argv, access
        )
        return grammar

    def execution_mount(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        argv: Sequence[str] = (),
        access: SessionAccess | None = None,
    ) -> MountEntry | None:
        """Select a destination, refusing an ambiguous pathless write.

        Args:
            cmd_name (str): command name.
            path_scopes (list[PathSpec]): routing paths.
            cwd (str): working directory.
            argv (Sequence[str]): words after the command, for tree leaves.
            access (SessionAccess | None): owner, else the current session.
        """
        candidates = self.invocation_candidates(
            cmd_name, path_scopes, cwd, argv, access
        )
        if len(candidates) > 1:
            raise MountCommandAmbiguous(
                cmd_name, [m.prefix for m in candidates]
            )
        mount = candidates[0] if candidates else None
        offered = self.command_candidates(cmd_name, path_scopes, cwd, access)
        if mount is not None and len(offered) > 1:
            logger.debug(
                "%s: multiple mounts %s; using %s",
                cmd_name,
                [m.prefix for m in offered],
                mount.prefix,
            )
        return mount

    async def resolve_mount(
        self,
        cmd_name: str,
        path_scopes: list[PathSpec],
        cwd: str,
        argv: Sequence[str] = (),
        access: SessionAccess | None = None,
    ) -> MountEntry | None:
        """Resolve which mount should handle a command.

        Resolution order:
        1. First PathSpec path (or cwd) → mount_for(path)
        2. If mount lacks the command → mount_for_command(cmd_name)

        The command always stays on its real mount; the cache is never a
        mount. Its operands meet backend truth at the dispatcher, the
        first time it stats or reads them.

        Args:
            cmd_name (str): command name.
            path_scopes (list[PathSpec]): path arguments.
            cwd (str): current working directory.
            argv (Sequence[str]): words after the command, for tree leaves.
            access (SessionAccess | None): owner, else the current session.
        """
        mount = self.execution_mount(cmd_name, path_scopes, cwd, argv, access)
        if mount is None and path_scopes:
            owner = self.shown_mount_for(path_scopes[0].virtual, access)
            if owner is not None:
                raise MountCommandUnsupported(
                    cmd_name,
                    owner.vfs.name,
                    path_scopes[0].raw_path or path_scopes[0].virtual,
                )
        if mount is None:
            return None

        await mount.ensure_ready()
        return mount

    @property
    def root_mount(self) -> MountEntry | None:
        return self._root

    @property
    def decisions(self) -> Decisions:
        """The decisions an Ask is taken to, which the policies
        hold (``Policies.decisions``) so a session write reaches it too."""
        return self.policies.decisions

    def anchor_root(self, entry: MountEntry) -> None:
        """Mark `entry` as the root the workspace added, not one mounted.

        Args:
            entry (MountEntry): the scratch root ``install_mounts`` made
                because no mount claims ``/``, or the one a restore mounts
                from a saved scratch root.
        """
        self._anchor = entry
        self._rows = None

    def is_anchor(self, entry: MountEntry) -> bool:
        """Whether `entry` is the root the workspace added (``anchor_root``).

        Args:
            entry (MountEntry): the mount to ask about.
        """
        return entry is self._anchor

    @property
    def file_cache(self) -> FileCacheMixin | None:
        return self._file_cache

    def mounts(self) -> list[MountEntry]:
        return list(self._mounts)

    def held_in_memory(self) -> int:
        """The bytes the workspace's RAM mounts hold, each store counted
        once, as a remount's retiring entry shares its store."""
        if self._ram_stores is None:
            stores = {
                id(m.vfs): m.vfs
                for m in self._mounts
                if isinstance(m.vfs, RAMVFS)
            }
            self._ram_stores = list(stores.values())
        held = 0
        for store in self._ram_stores:
            held += store.held
        return held

    def visible_mounts(
        self, session_id: str | None = None
    ) -> list[MountEntry]:
        return [
            m
            for m in self._mounts
            if m.visible is None or m.visible(session_id)
        ]

    def shown_mounts(
        self, access: SessionAccess | None = None
    ) -> list[MountEntry]:
        """The mounts whose roots a session sees.

        Args:
            access (SessionAccess | None): owner, else the current session.
        """
        visibility = session_visibility(access)
        return [
            m
            for m in self.visible_mounts(
                access.session_id if access is not None else None
            )
            if path_visible(visibility, m.prefix)
        ]

    def shown_mount_for(
        self, path: str, access: SessionAccess | None = None
    ) -> MountEntry | None:
        """The mount a session finds a path on, which for a path that is not
        there is the one that would hold it.

        Args:
            path (str): an absolute virtual path.
            access (SessionAccess | None): owner, else the current session.
        """
        return _owning_mount(self.shown_mounts(access), path)

    @property
    def version(self) -> int:
        """A count that moves whenever the mount table changes: a mount,
        an unmount, or a row changed in place (``rows_changed``)."""
        return self._version

    def _table_changed(self) -> None:
        self._version += 1
        self._excluded.clear()
        self._rows = None
        self._ram_stores = None
        self._viewed = any(m.visible is not None for m in self._mounts)

    def excluded_prefixes(self, m: MountEntry) -> tuple[str, ...]:
        """The prefixes, without their trailing slash, of the mounts under
        ``m`` the current session sees: each owns every key below it, so
        ``m``'s index leaves them alone. Kept until the table changes
        while no mount is a view a callback shows per session.

        Args:
            m (MountEntry): the mount whose nested mounts these are.
        """
        if self._viewed:
            return tuple(
                e.prefix.rstrip("/") for e in self.descendant_mounts(m.prefix)
            )
        held = self._excluded.get(m.prefix)
        if held is None:
            held = tuple(
                e.prefix.rstrip("/") for e in self.descendant_mounts(m.prefix)
            )
            self._excluded[m.prefix] = held
        return held

    def hidden_views(self) -> list[int]:
        """The places in ``mounts()`` of the mounts a callback keeps from
        the session the current context runs as (a document view it has
        not opened), the ones ``visible_mounts`` leaves out."""
        if not self._viewed:
            return []
        return [
            at
            for at, m in enumerate(self._mounts)
            if m.visible is not None and not m.visible(None)
        ]

    def rows_changed(self) -> None:
        """Say a mount's row changed in place (its mode, who is told of
        it), so ``mount_rows`` builds afresh."""
        self._table_changed()

    def mount_rows(self) -> list[MountRow]:
        """One row per registered mount, for the namespace reader the
        dispatcher hands out; built once per change to the table."""
        if self._rows is None:
            self._rows = self._built_rows()
        return list(self._rows)

    def _built_rows(self) -> list[MountRow]:
        """The rows ``mount_rows`` serves, built from the mount list."""
        return [
            MountRow(
                prefix=m.prefix,
                resource_type=m.vfs.name,
                mode=m.mode,
                sizes_always_known=m.vfs.sizes_always_known,
                sole_writer=m.vfs.sole_writer,
                renders=m.renders,
                anchor=m is self._anchor,
                visible=m.visible,
                searchable=m.vfs.searchable,
                unsearchable=m.vfs.unsearchable,
                walk_limit=m.vfs.walk_limit,
                search_limit=m.vfs.search_limit,
                search_inline_bytes=m.vfs.search_inline_bytes,
                command_limits=m.command_limits,
                workspace_limits=self.command_limits,
                calls=m.calls,
                local=m.vfs.local,
                named_pipes=m.vfs.named_pipes,
                concurrent_reads=max(1, m.vfs.concurrent_reads),
                keeps_listings=m.index_store.ttl > 0,
                keeps_stat=m.keeps_stat,
                keeps_bodies=m.caches_reads
                and m.read.policy is ReadPolicy.BOUNDED,
                pinned=m.revisions.__contains__,
                storage=m.storage,
            )
            for m in self._mounts
        ]
