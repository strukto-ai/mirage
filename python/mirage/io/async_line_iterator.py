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
from collections.abc import AsyncGenerator

from mirage.io.cooperative import chunks
from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.io.memory import check_memory, memory_room
from mirage.io.pipe import BytePipe, pipe_read_by
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    FstatFn,
    OpenedStat,
    PipeEnd,
    PipeStream,
    UnreadableInput,
)
from mirage.io.yield_budget import YieldBudget
from mirage.types import PathSpec

logger = logging.getLogger(__name__)

# Read bytes past which a mostly read buffer keeps only what is left.
RELEASE = 1 << 16


def lead_width(lead: int) -> int:
    """How many bytes a UTF-8 character with this first byte takes, 1 for
    a byte no character starts with.

    Args:
        lead (int): the first byte.
    """
    if lead < 0xC2 or lead >= 0xF5:
        return 1
    return 2 if lead < 0xE0 else 3 if lead < 0xF0 else 4


def char_width(data: bytes | bytearray, at: int = 0) -> int:
    """How many bytes the character at ``at`` in ``data`` spans, decoded
    as UTF-8.

    Always at least one and never more than what is there, so a caller
    stepping by this never splits a character and never stalls. Bytes
    that decode to one replacement character answer 1, which is what
    ``decode(errors="replace")`` makes of them: a stray continuation
    byte, a lead the encoding never uses, and a sequence cut short by a
    byte that cannot continue it.

    Args:
        data (bytes | bytearray): the buffer, at least one byte past
            ``at``.
        at (int): where the character starts.
    """
    limit = min(lead_width(data[at]), len(data) - at)
    for i in range(1, limit):
        if not 0x80 <= data[at + i] < 0xC0:
            return i
    return limit


class PipeInput:
    """The read end an ``exec`` keeps on a live pipe (``exec 3<"$1"``).

    It holds the pipe, not the name it was opened by. Each read takes a
    stream of its own in the reading command's task and closes it after
    one chunk, so a read that gives up (``timeout``) leaves the rest to the
    next read.

    Args:
        path (PathSpec): the pipe's own path (``/dev/fd/N``).
        end (PipeEnd): the pipe.
    """

    def __init__(self, path: PathSpec, end: PipeEnd) -> None:
        self.path = path
        self._end = end

    def __aiter__(self) -> "PipeInput":
        return self

    async def __anext__(self) -> bytes:
        stream = self._end.stream(self.path)
        try:
            return await anext(stream)
        finally:
            await stream.aclose()

    async def aclose(self) -> None:
        """Nothing stays open between reads."""


