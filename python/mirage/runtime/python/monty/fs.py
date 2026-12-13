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
import contextvars
import functools
import logging
import time as _time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import date, datetime, tzinfo
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any, ClassVar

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
from mirage.utils.remnants import entry_name
from mirage.utils.timezone import TZ_VAR, zone_from_env

if TYPE_CHECKING:
    from pydantic_monty import MontyFileHandle


logger = logging.getLogger(__name__)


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
    whole file and appends of each new write. So an open applies its
    mode's effect on the mount (``RuntimeFiles.open``, closed again at
    once) and nothing else, and each write after it ships only its own
    bytes.

    The callbacks are synchronous and the file API's hop waits on the
    loop, while Monty calls a handler on that loop and awaits a
    coroutine answer. So each call runs on a thread of the adapter's
    own (``_threads``), whose count caps the calls waiting on I/O at
    once.

    Args:
        files (RuntimeFiles | None): the execution's file API, built with
            ``RuntimeFiles.of(context)``; None outside a workspace, where
            every path is out of view.
        environ (dict[str, str]): the guest's environment.
    """

    # The threads a file call waits on the loop from, every instance's.
    # They are the adapter's own: a mount's I/O runs on the loop's
    # default executor (a disk read, a stat), so a call waiting there
    # would hold a thread the I/O it waits for needs, and once every
    # thread is held no call can finish.
    _threads: ClassVar[ThreadPoolExecutor] = ThreadPoolExecutor(
        thread_name_prefix="mirage-monty"
    )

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

    def __call__(
        self,
        *,
        name: str,
        args: tuple[Any, ...],
        kwargs: dict[str, Any],
        is_async: bool,
        **future: Any,
    ) -> Any:
        """Answer one OS call, on a thread when the engine awaits it.

        Args:
            name (str): the OS function the guest called.
            args (tuple[Any, ...]): its positional arguments.
            kwargs (dict[str, Any]): its keyword arguments.
            is_async (bool): whether the engine awaits a coroutine answer.
            future (Any): keywords a later engine adds.
        """
        if not is_async:
            return super().__call__(
                name=name, args=args, kwargs=kwargs, is_async=False, **future
            )
        return self._on_thread(
            functools.partial(
                super().__call__,
                name=name,
                args=args,
                kwargs=kwargs,
                is_async=False,
                **future,
            )
        )

    async def _on_thread(self, call: Callable[[], Any]) -> Any:
        """Answer a call from one of the adapter's threads, the caller's
        context variables with it, as ``asyncio.to_thread`` carries them.

        Args:
            call (Callable[[], Any]): the call, which waits on the loop.
        """
        return await asyncio.get_running_loop().run_in_executor(
            self._threads, contextvars.copy_context().run, call
        )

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

    def _row(self, path: PurePosixPath) -> VFSStat | None:
        if self._files is None:
            return None
        with as_guest_error(str(path)):
            return self._files.view_stat(str(path))

    def path_exists(self, path: PurePosixPath) -> bool:
        return self._row(path) is not None

    def path_is_file(self, path: PurePosixPath) -> bool:
        row = self._row(path)
        return row is not None and is_regular_row(row)

    def path_is_dir(self, path: PurePosixPath) -> bool:
        row = self._row(path)
        return row is not None and is_dir_row(row)

    def path_is_symlink(self, path: PurePosixPath) -> bool:
        """Whether the name plane holds a symlink at `path`, via readlink.

        Creation stays out of reach, because the engine has no symlink
        verb to serve.

        Args:
            path (PurePosixPath): the guest path to test.
        """
        if self._files is None:
            return False
        with as_guest_error(str(path)):
            try:
                self._files.readlink(str(path))
            except Exception as caught:
                if classify(caught) not in NOT_A_LINK:
                    raise
                return False
        return True

    def path_stat(self, path: PurePosixPath) -> Any:
        """The path's stat: the mount's own row, so a chmod shows.

        Args:
            path (PurePosixPath): the guest path to stat.
        """
        row = self._row(path)
        if row is None:
            raise guest_error(FsCondition.ENOENT, str(path))
        return stat_result(row)

    def path_iterdir(self, path: PurePosixPath) -> list[PurePosixPath]:
        files = self._structure(path)
        with as_guest_error(str(path)):
            entries = files.readdir(str(path), classify=False)
        return child_paths(path, [entry.path for entry in entries])

    def path_scan(
        self,
        path: PurePosixPath,
        *,
        max_depth: int | None,
        follow_symlinks: bool,
        **_glob: Any,
    ) -> list[tuple[str, bool, bool, bool]]:
        """The subtree under `path` in one call, for walk, scandir and glob.

        One listing per directory, each entry kinded by the stat that
        listing already made, so a walk costs what `find` costs instead
        of the three probes per entry monty's default asks. The glob's
        pattern is only a hint, since monty filters the tree itself. A
        directory below `path` that will not list reads as empty, as it
        does on monty's own mounts; a tree past SCAN_MAX_ENTRIES raises
        RuntimeError, because a walk would swallow an OSError.

        Args:
            path (PurePosixPath): the directory to scan, or a file to
                describe.
            max_depth (int | None): the deepest level to return, None
                for the whole tree.
            follow_symlinks (bool): descend into linked directories.
        """
        files = self._structure(path)
        root = self._row(path)
        if root is None:
            raise guest_error(FsCondition.ENOENT, str(path))
        tree = [
            (
                "",
                is_dir_row(root),
                is_regular_row(root),
                self.path_is_symlink(path),
            )
        ]
        if max_depth is None and follow_symlinks:
            max_depth = SCAN_LINK_DEPTH
        pending = [(path, "", 0)] if is_dir_row(root) else []
        while pending:
            directory, relative, depth = pending.pop()
            if max_depth is not None and depth >= max_depth:
                continue
            try:
                with as_guest_error(str(directory)):
                    rows = files.readdir(str(directory))
            except OSError as exc:
                if depth == 0:
                    raise
                logger.debug("monty scan: %s did not list: %s", directory, exc)
                continue
            for row in rows:
                name = entry_name(row.path)
                entry = f"{relative}/{name}" if relative else name
                is_dir, is_file = self._kind(files, directory / name, row)
                tree.append((entry, is_dir, is_file, row.is_link))
                if len(tree) > SCAN_MAX_ENTRIES:
                    raise RuntimeError(
                        f"directory scan exceeded {SCAN_MAX_ENTRIES} entries"
                    )
                if is_dir and (follow_symlinks or not row.is_link):
                    pending.append((directory / name, entry, depth + 1))
        return tree

    def _kind(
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
            reached = self._row(path)
        except OSError as exc:
            logger.debug("monty scan: %s did not stat: %s", path, exc)
            return False, False
        if reached is None:
            return False, False
        return is_dir_row(reached), is_regular_row(reached)

    def path_open(self, path: PurePosixPath, mode: str) -> MontyFileHandle:
        # Built first: a malformed mode must raise before any effect
        # lands on the mount.
        file_handle: type[MontyFileHandle] = (
            load_monty_module().MontyFileHandle
        )
        handle = file_handle(str(path), mode)
        files = self._files_for(path)
        parsed = parse_mode(mode)
        with as_guest_error(str(path)):
            fh = files.open(str(path), parsed)
            try:
                size = files.fstat(fh).size if parsed.append else 0
            finally:
                files.close(fh)
        if parsed.append:
            return file_handle(str(path), mode, position=size)
        return handle

    def path_read_text(self, path: PurePosixPath | MontyFileHandle) -> str:
        return self.path_read_bytes(path).decode()

    def path_read_bytes(self, path: PurePosixPath | MontyFileHandle) -> bytes:
        # Monty reads a file whole, read(1) included, so one past the
        # workspace's memory room is refused before it is fetched.
        target = path_from_arg(path)
        files = self._files_for(target)
        try:
            row = self._row(target)
        except OSError as exc:
            logger.debug("monty read: %s did not stat: %s", target, exc)
            row = None
        with as_guest_error(str(target)):
            check_memory(row.size if row is not None else 0)
            data = files.read(str(target))
            check_memory(len(data))
        return data

    def path_write_text(
        self, path: PurePosixPath | MontyFileHandle, data: str
    ) -> int:
        self.path_write_bytes(path, data.encode())
        return len(data)

    def path_write_bytes(
        self, path: PurePosixPath | MontyFileHandle, data: bytes
    ) -> int:
        target = path_from_arg(path)
        files = self._files_for(target)
        with as_guest_error(str(target)):
            files.write(str(target), bytes(data))
        return len(data)

    def path_append_text(
        self, path: PurePosixPath | MontyFileHandle, data: str
    ) -> int:
        self.path_append_bytes(path, data.encode())
        return len(data)

    def path_append_bytes(
        self, path: PurePosixPath | MontyFileHandle, data: bytes
    ) -> int:
        """Send only the appended bytes; monty hands an append nothing else.

        Re-sending everything written so far turns a write loop
        quadratic, so a mount with its own append op carries just these
        bytes, and the adapter falls back to a whole-file write only for
        the mount without one.

        Args:
            path (PurePosixPath | MontyFileHandle): the file.
            data (bytes): only the newly appended bytes.
        """
        target = path_from_arg(path)
        files = self._files_for(target)
        with as_guest_error(str(target)):
            files.append(str(target), bytes(data))
        return len(data)

    def path_write_bytes_at(
        self, path: PurePosixPath | MontyFileHandle, offset: int, data: bytes
    ) -> int:
        """Write only these bytes, where monty says they go.

        Monty hands a binary write its position and nothing else, and
        resending the file for each turns a write loop quadratic. So
        does a positioned write on a mount with no op for one, which
        reads and rewrites the file: bytes that start at the end go as
        an append, which more mounts carry as these bytes alone. Bytes
        that start past the end are refused, as the engine asks, or one
        byte at a huge offset would grow the file by the whole offset;
        an empty write lands nowhere, so it is never refused for where
        it starts.

        Args:
            path (PurePosixPath | MontyFileHandle): the file.
            offset (int): where the bytes go.
            data (bytes): the bytes to write there.
        """
        target = path_from_arg(path)
        files = self._files_for(target)
        mode = replace(parse_mode("wb"), truncate=False, create=False)
        with as_guest_error(str(target)):
            fh = files.open(str(target), mode)
            try:
                size = files.fstat(fh).size
                if data and offset < size:
                    files.pwrite(fh, offset, bytes(data))
            finally:
                files.close(fh)
            if data and offset == size:
                files.append(str(target), bytes(data))
        if data and offset > size:
            raise ValueError("write offset is past the end of the file")
        return len(data)

    def path_mkdir(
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
        row = self._row(path)
        if row is not None and not is_dir_row(row):
            raise guest_error(FsCondition.EEXIST, str(path))
        if row is not None:
            if exist_ok:
                return
            raise guest_error(FsCondition.EEXIST, str(path))
        files = self._files_for(path)
        with as_guest_error(str(path)):
            files.mkdir(str(path), parents=parents)

    def path_rmdir(self, path: PurePosixPath) -> None:
        files = self._files_for(path)
        with as_guest_error(str(path)):
            files.rmdir(str(path))

    def path_unlink(self, path: PurePosixPath) -> None:
        files = self._files_for(path)
        with as_guest_error(str(path)):
            files.unlink(str(path))

    def path_rename(self, path: PurePosixPath, target: PurePosixPath) -> None:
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
        with as_guest_error(str(path), str(target)):
            files.rename(str(path), str(target))
