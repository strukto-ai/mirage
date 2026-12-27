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
from collections.abc import Awaitable, Callable, Iterable
from contextlib import aclosing
from dataclasses import dataclass, field
from typing import Protocol

from mirage.io.async_line_iterator import SharedInput
from mirage.io.cooperative import chunks
from mirage.io.spool import ByteSpool
from mirage.io.stream import OutputStream
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    FstatFn,
    OpenedStat,
)
from mirage.shell.bytes import encode_text
from mirage.shell.console import (
    Channel,
    JobConsole,
    OwnedStream,
    StreamOwner,
    Terminal,
)
from mirage.shell.constants import (
    DESCRIPTOR_FOLDER_LINK,
    DESCRIPTOR_FOLDER_TARGET,
    DESCRIPTOR_PATHS,
    FD_BOTH,
    FD_CLOSE,
    FD_STDERR,
    FD_STDOUT,
)
from mirage.shell.types import Redirect, RedirectKind
from mirage.shell.voice import shell_voice
from mirage.types import PathSpec


def unsupported_descriptor(redirects: Iterable[Redirect]) -> int | None:
    """The first descriptor outside the signed 32-bit range, or None.

    Both slots count: the descriptor a redirect claims (`3>f`, `3<f`,
    `3>&1`, `3>&-`) and the one it duplicates from (`>&3`, `<&3`,
    `2>&3`). `&>`'s FD_BOTH and `>&-`'s FD_CLOSE are the two sentinels
    the parser spells with -1, and neither is a descriptor.

    An ambiguous redirect (``3>&word``) is skipped: bash refuses it in
    its own words before it judges the descriptor, and so does the
    installer.

    Args:
        redirects (Iterable[Redirect]): parsed redirects, in line order.
    """
    for r in redirects:
        if r.kind == RedirectKind.AMBIGUOUS:
            continue
        if not 0 <= r.fd < 2**31 and r.fd != FD_BOTH:
            return r.fd
        if (
            isinstance(r.target, int)
            and not 0 <= r.target < 2**31
            and r.target != FD_CLOSE
        ):
            return r.target
    return None


def descriptor_of(path: str, is_open: Callable[[int], bool]) -> int | None:
    """The descriptor a path names, None for any other path: a standard
    one by its name (``/dev/stderr``), or ``/dev/fd/N`` and
    ``/proc/self/fd/N``, always for 0 to 2 and past them only while the
    shell holds N open, so the pipe a process substitution puts there
    stays the path it is.

    Args:
        path (str): the absolute path.
        is_open (Callable[[int], bool]): whether the shell holds a
            descriptor open.
    """
    if path in DESCRIPTOR_PATHS:
        return DESCRIPTOR_PATHS[path]
    folder, _, digits = path.rpartition("/")
    if folder not in (DESCRIPTOR_FOLDER_LINK, DESCRIPTOR_FOLDER_TARGET):
        return None
    if not digits.isascii() or not digits.isdigit() or len(digits) > 9:
        return None
    fd = int(digits)
    return fd if fd <= FD_STDERR or is_open(fd) else None


def named_descriptor(
    redirect: Redirect, is_open: Callable[[int], bool]
) -> tuple[Redirect, ...] | None:
    """The duplications a redirect onto a descriptor's path makes, as bash
    opens one on Linux (``> /dev/stderr`` is ``>&2``, ``< /dev/fd/3`` is
    ``<&3``, ``&> /dev/stdout`` is ``>&1 2>&1``, ``< /dev/stdin`` keeps
    the fd 0 the redirects before it left); None for any other target.
    Deliberate divergence: Linux reopens a descriptor's file, so
    ``> /dev/stdout`` on a stdout redirected to a file truncates it
    there; this duplicates, as bash does where the system has no such
    paths.

    Args:
        redirect (Redirect): the expanded redirect.
        is_open (Callable[[int], bool]): whether the shell holds a
            descriptor open.
    """
    if redirect.kind not in (
        RedirectKind.STDOUT,
        RedirectKind.STDERR,
        RedirectKind.STDIN,
    ):
        return None
    target = redirect.target
    if isinstance(target, PathSpec):
        path = target.virtual
    elif isinstance(target, str):
        path = target
    else:
        return None
    fd = descriptor_of(path, is_open)
    if fd is None:
        return None
    if redirect.kind == RedirectKind.STDIN:
        return (
            Redirect(fd=redirect.fd, target=fd, kind=RedirectKind.DUP_INPUT),
        )
    if redirect.fd == FD_BOTH:
        return (
            Redirect(fd=FD_STDOUT, target=fd, kind=RedirectKind.DUP_OUTPUT),
            Redirect(
                fd=FD_STDERR, target=FD_STDOUT, kind=RedirectKind.DUP_OUTPUT
            ),
        )
    return (Redirect(fd=redirect.fd, target=fd, kind=RedirectKind.DUP_OUTPUT),)


