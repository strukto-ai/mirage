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
import errno
import functools
import logging
import posixpath
import struct
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Literal

from mirage.errors.fs import enoent, enotdir
from mirage.errors.wasi import errno_for
from mirage.runtime.files import Descriptor
from mirage.runtime.handles import ChunkedHandle, FileTable
from mirage.runtime.handles.mode import OpenMode
from mirage.runtime.stat import PosixStat, posix_stat
from mirage.runtime.types import VFSStat
from mirage.runtime.wasm.constants import (
    FDFLAG_APPEND,
    FST_ATIM,
    FST_ATIM_NOW,
    FST_MTIM,
    FST_MTIM_NOW,
    FT_CHR,
    FT_DIR,
    FT_REG,
    HOST_FD,
    LOOKUP_SYMLINK_FOLLOW,
    OFLAG_CREAT,
    OFLAG_DIRECTORY,
    OFLAG_EXCL,
    OFLAG_TRUNC,
    RIGHT_FD_READ,
    RIGHT_FD_WRITE,
    TERMINATION_SHIM,
)
from mirage.runtime.wasm.errors import (
    EBADF,
    EINVAL,
    EIO,
    ELOOP,
    ENOENT,
    ENOTDIR,
    EPIPE,
    ESPIPE,
    LINK_REFUSAL,
    OK,
)
from mirage.runtime.wasm.files import WasiFiles
from mirage.runtime.wasm.list import pack_dirent
from mirage.runtime.wasm.loader import Func, FuncType, ValType, wasmtime
from mirage.runtime.wasm.slab import install_slab_lock
from mirage.runtime.wasm.stat import (
    filetype_of,
    pack_fdstat,
    pack_filestat,
    pack_prestat,
)
from mirage.shell.constants import INTERRUPTED_STATUS
from mirage.utils.clock import system_now
from mirage.utils.dates import timestamp_iso
from mirage.utils.path import owner_prefix
from mirage.utils.stat_view import CHAR_MODE

logger = logging.getLogger(__name__)

FdKind = Literal["stdin", "stdout", "stderr", "dir", "file", "host"]


def unpack_iovs(raw: bytes, count: int) -> list[tuple[int, int]]:
    """Decode an iovec array into (pointer, length) pairs.

    Args:
        raw (bytes): the iovec array bytes read from guest memory.
        count (int): number of iovec records.
    """
    return [struct.unpack_from("<II", raw, i * 8) for i in range(count)]


def pack_u32(value: int) -> bytes:
    return struct.pack("<I", value)


def pack_u64(value: int) -> bytes:
    return struct.pack("<Q", value)


def _stamp(
    fst_flags: int, set_bit: int, now_bit: int, value: int, now: float
) -> str | None:
    """One utimensat stamp as ISO text, None when the call omits it.

    preview1 splits each of the two stamps into "write the argument" and
    "write the host clock" bits, and neither set is UTIME_OMIT: leave
    that field alone.

    Args:
        fst_flags (int): the call's fstflags bag.
        set_bit (int): the FST_*TIM bit for this stamp.
        now_bit (int): the FST_*TIM_NOW bit for this stamp.
        value (int): the argument's epoch nanoseconds.
        now (float): the host clock, read once for both stamps.
    """
    if fst_flags & now_bit:
        return timestamp_iso(now)
    if fst_flags & set_bit:
        return timestamp_iso(value / 1_000_000_000)
    return None


def _call_guarded(
    fn: Callable[..., int], caller: "wasmtime.Caller", *args: int
) -> int:
    """Run a preview1 host function, mapping every failure to a guest errno.

    Filesystem-shaped exceptions get their own errno. Anything else, a
    backend's upstream error on one record most often, is EIO: a
    syscall has no other channel to say it failed, and trapping instead
    killed the whole run over one file the guest could have skipped.
    The TypeScript hosts answer the same (quickjs's ``errnoFor``,
    pyodide's read-through) and so does the FUSE classifier.

    Args:
        fn (Callable): bound WasiFs method for one preview1 import.
        caller (wasmtime.Caller): wasmtime caller for guest memory access.
    """
    try:
        return fn(caller, *args)
    except (OSError, ValueError, NotImplementedError) as exc:
        return errno_for(exc)
    except Exception as exc:
        logger.debug("wasi host call failed: %r", exc)
        return EIO