class AsyncLineIterator:
    def __init__(self, source: ByteSource) -> None:
        self.input = source
        self._started = False
        self._source: AsyncGenerator[bytes, None] | PipeInput = (
            source if isinstance(source, PipeInput) else chunks(source)
        )
        self._budget = YieldBudget()
        # What was pulled and not yet read is ``_buf[_pos:]``: a read moves
        # the offset, so a line never copies the rest of its chunk.
        self._buf = bytearray()
        self._pos = 0
        self._loaded = 0
        self._exhausted = False
        self.holders = 0
        self._released = False
        self._discarded = False
        self._close_failed = False
        self._pull_lock = asyncio.Lock()
        self._closing = False
        self._pipe = pipe_read_by(source)
        if self._pipe is not None:
            self._pipe.shared = True

    @property
    def position(self) -> int:
        return self._loaded - (len(self._buf) - self._pos)

    def unread(self, data: bytes) -> None:
        """Return a lookahead suffix to a seekable descriptor."""
        self._buf[: self._pos] = data
        self._pos = 0

    def _trim(self) -> None:
        """Let go of what reads have consumed once it is most of a large
        buffer, so a kept descriptor does not hold a loaded rest it read."""
        if self._pos >= len(self._buf):
            self._buf, self._pos = bytearray(), 0
        elif self._pos >= RELEASE and self._pos * 2 >= len(self._buf):
            del self._buf[: self._pos]
            self._pos = 0

    def _append(self, chunk: bytes) -> None:
        """Put a pulled chunk after what is still unread, dropping what was
        read once it is most of the buffer, so appends stay linear."""
        if self._pos * 2 >= len(self._buf):
            del self._buf[: self._pos]
            self._pos = 0
        self._buf += chunk

    @property
    def loaded(self) -> int:
        return self._loaded

    async def _next_chunk(self) -> bytes:
        """The source's next chunk, or nothing when a pull this one waited
        for landed first, so the caller reads its buffer again."""
        self._started = True
        if self._pipe is not None:
            self._pipe.check_reader()
        seen = self._loaded
        async with self._pull_lock:
            if self._loaded != seen:
                return b""
            if self._pipe is not None:
                self._pipe.note_reader()
            try:
                data = await self._source.__anext__()
            finally:
                if self._closing:
                    self._closing = False
                    await self._close_after_pull()
        self._loaded += len(data)
        return data

    async def _close_after_pull(self) -> None:
        """Close the source a discard left to the pull in flight; a close
        that fails is left for the last owner to try again."""
        try:
            await self._source.aclose()
        except Exception:
            self._close_failed = True
            logger.debug("reader close after its pull failed", exc_info=True)
        else:
            self._discarded = True

    def __aiter__(self) -> "AsyncLineIterator":
        return self

    async def __anext__(self) -> bytes:
        line = await self.readline()
        if line is None:
            raise StopAsyncIteration
        return line

    async def readline(self, eol: bytes = b"\n") -> bytes | None:
        """Return next line (without its terminator), or None at EOF.

        Args:
            eol (bytes): the one-byte line terminator.
        """
        data, found = await self.read_until(eol)
        return data if found or data else None

    def ready_line(self) -> bytes | None:
        """Read the next line (without its newline) when all of it has
        arrived; None, reading nothing, for a longer wait, a line too long
        to hand out at once, one a backslash may carry on, or one holding a
        NUL."""
        start = self._pos
        end = self._buf.find(b"\n", start, start + RELEASE)
        if end < 0 or self._buf.endswith(b"\\", start, end):
            return None
        if self._buf.find(b"\0", start, end) >= 0:
            return None
        room = memory_room()
        if room is not None and end - start > room:
            return None
        line = bytes(memoryview(self._buf)[start:end])
        self._pos = end + 1
        self._trim()
        return line

    async def read_until(self, delim: bytes) -> tuple[bytes, bool]:
        """Read up to (not including) ``delim``, or to EOF.

        Args:
            delim (bytes): the one-byte delimiter; ``b"\0"`` for NUL.

        Returns:
            tuple[bytes, bool]: the bytes read and whether the delimiter
            was found (False means EOF ended the read, which is what
            ``read`` reports as status 1).
        """
        if not delim:
            raise ValueError("empty separator")
        parts: list[bytes | bytearray] = []
        held = 0
        try:
            await self._budget.run()
            while True:
                index = self._buf.find(delim, self._pos)
                if index >= 0:
                    check_memory(held + index - self._pos)
                    parts.append(self._buf[self._pos : index])
                    self._pos = index + len(delim)
                    self._trim()
                    return b"".join(parts), True
                if self._exhausted:
                    rest = self._buf[self._pos :]
                    check_memory(held + len(rest))
                    parts.append(rest)
                    self._buf, self._pos = bytearray(), 0
                    return b"".join(parts), False
                # Retain a possible delimiter prefix across source chunks.
                keep = min(len(delim) - 1, len(self._buf) - self._pos)
                split = len(self._buf) - keep
                parts.append(self._buf[self._pos : split])
                held += split - self._pos
                check_memory(held)
                self._pos = split
                try:
                    self._append(await self._next_chunk())
                except StopAsyncIteration:
                    self._exhausted = True
        except BaseException as exc:
            await self._failed(exc, b"".join(parts))
            raise

    async def _failed(self, exc: BaseException, taken: bytes = b"") -> None:
        """Close the source after a failed read, unless it was a reader's
        own cancellation on a pipe an ``exec`` keeps, which stays open with
        what the read had taken put back, or a broken pipe, which ends the
        reader and leaves the rest to the next (``BytePipe.check_reader``).

        Args:
            exc (BaseException): what ended the read.
            taken (bytes): what the read had taken from the buffer.
        """
        if isinstance(exc, PipeClosed):
            return
        if isinstance(self._source, PipeInput) and isinstance(
            exc, asyncio.CancelledError
        ):
            self._buf[: self._pos] = taken
            self._pos = 0
            return
        await self.discard()

    async def peek(self) -> bool:
        """Whether another byte follows, consuming nothing.

        Pulls the source's next chunk only when nothing is buffered, so a
        line still arriving never holds the answer up.

        Returns:
            bool: False at end of input.
        """
        while self._pos >= len(self._buf):
            if self._exhausted:
                return False
            try:
                seen = self._loaded
                await self._budget.run()
                # Another read's pull may have landed during that turn.
                if self._loaded == seen:
                    self._append(await self._next_chunk())
            except StopAsyncIteration:
                self._exhausted = True
            except BaseException as exc:
                await self._failed(exc)
                raise
        return True

    async def read_chunk(self) -> bytes | None:
        """Hand over what is buffered, else the source's next chunk.

        Returns:
            bytes | None: the bytes, or None at end of input.
        """
        try:
            while self._pos >= len(self._buf):
                if self._exhausted:
                    return None
                seen = self._loaded
                await self._budget.run()
                # Another read's pull may have landed during that turn.
                if self._loaded == seen:
                    self._append(await self._next_chunk())
        except StopAsyncIteration:
            self._exhausted = True
            return None
        except BaseException as exc:
            await self._failed(exc)
            raise
        data = bytes(memoryview(self._buf)[self._pos :])
        self._buf, self._pos = bytearray(), 0
        return data

    async def read1(self, size: int) -> bytes:
        """At most ``size`` bytes with at most one pull of the source, as
        a read(2) of a pipe answers (``io.BufferedReader.read1``): what has
        arrived, the rest kept for the next read; b"" at the end of input.

        Args:
            size (int): byte budget.
        """
        if size <= 0:
            return b""
        if self._pos < len(self._buf):
            end = min(self._pos + size, len(self._buf))
            data = bytes(memoryview(self._buf)[self._pos : end])
            self._pos = end
            self._trim()
            return data
        chunk = await self.read_chunk()
        if chunk is None:
            return b""
        if len(chunk) > size:
            self.unread(chunk[size:])
        return chunk[:size]

    async def discard(self) -> None:
        """Close the source and drop what it buffered, for input a failed
        line abandoned. A pull in flight keeps the source until it
        settles and closes it then; a close already running is left to
        finish. Only a close that went through counts: one that failed is
        tried again when the last owner lets go."""
        self._buf, self._pos = bytearray(), 0
        self._exhausted = True
        if self._pull_lock.locked():
            self._closing = True
            return
        try:
            await self._source.aclose()
        except Exception:
            self._close_failed = True
            raise
        # The reader's own wrapper is spent once its close failed, so a
        # retry closes what it wraps itself.
        close = getattr(self.input, "aclose", None)
        if (not self._started or self._close_failed) and close is not None:
            await close()
        self._discarded = True

    async def seek_to(self, end: int) -> None:
        """Move the offset to ``end`` without reading up to it, as an
        lseek of a file's descriptor does: what is buffered and the rest
        of the source are let go of, and a read from here finds the
        input's end.

        Args:
            end (int): the new offset, the file's length.
        """
        await self.discard()
        self._loaded = end

    async def release(self) -> None:
        """Close once no descriptor names this reader, or when the last
        job still holding it ends; a reader a failed read already closed
        is let go of only that once."""
        self._released = True
        if not self.holders and not self._discarded:
            await self.discard()

    async def unhold(self) -> None:
        """End a job's hold, closing a reader its shell already closed
        unless a failed read closed it first (a job killed mid-read)."""
        self.holders -= 1
        if not self.holders and self._released and not self._discarded:
            await self.discard()

    async def reopen(self, source: ByteSource) -> "AsyncLineIterator":
        """Discard this reader for one over ``source`` that keeps its holds
        and its release, for a descriptor a write moved.

        Args:
            source (ByteSource): what the descriptor reads from now on.
        """
        await self.discard()
        lines = AsyncLineIterator(source)
        lines.holders, lines._released = self.holders, self._released
        return lines

    def _next_width(self, delim: bytes | None) -> int:
        """How many buffered bytes the next read needs: the character its
        first byte starts, or the delimiter it may begin; 1 when nothing
        is buffered.

        Args:
            delim (bytes | None): the stop, if any.
        """
        at = self._pos
        if at >= len(self._buf):
            return 1
        need = lead_width(self._buf[at])
        if delim is not None and delim.startswith(
            self._buf[at : at + len(delim)]
        ):
            need = max(need, len(delim))
        return need

    async def read_chars(
        self, count: int, delim: bytes | None
    ) -> tuple[bytes, bool]:
        """Read at most ``count`` characters, stopping early at ``delim``.

        ``read -n`` is "up to N characters or the delimiter, whichever
        first" and ``read -N`` is "exactly N, delimiters included", which
        is this with ``delim`` None. The delimiter is consumed and not
        returned.

        Characters, not bytes: bash counts them in the shell's locale, so
        ``read -n 1`` on ``éx`` assigns ``é`` and leaves ``x``. Counting
        bytes would hand back half a character and leave the other half
        to corrupt the next read. UTF-8 is the only encoding mirage
        decodes, so a byte that starts no valid sequence counts as one
        character on its own, which is what the replacement character it
        decodes to occupies.

        Args:
            count (int): how many characters to read.
            delim (bytes | None): the stop, or None to read through
                delimiters.

        Returns:
            tuple[bytes, bool]: the bytes read and whether the read
            ended on its own terms (the count reached, or the delimiter
            seen) rather than at EOF.
        """
        out = bytearray()
        room = memory_room()
        try:
            taken = 0
            while taken < count:
                await self._budget.run()
                # One pull can split a character or a multibyte delimiter
                # across chunks, so top the buffer up to what the next
                # one takes before reading its first byte as a whole one;
                # no more, so a live pipe's lone `x` is read at once.
                if not self._exhausted and len(
                    self._buf
                ) - self._pos < self._next_width(delim):
                    try:
                        self._append(await self._next_chunk())
                    except StopAsyncIteration:
                        self._exhausted = True
                    continue
                if self._pos >= len(self._buf):
                    self._trim()
                    return bytes(out), False
                if delim is not None and self._buf.startswith(
                    delim, self._pos
                ):
                    self._pos += len(delim)
                    self._trim()
                    return bytes(out), True
                # Charge the yield budget per small batch. At most one
                # character starts per byte. Leave possible delimiter
                # prefixes for the check above, including across pulls.
                start = self._pos
                piece = self._buf[start : start + min(128, count - taken)]
                if delim:
                    stop = piece.find(delim[:1], 1)
                    if stop >= 0:
                        del piece[stop:]
                chars = len(piece)
                if not piece.isascii():
                    at = start
                    chars = 0
                    while at < start + len(piece):
                        if not self._exhausted and at + lead_width(
                            self._buf[at]
                        ) > len(self._buf):
                            break
                        at += char_width(self._buf, at)
                        chars += 1
                    piece = self._buf[start:at]
                self._pos += len(piece)
                if 0 in piece:
                    chars -= piece.count(0)
                    piece = piece.replace(b"\0", b"")
                if room is not None and len(out) + len(piece) > room:
                    raise MemoryExhausted()
                out += piece
                taken += chars
            self._trim()
            return bytes(out), True
        except BaseException as exc:
            await self._failed(exc, bytes(out))
            raise