def redirect_operations(redirect: Redirect) -> tuple[Redirect, ...]:
    """The descriptor operations a redirect makes, in order: a move
    (`3>&4-`) duplicates its source, then closes it, unless it is itself.

    Args:
        redirect (Redirect): the expanded redirect.
    """
    if not redirect.move or redirect.target == redirect.fd:
        return (redirect,)
    return (
        redirect,
        Redirect(fd=redirect.target, target=FD_CLOSE, kind=redirect.kind),
    )


def bad_descriptor_line(fd: int | str) -> bytes:
    """Bash's error for a closed descriptor, in the running shell's voice.

    Args:
        fd (int | str): the descriptor or operand Bash names in the error.
    """
    return encode_text(f"{shell_voice()}{fd}: Bad file descriptor\n")


class FileInput(SharedInput):
    """The reader of a file a descriptor opened (``exec 3<> f``). A write
    through its description reopens the reader where the write left the
    offset (``description.offset``), so the reader's position counts
    from there, and an lseek moves it from there."""

    def __init__(
        self,
        description: "FileDescription",
        data: ByteSource,
        fstat: FstatFn,
        path: str,
    ) -> None:
        super().__init__(data, seekable=True, fstat=fstat, path=path)
        self.description = description

    def dup(self) -> "FileInput":
        return self

    async def remaining(self) -> tuple[int, int] | None:
        """``SharedInput.remaining``, the offset counted from the file's
        start."""
        found = await super().remaining()
        if found is None:
            return None
        size = found[1]
        return min(self.description.offset + self.lines.position, size), size

    async def seek_to(self, end: int) -> None:
        """``SharedInput.seek_to``, ``end`` counted from the file's start.

        Args:
            end (int): the new offset, the file's length.
        """
        await self.lines.seek_to(max(end - self.description.offset, 0))


@dataclass
class FileDescription:
    """An open file description: the name it was opened by (``scope``),
    which its errors name, and the file it writes.

    A streamed redirect's description is bound (``landed``) to the file
    its open reached, links followed, as a descriptor holds an inode: a
    rename carries it along, and a removal or another file renamed over
    it leaves it ``lost``, its writes going nowhere.
    """

    scope: PathSpec
    append: bool = False
    opened: bool = False
    pipe: bool = False
    offset: int = 0
    source: FileInput | None = None
    emit: Callable[[bytes], Awaitable[None]] | None = None
    writing: asyncio.Lock = field(
        default_factory=asyncio.Lock, compare=False, repr=False
    )
    landed: PathSpec | None = None
    lost: bool = False

    @property
    def where(self) -> PathSpec:
        """The file the description writes."""
        return self.scope if self.landed is None else self.landed


class OpenFiles(Protocol):
    """The files a level's descriptors write, which an op of the line may
    reach (``Caller.streamed``)."""

    def descriptions(self) -> Iterable[FileDescription]:
        """The open file descriptions, one of them maybe twice."""

    async def hold(self, file: FileDescription) -> None:
        """Commit what went into a file, for an op that reaches it.

        Args:
            file (FileDescription): one of ``descriptions``, or any other.
        """


def opened_stats(inputs: Iterable[ByteSource | None]) -> list[OpenedStat]:
    """The stats of the files among ``inputs`` a ``<`` opened: a
    file's, a device's, or a directory's, whether the input is the
    directory or reads from it.

    Args:
        inputs (Iterable[ByteSource | None]): what descriptors read,
            anything else among them passed over.
    """
    found = []
    for source in inputs:
        if isinstance(source, SharedInput) and source.directory is not None:
            source = source.directory
        if isinstance(source, (SharedInput, DeviceInput, DirectoryInput)):
            if isinstance(source.fstat, OpenedStat):
                found.append(source.fstat)
    return found


def output_target(output: str | FileDescription | None) -> str | None:
    """The file a level's stdout writes as a command starts: a streamed
    description's file wherever the line moved it, none once the line
    removed it.

    Args:
        output (str | FileDescription | None): the level's
            ``Recorder.output_file``.
    """
    if not isinstance(output, FileDescription):
        return output
    return None if output.lost else output.where.virtual


@dataclass(frozen=True, eq=False)
class Inherited:
    """The stdout or stderr a level was given rather than opened.

    A descriptor copied from it (``3>&1``, ``exec 3>&1``) keeps naming it
    after the level rebinds its own (``3>&1 >f``), as bash's copy keeps
    the open file description. ``origin`` is the stream of a shell that a
    redirect's own was as it began.
    """

    owner: StreamOwner
    channel: Channel
    origin: "Inherited | None" = None


