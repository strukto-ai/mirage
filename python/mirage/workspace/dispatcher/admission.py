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

import dataclasses
import logging
from collections.abc import Callable

from mirage.context import Caller, named_open
from mirage.errors.fs import eacces, enoent, enotdir, enotempty, exdev
from mirage.policy.boundary import Boundary
from mirage.runtime.types import DispatchFn
from mirage.types import FileChangeKind, FileStat, FileType, PathSpec, VfsCall
from mirage.utils.errors import MirageAbortError
from mirage.utils.hidden import hidden_under, move_reveals
from mirage.utils.key_prefix import under_path
from mirage.utils.remnants import entry_name
from mirage.vfs.call import declared
from mirage.vfs.constants import WRITE_EFFECTS
from mirage.view.namespace_view import merge_readdir
from mirage.workspace.dispatcher.answers import visible_entries
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.call import (
    Call,
    acting_session_id,
    check_moved,
    is_directory,
    operands,
)
from mirage.workspace.dispatcher.constants import (
    CALLS,
    COPY_OPS,
    HIDE_FILTERED_OPS,
    NATIVE_WALK_OPS,
)
from mirage.workspace.dispatcher.probes import PathProbes
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.dispatcher.settle import WriteSettler
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.snapshot.drift import DriftQueue

logger = logging.getLogger(__name__)


