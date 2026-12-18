import asyncio
import functools
import inspect
import logging
import math
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any, Callable

from mirage.commands.builtin.utils.constants import STDIN_HEADER_NAME
from mirage.commands.builtin.utils.links import dispatch_of, mounts_of
from mirage.commands.builtin.utils.operands import (
    operand_lines,
    operands_io,
    report_fs_error,
    say,
    split_opened,
)
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    operand_header,
    ranged_stream,
    regular_input,
    resolve_source,
    shows_headers,
    stdin_stat,
    stdin_stream,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import REFUSED
from mirage.commands.spec.flag_view import FlagView, typed_text
from mirage.commands.spec.types import FlagValue
from mirage.errors.constants import FS_ERRORS, READ_FAILURES
from mirage.errors.fs import enoent, fs_strerror
from mirage.execution.process.session import SessionProcesses
from mirage.io.cooperative import CHUNK_SIZE, chunks
from mirage.io.memory import check_memory, memory_room
from mirage.io.stream import (
    OutputStream,
    async_chain,
    close_quietly,
    slice_stream,
)
from mirage.io.types import (
    ByteSource,
    IOResult,
    SeekableInput,
    materialize,
)
from mirage.io.yield_budget import YieldBudget
from mirage.observe.context import revision_for
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import loop_refused, refused, scan
from mirage.rs.select import progress
from mirage.rs.stream import close_stream, open_stream
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import (
    FileStat,
    FileType,
    JsonValue,
    PathSpec,
    PolymorphicReadFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.quote import shell_quote

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class TailCounts:
    """``-n``/``-c`` split by the end they count from.

    A leading ``+`` counts forward from the start, 1-indexed, so ``+0``
    and ``+1`` both mean the whole input; any other spelling counts back
    from the end.

    Args:
        lines (int | None): lines kept from the end.
        from_line (int | None): the line printing starts at.
        byte_count (int | None): bytes kept from the end.
        from_byte (int | None): the byte printing starts at.
        terminator (int): the byte that ends a line, NUL under ``-z``.
    """

    lines: int | None = None
    from_line: int | None = None
    byte_count: int | None = None
    from_byte: int | None = None
    terminator: int = 10


@dataclass(frozen=True, slots=True)
class TailFlags:
    """The tail flag bag, parsed once.

    Args:
        counts (TailCounts): ``-n``/``-c`` and their ``+N`` forms.
        quiet (bool): ``-q``; never print headers.
        verbose (bool): ``-v``; always print headers.
        follow (bool): ``-f``/``--follow``; keep reading as the file
            grows.
        follow_name (bool): ``--follow=name``/``-F``; a file that goes
            away is reported, and picked up again under ``--retry``.
        retry (bool): ``--retry``/``-F``; keep trying a file that is
            missing or vanishes.
        interval (float): ``-s``; seconds between polls.
        pid (int | None): ``--pid``; a follow ends once this process is
            gone, and 0 names none.
    """

    counts: TailCounts
    quiet: bool = False
    verbose: bool = False
    follow: bool = False
    follow_name: bool = False
    retry: bool = False
    interval: float = 1.0
    pid: int | None = None


RETRY_IGNORED = (
    b"tail: warning: --retry ignored; --retry is useful only when following\n"
)
RETRY_INITIAL = b"tail: warning: --retry only effective for the initial open\n"
PID_IGNORED = (
    b"tail: warning: PID ignored; --pid=PID is useful only when following\n"
)
# What tail's scan reads, each value where it was typed.
_SCANNED = (
    "lines",
    "bytes",
    "sleep_interval",
    "pid",
    "max_unchanged_stats",
    "follow",
)
MAX_WINDOW = 1 << 20
# A name is what -F follows, and standard input has none.
STDIN_BY_NAME = b"tail: cannot follow '-' by name\n"
# What a waited-for name is announced as when it turns up: a missing file
# has appeared, an untailable one (a directory) has become accessible.
APPEARED = "has appeared;  following new file"
ACCESSIBLE = "has become accessible"


def _follow_flags(fl: FlagView, how: str | None) -> tuple[bool, bool, bool]:
    """``-f``, ``--follow[=HOW]`` and ``-F`` as (follow, by name, retry).

    Args:
        fl (FlagView): the tail flag view.
        how (str | None): the last ``--follow`` word mirage-rs read, if
            one was typed.
    """
    raw = fl.raw("follow")
    # -F is --follow=name --retry. The mode is whichever of -f/--follow
    # and -F came last, GNU's own order (`-F --follow=descriptor` follows
    # the descriptor), while -F's --retry half stays on either way. A
    # last --follow with no word follows the descriptor, whatever word an
    # earlier one gave (`--follow=name -f`).
    typed = [
        k
        for k in fl.typed_order("follow", "F")
        if (k == "F" and fl.as_bool("F"))
        or (k == "follow" and raw is not None and raw is not False)
    ]
    if not typed:
        return False, False, fl.as_bool("retry")
    by_name = (
        isinstance(raw, str) and how == "name"
        if typed[-1] == "follow"
        else True
    )
    return True, by_name, fl.as_bool("retry") or "F" in typed


def _counts_of(value: JsonValue) -> tuple[int | None, int | None]:
    """A count mirage-rs read as (from the end, from the start).

    Args:
        value (JsonValue): ``{"count", "from_start"}``, or None.
    """
    if value is None:
        return None, None
    assert isinstance(value, dict)
    count = value["count"]
    assert isinstance(count, int)
    return (None, count) if value["from_start"] else (count, None)


def _read_ends(counts: TailCounts) -> bool:
    """Whether a read that fails after its operand opened ends tail.

    GNU tail reads what it prints in one pass under a byte count, from
    either end, and under ``-n +1`` (or ``+0``), which skips nothing; a
    read that fails in that pass exits 1 at once, so no later operand
    opens and nothing is followed. A count of lines from the end, or of
    lines to skip, reports the failure and goes on to the next operand.

    Args:
        counts (TailCounts): what tail prints.
    """
    return (
        counts.byte_count is not None
        or counts.from_byte is not None
        or (counts.from_line is not None and counts.from_line <= 1)
    )


def _typed_values(
    occurrences: Sequence[tuple[str, FlagValue]],
) -> list[tuple[str, str]]:
    """The values tail checks, as its scan reads them in the order typed,
    a count as its digits: a ``--follow`` with no word (``-f``) has
    nothing to check.

    Args:
        occurrences (Sequence[tuple[str, FlagValue]]): the options read.
    """
    return [
        (name, typed_text(value))
        for name, value in occurrences
        if not isinstance(value, bool)
    ]


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What tail refuses among the options typed before a refused word.

    GNU tail checks each count, interval, PID and ``--follow`` word as its
    getopt loop takes it, and the loop stops at the first word getopt
    refuses, so `tail --follow=bogus --nope` refuses the word.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; tail's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: tail's stderr and exit status, or None
            when nothing before the word is refused.
    """
    fl = FlagView(ctx.flags, spec=SPECS["tail"])
    typed = _typed_values(fl.occurrences_before(refusals[0][0], *_SCANNED))
    return loop_refused("tail", [*typed, (REFUSED, "")])


def parse_flags(flags: Mapping[str, FlagValue]) -> TailFlags | IOResult:
    """tail's options, the values read by mirage-rs before any operand is
    resolved.

    Args:
        flags (Mapping[str, FlagValue]): the parsed flags.

    Returns:
        TailFlags | IOResult: the flags, or tail's refusal of a value.
    """
    fl = FlagView(flags, spec=SPECS["tail"])
    try:
        values = scan("tail", _typed_values(fl.occurrences(*_SCANNED)))
    except StreamRefusal as refusal:
        return refused(refusal)
    how = values.get("follow")
    follow, by_name, retry = _follow_flags(
        fl, how if isinstance(how, str) else None
    )
    # The last of -q and -v decides, as in GNU tail, and so does the last
    # of -n and -c.
    order = fl.typed_order("quiet", "silent", "verbose")
    headers = order[-1] if order else None
    units = fl.typed_order("lines", "bytes")
    unit = units[-1] if units else None
    lines, from_line = _counts_of(None if unit == "bytes" else values["lines"])
    byte_count, from_byte = _counts_of(
        None if unit == "lines" else values["bytes"]
    )
    interval = values["sleep_interval"]
    assert interval is None or isinstance(interval, (int, float))
    pid = values["pid"]
    assert pid is None or isinstance(pid, int)
    return TailFlags(
        counts=TailCounts(
            lines,
            from_line,
            byte_count,
            from_byte,
            0 if fl.as_bool("zero_terminated") else 10,
        ),
        quiet=headers in ("quiet", "silent"),
        verbose=headers == "verbose",
        follow=follow,
        follow_name=by_name,
        retry=retry,
        interval=math.inf if interval is None else float(interval),
        pid=pid,
    )


async def tail(
    src: bytes | AsyncIterator[bytes],
    *,
    n: int | None = None,
    c: int | None = None,
    from_line: int | None = None,
    from_byte: int | None = None,
    terminator: int = 10,
) -> AsyncGenerator[bytes, None]:
    forward = from_byte is not None or from_line is not None
    byte_mode = from_byte is not None or (from_line is None and c is not None)
    count = (
        max(0, from_byte - 1)
        if from_byte is not None
        else max(0, from_line - 1)
        if from_line is not None
        else abs(c)
        if c is not None
        else abs(n if n is not None else 10)
    )
    engine = open_stream(
        "select",
        {
            "mode": "skip" if forward else "last",
            "unit": "bytes" if byte_mode else "records",
            "count": str(count),
            "terminator": terminator,
        },
    )
    budget = YieldBudget()
    try:
        async with aclosing(chunks(src)) as source:
            if engine.done():
                return
            async for chunk in source:
                if output := engine.feed(chunk):
                    yield output
                while engine.busy():
                    await budget.run()
                    if output := engine.drain():
                        yield output
                if not forward:
                    check_memory(progress(engine).retained)
        if output := engine.finish():
            yield output
        while engine.busy():
            await budget.run()
            if output := engine.drain():
                yield output
    finally:
        await close_stream(engine)


async def tail_multi(
    paths: list[PathSpec | bytes],
    *,
    read: Callable[..., Any],
    n: int | None = None,
    c: int | None = None,
    from_line: int | None = None,
    from_byte: int | None = None,
    terminator: int = 10,
    show_headers: bool = False,
    unread: Mapping[str, bytes] | None = None,
    io: IOResult | None = None,
    selected: bool = False,
    read_ends: bool = False,
) -> AsyncIterator[bytes]:
    """Run tail over multiple already-resolved paths.

    Globs are expanded by the caller, so ``paths`` is a flat list of concrete
    entries. When ``show_headers`` is set a ``==> path <==`` banner is emitted
    before each file (POSIX/GNU tail with multiple files), separated by a blank
    line between files. The per-file source is produced lazily by ``read``.

    Args:
        paths (list[PathSpec | bytes]): Resolved paths, only
            ``.virtual`` read, and the stderr line of each operand that
            did not open, said on ``io`` where it stood.
        read (Callable[..., Any]): Bound reader called as ``read(path)``;
            returns bytes, an awaitable of bytes, or an async byte iterator.
        unread (Mapping[str, bytes] | None): operands that opened but do
            not read (a directory): each prints its header, then its line.
        io (IOResult | None): the result a failed read is reported on,
            so the next operand still prints; None lets it raise.
        read_ends (bool): a read that fails after its operand opened
            ends tail there (``_read_ends``), the later operands unsaid.
    """
    unread = unread or {}
    lines = operand_lines(paths, unread)
    printed = 0
    for i, p in enumerate(paths):
        if isinstance(p, bytes):
            if io is not None:
                await say(io, lines.pop(i))
            continue
        header = b""
        if show_headers:
            # The blank line goes before a printed block, not an operand:
            # a file after one that printed nothing starts without it.
            header = operand_header(p, printed > 0)
        pending = header
        if p.raw_path in unread:
            if pending:
                yield pending
                printed += 1
            if io is not None:
                await say(io, lines.pop(i))
            continue
        # A stream opens on its first read, so the header waits for that
        # read: an operand whose open is refused prints no header, as
        # tailGeneric's whole read does.
        try:
            source = read(p)
            if inspect.isawaitable(source):
                source = await source
            output = (
                chunks(source)
                if selected
                else tail(
                    source,
                    n=n,
                    c=c,
                    from_line=from_line,
                    from_byte=from_byte,
                    terminator=terminator,
                )
            )
            async with aclosing(output) as parts:
                async for chunk in parts:
                    if pending:
                        yield pending
                        pending = b""
                    yield chunk
        except FS_ERRORS as exc:
            if io is None:
                raise
            # A read that fails once the stat passed (a table past its
            # read cap) is reported, and the next operand still prints.
            # The open succeeded, so a read failure still heads it; the
            # report lands first, as a reader may stop at the header.
            await report_fs_error(io, "tail", p, exc)
            if pending and isinstance(exc, READ_FAILURES):
                yield pending
                pending = b""
            if read_ends and isinstance(exc, READ_FAILURES):
                return
        else:
            if pending:
                yield pending
                pending = b""
        if header and not pending:
            printed += 1


def _note(io: IOResult, message: str) -> None:
    """Say a diagnostic raised while the output streams on the result.

    tail's stdout is a stream the caller drains, as the file grows when
    it follows, and a notice raised mid-stream goes out among it
    (``add_stderr``).

    Args:
        io (IOResult): the result handed back with the stream.
        message (str): the ``tail: ...`` line, newline included.
    """
    io.add_stderr(encode_text(message))


async def _counted(source: Any, box: list[int]) -> AsyncGenerator[bytes, None]:
    """Pass a source through, adding up the bytes it yields.

    Args:
        source (Any): bytes, an awaitable of bytes, or an async iterator.
        box (list[int]): one-slot counter the total lands in.
    """
    if inspect.isawaitable(source):
        source = await source
    async with aclosing(chunks(source)) as stream:
        async for chunk in stream:
            box[0] += len(chunk)
            yield chunk


def _past(
    read: Callable[..., Any],
    path: PathSpec,
    offset: int,
    size: int | None,
    seen: list[int],
) -> OutputStream:
    """A window of a file read whole, streamed: the bytes before
    ``offset`` are read and dropped a chunk at a time, never held, so a
    backend with no ranged read costs the file's length in time and a
    chunk in memory.

    Args:
        read (Callable[..., Any]): bound whole-file reader.
        path (PathSpec): the file.
        offset (int): the window's first byte.
        size (int | None): its length, None for the rest.
        seen (list[int]): one-slot counter of every byte read, the
            dropped ones included, which is the file's length once a
            window to the end is drained.
    """
    return slice_stream(_counted(read(path), seen), offset, size)


async def _records_from_end(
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


async def _tail_input(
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
            source = await _records_from_end(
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
            async with aclosing(_read_on(given, gone.offset - offset)) as rest:
                async for part in rest:
                    yield part
    finally:
        if not through:
            await stdin.seek_to(size)


async def _read_on(
    given: ByteSource | None, skip: int
) -> AsyncGenerator[bytes, None]:
    """Standard input read on from where it stands to its end, past its
    first ``skip`` bytes.

    Args:
        given (ByteSource | None): standard input.
        skip (int): the bytes already printed from where it stands.
    """
    async with aclosing(chunks(resolve_source(given))) as source:
        async for part in source:
            if skip >= len(part):
                skip -= len(part)
                continue
            yield part[skip:] if skip else part
            skip = 0


async def _tail_file(
    path: PathSpec,
    *,
    read: PolymorphicReadFn,
    size_of: Callable[[PathSpec], Awaitable[int | None]],
    read_range: ReadStreamFn | None,
    last_lines: Callable[[PathSpec, int], Awaitable[bytes | None]] | None,
    counts: TailCounts,
    box: list[int] | None = None,
    sought: Callable[[], Awaitable[AsyncGenerator[bytes, None] | None]]
    | None = None,
) -> AsyncGenerator[bytes, None]:
    """One operand's tail, a count from the end read backwards in windows
    where the backend reads ranges and the size is known, and a print
    from a byte (``-c +N``) read from that byte on.

    Args:
        path (PathSpec): the operand.
        read (PolymorphicReadFn): bound whole-file reader.
        size_of (Callable): the size to seek from, or None to stream.
        read_range (ReadStreamFn | None): the backend's byte window.
        last_lines (Callable | None): the mount's ``last_lines``.
        counts (TailCounts): what to print.
        box (list[int] | None): receives where in the file the print
            ended, which a follow polls from.
    """
    n = counts.lines if counts.lines is not None else 10
    from_end = counts.from_line is None and counts.from_byte is None
    if is_stdin(path) and sought is not None:
        found = await sought()
        if found is not None:
            async with aclosing(found) as source:
                async for part in source:
                    yield part
            return
    if (
        not is_stdin(path)
        and counts.from_byte is not None
        and counts.from_byte > MAX_WINDOW
        and read_range is not None
        and revision_for(path.virtual) is None
    ):
        # +N is one-based. Seek only past at least a window: a nearer
        # start costs about as much read through, and needs no size.
        size = await size_of(path)
        if size:
            if box is not None:
                box[0] = size
            offset = counts.from_byte - 1
            if offset >= size:
                # Nothing to print, but the file opens first, as GNU's
                # does, so one that may not be read fails as it would: its
                # last byte is read for that.
                await materialize(
                    ranged_stream(read_range, path, size - 1, size)
                )
                return
            async with aclosing(
                ranged_stream(read_range, path, offset, size)
            ) as source:
                async for part in source:
                    yield part
            return
    if not is_stdin(path) and from_end:
        if (
            counts.byte_count is None
            and counts.terminator == 10
            and last_lines is not None
        ):
            answer = await last_lines(path, abs(n))
            if answer is not None:
                async for part in chunks(answer):
                    yield part
                return
        if read_range is not None and revision_for(path.virtual) is None:
            size = await size_of(path)
            if size is not None and size > 0:
                if box is not None:
                    box[0] = size
                if counts.byte_count is not None:
                    offset = max(0, size - abs(counts.byte_count))
                    if offset == size:
                        return
                    async with aclosing(
                        ranged_stream(read_range, path, offset, size)
                    ) as source:
                        async for part in source:
                            yield part
                    return
                if n == 0:
                    return
                found = await _records_from_end(
                    read_range, path, 0, size, abs(n), counts.terminator
                )
                if found is not None:
                    async with aclosing(found) as source:
                        async for part in source:
                            yield part
                    return
    count = counts.byte_count if counts.byte_count is not None else n
    if box is not None and from_end and count == 0:
        # Nothing to print, but the follow starts at the file's end.
        box[0] = 0
        async with aclosing(_counted(read(path), box)) as drained:
            async for _ in drained:
                pass
        return
    raw = read(path)
    if box is not None:
        box[0] = 0
        raw = _counted(raw, box)
    elif inspect.isawaitable(raw):
        raw = await raw
    async with aclosing(
        tail(
            raw,
            n=counts.lines,
            c=counts.byte_count,
            from_line=counts.from_line,
            from_byte=counts.from_byte,
            terminator=counts.terminator,
        )
    ) as output:
        async for part in output:
            yield part


async def _polled_stat(dispatch: DispatchFn, path: PathSpec) -> FileStat:
    """A follow poll's stat: what the backend holds now, at the dispatcher.

    Past the mount's index and past the stat the command's freshness
    probe kept: the poll looks for exactly the change neither has yet.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the followed file.
    """
    found: FileStat | None
    found, _ = await dispatch("stat", path, fresh=True)
    if found is None:
        raise enoent(path)
    return found


async def _polled_window(
    dispatch: DispatchFn,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
) -> AsyncIterator[bytes]:
    """A follow poll's ranged read: what the backend holds now in a
    window, at the dispatcher.

    A direct read, never served from the file cache nor kept in it: the
    poll looks for exactly the bytes a cached copy does not have yet.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the followed file.
        offset (int): where the window starts.
        size (int | None): the window's length, None for the rest.
    """
    data, _ = await dispatch(
        "read", path, filetype=None, offset=offset, size=size, direct=True
    )
    yield await materialize(data)


async def _polled_read(
    dispatch: DispatchFn, path: PathSpec
) -> AsyncGenerator[bytes, None]:
    """A follow poll's whole read, streamed as the backend answers it:
    what it holds now, at the dispatcher, for a backend with no ranged
    read, which the poll skips through to the bytes it has not shown.

    A direct read, as ``_polled_window`` is.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the followed file.
    """
    data, _ = await dispatch(
        "read", path, filetype=None, direct=True, stream=True
    )
    async with aclosing(chunks(data)) as source:
        async for part in source:
            yield part


async def _advancing(
    source: ByteSource, box: list[int]
) -> AsyncGenerator[bytes, None]:
    """``source`` a chunk at a time, the position ``box`` holds moved
    past each chunk handed on.

    Args:
        source (ByteSource): what a poll read.
        box (list[int]): one slot, the position.
    """
    async with aclosing(chunks(source)) as parts:
        async for part in parts:
            box[0] += len(part)
            yield part


async def _gained(
    read_range: ReadStreamFn, io: IOResult, p: PathSpec, box: list[int]
) -> AsyncGenerator[bytes, None]:
    """What a size-unknown file gained past the position ``box`` holds,
    read from there a window at a time (``ranged_stream``), leaving there
    where the next poll starts. A read that finds nothing at a position
    the file no longer reaches, its byte before the position gone too,
    means it was truncated, which is noted and read from the start.

    Args:
        read_range (ReadStreamFn): the backend's byte window.
        io (IOResult): the result a truncation notice lands on.
        p (PathSpec): the file.
        box (list[int]): one slot, how far the previous poll read.
    """
    pos = box[0]
    async with aclosing(
        _advancing(ranged_stream(read_range, p, pos, None), box)
    ) as gained:
        async for part in gained:
            yield part
    if (
        box[0] > pos
        or not pos
        or await materialize(read_range(p, offset=pos - 1, size=1))
    ):
        return
    _note(io, f"tail: {p.raw_path}: file truncated\n")
    box[0] = 0
    async with aclosing(
        _advancing(ranged_stream(read_range, p, 0, None), box)
    ) as whole:
        async for part in whole:
            yield part


async def _catch_up(
    read: Callable[..., Any],
    read_range: ReadStreamFn | None,
    io: IOResult,
    p: PathSpec,
    size: int | None,
    box: list[int],
) -> AsyncGenerator[bytes, None]:
    """What a followed file gained past the position ``box`` holds, as
    it is read, leaving there where the next poll starts. Where the
    backend reads windows, a size-unknown file is read from that
    position (``_gained``) and a sized one in the window it grew by;
    elsewhere the file is read whole as a stream, the bytes already
    shown skipped (``_past``), and a size-unknown file is measured by
    that same read. Either way a poll holds a chunk, or a window where
    the backend answers one whole, never what the file gained. A file
    shorter than the position was truncated, which is noted and read
    from the start.

    Args:
        read (Callable[..., Any]): bound whole-file reader.
        read_range (ReadStreamFn | None): the backend's byte window, if
            it has one.
        io (IOResult): the result a truncation notice lands on.
        p (PathSpec): the file.
        size (int | None): the size the poll's stat reported.
        box (list[int]): one slot, how far the previous poll read; left
            past the bytes yielded.
    """
    pos = box[0]
    if read_range is not None and size is None:
        async with aclosing(_gained(read_range, io, p, box)) as gained:
            async for part in gained:
                yield part
        return
    if read_range is None and size is None:
        seen = [0]
        async with aclosing(
            _advancing(_past(read, p, pos, None, seen), box)
        ) as rest:
            async for part in rest:
                yield part
        if seen[0] >= pos:
            return
        size = seen[0]
    assert size is not None
    if size < pos:
        _note(io, f"tail: {p.raw_path}: file truncated\n")
        pos = box[0] = 0
    if size <= pos:
        return
    window = (
        ranged_stream(read_range, p, pos, size)
        if read_range is not None
        else _past(read, p, pos, size - pos, [0])
    )
    async with aclosing(_advancing(window, box)) as rest:
        async for part in rest:
            yield part


async def _follow(
    order: list[PathSpec | bytes],
    pending: list[tuple[PathSpec, str]],
    *,
    notes: Mapping[int, bytes],
    first: Callable[..., AsyncGenerator[bytes, None]],
    poll_read: Callable[..., Any],
    read_range: ReadStreamFn | None,
    stat: StatFn,
    show_headers: bool,
    flags: TailFlags,
    io: IOResult,
    unread: frozenset[str] = frozenset(),
    only_stdin: bool = False,
    read_ends: bool = False,
    follow_lines: int | None = None,
    follow: Callable[
        [PathSpec, int, float], Awaitable[AsyncIterator[bytes] | None]
    ]
    | None = None,
    processes: SessionProcesses | None = None,
) -> AsyncGenerator[bytes, None]:
    """Print each operand's tail, then keep printing what it gains.

    GNU tail -f is a poll: every ``-s`` seconds each followed file is
    stat'ed, bytes past the last position are printed under that file's
    header when the previous output was another file's, and a size that
    shrank is ``file truncated`` and a restart from the top. An operand
    whose first read fails after its stat passed is a failed open,
    reported as one and, under ``--retry``, waited for like a file that
    was never there. A file that goes away later, at the poll's stat or
    at the read right after it, is dropped with ``has become
    inaccessible`` under ``--follow=name``; ``--retry`` keeps polling
    for it (and for one that was never there) and announces ``has
    appeared`` when it turns up, reading it from the start as GNU does
    after a rotation. The loop ends only when nothing is left to follow
    (``no files remaining``, exit 1), when ``--pid``'s process is gone
    (a poll that finds nothing new looks, and once it is gone one more
    poll reads what it wrote last), or when the caller stops draining,
    which is how ``timeout`` and a killed job end it. A followed file that a
    directory replaces is ``has been replaced with an untailable
    file``: name-following gives the name up, or under ``--retry``
    keeps polling it and announces ``has become accessible`` when a
    file stands there again; a descriptor follow prints nothing, as
    GNU's does while it holds the old descriptor.

    Divergence: a file replaced in place between two polls (an atomic
    rotation that never leaves the name absent) is read as the same
    file. GNU tells the two apart by inode, which no backend here
    reports, so a same-sized replacement prints nothing and a larger
    one prints only its tail; only a smaller size (``file truncated``)
    resets the position to zero. For the same reason a descriptor
    follow cannot keep reading a file renamed away: there is no open
    handle, so the path is polled until it holds bytes again.

    The first print is a plain tail's (``_tail_file``), printed as it
    is read, so a count from the end reads only the end where the
    backend reads windows; the polls go on from where it ended. Its
    first bytes are the open: a read that fails before them is a failed
    open, and one that fails later is reported and the file dropped the
    same way. A read error (``READ_FAILURES``) is not a failed open,
    since the operand opened: its header prints, and under
    ``_read_ends`` it ends tail there, exit 1, nothing followed. The
    first print goes in operand order, each operand's stderr lines said
    at its turn, as GNU's first pass says them.

    A poll reads only the bytes past where the last one ended where the
    backend reads windows. Elsewhere it reads the file whole, as a
    stream that skips what was shown and prints the rest as it comes,
    so it holds a chunk rather than the file. A file whose stat carries
    no size (a backend that cannot know one without reading reports
    ``None``, never a guess) is polled the same way, from where the
    last poll ended, and measured by that read, rather than a follow
    that never prints.

    One file followed by descriptor, under a count of lines from the
    end, is asked of the mount's ``follow`` first: a mount that is told
    about new lines (a change stream), or can be asked for only the new
    ones every ``-s`` seconds, hands over the last lines and then each
    new one as it lands, so the file is not read again on each poll and
    the two meet at one point.

    State is per operand, not per path: ``tail -f f f`` prints what
    ``f`` gains twice, under a header each time, as GNU does.

    Standard input is printed once and never followed: POSIX has tail
    ignore -f on a pipe, and GNU extends that to every ``-`` operand. A
    line that named nothing else has nothing left to wait for, so it
    ends there, without ``no files remaining``. A standard input whose
    read fails (a directory) cannot be followed either, and GNU says so
    (``cannot follow end of this type of file``), then ends with ``no
    files remaining`` when nothing else is left.

    Args:
        order (list[PathSpec | bytes]): every operand in command order,
            each one that did not open as its stderr line.
        pending (list[tuple[PathSpec, str]]): the ones ``--retry`` waits
            for, each with the notice that announces it.
        notes (Mapping[int, bytes]): the stderr lines of each operand
            that did not open or does not read, by its index in
            ``order``, said at its turn.
        first (Callable[..., AsyncGenerator[bytes, None]]): a file's
            first print, ``_tail_file`` asking no ``last_lines``, whose
            answer says nothing of where the polls go on from.
        poll_read (Callable[..., Any]): the polls' whole-file reader.
        read_range (ReadStreamFn | None): the polls' byte-window reader.
        stat (StatFn): the polls' stat.
        show_headers (bool): the ``==> name <==`` rule.
        flags (TailFlags): the parsed flags.
        io (IOResult): the result the notices are appended to.
        unread (frozenset[str]): operands that opened but do not read (a
            directory): each prints its header, and none is followed.
        only_stdin (bool): every operand is standard input.
        read_ends (bool): a read error ends tail (``_read_ends``).
        follow_lines (int | None): the count of last lines ``follow`` is
            asked for; None when the count is not lines from the end, and
            the file is polled.
        follow (Callable[[PathSpec, int, float],
            Awaitable[AsyncIterator[bytes] | None]] | None): the mount's
            ``follow``; None, or an answer of None, polls. A line with a
            ``--pid`` polls, since only a poll can look for the process.
        processes (SessionProcesses | None): the session's processes, which
            ``--pid`` is looked up in.
    """
    writer = flags.pid or None
    positions: dict[int, int] = {}
    added: AsyncIterator[bytes] | None = None
    active = [(i, p) for i, p in enumerate(order) if isinstance(p, PathSpec)]
    opened = len(active)
    waiting = [(len(order) + i, p, how) for i, (p, how) in enumerate(pending)]
    unsaid = dict(notes)
    last: int | None = None
    gave_up = False

    def tell(slot: int) -> None:
        if (line := unsaid.pop(slot, None)) is not None:
            io.add_stderr(line)

    async def dropped(slot: int, p: PathSpec, exc: Exception) -> bool:
        # A failed open is waited for under --retry; a read error ends
        # tail under _read_ends, and a standard input that cannot be read
        # cannot be followed. True when tail ends here.
        nonlocal gave_up
        await report_fs_error(io, "tail", p, exc)
        active.remove((slot, p))
        failed_read = isinstance(exc, READ_FAILURES)
        if failed_read and read_ends:
            unsaid.clear()
            return True
        if failed_read and is_stdin(p):
            gave_up = True
            _note(
                io,
                f"tail: {shell_quote(STDIN_HEADER_NAME)}: "
                "cannot follow end of this type of file"
                + ("\n" if flags.retry else "; giving up on this name\n"),
            )
        elif flags.retry:
            waiting.append((slot, p, APPEARED))
        return False

    def vanished(slot: int, p: PathSpec, exc: Exception) -> None:
        # A path that went away, whether its stat failed or the read right
        # after it did (a rotation between the two). Only name-following
        # notices; under a descriptor --retry covers the initial open
        # alone, as in GNU, which words the loss as an inaccessible name
        # only when it means to wait for the name to come back.
        if not flags.follow_name:
            return
        _note(
            io,
            f"tail: '{p.raw_path}' has become inaccessible: "
            f"{fs_strerror(exc)}\n"
            if flags.retry
            else f"tail: {shell_quote(p.raw_path)}: {fs_strerror(exc)}\n",
        )
        active.remove((slot, p))
        if flags.retry:
            waiting.append((slot, p, APPEARED))

    # The stream follow opened holds the mount busy, so it closes however
    # the print ends, a reader that stops early included.
    try:
        for slot, p in enumerate(order):
            if isinstance(p, bytes):
                tell(slot)
                continue
            if p.raw_path in unread:
                if show_headers:
                    yield operand_header(p, last is not None)
                last = slot
                active.remove((slot, p))
                tell(slot)
                continue
            box = [0]
            printed: AsyncGenerator[bytes, None] | None = None
            head: bytes | None = None
            failure: Exception | None = None
            try:
                if (
                    follow is not None
                    and follow_lines is not None
                    and opened == 1
                    and not pending
                    and not flags.follow_name
                    and writer is None
                    and not is_stdin(p)
                ):
                    added = await follow(p, follow_lines, flags.interval)
                # A follow's stream holds the first print too.
                if added is None:
                    printed = first(p, box=box)
                    head = await anext(printed, None)
            except FS_ERRORS as exc:
                if added is not None:
                    await close_quietly(added)
                    added = None
                if printed is not None:
                    await printed.aclose()
                failure = exc
            if failure is not None and not isinstance(failure, READ_FAILURES):
                # There is no handle to hold, so this first read is the
                # open: one that fails after the operand's stat passed is
                # GNU's failed open, reported the way the stat's failure
                # would have been, and under --retry waited for like a
                # file that was never there (this is the initial open that
                # a descriptor follow's --retry covers).
                await dropped(slot, p, failure)
                continue
            header = (
                operand_header(p, last is not None) if show_headers else b""
            )
            last = slot
            if failure is not None:
                # A read error: the operand opened, so its header prints,
                # after the report, as a reader may stop at the header.
                ends = await dropped(slot, p, failure)
                if header:
                    yield header
                if ends:
                    return
                continue
            if printed is None:
                if header:
                    yield header
                continue
            # The header goes out inside the scope that closes the opened
            # read, so a reader that stops at the header closes it too.
            async with aclosing(printed):
                try:
                    if header:
                        yield header
                    if head is not None:
                        yield head
                    async for chunk in printed:
                        yield chunk
                except FS_ERRORS as exc:
                    if await dropped(slot, p, exc):
                        return
                    continue
            positions[slot] = box[0]
        if added is not None:
            async for chunk in added:
                yield chunk
            _note(io, "tail: no files remaining\n")
            io.exit_code = 1
            return
    finally:
        if added is not None:
            await close_quietly(added)
        # A reader that stopped early still gets the lines it did not
        # reach, as tail_multi says them.
        if unsaid:
            io.add_stderr(b"".join(unsaid.values()))
    active = [(slot, p) for slot, p in active if not is_stdin(p)]
    if only_stdin and not gave_up:
        return
    gone = False
    idle = True
    while active or waiting:
        if writer is not None and idle:
            if gone:
                return
            gone = not _writer_runs(processes, writer)
        if not gone:
            await asyncio.sleep(flags.interval)
        idle = True
        for slot, p, how in list(waiting):
            try:
                found = await stat(p)
            except FS_ERRORS:
                # The name is gone now, so whatever stands there next
                # has appeared, whatever stood there before.
                if how != APPEARED:
                    waiting[waiting.index((slot, p, how))] = (
                        slot,
                        p,
                        APPEARED,
                    )
                continue
            if found.type is FileType.DIRECTORY:
                continue
            _note(io, f"tail: '{p.raw_path}' {how}\n")
            waiting.remove((slot, p, how))
            active.append((slot, p))
            positions[slot] = 0
        for slot, p in list(active):
            box = [positions[slot]]
            grown: AsyncGenerator[bytes, None] | None = None
            piece: bytes | None = None
            try:
                current = await stat(p)
                if current.type is not FileType.DIRECTORY:
                    grown = _catch_up(
                        poll_read, read_range, io, p, current.size, box
                    )
                    # The first pull is the read: one that finds the path
                    # gone or a directory there answers here.
                    piece = await anext(grown, None)
            except IsADirectoryError:
                grown = None
            except FS_ERRORS as exc:
                vanished(slot, p, exc)
                continue
            if grown is None:
                if not flags.follow_name:
                    continue
                line = f"tail: '{p.raw_path}' has been replaced with an untailable file"
                _note(
                    io,
                    line
                    + ("\n" if flags.retry else "; giving up on this name\n"),
                )
                active.remove((slot, p))
                if flags.retry:
                    waiting.append((slot, p, ACCESSIBLE))
                continue
            # What the file gained goes out as it is read, so the read
            # closes however the print ends, a reader that stops early
            # included; a read that fails partway keeps what it printed.
            async with aclosing(grown):
                try:
                    while piece is not None:
                        if show_headers and last != slot:
                            yield operand_header(p, True)
                        last = slot
                        idle = False
                        yield piece
                        piece = await anext(grown, None)
                except FS_ERRORS as exc:
                    vanished(slot, p, exc)
            positions[slot] = box[0]
    _note(io, "tail: no files remaining\n")
    io.exit_code = 1


def _writer_runs(processes: SessionProcesses | None, pid: int) -> bool:
    """Whether ``--pid``'s process still runs, as ``kill(pid, 0)``
    answers: one the session cannot see is gone, and one it sees but may
    not signal still runs.

    Args:
        processes (SessionProcesses | None): the session's processes.
        pid (int): the process.
    """
    if processes is None:
        return False
    try:
        return processes.probe(pid)
    except PermissionError:
        return True


async def _unfollowable(
    paths: list[PathSpec],
    readable: list[PathSpec],
    stat: StatFn,
    flags: TailFlags,
) -> tuple[list[tuple[PathSpec, str]], dict[str, bytes]]:
    """Sort the operands that did not open into the ones ``--retry``
    waits for and the ones tail gives up on, wording the latter.

    A directory cannot be followed. Without ``--retry`` that is
    ``giving up on this name``; with it GNU drops the suffix, and under
    ``--follow=name`` keeps polling the name until something tailable
    replaces it, announced as ``has become accessible`` rather than the
    ``has appeared`` a missing file gets.

    Args:
        paths (list[PathSpec]): every operand.
        readable (list[PathSpec]): the ones that opened.
        stat (StatFn): bound stat.
        flags (TailFlags): the parsed flags.

    Returns:
        tuple[list[tuple[PathSpec, str]], dict[str, bytes]]: the
        operands ``--retry`` waits for, each with its notice; and the
        line each given-up operand adds after its own, by its spelling.
    """
    opened = {p.virtual for p in readable}
    pending: list[tuple[PathSpec, str]] = []
    refusals: dict[str, bytes] = {}
    for p in paths:
        if p.virtual in opened:
            continue
        try:
            is_dir = (await stat(p)).type is FileType.DIRECTORY
        except IsADirectoryError:
            is_dir = True
        except FS_ERRORS:
            if flags.retry:
                pending.append((p, APPEARED))
            continue
        if not is_dir:
            continue
        line = (
            f"tail: {shell_quote(p.raw_path)}: "
            "cannot follow end of this type of file"
        )
        if not flags.retry:
            refusals[p.raw_path] = encode_text(
                line + "; giving up on this name\n"
            )
            continue
        refusals[p.raw_path] = encode_text(line + "\n")
        if flags.follow_name:
            pending.append((p, ACCESSIBLE))
    return pending, refusals


async def tail_generic(
    parsed: TailFlags,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
    read_range: ReadStreamFn | None = None,
    last_lines: Callable[[PathSpec, int], Awaitable[bytes | None]]
    | None = None,
    follow: Callable[
        [PathSpec, int, float], Awaitable[AsyncIterator[bytes] | None]
    ]
    | None = None,
    size_of: Callable[[PathSpec], Awaitable[int | None]] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Run tail over resolved operands, GNU semantics; mirrors tailGeneric.

    The wiring resolves globs and binds the backend ops; everything else
    lives here: flag parsing, the header rule, the per-operand
    report-and-continue split, and the stdin fallback. A line count
    from the end (``-n N``, or the default 10) is asked of
    ``last_lines`` first, so a mount that can fetch the end of a file on
    its own does not send the rest; ``-f`` on one file asks ``follow``
    (see ``_follow``).

    Args:
        parsed (TailFlags): the options, read before the operands were.
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        texts (list[str]): Non-path words, unused by tail.
        ctx (Context): Flags and stdin from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as
            ``stream(path)``.
        read_range (ReadStreamFn | None): Bound byte-window reader
            called as ``read_range(path, offset, size)``, for a seekable
            tail or a follow that only wants what the file gained.
        last_lines (Callable[[PathSpec, int], Awaitable[bytes | None]]
            | None): the mount's ``last_lines`` called as
            ``last_lines(path, n)``; None, or an answer of None, reads
            the file.
        follow (Callable[[PathSpec, int, float],
            Awaitable[AsyncIterator[bytes] | None]] | None): the mount's
            ``follow`` called as ``follow(path, n, interval)``; None, or
            an answer of None, polls.
        size_of (Callable | None): the regular file's verified size for
            a seek, defaulting to its stat size. Opening an operand does
            not need a size check.
    """
    stat = stdin_stat(stat)

    async def seek_size(path: PathSpec) -> int | None:
        if size_of is not None:
            return await size_of(path)
        info = await stat(path)
        return info.size if info.type == FileType.FILE else None

    seek = functools.partial(_tail_input, ctx, read_range, parsed.counts)
    stream = stdin_stream(stream, ctx.stdin)
    counts = parsed.counts
    n = counts.lines if counts.lines is not None else 10
    from_end = (
        counts.byte_count is None
        and counts.from_line is None
        and counts.from_byte is None
        and counts.terminator == 10
    )
    if (
        parsed.follow
        and parsed.follow_name
        and (not paths or any(is_stdin(p) for p in paths))
    ):
        return None, IOResult(exit_code=1, stderr=STDIN_BY_NAME)
    # The warnings come first, then tail runs as if --retry and --pid were
    # not there; a descriptor it follows only after the initial open says
    # so too.
    warnings = (
        RETRY_IGNORED
        if parsed.retry and not parsed.follow
        else RETRY_INITIAL
        if parsed.retry and not parsed.follow_name
        else b""
    ) + (PID_IGNORED if parsed.pid is not None and not parsed.follow else b"")
    # GNU opens nothing when a tail from the end keeps no line or byte.
    if (
        not parsed.follow
        and counts.from_line is None
        and counts.from_byte is None
        and (n if counts.byte_count is None else counts.byte_count) == 0
    ):
        return None, IOResult(stderr=warnings or None)
    if parsed.follow and not paths:
        # A follow of the input nobody named is one of `-`: a directory
        # there is given up on as a named one is.
        paths = [PathSpec.from_str_path("-")]
    if paths:
        show_headers = shows_headers(parsed.verbose, parsed.quiet, len(paths))
        order, unread = await split_opened(paths, stat, "tail")
        following = parsed.follow
        stop = next(
            (
                i
                for i, p in enumerate(order)
                if isinstance(p, PathSpec) and p.raw_path in unread
            ),
            None,
        )
        if stop is not None and _read_ends(counts):
            order = order[: stop + 1]
            following = False
        opened = [p for p in order if isinstance(p, PathSpec)]
        readable = [p for p in opened if p.raw_path not in unread]
        notes = operand_lines(order, unread)
        pending: list[tuple[PathSpec, str]] = []
        if following:
            pending, refusals = await _unfollowable(
                paths, readable, stat, parsed
            )
            for i, p in enumerate(order):
                if isinstance(p, PathSpec) and p.raw_path in refusals:
                    notes[i] = notes.get(i, b"") + refusals[p.raw_path]
        stalled = (
            following
            and not readable
            and not pending
            and not (show_headers and opened)
        )
        io = operands_io(
            b"".join(notes.values()) if stalled or not opened else b""
        )
        io.exit_code = 1 if notes else 0
        if warnings:
            io.stderr = warnings + (
                io.stderr if isinstance(io.stderr, bytes) else b""
            )
        if stalled:
            _note(io, "tail: no files remaining\n")
            io.exit_code = 1
            return None, io
        if following:
            # The first print reads like any other tail; the polls ask
            # the dispatcher for what the backend holds now, past the file
            # cache and past the stat the command's freshness probe kept:
            # they look for exactly the change neither has yet. A window
            # is asked for only of a backend that reads one; any other
            # is read whole, as a stream.
            poll_stat, poll_read, poll_range = stat, stream, read_range
            if (dispatch := dispatch_of(ctx)) is not None:
                poll_stat = functools.partial(_polled_stat, dispatch)
                poll_read = functools.partial(_polled_read, dispatch)
                poll_range = (
                    None
                    if read_range is None
                    else functools.partial(_polled_window, dispatch)
                )
            followed = _follow(
                order,
                pending,
                notes=notes,
                first=functools.partial(
                    _tail_file,
                    read=stream,
                    size_of=seek_size,
                    read_range=read_range,
                    last_lines=None,
                    counts=counts,
                ),
                poll_read=poll_read,
                read_range=poll_range,
                stat=poll_stat,
                show_headers=show_headers,
                flags=parsed,
                io=io,
                unread=frozenset(unread),
                only_stdin=all(is_stdin(p) for p in paths),
                read_ends=_read_ends(counts),
                follow_lines=n if from_end else None,
                follow=follow,
                processes=ctx.processes,
            )
            return OutputStream(followed, followed.aclose, paced=True), io
        if not opened:
            return None, io
        return tail_multi(
            order,
            read=functools.partial(
                _tail_file,
                read=stream,
                size_of=seek_size,
                read_range=read_range,
                last_lines=last_lines,
                counts=counts,
                sought=seek,
            ),
            selected=True,
            n=counts.lines,
            c=counts.byte_count,
            from_line=counts.from_line,
            from_byte=counts.from_byte,
            terminator=counts.terminator,
            show_headers=show_headers,
            unread=unread,
            io=io,
            read_ends=_read_ends(counts),
        ), io
    found = await seek()
    body: AsyncIterator[bytes] = (
        found
        if found is not None
        else tail(
            resolve_source(ctx.stdin),
            n=counts.lines,
            c=counts.byte_count,
            from_line=counts.from_line,
            from_byte=counts.from_byte,
            terminator=counts.terminator,
        )
    )
    if parsed.verbose and not parsed.quiet:
        # -v heads a stdin nobody named with the name it gives `-`.
        body = async_chain([operand_header(None), body])
    return body, IOResult(stderr=warnings or None)