class Recorder(JobConsole, StreamOwner):
    """What one level's command wrote, in order, for the level to route.

    A chunk on a channel goes through the level's descriptor table; one
    written to a stream another level owns stays in place on its way up
    to that level, so it lands among the bytes written around it.
    ``output_file`` is the regular file the level's stdout writes, if
    one does, which a command writing to the level may not read as its
    input (``cat f >> f``), or the description a streamed redirect
    writes it through, which a rename the line makes moves and which
    the levels below share. ``refused`` is set when a stdout write went
    to a descriptor that takes none (``exec 1<f``), for the statement
    that wrote it to fail.
    """

    def __init__(self) -> None:
        super().__init__()
        self.chunks: list[tuple[Channel | Inherited, int, int]] = []
        self.storage = ByteSpool()
        self.writing = asyncio.Lock()
        self.pending = 0
        self.output_file: str | FileDescription | None = None
        self.refused = False

    @property
    def busy(self) -> bool:
        """Whether a write is under way or recorded bytes wait to be
        taken."""
        return bool(self.pending or self.chunks)

    async def _record(self, key: Channel | Inherited, data: bytes) -> None:
        self.pending += 1
        try:
            async with self.writing:
                start = self.storage.size
                await self.storage.append(data)
                last, offset, size = (
                    self.chunks[-1] if self.chunks else (None, 0, 0)
                )
                if last == key and offset + size == start:
                    self.chunks[-1] = (key, offset, size + len(data))
                else:
                    self.chunks.append((key, start, len(data)))
        finally:
            self.pending -= 1

    async def emit(self, channel: Channel, data: bytes) -> None:
        await self._record(channel, data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        await self._record(
            stream if isinstance(stream, Inherited) else stream.channel, data
        )

    def drop(self, channel: Channel) -> bool:
        """Forget what was recorded on a channel.

        Args:
            channel (Channel): the channel.

        Returns:
            bool: whether anything was.
        """
        kept = [chunk for chunk in self.chunks if chunk[0] != channel]
        dropped = len(kept) < len(self.chunks)
        self.chunks = kept
        return dropped

    async def close(self) -> None:
        """Drop what was recorded and never taken, for a level that failed
        before it routed its output; a late job write starts afresh."""
        async with self.writing:
            self.chunks = []
            storage, self.storage = self.storage, ByteSpool()
        try:
            await storage.close()
        finally:
            await super().close()

    async def take(self) -> list[tuple[Channel | Inherited, ByteSource]]:
        async with self.writing:
            entries, self.chunks = self.chunks, []
            storage, self.storage = self.storage, ByteSpool()
        if storage.size <= storage.memory_limit:
            try:
                data = await storage.read(0, storage.size)
            finally:
                await storage.close()
            return [
                (key, data[start : start + size])
                for key, start, size in entries
            ]
        remaining = len(entries)

        async def release() -> None:
            nonlocal remaining
            remaining -= 1
            if remaining == 0:
                await storage.close()

        return [
            (key, OutputStream(storage.stream(start, size), release))
            for key, start, size in entries
        ]


def beyond(
    sink: JobConsole | None, enclosing: JobConsole | None
) -> JobConsole | None:
    """The console a level's writes to a stream above it go on to: its
    sink, or the enclosing level's recorder when the level returns its
    output as a value or writes to a terminal of its own (a line's, a
    substitution's), which owns no stream above it.

    Args:
        sink (JobConsole | None): where the level writes.
        enclosing (JobConsole | None): the enclosing level's recorder,
            its caller's ``enclosing``.
    """
    return (
        sink
        if sink is not None and not isinstance(sink, Terminal)
        else enclosing
    )


async def deliver(
    sink: JobConsole | None,
    stream: Inherited,
    data: ByteSource,
    enclosing: JobConsole | None,
) -> bool:
    """Send bytes written to a stream another level owns toward it
    (``beyond``). A console that keeps no streams takes them on their
    channel. False when there is nowhere above.

    Args:
        sink (JobConsole | None): where the level writes.
        stream (Inherited): the stream the bytes were written to.
        data (bytes): the bytes.
        enclosing (JobConsole | None): the enclosing level's recorder,
            its caller's ``enclosing``.
    """
    target = beyond(sink, enclosing)
    if target is None:
        return False
    async with aclosing(chunks(data)) as source:
        async for part in source:
            await target.emit_to(stream, part)
    return True


@dataclass(frozen=True)
class Descriptor:
    identity: str
    append: bool = False
    source: SharedInput | None = None
    file: FileDescription | None = None
    stream: Inherited | None = None


@dataclass(frozen=True)
class Shadowed:
    """A descriptor a running redirect took over, which it puts back as it
    ends.

    Args:
        held (Inherited | None): the stream it writes, which stays open
            meanwhile, as bash keeps a copy; None when it writes none, or
            the shell ends with the redirect, which keeps none.
        moved (Descriptor | None): where an ``exec`` had moved it
            (``SessionState.moved``).
        given (Descriptor): what the redirect points it at.
        kept (Descriptor | None): what it puts back; None when it was not
            open, or the shell ends with the redirect.
    """

    held: Inherited | None
    moved: Descriptor | None
    given: Descriptor
    kept: Descriptor | None = None


@dataclass(frozen=True)
class Level:
    """A redirect a shell runs a command under.

    Args:
        shadowed (dict[int, Shadowed]): the descriptors it took over.
        began (dict[int, Descriptor | None]): where an ``exec`` had stdout
            and stderr (``SessionState.moved``) as its command began.
        before (dict[int, Descriptor]): the shell's descriptors as it
            found them.
    """

    shadowed: dict[int, Shadowed]
    began: dict[int, Descriptor | None]
    before: dict[int, Descriptor]
