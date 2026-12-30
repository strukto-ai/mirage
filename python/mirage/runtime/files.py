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
import dataclasses
import logging
from collections.abc import Awaitable, Callable, Coroutine, Iterator
from dataclasses import dataclass
from functools import partial
from typing import Any, TypeVar, cast

from mirage.bridge.sync import collecting, run_async_from_sync, soon
from mirage.commands.builtin.utils.links import (
    link_location,
    link_view,
    mount_view,
)
from mirage.commands.types import Context
from mirage.concurrency.limiter import ConcurrencyLimiter
from mirage.context.session_context import (
    Caller,
    awaits_as,
    calls_as,
    current_caller,
    in_landing,
    run_landing,
)
from mirage.core.generic.rewrite import append_through_spool
from mirage.errors.fs import (
    ebadf,
    einval,
    eloop,
    exdev,
    is_aborting,
    numbered,
)
from mirage.errors.types import OperationNotSupportedError
from mirage.io import IOResult, OpReport
from mirage.io.types import ByteSource
from mirage.mount.core import MountCore
from mirage.runtime.binding import CallerResolver, WorkspaceBinding
from mirage.runtime.constants import ABSENT_PATH, LISTING_ENTRY_CONCURRENCY
from mirage.runtime.handles.constants import READ_CHUNK
from mirage.runtime.handles.mode import OpenMode
from mirage.runtime.resolver import MountResolver
from mirage.runtime.types import DispatchFn, VFSEntry, VFSStat
from mirage.types import FileStat, PathSpec
from mirage.utils.constants import DIR_MODE, DIR_SIZE
from mirage.utils.errors import CycleError
from mirage.utils.path import norm, resolve_path
from mirage.utils.remnants import entry_name
from mirage.utils.stat_view import (
    atime_ns,
    block_count,
    content_size,
    device_rdev,
    is_dir,
    is_link,
    mtime_ns,
    posix_mode,
)
from mirage.view.types import LinkResolve
from mirage.workspace.files import Files
from mirage.workspace.planner.types import ReadTree
from mirage.workspace.planner.walk import dispatched_read_tree

logger = logging.getLogger(__name__)

T = TypeVar("T")


def _listed(raw: str, links: set[str]) -> VFSEntry:
    """One listing row before any stat: its slash mark and its link mark.

    The link mark is compared by final segment: backends disagree on
    entry shape (bare names, trailing-slash names, full paths) and the
    name is the part they agree on, the normalization merge_readdir uses.

    Args:
        raw (str): the entry as the listing spelled it.
        links (set[str]): the link names the namespace owes the directory.
    """
    linked = entry_name(raw) in links
    return VFSEntry(path=raw, size=0, is_dir=raw.endswith("/"), is_link=linked)


def _entry(path: str, st: VFSStat, link: bool) -> VFSEntry:
    """One listing row classified by its stat.

    Args:
        path (str): the entry's path, as the listing spelled it.
        st (VFSStat): the entry's row.
        link (bool): the namespace holds a link at the entry.
    """
    return VFSEntry(
        path=path,
        size=st.size,
        is_dir=st.is_dir,
        is_link=link,
        mode=st.mode,
        mtime_ns=st.mtime_ns or 0,
        rdev=st.rdev,
        atime_ns=st.atime_ns,
        uid=st.uid,
        gid=st.gid,
    )


def stat_row(fs: FileStat) -> VFSStat:
    """Translate one mirage stat row into the struct a guest surface reads.

    Args:
        fs (FileStat): the row the dispatcher answered with.
    """
    return VFSStat(
        size=content_size(fs),
        is_dir=is_dir(fs),
        mode=posix_mode(fs),
        mtime_ns=mtime_ns(fs),
        is_link=is_link(fs),
        rdev=device_rdev(fs),
        atime_ns=atime_ns(fs),
        uid=fs.uid if isinstance(fs.uid, int) else None,
        gid=fs.gid if isinstance(fs.gid, int) else None,
        nlink=fs.nlink,
        blocks=block_count(fs),
        source=fs,
    )