def _open_mode(oflags: int, rights_base: int, fdflags: int) -> OpenMode:
    """The open facts preview1 spells as oflags, rights and fdflags.

    Only the write right lets the descriptor write, as open(2)'s access
    mode does: a read-only open that creates hands out a file that only
    reads.

    Args:
        oflags (int): the open's oflags bag.
        rights_base (int): the rights the guest asked for.
        fdflags (int): the descriptor flags.
    """
    create = bool(oflags & OFLAG_CREAT)
    writable = bool(rights_base & RIGHT_FD_WRITE)
    return OpenMode(
        readable=bool(rights_base & RIGHT_FD_READ),
        writable=writable,
        truncate=writable and bool(oflags & OFLAG_TRUNC),
        append=bool(fdflags & FDFLAG_APPEND),
        create=create,
        exclusive=create and bool(oflags & OFLAG_EXCL),
        binary=True,
    )


@dataclass(slots=True)
class FdEntry:
    """One guest fd: a directory, a stdio stream, or a file.

    Args:
        kind (FdKind): which of the five fd shapes this is.
        file (Descriptor | None): a mount file, open on the run's core,
            which holds what it read and wrote; None otherwise.
        local (ChunkedHandle | None): bytes it only reads that are no
            mount's, an interpreter build file's; None otherwise.
        pipe (Callable[[int], bytes] | None): stdin's reader, one
            read(2) of the run's input: what has arrived, up to the size
            asked, and b"" at its end; None otherwise.
        pos (int): where the next read of ``local`` starts.
        path (str): guest path, for dirs and build files.
        preopen (bool): the preopened root dir, which close refuses.
        dirents (list[tuple[str, int]] | None): a dir fd's cached
            listing, filled on the first fd_readdir.
        opened (str): the path it was opened at, which its inode number
            comes from however the file is renamed since.
        readable (bool): its open asked to read.
    """

    kind: FdKind
    file: Descriptor | None = None
    local: ChunkedHandle | None = None
    pipe: Callable[[int], bytes] | None = None
    pos: int = 0
    path: str = ""
    preopen: bool = False
    dirents: list[tuple[str, int]] | None = None
    opened: str = ""
    readable: bool = True

    def read(self, size: int) -> bytes:
        """Read from the position, advancing it.

        Args:
            size (int): byte budget.
        """
        if self.file is not None:
            return self.file.read(size)
        if self.pipe is not None:
            return self.pipe(size) if size > 0 else b""
        if self.local is None:
            return b""
        chunk = self.local.pread(self.pos, size)
        self.pos += len(chunk)
        return chunk

    def pread(self, offset: int, size: int) -> bytes:
        """Read at an explicit offset without moving the position.

        Args:
            offset (int): byte offset to read from.
            size (int): byte budget.
        """
        if self.file is not None:
            return self.file.pread(offset, size)
        if self.local is None:
            return b""
        return self.local.pread(offset, size)

    @property
    def position(self) -> int:
        """Where the next read or write lands."""
        return self.file.pos if self.file is not None else self.pos

    @property
    def size(self) -> int:
        """The file's length, what was written and not landed counted."""
        if self.file is not None:
            return self.file.size
        return 0 if self.local is None else self.local.size

    def seek(self, offset: int, whence: int) -> int | None:
        """Move the position, POSIX whence numbering; None when the
        whence is unknown or the target negative.

        Args:
            offset (int): displacement from the whence base.
            whence (int): 0 from the start, 1 from the position, 2 from
                the end.
        """
        if self.file is not None:
            return self.file.seek(offset, whence)
        base = {0: 0, 1: self.pos, 2: self.size}.get(whence)
        if base is None or base + offset < 0:
            return None
        self.pos = base + offset
        return self.pos


