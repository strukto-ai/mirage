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

from collections.abc import Awaitable, Callable

from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.manager import CacheManager
from mirage.context import current_caller
from mirage.io.stream import ensure_stream
from mirage.io.types import ByteSource
from mirage.observe.constants import RETRACT_FINGERPRINT_OPS
from mirage.observe.context import finish_record, start_op
from mirage.policy.boundary import Boundary
from mirage.types import FileStat, PathSpec, VfsCall
from mirage.utils.ranges import slice_window
from mirage.vfs.call import declared
from mirage.workspace.dispatcher.admission import Admission
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.call import Call
from mirage.workspace.dispatcher.constants import CALLS, DISPATCH_READ_OPS
from mirage.workspace.dispatcher.observed_reads import (
    observe_reads,
    observe_stream,
)
from mirage.workspace.dispatcher.path_walk import PathWalk
from mirage.workspace.dispatcher.stream import _memory_answered
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.write_policy import keeps_versions
from mirage.workspace.reconcile import Reconciler


def _retracted(virtual: str) -> bool:
    """Whether the running line's newest word on ``virtual`` is that a
    change it made took the path's version (a copy, a move, a removal).

    Bytes cached before that change are not served: a later step of the
    same op can still be running, and the path is evicted only once the
    op ends. A read or write since stamps a newer record.

    Args:
        virtual (str): the path read.
    """
    recorder = current_caller().recorder
    if recorder is None:
        return False
    rec = recorder.index.newest_version(virtual)
    return rec is not None and rec.op in RETRACT_FINGERPRINT_OPS