class SharedInput:
    """Standard input that the commands of one group, loop or shell read
    in turn, as bash's all read one open descriptor.

    What one command reads the next does not see again: ``read`` takes
    its line off ``lines`` and leaves the rest buffered there, and any
    other command iterates this object for that rest, then for what the
    source still holds. A command that stops early never closes the
    source, since a later command may still read it; whoever opened the
    source closes it, and a failed line discards it.

    One over a live pipe names it in ``pipe``; a process substitution a
    descriptor of the shell still names when its command ends goes on
    with the shell (``exec 3< <(cmd)``, ``f() { exec 3<"$1"; }; f
    <(cmd)``).

    Args:
        source (ByteSource | AsyncLineIterator): what the descriptor
            reads, or the line buffer of the descriptor it duplicates.
        pipe (PathSpec | None): the live pipe a duplicated descriptor
            reads; one built over a ``PipeStream`` takes that stream's.
        seekable (bool): whether the descriptor reads a file, which a
            command may read again from where the last one stopped.
        fstat (FstatFn | None): the stat of the file a redirect opened,
            asked only by a command that wants it (``wc < file`` sizes
            its output by it, ``stat -`` reports it), as one asks
            ``fstat``; None for anything else.
        directory (DirectoryInput | None): the directory the descriptor
            opened, which every read of it fails on and a command asks
            of what is attached as ``fstat`` answers; one built over a
            ``DirectoryInput`` takes it.
        path (str | None): the file a redirect opened, its links
            resolved, which descriptor 0's own link names; None for
            anything else.
    """

    def __init__(
        self,
        source: ByteSource | AsyncLineIterator,
        pipe: PathSpec | None = None,
        *,
        seekable: bool = False,
        fstat: FstatFn | None = None,
        directory: DirectoryInput | None = None,
        path: str | None = None,
    ) -> None:
        self.seekable = seekable
        self.fstat = fstat
        self.path = path
        self.directory = (
            source if isinstance(source, DirectoryInput) else directory
        )
        self.lines = (
            source
            if isinstance(source, AsyncLineIterator)
            else AsyncLineIterator(source)
        )
        self.pipe = (
            source.path
            if isinstance(source, (PipeStream, PipeInput))
            else pipe
        )

    def __aiter__(self) -> "SharedInput":
        return self

    def dup(self) -> "SharedInput":
        """Another descriptor on the same open file, as ``dup`` makes:
        a read through either moves the one offset."""
        return SharedInput(
            self.lines,
            self.pipe,
            seekable=self.seekable,
            fstat=self.fstat,
            directory=self.directory,
            path=self.path,
        )

    async def __anext__(self) -> bytes:
        chunk = await self.lines.read_chunk()
        if chunk is None:
            raise StopAsyncIteration
        return chunk

    async def discard(self) -> None:
        """Close the source for good, for a line that failed reading it."""
        await self.lines.discard()

    async def remaining(self) -> tuple[int, int] | None:
        """Where reading stands in the regular file a redirect opened and
        where that file ends, as lseek and fstat tell GNU's tail and wc;
        None for input that is no such file, or whose length its store
        does not vouch for (``OpenedStat.size``): a pipe, a device, a
        file of no known length."""
        if (
            not self.seekable
            or self.path is None
            or not isinstance(self.fstat, OpenedStat)
        ):
            return None
        size = await self.fstat.size()
        if size is None:
            return None
        return min(self.lines.position, size), size

    async def seek_to(self, end: int) -> None:
        """Move the offset to ``end`` without reading up to it
        (``AsyncLineIterator.seek_to``), for every descriptor on this
        open file.

        Args:
            end (int): the new offset, the file's length.
        """
        await self.lines.seek_to(end)

    def named(self) -> str | None:
        """The name the regular file a redirect opened has now, which a
        command that reads it where it seeks reads it through (``tail <
        f``): the one it was opened by, moved along a rename the line
        makes; None once the line removed it or renamed another over it,
        and for input that is no such file."""
        if self.path is None or not isinstance(self.fstat, OpenedStat):
            return None
        where = self.fstat.named()
        return None if where is None else where.virtual