@dataclass(slots=True)
class Descriptor:
    """One file a guest holds open: the run's core handle on it, the
    position its reads and writes move, and what its open asked for.

    Nothing the guest reads or writes stays here: the core holds it
    (``RuntimeFiles.open``), so every entry point judges, lands and keeps
    an open file one way. A stream and a descriptor over one open share
    this, and with it the position, as POSIX shares an open file
    description. It is held by a guest that cannot await, so each call
    waits for the loop (``RuntimeFiles.wait``).

    Args:
        files (RuntimeFiles): the adapter whose core the handle is on.
        fh (int): the core's handle.
        mode (OpenMode): what the open asked for.
        opened (str): the path it was opened at, the name a file object
            reports.
        directory (bool): it names a directory, which it may not read.
        pos (int): the read/write position.
        inode (str): where the links on ``opened`` led as it opened, which
            names its inode however the file is renamed or the link
            changed since; "" names it by ``opened``.
    """

    files: "RuntimeFiles"
    fh: int
    mode: OpenMode
    opened: str
    directory: bool = False
    pos: int = 0
    inode: str = ""

    @property
    def path(self) -> str:
        """The path its file has now; a rename moves it."""
        return self.files.path_of(self.fh)

    @property
    def size(self) -> int:
        """The file's length as the handle holds it, its writes counted."""
        return self.files.wait(self.files.fstat(self.fh)).size

    def pread(self, offset: int, size: int) -> bytes:
        """Read at an explicit offset without moving the position.

        Args:
            offset (int): byte offset to read from.
            size (int): byte budget.
        """
        if size <= 0:
            return b""
        return self.files.wait(self.files.pread(self.fh, offset, size))

    def read(self, size: int | None = None) -> bytes:
        """Read from the position, advancing it by what was read.

        Args:
            size (int | None): byte budget; None or negative reads to the
                end, a chunk at a time.
        """
        if size is not None and size >= 0:
            chunk = self.pread(self.pos, size)
            self.pos += len(chunk)
            return chunk
        out = bytearray()
        while chunk := self.pread(self.pos, READ_CHUNK):
            out += chunk
            self.pos += len(chunk)
        return bytes(out)

    def pwrite(self, offset: int, data: bytes) -> None:
        """Write at an explicit offset without moving the position; an
        appending handle writes at its end.

        Args:
            offset (int): byte offset to write at.
            data (bytes): the payload.
        """
        if data:
            self.files.wait(self.files.pwrite(self.fh, offset, data))

    def write(self, data: bytes) -> None:
        """Write at the position, advancing it; an appending handle first
        moves the position to its end, as O_APPEND does.

        Args:
            data (bytes): the payload.
        """
        # The end first, as O_APPEND moves to it: a write that fails to
        # find it leaves nothing written.
        if self.mode.append and data:
            self.pos = self.size
        self.pwrite(self.pos, data)
        self.pos += len(data)

    def seek(self, offset: int, whence: int) -> int | None:
        """Move the position, POSIX whence numbering.

        Args:
            offset (int): displacement from the whence base.
            whence (int): 0 from the start, 1 from the position, 2 from
                the end.

        Returns:
            int | None: the new position, or None when the whence is
            unknown or the target would be negative (the position is
            then untouched).
        """
        if whence == 2:
            base: int | None = self.size
        else:
            base = {0: 0, 1: self.pos}.get(whence)
        if base is None or base + offset < 0:
            return None
        self.pos = base + offset
        return self.pos

    def truncate(self, size: int) -> None:
        """Set the file's length: a shrink drops bytes, growth reads zeros.

        Args:
            size (int): the new length.
        """
        self.files.wait(self.files.ftruncate(self.fh, size))

    def land(self) -> None:
        """Land what it wrote, as fsync(2) does."""
        self.files.wait(self.files.fsync(self.fh))

    def close(self) -> None:
        """Land what it wrote and let the core's handle go."""
        self.files.wait(self.files.close(self.fh))


