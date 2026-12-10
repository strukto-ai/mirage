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
import json
import logging
import math
import posixpath
import stat
import struct
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass, field, replace
from time import monotonic
from typing import Any

from mirage.context.session_context import (
    effective_path_mode,
    readonly_below,
    session_access,
)
from mirage.errors.fs import eacces, ebadf, eexist, efbig, enoent, erofs
from mirage.machine.sync.upper import run_lower_only
from mirage.mount.constants import (
    FSPROTO_FRAME_BYTES,
    FSPROTO_LOWER_OPS,
    FSPROTO_READ_CONCURRENCY,
    FSPROTO_READ_OPS,
    FSPROTO_VERSION,
    FSPROTO_WHOLE_BYTES,
)
from mirage.mount.core import MountCore
from mirage.mount.errors import classify_error
from mirage.mount.types import MountAttrs, ServedPrefix
from mirage.runtime.handles.mode import READ, OpenMode
from mirage.runtime.types import ByteReader, PipeWriter
from mirage.types import JsonValue, MountMode
from mirage.utils.filetype import get_extension
from mirage.utils.hidden import hidden_within
from mirage.utils.path import CycleError
from mirage.workspace.files import Files, reader_of
from mirage.workspace.session import SessionState

logger = logging.getLogger(__name__)

EMPTY = b""
# How long a barrier waits for the machine's answer before the line is
# refused.
BEGIN_WAIT_SECONDS = 15.0
# How long a read of the machine's upper layer waits for its answer.
READ_UPPER_WAIT_SECONDS = 30.0

Head = dict[str, Any]


@dataclass
class Frame:
    """One fsproto frame: its JSON header and its raw body.

    Args:
        head (dict[str, Any]): the header.
        body (bytes): the body.
    """

    head: Head = field(default_factory=dict)
    body: bytes = EMPTY


def encode_frame(head: Head, body: bytes = EMPTY) -> bytes:
    """``head`` and ``body`` as one frame: a big-endian u32 length, a
    big-endian u32 header length, the JSON header and the body. Mirrors
    mirage-fuse's ``proto::encode`` and TypeScript's ``encodeFrame``.

    Args:
        head (dict[str, Any]): the header.
        body (bytes): the body.
    """
    raw = json.dumps(head, separators=(",", ":")).encode()
    total = 4 + len(raw) + len(body)
    return struct.pack(">II", total, len(raw)) + raw + body


def bounded(
    head: Head, body: bytes = EMPTY, limit: int = FSPROTO_FRAME_BYTES
) -> bytes:
    """A reply as a frame the client accepts: one past ``limit`` is
    refused as ``EFBIG``, so the pipe stays usable.

    Args:
        head (dict[str, Any]): the reply's header, its ``id`` included.
        body (bytes): the reply's body.
        limit (int): the largest frame the client reads.
    """
    frame = encode_frame(head, body)
    if len(frame) - 4 <= limit:
        return frame
    return encode_frame({"id": head.get("id"), "errno": "EFBIG"})


class FrameReader:
    """The frames on a byte pipe, read one at a time."""

    async def next(self, reader: ByteReader) -> Frame | None:
        """The next frame, or None once the pipe ends between frames.

        Args:
            reader (ByteReader): the client's bytes.

        Raises:
            ValueError: a frame no client sends.
        """
        try:
            size = await reader.readexactly(4)
        except EOFError:
            return None
        (total,) = struct.unpack(">I", size)
        if total < 4 or total > FSPROTO_FRAME_BYTES:
            raise ValueError("fsproto: a frame of impossible size")
        rest = await reader.readexactly(total)
        (length,) = struct.unpack(">I", rest[:4])
        if 4 + length > total:
            raise ValueError("fsproto: a header past its frame")
        head = json.loads(rest[4 : 4 + length])
        if not isinstance(head, dict):
            raise ValueError("fsproto: a header that is not an object")
        return Frame(head, rest[4 + length :])


def workspace_path(path: JsonValue) -> str:
    """A client path as a workspace path: absolute, normalized, never
    above ``/``.

    Args:
        path (JsonValue): the path a request names.
    """
    text = path if isinstance(path, str) else ""
    return posixpath.normpath("/" + text.lstrip("/"))


