import logging
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from contextlib import aclosing
from typing import Any

from mirage.commands.builtin.generic.tail.constants import MAX_WINDOW
from mirage.commands.builtin.generic.tail.types import TailCounts
from mirage.commands.builtin.utils.links import mounts_of
from mirage.commands.builtin.utils.stream import (
    ranged_stream,
    regular_input,
    resolve_source,
)
from mirage.commands.types import Context
from mirage.io.constants import CHUNK_SIZE
from mirage.io.cooperative import chunks
from mirage.io.memory import memory_room
from mirage.io.stream import slice_stream
from mirage.io.types import ByteSource, SeekableInput, materialize
from mirage.io.yield_budget import YieldBudget
from mirage.rs.select import progress
from mirage.rs.stream import close_stream, open_stream
from mirage.types import PathSpec, ReadStreamFn

logger = logging.getLogger(__name__)


async def records_from_end(
    read_range: Callable[..., Any],
    path: PathSpec,
    low: int,
    size: int,
    n: int,
    terminator: int,
) -> AsyncGenerator[bytes, None] | None:
    """The last ``n`` records of a file's bytes from ``low`` to ``size``,
    found reading windows back from the end, each twice the last up to
    ``MAX_WINDOW``, and streamed from where they start; None when a
    window comes back short, the file changing under the read, for the
    caller to read it whole. The windows read past on the way are handed
    on again while they and the next fit in ``MAX_WINDOW`` and the
    workspace's memory room; past that, the bytes after the records are
    read again.

    Args:
        read_range (Callable[..., Any]): ``read_range(path, offset=,
            size=)``.
        path (PathSpec): the file.
        low (int): the first byte the records may start at.
        size (int): the file's length.
        n (int): how many records, more than none.
        terminator (int): the byte that ends a record.
    """
    end = size
    window = CHUNK_SIZE
    held: list[bytes] | None = []
    budget = YieldBudget()
    selector = open_stream(
        "select",
        {
            "mode": "reverse",
            "unit": "records",
            "count": str(n),
            "terminator": terminator,
        },
    )
    try:
        while end > low:
            await budget.run()
            start = max(low, end - window)
            if held is not None:
                room = memory_room()
                if size - start > MAX_WINDOW or (
                    room is not None and size - start > room
                ):
                    held = None
            data = await materialize(
                read_range(path, offset=start, size=end - start)
            )
            if len(data) != end - start:
                return None
            selected: int | None = None
            for stop in range(len(data), 0, -CHUNK_SIZE):
                offset = max(0, stop - CHUNK_SIZE)
                selector.feed(data[offset:stop])
                while selector.busy():
                    await budget.run()
                    selector.drain()
                if selector.done():
                    selected = offset + progress(selector).consumed
                    break
                await budget.run()
            if selected is not None or start == low:
                first = selected if selected is not None else 0
                return _records_then(
                    data[first:], held, read_range, path, end, size
                )
            end = start
            window = min(window * 2, MAX_WINDOW)
            if held is not None:
                held.append(data)
            del data
        return _records_then(b"", None, read_range, path, size, size)
    finally:
        await close_stream(selector)


async def _records_then(
    found: bytes,
    held: list[bytes] | None,
    read_range: Callable[..., Any],
    path: PathSpec,
    end: int,
    size: int,
) -> AsyncGenerator[bytes, None]:
    """What a backward read found, then the bytes after its window: the
    windows it read past, or read again when it let them go.

    Args:
        found (bytes): the found records' first window, from where they
            start.
        held (list[bytes] | None): the windows read past, last first;
            None when they were let go.
        read_range (Callable[..., Any]): the file's byte-window reader.
        path (PathSpec): the file.
        end (int): where that window ended.
        size (int): the file's length.
    """
    async for part in chunks(found):
        yield part
    if held:
        for window in reversed(held):
            async for part in chunks(window):
                yield part
    elif end < size:
        async with aclosing(
            ranged_stream(read_range, path, end, size)
        ) as rest:
            async for part in rest:
                yield part


class _NameLost(Exception):
    """What a window of standard input's file raises once its name no
    longer leads to the file tail measured (``_held``): the line removed
    it or renamed another over it, or the name holds less than it did.
    The bytes before ``offset`` were read; the rest is the descriptor's
    alone.

    Args:
        offset (int): where in the file the bytes read end.
    """

    def __init__(self, offset: int) -> None:
        super().__init__(offset)
        self.offset = offset


