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
import logging
import posixpath
import uuid
from contextlib import AsyncExitStack
from typing import Any

from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index.ram import ListingCheckStore
from mirage.cache.staged.constants import KEPT_TTL
from mirage.cache.staged.stage import Stage
from mirage.cache.staged.types import (
    LandedFile,
    LandingMemory,
    StagedFile,
    StagedLanding,
)
from mirage.cache.staged.utils import (
    held_stat,
    kept_key,
    rewritten,
    rewritten_size,
)
from mirage.cache.types import Measured, OwnRead
from mirage.cache.write_batch import WriteBatch
from mirage.context import Caller, bind_caller, reset_caller
from mirage.core.generic.rewrite import expect_offset
from mirage.errors.fs import edquot, eisdir, enoent, enotdir, stale_write
from mirage.io.stream import ensure_stream
from mirage.io.types import materialize
from mirage.observe.context import mark_lost
from mirage.policy.boundary import Boundary
from mirage.runtime.types import DispatchFn
from mirage.types import FileChangeKind, FileStat, FileType, PathSpec, VfsCall
from mirage.utils.dates import now_iso
from mirage.utils.ranges import slice_window
from mirage.workspace.dispatcher.call import Call, walk_stat
from mirage.workspace.dispatcher.constants import (
    DISPATCH_READ_OPS,
    HELD_DECLINED_OPS,
    HELD_WRITE_OPS,
)
from mirage.workspace.dispatcher.landing import (
    UNHELD,
    await_all,
    collected,
    cut_short,
    landing_location,
)
from mirage.workspace.dispatcher.merge import NamespaceMerge
from mirage.workspace.dispatcher.serial_writes import SerialWrites
from mirage.workspace.dispatcher.stream import _memory_answered
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace

logger = logging.getLogger(__name__)


