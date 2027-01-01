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

import errno
import functools
import logging
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
)
from contextlib import AbstractAsyncContextManager
from typing import Any, cast

from mirage.cache.file import io as cache_io
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index.ram import ListingCheckStore
from mirage.cache.manager import CacheManager
from mirage.cache.write_batch import WriteSeat
from mirage.commands.builtin.utils.paths import read_hit_a_dir
from mirage.context import (
    Caller,
    bind_caller,
    current_caller,
    reset_caller,
    while_paused,
)
from mirage.context.session_context import (
    effective_path_mode,
    in_landing,
    session_access,
)
from mirage.context.types import ListingRead
from mirage.errors.fs import (
    MissingPathError,
    confirm_missing,
    ebusy,
    eisdir,
    enoent,
    enotsup,
    exdev,
    is_confirmed_missing,
    no_mount,
    walk_declined,
)
from mirage.io import IOResult, OpReport
from mirage.io.errors import PipeClosed
from mirage.io.gateway import run_with_egress
from mirage.io.memory import run_with_memory
from mirage.io.stream import close_quietly, ensure_stream
from mirage.io.types import (
    OpenedStat,
    PipeStream,
)
from mirage.io.yield_budget import task_turn
from mirage.observe.context import (
    RecordingScope,
    active_lost,
    command_records,
    recording_active,
)
from mirage.observe.record import OpRecord
from mirage.policy.boundary import Boundary
from mirage.policy.constants import METADATA_OPS
from mirage.policy.errors import PolicyDenied, PolicyError
from mirage.shell.constants import DESCRIPTOR_ROOTS
from mirage.shell.descriptors import FileDescription
from mirage.types import (
    CacheFacts,
    FileChangeKind,
    FileStat,
    FileType,
    MetadataFields,
    MountMode,
    PathSpec,
    ReadPolicy,
    VfsCall,
    VFSName,
    WritePolicy,
)
from mirage.utils.clock import run_with_system_clock, system_now
from mirage.utils.errors import CycleError, MirageAbortError
from mirage.utils.hidden import hidden_under
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import norm_dir, owner_prefix, parent
from mirage.utils.ranges import slice_window
from mirage.vfs.call import declared
from mirage.view.constants import (
    WALK_METADATA_FIELDS,
    WALK_REMAINING_DEPTH,
)
from mirage.view.types import WalkRows, _DirectoryReadDepth, _WalkMetadata
from mirage.workspace.dispatcher.admission import Admission
from mirage.workspace.dispatcher.answers import (
    sized,
    sized_tree,
    visible_entries,
)
from mirage.workspace.dispatcher.attribute_ops import AttributeOps
from mirage.workspace.dispatcher.batch_reads import BatchReads
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.cached_reads import CachedReads
from mirage.workspace.dispatcher.call import (
    Call,
    acting_session_id,
    is_directory,
    joined,
    line_names,
    probe_answer,
    seen_held,
    unfollowed,
    validate_read_window,
    walk_stat,
    whole_read,
)
from mirage.workspace.dispatcher.constants import (
    CALLS,
    COPY_OPS,
    DIRECTORY_OPEN_OPS,
    DISPATCH_READ_OPS,
    DISPATCH_WRITE_OPS,
    MISS_OPS,
    OPENING_OPS,
    POLICY_WRITE_OPS,
    READ_SHORTCUT_OPS,
    READ_STAND_IN_OPS,
    SERIAL_WRITE_OPS,
    UNLINKING_OPS,
    XATTR_OPS,
)
from mirage.workspace.dispatcher.full_walk import FullWalk, guards_walks
from mirage.workspace.dispatcher.held_writes import HeldWrites
from mirage.workspace.dispatcher.landing import UNHELD
from mirage.workspace.dispatcher.link_ops import LinkOps
from mirage.workspace.dispatcher.merge import NamespaceMerge
from mirage.workspace.dispatcher.mkdir import made_above, mkdir_on_read_only
from mirage.workspace.dispatcher.observed_reads import (
    observe_reads,
    observe_stream,
)
from mirage.workspace.dispatcher.opened import (
    carry_opened,
    losing_name,
    opened,
    opened_path,
    written_files,
)
from mirage.workspace.dispatcher.path_walk import PathWalk
from mirage.workspace.dispatcher.probes import PathProbes
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.dispatcher.remnants import rmdir_remnants
from mirage.workspace.dispatcher.search_batch import trace_search
from mirage.workspace.dispatcher.serial_writes import SerialWrites, store_key
from mirage.workspace.dispatcher.settle import WriteSettler, facts_of
from mirage.workspace.dispatcher.stream import (
    _memory_answered,
    _primed,
    _served,
    _with_memory,
)
from mirage.workspace.dispatcher.walk_events import judge
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.write_policy import keeps_versions
from mirage.workspace.reconcile import Reconciler
from mirage.workspace.snapshot.drift import DriftQueue

logger = logging.getLogger(__name__)


def _requested_metadata(advice: Any, path: PathSpec) -> MetadataFields:
    """Only accept a built-in command's hint for its original operand."""
    if (
        isinstance(advice, _WalkMetadata)
        and advice.path is path
        and isinstance(advice.fields, MetadataFields)
        and 0 < advice.fields < MetadataFields.ALL
    ):
        return advice.fields | MetadataFields.BASIC
    return MetadataFields.ALL


AdmitWrite = Callable[[Caller], AbstractAsyncContextManager[Caller]]


