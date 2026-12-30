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

from __future__ import annotations

import asyncio
import logging
import time as _time
from dataclasses import dataclass, replace
from datetime import date, datetime, tzinfo
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any

from mirage.concurrency.limiter import owned_task, settle
from mirage.errors import FsCondition, classify
from mirage.io.memory import check_memory
from mirage.runtime.files import RuntimeFiles
from mirage.runtime.handles import parse_mode
from mirage.runtime.python.monty.constants import (
    MAX_URANDOM_BYTES,
    NOT_A_LINK,
    SCAN_LINK_DEPTH,
    SCAN_MAX_ENTRIES,
)
from mirage.runtime.python.monty.errors import as_guest_error, guest_error
from mirage.runtime.python.monty.list import child_paths
from mirage.runtime.python.monty.loader import (
    AbstractOS,
    load_monty_module,
    path_from_arg,
)
from mirage.runtime.python.monty.stat import (
    is_dir_row,
    is_regular_row,
    stat_result,
)
from mirage.runtime.types import VFSEntry, VFSStat
from mirage.utils.clock import bound_system_clock
from mirage.utils.constants import TZ_VAR
from mirage.utils.remnants import entry_name
from mirage.utils.timezone import zone_from_env

if TYPE_CHECKING:
    from pydantic_monty import MontyFileHandle


logger = logging.getLogger(__name__)


@dataclass(slots=True)
class _Writer:
    """A file the guest opened to write: its handle on the run's core,
    which holds what it wrote until that lands.

    Args:
        fh (int): the core's handle.
        end (int): where the next append lands, the bytes it holds.
        dirty (bool): it holds writes that have not landed.
    """

    fh: int
    end: int
    dirty: bool = False