class WasiFs:
    """Preview1 filesystem host functions over the files a WASI guest reaches.

    One instance per run: owns the guest fd table (stdin/stdout/stderr
    plus one preopen at "/"), keeps each open file's writes until its
    close (or the guest's exit), and translates the preview1 ABI
    (iovecs, filestats, dirents) for those files. Installed over the
    linker's native WASI so only filesystem imports are shadowed;
    clocks, args, env, and randomness stay native.

    Args:
        fs (WasiFiles): the files the guest sees.
        stdin (Callable[[int], bytes] | None): reads the guest's input as
            a pipe does, as it reads it; None gives it none.
        cancelled (threading.Event | None): set once the run is
            cancelled.
        output (Callable[[bytes], None]): takes each stdout write as
            the guest makes it, the guest waiting until it is taken.
        errors (Callable[[bytes], None]): the same for stderr.
        ask (Callable[[bytes], bytes] | None): answers each line the
            guest writes to ``HOST_FD``, the guest waiting for the
            answer, which it reads back as one line; None gives it
            no such descriptor.
        room (int | None): the bytes the host keeps for that descriptor,
            a line not ended yet and answers not read yet together, the
            run's memory cap; past it a write fails EFBIG. None for no
            cap.
    """

    def __init__(
        self,
        fs: WasiFiles,
        stdin: Callable[[int], bytes] | None,
        cancelled: threading.Event | None = None,
        *,
        output: Callable[[bytes], None],
        errors: Callable[[bytes], None],
        ask: Callable[[bytes], bytes] | None = None,
        room: int | None = None,
    ) -> None:
        self._cancelled = cancelled or threading.Event()
        self._fs = fs
        # The run's mount prefixes, read at the first stat, which name a
        # file's device.
        self._mounts: list[str] | None = None
        self._output = output
        self._errors = errors
        self._ask = ask
        self._room = room
        self._asking = b""
        self._answers = b""
        self.exit_code: int | None = None
        self._memory: "wasmtime.Memory | None" = None
        self._fds: FileTable[FdEntry] = FileTable(first_id=4)
        self._fds.set(
            0, FdEntry(kind="stdin", pipe=stdin or (lambda size: b""))
        )
        self._fds.set(1, FdEntry(kind="stdout"))
        self._fds.set(2, FdEntry(kind="stderr"))
        self._fds.set(3, FdEntry(kind="dir", path="/", preopen=True))
        if ask is not None:
            self._fds.set(HOST_FD, FdEntry(kind="host", pipe=self._answered))

    def _asked(self, data: bytes) -> None:
        """Take what the guest wrote to its host descriptor, asking
        the host each line it completes.

        Args:
            data (bytes): the bytes of one write.

        Raises:
            OSError: EFBIG, the write, or an answer one of its lines
                got, would take what the host keeps past its room; that
                answer and the lines after it are dropped.
        """
        assert self._ask is not None
        held = len(self._asking) + len(data) + len(self._answers)
        if self._room is not None and held > self._room:
            self._asking = b""
            raise OSError(errno.EFBIG, "host descriptor is full")
        *lines, self._asking = (self._asking + data).split(b"\n")
        for line in lines:
            answer = self._ask(line) + b"\n"
            held = len(self._asking) + len(self._answers) + len(answer)
            if self._room is not None and held > self._room:
                self._asking = b""
                raise OSError(errno.EFBIG, "host descriptor is full")
            self._answers += answer

    def _answered(self, size: int) -> bytes:
        """Hand the guest the answers it has not read yet.

        Args:
            size (int): byte budget.
        """
        taken, self._answers = self._answers[:size], self._answers[size:]
        return taken

    def proc_exit(self, caller: "wasmtime.Caller", code: int) -> None:
        self.exit_code = code & 255

    def clock_time_get(
        self,
        caller: "wasmtime.Caller",
        clock: int,
        precision: int,
        result: int,
    ) -> int:
        if clock not in (0, 1):
            return EINVAL
        now = (
            round(system_now() * 1_000_000_000)
            if clock == 0
            else time.monotonic_ns()
        )
        self._store(caller, result, struct.pack("<Q", now))
        return OK

    def clock_res_get(
        self, caller: "wasmtime.Caller", clock: int, result: int
    ) -> int:
        if clock not in (0, 1):
            return EINVAL
        info = time.get_clock_info("time" if clock == 0 else "monotonic")
        resolution = max(1, round(info.resolution * 1_000_000_000))
        self._store(caller, result, struct.pack("<Q", resolution))
        return OK

    def poll_oneoff(
        self,
        caller: "wasmtime.Caller",
        incoming: int,
        outgoing: int,
        count: int,
        nevents: int,
    ) -> int:
        if count <= 0:
            return EINVAL
        subscriptions = self._load(caller, incoming, count * 48)
        if len(subscriptions) != count * 48:
            return EINVAL
        now = time.monotonic_ns()
        events: list[tuple[int, bytes]] = []
        for offset in range(0, len(subscriptions), 48):
            userdata = struct.unpack_from("<Q", subscriptions, offset)[0]
            kind = subscriptions[offset + 8]
            error, nbytes, deadline = OK, 0, now
            if kind == 0:
                clock = struct.unpack_from("<I", subscriptions, offset + 16)[0]
                timeout = struct.unpack_from("<Q", subscriptions, offset + 24)[
                    0
                ]
                flags = struct.unpack_from("<H", subscriptions, offset + 40)[0]
                if clock not in (0, 1) or flags & ~1:
                    error = EINVAL
                else:
                    remaining = timeout
                    if flags & 1:
                        remaining -= (
                            round(system_now() * 1_000_000_000)
                            if clock == 0
                            else now
                        )
                    deadline = now + max(0, remaining)
            elif kind in (1, 2):
                fd = struct.unpack_from("<I", subscriptions, offset + 16)[0]
                entry = self._fds.get(fd)
                if entry is None or entry.kind == "dir":
                    error = EBADF
                elif kind == 1:
                    if (
                        entry.file is None
                        and entry.local is None
                        and entry.pipe is None
                    ) or not entry.readable:
                        error = EBADF
                    else:
                        nbytes = max(0, entry.size - entry.position)
                elif entry.kind == "stdin" or (
                    entry.kind == "file"
                    and (entry.file is None or not entry.file.mode.writable)
                ):
                    error = EBADF
            else:
                return EINVAL
            event = struct.pack("<QHB5xQH6x", userdata, error, kind, nbytes, 0)
            events.append((deadline, event))
        delay = max(
            0, min(deadline for deadline, _ in events) - time.monotonic_ns()
        )
        if self._cancelled.wait(delay / 1_000_000_000):
            self.exit_code = INTERRUPTED_STATUS
            return -1
        now = time.monotonic_ns()
        ready = [event for deadline, event in events if deadline <= now]
        self._store(caller, outgoing, b"".join(ready))
        self._store(caller, nevents, pack_u32(len(ready)))
        return OK

    # -- guest memory -----------------------------------------------------

    def _mem(self, caller: "wasmtime.Caller") -> "wasmtime.Memory":
        if self._memory is None:
            memory = caller.get("memory")
            if not isinstance(memory, wasmtime.Memory):
                raise ValueError("wasm module exports no memory")
            self._memory = memory
        return self._memory

    def _load(self, caller: "wasmtime.Caller", ptr: int, n: int) -> bytes:
        return bytes(self._mem(caller).read(caller, ptr, ptr + n))

    def _store(self, caller: "wasmtime.Caller", ptr: int, data: bytes) -> None:
        self._mem(caller).write(caller, data, ptr)

    def _iovs(
        self, caller: "wasmtime.Caller", ptr: int, count: int
    ) -> list[tuple[int, int]]:
        return unpack_iovs(self._load(caller, ptr, count * 8), count)

    def _path_arg(
        self, caller: "wasmtime.Caller", dirfd: int, ptr: int, length: int
    ) -> str | None:
        entry = self._fds.get(dirfd)
        if entry is None or entry.kind != "dir":
            return None
        rel = self._load(caller, ptr, length).decode()
        if not rel:
            raise enoent(rel)
        base = entry.path
        joined = rel if rel.startswith("/") else posixpath.join(base, rel)
        parts = joined.split("/")
        for index, part in enumerate(parts):
            if part in (".", "..") and index > 1:
                ancestor = "/".join(parts[:index])
                if not self._fs.stat(ancestor).is_dir:
                    raise enotdir(ancestor)
        normed = posixpath.normpath(self._fs.walked(joined, follow=False))
        if joined.endswith(("/", "/.")) and normed != "/":
            row = self._fs.stat_or_none(normed)
            if row is not None and not row.is_dir:
                raise enotdir(joined)
        lexical = posixpath.normpath(joined)
        requested = joined if ".." in parts and normed != lexical else lexical
        if joined.endswith(("/", "/.")) and requested != "/":
            requested = requested.rstrip("/") + "/"
        return requested if requested.startswith("/") else "/" + requested

    # -- fd lookups -------------------------------------------------------

    def _readable(self, fd: int) -> FdEntry | None:
        """The entry under `fd` when it reads: a file's, or stdin.

        Args:
            fd (int): the guest fd.
        """
        entry = self._fds.get(fd)
        if entry is None or entry.kind not in ("file", "stdin", "host"):
            return None
        return entry if entry.readable else None

    def _writer(self, fd: int) -> Descriptor | None:
        """The mount file under `fd` when its open asked to write.

        Args:
            fd (int): the guest fd.
        """
        entry = self._fds.get(fd)
        if entry is None or entry.file is None:
            return None
        return entry.file if entry.file.mode.writable else None

    # -- prestat ----------------------------------------------------------

    def fd_prestat_get(
        self, caller: "wasmtime.Caller", fd: int, buf: int
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None or not entry.preopen:
            return EBADF
        self._store(caller, buf, pack_prestat(len(entry.path.encode())))
        return OK

    def fd_prestat_dir_name(
        self, caller: "wasmtime.Caller", fd: int, ptr: int, length: int
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None or not entry.preopen:
            return EBADF
        self._store(caller, ptr, entry.path.encode()[:length])
        return OK

    # -- open/close -------------------------------------------------------

    def path_open(
        self,
        caller: "wasmtime.Caller",
        dirfd: int,
        dirflags: int,
        ptr: int,
        length: int,
        oflags: int,
        rights_base: int,
        _rights_inherit: int,
        fdflags: int,
        out: int,
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        if not dirflags & LOOKUP_SYMLINK_FOLLOW:
            row = self._fs.stat_or_none(path, nofollow=True)
            if row is not None and row.is_link:
                return ELOOP
        if oflags & OFLAG_DIRECTORY:
            st = self._fs.stat_or_none(path)
            if st is None:
                return ENOENT
            if not st.is_dir:
                return ENOTDIR
            return self._open_dir(caller, path, out)
        mode = _open_mode(oflags, rights_base, fdflags)
        try:
            file = self._fs.open(path, mode)
        except IsADirectoryError:
            # POSIX opens a directory read-only without O_DIRECTORY too;
            # only a mode that would write refuses it.
            if mode.writable:
                raise
            return self._open_dir(caller, path, out)
        if file is not None:
            entry = FdEntry(
                kind="file", file=file, opened=path, readable=mode.readable
            )
        else:
            # The interpreter's own file, read where it is.
            row = self._fs.stat(path)
            if row.is_dir:
                return self._open_dir(caller, path, out)
            entry = FdEntry(
                kind="file",
                local=ChunkedHandle(
                    path=path,
                    size=row.size,
                    fetch=lambda offset, size: self._fs.read(
                        path, offset=offset, size=size
                    ),
                ),
                path=path,
                opened=path,
                readable=mode.readable,
            )
        fd = self._fds.add(entry)
        self._store(caller, out, pack_u32(fd))
        return OK

    def _open_dir(self, caller: "wasmtime.Caller", path: str, out: int) -> int:
        fd = self._fds.add(FdEntry(kind="dir", path=path))
        self._store(caller, out, pack_u32(fd))
        return OK

    def fd_close(self, caller: "wasmtime.Caller", fd: int) -> int:
        entry = self._fds.get(fd)
        if entry is None or entry.preopen:
            return EBADF
        self._fds.pop(fd)
        if entry.file is not None:
            entry.file.close()
        return OK

    def close_all(self) -> list[str]:
        """Send what every file the guest left open still owes the mount.

        A process's writes are in its files whether or not it closed
        them, so the guest's exit flushes each open file the way a
        close would. One that fails does not stop the rest.

        Returns:
            list[str]: one line per file whose writes could not land.
        """
        failures: list[str] = []
        for entry in list(self._fds.values()):
            file, entry.file = entry.file, None
            if file is None:
                continue
            try:
                file.close()
            except (OSError, ValueError, NotImplementedError) as exc:
                failures.append(f"{entry.opened}: {exc}")
        return failures

    def fd_renumber(self, caller: "wasmtime.Caller", fd: int, to: int) -> int:
        entry = self._fds.get(fd)
        if entry is None or fd == to:
            return EBADF if entry is None else OK
        self.fd_close(caller, to)
        self._fds.pop(fd)
        self._fds.set(to, entry)
        return OK

    # -- read/write/seek --------------------------------------------------

    def _scatter(
        self,
        caller: "wasmtime.Caller",
        vectors: list[tuple[int, int]],
        data: bytes,
        nread: int,
    ) -> int:
        total = 0
        for bptr, blen in vectors:
            chunk = data[total : total + blen]
            if chunk:
                self._store(caller, bptr, chunk)
            total += len(chunk)
            if len(chunk) < blen:
                break
        self._store(caller, nread, pack_u32(total))
        return OK

    def fd_read(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        iovs: int,
        count: int,
        nread: int,
    ) -> int:
        entry = self._readable(fd)
        if entry is None:
            return EBADF
        vectors = self._iovs(caller, iovs, count)
        data = entry.read(sum(length for _, length in vectors))
        return self._scatter(caller, vectors, data, nread)

    def fd_pread(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        iovs: int,
        count: int,
        offset: int,
        nread: int,
    ) -> int:
        entry = self._readable(fd)
        if entry is None or entry.kind != "file":
            return EBADF
        vectors = self._iovs(caller, iovs, count)
        data = entry.pread(offset, sum(length for _, length in vectors))
        return self._scatter(caller, vectors, data, nread)

    def fd_write(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        iovs: int,
        count: int,
        nwritten: int,
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None:
            return EBADF
        total = 0
        for bptr, blen in self._iovs(caller, iovs, count):
            data = self._load(caller, bptr, blen)
            if entry.kind in ("stdout", "stderr"):
                stdout = entry.kind == "stdout"
                sink = self._output if stdout else self._errors
                try:
                    sink(data)
                except Exception as exc:
                    logger.debug("guest %s closed: %r", entry.kind, exc)
                    return EPIPE
            elif entry.kind == "file":
                if entry.file is None or not entry.file.mode.writable:
                    return EBADF
                entry.file.write(data)
            elif entry.kind == "host":
                self._asked(data)
            else:
                return EINVAL
            total += blen
        self._store(caller, nwritten, pack_u32(total))
        return OK

    def fd_pwrite(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        iovs: int,
        count: int,
        offset: int,
        nwritten: int,
    ) -> int:
        file = self._writer(fd)
        if file is None:
            return EBADF
        total, pos = 0, offset
        for bptr, blen in self._iovs(caller, iovs, count):
            data = self._load(caller, bptr, blen)
            file.pwrite(pos, data)
            pos += blen
            total += blen
        self._store(caller, nwritten, pack_u32(total))
        return OK

    def fd_seek(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        offset: int,
        whence: int,
        out: int,
    ) -> int:
        if fd in (0, 1, 2, HOST_FD):
            return ESPIPE
        entry = self._fds.get(fd)
        if entry is None or entry.kind != "file":
            return EBADF
        # preview1's WHENCE_* numbering is POSIX's 0/1/2, which seek speaks.
        pos = entry.seek(offset, whence)
        if pos is None:
            return EINVAL
        self._store(caller, out, pack_u64(pos))
        return OK

    def fd_tell(self, caller: "wasmtime.Caller", fd: int, out: int) -> int:
        if fd in (0, 1, 2, HOST_FD):
            return ESPIPE
        entry = self._fds.get(fd)
        if entry is None or entry.kind != "file":
            return EBADF
        self._store(caller, out, pack_u64(entry.position))
        return OK

    # -- stat -------------------------------------------------------------

    def fd_fdstat_get(
        self, caller: "wasmtime.Caller", fd: int, buf: int
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None:
            return EBADF
        filetype = {"dir": FT_DIR, "file": FT_REG}.get(entry.kind, FT_CHR)
        self._store(caller, buf, pack_fdstat(filetype))
        return OK

    def _posix(self, row: VFSStat, path: str) -> PosixStat:
        """The stat every runtime shares for one row, its device the mount
        the file is on.

        Args:
            row (VFSStat): the mount's row.
            path (str): the path that names the inode when the row names
                none.
        """
        if self._mounts is None:
            self._mounts = self._fs.prefixes()
        named = row.name or path
        return posix_stat(row, path, owner_prefix(self._mounts, named) or "/")

    def fd_filestat_get(
        self, caller: "wasmtime.Caller", fd: int, buf: int
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None:
            return EBADF
        if entry.kind == "file":
            file = entry.file
            if file is None:
                posix = self._posix(self._fs.stat(entry.path), entry.opened)
            else:
                # The core's row, its size the handle's, which counts what
                # it wrote and has not landed.
                posix = self._posix(
                    file.files.wait(file.files.fstat(file.fh)),
                    file.inode or file.opened,
                )
                if file.files.unlinked(file.fh):
                    posix = dataclasses.replace(posix, nlink=0)
            packed = pack_filestat(posix, FT_REG)
        elif entry.kind == "dir":
            st = self._fs.stat(entry.path)
            packed = pack_filestat(self._posix(st, entry.path), FT_DIR)
        else:
            stream = VFSStat(size=0, is_dir=False, mode=CHAR_MODE)
            packed = pack_filestat(
                posix_stat(stream, f"/dev/fd/{fd}", "/"), FT_CHR
            )
        self._store(caller, buf, packed)
        return OK

    def path_filestat_get(
        self,
        caller: "wasmtime.Caller",
        dirfd: int,
        flags: int,
        ptr: int,
        length: int,
        buf: int,
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        # The follow bit is how a guest spells stat versus lstat, so it
        # is read rather than ignored: without it every link answered as
        # its target and os.path.islink was always False.
        follow = bool(flags & LOOKUP_SYMLINK_FOLLOW) or path.endswith("/")
        st = self._fs.stat(path) if follow else self._fs.lstat(path)
        if path.endswith("/") and not st.is_dir:
            return ENOTDIR
        packed = pack_filestat(self._posix(st, path), filetype_of(st))
        self._store(caller, buf, packed)
        return OK

    def fd_filestat_set_size(
        self, caller: "wasmtime.Caller", fd: int, size: int
    ) -> int:
        file = self._writer(fd)
        if file is None:
            return EBADF
        file.truncate(size)
        return OK

    # -- readdir ----------------------------------------------------------

    def fd_readdir(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        buf: int,
        buf_len: int,
        cookie: int,
        used: int,
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None or entry.kind != "dir":
            return EBADF
        if entry.dirents is None:
            entry.dirents = self._fs.readdir(entry.path)
        out = bytearray()
        i = cookie
        while i < len(entry.dirents) and len(out) < buf_len:
            name, filetype = entry.dirents[i]
            record = pack_dirent(i, name.encode(), filetype)
            out += record[: buf_len - len(out)]
            i += 1
        self._store(caller, buf, bytes(out))
        self._store(caller, used, pack_u32(len(out)))
        return OK

    # -- fs mutation ------------------------------------------------------

    def path_unlink_file(
        self, caller: "wasmtime.Caller", dirfd: int, ptr: int, length: int
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        self._fs.unlink(path)
        return OK

    def path_create_directory(
        self, caller: "wasmtime.Caller", dirfd: int, ptr: int, length: int
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        self._fs.mkdir(path)
        return OK

    def path_remove_directory(
        self, caller: "wasmtime.Caller", dirfd: int, ptr: int, length: int
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        self._fs.rmdir(path)
        return OK

    def path_rename(
        self,
        caller: "wasmtime.Caller",
        dirfd: int,
        ptr: int,
        length: int,
        dst_dirfd: int,
        dst_ptr: int,
        dst_length: int,
    ) -> int:
        src = self._path_arg(caller, dirfd, ptr, length)
        dst = self._path_arg(caller, dst_dirfd, dst_ptr, dst_length)
        if src is None or dst is None:
            return EBADF
        self._fs.rename(src, dst)
        return OK

    # -- stubs and no-ops -------------------------------------------------

    def fd_advise(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        offset: int,
        length: int,
        advice: int,
    ) -> int:
        return OK

    def fd_datasync(self, caller: "wasmtime.Caller", fd: int) -> int:
        return self.fd_sync(caller, fd)

    def fd_sync(self, caller: "wasmtime.Caller", fd: int) -> int:
        entry = self._fds.get(fd)
        if entry is None:
            return EBADF
        if entry.file is not None:
            entry.file.land()
        return OK

    def fd_fdstat_set_flags(
        self, caller: "wasmtime.Caller", fd: int, flags: int
    ) -> int:
        return OK

    def _set_times(
        self, path: str, atim: int, mtim: int, fst_flags: int, nofollow: bool
    ) -> None:
        """Store the stamps a utimensat-shaped call selects.

        Args:
            path (str): guest-absolute path.
            atim (int): the access time argument, epoch nanoseconds.
            mtim (int): the modification time argument.
            fst_flags (int): which stamps to write, and from where.
            nofollow (bool): stamp a trailing link itself.
        """
        now = system_now()
        atime = _stamp(fst_flags, FST_ATIM, FST_ATIM_NOW, atim, now)
        mtime = _stamp(fst_flags, FST_MTIM, FST_MTIM_NOW, mtim, now)
        if atime is None and mtime is None:
            # No stamp selected is a no-op, not an error: utimensat(2)
            # with two UTIME_OMIT values does nothing and succeeds.
            return
        self._fs.setattr(path, atime=atime, mtime=mtime, nofollow=nofollow)

    def fd_filestat_set_times(
        self,
        caller: "wasmtime.Caller",
        fd: int,
        atim: int,
        mtim: int,
        flags: int,
    ) -> int:
        entry = self._fds.get(fd)
        if entry is None or entry.kind not in ("file", "dir"):
            return EBADF
        # Writes any fd on the file still owes land first (the core sees
        # to it), or landing them at a close would stamp over the times
        # set here (cp -p).
        path = entry.path if entry.file is None else entry.file.path
        self._set_times(path, atim, mtim, flags, nofollow=False)
        return OK

    def path_filestat_set_times(
        self,
        caller: "wasmtime.Caller",
        dirfd: int,
        flags: int,
        ptr: int,
        length: int,
        atim: int,
        mtim: int,
        fst_flags: int,
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        self._set_times(
            path,
            atim,
            mtim,
            fst_flags,
            nofollow=not (flags & LOOKUP_SYMLINK_FOLLOW),
        )
        return OK

    def path_readlink(
        self,
        caller: "wasmtime.Caller",
        dirfd: int,
        ptr: int,
        length: int,
        buf: int,
        buf_len: int,
        used: int,
    ) -> int:
        path = self._path_arg(caller, dirfd, ptr, length)
        if path is None:
            return EBADF
        raw = self._fs.readlink(path).encode()[:buf_len]
        self._store(caller, buf, raw)
        # preview1 truncates rather than refusing a short buffer, and
        # reports what it wrote; a guest that wants the whole target
        # retries with a bigger one, which is what wasi-libc does.
        self._store(caller, used, pack_u32(len(raw)))
        return OK

    def path_link(
        self,
        caller: "wasmtime.Caller",
        _old_dirfd: int,
        _old_flags: int,
        old_ptr: int,
        old_length: int,
        _new_dirfd: int,
        new_ptr: int,
        new_length: int,
    ) -> int:
        # A hard link is a second name for one inode, and nothing above
        # a mount holds that. Which refusal that is is decided once for
        # every surface, not here; see errors.LINK_REFUSAL.
        return LINK_REFUSAL

    def path_symlink(
        self,
        caller: "wasmtime.Caller",
        old_ptr: int,
        old_length: int,
        dirfd: int,
        new_ptr: int,
        new_length: int,
    ) -> int:
        # The old_* pair is the target string, not a path to resolve:
        # a link stores what was typed, so it is read straight out of
        # guest memory and never joined against a preopen.
        target = self._load(caller, old_ptr, old_length).decode()
        path = self._path_arg(caller, dirfd, new_ptr, new_length)
        if path is None:
            return EBADF
        self._fs.symlink(path, target)
        return OK


def _spec() -> dict[str, tuple[list[Any], list[Any]]]:
    i32, i64 = ValType.i32(), ValType.i64()
    return {
        "proc_exit": ([i32], []),
        "clock_time_get": ([i32, i64, i32], [i32]),
        "clock_res_get": ([i32, i32], [i32]),
        "poll_oneoff": ([i32, i32, i32, i32], [i32]),
        "fd_advise": ([i32, i64, i64, i32], [i32]),
        "fd_close": ([i32], [i32]),
        "fd_datasync": ([i32], [i32]),
        "fd_fdstat_get": ([i32, i32], [i32]),
        "fd_fdstat_set_flags": ([i32, i32], [i32]),
        "fd_filestat_get": ([i32, i32], [i32]),
        "fd_filestat_set_size": ([i32, i64], [i32]),
        "fd_filestat_set_times": ([i32, i64, i64, i32], [i32]),
        "fd_pread": ([i32, i32, i32, i64, i32], [i32]),
        "fd_prestat_get": ([i32, i32], [i32]),
        "fd_prestat_dir_name": ([i32, i32, i32], [i32]),
        "fd_pwrite": ([i32, i32, i32, i64, i32], [i32]),
        "fd_read": ([i32, i32, i32, i32], [i32]),
        "fd_readdir": ([i32, i32, i32, i64, i32], [i32]),
        "fd_renumber": ([i32, i32], [i32]),
        "fd_seek": ([i32, i64, i32, i32], [i32]),
        "fd_sync": ([i32], [i32]),
        "fd_tell": ([i32, i32], [i32]),
        "fd_write": ([i32, i32, i32, i32], [i32]),
        "path_create_directory": ([i32, i32, i32], [i32]),
        "path_filestat_get": ([i32, i32, i32, i32, i32], [i32]),
        "path_filestat_set_times": (
            [i32, i32, i32, i32, i64, i64, i32],
            [i32],
        ),
        "path_link": ([i32, i32, i32, i32, i32, i32, i32], [i32]),
        "path_open": ([i32, i32, i32, i32, i32, i64, i64, i32, i32], [i32]),
        "path_readlink": ([i32, i32, i32, i32, i32, i32], [i32]),
        "path_remove_directory": ([i32, i32, i32], [i32]),
        "path_rename": ([i32, i32, i32, i32, i32, i32], [i32]),
        "path_symlink": ([i32, i32, i32, i32, i32], [i32]),
        "path_unlink_file": ([i32, i32, i32], [i32]),
    }


def install_wasi_fs(
    linker: "wasmtime.Linker", store: "wasmtime.Store", wasi_fs: WasiFs
) -> None:
    """Shadow the linker's native preview1 filesystem imports.

    Every fd_*/path_* import routes to the WasiFs host functions;
    clocks and polling share one time base and cancellation signal.
    Args, env and random keep the native define_wasi definitions. These are
    the only host callbacks mirage creates, so the slab lock goes in first.

    Args:
        linker (wasmtime.Linker): linker that already ran define_wasi().
        store (wasmtime.Store): the run's store.
        wasi_fs (WasiFs): per-run host-function table.
    """
    install_slab_lock()
    linker.allow_shadowing = True
    for name, (params, results) in _spec().items():
        method = getattr(wasi_fs, name)
        linker.define(
            store,
            "mirage_wasi"
            if name in ("proc_exit", "poll_oneoff")
            else "wasi_snapshot_preview1",
            name,
            Func(
                store,
                FuncType(params, results),
                functools.partial(_call_guarded, method),
                access_caller=True,
            ),
        )
    with wasmtime.Module(store.engine, TERMINATION_SHIM) as shim:
        instance = linker.instantiate(store, shim)
    for name in ("proc_exit", "poll_oneoff"):
        linker.define(
            store,
            "wasi_snapshot_preview1",
            name,
            instance.exports(store)[name],
        )