def shown(rows: list[tuple[str, MountAttrs]]) -> list[tuple[str, MountAttrs]]:
    """A listing without ``.`` and ``..``, which the client adds itself.

    Args:
        rows (list[tuple[str, MountAttrs]]): the listing.
    """
    return [(name, a) for name, a in rows if name not in (".", "..")]


def child(folder: str, name: str) -> str:
    return folder + name if folder.endswith("/") else f"{folder}/{name}"


def overlaps(path: str, prefix: str) -> bool:
    """Whether a change at ``path`` reaches what is under ``prefix``.

    Args:
        path (str): the changed path.
        prefix (str): the served prefix.
    """
    a, b = path.rstrip("/"), prefix.rstrip("/")
    return a == b or b.startswith(a + "/") or a.startswith(b + "/")


def under(path: str, prefix: str) -> bool:
    """Whether ``path`` is ``prefix`` or inside it.

    Args:
        path (str): a workspace path.
        prefix (str): the served prefix.
    """
    base = prefix.rstrip("/")
    return not base or path == base or path.startswith(base + "/")


def wire(a: MountAttrs) -> Head:
    """Attributes as fsproto carries them, times in milliseconds; ``u``
    marks a file whose size is not known until it is read, which the
    client asks again for rather than keep.

    Args:
        a (MountAttrs): the attributes.
    """
    head: Head = {
        "m": a.mode,
        "s": a.size,
        "a": a.atime / 1e6,
        "t": a.mtime / 1e6,
        "c": a.ctime / 1e6,
        "n": a.nlink,
        "r": a.rdev,
    }
    if not a.sized:
        head["u"] = True
    return head


def num(value: JsonValue) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def whole(value: JsonValue, default: int) -> int:
    """A request's integer field, ``default`` when it sent none.

    Args:
        value (JsonValue): the field.
        default (int): what an absent field counts as.
    """
    n = num(value)
    return default if n is None else int(n)


def condition(err: BaseException) -> str:
    """The errno name fsproto carries for a failure.

    Args:
        err (BaseException): the failure.
    """
    return errno.errorcode.get(classify_error(err), "EIO")


