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

from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import aclosing
from dataclasses import replace

from mirage.commands.builtin.utils.constants import STDIN_HEADER_NAME
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.errors.fs import ebadf, enoent
from mirage.errors.types import BadDescriptorError
from mirage.io.async_line_iterator import AsyncLineIterator, SharedInput
from mirage.io.cooperative import chunks
from mirage.io.stream import OutputStream, close_quietly, ensure_stream
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    SeekableInput,
    SizedInput,
    UnreadableInput,
    materialize,
)
from mirage.observe.context import revision_for
from mirage.rs.stream import OpenStream, close_stream, stream_output_chunks
from mirage.shell.bytes import encode_text
from mirage.shell.constants import NULL_DEVICE, PIPE_LINK, STDIN_PATHS
from mirage.types import (
    FileStat,
    FileType,
    PathSpec,
    PolymorphicReadFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.ranges import window_sizes
from mirage.view.types import MountView


async def read_stdin_async(stdin: ByteSource | None) -> bytes | None:
    return None if stdin is None else await materialize(stdin)


def regular_size(found: FileStat | None, opened: bool = True) -> int | None:
    """A regular file's size as its stat gives it, for a command that takes
    the size instead of the bytes (``wc -c``) or seeks by it (``tail <
    f``); None to read the file: for anything but a regular file of known
    size, and, on a store that keeps permission bits (a disk, a machine), for
    one not opened yet, whose read may still be refused, or of size 0, as
    a named pipe stats.

    Args:
        found (FileStat | None): the file's stat; None for none.
        opened (bool): the caller has opened the file, so its permission
            bits no longer rule out a size above 0.
    """
    if (
        found is None
        or found.type is not FileType.FILE
        or found.size is None
        or (found.mode is not None and (not opened or found.size == 0))
    ):
        return None
    return found.size


async def regular_input(
    stdin: ByteSource | None, mounts: MountView | None = None
) -> tuple[SeekableInput, int, int] | None:
    """Standard input where a redirect opened a regular file (``tail <
    f``, ``wc -c < f``): the descriptor, where reading stands in the
    file and where the file ends, so a command takes what it needs from
    there and leaves the offset at the end, as GNU's, which seeks, does;
    None for any other input, and for a file the line or the mount
    serving it pins to an older version, whose length the descriptor's
    stat does not give.

    Args:
        stdin (ByteSource | None): the command's standard input.
        mounts (MountView | None): the command's mounts, which say what
            they pin.
    """
    origin: SeekableInput | None = (
        stdin.origin
        if isinstance(stdin, SizedInput)
        else stdin
        if isinstance(stdin, SharedInput)
        else None
    )
    if origin is None or (
        origin.path is not None
        and (
            revision_for(origin.path) is not None
            or (
                mounts is not None
                and mounts.pinned is not None
                and mounts.pinned(origin.path)
            )
        )
    ):
        return None
    rest = await origin.remaining()
    return None if rest is None else (origin, *rest)


def resolve_source(stdin: ByteSource | None) -> AsyncIterator[bytes]:
    # GNU semantics: no stdin behaves like empty input (/dev/null)
    return ensure_stream(b"" if stdin is None else stdin)


def stdin_unopened(stdin: ByteSource | None) -> bool:
    """Whether standard input has no descriptor at all (``<&-``).

    The first file such a command opens then takes descriptor 0, so a
    ``-`` read while that file is still open reads it: GNU sort and mawk
    keep it open at its end and find nothing more there, and GNU paste
    refuses to read the one descriptor as two inputs.

    Args:
        stdin (ByteSource | None): the command's standard input.
    """
    return isinstance(stdin, UnreadableInput) and stdin.closed


async def stdin_fstat(stdin: ByteSource | None) -> FileStat:
    """What standard input is attached to, as fstat(0) answers: the file,
    directory or device a redirect opened, as its own stat says; a
    character device for no input at all, which reads as ``/dev/null``
    does; and a FIFO for a pipe, or for a descriptor open for writing
    only, which is the output's pipe.

    Args:
        stdin (ByteSource | None): the command's standard input.

    Raises:
        BadDescriptorError: no descriptor is open at all (``<&-``).
    """
    if isinstance(stdin, UnreadableInput):
        if stdin.closed:
            raise ebadf("-", unopened=True)
        return FileStat(name="-", type=FileType.FIFO, size=0)
    kind = FileType.FIFO
    fstat = None
    if stdin is None or isinstance(stdin, DeviceInput):
        kind = FileType.CHAR_DEVICE
        fstat = None if stdin is None else stdin.fstat
    elif isinstance(stdin, DirectoryInput):
        kind, fstat = FileType.DIRECTORY, stdin.fstat
    elif isinstance(stdin, SizedInput):
        kind, fstat = FileType.FILE, stdin.fstat
    elif isinstance(stdin, SharedInput) and stdin.directory is not None:
        kind, fstat = FileType.DIRECTORY, stdin.directory.fstat
    elif isinstance(stdin, SharedInput) and stdin.fstat is not None:
        kind, fstat = FileType.FILE, stdin.fstat
    found = None if fstat is None else await fstat()
    if found is not None:
        return found
    return FileStat(
        name="-", type=kind, size=0 if kind is FileType.FIFO else None
    )


async def attached_stat(
    stat: StatFn, stdin: ByteSource | None, path: PathSpec
) -> FileStat:
    """``stat``, with standard input's own names answering what its
    descriptor has open, and a miss for no descriptor (``<&-``).

    Args:
        stat (StatFn): stats any other path.
        stdin (ByteSource | None): the command's standard input.
        path (PathSpec): the path.
    """
    if not is_stdin(path, dash=False):
        return await stat(path)
    try:
        found = await stdin_fstat(stdin)
    except BadDescriptorError as exc:
        raise enoent(path) from exc
    return replace(found, name=path.virtual.rsplit("/", 1)[-1])


def stdin_target(stdin: ByteSource | None) -> str | None:
    """Where descriptor 0's own entry (``/dev/fd/0``) leads: the file,
    directory or device a redirect opened, its links resolved; the null
    device for no input at all; a pipe's name for a pipe, or for a
    descriptor open for writing only, which is the output's pipe; and
    None for no descriptor at all (``<&-``).

    Args:
        stdin (ByteSource | None): the command's standard input.
    """
    if isinstance(stdin, UnreadableInput):
        return None if stdin.closed else PIPE_LINK
    if stdin is None:
        return NULL_DEVICE
    if isinstance(stdin, DeviceInput):
        return stdin.path or NULL_DEVICE
    if isinstance(stdin, (DirectoryInput, SizedInput)) and stdin.path:
        return stdin.path
    if isinstance(stdin, SharedInput):
        if stdin.path:
            return stdin.path
        if stdin.directory is not None and stdin.directory.path:
            return stdin.directory.path
    return PIPE_LINK


async def _reopened(
    stdin: UnreadableInput, path: PathSpec
) -> AsyncIterator[bytes]:
    if stdin.closed:
        raise enoent(path)
    async for chunk in ensure_stream(b""):
        yield chunk


def stdin_by_name(
    stdin: ByteSource | None, path: PathSpec
) -> AsyncIterator[bytes] | None:
    """Standard input as a command that opens it by name (``/dev/stdin``,
    ``/dev/fd/0``) reads it.

    open(2) of the descriptor's link opens its file anew: a descriptor
    never open (``<&-``) is a file that is not there, and one open for
    writing only (``0<&1``) opens again for reading, on an output the
    line has written nothing to yet. None for any other input, which
    reads as it does through the descriptor.

    Args:
        stdin (ByteSource | None): the command's standard input.
        path (PathSpec): the name it opens.
    """
    if not isinstance(stdin, UnreadableInput) or path.raw_path == "-":
        return None
    return _reopened(stdin, path)


def is_stdin(path: PathSpec, dash: bool = True) -> bool:
    """Whether an operand reads stdin.

    Args:
        path (PathSpec): the operand.
        dash (bool): a literal ``-`` names stdin, as it does for most
            GNU tools; util-linux ``rev`` and binutils ``strings`` open it
            as a file, so only ``/dev/stdin`` (or ``/dev/fd/0``) is stdin
            to them.
    """
    return (dash and path.raw_path == "-") or (
        path.virtual in STDIN_PATHS and path.walk_error is None
    )


def never_opened(
    reader: AsyncLineIterator, path: PathSpec, exc: BaseException
) -> bool:
    """Whether a failed read means the operand never opened.

    Nothing arrived from it, and it is neither stdin, which is always
    open, nor a directory, which opens and then fails to read. GNU names
    such an operand as it does a missing one, not as a read error.

    Args:
        reader (AsyncLineIterator): the operand's reader.
        path (PathSpec): the operand.
        exc (BaseException): what the read raised.
    """
    return (
        not reader.loaded
        and not is_stdin(path)
        and not isinstance(exc, IsADirectoryError)
    )


def operand_label(path: PathSpec, stdin_name: str) -> str:
    """The name a command's output gives an operand.

    Only a literal ``-`` is stdin by name: ``/dev/stdin`` reads the same
    bytes, but GNU grep, head and tail name it as the path it is.

    Args:
        path (PathSpec): the operand.
        stdin_name (str): the command's name for ``-``.
    """
    return stdin_name if path.raw_path == "-" else path.raw_path


def operand_header(path: PathSpec | None, after: bool = False) -> bytes:
    """The ``==> name <==`` banner head and tail print above an operand.

    Args:
        path (PathSpec | None): the operand; None for the stdin no operand
            named, which ``-v`` heads with the name ``-`` gets.
        after (bool): whether a block printed before this one, which a
            blank line then separates it from.
    """
    label = (
        STDIN_HEADER_NAME
        if path is None
        else operand_label(path, STDIN_HEADER_NAME)
    )
    return encode_text(("\n" if after else "") + f"==> {label} <==\n")


def shows_headers(verbose: bool, quiet: bool, count: int) -> bool:
    """Whether head or tail banners its operands: under ``-v`` or for more
    than one operand, never under ``-q``.

    Args:
        verbose (bool): ``-v``.
        quiet (bool): ``-q``.
        count (int): the operands as given, a failed one included.
    """
    return (verbose or count > 1) and not quiet


def stdin_stream(
    read: PolymorphicReadFn,
    stdin: ByteSource | None,
    sole: bool = False,
    dash: bool = True,
) -> Callable[[PathSpec], AsyncIterator[bytes]]:
    """Read each operand from its backend, or from stdin for a stdin one.

    Every stdin operand shares one cursor, so a later ``-`` never replays
    bytes an earlier one read, and the cursor never closes the input a
    later one may still read.

    Args:
        read (PolymorphicReadFn): the backend reader.
        stdin (ByteSource | None): the invocation's input.
        sole (bool): stdin has exactly one reader, which takes the input
            itself, so a scan that stops early closes it.
        dash (bool): a literal ``-`` names stdin (see ``is_stdin``).
    """
    backend = normalized_read(read)
    source = resolve_source(stdin)

    async def input_stream() -> AsyncIterator[bytes]:
        async for chunk in source:
            yield chunk

    def stream(path: PathSpec) -> AsyncIterator[bytes]:
        # Bind the backend stream while its mount cache context is active.
        # Byte consumption stays lazy; only stdin needs a shared cursor.
        if not is_stdin(path, dash):
            return backend(path)
        named = stdin_by_name(stdin, path)
        if named is not None:
            return named
        return source if sole else input_stream()

    return stream


def stdin_stat(
    stat: Callable[..., Awaitable[FileStat]],
    dash: bool = True,
) -> Callable[[PathSpec], Awaitable[FileStat]]:
    """Stat each operand on its backend, or as a stream for a stdin one.

    Args:
        stat (Callable): the backend stat.
        dash (bool): a literal ``-`` names stdin (see ``is_stdin``).
    """

    async def probe(path: PathSpec) -> FileStat:
        if is_stdin(path, dash):
            return FileStat(name="-", type=FileType.FIFO)
        return await stat(path)

    return probe


# A ranged read's last window (``window_sizes``).
LAST_WINDOW = 1 << 20


async def ranged_stream(
    read: ReadStreamFn, path: PathSpec, offset: int, end: int | None
) -> AsyncGenerator[bytes, None]:
    """A file's bytes from ``offset`` to ``end``, read a window at a time
    (``window_sizes``, up to ``LAST_WINDOW``), so a reader that stops
    early (tar past a member, ``tail -c +N | head``) costs about what it
    read, and a range-capable backend may answer a window whole. With no
    ``end`` the windows go on until one comes back short, which is where
    the file ends now.

    Args:
        read (ReadStreamFn): ``read(path, offset=, size=)``.
        path (PathSpec): the file.
        offset (int): the first byte.
        end (int | None): the byte past the last; None reads to the end.
    """
    sizes = window_sizes(LAST_WINDOW)
    while end is None or offset < end:
        width = next(sizes)
        size = width if end is None else min(width, end - offset)
        got = 0
        async with aclosing(
            chunks(read(path, offset=offset, size=size))
        ) as source:
            async for part in source:
                got += len(part)
                yield part
        if end is None and got < size:
            return
        offset += size


def stream_output(stream: OpenStream, source: ByteSource) -> OutputStream:
    """Drive an already validated stream through bounded calls.

    Args:
        stream (OpenStream): The eagerly opened command engine.
        source (ByteSource): Its input bytes.
    """
    started = False

    async def output() -> AsyncGenerator[bytes, None]:
        nonlocal started
        started = True
        async with aclosing(stream_output_chunks(stream, source)) as bounded:
            async for chunk in bounded:
                yield chunk

    async def close() -> None:
        await close_stream(stream)
        if not started:
            await close_quietly(source)

    return OutputStream(output(), close)