class Admission:
    """What a walked call passes before its backend is asked: what the
    namespace refuses, what a mount leaves to the caller, and the policies.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        drift (DriftQueue | None): a strict restore's pending checks; None for none.
        settler (WriteSettler): settles what a write changes beside its store.
        probes (PathProbes): what stands at a path.
        dispatch (DispatchFn): the dispatcher itself.
    """

    def __init__(
        self,
        namespace: Namespace,
        drift: DriftQueue | None,
        settler: WriteSettler,
        probes: PathProbes,
        dispatch: DispatchFn,
    ) -> None:
        self._namespace = namespace
        self._drift = drift
        self._settler = settler
        self._probes = probes
        self._dispatch = dispatch

    async def prepare(self, caller: Caller) -> None:
        """Load the namespace and run what a snapshot restore left owed.

        Pending fingerprint checks from a strict snapshot restore run
        before the op can touch a mount, whichever surface called: FUSE
        and ``ws.vfs`` come straight here, so a drain that lived any
        higher would let a first write clobber drifted state. drain()
        clears pending before it stats, so its own probes cannot recurse
        into it. A dry run leaves them pending, its policies' reads
        included: the check is no policy's answer, and the op that does
        run still owes it.

        Args:
            caller (Caller): who makes the op.
        """
        await self._namespace.ensure_loaded()
        if (
            self._drift is not None
            and self._drift.pending
            and caller.explaining is None
        ):
            await self._drift.drain(self._namespace.registry.try_mount_for)

    async def admit(
        self,
        call: Call,
        mount: MountEntry,
        mark: VfsCall,
        judge_mode: bool = True,
    ) -> Boundary:
        """Run admission for an op on a mounted path.

        Admission policies fire at the dispatcher, before the warm-cache early
        return: a cached read must be refused exactly like a cold one, or
        the cache becomes a policy bypass. A rename's or a copy's
        destination is a create there: it passes the same gate as the
        source, so a path rule holds against moving or copying into a
        protected scope (or onto the directory that holds one) the way it
        holds against writing there, under the mode of the mount that owns
        it. A copy only reads its source.

        Args:
            call (Call): the followed op.
            mount (MountEntry): the mount serving its path.
            mark (VfsCall): what the mount's VFS declares for the call.
            judge_mode (bool): whether the mount's mode is judged here;
                False when the op answers for it itself.

        Returns:
            Boundary: the boundary the op completes through.
        """
        # A function the VFS declares a write is judged as one, whatever
        # its name: the POSIX names are known here, a custom one only to
        # the VFS that defines it.
        call.write = call.write or mark.effect in WRITE_EFFECTS
        boundary = boundary_for(self._namespace, mount, call.caller)
        if not judge_mode:
            boundary = dataclasses.replace(boundary, mode=None)
        # A file copy reads its source, whatever the backend does with it,
        # so the source is admitted as the read a policy judges reads by.
        source = (
            declared(type(mount.vfs), "read") or CALLS["read"]
            if call.name == "copy"
            else mark
        )
        await boundary.admit(
            source,
            call.path,
            call.write and call.name not in COPY_OPS,
            final=call.dst is None,
        )
        if call.dst is not None:
            await boundary_for(
                self._namespace,
                self._namespace.try_mount_for(call.dst.virtual),
                call.caller,
            ).admit(mark._replace(creates=True), call.dst, True)
        for _, other in operands(call.name, call.kwargs):
            await boundary.admit(mark, other, call.write)
        if call.name == "rmdir" and any(
            sees(call.vis, self._namespace, link)
            for link, _ in self._namespace.link_stats_below(call.path.virtual)
        ):
            raise enotempty(call.path.virtual)
        return boundary

    async def declines(self, call: Call) -> bool:
        """Whether a one-call walk gives way to the caller's own walk.

        A backend's find, du, search, tree copy or tree removal answers
        for every entry under its path in one call, past the checks each
        entry would meet on its own. Path rules and file policies decline
        that shortcut so the caller walks, entry by entry, through calls
        that are each judged, including inside commands. A path rule
        declines no ``files_containing`` on its own: its
        answer only rules files out of a walk that still lists every one,
        and each file it rules out meets the rule as a warm read, so one
        the rule refuses reports ``Permission denied`` as its read would.
        A hide declines the copies and the removal, which
        would reach hidden entries; a read in ``HIDE_FILTERED_OPS`` runs
        and ``NamespaceMerge.filter`` drops what the session hides from its answer. A
        file copy is declined the same way: the bytes it moves never pass
        through a read. A tree copy is declined too when a link stands
        below its destination: the backend writes each child name as it
        is, where the walk's copies follow the link; and a file copy onto
        a descriptor's name (``/dev/stderr``), whose write opens what the
        descriptor has open.

        Args:
            call (Call): the followed op.
        """
        if call.name not in NATIVE_WALK_OPS:
            return False
        if (
            call.name == "dir_copy"
            and call.dst is not None
            and self._namespace.link_stats_below(call.dst.virtual)
        ):
            return True
        paths = [call.path] if call.dst is None else [call.path, call.dst]
        if call.name not in HIDE_FILTERED_OPS and any(
            hidden_under(call.vis, p.virtual) for p in paths
        ):
            return True
        if (
            call.rule_gate is not None
            and call.name != "files_containing"
            and any(call.rule_gate.scopes(p.virtual) for p in paths)
        ):
            return True
        # A file copy names both its ends, and admission judges each, the
        # source as a read. Only a post_vfs hook needs the bytes, and then
        # the caller moves them through a read and a write, so the bytes it
        # judges are the bytes that land.
        if call.name == "copy":
            return (
                call.dst is not None
                and named_open(call.dst.virtual, call.caller) is not None
            ) or await self._namespace.registry.policies.wants_for(
                "post_vfs", acting_session_id(call.caller)
            )
        # Inside a line the gate above answered for the profile's path
        # rules, scoped to these paths; only a coded hook is left to ask.
        policies = self._namespace.registry.policies
        return await policies.wants_for(
            "pre_vfs",
            acting_session_id(call.caller),
            coded_only=call.rule_gate is not None,
        ) or (
            call.name in {"dir_copy", "files_containing", "search_files"}
            and await policies.wants_for(
                "post_vfs", acting_session_id(call.caller)
            )
        )

    async def refuse_rename(self, call: Call) -> None:
        """Refuse a rename the namespace forbids before any backend runs.

        A rename re-anchors everything below its source while the hides
        stay where they are written, so hidden content would land at
        paths the session can see. Destroying hidden content is silent
        (rm_r, the remnant rmdir); relocating it into view is refused.
        Only a directory has anything below it to re-anchor, so a file
        source passes. rename(2) also replaces a destination directory
        only when it is empty, and the node table is half of what empty
        means here: a link is invisible to every backend, so a
        destination the backend reads as empty can still hold one. Left
        to the backend the rename succeeded and the purge then deleted
        the link with it, losing namespace state silently where POSIX
        promises ENOTEMPTY.

        Args:
            call (Call): the walked op.
        """
        dst = call.dst
        if call.name != "rename" or dst is None:
            return
        if move_reveals(call.vis, call.path.virtual, dst.virtual):
            # The probe lets other calls run: the follow is walked again
            # once the rename gets there.
            call.follow_events = None
            if await self._moved_source_is_dir(call.path):
                raise eacces(call.path.virtual)
        if self._namespace.link_stats_below(dst.virtual):
            raise enotempty(dst.virtual)

    async def _moved_source_is_dir(self, path: PathSpec) -> bool:
        """Whether a rename's source stats as a directory.

        Only a directory can carry hidden content into view, so the
        reveal refusal probes the source before it fires and lets a
        file rename pass. An absent source moves nothing (the rename
        itself reports it); a source the mount cannot classify fails
        toward refusal, the same stance the pattern arm takes.

        Args:
            path (PathSpec): the rename's source.
        """
        mount = self._namespace.try_mount_for(path.virtual)
        if mount is None:
            return True
        try:
            row = await mount.call("stat", path.virtual)
        except (FileNotFoundError, NotADirectoryError):
            return False
        except OSError:
            return True
        return not isinstance(row, FileStat) or row.type is FileType.DIRECTORY

    async def refuse_escapes(self, call: Call, mount: MountEntry) -> None:
        """Refuse a rename that takes an entry of the folder out from under
        a path rule, or puts one under a rule or where it is hidden.

        The walk judged the folder's own two names, and everything in the
        folder changes its name with it. So each entry is judged by both
        of its names too (``check_moved``), from a listing the backend
        answers now: what a cached one leaves out would move unasked. A
        rename asks under its names' hold, so what a rename ahead of it
        put there is seen; a file another job writes there after the
        listing still goes along. A folder is listed only while a rule or
        a hide could tell its two places apart, and an entry the session
        cannot see is passed over, since a refusal would name it.

        Args:
            call (Call): the admitted op.
            mount (MountEntry): the mount serving both of its names.
        """
        dst = call.dst
        if call.name != "rename" or dst is None:
            return
        if not check_moved(call, call.path.virtual, dst.virtual):
            return
        await self._settler.changed(
            mount, call.path, FileChangeKind.UNKNOWN, times=False
        )
        mounts = [m.prefix for m in self._namespace.registry.visible_mounts()]
        pending = [(call.path.virtual.rstrip("/"), dst.virtual.rstrip("/"))]
        while pending:
            folder, landing = pending.pop()
            try:
                entries = await mount.call("readdir", folder)
            except (FileNotFoundError, NotADirectoryError) as exc:
                logger.debug("no folder to judge at %s: %s", folder, exc)
                continue
            merged = merge_readdir(
                call.vis, entries, mounts, self._namespace, folder
            )
            names = [
                entry_name(entry)
                for entry in visible_entries(merged, folder, call.vis)
            ]
            for name in check_moved(call, folder, landing, names):
                child = PathSpec.from_str_path(f"{folder}/{name}")
                if await is_directory(mount, child):
                    pending.append((child.virtual, f"{landing}/{name}"))

    async def refuse_cross_mount(self, call: Call, mount: MountEntry) -> None:
        """Answer EXDEV for a rename or a copy between two mounts.

        A mount is a filesystem boundary: rename(2) moves a name within
        one and answers EXDEV across two, before any permission is
        weighed, so `mv` falls back to copy and unlink instead of the
        source's backend taking the destination for one of its keys; a
        backend copies only within itself, the same way. It resolves
        both parent directories first, so a missing one is ENOENT
        (ENOTDIR through a file) ahead of EXDEV.

        Args:
            call (Call): the followed op.
            mount (MountEntry): the mount serving its path.
        """
        dst = call.dst
        if (
            dst is not None
            and self._namespace.try_mount_for(dst.virtual) is not mount
        ):
            # A copy between two stores that cannot make it is the caller's
            # cue to move the bytes, whose read and write word any missing
            # parent themselves, so it asks the backends nothing.
            if call.name == "copy":
                raise exdev(call.path)
            refusal = await self._probes.parent_refusal(call.path, call.caller)
            refusal = refusal or await self._probes.parent_refusal(
                dst, call.caller
            )
            raise refusal or exdev(call.path)
        # A function runs on one backend, so every path it is handed
        # must be on the mount that serves it.
        for _, other in operands(call.name, call.kwargs):
            if self._namespace.try_mount_for(other.virtual) is not mount:
                raise exdev(other)

    async def refuse_unspelled(
        self, call: Call, mount: MountEntry, path: PathSpec
    ) -> None:
        """Refuse a path with a name ``mount`` cannot hold
        (``MountEntry.unspelled``), as a walk down it meets that name.

        The folders above the name answer first, whatever the call: a missing
        one is ENOENT and a plain file among them ENOTDIR. ``mkdir -p`` makes
        those folders, and then names the one it cannot make.

        Args:
            call (Call): the admitted call.
            mount (MountEntry): the mount that serves it.
            path (PathSpec): the refused path, the call's own or its ``dst``.
        """
        name = PathSpec.from_str_path(
            mount.unspelled(path.virtual) or path.virtual
        )
        if call.name != "mkdir" or not call.kwargs.get("parents"):
            refusal = await self._probes.parent_refusal(name, call.caller)
            if isinstance(refusal, NotADirectoryError):
                raise enotdir(path)
            if refusal is not None:
                raise enoent(path)
        elif name.parent.virtual != mount.prefix.rstrip("/"):
            try:
                await self._dispatch(
                    "mkdir", name.parent, caller=call.caller, parents=True
                )
            except FileExistsError as exc:
                raise enotdir(name.parent) from exc
        mount.require_spelled(call.name, call.path, call.kwargs)

    def copy_target(self, call: Call, mount: MountEntry) -> MountEntry | None:
        """The mount a copy's destination is on, when that is another
        mount whose store may copy from this one's; None otherwise.

        Args:
            call (Call): the followed op.
            mount (MountEntry): the mount serving its path.
        """
        if call.name != "copy" or call.dst is None:
            return None
        other = self._namespace.try_mount_for(call.dst.virtual)
        if (
            other is None
            or other is mount
            or not other.vfs.supports("copy_from")
        ):
            return None
        return other

    async def admit_directory_depth(
        self, call: Call, mount: MountEntry
    ) -> Callable[[], int] | None:
        path = call.path.virtual
        caller = call.caller
        gate = caller.rule_gate or caller.gate
        if (
            mount.index.ttl <= 0
            or caller.explaining is not None
            or call.path.pattern is not None
            or path != call.typed.virtual
            or hidden_under(call.vis, path)
            or (gate is not None and gate.scopes(path))
        ):
            return None
        registry = self._namespace.registry
        policies = registry.policies
        generation = policies.generation
        guarded = await policies.wants_for(
            "pre_vfs", acting_session_id(caller), coded_only=gate is not None
        ) or await policies.wants_for("post_vfs", acting_session_id(caller))
        if any(event.is_set() for event in caller.aborts or ()):
            raise MirageAbortError()
        if guarded:
            return None

        def on_miss() -> int:
            if any(event.is_set() for event in caller.aborts or ()):
                raise MirageAbortError()
            stage = caller.stage
            links = self._namespace.symlink_targets()
            below = path.rstrip("/") + "/"
            if (
                policies.generation != generation
                or call.vis is not caller.visibility
                or mount.retiring
                or self._namespace.try_mount_for(path) is not mount
                or (stage is not None and stage.open and stage.under(path))
                or len(links) != len(self._namespace.nodes)
                or any(under_path(link, path) for link in links)
                or any(
                    other is not mount and other.prefix.startswith(below)
                    for other in registry.mounts()
                )
            ):
                return 1
            return call.remaining_depth

        return on_miss