class RuntimeFiles:
    """The mount-facing op vocabulary a sandboxed runtime encodes into.

    One instruction set (read/write/append/stat/readdir/create/truncate/
    unlink/mkdir/rmdir/rename/symlink/readlink/setattr), one routing
    table, one place that knows an append may have to become a
    whole-file write. The last three reach the name plane rather than a
    backend, which is what lets a guest create a link or chmod a file on
    a mount whose store has neither. Encoders hold one
    of these; they never inherit it, because a monty encoder must
    inherit the engine's own AbstractOS and a wasm encoder is a table of
    preview1 host functions.

    Each op is a coroutine on the workspace loop, as the TypeScript
    twin's is. A guest that can await calls it there (monty answers its
    host calls with coroutines). One that cannot (a wasm host function,
    the host interpreter's patched ``os``) calls from a thread of its
    own and blocks on ``wait`` until the op is done; that hop carries
    no contextvars, so a guest's file adapter is built from a binding
    (``of``), whose dispatch replays the launch context (the session,
    the op recorder) around each op. A ``with ws:`` block calls from
    the only thread there is, so ``wait`` drives the block's idle loop
    in the caller's own context, a session bound inside the block
    included. Either way the op runs as a shell command's would, and an
    OSError leaves numbered as a syscall's (``numbered``).

    A file the guest opens is a handle on the run's ``MountCore``
    (``open``, ``pread``, ``pwrite``, ``fstat``, ``ftruncate``,
    ``fsync``, ``close``), the open-file layer every entry point shares:
    it holds what the guest read, keeps what it wrote until a close or a
    sync, lands it in the order the writes were made, and keeps a file
    whose name went for the handles open on it. The guest's own table
    keeps only the descriptor number, its position and its flags. A
    removal, a rename, a truncate and a change of times by path go
    through the core too, so the files open on that path follow them.

    Args:
        dispatch (DispatchFn): the workspace dispatch coroutine function.
        loop (asyncio.AbstractEventLoop | None): the loop dispatch
            belongs to; None runs each call on a throwaway loop.
        resolver (MountResolver | None): the workspace mount routing
            table; None means routing questions answer None.
        resolve (LinkResolve | None): where the namespace's links lead a
            path; None while the workspace keeps no links.
        files (Files | None): the files the open-file core runs over,
            through ``dispatch``; None opens nothing.
        caller (Caller | None): who the core's ops run as; None keeps
            the context each op is made in.
        owner (asyncio.Task[Any] | None): the run's task, which stops a
            core op once it is cancelled; None stops none.
        live (list[asyncio.Task[Any]] | None): the owners of the guest
            calls on the core now, which its every dispatch checks; a
            call with none (a run's end landing what it wrote) passes,
            however the run ended.
        read_tree (ReadTree | None): a subtree, or one level of it, in
            one read where the mount serving it answers one, as a walk
            through the dispatcher asks (``dispatched_read_tree``); None
            lists and stats entry by entry.
    """

    def __init__(
        self,
        dispatch: DispatchFn,
        loop: asyncio.AbstractEventLoop | None,
        resolver: MountResolver | None = None,
        resolve: LinkResolve | None = None,
        files: Files | None = None,
        caller: Caller | None = None,
        owner: asyncio.Task[Any] | None = None,
        live: list[asyncio.Task[Any]] | None = None,
        read_tree: ReadTree | None = None,
    ) -> None:
        self._dispatch = dispatch
        self._loop = loop
        self._resolver = resolver
        self._resolve = resolve
        self._core = None if files is None else MountCore(files)
        self._caller = caller
        self._owner = owner
        self._live = [] if live is None else live
        self._read_tree = read_tree
        self._no_append: set[str] = set()
        # The mount each open handle's file was on as it opened, which
        # names its device while it stays open, as an open file's does.
        self._opened_on: dict[int, str | None] = {}
        self._pending: set[asyncio.Task[Any]] = set()
        self._aborted = False
        self._limiter = ConcurrencyLimiter(LISTING_ENTRY_CONCURRENCY)

    @classmethod
    def of(
        cls, ctx: Context, binding: WorkspaceBinding | None
    ) -> "RuntimeFiles | None":
        """The file adapter every engine builds for one run.

        Over the run's files (``ctx.vfs``, whose calls are the program's
        own), the binding's routing table and the namespace's links, each
        made as the run's caller, which ``Runtime.execute`` bound, for a
        guest that calls back from a thread of its own.

        Args:
            ctx (Context): the run's context.
            binding (WorkspaceBinding | None): the runtime's binding;
                None outside a workspace, which has no adapter.
        """
        if binding is None or ctx.vfs is None:
            return None
        caller = current_caller()
        links = link_view(ctx.vfs)
        owner = asyncio.current_task()
        live: list[asyncio.Task[Any]] = []
        dispatch = awaits_as(caller, ctx.vfs.dispatch)

        async def guarded(
            name: str,
            path: PathSpec,
            /,
            *,
            report: OpReport | None = None,
            **kwargs: Any,
        ) -> tuple[Any, IOResult]:
            if owner is not None and owner.cancelling():
                raise asyncio.CancelledError()
            result = await dispatch(name, path, report=report, **kwargs)
            if owner is not None and owner.cancelling():
                raise asyncio.CancelledError()
            return result

        async def held(
            name: str,
            path: PathSpec,
            /,
            *,
            report: OpReport | None = None,
            **kwargs: Any,
        ) -> tuple[Any, IOResult]:
            # A cancelled guest call sends nothing more, whichever op of
            # the core's was under way; a landing goes however it ended.
            guests = () if in_landing() else live
            for task in guests:
                if task.cancelling():
                    raise asyncio.CancelledError()
            result = await dispatch(name, path, report=report, **kwargs)
            for task in guests:
                if task.cancelling():
                    raise asyncio.CancelledError()
            return result

        return cls(
            guarded,
            asyncio.get_running_loop(),
            CallerResolver(binding.resolver, caller),
            None if links is None else calls_as(caller, links.resolve),
            ctx.vfs._over(held),
            caller,
            owner,
            live,
            dispatched_read_tree(
                guarded,
                mount_view(ctx.vfs),
                None if links is None else partial(link_location, links),
                True,
            ),
        )

    def walked(self, path: str, *, follow: bool = True) -> str:
        """The path an op on ``path`` lands on once the namespace's links
        are followed: the final name too when ``follow``, else only the
        directories above it, since a rename or a removal acts on the
        name itself. One file reads as one path whichever spelling
        reached it, which is how a removal finds the files open on it.

        Args:
            path (str): guest-absolute path, its dots resolved.
            follow (bool): follow a link at the final name too.
        """
        if self._resolve is None:
            return path
        try:
            if follow:
                return resolve_path(self._resolve(path), "/")
            head, _, name = path.rpartition("/")
            above = resolve_path(self._resolve(head or "/"), "/")
        except CycleError:
            raise eloop(path) from None
        return above.rstrip("/") + "/" + name

    async def _call(self, name: str, path: str, /, **kwargs: Any) -> Any:
        async with self._limiter.acquire():
            result, _ = await self._dispatch(
                name, PathSpec.from_str_path(path, cwd="/"), **kwargs
            )
        return result

    async def _tracked(self, pending: Coroutine[Any, Any, T]) -> T:
        if self._aborted:
            pending.close()
            raise asyncio.CancelledError()
        task = asyncio.current_task()
        assert task is not None
        self._pending.add(task)
        try:
            return await pending
        finally:
            self._pending.discard(task)

    async def abort(self) -> None:
        """Stop admitting guest calls and join outstanding host operations."""
        self._aborted = True
        pending = list(self._pending)
        for task in pending:
            task.cancel()
        results = await asyncio.gather(*pending, return_exceptions=True)
        for result in results:
            if isinstance(result, Exception):
                logger.debug(
                    "guest operation failed during abort", exc_info=result
                )

    async def _hop(
        self, pending: Coroutine[Any, Any, T], lands: bool = False
    ) -> T:
        """One call on the dispatcher or the core: an abort stops it and
        refuses the next, and its OSError leaves numbered as a
        syscall's.

        Args:
            pending (Coroutine[Any, Any, T]): the call.
            lands (bool): the call lands writes the guest already made.
                A landing is the run's end's own, so an abort neither
                refuses nor cancels it: the run waits for its guest,
                which waits for it.
        """
        try:
            return await (pending if lands else self._tracked(pending))
        except OSError as exc:
            renumbered = numbered(exc)
            if renumbered is exc:
                raise
            raise renumbered from exc

    def wait(self, pending: Coroutine[Any, Any, T]) -> T:
        """Block until an op of this adapter's is done on the loop: the
        one way in for a guest that cannot await, which calls from a
        thread of its own.

        Args:
            pending (Coroutine[Any, Any, T]): the op, not yet started.
        """
        try:
            return run_async_from_sync(pending, self._loop)
        except RuntimeError:
            # A refused call (a closed loop, a collection) never
            # started the op it was handed.
            pending.close()
            raise

    @property
    def held(self) -> bool:
        """Whether a call made now must not reach the loop: the garbage
        collector runs on this thread, and the calls drive a shared loop
        it may have interrupted. With no shared loop each call runs on a
        loop of its own, which nothing else is driving."""
        return self._loop is not None and collecting()

    def finish_soon(
        self,
        fh: int,
        late: list[tuple[int, bytes]],
        releases: bool,
        forget: Callable[[], None] | None,
    ) -> None:
        """Close a stream the garbage collector dropped (``held``) on the
        shared loop, without waiting: the loop writes ``late`` through
        handle ``fh`` before any call made after the hand-off, lands it,
        and gives an fd's number back and lets the handle go, as a close
        does, even when a write fails.

        Args:
            fh (int): the core's handle.
            late (list[tuple[int, bytes]]): the stream's last writes, at
                the offsets they were made at; read when the close runs,
                so writes the collection makes after this one count.
            releases (bool): the close lets the handle go; False for a
                stream over an fd it leaves open.
            forget (Callable[[], None] | None): the part of the close that
                reaches no loop (an fd's number given back), if any.
        """
        core, loop = self._core, self._loop
        assert core is not None and loop is not None

        async def finish(core: MountCore) -> None:
            path = self.path_of(fh)
            # Adjacent writes go as one, held on the handle before the
            # first wait, so a call made after the hand-off sees them.
            runs: list[tuple[int, bytearray]] = []
            for offset, data in late:
                if runs and runs[-1][0] + len(runs[-1][1]) == offset:
                    runs[-1][1].extend(data)
                else:
                    runs.append((offset, bytearray(data)))
            try:
                for offset, run in runs:
                    await core.write(path, bytes(run), offset, fh)
                if not releases:
                    await core.flush(path, fh)
            finally:
                if forget is not None:
                    forget()
                if releases:
                    try:
                        await core.release(fh)
                    finally:
                        self._opened_on.pop(fh, None)

        call = (
            finish if self._caller is None else awaits_as(self._caller, finish)
        )
        soon(loop, run_landing(call(core)))

    async def call(self, name: str, path: str, /, **kwargs: Any) -> Any:
        """Run one workspace function and return its result.

        Args:
            name (str): the function's name (read, write, stat, ...).
            path (str): guest-absolute virtual path.
        """
        return await self._hop(self._call(name, path, **kwargs))

    async def _on_core(
        self, op: Callable[[MountCore], Awaitable[T]], lands: bool = False
    ) -> T:
        """Run one op on the run's open-file core, as the run's caller.
        An op that only lands what the guest already wrote (``lands``)
        runs however the run ended, as the run's end would land it
        anyway (``run_landing``), so a cancelled guest call under way
        beside it stops only itself.

        Args:
            op (Callable[[MountCore], Awaitable[T]]): the op, given the
                core.
            lands (bool): the op lands writes the guest already made.

        Raises:
            OSError: EBADF when this adapter opens nothing.
        """
        core = self._core
        if core is None:
            raise ebadf("/")
        call = op if self._caller is None else awaits_as(self._caller, op)
        owner = None if lands else self._owner
        live = self._live

        async def run() -> T:
            if lands:
                return await run_landing(call(core))
            if owner is None:
                return await call(core)
            if owner.cancelling():
                raise asyncio.CancelledError()
            live.append(owner)
            try:
                out = await call(core)
                if owner.cancelling():
                    raise asyncio.CancelledError()
                return out
            finally:
                live.remove(owner)

        return await self._hop(run(), lands)

    def path_of(self, fh: int) -> str:
        """The path the core's handle ``fh`` is on now; EBADF for any
        other number.

        Args:
            fh (int): the core's handle.
        """
        held = None if self._core is None else self._core.handles.get(fh)
        if held is None:
            raise ebadf(str(fh))
        return held.path

    async def open(
        self, path: str, mode: OpenMode, perm: int | None = None
    ) -> int:
        """Open a file, the open's effect landing before any byte moves
        (``MountCore.open``), and answer the core's handle for it.

        Args:
            path (str): guest-absolute virtual path.
            mode (OpenMode): what the open asked for.
            perm (int | None): the mode bits a create gives the file;
                None takes the mount's default.
        """
        # The mount is asked of the file the open reached, once it is
        # done: a link retargeted or a mount added while it ran is what
        # the handle is on.
        fh = await self._on_core(lambda core: core.open(path, mode, perm))
        held = None if self._core is None else self._core.handles.get(fh)
        self._opened_on[fh] = self.mount_of(path if held is None else held.key)
        return fh

    async def pread(self, fh: int, offset: int, size: int) -> bytes:
        """Read through an open handle: what it holds, judged as a read
        of its path now, with what it wrote and has not landed laid over.

        Args:
            fh (int): the core's handle.
            offset (int): where the read starts.
            size (int): how many bytes, at most.
        """
        path = self.path_of(fh)
        return await self._on_core(
            lambda core: core.read(path, size, offset, fh)
        )

    async def pwrite(self, fh: int, offset: int, data: bytes) -> None:
        """Write through an open handle, which keeps the bytes until a
        close or a sync lands them; one that appends writes at its end.

        Args:
            fh (int): the core's handle.
            offset (int): where the write starts.
            data (bytes): the payload.
        """
        path = self.path_of(fh)
        await self._on_core(lambda core: core.write(path, data, offset, fh))

    async def fstat(self, fh: int) -> VFSStat:
        """The row an open handle stats by, the size it holds counted,
        its device the mount its file was on as it opened, which a
        rename, an unlink or a mount added since leaves as it was.

        Args:
            fh (int): the core's handle.
        """
        mount = self._opened_on.get(fh)
        row = stat_row(await self._on_core(lambda core: core.fstat(fh)))
        return dataclasses.replace(row, mount=mount)

    def unlinked(self, fh: int) -> bool:
        """Whether the name an open handle's file had went, so the file
        has no link left.

        Args:
            fh (int): the core's handle.
        """
        held = None if self._core is None else self._core.handles.get(fh)
        return held is not None and held.detached is not None

    async def ftruncate(self, fh: int, length: int) -> None:
        """Set the length of the file an open handle is on.

        Args:
            fh (int): the core's handle.
            length (int): the new length.
        """
        await self._on_core(lambda core: core.ftruncate(fh, length))

    async def fsync(self, fh: int) -> None:
        """Land what an open handle wrote, as fsync(2) does.

        Args:
            fh (int): the core's handle.
        """
        path = self.path_of(fh)
        await self._on_core(lambda core: core.flush(path, fh), lands=True)

    async def close(self, fh: int) -> None:
        """Land what an open handle wrote and let it go; a landing that
        fails still lets it go, and is raised.

        Args:
            fh (int): the core's handle.
        """
        try:
            await self._on_core(lambda core: core.release(fh), lands=True)
        finally:
            self._opened_on.pop(fh, None)

    async def discard(self, fh: int) -> None:
        """Let an open handle go without landing what it holds, after a
        landing of it failed and was raised, so the refused bytes never
        land later, as a failed fsync(2) leaves none for close(2).

        Args:
            fh (int): the core's handle.
        """
        try:
            await self._on_core(
                lambda core: core.release(fh, False), lands=True
            )
        finally:
            self._opened_on.pop(fh, None)

    def prefixes(self) -> list[str]:
        """The workspace mount prefixes, longest first, slash-normalized.

        A mount at `/` is reported like any other. It is not the core's
        business that one prefix happens to claim every path: a runtime
        that cannot serve `/` says so itself (pyodide refuses it,
        because Emscripten already owns that mountpoint) and a runtime
        with a build tree of its own keeps `/` out of its own claim
        table (`WasiFiles._prefixes`). Deciding it here instead made
        `mount_of` answer None for a workspace whose only mount was the
        root one, so the routing table disagreed with the world.
        """
        if self._resolver is None:
            return []
        out = [norm(prefix) for prefix in self._resolver.prefixes()]
        return sorted(out, key=len, reverse=True)

    def mount_of(self, path: str) -> str | None:
        """The mount prefix serving `path`, longest match first, or None.

        The resolver answers in the mount table's own spelling; this
        surface re-spells to its no-trailing-slash convention, the form
        `prefixes` reports.

        Args:
            path (str): guest-absolute virtual path.
        """
        if self._resolver is None:
            return None
        owner = self._resolver.owner_of(path)
        return None if owner is None else norm(owner)

    def serves(self, path: str) -> bool:
        """Whether the workspace answers for `path`.

        A guest's content calls gate on this: monty refuses a path the
        workspace does not serve, so it reads and writes only the view.
        A mount serves what is under it, and a namespace link serves
        what is reached through it wherever it lives, because the
        dispatcher follows a link outside every mount the same way.
        With no mounts wired there is no scoping, and every path routes
        here.

        Args:
            path (str): guest-absolute virtual path.
        """
        if not self.prefixes() or self.mount_of(path) is not None:
            return True
        if self._resolver is None:
            return False
        directory = "/"
        for name in path.strip("/").split("/"):
            if name in self._resolver.link_children(directory):
                return True
            directory = directory.rstrip("/") + "/" + name
        return False

    async def read(
        self,
        path: str,
        *,
        offset: int = 0,
        size: int | None = None,
        raw: bool = False,
        direct: bool = False,
    ) -> bytes:
        """A file's bytes, or the range of them a handle asked for.

        Args:
            path (str): absolute virtual path.
            offset (int): where the range starts.
            size (int | None): its length; None reads to the end.
            raw (bool): the stored bytes rather than a rendering, which
                is what an edit that is written back must start from.
            direct (bool): what the backend holds now, past the file
                cache, the dispatcher's ``direct`` read.
        """
        kwargs: dict[str, Any] = {"filetype": None} if raw else {}
        if offset or size is not None:
            kwargs.update(offset=offset, size=size)
        if direct:
            kwargs["direct"] = True
        data = await self.call("read", path, **kwargs)
        if isinstance(data, str):
            return data.encode()
        return bytes(data)

    async def write(self, path: str, data: bytes) -> None:
        await self.call("write", path, data=data)
        await self._restat(path)

    async def stat(self, path: str, *, nofollow: bool = False) -> VFSStat:
        """One path's metadata, projected for a guest encoder.

        The projection lives here rather than in each surface so both
        languages build one struct in one tier: preview1 reads the type
        bits out of ``mode`` and drops the rest, monty fills a
        ``StatResult``, Emscripten fills an ``FSAttr``.

        Args:
            path (str): guest-absolute virtual path.
            nofollow (bool): report a trailing symlink itself rather
                than its target (a guest's lstat). The row is then the
                node table's own, so it carries the target string's
                length as the size, the link's mtime, and whatever a
                ``chown -h`` wrote; the dispatcher consumes the flag
                and gates that read exactly as it gates ``readlink``.
        """
        if self._core is None:
            row = stat_row(await self.call("stat", path, nofollow=nofollow))
        else:
            # Through the core, so what the files open there wrote and
            # have not landed counts, as write(2) is seen at once.
            row = stat_row(
                await self._on_core(lambda core: core.stat(path, not nofollow))
            )
        # One file is one inode whichever spelling reached it, so a copy
        # through a link onto the file itself is told apart (samefile).
        # The mount serving it now names its device, so a guest asks
        # the mount table nothing of its own.
        name = self.walked(path, follow=not nofollow)
        return dataclasses.replace(row, name=name, mount=self.mount_of(name))

    async def stat_or_none(
        self, path: str, *, nofollow: bool = False
    ) -> VFSStat | None:
        """The path's row, or None when the mount says it is not there.

        Only a missing path answers None. Anything else
        raises, since a refusal is not an answer about the path.

        Args:
            path (str): guest-absolute virtual path.
            nofollow (bool): report a trailing symlink itself.
        """
        try:
            return await self.stat(path, nofollow=nofollow)
        except FileNotFoundError:
            return None

    async def view_stat(self, path: str) -> VFSStat | None:
        """`path`'s row as a runtime may see it, or None.

        Structure is open and content is not. A path in the view
        (``serves``) answers with its mount's own row; any path the
        workspace lists answers as a directory, so the root above nested
        mounts and the directories above a link are directories here as
        they are in a shell, while a withheld surface's files (history,
        the program view) stay unseen. A file's own row decides that,
        not its listing: the history mount lists its one file as empty
        so a traversal never descends into it.

        Args:
            path (str): guest-absolute virtual path.
        """
        row = await self.stat_or_none(path)
        if self.serves(path):
            if row is not None:
                return row
        elif row is not None and not row.is_dir:
            return None
        if await self.listing_or_none(path) is None:
            return None
        return VFSStat(
            size=DIR_SIZE,
            is_dir=True,
            mode=DIR_MODE,
            mount=self.mount_of(self.walked(path)),
        )

    async def listing_or_none(self, path: str) -> list[VFSEntry] | None:
        """The directory's unclassified rows, or None when it is not one.

        The question a guest asks of a path with no row of its own, a
        directory a mount only implies (the root above a nested mount),
        so nothing per entry is stat'd.

        Args:
            path (str): guest-absolute virtual path.
        """
        try:
            return await self.readdir(path, classify=False)
        except ABSENT_PATH:
            return None

    async def readdir(
        self, path: str, *, classify: bool = True
    ) -> list[VFSEntry]:
        """List a directory as resolved entries (the TS entry point's shape).

        A backend that slash-marks directories skips the stat; every
        other entry is classified by its own stat, which is RAM when
        the readdir filled the index and a backend request when the
        mount keeps none. The stats run together, at most
        ``LISTING_ENTRY_CONCURRENCY`` requests at once across everything
        this adapter serves.

        An entry whose stat fails, for any reason, rides unclassified:
        a size-0 non-directory with no mode and no mtime, the row that
        says "not known". One entry never fails the listing, the way a
        kernel readdir never stats at all. What went wrong is not lost:
        the guest's own stat or open of that entry asks the mount again
        and reports it. Only the listing itself failing fails the call.
        Any failure but a missing path (a dangling link, an entry gone
        since the listing) also warns on the host, since the row the
        guest sees is degraded.

        A row that did stat carries its mode and mtime too, since the
        struct is already in hand: a guest that seeds a whole tree from
        one listing (Emscripten does) then needs no second stat per
        file. The slash-marked and unclassified rows report None for
        both, which is the honest answer for a listing that never
        learned them.

        The link mark comes from the name plane, since no backend
        listing reports a link. One table read per listing, and it only
        ever marks a name the listing itself returned, so a link the
        session hides stays hidden: the dispatcher filtered it out of
        the entries above and an unmatched mark marks nothing. A marked
        row is the link's own, as a guest's lstat reads it, since the
        node table answers that stat and no backend is asked.

        Args:
            path (str): guest-absolute virtual path.
            classify (bool): stat each entry to learn its kind. A guest
                that only needs names (monty's listdir) passes False and
                every row comes back unclassified, one request for the
                listing and none per entry, as a POSIX readdir costs.
        """
        return await self._hop(self._list(path, classify))

    async def _list(self, path: str, classify: bool) -> list[VFSEntry]:
        listing = await self._call("readdir", path)
        # After the listing, not before: a directory that will not list
        # (ENOENT, or a link cycle the namespace refuses to resolve)
        # must fail as readdir, not as the mark read.
        links = (
            self._resolver.link_children(path)
            if self._resolver is not None
            else set()
        )
        rows = [_listed(raw, links) for raw in listing]
        if classify:
            # The mount's own listing with each child's row, where it
            # keeps one, classifies the whole directory in one call; a
            # link's row there is the link's own, so a link is still
            # stat'd for what it reaches.
            level = await self._level(path)
            for i, row in enumerate(rows):
                st = None if row.is_link else level.get(entry_name(row.path))
                if st is not None and not row.is_dir and not is_link(st):
                    rows[i] = _entry(row.path, stat_row(st), False)
            # A fixed set of workers, not a task per entry, so a wide
            # directory costs the cap's worth of tasks, never its width.
            pending = [
                (i, row)
                for i, row in enumerate(rows)
                if not row.is_dir and row.mode is None
            ]
            queue = iter(pending)
            workers = min(LISTING_ENTRY_CONCURRENCY, len(pending))
            await asyncio.gather(
                *(self._classify(path, rows, queue) for _ in range(workers))
            )
        return rows

    async def _classify(
        self,
        directory: str,
        rows: list[VFSEntry],
        queue: Iterator[tuple[int, VFSEntry]],
    ) -> None:
        for index, row in queue:
            rows[index] = await self._classified(directory, row)

    async def _classified(self, directory: str, row: VFSEntry) -> VFSEntry:
        try:
            st = stat_row(
                await self._call("stat", row.path, nofollow=row.is_link)
            )
        except ABSENT_PATH as exc:
            logger.debug(
                "runtime files: readdir %s: stat %s: %s",
                directory,
                row.path,
                exc,
            )
            return row
        except Exception as exc:
            logger.warning(
                "runtime files: readdir %s: stat %s: %s",
                directory,
                row.path,
                exc,
            )
            return row
        return _entry(row.path, st, row.is_link)

    async def _level(self, path: str) -> dict[str, FileStat]:
        """One directory's children, each with its row, from the mount's
        own listing; empty where the mount keeps none, and its entries
        are then stat'd one by one.

        Args:
            path (str): guest-absolute directory path.
        """
        try:
            found = await self._read(path, level=True)
        except Exception as exc:
            if is_aborting(exc):
                raise
            # A level read stops at a link, as a subtree read does; the
            # entries' own stats answer for the listing then.
            logger.debug("runtime files: no level read of %s: %s", path, exc)
            return {}
        return found or {}

    async def _read(
        self, path: str, /, **kwargs: Any
    ) -> dict[str, FileStat] | None:
        """One ``read_tree`` of ``path``; None where none answers.

        Args:
            path (str): guest-absolute directory path.
        """
        if self._read_tree is None:
            return None
        read_tree = self._read_tree

        async def read() -> dict[str, FileStat] | None:
            return await read_tree(
                PathSpec.from_str_path(path, cwd="/"), **kwargs
            )

        try:
            return await self._hop(read())
        except OperationNotSupportedError as exc:
            logger.debug("runtime files: no read_tree at %s: %s", path, exc)
            return None

    async def subtree(
        self, path: str, limit: int
    ) -> dict[str, list[VFSEntry]] | None:
        """Every directory under ``path``, ``path`` included, with the
        entries it lists, each classified by its row, in one read where
        the mount serving the subtree answers one (``read_tree``, the
        read ``find`` and ``du`` take); None where it answers none, a
        mount sits below, or the subtree holds more than ``limit``
        entries, and the walk then lists it directory by directory.

        Each directory's entries come in name order, as a walk lists
        them. A link is the link's own row and lists nothing, since a
        subtree read stops at one.

        Args:
            path (str): guest-absolute directory path.
            limit (int): the most entries the walk can still use.
        """
        found = await self._read(path, limit=limit)
        if found is None:
            return None
        base = path.rstrip("/")
        root = base or "/"
        held: dict[str, list[VFSEntry]] = {root: []}
        for key in sorted(found):
            row = found[key]
            link = is_link(row)
            parent = key.rpartition("/")[0]
            at = f"{base}/{key}"
            held.setdefault(f"{base}/{parent}" if parent else root, []).append(
                _entry(at, stat_row(row), link)
            )
            if is_dir(row) and not link:
                held.setdefault(at, [])
        return held

    async def truncate(self, path: str, length: int = 0) -> None:
        if length < 0:
            raise einval(path)
        if self._core is None:
            await self.call("truncate", path, length=length)
            return
        await self._on_core(lambda core: core.truncate(path, length))

    async def unlink(self, path: str) -> None:
        """Remove the entry at ``path``; a file open on it keeps what it
        held, as POSIX keeps an open file on its inode.

        Args:
            path (str): guest-absolute virtual path.
        """
        if self._core is None:
            await self.call("unlink", path)
            return
        await self._on_core(lambda core: core.unlink(path))

    async def mkdir(self, path: str, *, parents: bool = False) -> None:
        await self.call("mkdir", path, parents=parents)

    async def rmdir(self, path: str) -> None:
        await self.call("rmdir", path)

    async def rename(self, src: str, dst: str) -> None:
        """Rename within one mount.

        Args:
            src (str): guest-absolute source path.
            dst (str): guest-absolute destination path.

        Raises:
            OSError: EXDEV, the two ends resolve to different mounts.
        """
        if self.mount_of(src) != self.mount_of(dst):
            raise exdev(src)
        if self._core is None:
            await self.call(
                "rename", src, dst=PathSpec.from_str_path(dst, cwd="/")
            )
            return
        await self._on_core(lambda core: core.rename(src, dst))

    async def symlink(self, path: str, target: str) -> None:
        """Create a namespace symlink at `path` pointing at `target`.

        A link is namespace state, so no backend stores one and the
        target is kept verbatim as the guest typed it. The dispatcher
        answers this op from the node table itself, which is why a
        runtime can serve `os.symlink` at all: the dispatcher a surface
        already holds reaches the name plane, not just a mount.

        Args:
            path (str): guest-absolute path of the link to create.
            target (str): link target, stored as typed.
        """
        await self.call("symlink", path, target=target)

    async def readlink(self, path: str) -> str:
        """The target of the symlink at `path`.

        Args:
            path (str): guest-absolute path of the link.

        Returns:
            str: the stored target.

        Raises:
            OSError: EINVAL when `path` is not a link, which is what the
                node table answers and what POSIX readlink says.
        """
        return str(await self.call("readlink", path))

    async def setattr(
        self,
        path: str,
        *,
        mode: int | None = None,
        uid: int | str | None = None,
        gid: int | str | None = None,
        atime: str | None = None,
        mtime: str | None = None,
        nofollow: bool = False,
    ) -> None:
        """Write metadata fields, natively where the backend can hold them.

        Every field is passed, unset ones as None, because the dispatcher
        reads the whole set and stores in the namespace overlay whatever
        the backend cannot keep. A mount with no setattr op therefore
        still answers: chmod on an s3 or dropbox mount lands in the name
        plane and stat reports it back. Stored, not enforced; mount mode
        is the access control.

        Args:
            path (str): guest-absolute virtual path.
            mode (int | None): permission bits (e.g. 0o644).
            uid (int | str | None): owner id or name.
            gid (int | str | None): group id or name.
            atime (str | None): ISO access time.
            mtime (str | None): ISO modification time.
            nofollow (bool): write the link entry's own attrs rather
                than its target's (a guest's AT_SYMLINK_NOFOLLOW).
        """
        if self._core is not None and (atime is not None or mtime is not None):
            # A file still open there lands its writes first, or they
            # would stamp over the times.
            await self._on_core(lambda core: core.land(path, not nofollow))
        await self.call(
            "setattr",
            path,
            mode=mode,
            uid=uid,
            gid=gid,
            atime=atime,
            mtime=mtime,
            nofollow=nofollow,
        )
        await self._restat(path, not nofollow)

    async def _restat(self, path: str, follow: bool = True) -> None:
        """Have the files open on ``path`` stat it afresh after a change
        by path that went past the core.

        Args:
            path (str): guest-absolute virtual path.
            follow (bool): the change followed a link at ``path``.
        """
        if self._core is not None:
            await self._on_core(lambda core: core.restat(path, follow))

    async def append(self, path: str, data: bytes) -> None:
        """Extend `path` by `data`, falling back to a whole-file write.

        `append` is optional per backend (S3 registers `write` and
        `rename` without it), so a mount that declines is remembered:
        the fallback then costs one failed dispatch per mount rather
        than one per call. The fallback reads the base fresh, a missing
        file starting empty, never a copy from an earlier append: a
        mount without the op can only emulate one by reading and
        rewriting, and an append lands after whatever the file holds
        now, so a write another action made between two appends is
        kept, as O_APPEND keeps it. The base is read as a stream into a
        spool and written back as a stream with `data` after it
        (``append_through_spool``), so the rewrite holds a chunk in
        memory rather than the file twice over.

        Args:
            path (str): guest-absolute virtual path.
            data (bytes): only the newly appended bytes.
        """
        if not await self._append_delta(path, data):
            await self._hop(self._append_by_rewrite(path, data))
        await self._restat(path)

    async def _append_by_rewrite(self, path: str, data: bytes) -> None:
        """``append``'s whole-file write, the stored bytes read fresh.

        Args:
            path (str): guest-absolute virtual path.
            data (bytes): only the newly appended bytes.
        """

        async def read() -> ByteSource:
            return cast(
                ByteSource,
                await self._call(
                    "read", path, filetype=None, direct=True, stream=True
                ),
            )

        async def write(body: ByteSource) -> None:
            await self._call("write", path, data=body)

        await append_through_spool(read, write, data)

    async def _append_delta(self, path: str, data: bytes) -> bool:
        mount = self.mount_of(path) or path
        if mount in self._no_append:
            return False
        try:
            await self.call("append", path, data=data)
        except OperationNotSupportedError:
            self._no_append.add(mount)
            return False
        return True