class MontyFs(AbstractOS):
    """Monty's OS callbacks: every path a guest names is the workspace's.

    This is monty's tier of the interception taxonomy: the engine hands
    the interpreter a host OS object and calls its methods, so mirage
    implements that object rather than hooking a syscall layer. Every
    path goes to the file adapter, and nothing is kept aside: structure is
    open (a listing, whether a name is a directory or a link) and
    content goes only through the runtime's view (``RuntimeFiles.serves``:
    the announced mounts and what a link reaches), so a guest lists what
    a shell lists and reads and writes nothing the view withholds. The
    environment and ``urandom`` are the engine's own, and so are the
    clocks unless the workspace sets a ``system_time``: then the wall
    clocks answer from it.

    Monty hands the callbacks whole-file calls: an open, then reads of the
    whole file and appends of each new write, and no close. So an open
    that only reads is a stat, and an open that writes holds a handle on
    the run's core that keeps each write after it, landed before the
    guest's next other file call and at the run's end (``finish``), as
    a process's buffered writes land at a flush and at its exit.

    Monty calls its handler on the loop and awaits a coroutine answer,
    so each file call is a coroutine there, as the TypeScript twin's
    is, and the clock and environment calls answer at once. Monty runs
    that coroutine in a task of its own and leaves it running when the
    run is cancelled, so the file API's ``abort`` is what stops it.

    Args:
        files (RuntimeFiles | None): the execution's file API, built with
            ``RuntimeFiles.of(context)``; None outside a workspace, where
            every path is out of view.
        environ (dict[str, str]): the guest's environment.
    """

    def __init__(
        self, files: RuntimeFiles | None, environ: dict[str, str]
    ) -> None:
        self.max_urandom_bytes = MAX_URANDOM_BYTES
        self._environ = dict(environ)
        self._files = files
        # The workspace's system clock the run starts on, None for the
        # engine's own.
        self.clock = bound_system_clock()
        # Whether the engine's own clock, UTC at the host's time, would
        # answer wrong: a session's TZ or a workspace's system_time.
        self.answers_clock = self.clock is not None or TZ_VAR in environ
        # The files the guest holds open to write, by path, since monty
        # names a file by its path alone and says nothing at a close.
        self._writers: dict[str, _Writer] = {}
        self._flushing: asyncio.Task[None] | None = None
        # The row an open that only reads stat'd, for the read after it,
        # until a call changes a file.
        self._opened: dict[str, VFSStat] = {}
        # The run's end's landing of what the guest still holds open,
        # once started, which an interruption joins.
        self._finishing: asyncio.Task[list[str]] | None = None

    def datetime_now(self, tz: tzinfo | None = None) -> datetime:
        # A naive now is the session's wall clock, its TZ or UTC.
        if tz is None:
            return datetime.fromtimestamp(
                self._wall(), zone_from_env(self._environ)
            ).replace(tzinfo=None)
        return datetime.fromtimestamp(self._wall(), tz)

    def date_today(self) -> date:
        return self.datetime_now().date()

    def time(self, caller: str = "time.time") -> float:
        # The wall clocks read the system clock; monotonic and
        # perf_counter keep the host's.
        if caller.startswith(("time.monotonic", "time.perf_counter")):
            return _time.monotonic()
        return self._wall()

    def _wall(self) -> float:
        return _time.time() if self.clock is None else self.clock.now()

    def getenv(self, key: str, default: str | None = None) -> str | None:
        return self._environ.get(key, default)

    def get_environ(self) -> dict[str, str]:
        return self._environ

    def path_absolute(self, path: PurePosixPath) -> str:
        # '/' is the working directory, as monty's own tree answers.
        return str(PurePosixPath("/") / path)

    def path_resolve(self, path: PurePosixPath) -> str:
        return self.path_absolute(path)

    def _files_for(self, path: PurePosixPath) -> RuntimeFiles:
        """The file adapter for a content call on `path`, in the view only.

        Args:
            path (PurePosixPath): the guest path.
        """
        files = self._files
        if files is None or not files.serves(str(path)):
            raise guest_error(FsCondition.ENOENT, str(path))
        return files

    def _structure(self, path: PurePosixPath) -> RuntimeFiles:
        """The file adapter for a structural question, asked of any path.

        Args:
            path (PurePosixPath): the guest path.
        """
        if self._files is None:
            raise guest_error(FsCondition.ENOENT, str(path))
        return self._files

    async def _row(self, path: PurePosixPath) -> VFSStat | None:
        if self._files is None:
            return None
        await self._settle()
        with as_guest_error(str(path)):
            return await self._files.view_stat(str(path))

    async def path_exists(self, path: PurePosixPath) -> bool:
        return await self._row(path) is not None

    async def path_is_file(self, path: PurePosixPath) -> bool:
        row = await self._row(path)
        return row is not None and is_regular_row(row)

    async def path_is_dir(self, path: PurePosixPath) -> bool:
        row = await self._row(path)
        return row is not None and is_dir_row(row)

    async def path_is_symlink(self, path: PurePosixPath) -> bool:
        """Whether the name plane holds a symlink at `path`, via readlink.

        Creation stays out of reach, because the engine has no symlink
        verb to serve.

        Args:
            path (PurePosixPath): the guest path to test.
        """
        if self._files is None:
            return False
        await self._settle()
        with as_guest_error(str(path)):
            try:
                await self._files.readlink(str(path))
            except Exception as caught:
                if classify(caught) not in NOT_A_LINK:
                    raise
                return False
        return True

    async def path_stat(self, path: PurePosixPath) -> Any:
        """The path's stat: the mount's own row, so a chmod shows.

        Args:
            path (PurePosixPath): the guest path to stat.
        """
        row = await self._row(path)
        if row is None:
            raise guest_error(FsCondition.ENOENT, str(path))
        return stat_result(row, str(path), row.mount or "/")

    async def path_iterdir(self, path: PurePosixPath) -> list[PurePosixPath]:
        files = self._structure(path)
        await self._settle()
        with as_guest_error(str(path)):
            entries = await files.readdir(str(path), classify=False)
        return child_paths(path, [entry.path for entry in entries])

    async def path_scan(
        self,
        path: PurePosixPath,
        *,
        max_depth: int | None,
        follow_symlinks: bool,
        **_glob: Any,
    ) -> list[tuple[str, bool, bool, bool]]:
        """The subtree under `path` in one call, for walk, scandir and glob.

        The read `find` takes: the whole subtree in one answer where the
        mount serving it gives one (``RuntimeFiles.subtree``), else one
        listing per directory, each entry kinded by the row that read
        already holds, so a walk costs what `find` costs instead of the
        three probes per entry monty's default asks. A directory no
        subtree read covers is listed: one a mount sits below, whose
        mounts below may then be read whole, and one a followed link
        reaches, since a subtree read stops at a link. The glob's
        pattern is only a hint, since monty filters the tree
        itself. A directory below `path` that will not list reads as
        empty, as it does on monty's own mounts; a tree past
        SCAN_MAX_ENTRIES raises RuntimeError, because a walk would
        swallow an OSError.

        Args:
            path (PurePosixPath): the directory to scan, or a file to
                describe.
            max_depth (int | None): the deepest level to return, None
                for the whole tree.
            follow_symlinks (bool): descend into linked directories.
        """
        files = self._structure(path)
        root = await self._row(path)
        if root is None:
            raise guest_error(FsCondition.ENOENT, str(path))
        linked = await self.path_is_symlink(path)
        tree = [("", is_dir_row(root), is_regular_row(root), linked)]
        whole = max_depth is None
        if max_depth is None and follow_symlinks:
            max_depth = SCAN_LINK_DEPTH
        # A subtree read is tried where its answer can change, where the
        # scan starts and at a mount's root, so one that declined (a tree
        # past the limit) is not asked again for every directory below.
        pending = [(path, "", 0, not linked)] if is_dir_row(root) else []
        held: dict[str, list[VFSEntry]] = {}
        while pending:
            directory, relative, depth, fresh = pending.pop()
            if max_depth is not None and depth >= max_depth:
                continue
            try:
                with as_guest_error(str(directory)):
                    rows = await self._listing(
                        files,
                        held,
                        str(directory),
                        SCAN_MAX_ENTRIES - len(tree) + 1
                        if whole and fresh
                        else None,
                    )
            except OSError as exc:
                if depth == 0:
                    raise
                logger.debug("monty scan: %s did not list: %s", directory, exc)
                continue
            for row in rows:
                name = entry_name(row.path)
                entry = f"{relative}/{name}" if relative else name
                is_dir, is_file = await self._kind(
                    files, directory / name, row
                )
                tree.append((entry, is_dir, is_file, row.is_link))
                if len(tree) > SCAN_MAX_ENTRIES:
                    raise RuntimeError(
                        f"directory scan exceeded {SCAN_MAX_ENTRIES} entries"
                    )
                if is_dir and (follow_symlinks or not row.is_link):
                    child = directory / name
                    pending.append(
                        (
                            child,
                            entry,
                            depth + 1,
                            not row.is_link
                            and files.mount_of(str(child)) == str(child),
                        )
                    )
        return tree

    @staticmethod
    async def _listing(
        files: RuntimeFiles,
        held: dict[str, list[VFSEntry]],
        directory: str,
        limit: int | None,
    ) -> list[VFSEntry]:
        """A scanned directory's entries: from a subtree already read,
        else from one read of its whole subtree when the scan goes to the
        bottom (``limit``), else from its listing.

        Args:
            files (RuntimeFiles): the execution's file API.
            held (dict[str, list[VFSEntry]]): the directories a subtree
                read answered for and the scan has not reached yet.
            directory (str): the directory's guest path.
            limit (int | None): the most entries the scan can still
                use, None for a scan that stops at a depth.
        """
        rows = held.pop(directory, None)
        if rows is not None:
            return rows
        if limit is not None:
            try:
                tree = await files.subtree(directory, limit)
            except OSError as exc:
                logger.debug(
                    "monty scan: %s did not read whole: %s", directory, exc
                )
                tree = None
            if tree is not None:
                held.update(tree)
                return held.pop(directory)
        return await files.readdir(directory)

    async def _kind(
        self, files: RuntimeFiles, path: PurePosixPath, row: VFSEntry
    ) -> tuple[bool, bool]:
        """Whether a listed entry is a directory and whether a regular file.

        The listing's own stat answers for a path in the view, except
        for a link, whose row is the link's and not what it reaches, and
        a row the listing could not stat. Those, and every path outside
        the view, ask the view as `path_is_dir` would, so a file the view
        withholds (the history beside the mounts) is not offered as one.
        A stat that fails leaves the entry neither, CPython's rule inside
        `os.walk`.

        Args:
            files (RuntimeFiles): the execution's file API.
            path (PurePosixPath): the entry's guest path.
            row (VFSEntry): the entry as the listing classified it.
        """
        listed = row.is_dir or row.mode is not None
        if not row.is_link and listed and files.serves(str(path)):
            return is_dir_row(row), is_regular_row(row)
        try:
            reached = await self._row(path)
        except OSError as exc:
            logger.debug("monty scan: %s did not stat: %s", path, exc)
            return False, False
        if reached is None:
            return False, False
        return is_dir_row(reached), is_regular_row(reached)

    async def path_open(
        self, path: PurePosixPath, mode: str
    ) -> MontyFileHandle:
        """Open a file: a stat for one that only reads, a handle on the
        run's core for one that writes.

        Monty reads a file whole in one call after the open, so an open
        that only reads needs no handle: its stat answers whether the
        file is there and not a directory, which a mount that cannot
        size or date its files answers too, and the read that follows
        keeps the row for its memory check. An open that writes holds a
        handle on the run's core (``_Writer``), its mode's effect
        landing at once, and every write after it waits on the handle
        until the guest's next other file call or the run's end, as a
        process's buffered writes wait for a flush.

        Args:
            path (PurePosixPath): the guest path.
            mode (str): the open's mode.
        """
        # Built first: a malformed mode must raise before any effect
        # lands on the mount.
        file_handle: type[MontyFileHandle] = (
            load_monty_module().MontyFileHandle
        )
        handle = file_handle(str(path), mode)
        files = self._files_for(path)
        parsed = parse_mode(mode)
        key = str(path)
        await self._settle()
        if not parsed.writable:
            row = await self._row(path)
            if row is None:
                raise guest_error(FsCondition.ENOENT, key)
            if is_dir_row(row):
                raise guest_error(FsCondition.EISDIR, key)
            self._opened[key] = row
            return handle
        self._opened.clear()
        await self._land(key)
        with as_guest_error(key):
            fh = await files.open(key, parsed)
            try:
                size = (await files.fstat(fh)).size if parsed.append else 0
            except BaseException:
                await files.close(fh)
                raise
        self._writers[key] = _Writer(fh, size)
        if parsed.append:
            return file_handle(key, mode, position=size)
        return handle

    async def path_read_text(
        self, path: PurePosixPath | MontyFileHandle
    ) -> str:
        return (await self.path_read_bytes(path)).decode()

    async def path_read_bytes(
        self, path: PurePosixPath | MontyFileHandle
    ) -> bytes:
        # Monty reads a file whole, read(1) included, so one past the
        # workspace's memory room is refused before it is fetched; the
        # row its open stat'd answers that, so the read is one call.
        target = path_from_arg(path)
        files = self._files_for(target)
        await self._settle()
        row = self._opened.pop(str(target), None)
        if row is None:
            try:
                row = await self._row(target)
            except OSError as exc:
                logger.debug("monty read: %s did not stat: %s", target, exc)
        with as_guest_error(str(target)):
            check_memory(row.size if row is not None else 0)
            data = await files.read(str(target))
            check_memory(len(data))
        return data

    async def path_write_text(
        self, path: PurePosixPath | MontyFileHandle, data: str
    ) -> int:
        await self.path_write_bytes(path, data.encode())
        return len(data)

    async def path_write_bytes(
        self, path: PurePosixPath | MontyFileHandle, data: bytes
    ) -> int:
        target = path_from_arg(path)
        files = self._files_for(target)
        self._opened.clear()
        await self._settle()
        with as_guest_error(str(target)):
            await files.write(str(target), bytes(data))
        return len(data)

    async def path_append_text(
        self, path: PurePosixPath | MontyFileHandle, data: str
    ) -> int:
        await self.path_append_bytes(path, data.encode())
        return len(data)

    async def path_append_bytes(
        self, path: PurePosixPath | MontyFileHandle, data: bytes
    ) -> int:
        """Send only the appended bytes; monty hands an append nothing else.

        A file the guest opened to write keeps them on its handle, so a
        write loop lands once, the way each mount lands a file (one PUT
        on an object store). Without one, a mount with its own append
        op carries just these bytes, and the adapter falls back to a
        whole-file write only for the mount without one, since
        re-sending everything written so far turns a loop quadratic.

        Args:
            path (PurePosixPath | MontyFileHandle): the file.
            data (bytes): only the newly appended bytes.
        """
        target = path_from_arg(path)
        files = self._files_for(target)
        self._opened.clear()
        writer = self._writers.get(str(target))
        if writer is not None:
            await self._write_held(
                files, str(target), writer, writer.end, data
            )
            return len(data)
        await self._settle()
        with as_guest_error(str(target)):
            await files.append(str(target), bytes(data))
        return len(data)

    async def path_write_bytes_at(
        self, path: PurePosixPath | MontyFileHandle, offset: int, data: bytes
    ) -> int:
        """Write only these bytes, where monty says they go.

        A file the guest opened to write takes them on its handle.
        Without one, resending the file for each turns a write loop
        quadratic. So does a positioned write on a mount with no op for
        one, which reads and rewrites the file: bytes that start at the
        end go as an append, which more mounts carry as these bytes
        alone. Bytes that start past the end are refused, as the engine
        asks, or one byte at a huge offset would grow the file by the
        whole offset; an empty write lands nowhere, so it is never
        refused for where it starts.

        Args:
            path (PurePosixPath | MontyFileHandle): the file.
            offset (int): where the bytes go.
            data (bytes): the bytes to write there.
        """
        target = path_from_arg(path)
        files = self._files_for(target)
        self._opened.clear()
        writer = self._writers.get(str(target))
        if writer is not None:
            if data and offset > writer.end:
                raise ValueError("write offset is past the end of the file")
            await self._write_held(files, str(target), writer, offset, data)
            return len(data)
        await self._settle()
        mode = replace(parse_mode("wb"), truncate=False, create=False)
        with as_guest_error(str(target)):
            fh = await files.open(str(target), mode)
            try:
                size = (await files.fstat(fh)).size
                if data and offset < size:
                    await files.pwrite(fh, offset, bytes(data))
            finally:
                await files.close(fh)
            if data and offset == size:
                await files.append(str(target), bytes(data))
        if data and offset > size:
            raise ValueError("write offset is past the end of the file")
        return len(data)

    @staticmethod
    async def _write_held(
        files: RuntimeFiles,
        key: str,
        writer: _Writer,
        offset: int,
        data: bytes,
    ) -> None:
        """Write through the handle a guest's open holds, which keeps the
        bytes until they land.

        Args:
            files (RuntimeFiles): the execution's file API.
            key (str): the guest path.
            writer (_Writer): the open's handle.
            offset (int): where the bytes go.
            data (bytes): the bytes.
        """
        if not data:
            return
        with as_guest_error(key):
            await files.pwrite(writer.fh, offset, bytes(data))
        writer.end = max(writer.end, offset + len(data))
        writer.dirty = True

    async def before_call(self) -> None:
        """Publish dirty handles once for parallel calls from the same program."""
        self._opened.clear()
        task = self._flushing
        if task is None:
            if not any(writer.dirty for writer in self._writers.values()):
                return
            task = self._flushing = asyncio.create_task(self._settle())
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            await settle(task)
            raise
        finally:
            if self._flushing is task:
                self._flushing = None

    async def _settle(self) -> None:
        """Land what the guest's open files hold before a call of any
        other kind, so it sees what it wrote, as a read after a flush
        does. A landing that fails raises here, as CPython raises at
        the call that flushes, and lets that handle go.
        """
        files = self._files
        if files is None:
            return
        for key, writer in list(self._writers.items()):
            if not writer.dirty:
                continue
            try:
                with as_guest_error(key):
                    await files.fsync(writer.fh)
            except OSError:
                del self._writers[key]
                await files.discard(writer.fh)
                raise
            writer.dirty = False

    async def _land(self, key: str) -> None:
        """Land and let go the handle an earlier open of ``key`` holds,
        before an open that replaces it.

        Args:
            key (str): the guest path.
        """
        writer = self._writers.pop(key, None)
        if writer is None or self._files is None:
            return
        with as_guest_error(key):
            await self._files.close(writer.fh)

    def finish(self) -> asyncio.Task[list[str]]:
        """The landing of every file the guest still holds open to
        write, as a process's exit flushes its files, the handles let
        go: one task, started on the first ask, which the run's end and
        its interruption both join, so a wait cut short leaves no file
        behind.

        Returns:
            asyncio.Task[list[str]]: one line per file whose writes
            could not land.
        """
        if self._finishing is None:
            self._finishing = owned_task(self._land_all())
        return self._finishing

    async def _land_all(self) -> list[str]:
        self._opened.clear()
        writers, self._writers = self._writers, {}
        if self._files is None:
            return []
        lost: list[str] = []
        for key, writer in writers.items():
            try:
                await self._files.close(writer.fh)
            except Exception as exc:
                lost.append(f"{key}: {exc}")
        return lost

    async def path_mkdir(
        self, path: PurePosixPath, parents: bool, exist_ok: bool
    ) -> None:
        """Create a directory, keeping pathlib's flags.

        `parents` rides through to the backend op, which takes it;
        `exist_ok` is answered here, since the op has no such argument
        and backends differ on whether creating an existing directory
        raises at all. It forgives an existing directory only: a file
        at the target still raises, pathlib's own rule.

        Args:
            path (PurePosixPath): the directory to create.
            parents (bool): create missing ancestors too.
            exist_ok (bool): stay quiet when it already exists.
        """
        row = await self._row(path)
        if row is not None and not is_dir_row(row):
            raise guest_error(FsCondition.EEXIST, str(path))
        if row is not None:
            if exist_ok:
                return
            raise guest_error(FsCondition.EEXIST, str(path))
        files = self._files_for(path)
        with as_guest_error(str(path)):
            await files.mkdir(str(path), parents=parents)

    async def path_rmdir(self, path: PurePosixPath) -> None:
        files = self._files_for(path)
        await self._settle()
        with as_guest_error(str(path)):
            await files.rmdir(str(path))

    async def path_unlink(self, path: PurePosixPath) -> None:
        files = self._files_for(path)
        self._opened.clear()
        await self._settle()
        with as_guest_error(str(path)):
            await files.unlink(str(path))

    async def path_rename(
        self, path: PurePosixPath, target: PurePosixPath
    ) -> None:
        """Rename within one mount; across mounts it is EXDEV.

        The dispatcher picks the mount from the source alone, so the
        adapter refuses a pair on different mounts, and EXDEV is POSIX's
        answer for a rename across filesystems. Monty ships no `shutil`,
        so guest code writes the copy-and-delete fallback by hand, and
        the errno is what tells it to.

        Args:
            path (PurePosixPath): the source path.
            target (PurePosixPath): the destination path.
        """
        files = self._files_for(path)
        self._opened.clear()
        await self._settle()
        with as_guest_error(str(path), str(target)):
            await files.rename(str(path), str(target))