class Dispatcher:
    """Route a VFS op to its mount, and keep the file cache and the index
    in step with what it did.

    An op passes through parts of its own: the walk of its names
    (``PathWalk``), what it must pass before a backend is asked
    (``Admission``), the ops the namespace answers itself (``LinkOps``,
    ``AttributeOps``), what the file cache holds or a batch fetched
    (``CachedReads``, ``BatchReads``), the writes a staged unit keeps
    (``HeldWrites``), the store's own call, a write's turn at its names
    (``SerialWrites``) with what it changes beside the store
    (``WriteSettler``), and the namespace laid over the answer
    (``NamespaceMerge``).

    Args:
        namespace (Namespace): the mount table, links and attributes.
        cache (FileCacheMixin): the workspace's file cache.
        drift (DriftQueue | None): the pending fingerprint checks of a
            strict restore, which must run before any op can touch a
            mount: FUSE and ``ws.vfs`` reach here without passing
            Workspace.dispatch.
        admit_write (AdmitWrite | None): the workspace's write admission,
            which holds a write while a capture reads.
    """

    def __init__(
        self,
        namespace: Namespace,
        cache: FileCacheMixin,
        drift: DriftQueue | None = None,
        admit_write: AdmitWrite | None = None,
    ) -> None:
        self._namespace = namespace
        self._cache = cache
        self._reconciler = Reconciler(cache, namespace)
        self._admit_write = admit_write
        self._merge = NamespaceMerge(namespace)
        self._settler = WriteSettler(namespace, cache)
        self._probes = PathProbes(namespace)
        self._walker = PathWalk(namespace, self.dispatch)
        self._admission = Admission(
            namespace, drift, self._settler, self._probes, self.dispatch
        )
        self._links = LinkOps(
            namespace, self._settler, self._probes, self.dispatch
        )
        self._attributes = AttributeOps(
            namespace, self._reconciler, self._settler, self._merge
        )
        self._cached = CachedReads(
            namespace, cache, self._reconciler, self._walker, self._admission
        )
        self._full_walk = FullWalk(namespace)
        self._writes = SerialWrites(
            namespace, cache, self._settler, self._admission
        )
        self._batches = BatchReads(
            namespace,
            self._merge,
            self._walker,
            self._admission,
            self._links,
            self._cached,
            self._writes,
        )
        self.held_writes = HeldWrites(
            namespace, cache, self._writes, self._merge, self.dispatch
        )

    @property
    def reconciler(self) -> Reconciler:
        return self._reconciler

    async def _gated_namespace(
        self,
        name: str,
        path: PathSpec,
        fallback: "list[str] | FileStat",
        report: OpReport | None,
        caller: Caller,
    ) -> Any:
        """Gate a namespace-served answer exactly like a backend one.

        The answer has no owning prefix (the gates see ""), but
        admission still fires: a policy that bounds readdir or stat by
        path must cover the synthetic answer too.

        Args:
            name (str): the dispatched op name.
            path (PathSpec): the op's path scope.
            fallback (list[str] | FileStat): the namespace's answer.
            report (OpReport | None): the caller's report, stamped when
                the answer is in hand.
            caller (Caller): who makes the op.
        """
        boundary = boundary_for(self._namespace, None, caller)
        write = name in POLICY_WRITE_OPS
        # A pre gate refuses before the answer exists, so it is not a
        # completed op and stays before the stamp.
        await boundary.admit(CALLS[name], path, write)
        _memory_answered(report)
        if name == "readdir" and isinstance(fallback, list):
            fallback = visible_entries(
                fallback, path.virtual, caller.visibility
            )
        return await boundary.complete(CALLS[name], path, write, fallback)

    async def dispatch(
        self,
        name: str,
        path: PathSpec,
        /,
        *,
        caller: Caller | None = None,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[Any, IOResult]:
        """Run one op as ``caller`` on the mount that serves its path,
        under the workspace's ``max_memory``, which FUSE and ``ws.vfs``
        writes reach only here.

        An op of a command whose line was aborted does not begin. The
        cancel that ends the command's task is turns of the loop away
        from the event that asked for it (the line's waiter, then each
        shell waiting on the child that runs the command), and a busy
        command is back from its own turn sooner: it would start its
        next op, a whole tree's listing as soon as a ``stat``, before
        the cancel lands. The refusal is the one the shell makes between
        two commands, and TypeScript's ``guardDispatch`` makes for an op.
        What a stopped command wrote still lands (``run_landing``), as a
        killed program's writes stay in its files. A refused write closes
        the stream it was handed, as one that ran does, and records
        nothing.

        Args:
            name (str): the op.
            path (PathSpec): the path it names.
            caller (Caller | None): who makes the op; None for the caller
                bound here, as a host call outside any line is.
            report (OpReport | None): the caller's report.
            **kwargs (Any): the op's own arguments.

        Raises:
            MirageAbortError: the caller's line was aborted before the
                op began.
        """
        if caller is None:
            caller = current_caller()
        await task_turn()
        await while_paused(caller)
        if not in_landing():
            for event in caller.aborts or ():
                if event.is_set():
                    if name in ("write", "append", "pwrite"):
                        await close_quietly(kwargs.get("data"))
                    raise MirageAbortError()
        memory = self._namespace.registry.memory
        network = self._namespace.registry.network
        system_clock = self._namespace.registry.system_clock
        policies = self._namespace.registry.policies
        try:
            if name in OPENING_OPS and path.virtual.startswith(
                DESCRIPTOR_ROOTS
            ):
                path = opened_path(path, caller)
            moved = None
            reading = opened(caller) if name in UNLINKING_OPS else []
            taken: list[tuple[OpenedStat, FileStat | None]] = []
            written = written_files(caller)
            if written:
                await self._hand_over(caller, written, name, path, kwargs)
            if (
                name in UNLINKING_OPS
                and (written or reading)
                and not kwargs.get("admit_only")
            ):
                dst = kwargs.get("dst")
                moved = (
                    self._walker.spelled(path, last=False),
                    None
                    if dst is None
                    else self._walker.spelled(dst, last=False),
                )
                taken = await losing_name(reading, *moved)
            if self._admit_write is None or name not in POLICY_WRITE_OPS:
                answer = await run_with_system_clock(
                    system_clock,
                    run_with_egress(
                        network,
                        policies,
                        run_with_memory(
                            memory,
                            self._bound(name, path, caller, report, kwargs),
                            body=self._namespace.registry.body_limit,
                        ),
                        None
                        if caller.session is None
                        else caller.session.session_id,
                        op=True,
                    ),
                )
            else:
                async with self._admit_write(caller) as held:
                    answer = await run_with_system_clock(
                        system_clock,
                        run_with_egress(
                            network,
                            policies,
                            run_with_memory(
                                memory,
                                self._bound(name, path, held, report, kwargs),
                                body=self._namespace.registry.body_limit,
                            ),
                            None
                            if caller.session is None
                            else caller.session.session_id,
                            op=True,
                        ),
                    )
            if moved is not None:
                self._carry(written, *moved)
                carry_opened(reading, taken, *moved)
            return answer
        finally:
            if name in POLICY_WRITE_OPS:
                changes = self._namespace.registry.changes
                dst = kwargs.get("dst")
                changed = [] if name in COPY_OPS else [path]
                if isinstance(dst, PathSpec):
                    changed.append(dst)
                for spec in changed:
                    changes.note(spec.virtual)
                    changes.note(self._walker.spelled(spec))
            if name in ("write", "append", "pwrite"):
                await close_quietly(kwargs.get("data"))

    async def _hand_over(
        self,
        caller: Caller,
        written: list[FileDescription],
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
    ) -> None:
        """Have a redirect, or a shell its ``exec`` moved, that writes a
        file this op reaches, by any spelling or, for a rename or removal,
        through a directory above it, commit what its command wrote so
        far, so the op finds what a descriptor's writes would have left
        there (``{ seq 3; wc -l < f; } > f``).

        Args:
            caller (Caller): the caller, whose ``streamed`` write them.
            written (list[FileDescription]): the caller's written files.
            name (str): the op.
            path (PathSpec): the op's path.
            kwargs (dict[str, Any]): its arguments, a destination among
                them.
        """
        reached = {
            self._walker.spelled(p)
            for p in (
                path,
                *(v for v in kwargs.values() if isinstance(v, PathSpec)),
            )
        }
        for file in written:
            target = self._walker.followed(file.where.virtual)
            if target in reached or (
                name in UNLINKING_OPS
                and owner_prefix(reached, target) is not None
            ):
                for files in caller.streamed:
                    await files.hold(file)

    def _carry(
        self,
        written: list[FileDescription],
        src: str,
        to: str | None,
    ) -> None:
        """Move each written description along a rename of its file or
        a directory above it; lose it to a removal of either or to a file
        renamed over it, as a descriptor keeps writing an unlinked file.
        The op's names are walked before it runs, as the kernel walks
        them, a final link itself: a rename can change the links that
        spelled them.
        shortcut: only the line's own ops are seen, so a change from
        another session or through FUSE leaves the old name bound; carry
        a backend's file identity once every VFS reports one.

        Args:
            written (list[FileDescription]): the caller's written files.
            src (str): what the op renamed or removed.
            to (str | None): where a rename put it, None for a removal.
        """
        for file in written:
            at = file.where.virtual
            if owner_prefix((src,), at) is not None:
                if to is None:
                    file.lost = True
                else:
                    file.landed = PathSpec.from_str_path(to + at[len(src) :])
            elif to is not None and owner_prefix((to,), at) is not None:
                file.lost = True

    async def _bound(
        self,
        name: str,
        path: PathSpec,
        caller: Caller,
        report: OpReport | None,
        kwargs: dict[str, Any],
    ) -> tuple[Any, IOResult]:
        """Run one op with ``caller`` bound, so what runs below the
        dispatcher (a policy, a backend's record) reads the caller the
        dispatcher judges by. Its rule gate stays here: a policy's own
        read below is no call of the command's.

        Args:
            name (str): the op.
            path (PathSpec): the path it names.
            caller (Caller): who makes the op.
            report (OpReport | None): the caller's report.
            kwargs (dict[str, Any]): the op's own arguments.
        """
        token = bind_caller(caller.changed({"rule_gate": None}))
        try:
            if name == "read" and kwargs:
                validate_read_window(path, kwargs)
            if (
                name == "read"
                and not kwargs.get("warm")
                and "retained" not in kwargs
            ):
                result, io = await self._read_refusing_dirs(
                    path, caller, report, kwargs
                )
            else:
                result, io = await self._dispatch(
                    name, path, caller, report=report, **kwargs
                )
            if hasattr(result, "__aiter__"):
                result = _with_memory(
                    result,
                    self._namespace.registry.memory,
                    self._namespace.registry.body_limit,
                )
            return result, io
        finally:
            reset_caller(token)

    async def _read_refusing_dirs(
        self,
        path: PathSpec,
        caller: Caller,
        report: OpReport | None,
        kwargs: dict[str, Any],
    ) -> tuple[Any, IOResult]:
        """A read that refuses a directory with GNU's EISDIR, at the path
        it was handed.

        A store answers a read of a directory in its own voice: ENOENT
        from a keyed store, whose directory is a set of keys rather than
        an object, an opaque error or no bytes from some drivers.
        So a read that fails or answers no bytes asks whether its path is
        a directory (``read_hit_a_dir``), and any other answer stands. A
        stream is judged as it is pulled; a live pipe is no directory.

        Args:
            path (PathSpec): the path as the caller named it.
            caller (Caller): who makes the read.
            report (OpReport | None): the caller's report.
            kwargs (dict[str, Any]): the read's own arguments.
        """
        try:
            data, io = await self._dispatch(
                "read", path, caller, report=report, **kwargs
            )
        except Exception as exc:
            if await self._read_hit_a_dir(path, caller, exc):
                raise eisdir(path) from None
            raise
        if isinstance(data, PipeStream):
            return data, io
        if hasattr(data, "__aiter__"):
            drained = self._drain_refusing_dirs(path, caller, data)
            await anext(drained)
            return drained, io
        if not data and await self._read_hit_a_dir(path, caller, None):
            raise eisdir(path)
        return data, io

    async def _drain_refusing_dirs(
        self, path: PathSpec, caller: Caller, source: AsyncIterator[bytes]
    ) -> AsyncIterator[bytes]:
        """A streamed read that refuses a directory once it fails or
        ends with no bytes.

        Run to its empty first step before it is handed on, as
        ``_primed`` runs a stream, so a caller that closes it before
        pulling still closes the read.

        Args:
            path (PathSpec): the path as the caller named it.
            caller (Caller): who makes the read.
            source (AsyncIterator[bytes]): the read's stream.
        """
        empty = True
        try:
            yield b""
            async for chunk in source:
                empty = empty and not chunk
                yield chunk
        except PipeClosed:
            raise
        except Exception as exc:
            if await self._read_hit_a_dir(path, caller, exc):
                raise eisdir(path) from None
            raise
        finally:
            await close_quietly(source)
        if empty and await self._read_hit_a_dir(path, caller, None):
            raise eisdir(path)

    async def _read_hit_a_dir(
        self, path: PathSpec, caller: Caller, exc: BaseException | None
    ) -> bool:
        """Whether a read of ``path`` that failed or answered no bytes
        reached a directory, probed as the caller.

        The probes are the dispatcher's own, no call of the command's, so
        its path rules do not judge them; the caller's hides do. A
        policy's refusal is the dispatcher's own answer rather than a
        store's, so it stands, and a dry run asks the gates only, so it
        probes nothing.

        Args:
            path (PathSpec): the path as the caller named it.
            caller (Caller): who made the read.
            exc (BaseException | None): the failure, None for no bytes.
        """
        if (
            caller.explaining is not None
            or isinstance(exc, (PolicyDenied, PolicyError))
            or is_confirmed_missing(exc, path)
        ):
            return False
        # A name the caller cannot see, or one whose walk crosses hidden
        # space, stays missing: probing past it, to its link's target,
        # would tell that it is there.
        if not sees(caller.visibility, self._namespace, path.virtual):
            return False
        prober = caller.changed({"rule_gate": None})
        # A read follows a final link, so the kind is its target's, as
        # GNU's cat calls a link to a directory one; the error keeps the
        # name as typed.
        try:
            followed = self._namespace.follow(path.virtual)
        except CycleError:
            return False
        return await read_hit_a_dir(
            functools.partial(
                self._lstat,
                prober,
                recheck_empty=isinstance(
                    exc, (FileNotFoundError, PermissionError)
                ),
            ),
            (
                path
                if followed == path.virtual
                else PathSpec.from_str_path(followed)
            ),
            exc,
        )

    async def _lstat(
        self, caller: Caller, path: PathSpec, *, recheck_empty: bool
    ) -> FileStat:
        """The entry at ``path`` itself, as lstat answers; raises when
        nothing is there.

        Args:
            caller (Caller): who asks.
            path (PathSpec): the path.
            recheck_empty (bool): a missing or denied key may now be a
                prefix, even when the seek probe saw an empty file.
        """
        fresh = False
        if recheck_empty:
            mount = self._namespace.try_mount_for(path.virtual)
            if mount is not None and mount.cache_manager is not None:
                probe = mount.cache_manager.probed_stat(path)
                fresh = (
                    probe is not None
                    and probe.type is FileType.FILE
                    and probe.size == 0
                    and mount.vfs._read_proves_file
                )
        row, _ = await self.dispatch(
            "stat", path, caller=caller, nofollow=True, fresh=fresh
        )
        if not isinstance(row, FileStat):
            raise enoent(path)
        return row

    async def _dispatch(
        self,
        name: str,
        path: PathSpec,
        caller: Caller,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[Any, IOResult]:
        # The dispatcher's own keywords: a read answered as it is pulled, a
        # read of what the backend holds now, past the file cache, a read
        # of what the file cache alone holds, and a stat of what the
        # backend holds now, past the mount's index.
        admit_only = name in {"write", "stat", "rename"} and bool(
            kwargs.pop("admit_only", False)
        )
        has_retained = "retained" in kwargs
        retained = kwargs.pop("retained", None)
        if has_retained and not (
            (name == "read" and isinstance(retained, bytes))
            or (name == "stat" and isinstance(retained, FileStat))
        ):
            raise TypeError(
                "retained is only valid for read bytes or a stat row"
            )
        prune = name == "files_containing" and kwargs.pop("prune", False)
        grouped = name == "search_files"
        search_prune = grouped and bool(kwargs.pop("prune", False))
        # A policy installed during admission or mount setup must also
        # invalidate permission to skip omitted files.
        search_policy_generation = (
            self._namespace.registry.policies.generation if grouped else None
        )
        seat: WriteSeat | None = kwargs.pop("batch", None)
        stream = name == "read" and bool(kwargs.pop("stream", False))
        consume_all = stream and kwargs.pop("consume_all", False) is True
        check_remaining = (
            kwargs.pop("check_remaining", None) if stream else None
        )
        direct = name == "read" and bool(kwargs.pop("direct", False))
        warm = name == "read" and bool(kwargs.pop("warm", False))
        fresh = name == "stat" and bool(kwargs.pop("fresh", False))
        reuse_probe = (
            name == "stat" and kwargs.pop("reuse_probe", False) is True
        )
        reuse_listing = (
            name == "stat" and kwargs.pop("reuse_listing", False) is True
        )
        directory = name == "before_full_walk" and bool(
            kwargs.pop("directory", False)
        )
        metadata = kwargs.pop(WALK_METADATA_FIELDS, None)
        depth = kwargs.pop(WALK_REMAINING_DEPTH, None)
        if name == "readdir" and "options" in kwargs:
            raise TypeError(
                "readdir() got an unexpected keyword argument 'options'"
            )
        listing = name == "readdir" or (
            name == "read_tree" and bool(kwargs.get("level"))
        )
        if listing:
            kwargs.pop("_read_depth", None)
        # The command's gate judges its own calls; a metadata call passes,
        # as its guards let stat pass, unless it only asks admission, and a
        # walk guard reads nothing: the rule judges each read it guards. A
        # warm read is judged in the cache stage, held or not: its answer
        # stands in for the read (a search's ruled-out file is read as
        # empty), so it meets the rule the read would.
        rule_gate = (
            None
            if (name in METADATA_OPS and not admit_only)
            or name == "before_full_walk"
            or warm
            else caller.rule_gate
        )
        if name == "read_many":
            offered = await self._batches.read_many(
                [path, *kwargs.pop("paths", ())],
                caller,
                kwargs.get("first_lines"),
                kwargs.get("last_lines"),
                _requested_metadata(metadata, path),
            )
            return offered, IOResult()
        if name == "batch_read":
            batch = await self._batches.batch_read(
                [path, *kwargs.pop("paths", ())],
                caller,
                kwargs.pop("stats", {}),
                kwargs.pop("hold", True),
            )
            return batch, IOResult()
        await self._admission.prepare(caller)
        # With no walk guard on any mount, no path reaches one to ask.
        if name == "before_full_walk" and not any(
            guards_walks(m.vfs, self._full_walk.bound(m, caller))
            for m in self._namespace.registry.mounts()
        ):
            return None, IOResult()
        call = await self._walker.walk(
            name, path, kwargs, rule_gate, report, caller, fresh
        )
        call.stream = stream
        call.consume_all = consume_all
        call.check_remaining = check_remaining
        call.direct = direct
        call.warm = warm
        call.fresh = fresh
        call.reuse_probe = fresh and reuse_probe
        call.reuse_listing = fresh and reuse_listing
        call.directory = directory
        call.seat = seat if name == "write" else None
        if (
            listing
            and isinstance(depth, _DirectoryReadDepth)
            and depth.path is path
            and type(depth.depth) is int
            and depth.depth > 1
        ):
            call.remaining_depth = depth.depth
        if (name == "stat" or listing) and metadata is not None:
            call.metadata_fields = _requested_metadata(metadata, path)
        if not admit_only:
            await self._admission.refuse_rename(call)
        if report is not None:
            report.path = call.path.virtual
        if has_retained:
            return await self._cached.judge_held(call, retained), IOResult()
        if admit_only:
            self._walker.follow(call)
            if name == "stat":
                serving = self._namespace.try_mount_for(call.path.virtual)
                if report is not None and serving is not None:
                    report.store = store_key(serving, call.path.virtual)
                _memory_answered(report)
                return None, IOResult()
            mount = self._namespace.try_mount_for(call.path.virtual)
            if mount is None:
                raise enoent(call.path.virtual)
            if name == "rename":
                await self._admission.refuse_cross_mount(call, mount)
            await self._admission.admit(call, mount, CALLS[name])
            await self._admission.refuse_escapes(call, mount)
            _memory_answered(report)
            return None, IOResult()
        if self._links.answers(name, call.path.virtual, kwargs):
            return (
                self._merge.on_device(
                    name,
                    call.path.virtual,
                    await self._links.run(
                        name, call.path, kwargs, report, caller
                    ),
                ),
                IOResult(),
            )
        self._walker.follow(call)
        if report is not None:
            report.path = call.path.virtual
        await self._walker.walk_operands(call)
        if name in XATTR_OPS:
            return (
                await self._attributes.answer_xattr(
                    name, call.path, kwargs, report, caller
                ),
                IOResult(),
            )
        if name == "statfs":
            return await self._attributes.statfs(call.path, caller), IOResult()
        mount = self._namespace.try_mount_for(call.path.virtual)
        if (
            name == "rmdir"
            and mount is not None
            and mount.prefix == norm_dir(call.path.virtual)
        ):
            raise ebusy(call.path)
        # A cross-mount search has no per-file revision map to check
        # before trusting a miss from the current-content index.
        if (
            name == "files_containing"
            and caller.mount is None
            and mount is not None
            and mount.revisions
        ):
            return None, IOResult()
        if grouped and (
            mount is None
            or mount.retiring
            or not mount.vfs.supports(name)
            or keeps_versions(mount.write)
            or caller.explaining is not None
        ):
            return None, IOResult()
        if prune and (
            mount is None
            or not mount.vfs.search_covers_tree
            or mount.caches_reads
            or mount.vfs.searchable is not None
            or mount.revisions
            or self._namespace.registry.descendant_mounts(call.path.virtual)
            or hidden_under(call.vis, call.path.virtual)
            or (
                caller.rule_gate and caller.rule_gate.scopes(call.path.virtual)
            )
        ):
            return None, IOResult()
        # A mount with no walk guard has nothing to refuse, so a command
        # asks every mount it walks and only a guard costs a call.
        if name == "before_full_walk" and (
            mount is None
            or not guards_walks(
                mount.vfs, self._full_walk.bound(mount, caller)
            )
        ):
            return None, IOResult()
        # The cache stage answers first where the file cache decides: a
        # call standing in for a read gives way to the read for a file it
        # holds, which is judged, and a warm read answers whether it holds
        # one, judged as the read it stands in for. A content shortcut
        # also gives way when a post_vfs policy would judge its answer:
        # a count or a checksum carries none of the bytes it would judge.
        # Line queries see current content. Version-aware checksums and
        # follow streams receive the revision through their mount.
        if (
            name in READ_SHORTCUT_OPS
            and (
                (
                    name not in {"checksum", "follow"}
                    and mount is not None
                    and call.path.virtual in mount.revisions
                )
                or await self._namespace.registry.policies.wants_for(
                    "post_vfs", acting_session_id(caller)
                )
            )
        ) or (
            name in READ_STAND_IN_OPS and await self._cached.holds(call, mount)
        ):
            _memory_answered(report)
            return None, IOResult()
        if warm:
            held = await self._cached.holds(call, mount)
            if caller.rule_gate is not None:
                judge(caller.rule_gate, call.typed, call.walked, call.path)
            _memory_answered(report)
            return (True if held else None), IOResult()
        if mount is None:
            return (
                self._merge.on_device(
                    name, call.path.virtual, await self._answer_unmounted(call)
                ),
                IOResult(),
            )
        namespace = self._namespace
        registry = namespace.registry
        policies = registry.policies
        level_state = (
            (
                policies.generation,
                registry.version,
                registry.changes.count,
                namespace.symlink_targets(),
                mount.vfs.listing_stat_version,
            )
            if name == "read_tree"
            and kwargs.get("level")
            and mount.index.ttl <= 0
            else None
        )
        across = self._admission.copy_target(call, mount)
        if across is None:
            await self._admission.refuse_cross_mount(call, mount)
        if await self._admission.declines(call):
            if across is not None:
                raise exdev(call.path)
            if call.name in ("files_containing", "search_files"):
                return None, IOResult()
            raise walk_declined(str(mount.vfs.name), call.name, call.path)
        mark = declared(type(mount.vfs), name) or CALLS.get(name)
        if mark is None:
            raise enotsup(str(mount.vfs.name), name, call.path)
        # mkdir(2) looks its name up first, so on a read-only region that
        # lookup answers for the mode, after every other policy has spoken.
        # A dry run never looks, so it explains the mode's refusal.
        looks_up = (
            name == "mkdir"
            and caller.explaining is None
            and effective_path_mode(
                call.path.virtual,
                mount.prefix,
                mount.mode,
                session_access(caller.session),
            )
            == MountMode.READ
        )
        # A content shortcut stands in for a read and is admitted as one,
        # as a warm read is, so a policy that judges reads judges it; the
        # backend still answers the shortcut.
        admitted = (
            declared(type(mount.vfs), "read") or CALLS["read"]
            if name in READ_SHORTCUT_OPS
            else mark
        )
        boundary = await self._admission.admit(
            call, mount, admitted, judge_mode=not looks_up
        )
        if name == "read" and call.kwargs:
            mount.refuse_keywords(name, call.kwargs)
        if looks_up:
            await mkdir_on_read_only(
                functools.partial(walk_stat, self.dispatch, caller),
                mount.prefix,
                mount.mode,
                call.path,
                bool(call.kwargs.get("parents")),
                caller,
            )
            await boundary.complete(mark, call.path, call.write, None)
            return None, IOResult()
        if across is not None:
            await self._writes.copy_across(call, mount, across)
            await boundary.complete(mark, call.path, call.write, None)
            return None, IOResult()
        await mount.ensure_ready()
        for named in (call.path, call.kwargs.get("dst")):
            if isinstance(named, PathSpec) and not mount.spells(named.virtual):
                await self._admission.refuse_unspelled(call, mount, named)
        stage = (
            caller.stage
            if mount.write is WritePolicy.STAGED
            and caller.stage is not None
            and caller.stage.open
            else None
        )
        if stage is not None:
            held = await self.held_writes.serve(
                call, mount, stage, boundary, mark
            )
            if held is not UNHELD:
                return held, IOResult()
        served = await self._cached.serve(call, mount, boundary, mark)
        if served is not None:
            return seen_held(stage, call, unfollowed(call, served)), IOResult()
        if search_policy_generation is not None or name == "files_containing":
            collect = functools.partial(
                self._perform,
                name,
                kwargs,
                caller,
                call,
                mount,
                boundary,
                mark,
            )
            if search_policy_generation is not None:
                candidates = await trace_search(
                    name,
                    lambda: self._batches.file_batch(
                        call,
                        mount,
                        search_prune,
                        search_policy_generation,
                        collect,
                    ),
                )
                return candidates, IOResult()
            result = await trace_search(name, collect)
        else:
            result = await self._perform(
                name, kwargs, caller, call, mount, boundary, mark
            )
        if level_state is not None and result is not None:
            # Recheck the listed directory before each use. A link above
            # it can redirect the walk without touching the old target.
            policy_generation, mount_version, count, links, version = (
                level_state
            )
            listed = (call.path.virtual,)
            vis = call.vis
            session_id = acting_session_id(caller)
            coded_only = call.rule_gate is not None

            async def current() -> bool:
                return (
                    not await policies.wants_for(
                        "pre_vfs", session_id, coded_only=coded_only
                    )
                    and not await policies.wants_for("post_vfs", session_id)
                    and policies.generation == policy_generation
                    and registry.version == mount_version
                    and namespace.symlink_targets() is links
                    and version is not None
                    and mount.vfs.listing_stat_version == version
                    and not registry.changes.reached_since(count, listed)
                    and caller.visibility is vis
                )

            if not await current():
                return None, IOResult()
            if isinstance(result, list):
                names = [entry.rsplit("/", 1)[-1] for entry in result]
                result = WalkRows({}, current, names)
            elif isinstance(result, dict):
                result = WalkRows(result, current)
        if prune and result is None:
            raise walk_declined(str(mount.vfs.name), name, call.path)
        return seen_held(stage, call, unfollowed(call, result)), IOResult()

    async def _perform(
        self,
        name: str,
        kwargs: dict[str, Any],
        caller: Caller,
        call: Call,
        mount: MountEntry,
        boundary: Boundary,
        mark: VfsCall,
    ) -> Any:
        """Make the call on the backend and settle what it changed.

        Args:
            name (str): the op.
            kwargs (dict[str, Any]): its keywords.
            caller (Caller): who makes it.
            call (Call): the walked call.
            mount (MountEntry): the mount that serves it.
            boundary (Boundary): the admission to complete.
            mark (VfsCall): the op's declaration.
        """
        settles = (
            name in DISPATCH_WRITE_OPS
            or (call.write and name not in POLICY_WRITE_OPS)
        ) and name not in SERIAL_WRITE_OPS
        made = (
            await made_above(
                functools.partial(walk_stat, self.dispatch, caller),
                mount.prefix,
                call.path,
            )
            if name == "mkdir" and kwargs.get("parents")
            else []
        )
        if (
            call.reuse_listing
            and mount.cache_manager is not None
            and mount.cache_manager.listed_this_command(
                parent(call.path.virtual)
            )
        ):
            call.fresh = False
        registry = self._namespace.registry
        absence_snapshot = (
            (
                registry.changes.count,
                registry.policies.generation,
                self._namespace.symlink_targets(),
            )
            if name in {"read", "stat"}
            else None
        )
        try:
            with command_records() as records:
                ran = await (
                    self._fresh_call(call, mount)
                    if call.fresh
                    else self._call(
                        call, mount, self._cached.filler(call, mount)
                    )
                )
            if not call.read_records:
                call.read_records = records
        except BaseException as exc:
            if (
                isinstance(exc, FileNotFoundError)
                and name in MISS_OPS
                and mount.cache_manager is not None
            ):
                mount.cache_manager.observe_miss(call.path, call.caller)
            if settles:
                await self._settler.evict_failed_write(
                    mount, name, call.path, kwargs
                )
            try:
                await self._date_made(caller, mount, made, failed=True)
            except Exception as cleanup:
                logger.debug("timing after a failed %s: %s", name, cleanup)
            # A stat's miss is final, as a lookup's ENOENT is: the store
            # describes a directory deeper keys imply. A read's needs a
            # MissingPathError, since a keyed store reads a directory as
            # a missing key.
            if absence_snapshot is not None and (
                isinstance(exc, MissingPathError)
                or (name == "stat" and isinstance(exc, FileNotFoundError))
            ):
                virtual = call.path.virtual
                count, generation, links = absence_snapshot
                policies = registry.policies

                def current() -> bool:
                    return (
                        policies.generation == generation
                        and self._namespace.symlink_targets() is links
                        and not registry.changes.reached_since(
                            count, (virtual,)
                        )
                        and self._batches.can_confirm_missing(call, mount)
                    )

                if (
                    (
                        not isinstance(exc, MissingPathError)
                        or exc.path.virtual == virtual
                        and exc.path.vfs_path
                        == mount_key(virtual, mount.prefix.rstrip("/"))
                    )
                    and not (
                        name == "read"
                        and self._cached.filler(call, mount) is not None
                    )
                    and not await policies.wants_for(
                        "pre_vfs", acting_session_id(caller)
                    )
                    and not await policies.wants_for(
                        "post_vfs", acting_session_id(caller)
                    )
                    and current()
                ):
                    raise confirm_missing(call.typed, current) from None
            raise
        result = self._merge.filter(call, ran)
        if settles:
            await self._settler.settle_write(
                mount, name, call.path, kwargs, call.vis, created=ran
            )
        await self._date_made(caller, mount, made, failed=False)
        if name not in CALLS:
            result = self._merge.custom_answer(call, mount, result)
        if (
            call.projected
            and name in ("stat", "read_tree")
            and result is not None
        ):
            # Make one decision for the projected row. A second scope
            # check in complete() could suspend on a different snapshot.
            policies = boundary.policies
            generation = policies.generation
            if (
                not await policies.wants_for("post_vfs", boundary.session_id)
                and policies.generation == generation
            ):
                return result
            call.metadata_fields = MetadataFields.ALL
            # Decline a held level so every child is admitted again.
            result = (
                self._merge.filter(call, await self._call(call, mount, None))
                if name == "stat"
                else None
            )
        try:
            result = await boundary.complete(
                mark, call.path, call.write, result
            )
        except BaseException:
            # No caller gets a refused stream, which holds its mount until it
            # closes.
            if hasattr(result, "__aiter__"):
                await close_quietly(result)
            raise
        if name in DISPATCH_READ_OPS or name in READ_SHORTCUT_OPS:
            if (
                name in DISPATCH_READ_OPS
                and call.stream
                and keeps_versions(mount.write)
                and isinstance(result, bytes)
            ):
                result = ensure_stream(result)
            if hasattr(result, "__aiter__"):
                if name in DISPATCH_READ_OPS and not isinstance(
                    result, PipeStream
                ):
                    observed = observe_stream(call, mount, result)
                    await anext(observed)
                    result = observed
            else:
                observe_reads(
                    call,
                    mount,
                    delivered=isinstance(result, bytes) and bool(result),
                )
        return result

    async def _answer_unmounted(self, call: Call) -> Any:
        """Answer an op on a path no mount serves.

        The namespace may still know a directory there (a deeper mount,
        a link). No mount means no cache to keep straight. The merged
        names are session-filtered individually. A setattr lands in the
        overlay (a link above every mount still takes chown -h), gated
        exactly like the mounted overlay write.

        Args:
            call (Call): the followed op.
        """
        if call.name == "setattr":
            boundary = boundary_for(self._namespace, None, call.caller)
            await boundary.admit(CALLS["setattr"], call.path, True)
            applied = await self._attributes.overlay_setattr(
                call.path, call.kwargs
            )
            _memory_answered(call.report)
            await boundary.complete(CALLS["setattr"], call.path, True, applied)
            return applied
        fallback = self._merge.namespace_answer(
            call.name, call.path.virtual, call.vis
        )
        if fallback is None:
            raise no_mount(call.path.virtual)
        return await self._gated_namespace(
            call.name, call.path, fallback, call.report, call.caller
        )

    async def _can_project_metadata(
        self, call: Call, mount: MountEntry
    ) -> bool:
        """Limit reduced metadata to unobserved walks without a reusable index."""
        if (
            mount.index.ttl != 0
            or not mount.vfs.supports_metadata_projection
            or mount.revisions
            or mount.read.policy is ReadPolicy.FRESH
            or call.fresh
            or "index" in call.kwargs
            or call.path.pattern is not None
            or call.caller.explaining is not None
            or call.path.virtual != call.typed.virtual
        ):
            return False
        policies = self._namespace.registry.policies
        session_id = acting_session_id(call.caller)
        return not await policies.wants_for(
            "pre_vfs", session_id, coded_only=call.rule_gate is not None
        ) and not await policies.wants_for("post_vfs", session_id)

    async def _call(
        self,
        call: Call,
        mount: MountEntry,
        filler: CacheManager | None,
    ) -> Any:
        """Run the op on its mount and stamp what it moved.

        Args:
            call (Call): the admitted op.
            mount (MountEntry): the mount serving its path.
            filler (CacheManager | None): the manager a cold read fills.

        Returns:
            Any: the op's answer (each op has its own shape).
        """
        kwargs = call.kwargs
        # A listing cut at a walk's limit is filtered after the backend
        # answers, so under a hide it could come back short of the limit
        # and read as the whole folder: the walk then lists in full.
        if call.name in DIRECTORY_OPEN_OPS and hidden_under(
            call.vis, call.path.virtual
        ):
            kwargs.pop("limit", None)
        # Every path argument beside the path (a rename's destination, a
        # custom function's other paths) is addressed against the same
        # mount, so the backend sees a mount-relative path.
        prefix = mount.prefix.rstrip("/")
        for key, value in list(kwargs.items()):
            if isinstance(value, PathSpec):
                kwargs[key] = PathSpec(
                    virtual=value.virtual,
                    directory=value.virtual.rsplit("/", 1)[0] or "/",
                    vfs_path=mount_key(value.virtual, prefix),
                )
        result: Any
        # A fill keeps the token its backend records with the read; a
        # read outside a line (FUSE, ws.vfs) records into a scope of its
        # own for that.
        scope = RecordingScope(
            active=filler is not None and not recording_active(),
            clock=self._namespace.clock,
        )
        # A read past the file cache, a poll and a stat that checks a listing
        # want what the service holds now, past what its client keeps too.
        live = (
            call.direct
            or call.name == "follow"
            or (call.fresh and not call.reuse_probe)
        )
        direct = (
            bind_caller(
                current_caller().changed(
                    {"listing_read": ListingRead(direct=True)}
                )
            )
            if live
            else None
        )
        try:
            if call.name == "setattr":
                result = await self._attributes.apply_setattr(
                    mount, call.path, kwargs, call.vis
                )
            elif await self._streams(call, mount):
                return await self._open_stream(call, mount, filler)
            elif filler is not None:
                offset, size = call.window
                kept = await filler.fill(
                    call.path,
                    cast(
                        Callable[[], Awaitable[bytes]],
                        functools.partial(
                            mount.call,
                            call.name,
                            call.path.virtual,
                            **whole_read(kwargs),
                        ),
                    ),
                    keep=lambda: not call.renders_read(mount),
                    fresh=mount.read.policy is ReadPolicy.FRESH,
                    joined=functools.partial(joined, call),
                )
                result = (
                    kept
                    if (offset, size) == (0, None)
                    else slice_window(kept, offset, size)
                )
            elif call.name in SERIAL_WRITE_OPS:
                result = await self._writes.run(call, mount)
            elif (
                call.name == "read_tree"
                and kwargs.get("level")
                and mount.index.ttl <= 0
                and (
                    self._namespace.registry.descendant_mounts(
                        call.path.virtual
                    )
                    or await self._namespace.registry.policies.wants_for(
                        "post_vfs", acting_session_id(call.caller)
                    )
                )
            ):
                # A single backend cannot see nested mounts or judge
                # each child's stat through the session's policies.
                result = None
            elif (
                call.name == "before_full_walk"
                and not call.directory
                and not await is_directory(mount, call.path)
            ):
                result = None
            elif call.name == "before_full_walk" and not mount.vfs.supports(
                call.name
            ):
                await self._full_walk.files(mount, call)
                result = None
            else:
                if call.name == "before_full_walk":
                    kwargs["files"] = await self._full_walk.files(mount, call)
                if call.fresh:
                    kwargs["index"] = ListingCheckStore(hints=mount.index)
                if line_names(call):
                    await self._reconciler.reconcile_read(
                        mount, call.path.virtual
                    )
                if call.remaining_depth > 1:
                    advice = await self._admission.admit_directory_depth(
                        call, mount
                    )
                    if advice is not None:
                        kwargs = {**kwargs, "_read_depth": advice}
                if (
                    "metadata_fields" in kwargs
                    and call.name in ("stat", "readdir")
                    and mount.vfs.supports_metadata_projection
                ):
                    raise TypeError(
                        f"{call.name}() got an unexpected keyword argument "
                        "'metadata_fields'"
                    )
                project = (
                    call.metadata_fields != MetadataFields.ALL
                    and await self._can_project_metadata(call, mount)
                )
                if project:
                    call.projected = True
                    # A partial row must never seed a full-stat probe or index.
                    kwargs = {
                        **kwargs,
                        "index": ListingCheckStore(),
                        WALK_METADATA_FIELDS: call.metadata_fields,
                    }
                probed = probe_answer(call, mount)
                result = (
                    probed
                    if probed is not None
                    else await mount.call(
                        call.name,
                        call.path
                        if call.name == "readdir"
                        else call.path.virtual,
                        **kwargs,
                    )
                )
                if call.fresh:
                    await self._reconciler.on_fresh_stat(
                        mount, call.path.virtual, result
                    )
                if call.name == "stat":
                    result = await self._merge.stat_row(
                        call, mount, await sized(mount, call.path, result)
                    )
                elif call.name == "read_tree" and isinstance(result, dict):
                    result = await sized_tree(mount, call.path, result)
        except (FileNotFoundError, NotADirectoryError):
            result = (
                await self._merge.stat_row(call, mount, None)
                if call.name == "stat"
                else self._merge.namespace_answer(
                    call.name, call.path.virtual, call.vis
                )
            )
            if result is None:
                if call.fresh:
                    await self._reconciler.on_fresh_stat(
                        mount, call.path.virtual, None
                    )
                else:
                    await self._reconciler.on_enoent(
                        mount, call.name, call.path.virtual
                    )
                raise
            _memory_answered(call.report)
        except OSError as exc:
            if call.name != "rmdir" or exc.errno not in (
                errno.ENOTEMPTY,
                errno.EEXIST,
            ):
                raise
            await rmdir_remnants(
                self._namespace,
                self._settler,
                mount,
                call.path,
                exc,
                call.rule_gate,
                call.caller,
            )
            result = None
            if call.report is not None:
                call.report.served(None, None)
        else:
            # The op ran, whatever invalidation, the post gate, or an
            # output cap do next: stamped here so a failure in any of
            # them cannot erase a transfer the backend already made.
            _served(call.report, result)
        finally:
            if direct is not None:
                reset_caller(direct)
            scope.close()
        return result

    async def _fresh_call(self, call: Call, mount: MountEntry) -> Any:
        """Run a fresh stat under its path's writer hold.

        No local write to the path lands between the backend's answer and
        its reconcile. The wait for the hold is bounded by the stat's own
        timeout, since a write the clock gave up on may still hold the
        path; once admitted, the backend call keeps its own timeout and
        the reconcile runs to its end under the hold, so a deadline never
        stops it between dropping a version and keeping it.

        Args:
            call (Call): the admitted fresh stat.
            mount (MountEntry): the mount serving its path.
        """
        async with self._writes.hold(mount, call.path.virtual):
            return await self._call(
                call, mount, self._cached.filler(call, mount)
            )

    async def _streams(self, call: Call, mount: MountEntry) -> bool:
        """Whether a read is answered as it is pulled.

        A whole read of stored bytes streams as the VFS's ``read``
        answers it, a stream as it is pulled and bytes as one chunk. A
        window, a rendering, a VFS with no ``read`` of its own and a
        post_vfs policy that may read the result each get the whole bytes
        instead, which are a stream of one chunk, including reads made
        inside commands and runtimes.

        Args:
            call (Call): the admitted read.
            mount (MountEntry): the mount serving its path.
        """
        if not (
            call.stream
            and call.window == (0, None)
            and mount.vfs.supports("read")
            and not call.renders_read(mount)
        ):
            return False
        # A live pipe answers what its writer has sent, and a bounded
        # reader leaves the rest for the next: collecting it whole would
        # wait for the writer to close. Its bytes come from the line's own
        # writer, whose reads met the gates already.
        if mount.holds_live_pipe(call.path.virtual):
            return True
        return not (
            await self._namespace.registry.policies.wants_for(
                "post_vfs", acting_session_id(call.caller)
            )
        )

    async def _open_stream(
        self,
        call: Call,
        mount: MountEntry,
        filler: CacheManager | None,
    ) -> AsyncIterator[bytes]:
        """Open a streamed read, its first chunk pulled before it returns.

        A cold read fills the cache as it is pulled; one of a file another
        cold stream is reading joins it, answered from memory with that
        stream's records. A live pipe's read is neither pulled nor cached:
        it answers as a ``PipeStream``.

        Args:
            call (Call): the admitted read.
            mount (MountEntry): the mount serving its path.
            filler (CacheManager | None): the manager a cold read fills.
        """

        def opener() -> tuple[AsyncIterator[bytes], list[OpRecord]]:
            with command_records() as records:
                source = mount.read_stream(
                    call.path.virtual,
                    consume_all=call.consume_all
                    and (filler is None or call.check_remaining is None),
                    check_remaining=call.check_remaining
                    if filler is None
                    else None,
                )
                return source, records

        if filler is not None and mount.live_pipe(call.path.virtual) is None:
            stream, call.read_records, joined = filler.fill_stream(
                call.path,
                opener,
                keep=lambda: not call.renders_read(mount),
                fresh=mount.read.policy is ReadPolicy.FRESH,
            )
            primed = await _primed(
                stream, call.report, source=VFSName.RAM if joined else None
            )
            if joined:
                _memory_answered(call.report)
            return primed
        stream, call.read_records = opener()
        pipe = mount.live_pipe(call.path.virtual)
        if pipe is not None:
            live = PipeStream(
                await _primed(stream, call.report, pull=False), call.path, pipe
            )
            pipe.readers.add(live)
            return live
        return await _primed(stream, call.report)

    async def keep_versions(
        self,
        records: list[OpRecord],
        cache_facts: Callable[[str], CacheFacts],
        nested: bool = False,
    ) -> None:
        """Keep the version each path last had on a line that ended.

        Args:
            records (list[OpRecord]): the line's records.
            cache_facts (Callable[[str], CacheFacts]): the facts of the
                mounts the line started with.
            nested (bool): a nested line's, which keeps only the
                versions of paths still lost.
        """
        await cache_io.keep_versions(
            self._cache, records, cache_facts, active_lost(), nested
        )

    def capture_cache_facts(self) -> Callable[[str], CacheFacts]:
        """Bind the end of a line to the mounts it started with.

        The mount table is pinned at the line's start, so a version kept
        when it ends is judged by the mount that produced it rather than
        whatever holds the prefix by then.
        """
        mounts = {
            m.prefix: m for m in self._namespace.registry.visible_mounts()
        }

        def facts(path: str) -> CacheFacts:
            prefix = owner_prefix(mounts, path)
            original = mounts.get(prefix) if prefix is not None else None
            mount = self._namespace.try_mount_for(path)
            return facts_of(mount if original is mount else None)

        return facts

    async def _date_made(
        self,
        caller: Caller,
        mount: MountEntry,
        made: list[PathSpec],
        failed: bool,
    ) -> None:
        """Time the directories a ``mkdir -p`` made above its path, as
        the path itself is timed.

        After a failure only those that now exist are: a chain is made
        outermost first, so the first one missing ends it.

        Args:
            caller (Caller): who made them.
            mount (MountEntry): the mount they are on.
            made (list[PathSpec]): what :func:`made_above` found
                missing, outermost first.
            failed (bool): whether the create raised.
        """
        for spec in made:
            if failed:
                try:
                    await walk_stat(self.dispatch, caller, spec, fresh=True)
                except OSError as exc:
                    logger.debug(
                        "mkdir -p stopped at %s: %s", spec.virtual, exc
                    )
                    return
            await self._settler.changed(
                mount, spec, FileChangeKind.CREATE, observed=system_now()
            )
