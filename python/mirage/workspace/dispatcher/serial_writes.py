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

import functools
import logging
from contextlib import AbstractAsyncContextManager, AsyncExitStack
from typing import Any

from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.lock import KeyHold, KeyLock
from mirage.context import bind_caller, current_caller, reset_caller
from mirage.errors.fs import exdev
from mirage.observe.context import (
    RecordingScope,
    adopt,
    command_records,
    fresh_recorder,
    recording_active,
)
from mirage.observe.record import OpRecord
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key, under_path
from mirage.workspace.dispatcher.admission import Admission
from mirage.workspace.dispatcher.call import Call
from mirage.workspace.dispatcher.settle import WriteSettler, facts_of
from mirage.workspace.dispatcher.stream import _LentPayload, _served
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace

logger = logging.getLogger(__name__)


def store_key(mount: MountEntry, virtual: str) -> str:
    """The name a write of ``virtual`` holds: its store and its path there,
    so two mounts of one store wait on each other.

    Args:
        mount (MountEntry): the mount serving the path.
        virtual (str): the virtual path.
    """
    return f"{id(mount.vfs)}:{mount_key(virtual, mount.prefix.rstrip('/'))}"


class SerialWrites:
    """The dispatcher's writes, one at a time for each name of a store.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        cache (FileCacheMixin): the workspace's file cache.
        settler (WriteSettler): settles what a write changes beside its
            store.
        admission (Admission): refuses a rename that takes an entry out
            from under a rule, asked under the names' hold.
    """

    def __init__(
        self,
        namespace: Namespace,
        cache: FileCacheMixin,
        settler: WriteSettler,
        admission: Admission,
    ) -> None:
        self._namespace = namespace
        self._cache = cache
        self._settler = settler
        self._admission = admission
        self._locks = KeyLock()

    def hold(
        self, mount: MountEntry, virtual: str
    ) -> AbstractAsyncContextManager[KeyHold]:
        """Hold one name of a store for the body of the ``async with``.

        Args:
            mount (MountEntry): the mount serving the path.
            virtual (str): the virtual path.
        """
        return self._locks.with_lock(store_key(mount, virtual))

    def held(self, mount: MountEntry, virtual: str) -> bool:
        """Whether a write holds or awaits a name of a store.

        Args:
            mount (MountEntry): the mount serving the path.
            virtual (str): the virtual path.
        """
        return self._locks.held(store_key(mount, virtual))

    def held_around(self, mount: MountEntry, virtual: str) -> bool:
        """Whether a write holds or awaits a name of a store, or one above
        or below it.

        Args:
            mount (MountEntry): the mount serving the path.
            virtual (str): the virtual path.
        """
        store, _, name = store_key(mount, virtual).partition(":")
        path = f"/{name}"

        def overlaps(key: str) -> bool:
            owner, _, other = key.partition(":")
            return owner == store and (
                under_path(path, f"/{other}") or under_path(f"/{other}", path)
            )

        return self._locks.any_held(overlaps)

    async def run(self, call: Call, mount: MountEntry) -> Any:
        """Run a write with its names held, one writer at a time per name.

        Held per VFS object and mount-relative name, so writes to one name
        of one backend run one at a time; a rename holds both of its names,
        taken in one order so two renames between the same pair cannot
        deadlock. What the write
        changes beside the store (caches, the node table's links and
        attributes) changes under the same hold: a chain of renames
        finishing out of order would move one name's attributes onto
        another. A streamed write drops what the read cache keeps of its
        file and notes the file changed as it starts, not only once it
        ends, so nothing read before it is served while its bytes land.
        A pwrite that fails stamps the caller's report with the
        bytes its store's own pwrites landed, from their records: what a
        store that pwrites lands window by window, and nothing for one
        that rewrites the file.

        Args:
            call (Call): the admitted write.
            mount (MountEntry): the mount serving its path.
        """
        kwargs = call.kwargs
        names = {call.path.virtual}
        if isinstance(kwargs.get("dst"), PathSpec):
            names.add(kwargs["dst"].virtual)
            if any(mount.live_pipe(name) is not None for name in names):
                # A copy meeting a live pipe holds no name: the pipe's other
                # end may need it (`cp f >(cat > f)`).
                names = set()
        keys = {store_key(mount, name) for name in names}
        joins = self._joins_batch(call, mount, keys)
        async with AsyncExitStack() as held:
            holds = (
                []
                if call.names_held
                else [
                    await held.enter_async_context(self._locks.with_lock(key))
                    for key in sorted(keys)
                ]
            )
            await self._admission.refuse_escapes(call, mount)
            before = await self._settler.cached_before(call, mount)
            payload = (
                _LentPayload(
                    kwargs["data"],
                    holds,
                    self._cache.drain_budget
                    if facts_of(mount).cacheable
                    else 0,
                )
                if call.name in ("write", "append", "pwrite")
                and not isinstance(kwargs.get("data"), bytes)
                else None
            )
            if payload is not None:
                self._namespace.registry.changes.note(call.path.virtual)
                await self._settler.invalidate_stream(mount, call.path)
                kwargs = {**kwargs, "data": payload.chunks()}
            scope = RecordingScope(
                active=not recording_active(),
                clock=self._namespace.clock,
            )
            try:
                with command_records() as mine:
                    if joins and call.seat is not None:
                        adopt(
                            await call.seat.join(
                                mount.prefix,
                                functools.partial(self._flush_batch, mount),
                                call.path.virtual,
                                kwargs["data"],
                            )
                        )
                        result = None
                    else:
                        result = await mount.call(
                            call.name, call.path.virtual, **kwargs
                        )
            except BaseException:
                if call.name == "pwrite" and call.report is not None:
                    call.report.bytes = sum(
                        rec.bytes
                        for rec in mine
                        if rec.op == "pwrite" and rec.path == call.path.virtual
                    )
                await self._settler.evict_failed_write(
                    mount, call.name, call.path, kwargs
                )
                raise
            finally:
                scope.close()
                if payload is not None:
                    await self._settler.invalidate_stream(mount, call.path)
            _served(
                call.report,
                result,
                None if payload is None else payload.moved,
            )
            await self._settler.settle_write(
                mount, call.name, call.path, kwargs, call.vis, created=result
            )
            await self._settler.keep_written(
                call,
                mount,
                mine,
                before if payload is None or payload.moved else None,
                call.kwargs.get("data")
                if payload is None
                else payload.whole(),
            )
        return result

    async def copy_across(
        self, call: Call, mount: MountEntry, other: MountEntry
    ) -> None:
        """Copy a file onto another mount, store to store.

        Admission judged the source as a read and the destination as a
        create under its own mount's mode, as for a copy within one
        mount. The destination's store copies from the source's where it
        can (one bucket to another under one set of credentials);
        otherwise it answers EXDEV, as a copy between two mounts always
        did, and the caller moves the bytes itself. The destination's
        name is held, and its caches settled, on its own mount.

        Args:
            call (Call): the admitted copy.
            mount (MountEntry): the mount serving its source.
            other (MountEntry): the mount serving its destination.
        """
        dst = call.dst
        if dst is None:
            raise exdev(call.path)
        await mount.ensure_ready()
        await other.ensure_ready()
        if not await other.can_copy_from(mount, call.path.virtual):
            raise exdev(call.path)
        async with self.hold(other, dst.virtual):
            try:
                await other.copy_from(mount, call.path.virtual, dst.virtual)
            except BaseException:
                await self._settler.evict_failed_write(
                    other, "copy", call.path, {"dst": dst}
                )
                raise
            await self._settler.settle_write(
                other,
                "copy",
                call.path,
                {"dst": dst},
                call.vis,
                created=None,
            )

    def _joins_batch(
        self, call: Call, mount: MountEntry, keys: set[str]
    ) -> bool:
        """Whether a write joins the batch its caller makes, or leaves it
        to land on its own.

        It joins when its bytes are whole, its mount writes a batch
        (``MountEntry.batches_write``) and can hold its name, and no other
        write holds that name:
        a write that would wait for a name leaves first, so a batch never
        waits on a write that waits on the batch. A staged unit's landing
        holds every name of its batch itself, so its writes wait on none.

        Args:
            call (Call): the write about to run.
            mount (MountEntry): the mount it runs on.
            keys (set[str]): the names it holds while it runs.
        """
        seat = call.seat
        if seat is None or not seat.open:
            return False
        if (
            isinstance(call.kwargs.get("data"), bytes)
            and mount.batches_write()
            and mount.spells(call.path.virtual)
            and (
                call.names_held
                or not any(self._locks.held(key) for key in keys)
            )
        ):
            return True
        seat.leave()
        return False

    async def _flush_batch(
        self, mount: MountEntry, files: list[tuple[str, bytes]]
    ) -> dict[str, list[OpRecord]]:
        """Write the files a batch collected on ``mount`` in one request,
        and answer what it recorded for each path.

        The request records into a recorder of its own, as it runs on
        behalf of every write in the batch; each write takes its own
        records back where it runs.

        Args:
            mount (MountEntry): the mount the files are on.
            files (list[tuple[str, bytes]]): each file's virtual path and
                whole content.
        """
        own = fresh_recorder(clock=self._namespace.clock)
        token = bind_caller(
            current_caller().changed({"recorder": own, "command_sink": None})
        )
        try:
            await mount.batch_write(files)
        finally:
            reset_caller(token)
        recorded: dict[str, list[OpRecord]] = {}
        for rec in own.sink:
            recorded.setdefault(rec.path, []).append(rec)
        return recorded

    async def hold_names(
        self, names: AsyncExitStack, paths: list[tuple[str, MountEntry]]
    ) -> None:
        """Take the name of every file a landing writes, in one order, so
        two landings never each wait on a name the other holds.

        Args:
            names (AsyncExitStack): holds the names until it closes.
            paths (list[tuple[str, MountEntry]]): each virtual path with
                its mount.
        """
        for key in sorted({store_key(mount, path) for path, mount in paths}):
            await names.enter_async_context(self._locks.with_lock(key))