async def tail_input(
    ctx: Context, read: ReadStreamFn | None, counts: TailCounts
) -> AsyncGenerator[bytes, None] | None:
    """Standard input where a redirect opened a regular file, tailed as
    GNU's tail seeks one: what the counts keep of the file from where
    reading stands to its end, read there alone, and the offset left at
    the end; None to read it through: counts that run forward (``-n
    +N``), input that is no such file, a mount that reads no byte ranges,
    and a file that changes under the read or loses its name before the
    records are found; one the line renames is read at its new name, as
    a descriptor holds its file wherever the name goes, and one that
    loses its name once they are found is read on through the
    descriptor (``_left_at_end``).

    Args:
        ctx (Context): the invocation, its standard input and mounts.
        read (ReadStreamFn | None): the byte-window reader, ``read(path,
            offset=, size=)``; None reads standard input through.
        counts (TailCounts): what tail keeps.
    """
    if read is None or counts.from_line is not None:
        return None
    mounts = mounts_of(ctx)
    found = await regular_input(ctx.stdin, mounts)
    name = None if found is None else found[0].named()
    if (
        found is None
        or name is None
        or mounts is None
        or mounts.answers is None
        or not mounts.answers(name, "read_range")
    ):
        return None
    stdin, offset, size = found
    where = PathSpec.from_str_path(name)
    held = _held(read, stdin)
    source: AsyncGenerator[bytes, None] | None
    if counts.from_byte is not None:
        start = min(size, offset + max(0, counts.from_byte - 1))
        source = ranged_stream(held, where, start, size)
    elif counts.byte_count is not None:
        start = max(offset, size - abs(counts.byte_count))
        source = ranged_stream(held, where, start, size)
    else:
        n = counts.lines if counts.lines is not None else 10
        try:
            source = await records_from_end(
                held, where, offset, size, abs(n), counts.terminator
            )
        except _NameLost as gone:
            logger.debug(
                "tail reads %s through: it lost its name: %r",
                name,
                gone.__cause__,
            )
            return None
        if source is None:
            return None
    return _left_at_end(source, ctx.stdin, stdin, offset, size)


def _held(read: ReadStreamFn, stdin: SeekableInput) -> ReadStreamFn:
    """``read`` at the name standard input's file has as each window is
    asked, not the one it had when tail began: a rename the line makes
    meanwhile moves it, as a descriptor holds its file wherever the name
    goes. A window fails with ``_NameLost`` where the name no longer
    leads to the file: the line removed it or renamed another over it,
    its read finds nothing there (a removal elsewhere in the line), or it
    comes back short of the length tail measured.

    Args:
        read (ReadStreamFn): the byte-window reader.
        stdin (SeekableInput): the descriptor.
    """

    async def window(
        path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        name = stdin.named()
        if name is None:
            raise _NameLost(offset)
        got = 0
        try:
            async with aclosing(
                chunks(
                    read(
                        PathSpec.from_str_path(name),
                        offset=offset,
                        size=size,
                    )
                )
            ) as source:
                async for chunk in source:
                    got += len(chunk)
                    yield chunk
        except FileNotFoundError as exc:
            raise _NameLost(offset + got) from exc
        if size is not None and got < size:
            raise _NameLost(offset + got)

    return window


async def _left_at_end(
    source: AsyncGenerator[bytes, None],
    given: ByteSource | None,
    stdin: SeekableInput,
    offset: int,
    size: int,
) -> AsyncGenerator[bytes, None]:
    """A tail of standard input, then its offset at the file's end, as
    the tail that seeks there leaves it, however the reader left. A file
    that loses its name partway (``_NameLost``) is read on through the
    descriptor to its end, as GNU's reads the file it holds whatever its
    name: what tail promised comes whole, or the descriptor's own read
    fails.

    Args:
        source (AsyncGenerator[bytes, None]): what tail prints.
        given (ByteSource | None): standard input as the command has it,
            which reads the descriptor on from ``offset``.
        stdin (SeekableInput): the descriptor.
        offset (int): where reading stood when tail began.
        size (int): the file's length.
    """
    through = False
    try:
        try:
            async with aclosing(source) as parts:
                async for part in parts:
                    yield part
        except _NameLost as gone:
            logger.debug(
                "tail reads standard input on from %d: its file lost its "
                "name: %r",
                gone.offset,
                gone.__cause__,
            )
            through = True
            async with aclosing(
                slice_stream(
                    chunks(resolve_source(given)), gone.offset - offset
                )
            ) as rest:
                async for part in rest:
                    yield part
    finally:
        if not through:
            await stdin.seek_to(size)