class CachedReads:
    """What the file cache answers in place of a backend, and the bytes a
    read leaves there.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        cache (FileCacheMixin): the workspace's file cache.
        reconciler (Reconciler): drops what a backend no longer vouches for.
        walker (PathWalk): walks a call's names.
        admission (Admission): what a call passes before its backend.
    """

    def __init__(
        self,
        namespace: Namespace,
        cache: FileCacheMixin,
        reconciler: Reconciler,
        walker: PathWalk,
        admission: Admission,
    ) -> None:
        self._namespace = namespace
        self._cache = cache
        self._reconciler = reconciler
        self._walker = walker
        self._admission = admission

    async def holds(self, call: Call, mount: MountEntry | None) -> bool:
        """Whether the file cache holds a copy of the call's path.

        Asked of the store without fetching the bytes or checking the
        copy against the backend: a read of a held file is checked as it
        is served.

        Args:
            call (Call): the followed op.
            mount (MountEntry | None): the mount serving its path.
        """
        manager = mount.cache_manager if mount is not None else None
        return manager is not None and await manager.is_cached(call.path)

    async def judge_held(
        self,
        call: Call,
        held: bytes | FileStat,
        *,
        current: Callable[[PathSpec], bool] | None = None,
        prepare: Callable[
            [bytes | FileStat], Awaitable[bytes | FileStat | None]
        ]
        | None = None,
    ) -> bytes | FileStat | None:
        """Judge bytes or a row its caller already holds, as a cache hit.

        A runtime descriptor and a kernel mount's handle keep what they
        fetched; each later read or stat of it meets the hides, the rules
        and the file policies in force now, through the boundary a fetch
        and the file cache answer through, and nothing is fetched. The
        bytes were recorded when they were fetched, so this is not.

        Args:
            call (Call): the walked read or stat.
            held (bytes | FileStat): what the caller would answer with.
            current (Callable[[PathSpec], bool] | None): recheck a search
                hit's freshness across awaits.
            prepare (Callable | None): apply cache precedence or overlay
                metadata to an internally held answer after admission.
        """
        self._walker.follow(call)
        if current is not None and not current(call.path):
            return None
        mount = self._namespace.try_mount_for(call.path.virtual)
        mark = (
            declared(type(mount.vfs), call.name) if mount is not None else None
        ) or CALLS[call.name]
        if mount is None:
            boundary = boundary_for(self._namespace, None, call.caller)
            await boundary.admit(mark, call.path, False)
        else:
            boundary = await self._admission.admit(call, mount, mark)
        answer = held if prepare is None else await prepare(held)
        if answer is None or (current is not None and not current(call.path)):
            return None
        _memory_answered(
            call.report, len(answer) if isinstance(answer, bytes) else 0
        )
        return await boundary.complete(mark, call.path, call.write, answer)

    async def serve(
        self,
        call: Call,
        mount: MountEntry,
        boundary: Boundary,
        mark: VfsCall,
    ) -> ByteSource | None:
        """Answer a read from the file cache, or None to read the backend.

        The file cache holds what commands read, keyed on the path alone:
        the stored bytes, which are the rendering for a VFS with no
        ``read`` of its own. A read through a filetype renderer (whoever
        registered it) asks for a different value under the same key, so
        it is neither served from that cache nor kept in it, and neither
        is a direct read (``direct=True``), which asks for what the
        backend holds now: a follow's poll for bytes the cached copy
        cannot have yet. The cache holds the whole object, so a ranged
        read is answered by slicing it, never by handing back the whole
        file: the window is what the caller asked for instead of the
        file, and git reads pack indexes this way. slice_window is the
        same helper the ranged read op falls back to, so warm and cold
        agree. A window pinned to a version is answered only by a copy
        of that version. What the command read ahead answers before the
        cached copy, which a host may have dropped or another command
        replaced since.

        Args:
            call (Call): the admitted op.
            mount (MountEntry): the mount serving its path.
            boundary (Boundary): the boundary the op completes through.
            mark (VfsCall): what the mount's VFS declares for the call.
        """
        if (
            call.direct
            or not mount.caches_reads
            or call.name not in DISPATCH_READ_OPS
        ):
            return None
        held = await self._held(call, mount)
        if (
            held is None
            or call.renders_read(mount)
            or mount.retiring
            or self._namespace.try_mount_for(call.path.virtual) is not mount
        ):
            return None
        offset, size = call.window
        cached, token = held
        served = slice_window(cached, offset, size)
        # Nothing crossed the network, and neither a gate nor a hard cap
        # leaves the caller able to tell: without the stamp a refused
        # warm read is recorded against the backend and counted as
        # traffic that never happened.
        _memory_answered(call.report, len(served))
        result = await boundary.complete(mark, call.path, call.write, served)
        if keeps_versions(mount.write) and mount.cache_manager is not None:
            call.read_records = [
                finish_record(
                    "read",
                    call.path.virtual,
                    "ram",
                    len(served),
                    start_op(),
                    fingerprint=token,
                )
            ]
            if call.stream:
                observed = observe_stream(call, mount, ensure_stream(result))
                await anext(observed)
                return observed
            observe_reads(call, mount, delivered=bool(result))
        return result

    async def _held(
        self, call: Call, mount: MountEntry
    ) -> tuple[bytes, str | None] | None:
        """The bytes that may answer a read, with their token: what the
        command read ahead, else the cached copy; None to read the backend.

        Args:
            call (Call): the admitted op.
            mount (MountEntry): the mount serving its path.
        """
        path = call.path.virtual
        manager = mount.cache_manager
        ahead = None if manager is None else manager.take_ahead(call.path)
        pinned = call.kwargs.get("version")
        if (
            ahead is not None
            and pinned in (None, ahead[1])
            and not _retracted(path)
            and await self._reconciler.may_serve_ahead(mount, path, ahead[1])
        ):
            return ahead
        cached = await self._cache.get_versioned(path)
        if (
            cached is None
            or pinned not in (None, cached[1])
            or _retracted(path)
            or not await self._reconciler.may_serve_cached(mount, path)
        ):
            return None
        return cached

    def filler(self, call: Call, mount: MountEntry) -> CacheManager | None:
        """The cache manager a cold read fills, or None to keep nothing.

        A cold read keeps the whole file it fetched for the next reader,
        through the mount's own manager, the one a command's read fills:
        a write racing the fetch retires its generation, so the bytes it
        read are not kept. Without native ranges, eager reads share one
        whole fetch. A bounded stream leaves the window on the mount so
        it can close a source as soon as those bytes arrive. A raw read
        uses the store's range support even when the file has a renderer.
        A renderer can register while the mount opens, so the fill checks
        again before keeping any bytes.

        Args:
            call (Call): the admitted op.
            mount (MountEntry): the mount serving its path.
        """
        offset, size = call.window
        if (
            mount.caches_reads
            and not call.direct
            and call.name in DISPATCH_READ_OPS
            and size != 0
            and (size is None or not call.stream)
            and ((offset, size) == (0, None) or not mount.vfs.reads_ranges)
            and not call.renders_read(mount)
        ):
            return mount.cache_manager
        return None
