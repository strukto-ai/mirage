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
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import aclosing, asynccontextmanager
from functools import partial

from mirage.commands.builtin.utils.paths import followed_target
from mirage.commands.builtin.utils.stream import regular_size
from mirage.context import (
    DEFAULT_UMASK,
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.context.session_context import run_landing
from mirage.core.dev.constants import ZERO_CHUNK_SIZE
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import is_aborting
from mirage.io.cooperative import chunks
from mirage.io.errors import PipeClosed
from mirage.io.stream import (
    OutputStream,
    async_chain,
    close_quietly,
    counted,
    drain,
    ensure_stream,
    slice_stream,
)
from mirage.io.types import ByteSource, OpenedStat, OpReport
from mirage.io.writer import ByteWriter
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.runtime.types import DispatchFn
from mirage.shell.descriptors import FileDescription
from mirage.types import FileStat, FileType, PathSpec
from mirage.workspace.session import SessionState

logger = logging.getLogger(__name__)

# How long a stream's first bytes wait for more before they go out alone.
SETTLE_SECONDS = 0.05

_streaming: dict[str, int] = {}


async def create_file(
    dispatch: DispatchFn,
    session: SessionState,
    scope: PathSpec,
    data: ByteSource,
    *,
    append: bool = False,
) -> PathSpec | None:
    """Write or append, giving a newly created file the umask's mode.

    Every shell path that opens a file for writing goes through here, so
    `echo x > f` and `exec > f` agree about the mode a fresh file gets:
    0666 masked by the session's umask, which is what `open(2)` with
    `O_CREAT` does. Living in one place is the point; the two callers
    had drifted while it was private to one of them.

    The existence probe runs only under a non-default umask, because
    that is the one case the answer changes anything: a fresh file
    already renders as 644, which is 0666 under bash's default mask. A
    mode that cannot be written is logged and not fatal, since the bytes
    are already there and the write is what the caller asked for.

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): the session holding the umask.
        scope (PathSpec): the target.
        data (bytes): the bytes to write.
        append (bool): append through the dispatcher instead of replacing.

    Returns:
        PathSpec | None: the live pipe the open reached, directly or
        through a link, which a descriptor goes on writing to whatever
        becomes of the name it was opened by; None for anything else.
    """
    created = False
    if session.umask != DEFAULT_UMASK:
        try:
            await dispatch("stat", scope)
        except FS_ERRORS as exc:
            logger.debug("write target %s is new: %s", scope.raw_path, exc)
            created = True
    report = OpReport()
    await dispatch(
        "append" if append else "write", scope, data=data, report=report
    )
    pipe = await _reached_pipe(dispatch, report.path)
    if not created or pipe is not None:
        return pipe
    try:
        await dispatch(
            "setattr",
            scope,
            mode=0o666 & ~session.umask,
            uid=None,
            gid=None,
            atime=None,
            mtime=None,
        )
    except FS_ERRORS as exc:
        logger.debug("umask mode write failed for %s: %s", scope.raw_path, exc)
    return None


async def _reached_pipe(
    dispatch: DispatchFn, path: str | None
) -> PathSpec | None:
    """The live pipe a write ran on, None when it ran on anything else.

    Args:
        dispatch (DispatchFn): op dispatcher.
        path (str | None): where the write ran once links were followed.
    """
    if path is None or not path.startswith("/dev/fd/"):
        return None
    scope = PathSpec.from_str_path(path)
    try:
        stat, _ = await dispatch("stat", scope)
    except FS_ERRORS as exc:
        logger.debug("written descriptor %s is gone: %s", path, exc)
        return None
    return (
        scope
        if isinstance(stat, FileStat) and stat.type == FileType.FIFO
        else None
    )


async def write_description(
    dispatch: DispatchFn,
    session: SessionState,
    file: FileDescription,
    data: ByteSource,
    *,
    replace: bool = False,
) -> None:
    """Write through a shared open file description, preserving its offset.

    A write-only description lands at its offset with one ``pwrite``, so it
    needs no read of the file, as a write to a write-only descriptor
    needs none (``exec 3>f; echo a >&3``). Its first write into a file
    still empty lands as one stream instead (``_first_write``). A
    read-write one (``<>``) still reads it: that
    description was opened to read, and its own reader resumes over what
    the write left. Writes through one description take turns, the first
    one (which opens the file) included, as the kernel orders writes to
    an open file: a background job writing alongside the shell neither
    reopens the file nor lands on an offset another write has not
    advanced yet. A writer killed while it waits for its turn writes
    nothing: its cancelled task leaves the queue. A store that rewrites
    the file per pwrite rewrites it once per write; writing nothing sends
    none, and a write that fails advances the offset by what its store
    landed, as the dispatcher's report counts it.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        session (SessionState): file creation mode.
        file (FileDescription): shared open description.
        data (ByteSource): bytes emitted by the command.
        replace (bool): the write is the file's whole content from its
            start, so it lands as one replacement.
    """
    if file.lost:
        await drain(data)
        return
    async with file.writing:
        emit = file.emit
        if emit is None:
            await _write_on(dispatch, session, file, data, replace)
    if emit is not None:
        async with aclosing(chunks(data)) as source:
            async for part in source:
                await emit(part)


async def _write_on(
    dispatch: DispatchFn,
    session: SessionState,
    file: FileDescription,
    data: ByteSource,
    replace: bool,
) -> None:
    """``write_description`` once the write's turn has come.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        session (SessionState): file creation mode.
        file (FileDescription): shared open description.
        data (ByteSource): bytes emitted by the command.
        replace (bool): the write is the file's whole content.
    """
    if file.source is None and (
        not file.opened or file.append or (replace and not file.offset)
    ):
        file.offset += await create_counted(
            dispatch, session, file.where, data, append=file.append
        )
        file.opened = True
        return
    if (
        file.source is None
        and not file.offset
        and await _first_write(dispatch, session, file, data)
    ):
        return
    if not file.opened:
        await create_file(
            dispatch, session, file.where, b"", append=file.append
        )
        file.opened = True
    start = file.offset + (
        file.source.lines.position if file.source is not None else 0
    )
    parts = chunks(data)
    first = await anext(parts, None)
    moved = [0]
    report = OpReport()
    try:
        if isinstance(data, bytes):
            if data:
                await dispatch(
                    "pwrite",
                    file.where,
                    data=data,
                    offset=start,
                    report=report,
                )
            moved = [len(data)]
        elif first is not None:
            await dispatch(
                "pwrite",
                file.where,
                data=counted(async_chain([first, parts]), moved),
                offset=start,
                report=report,
            )
    except BaseException:
        moved = [min(moved[0], report.bytes or 0)]
        raise
    finally:
        await parts.aclose()
        if moved[0]:
            file.offset = start + moved[0]
            if file.source is not None:
                content, _ = await dispatch("read", file.where, stream=True)
                file.source.lines = await file.source.lines.reopen(
                    slice_stream(content, file.offset)
                )


async def _first_write(
    dispatch: DispatchFn,
    session: SessionState,
    file: FileDescription,
    data: ByteSource,
) -> bool:
    """Land an opened description's first write into a file still empty
    as one stream (``sole_stream``), and answer whether it did. A stream
    that fails leaves the offset at what landed.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        session (SessionState): file creation mode.
        file (FileDescription): the description, at offset 0.
        data (ByteSource): bytes emitted by the command, untouched when
            this answers False.
    """
    async with sole_stream(dispatch, file) as sole:
        if not sole:
            return False
        try:
            file.offset = await create_counted(
                dispatch, session, file.where, data
            )
        except BaseException:
            file.offset = await _end_of(dispatch, file.where, 0)
            raise
        return True


@asynccontextmanager
async def sole_stream(
    dispatch: DispatchFn, file: FileDescription, offset: int = 0
) -> AsyncIterator[bool]:
    """Claim a description's file for a write at its end as one stream,
    yielding whether the file is claimed and ends at ``offset``.

    The same bytes from offset 0 in ``pwrite`` windows cost a copy of the
    file each on a store whose ``pwrite`` rewrites it, so ``cmd > f``
    would move the file's size squared, and a slow command's would not
    show until a window is full. The backing file (the store and
    its key, alike for every workspace mounting that store) is claimed
    before the size is read and kept until the stream ends, so another
    description of it writing meanwhile takes the windows, which
    interleave as two descriptors do, instead of replacing what this one
    wrote; a file in another store never contends.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        file (FileDescription): the description.
        offset (int): where the description stands.
    """
    report = OpReport()
    try:
        await dispatch("stat", file.where, admit_only=True, report=report)
    except FS_ERRORS as exc:
        logger.debug(
            "write target %s has no store: %s", file.scope.raw_path, exc
        )
        yield False
        return
    store = report.store or file.where.virtual
    if _streaming.setdefault(store, id(file)) != id(file):
        yield False
        return
    try:
        yield await _size_of(dispatch, file.where) == offset
    finally:
        del _streaming[store]


async def _settled(source: ByteSource) -> ByteSource:
    """A stream's bytes when it ends with its first ones, as one command's
    output does, which one write lands; else the stream, those bytes
    still ahead.

    Args:
        source (ByteSource): the stream.
    """
    parts = ensure_stream(source)
    first = await anext(parts, b"")
    coming = asyncio.ensure_future(anext(parts, None))
    done, _ = await asyncio.wait({coming}, timeout=SETTLE_SECONDS)
    if done and coming.result() is None:
        return first

    async def whole() -> AsyncIterator[bytes]:
        try:
            yield first
            part = await coming
            while part is not None:
                yield part
                part = await anext(parts, None)
        finally:
            coming.cancel()

    return whole()


async def uncancelled(work: Awaitable[None]) -> None:
    """Await ``work`` to its end whatever cancels meanwhile, so the files
    it writes are whole; the cancellation counts once it has ended.

    Args:
        work (Awaitable[None]): the write.
    """
    done = asyncio.ensure_future(work)
    cancelled: asyncio.CancelledError | None = None
    while not done.done():
        try:
            await asyncio.shield(done)
        except asyncio.CancelledError as exc:
            logger.debug("cancelled while writing out: it goes on first")
            cancelled = exc
    done.result()
    if cancelled is not None:
        raise cancelled


class FileWriters:
    """The files a level's commands write as they run, each through one
    stream, whichever descriptor of it the bytes came on, so they keep
    their order.

    A stream starts with the first bytes, so a command that writes the
    file itself (``shuf -o f > f``) is not clobbered by an empty write,
    and each of its writes takes all that came while the last one ran, so
    a loop's many small writes cost a backend a few. An op of the line
    that reaches the file commits first what went in (``hold``), so it
    finds it there as a descriptor's writes leave it; what comes after
    starts a stream at the description's offset, for the next op to find
    (``{ echo A; wc -l < f; echo B; wc -l < f; } > f``).

    Args:
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): the shell, for file creation.
    """

    def __init__(self, dispatch: DispatchFn, session: SessionState) -> None:
        self.dispatch = dispatch
        self.session = session
        # The first write that failed, and the file it was on.
        self.failure: tuple[FileDescription, Exception] | None = None
        # Whether one failed that was made where `set -e` ends the shell,
        # and where the last such write not yet committed ends in its file.
        self.ended_shell = False
        self._strict: dict[int, int] = {}
        self._files: dict[int, FileDescription] = {}
        self._open: set[int] = set()
        self._taken: set[int] = set()
        # Opened by the level and written by nothing since.
        self._fresh: set[int] = set()
        # A file whose write failed, and how: the rest of its bytes go
        # nowhere, each write failing again, and its descriptor stands
        # where its store stopped.
        self._broken: dict[int, Exception] = {}
        self._landed: dict[int, int] = {}
        self._streams: dict[int, ByteWriter] = {}
        self._turn = asyncio.Lock()
        self._over = False

    @property
    def busy(self) -> bool:
        """Whether ``finish`` has a file to let go."""
        return bool(self._streams or self._taken)

    def descriptions(self) -> Iterator[FileDescription]:
        """``OpenFiles.descriptions``: the files written here, and those
        the shell's descriptors hold open."""
        yield from self._files.values()
        yield from self.session.open_files()

    def open(self, file: FileDescription) -> None:
        """Write a file the level opened through a stream, from its start.

        Args:
            file (FileDescription): the file, empty or to append to.
        """
        key = id(file)
        self._files[key] = file
        self._open.add(key)
        self._fresh.add(key)

    def holds(self, file: FileDescription) -> bool:
        """Whether a file is written through a stream here.

        Args:
            file (FileDescription): the file.
        """
        return id(file) in self._open

    async def write(self, file: FileDescription, data: bytes) -> None:
        """Write bytes to a file a descriptor holds open, through a
        stream, which every other write to the description joins
        meanwhile; into a pipe, or a file open to read too, at once.

        Args:
            file (FileDescription): the file.
            data (bytes): the bytes.
        """
        if not (self.holds(file) or file.pipe or file.source is not None):
            async with file.writing:
                if file.emit is None and not self._over:
                    file.emit = partial(self.write, file)
                    key = id(file)
                    self._files[key] = file
                    self._open.add(key)
                    self._taken.add(key)
        if await self.stream(file, data):
            return
        try:
            await write_description(self.dispatch, self.session, file, data)
        except PipeClosed:
            raise
        except Exception as exc:
            if self._over:
                raise
            self._files[id(file)] = file
            if self.session.errexit_holds:
                self._strict[id(file)] = file.offset + len(data)
            self._failed(id(file), exc)

    async def stream(self, file: FileDescription, data: bytes) -> bool:
        """Write bytes into a file's stream; False when it has none here,
        or ``finish`` ended it while the write waited.

        Args:
            file (FileDescription): the file.
            data (bytes): the bytes.
        """
        key = id(file)
        async with self._turn:
            if key not in self._open:
                return False
            if not data or file.lost:
                return True
            if self.session.errexit_holds:
                self._strict[key] = file.offset + len(data)
            if key in self._broken:
                self._failed(key, self._broken[key])
                return True
            writer = self._streams.get(key)
            if writer is None:
                # Another description of the file writes at its own offset.
                for other in list(self._streams):
                    if self._files[other].where.virtual == file.where.virtual:
                        await self._commit(other)
                writer = self._streams[key] = self._start(file)
            try:
                await writer.write(data)
                file.offset += len(data)
            except PipeClosed:
                raise
            except Exception as exc:
                self._failed(key, exc)
            return True

    async def hold(self, file: FileDescription) -> None:
        """``OpenFiles.hold``."""
        async with self._turn:
            self._fresh.discard(id(file))
            await self._commit(id(file))

    async def settle(self) -> None:
        """Commit what went into each file, which goes on being written."""
        async with self._turn:
            for key in list(self._streams):
                await self._commit(key)

    async def finish(self) -> None:
        """Commit what went into each file and let it go; a file the level
        opened stays with it once its write failed, so the rest of its
        bytes go nowhere. What a descriptor writes later goes straight to
        its file."""
        async with self._turn:
            self._over = True
            try:
                for key in list(self._streams):
                    await self._commit(key)
            finally:
                for key in self._taken:
                    self._files[key].emit = None
                self._open &= self._broken.keys() - self._taken
                self._taken.clear()

    async def keep(self) -> None:
        """Commit what a statement cut short had written, as a program a
        signal ends leaves its writes in its files; nothing after
        ``finish``."""
        if not self.busy:
            return
        try:
            await run_landing(uncancelled(self.finish()))
        except Exception as exc:
            logger.debug("kept output not written: %s", exc)

    async def abort(self) -> None:
        """Drop what the streams have not written, for a level that
        failed."""
        for key, writer in list(self._streams.items()):
            await writer.abort()
            self._stand(key)
        self._streams.clear()
        await self.finish()

    def _start(self, file: FileDescription) -> ByteWriter:
        return ByteWriter(
            partial(
                self._consume,
                file,
                None
                if file.append or id(file) in self._fresh
                else file.offset,
            ),
            joined=True,
        )

    async def _consume(
        self, file: FileDescription, offset: int | None, source: ByteSource
    ) -> None:
        # The write is the level's own, so it waits on no hold of its file.
        # Nor does it answer the abort of the command whose first bytes
        # started it, whose caller this task runs as: what a stopped
        # command wrote stays in its file.
        token = bind_caller(
            current_caller().changed({"streamed": (), "aborts": None})
        )
        window: OpReport | None = None
        try:
            if offset is None:
                await self.dispatch(
                    "append" if file.append else "write",
                    file.where,
                    data=source,
                )
                return
            data = await _settled(source) if offset else source
            if not isinstance(data, bytes):
                async with sole_stream(self.dispatch, file, offset) as sole:
                    if sole:
                        await self.dispatch(
                            "append" if offset else "write",
                            file.where,
                            data=data,
                        )
                        return
            window = OpReport()
            await self.dispatch(
                "pwrite",
                file.where,
                data=data,
                offset=offset,
                report=window,
            )
        except BaseException:
            start = offset or 0
            self._landed[id(file)] = (
                await _end_of(self.dispatch, file.where, start)
                if window is None
                else start + (window.bytes or 0)
            )
            raise
        finally:
            reset_caller(token)

    async def _commit(self, key: int) -> None:
        writer = self._streams.pop(key, None)
        if writer is None:
            return
        self._fresh.discard(key)
        # A cancel waits for what the stream has taken.
        await uncancelled(self._finished(key, writer))

    async def _finished(self, key: int, writer: ByteWriter) -> None:
        try:
            await writer.finish()
        except PipeClosed:
            raise
        except Exception as exc:
            self._failed(key, exc)
        else:
            self._strict.pop(key, None)

    def _stand(self, key: int) -> None:
        """Put a descriptor where its store stopped, not past the bytes
        that went nowhere: a later write goes on from there.

        Args:
            key (int): its file.
        """
        landed = self._landed.pop(key, None)
        if landed is not None:
            self._files[key].offset = landed

    def _failed(self, key: int, exc: Exception) -> None:
        file = self._files[key]
        written = file.offset
        self._stand(key)
        if is_aborting(exc) or isinstance(exc, SyncModeNotImplementedError):
            raise exc
        self._broken[key] = exc
        # The last write of a commit that failed did fail, and so did one that
        # ends past where the store stopped; an earlier one may have landed.
        # How much of an append landed is not known.
        ends = self._strict.pop(key, None)
        if ends is not None and (
            file.append or ends >= written or ends > file.offset
        ):
            self.ended_shell = True
        if self.failure is None:
            self.failure = file, exc


async def _end_of(dispatch: DispatchFn, scope: PathSpec, start: int) -> int:
    """Where a file ends after a write into it failed: where the write
    began when its store cannot say.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        scope (PathSpec): the file.
        start (int): where the write began.
    """
    try:
        size = await _size_of(dispatch, scope)
    except Exception as exc:
        logger.debug("no size after a failed write: %s", exc)
        return start
    return start if size is None else size


async def _size_of(dispatch: DispatchFn, scope: PathSpec) -> int | None:
    """The size of the file a description opened, None when unknown.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        scope (PathSpec): the file.
    """
    try:
        stat, _ = await dispatch("stat", scope)
    except FS_ERRORS as exc:
        logger.debug("write target %s has no stat: %s", scope.raw_path, exc)
        return None
    return stat.size if isinstance(stat, FileStat) else None


async def open_read(
    dispatch: DispatchFn, scope: PathSpec
) -> tuple[ByteSource, bool]:
    """Open ``scope`` for an input redirect: its stream, and whether it
    is a character device that refuses a whole read, as an endless one
    does (``/dev/zero``, ``/dev/urandom``), read instead as a kernel
    answers each read of one (``_device_ranges``).

    Args:
        dispatch (DispatchFn): operation dispatcher.
        scope (PathSpec): the file read.
    """
    try:
        data, _ = await dispatch("read", scope, stream=True)
    except OSError as exc:
        if exc.errno != errno.EINVAL or not await _is_device(dispatch, scope):
            raise
        return _device_ranges(dispatch, scope), True
    return (b"" if data is None else data), False


async def _stat_of(dispatch: DispatchFn, scope: PathSpec) -> FileStat | None:
    """The stat of the file a redirect opened, as fstat answers it, None
    when nothing answers there.

    Args:
        dispatch (DispatchFn): VFS op dispatcher.
        scope (PathSpec): the redirect target.
    """
    try:
        stat, _ = await dispatch("stat", scope)
    except Exception as exc:
        if isinstance(exc, SyncModeNotImplementedError) or is_aborting(exc):
            raise
        logger.debug(
            "redirect fstat probe failed at %s: %s", scope.raw_path, exc
        )
        return None
    return stat if isinstance(stat, FileStat) else None


async def _length_of(dispatch: DispatchFn, scope: PathSpec) -> int | None:
    """The length of the file a redirect opened, for a command that seeks
    past what it does not read (``wc -c < f``, ``tail < f``) as GNU's
    seeks by fstat's; None to read the file through: one its stat gives
    no size for (``regular_size``); one the file cache holds, whose read
    serves that copy and not the one the stat describes; and one whose
    size moved since the stat (a listing the index holds), checked
    against a stat asked of the backend now, as ``file_size`` checks a
    named operand.

    Args:
        dispatch (DispatchFn): VFS op dispatcher.
        scope (PathSpec): the name the file has now.
    """
    size = regular_size(await _stat_of(dispatch, scope))
    if size is None:
        return None
    try:
        held, _ = await dispatch("read", scope, filetype=None, warm=True)
        if held is True:
            return None
        now, _ = await dispatch("stat", scope, fresh=True)
    except Exception as exc:
        if isinstance(exc, SyncModeNotImplementedError) or is_aborting(exc):
            raise
        logger.debug(
            "redirect length check failed at %s: %s", scope.raw_path, exc
        )
        return None
    if not isinstance(now, FileStat) or now.size != size:
        return None
    return size


def opened_stat(
    dispatch: DispatchFn,
    scope: PathSpec,
    follow: Callable[[str], str] | None,
) -> OpenedStat:
    """What fstat answers for the file a ``<`` or ``<>`` has just
    opened: the file's own stat, wherever the line renames it and after
    it removes it, and the length a command may seek by (``OpenedStat``,
    ``_length_of``).

    Args:
        dispatch (DispatchFn): VFS op dispatcher.
        scope (PathSpec): the redirect target.
        follow (Callable[[str], str] | None): resolves a path's links,
            which name the file the open reached.
    """
    return OpenedStat(
        partial(_stat_of, dispatch),
        PathSpec.from_str_path(followed_target(scope, follow)),
        partial(_length_of, dispatch),
    )


async def _is_device(dispatch: DispatchFn, scope: PathSpec) -> bool:
    """Whether ``scope`` is a character device.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        scope (PathSpec): the file.
    """
    try:
        stat, _ = await dispatch("stat", scope)
    except FS_ERRORS as exc:
        logger.debug("read target %s has no stat: %s", scope.raw_path, exc)
        return False
    return isinstance(stat, FileStat) and stat.type is FileType.CHAR_DEVICE


async def _device_ranges(
    dispatch: DispatchFn, scope: PathSpec
) -> AsyncIterator[bytes]:
    """A character device read in successive ranges, endless until the
    reader stops, ended by a short one. Each range is a dispatcher read,
    so hides, path rules and policies judge it.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        scope (PathSpec): the device.
    """
    offset = 0
    while True:
        chunk, _ = await dispatch(
            "read", scope, offset=offset, size=ZERO_CHUNK_SIZE, filetype=None
        )
        if chunk:
            yield chunk
        if len(chunk) < ZERO_CHUNK_SIZE:
            return
        offset += len(chunk)


async def create_counted(
    dispatch: DispatchFn,
    session: SessionState,
    scope: PathSpec,
    data: ByteSource,
    *,
    append: bool = False,
) -> int:
    """``create_file`` that answers how many bytes it wrote. A store
    that refuses the bytes unread still closes what produces them.

    Args:
        dispatch (DispatchFn): operation dispatcher.
        session (SessionState): file creation mode.
        scope (PathSpec): the file.
        data (ByteSource): its new content, or what to add.
        append (bool): add rather than replace.
    """
    if isinstance(data, bytes):
        await create_file(dispatch, session, scope, data, append=append)
        return len(data)
    size = [0]
    await create_file(
        dispatch,
        session,
        scope,
        OutputStream(
            counted(chunks(data), size), partial(close_quietly, data)
        ),
        append=append,
    )
    return size[0]