class HeldWrites:
    """The writes a staged unit holds, from the call that makes one until
    the unit lands them together.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        cache (FileCacheMixin): the workspace's file cache, which keeps the
            bytes a landing cut off is finished from.
        writes (SerialWrites): runs each write as it lands.
        merge (NamespaceMerge): lays the namespace over a held file's stat.
        dispatch (DispatchFn): the dispatcher, which stats what a write
            would replace and the folder it goes in.
    """

    def __init__(
        self,
        namespace: Namespace,
        cache: FileCacheMixin,
        writes: SerialWrites,
        merge: NamespaceMerge,
        dispatch: DispatchFn,
    ) -> None:
        self._namespace = namespace
        self._cache = cache
        self._writes = writes
        self._merge = merge
        self._dispatch = dispatch
        self._landings: LandingMemory | None = None

    def set_landings(self, memory: LandingMemory | None) -> None:
        """Where landings under way are recorded, so a restart after a
        crash finishes the ones it cut off.

        Args:
            memory (LandingMemory | None): the workspace's record; None
                records none.
        """
        self._landings = memory

    async def serve(
        self,
        call: Call,
        mount: MountEntry,
        stage: Stage,
        boundary: Boundary,
        mark: VfsCall,
    ) -> Any:
        """Serve an admitted call on a staged mount from its unit's stage
        where the stage answers it, ``UNHELD`` where the store does.

        A write of a file's bytes is held (``_hold``). Any other change
        lands at once, but only once the held files it touches have
        landed, so it finds them as the unit left them. A read of a held
        file is the bytes the unit holds, and a read the store answers in
        a way of its own gives way to anything held under its path, so
        its caller reads plainly. A listing or a stat goes on to the store
        and takes in what the unit holds after (``seen_held``).

        Args:
            call (Call): the admitted call.
            mount (MountEntry): the staged mount serving it.
            stage (Stage): the unit's stage.
            boundary (Boundary): the admission to complete.
            mark (VfsCall): the op's declaration.
        """
        if call.name in HELD_WRITE_OPS:
            return await self._hold(call, mount, stage, boundary, mark)
        if call.write:
            await self._land_touched(
                stage,
                call.caller,
                [call.path, call.dst, call.kwargs.get("dst")],
            )
            return UNHELD
        if not stage.under(call.path.virtual):
            return UNHELD
        held = stage.held(call.path.virtual)
        if call.name in DISPATCH_READ_OPS and held is not None:
            offset, size = call.window
            served = (
                b""
                if size == 0
                else slice_window(
                    await self._held_bytes(held, mount), offset, size
                )
            )
            _memory_answered(call.report, len(served))
            result = await boundary.complete(
                mark, call.path, call.write, served
            )
            return ensure_stream(result) if call.stream else result
        if call.name == "stat" and held is not None:
            stored = await self._stored_stat(mount, call.path)
            size = len(held.data)
            if held.appended and stored is not None:
                size += stored.size or 0
            return await boundary.complete(
                mark,
                call.path,
                call.write,
                await self._merge.stat_row(
                    call, mount, held_stat(call.path, size, stored, now_iso())
                ),
            )
        if call.name in HELD_DECLINED_OPS:
            _memory_answered(call.report)
            return None
        return UNHELD

    async def _land_touched(
        self, stage: Stage, caller: Caller, touched: list[Any]
    ) -> None:
        """Land the held files a change at once touches, each held for it
        (``Stage.writing``) from the moment it is chosen until it is given
        up: a write of one waits and builds on what the landing left, and
        two changes that touch one file land it once.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller.
            touched (list[Any]): the change's paths; anything not a
                PathSpec is skipped.
        """
        virtuals = sorted(
            {
                held.path.virtual
                for path in touched
                if isinstance(path, PathSpec)
                for held in stage.under(path.virtual)
            }
        )
        if not virtuals:
            return
        async with AsyncExitStack() as holds:
            for virtual in virtuals:
                await holds.enter_async_context(stage.writing(virtual))
            files = [
                held
                for virtual in virtuals
                if (held := stage.held(virtual)) is not None
            ]
            if files:
                await self.write_out(stage, caller, files)

    async def _hold(
        self,
        call: Call,
        mount: MountEntry,
        stage: Stage,
        boundary: Boundary,
        mark: VfsCall,
    ) -> Any:
        """Hold a write of a file's bytes in its unit's stage.

        The file is checked as the write would be: a folder there, no
        folder to make it in, or a name the mount cannot hold refuses it
        now. An append to a file the
        unit has not otherwise written holds only what it adds, so it
        lands as an append; any other write holds the whole content, made
        from what the unit holds or the store has, with the version the
        session had seen of it. A copy holds its source's bytes at its
        destination, and a create of a file that is there changes
        nothing. One write of a file is held at a time, so two at once
        each build on what the other left; a streamed write is read
        before it waits its turn, so a stream that writes the same file
        does not wait on itself. A resize past the room left is refused
        before its bytes are made.

        Args:
            call (Call): the admitted write.
            mount (MountEntry): the staged mount serving it.
            stage (Stage): the unit's stage.
            boundary (Boundary): the admission to complete.
            mark (VfsCall): the op's declaration.
        """
        name, kwargs = call.name, call.kwargs
        if call.seat is not None:
            # A held write joins no batch: the unit lands it with the rest.
            call.seat.leave()
        path = call.path
        data = kwargs.get("data", b"")
        if name == "copy":
            source = stage.held(path.virtual)
            copied = (
                await self._stored_bytes(mount, path)
                if source is None
                else await self._held_bytes(source, mount)
            )
            if copied is None:
                raise enoent(path)
            dst = call.dst if call.dst is not None else kwargs["dst"]
            name, path, data = "write", dst, copied
        if not isinstance(data, bytes):
            data = await collected(data, stage.limit, path)
        async with stage.writing(path.virtual):
            await self._hold_one(call, mount, stage, name, path, data)
        receipt = call.caller.held_as
        if receipt is not None:
            receipt.append(path.virtual)
        if not stage.open:
            # The unit ended while the stream was read: a write it makes
            # late lands at once.
            await self._land_touched(stage, call.caller, [path])
        _memory_answered(call.report)
        return await boundary.complete(mark, call.path, call.write, None)

    async def _hold_one(
        self,
        call: Call,
        mount: MountEntry,
        stage: Stage,
        name: str,
        path: PathSpec,
        data: bytes,
    ) -> None:
        """Hold one write of ``path`` in the unit's stage, its file held
        for the write (``Stage.writing``).

        Args:
            call (Call): the admitted write.
            mount (MountEntry): the staged mount serving it.
            stage (Stage): the unit's stage.
            name (str): the write: ``write``, ``append``, ``pwrite``,
                ``truncate`` or ``create``.
            path (PathSpec): the file it writes.
            data (bytes): the bytes it writes, read whole.
        """
        held = stage.held(path.virtual)
        row = None if held is not None else await self._holdable(call, path)
        if name == "create" and (held is not None or row is not None):
            return
        kwargs = call.kwargs
        at = 0
        if name in ("pwrite", "truncate"):
            at = expect_offset(
                int(kwargs.get("offset" if name == "pwrite" else "length", 0)),
                path,
            )
        if name == "append" and (held is None or held.appended):
            stage.hold(
                path,
                mount.prefix,
                (b"" if held is None else held.data) + data,
                None,
                call.vis,
                appended=True,
                mount_id=mount.mount_id,
            )
            return
        if name != "write":
            if (
                name == "truncate"
                and held is None
                and row is None
                and kwargs.get("no_create")
            ):
                raise enoent(path)
            if held is not None and held.appended:
                row = await self._stored_stat(mount, path)
            known = (0 if held is None else len(held.data)) + (
                0 if row is None else row.size or 0
            )
            stage.ensure_room(path, rewritten_size(name, known, len(data), at))
            current = await self._rewrite_base(
                held, row, mount, path, name, at, stage.limit
            )
            stage.ensure_room(
                path, rewritten_size(name, len(current), len(data), at)
            )
            data = rewritten(name, current, data, at)
        stage.hold(
            path,
            mount.prefix,
            data,
            await self._read_base(mount, path),
            call.vis,
            mount_id=mount.mount_id,
        )

    async def _rewrite_base(
        self,
        held: StagedFile | None,
        row: FileStat | None,
        mount: MountEntry,
        path: PathSpec,
        name: str,
        at: int,
        limit: int,
    ) -> bytes:
        """What a held pwrite or truncate of ``path`` rewrites, asked of
        the store no further than it can use: a truncate's first ``at``
        bytes, and for a pwrite one byte past the room, EDQUOT when the
        file runs past it. A store that reads a window natively fetches
        no more, so a file it answers no size for is never read whole.

        Args:
            held (StagedFile | None): what the unit holds of it.
            row (FileStat | None): the store's row, None for no file.
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
            name (str): ``pwrite`` or ``truncate``.
            at (int): the pwrite's offset or the truncate's length.
            limit (int): the workspace's ``staged_limit``.
        """
        if held is not None and not held.appended:
            return held.data
        if held is None and row is None:
            return b""
        cap = at if name == "truncate" else limit
        try:
            data = await mount.call(
                "read", path.virtual, filetype=None, offset=0, size=cap + 1
            )
        except FileNotFoundError:
            data = b""
        stored = await materialize(data)
        if len(stored) > cap and name != "truncate":
            raise edquot(path)
        return stored[:cap] + (b"" if held is None else held.data)

    async def _holdable(self, call: Call, path: PathSpec) -> FileStat | None:
        """What the store holds at a path a unit is about to hold a file
        at, None for nothing: refused as its write would be, EISDIR for a
        folder there and ENOENT or ENOTDIR for no folder to make it in.

        Args:
            call (Call): the write, whose caller stats.
            path (PathSpec): the file it writes.
        """
        try:
            row = await walk_stat(self._dispatch, call.caller, path)
        except FileNotFoundError:
            row = None
        if row is not None:
            if row.type is FileType.DIRECTORY:
                raise eisdir(path)
            return row
        folder = posixpath.dirname(path.virtual.rstrip("/")) or "/"
        try:
            above = await walk_stat(
                self._dispatch, call.caller, PathSpec.from_str_path(folder)
            )
        except FileNotFoundError:
            raise enoent(path) from None
        if above.type is not FileType.DIRECTORY:
            raise enotdir(path)
        return None

    async def _read_base(
        self, mount: MountEntry, path: PathSpec
    ) -> Measured | None:
        """The version the session has seen of a file a unit holds, which
        its landing is checked against.

        Args:
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
        """
        manager = mount.cache_manager
        return None if manager is None else await manager.read_version(path)

    async def _stored_stat(
        self, mount: MountEntry, path: PathSpec
    ) -> FileStat | None:
        """The store's own row for a file a unit holds, past the stage,
        None for no file there.

        Args:
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
        """
        try:
            row = await mount.call("stat", path.virtual)
        except FileNotFoundError:
            return None
        return row if isinstance(row, FileStat) else None

    async def _stored_bytes(
        self, mount: MountEntry, path: PathSpec
    ) -> bytes | None:
        """What the store holds at ``path`` now, None for no file: the
        bytes a held write changes.

        Args:
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
        """
        try:
            data = await mount.call("read", path.virtual, filetype=None)
        except FileNotFoundError:
            return None
        return await materialize(data)

    async def _held_bytes(self, held: StagedFile, mount: MountEntry) -> bytes:
        """The whole content of a file a unit holds, as the unit reads it:
        what the store has, then what the unit appended, for a file it
        only appended to.

        Args:
            held (StagedFile): the held file.
            mount (MountEntry): the staged mount.
        """
        if not held.appended:
            return held.data
        stored = await self._stored_bytes(mount, held.path)
        return (stored or b"") + held.data

    async def write_out(
        self,
        stage: Stage,
        caller: Caller,
        files: list[StagedFile] | None = None,
    ) -> None:
        """Land what a unit holds: every file of its stage, or ``files``.

        Each file's name is held for the whole landing. The files are
        checked first against the versions their writes were based on,
        and a file that moved since refuses them all with STALE_WRITE,
        before any lands. A file lands once: under its name, only a file
        the stage still holds is written, and it is given up before the
        name is. Then each mount takes its files at once: the
        whole ones together, in one request where its store writes a
        batch, and the appended ones as appends. A landing that takes more
        than one request is recorded while it runs (``_commit``), so a
        restart after a crash can finish it. The stage gives the files up
        whatever happens, so a unit that cannot land leaves nothing held.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller, whose session and records
                the landing runs under.
            files (list[StagedFile] | None): the files to land, None for
                all of them.

        Raises:
            StaleWriteError: a file changed since the session read it.
        """
        landing = stage.files() if files is None else files
        if not landing:
            return
        caller = caller.changed({"stage": None})
        token = bind_caller(caller)
        try:
            mounts: dict[str, MountEntry] = {}
            for held in landing:
                mount = self._namespace.try_mount_for(held.path.virtual)
                if (
                    mount is None
                    or mount.prefix != held.prefix
                    or (held.mount_id and held.mount_id != mount.mount_id)
                ):
                    raise enoent(held.path)
                mounts[held.prefix] = mount
            async with AsyncExitStack() as names:
                await self._writes.hold_names(
                    names,
                    [(h.path.virtual, mounts[h.prefix]) for h in landing],
                )
                chosen = [
                    h for h in landing if stage.held(h.path.virtual) is h
                ]
                try:
                    if chosen:
                        await self._land_chosen(stage, caller, chosen, mounts)
                finally:
                    stage.release(chosen)
        finally:
            reset_caller(token)
            stage.release(landing)

    async def _land_chosen(
        self,
        stage: Stage,
        caller: Caller,
        chosen: list[StagedFile],
        mounts: dict[str, MountEntry],
    ) -> None:
        """Check, record and write the files a landing still holds, under
        their names.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller, its stage unbound.
            chosen (list[StagedFile]): the files to land.
            mounts (dict[str, MountEntry]): their mounts, by prefix.
        """
        await self._unchanged(chosen, mounts)
        recorded = await self._commit(chosen, mounts)
        try:
            await await_all(
                self._land(
                    mount,
                    [h for h in chosen if h.prefix == prefix],
                    caller,
                    stage,
                )
                for prefix, mount in mounts.items()
                if any(h.prefix == prefix for h in chosen)
            )
        finally:
            if recorded is not None:
                await self._uncommit(recorded)

    async def _commit(
        self, files: list[StagedFile], mounts: dict[str, MountEntry]
    ) -> StagedLanding | None:
        """Record a landing that passed its check, when a crash could cut
        it off with some files written: it takes more than one request,
        and the workspace's record outlives the process. Each file is
        recorded with the version the store holds of it now, and where
        the cache outlives the process too, its bytes are kept there, so
        a restart writes the files the store still holds as they were. A
        record that cannot be written, or a version only the record needs
        that cannot be read, leaves the landing to go on without one, as
        it would on a store that keeps no record.

        Args:
            files (list[StagedFile]): the files about to land.
            mounts (dict[str, MountEntry]): their mounts, by prefix.

        Returns:
            StagedLanding | None: the landing recorded; None when none
            is.
        """
        memory = self._landings
        if memory is None or not memory.keeps_landings:
            return None
        if not cut_short(files, mounts):
            return None
        unit = uuid.uuid4().hex
        recorded = StagedLanding(unit, ())
        try:
            befores = [held.base for held in files]
            unread = [at for at, base in enumerate(befores) if base is None]
            nows = await asyncio.gather(
                *(
                    self._version_now(mounts[files[at].prefix], files[at].path)
                    for at in unread
                )
            )
            for at, now in zip(unread, nows, strict=True):
                befores[at] = now
            keeps = self._cache.outlives_process
            landed = tuple(
                LandedFile(
                    held.path.virtual,
                    held.prefix,
                    before,
                    held.appended,
                    landing_location(mounts[held.prefix]),
                    kept_key(unit, at)
                    if keeps and before is not None
                    else None,
                )
                for at, (held, before) in enumerate(
                    zip(files, befores, strict=True)
                )
            )
            recorded = StagedLanding(unit, landed)
            await asyncio.gather(
                *(
                    self._cache.set(file.kept, held.data, ttl=KEPT_TTL)
                    for file, held in zip(landed, files, strict=True)
                    if file.kept is not None
                )
            )
            await memory.begin_landing(recorded)
        except Exception as exc:
            logger.warning(
                "staged files land without a record a restart could "
                "finish: %s",
                exc,
            )
            await self._drop_kept(recorded)
            return None
        return recorded

    async def _uncommit(self, landing: StagedLanding) -> None:
        """Forget a landing once its writes are done or failed, with the
        bytes it kept. A record its store fails to forget stays harmless:
        a restart writes only the files the store still holds as they
        were before the landing.

        Args:
            landing (StagedLanding): the landing recorded.
        """
        if self._landings is not None:
            try:
                await self._landings.end_landing(landing.unit)
            except Exception as exc:
                logger.debug(
                    "landing %s stays recorded: %s", landing.unit, exc
                )
        await self._drop_kept(landing)

    async def _drop_kept(self, landing: StagedLanding) -> None:
        """Drop the bytes a landing kept in the cache; ones the cache fails
        to drop expire on their own.

        Args:
            landing (StagedLanding): the landing.
        """
        try:
            await asyncio.gather(
                *(
                    self._cache.remove(file.kept)
                    for file in landing.files
                    if file.kept is not None
                )
            )
        except Exception as exc:
            logger.debug(
                "landing %s keeps its bytes until they expire: %s",
                landing.unit,
                exc,
            )

    async def finish_landing(
        self, landing: StagedLanding, caller: Caller
    ) -> list[str]:
        """Finish a landing a crash cut off. A file the store still holds
        as it was when the landing began is written from the bytes the
        cache kept, on that version, so a write that comes between is
        refused by the store; one that moved since was written by the
        landing, or by someone after it, and stays as it is.

        Args:
            landing (StagedLanding): the landing the record kept.
            caller (Caller): the caller the writes run under.

        Returns:
            list[str]: the files it could neither write nor find written:
            their bytes were not kept, their version cannot be read, or
            their prefix no longer mounts the store they were bound for.
        """
        caller = caller.changed({"stage": None})
        token = bind_caller(caller)
        unfinished: list[str] = []
        try:
            placed: list[tuple[LandedFile, MountEntry]] = []
            for file in landing.files:
                mount = self._namespace.try_mount_for(file.path)
                if (
                    mount is None
                    or mount.prefix != file.prefix
                    or not file.location
                    or landing_location(mount) != file.location
                ):
                    unfinished.append(file.path)
                else:
                    placed.append((file, mount))
            async with AsyncExitStack() as names:
                await self._writes.hold_names(
                    names, [(file.path, mount) for file, mount in placed]
                )
                nows = await asyncio.gather(
                    *(
                        self._version_now(
                            mount, PathSpec.from_str_path(file.path)
                        )
                        for file, mount in placed
                    )
                )
                redo: dict[str, list[StagedFile]] = {}
                for (file, mount), now in zip(placed, nows, strict=True):
                    if file.before is not None and now is None:
                        unfinished.append(file.path)
                        continue
                    if file.before is not None and now != file.before:
                        continue
                    data = (
                        await self._cache.get(file.kept)
                        if file.kept is not None and file.before is not None
                        else None
                    )
                    if data is None:
                        unfinished.append(file.path)
                        continue
                    redo.setdefault(file.prefix, []).append(
                        StagedFile(
                            PathSpec.from_str_path(file.path),
                            file.prefix,
                            data,
                            file.before,
                            appended=file.appended,
                            mount_id=mount.mount_id,
                        )
                    )
                mounts = {mount.prefix: mount for _, mount in placed}
                await await_all(
                    self._land(mounts[prefix], held, caller)
                    for prefix, held in redo.items()
                )
        finally:
            reset_caller(token)
        await self._drop_kept(landing)
        return unfinished

    async def _unchanged(
        self, files: list[StagedFile], mounts: dict[str, MountEntry]
    ) -> None:
        """Refuse a unit's landing when a file it holds changed since the
        session read it, as a conditional write is refused: where it saw
        no file, one must still not be there, and where it saw a version,
        the store must still have that one. A file never read, or only
        appended to, is checked against nothing. Each file that moved
        loses its cached copy and keeps the version the unit's writes were
        based on, so a retry without a read is refused again and a read
        takes the store's newer one.

        Args:
            files (list[StagedFile]): the files about to land.
            mounts (dict[str, MountEntry]): their mounts, by prefix.

        Raises:
            StaleWriteError: naming the first file that moved.
        """
        checked = [held for held in files if held.base is not None]
        nows = await asyncio.gather(
            *(
                self._version_now(mounts[held.prefix], held.path)
                for held in checked
            )
        )
        moved = [
            held
            for held, now in zip(checked, nows, strict=True)
            if now != held.base
        ]
        for held in moved:
            await self._drop_moved(mounts[held.prefix], held)
        if moved:
            raise stale_write(moved[0].path)

    async def _drop_moved(self, mount: MountEntry, held: StagedFile) -> None:
        """Drop the cached copy of a file a landing found moved, keeping
        the version the unit's writes were based on, as a refused
        conditional write keeps the one it lost on.

        Args:
            mount (MountEntry): the file's mount.
            held (StagedFile): the file that moved.
        """
        base = held.base
        mark_lost(held.path, base if isinstance(base, str) else None)
        manager = mount.cache_manager
        if manager is None or base is None:
            return
        await manager.invalidate(held.path, FileChangeKind.UPDATE)
        await manager.keep_version(held.path, base)

    async def _version_now(
        self, mount: MountEntry, path: PathSpec
    ) -> Measured | None:
        """The version the store has of a file now, past the mount's
        index: ABSENT for no file, None for one whose store keeps none.

        Args:
            mount (MountEntry): the file's mount.
            path (PathSpec): the file.
        """
        try:
            row = await mount.call(
                "stat",
                path.virtual,
                index=ListingCheckStore(hints=mount.index),
            )
        except FileNotFoundError:
            return OwnRead.ABSENT
        return row.fingerprint or None if isinstance(row, FileStat) else None

    async def _land(
        self,
        mount: MountEntry,
        files: list[StagedFile],
        caller: Caller,
        stage: Stage | None = None,
    ) -> None:
        """Write a unit's files to their mount, as one batch where the
        store writes one, each as the dispatcher's own write would land
        it: its caches, node and records settled under the name the
        landing holds.

        Args:
            mount (MountEntry): the mount the files land on.
            files (list[StagedFile]): its files.
            caller (Caller): the unit's caller.
            stage (Stage | None): the unit's stage, which notes each file
                written; None for a restart's replay.
        """
        whole = [held for held in files if not held.appended]
        batch = WriteBatch(len(whole)) if len(whole) > 1 else None
        caller = caller.changed(
            {
                "landing_versions": {
                    held.path.virtual: held.base for held in whole
                }
            }
        )

        async def one(held: StagedFile) -> None:
            call = Call(
                name="append" if held.appended else "write",
                path=held.path,
                typed=held.path,
                dst=None,
                kwargs={"data": held.data},
                vis=held.vis,
                caller=caller,
                rule_gate=None,
                report=None,
                no_follow=False,
                write=True,
                seat=(
                    None if batch is None or held.appended else batch.seat()
                ),
                names_held=True,
            )
            try:
                await self._writes.run(call, mount)
                self._namespace.registry.changes.note(held.path.virtual)
                if stage is not None:
                    stage.note_landed(held)
            finally:
                if call.seat is not None:
                    call.seat.leave()

        token = bind_caller(caller)
        try:
            await await_all(one(held) for held in files)
        finally:
            reset_caller(token)