class FsprotoServer:
    """fsproto on a byte pipe as ``session``, for a machine's mirage-fuse.

    Every request lands on one MountCore bound to the session, so the
    machine sees exactly the tree, modes and policies a shell in that
    session sees. Requests that only read (FSPROTO_READ_OPS, an open
    that neither writes nor truncates) are answered together, up to
    FSPROTO_READ_CONCURRENCY at once; any other request waits for every
    one before it and holds back every one after it, so answers are the
    ones arrival order gives and a release never overtakes the writes it
    settles. A read-only handle's release waits only for its own handle's
    reads. Each reply about a path says whether the client may keep it until
    told otherwise (``k``): only for a backend nothing but the workspace
    changes (``BaseVFS.sole_writer``), whose every change this server pushes to
    the client as it is noted, and ``begin`` waits until the client has
    applied them all. While a policy judges the session's file calls, no
    answer is kept, so every call a program makes reaches it.

    Args:
        files (Files): the workspace's ``ws.vfs``.
        session (SessionState): the session every request runs as.
        run (Callable[[Coroutine[Any, Any, Any]], Awaitable[Any]] | None):
            runs each request with a line's write admission; None awaits
            it here.
        served (ServedPrefix | None): the prefix the client mounts, its
            machine and the workspace's changes, which reach the client
            as invalidations.
    """

    def __init__(
        self,
        files: Files,
        session: SessionState,
        run: Callable[[Coroutine[Any, Any, Any]], Awaitable[Any]]
        | None = None,
        served: ServedPrefix | None = None,
    ) -> None:
        self._core = MountCore(files, session=session)
        self._files = files._for_session(session.session_id)
        self._session = session
        self._session_id = session.session_id
        self._run = run
        self._served = served
        self._writer: PipeWriter | None = None
        self._requests: asyncio.Queue[Frame | None] = asyncio.Queue()
        self._lost: dict[int, tuple[str, Exception]] = {}
        self._told: set[int] = set()
        # The host's requests to the client waiting for their replies, by
        # ``hid``: a barrier and every read of the upper layer share them.
        self._pending: dict[int, asyncio.Future[Frame | None]] = {}
        self._invalid: dict[str, None] = {}
        self._flushing = False
        self._hid = 0
        self._ended = False
        self._keeping = False
        self._slots = asyncio.Semaphore(FSPROTO_READ_CONCURRENCY)
        self._barrier: asyncio.Task[None] | None = None
        self._reading: dict[asyncio.Task[None], int | None] = {}
        self._answering: set[asyncio.Task[None]] = set()
        self._read_only: set[int] = set()
        # Each op's requests since ``asked`` last told them, and the
        # seconds answering them took.
        self._ops: dict[str, tuple[int, float]] = {}
        # How long the last ``begin`` took to come back: one trip to the
        # client and back.
        self._trip: float | None = None

    async def serve(self, reader: ByteReader, writer: PipeWriter) -> None:
        """Answer the client's requests until it closes the pipe.

        Args:
            reader (ByteReader): the client's requests.
            writer (PipeWriter): where the answers go.
        """
        self._writer = writer
        served = self._served
        stop = None
        if served is not None and served.changes is not None:
            stop = served.changes.watch(self._heard)
        worker = asyncio.create_task(self._work())
        frames = FrameReader()
        try:
            while True:
                frame = await frames.next(reader)
                if frame is None:
                    break
                self._take(frame)
        finally:
            if stop is not None:
                stop()
            self._ended = True
            for waiting in self._pending.values():
                if not waiting.done():
                    waiting.set_result(None)
            self._pending.clear()
            await self._requests.put(None)
            try:
                await worker
            finally:
                await self._exit()

    async def begin(self) -> bool:
        """Wait until the client has applied every change noted so far:
        the barrier a line passes before its program starts. Once a
        policy judges the session's file calls, the client first forgets
        all it kept and refuses reads through opens its kernel may cache
        (``watch``), so each call the program makes reaches that policy.

        Returns:
            bool: False when the client did not answer within
            BEGIN_WAIT_SECONDS or its pipe ended first, so the line must
            not run on what it still keeps.
        """
        if self._ended or self._writer is None:
            return True
        served = self._served
        if served is not None and self._keeping and await self._watched():
            self._keeping = False
            self._send({"push": "watch"})
        self._flush()
        sent = monotonic()
        reply = await self._ask({"op": "begin"}, BEGIN_WAIT_SECONDS)
        if reply is None or "errno" in reply.head:
            return False
        self._trip = monotonic() - sent
        return True

    async def read_upper(
        self, what: str, path: str, **args: JsonValue
    ) -> Frame:
        """Read the machine's upper layer at ``path``: what it holds there
        (``stat``), a page of a folder (``list``), or a chunk of a file
        (``read``).

        Args:
            what (str): ``stat``, ``list`` or ``read``.
            path (str): an absolute workspace path under the prefix.
            **args (JsonValue): ``cursor``, ``pin``, ``offset``, ``size``.

        Raises:
            OSError: the errno the client answered, ENOTSUP when this
                prefix keeps no upper layer, EIO when the client did not
                answer or answered without a state.
        """
        if self._served is None or self._served.upper is None:
            raise OSError(errno.ENOTSUP, "no upper layer", path)
        reply = await self._ask(
            {"op": "read_upper", "what": what, "path": path, **args},
            READ_UPPER_WAIT_SECONDS,
        )
        if reply is None:
            raise OSError(errno.EIO, "the machine did not answer", path)
        code = reply.head.get("errno")
        if isinstance(code, str):
            raise OSError(getattr(errno, code, errno.EIO), code, path)
        if not isinstance(reply.head.get("state"), str):
            raise OSError(errno.EIO, "the machine answered no state", path)
        return reply

    async def _ask(self, head: Head, wait: float) -> Frame | None:
        """Send the client a request of the host's under the next ``hid``
        and wait up to ``wait`` seconds for its reply.

        Returns:
            Frame | None: the reply; None when none came in time or the
            pipe ended first.
        """
        if self._ended or self._writer is None:
            return None
        self._hid += 1
        hid = self._hid
        reply: asyncio.Future[Frame | None] = (
            asyncio.get_running_loop().create_future()
        )
        self._pending[hid] = reply
        self._send({"hid": hid, **head})
        try:
            return await asyncio.wait_for(reply, wait)
        except TimeoutError:
            return None
        finally:
            self._pending.pop(hid, None)

    def asked(self) -> str | None:
        """What the client asked for since this last told it, forgotten
        once told: the requests and the seconds answering them took, in
        all and op by op, slowest first, then how long the last ``begin``
        took to come back, which is one trip to the client and back.

        Returns:
            str | None: the line for a log; None when it asked for
            nothing.
        """
        ops, self._ops = self._ops, {}
        if not ops:
            return None
        slowest = sorted(ops.items(), key=lambda op: -op[1][1])
        said = (
            f"asked {sum(count for count, _ in ops.values())} in "
            f"{sum(seconds for _, seconds in ops.values()):.3f} s ("
            + ", ".join(
                f"{op} {count} in {seconds:.3f} s"
                for op, (count, seconds) in slowest
            )
            + ")"
        )
        if self._trip is not None:
            said += f", a trip {self._trip:.3f} s"
        return said

    async def sync(self) -> list[tuple[str, Exception]]:
        """Land every write the client has been told is done, as SFTP's
        PipeServer does.

        Returns:
            list[tuple[str, Exception]]: the path and error of each
            landing that failed since the last sync, at a release or here.
        """
        failed = await self._core.sync()
        lost, self._lost = self._lost, {}
        for fh, path, err in failed:
            if fh not in self._told:
                self._told.add(fh)
                lost[fh] = (path, err)
        return list(lost.values())

    def _heard(self, path: str, by: str | None) -> None:
        served = self._served
        if served is None or by == served.machine:
            return
        if not overlaps(path, served.prefix) or not self._core.visible(path):
            return
        self._invalid[path] = None
        if not self._flushing:
            self._flushing = True
            asyncio.get_running_loop().call_soon(self._flushed)

    def _flushed(self) -> None:
        self._flushing = False
        self._flush()

    def _send(self, head: Head, body: bytes = EMPTY) -> None:
        self._write(encode_frame(head, body))

    def _write(self, frame: bytes) -> None:
        if self._writer is None or self._ended:
            return
        self._writer.write(frame)

    def _flush(self) -> None:
        if not self._invalid:
            return
        paths = list(self._invalid)
        self._invalid.clear()
        self._send({"push": "inval", "paths": paths})

    def _take(self, frame: Frame) -> None:
        hid = num(frame.head.get("hid"))
        if hid is not None:
            waiting = (
                self._pending.pop(int(hid), None) if hid.is_integer() else None
            )
            if waiting is not None and not waiting.done():
                waiting.set_result(frame)
            return
        if num(frame.head.get("id")) is not None:
            self._requests.put_nowait(frame)

    async def _work(self) -> None:
        """Take the requests in the order they came, and answer each once
        what it waits for is answered: a request that only reads, once
        the last request that changes something is; a read-only handle's
        release, once that and its handle's reads are; any other request,
        once every request before it is. A read holds one of
        FSPROTO_READ_CONCURRENCY slots while it is out, so a client that
        asks ahead has no more than that many answered at once. Stopped
        before the pipe ends, it stops every answer still out before the
        server lets its handles go."""
        try:
            while (frame := await self._requests.get()) is not None:
                after: set[asyncio.Task[None]] = set()
                if self._barrier is not None:
                    after.add(self._barrier)
                handle = num(frame.head.get("fh"))
                fh = None if handle is None else int(handle)
                if self._reads(frame):
                    await self._slots.acquire()
                    self._reading[self._start(frame, after, True)] = fh
                elif (
                    frame.head.get("op") == "release" and fh in self._read_only
                ):
                    after.update(
                        t for t, held in self._reading.items() if held == fh
                    )
                    self._reading[self._start(frame, after, False)] = fh
                else:
                    after.update(self._reading)
                    self._reading.clear()
                    self._barrier = self._start(frame, after, False)
            if self._answering:
                await asyncio.wait(self._answering)
        finally:
            out = list(self._answering)
            for task in out:
                task.cancel()
            await asyncio.gather(*out, return_exceptions=True)

    def _reads(self, frame: Frame) -> bool:
        """Whether a request only reads: an FSPROTO_READ_OPS op, or an
        open that neither writes nor truncates.

        Args:
            frame (Frame): the request.
        """
        h = frame.head
        op = h.get("op")
        if not isinstance(op, str):
            return False
        if op == "open":
            return h.get("write") is not True and h.get("truncate") is not True
        return op in FSPROTO_READ_OPS

    def _start(
        self, frame: Frame, after: set[asyncio.Task[None]], slot: bool
    ) -> asyncio.Task[None]:
        """Answer a request once the requests in ``after`` are answered.

        Args:
            frame (Frame): the request.
            after (set[asyncio.Task[None]]): the answers it waits for.
            slot (bool): whether it holds a read slot to give back.
        """
        task = asyncio.create_task(self._answer_after(frame, after, slot))
        self._answering.add(task)
        task.add_done_callback(self._answered)
        return task

    def _answered(self, task: asyncio.Task[None]) -> None:
        self._answering.discard(task)
        self._reading.pop(task, None)
        if task is self._barrier:
            self._barrier = None

    async def _answer_after(
        self, frame: Frame, after: set[asyncio.Task[None]], slot: bool
    ) -> None:
        began = monotonic()
        try:
            if after:
                await asyncio.wait(after)
            await self._reply(frame)
        finally:
            if slot:
                self._slots.release()
            op = str(frame.head.get("op"))
            count, seconds = self._ops.get(op, (0, 0.0))
            self._ops[op] = (count + 1, seconds + monotonic() - began)

    async def _reply(self, frame: Frame) -> None:
        """Answer one request, the reply waiting for the pipe once the
        writer holds more unsent than it lets wait: a client that asks
        ahead never has the host hold every reply it asked for. Only the
        writer holds the reply's bytes while it waits, so answers in
        flight together cost one copy each.

        Args:
            frame (Frame): the request.
        """
        try:
            self._write(await self._framed(frame))
            if self._writer is not None and not self._ended:
                await self._writer.drain()
        except Exception as err:
            logger.debug(
                "fsproto: answering %s failed: %r", frame.head["id"], err
            )

    async def _framed(self, frame: Frame) -> bytes:
        """The reply to one request as a frame: its answer, or the errno
        it failed with.

        Args:
            frame (Frame): the request.
        """
        rid = frame.head["id"]
        served = self._served
        try:
            task = self._answer(frame)
            # The flag goes inside the runner, so it holds wherever that
            # runner awaits the answer.
            work = (
                run_lower_only(served.machine, task)
                if served is not None and served.upper is not None
                else task
            )
            head, body = await (work if self._run is None else self._run(work))
            return bounded({**head, "id": rid}, body)
        except Exception as err:
            return encode_frame({"id": rid, "errno": condition(err)})

    def _rows(
        self, folder: str, rows: list[tuple[str, MountAttrs]], kept: bool
    ) -> list[list[Any]]:
        """A listing on the wire: in a kept one, a folder another mount
        serves carries that mount's own ``k``.

        Args:
            folder (str): the folder listed.
            rows (list[tuple[str, MountAttrs]]): its entries.
            kept (bool): whether the folder's mount is kept.
        """
        out: list[list[Any]] = []
        for name, a in rows:
            row = self._wired(child(folder, name), a)
            if kept and stat.S_ISDIR(a.mode):
                if not self._kept(child(folder, name)):
                    row["k"] = False
            out.append([name, row])
        return out

    def _hello(self, h: Head) -> Head:
        """The reply to ``hello``: the protocol, that attributes carry
        ``x`` (``_wired``), the read-ahead the served prefix sets, and the
        upper layer a ``sync: never`` prefix's client keeps, refused as
        ENOTSUP to a client that cannot keep one.

        Args:
            h (Head): the client's ``hello``.
        """
        head: Head = {"proto": FSPROTO_VERSION, "xattrs": True}
        served = self._served
        if served is not None and served.upper is not None:
            caps = h.get("caps")
            if not isinstance(caps, list) or "upper" not in caps:
                raise OSError(
                    errno.ENOTSUP,
                    "sync: never needs a mirage-fuse that keeps an upper layer",
                    served.prefix,
                )
            head["upper"] = {"dir": served.upper.dir}
        if served is not None and served.read_ahead is not None:
            head["read_ahead"] = served.read_ahead
        if served is not None and served.read_ahead_total is not None:
            head["read_ahead_total"] = served.read_ahead_total
        if served is not None and served.read_ahead_adapts is not None:
            head["read_ahead_adapts"] = served.read_ahead_adapts
        return head

    def _wired(self, path: str, a: MountAttrs) -> Head:
        """A path's attributes as fsproto carries them, with ``x`` when a
        caller set an extended attribute on it, as ``getxattr`` finds it:
        a client keeping the attributes answers "none" for the rest
        itself.

        Args:
            path (str): the mount path the attributes are of.
            a (MountAttrs): the attributes.
        """
        row = wire(a)
        reader = reader_of(self._files)
        try:
            marked = reader.has_xattrs(reader.follow(self._core.resolve(path)))
        except CycleError:
            marked = True
        if marked:
            row["x"] = True
        return row

    def _kept(self, path: str) -> bool:
        """Whether the client may keep its answer about ``path`` until
        told otherwise: only on a sole writer's mount
        (``BaseVFS.sole_writer``), and never for a file the mount
        renders, whose reads return other bytes than it stores.

        Args:
            path (str): a workspace path a reply is about.
        """
        row = reader_of(self._files).owner(path)
        return (
            row is not None
            and row.sole_writer
            and not (
                row.renders is not None and row.renders(get_extension(path))
            )
        )

    async def _keep(self, path: str) -> Head:
        """The keep fields of a reply about ``path``: ``k``, and ``w`` while
        a policy judges the session's file calls, when neither the client
        nor its kernel may keep the answer even for a moment. The watch is
        read once, and any other answer, kept or held for a second, marks
        the client as holding one for the next ``begin`` to drop.

        Args:
            path (str): a workspace path a reply is about.
        """
        if await self._watched():
            return {"k": False, "w": True}
        self._keeping = True
        return {"k": self._kept(path)}

    async def _watched(self) -> bool:
        served = self._served
        if served is None or served.watched is None:
            return False
        return await served.watched(self._session_id)

    def _path_of(self, fh: int) -> str:
        handle = self._core.handles.get(fh)
        if handle is None:
            raise ebadf(str(fh))
        return handle.path

    async def _whole(self, path: str) -> tuple[MountAttrs, bytes]:
        core = self._core
        fh = await core.open(path, READ)
        try:
            attrs = await core.fgetattr(path, fh)
            parts: list[bytes] = []
            at = 0
            while True:
                data = await core.read(path, 1024 * 1024, at, fh)
                if not data:
                    break
                parts.append(data)
                at += len(data)
                if at > FSPROTO_WHOLE_BYTES:
                    raise efbig(path)
            return replace(attrs, size=at), b"".join(parts)
        finally:
            await core.release(fh)

    def _inside(self, path: str) -> str:
        """``path``, refused as EACCES when it is outside the prefix the
        client mounts.

        Args:
            path (str): a workspace path a request names.
        """
        served = self._served
        if served is None or under(path, served.prefix):
            return path
        raise eacces(path)

    async def _answer(self, frame: Frame) -> tuple[Head, bytes]:
        h = frame.head
        core = self._core
        path = workspace_path(h.get("path"))
        if "path" in h:
            self._inside(path)
        op = h.get("op")
        if op == "hello":
            return self._hello(h), EMPTY
        upper = self._served.upper if self._served is not None else None
        if upper is not None:
            if op not in FSPROTO_LOWER_OPS or (
                op == "open"
                and any(
                    h.get(k) is True for k in ("write", "truncate", "append")
                )
            ):
                raise erofs(path)
            if op == "bind":
                return self._bind(h), EMPTY
            if op == "dirty":
                return self._dirty(h), EMPTY
        if op == "getattr":
            fh = num(h.get("fh"))
            if fh is not None:
                held = self._path_of(int(fh))
                return {
                    "a": self._wired(held, await core.fgetattr(held, int(fh))),
                    **await self._keep(held),
                }, EMPTY
            return {
                "a": self._wired(path, await core.getattr(path)),
                **await self._keep(path),
            }, EMPTY
        if op == "list":
            keep = await self._keep(path)
            rows = shown(await core.listing(path))
            listed = self._rows(path, rows, keep["k"])
            return {"e": listed, **keep}, EMPTY
        if op == "readall":
            attrs, data = await self._whole(path)
            return {
                "a": self._wired(path, attrs),
                **await self._keep(path),
            }, data
        if op == "readlink":
            return {"target": await core.readlink(path)}, EMPTY
        if op == "open":
            mode = OpenMode(
                readable=h.get("read") is not False,
                writable=h.get("write") is True,
                truncate=h.get("truncate") is True,
                append=h.get("append") is True,
                create=False,
                exclusive=False,
                binary=True,
            )
            fh = await core.open(path, mode)
            if not mode.writable:
                self._read_only.add(fh)
            keep = await self._keep(path)
            first = min(whole(h.get("first"), 0), FSPROTO_WHOLE_BYTES)
            if first > 0 and not mode.writable and not keep.get("w"):
                # A read-only open's first bytes, read with it, so its
                # first read costs no trip of its own. A read that fails
                # leaves the open as it is, for that read to meet. They
                # are at most what a whole read carries, so the reply
                # fits a frame and the client gets its handle.
                try:
                    data = await core.read(path, first, 0, fh)
                except Exception as err:
                    logger.debug("fsproto: reading %s at open: %r", path, err)
                else:
                    return {"fh": fh, "first": True, **keep}, data
            return {"fh": fh, **keep}, EMPTY
        if op == "create":
            mode = OpenMode(
                readable=True,
                writable=True,
                truncate=False,
                append=False,
                create=True,
                exclusive=h.get("exclusive") is True,
                binary=True,
            )
            perm = num(h.get("mode"))
            fh = await core.open(
                path, mode, None if perm is None else int(perm)
            )
            return {
                "fh": fh,
                "a": self._wired(path, await core.fgetattr(path, fh)),
                **await self._keep(path),
            }, EMPTY
        if op == "read":
            fh = whole(h.get("fh"), -1)
            data = await core.read(
                self._path_of(fh),
                whole(h.get("size"), 0),
                whole(h.get("offset"), 0),
                fh,
            )
            return {}, data
        if op == "write":
            fh = whole(h.get("fh"), -1)
            await core.write(
                self._path_of(fh),
                frame.body,
                whole(h.get("offset"), 0),
                fh,
            )
            return {}, EMPTY
        if op == "flush":
            fh = whole(h.get("fh"), -1)
            await core.flush(self._path_of(fh), fh)
            return {}, EMPTY
        if op == "release":
            fh = whole(h.get("fh"), -1)
            self._read_only.discard(fh)
            held = self._path_of(fh)
            try:
                await core.release(fh)
            except Exception as err:
                if fh not in self._told:
                    self._lost[fh] = (held, err)
                raise
            return {}, EMPTY
        if op == "mkdir":
            perm = num(h.get("mode"))
            await core.mkdir(path, None if perm is None else int(perm))
            return {
                "a": self._wired(path, await core.getattr(path)),
                **await self._keep(path),
            }, EMPTY
        if op == "unlink":
            await core.unlink(path)
            return {}, EMPTY
        if op == "rmdir":
            await core.rmdir(path)
            return {}, EMPTY
        if op == "symlink":
            target = h.get("target")
            await core.symlink(path, target if isinstance(target, str) else "")
            return {
                "a": self._wired(path, await core.getattr(path)),
                **await self._keep(path),
            }, EMPTY
        if op == "rename":
            old = self._inside(workspace_path(h.get("from")))
            new = self._inside(workspace_path(h.get("to")))
            if h.get("noreplace") is True and await self._exists(new):
                raise eexist(new)
            await core.rename(old, new)
            return {}, EMPTY
        if op == "setattr":
            return await self._setattr(path, h)
        if op == "statfs":
            s = core.statfs()
            return {
                "blocks": s["f_blocks"],
                "bfree": s["f_bfree"],
                "bavail": s["f_bavail"],
                "files": s["f_files"],
                "ffree": s["f_ffree"],
                "bsize": s["f_bsize"],
                "namelen": s["f_namemax"],
                "frsize": s["f_frsize"],
            }, EMPTY
        if op == "getxattr":
            return {}, await core.getxattr(path, str(h.get("name")))
        if op == "setxattr":
            flags = whole(h.get("flags"), 0)
            await core.setxattr(
                path,
                str(h.get("name")),
                frame.body,
                create=bool(flags & 1),
                replace=bool(flags & 2),
            )
            return {}, EMPTY
        if op == "listxattr":
            return {"names": await core.listxattr(path)}, EMPTY
        if op == "removexattr":
            await core.removexattr(path, str(h.get("name")))
            return {}, EMPTY
        raise ValueError(f"fsproto: no such request {op!r}")

    def _bind(self, h: Head) -> Head:
        """Bind the client's upper layer: the epoch its markers carry and
        the paths already recorded as changed.

        Args:
            h (Head): ``{incarnation, nonempty}``.
        """
        served = self._served
        assert served is not None and served.upper is not None
        incarnation = h.get("incarnation")
        if not isinstance(incarnation, str) or not incarnation:
            raise OSError(errno.EINVAL, "bind names no layer", served.prefix)
        epoch, covered = served.upper.changes.bind(
            served.machine, incarnation, h.get("nonempty") is True
        )
        return {
            "epoch": epoch,
            "covered": [p for p in covered if self._may_change(p)],
        }

    def _dirty(self, h: Head) -> Head:
        """Record the paths the client is about to change, before it
        changes them; one this session may not change, with all under it
        (``_may_change``), is refused as EROFS, as a write there would be.

        Args:
            h (Head): ``{epoch, paths}``.
        """
        served = self._served
        assert served is not None and served.upper is not None
        epoch = num(h.get("epoch"))
        paths = h.get("paths")
        if epoch is None or not isinstance(paths, list):
            raise OSError(
                errno.EINVAL, "dirty names no epoch or paths", served.prefix
            )
        named = [self._inside(workspace_path(p)) for p in paths]
        for path in named:
            if not self._may_change(path):
                raise erofs(path)
        covered = served.upper.changes.dirty(served.machine, int(epoch), named)
        return {"epoch": int(epoch), "covered": covered}

    def _may_change(self, path: str) -> bool:
        """Whether this session may change ``path`` and everything under
        it, and sees all of it, so that a marker there stands for all of
        it: the client makes no more ``dirty`` requests under a marker it
        holds.

        Args:
            path (str): an absolute path under the never prefix.
        """
        served = self._served
        assert served is not None and served.upper is not None
        changes = served.upper.changes
        access = session_access(self._session)
        ceiling = changes.mode()
        mode = effective_path_mode(path, changes.root, ceiling, access)
        return (
            mode != MountMode.READ
            and readonly_below(path, changes.root, ceiling, access) is None
            and not hidden_within(access.visibility, path)
        )

    async def _setattr(self, path: str, h: Head) -> tuple[Head, bytes]:
        core = self._core
        fh = num(h.get("fh"))
        size = num(h.get("size"))
        mode, uid, gid = (num(h.get(k)) for k in ("mode", "uid", "gid"))
        atime, mtime = num(h.get("atime")), num(h.get("mtime"))
        rest = any(v is not None for v in (mode, uid, gid, atime, mtime))
        if fh is not None:
            path = self._path_of(int(fh))
            held = core.handles.get(int(fh))
            if rest and held is not None and held.detached is not None:
                raise enoent(path)
            if size is not None:
                await core.ftruncate(int(fh), int(size))
        elif size is not None:
            await core.truncate(path, int(size))
        if rest:
            await core.setattr(
                path,
                None if mode is None else int(mode),
                None if uid is None else int(uid),
                None if gid is None else int(gid),
                None if atime is None else int(atime * 1_000_000),
                None if mtime is None else int(mtime * 1_000_000),
            )
        attrs = (
            await core.getattr(path)
            if fh is None
            else await core.fgetattr(path, int(fh))
        )
        return {"a": self._wired(path, attrs), **await self._keep(path)}, EMPTY

    async def _exists(self, path: str) -> bool:
        try:
            await self._core.getattr(path)
        except Exception as err:
            if condition(err) == "ENOENT":
                return False
            raise
        return True

    async def _exit(self) -> None:
        first: Exception | None = None
        for fh, _ in list(self._core.handles.items()):
            release = self._core.release(fh)
            try:
                await (release if self._run is None else self._run(release))
            except Exception as err:
                first = first or err
        if self._writer is not None:
            self._writer.close()
        if first is not None:
            raise first