def share(stdin: ByteSource | None) -> ByteSource | None:
    """The one descriptor a construct hands every command it runs.

    ``< /dev/null``, ``< dir`` and ``<&-`` stay as they are: none reads a
    byte, so there is no position to share, and the type tells a command
    what is attached.

    Args:
        stdin (ByteSource | None): the construct's standard input.
    """
    if stdin is None or isinstance(
        stdin, (SharedInput, DeviceInput, DirectoryInput, UnreadableInput)
    ):
        return stdin
    return SharedInput(stdin)


def pipe_reader_of(stdin: ByteSource | None) -> BytePipe | None:
    """The pipe a command's stdin reads, shared or not: one of a shell
    line, or a ``<( )``'s; None when it reads none.

    Args:
        stdin (ByteSource | None): the command's standard input.
    """
    given = stdin.lines.input if isinstance(stdin, SharedInput) else stdin
    if isinstance(given, PipeStream):
        return given.end.pipe
    return pipe_read_by(given)


def line_buffer(stdin: ByteSource) -> AsyncLineIterator:
    """The line reader ``read``, ``mapfile`` and ``select`` take input
    from: a shared descriptor's own, so what they leave the next command
    reads, else one over ``stdin`` alone.

    Args:
        stdin (ByteSource): the command's standard input.
    """
    if isinstance(stdin, SharedInput):
        return stdin.lines
    return AsyncLineIterator(stdin)


async def release_inputs(
    inputs: list[SharedInput], keep: list[SharedInput] | None = None
) -> None:
    """Close unreferenced read cursors once, preserving duplicate descriptors.

    Args:
        inputs (list[SharedInput]): cursors whose owner finished.
        keep (list[SharedInput] | None): cursors another owner still holds.
    """
    retained = {id(source.lines) for source in keep or []}
    for source in inputs:
        if id(source.lines) not in retained:
            retained.add(id(source.lines))
            await source.lines.release()


def hold_inputs(inputs: list[SharedInput]) -> list[SharedInput]:
    """Keep each reader a job inherits open until the job ends, as the
    descriptor's: a write that replaces it hands the hold on.

    Args:
        inputs (list[SharedInput]): the job's inherited descriptors.
    """
    held = list({id(source.lines): source for source in inputs}.values())
    for source in held:
        source.lines.holders += 1
    return held
