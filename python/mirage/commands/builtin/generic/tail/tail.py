import functools
import inspect
import math
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from typing import Any, Callable

from mirage.commands.builtin.generic.tail.constants import MAX_WINDOW
from mirage.commands.builtin.generic.tail.follow import (
    counted,
    follow,
    polled_read,
    polled_stat,
    polled_window,
    unfollowable,
)
from mirage.commands.builtin.generic.tail.seek import (
    records_from_end,
    tail_input,
)
from mirage.commands.builtin.generic.tail.types import (
    TailCounts,
    TailFlags,
    TailRead,
)
from mirage.commands.builtin.utils.links import dispatch_of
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
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS, READ_FAILURES
from mirage.errors.fs import StaleReadError, strerror_of
from mirage.errors.types import FsCondition
from mirage.io.cooperative import chunks
from mirage.io.memory import check_memory
from mirage.io.stream import OutputStream, async_chain
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.io.yield_budget import YieldBudget
from mirage.observe.context import revision_for
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import loop_refused, refused, scan
from mirage.rs.select import progress, skip_complete
from mirage.rs.stream import close_stream, open_stream
from mirage.shell.bytes import encode_text
from mirage.types import (
    FileType,
    JsonValue,
    PathSpec,
    PolymorphicReadFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.quote import shell_quote_always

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


# A name is what -F follows, and standard input has none.
STDIN_BY_NAME = b"tail: cannot follow '-' by name\n"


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
    opens and nothing is followed. A failure counting lines from the end
    or skipping lines advances to the next operand. Once the skip is
    complete the same one-pass print starts, even at a chunk boundary.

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
    status: TailRead | None = None,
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
    except OSError as exc:
        if (
            status is not None
            and from_line is not None
            and (
                isinstance(exc, READ_FAILURES)
                or classify(exc) is FsCondition.EIO
            )
        ):
            status.ends = skip_complete(engine)
        raise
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
    status: TailRead | None = None,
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
        status (TailRead | None): whether a failed read ends the command.
    """
    unread = unread or {}
    lines = operand_lines(paths, unread)
    printed = False
    for i, p in enumerate(paths):
        if isinstance(p, bytes):
            if io is not None:
                await say(io, lines.pop(i))
            continue
        pending = operand_header(p, printed) if show_headers else b""
        if p.raw_path in unread:
            if pending:
                yield pending
                printed = True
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
                    status=status,
                )
            )
            async with aclosing(output) as parts:
                async for chunk in parts:
                    if pending:
                        yield pending
                        printed = True
                        pending = b""
                    yield chunk
        except OSError as exc:
            if io is None:
                raise
            if isinstance(exc, FS_ERRORS):
                await report_fs_error(io, "tail", p, exc)
                failed_read = isinstance(exc, READ_FAILURES)
            elif classify(exc) is FsCondition.EIO:
                name = "standard input" if is_stdin(p) else p.raw_path
                quoted = shell_quote_always(name)
                line = f"tail: error reading {quoted}: {strerror_of(exc)}\n"
                await say(io, encode_text(line))
                io.exit_code = 1
                if isinstance(exc, StaleReadError):
                    return
                failed_read = True
            else:
                raise
            # Report first, as the reader may stop at the operand's header.
            if pending and failed_read:
                yield pending
                printed = True
            if failed_read and status is not None and status.ends:
                return
        else:
            if pending:
                yield pending
                printed = True


async def _tail_file(
    path: PathSpec,
    *,
    read: PolymorphicReadFn,
    size_of: Callable[[PathSpec], Awaitable[int | None]],
    read_range: ReadStreamFn | None,
    last_lines: Callable[[PathSpec, int], Awaitable[bytes | None]] | None,
    counts: TailCounts,
    status: TailRead | None = None,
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
        status (TailRead | None): tracks a failure after skipping lines.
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
                found = await records_from_end(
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
        async with aclosing(counted(read(path), box)) as drained:
            async for _ in drained:
                pass
        return
    raw = read(path)
    if box is not None:
        box[0] = 0
        raw = counted(raw, box)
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
            status=status,
        )
    ) as output:
        async for part in output:
            yield part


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
    follow_op: Callable[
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
    its own does not send the rest; ``-f`` on one file asks the mount's
    ``follow`` (see ``follow.follow``).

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
        follow_op (Callable[[PathSpec, int, float],
            Awaitable[AsyncIterator[bytes] | None]] | None): the mount's
            ``follow`` called as ``follow_op(path, n, interval)``; None,
            or an answer of None, polls.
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

    seek = functools.partial(tail_input, ctx, read_range, parsed.counts)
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
        ends = _read_ends(counts)
        if stop is not None and ends:
            order = order[: stop + 1]
            following = False
        opened = [p for p in order if isinstance(p, PathSpec)]
        readable = [p for p in opened if p.raw_path not in unread]
        notes = operand_lines(order, unread)
        pending: list[tuple[PathSpec, str]] = []
        if following:
            pending, refusals = await unfollowable(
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
            io.add_stderr(b"tail: no files remaining\n")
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
                poll_stat = functools.partial(polled_stat, dispatch)
                poll_read = functools.partial(polled_read, dispatch)
                poll_range = (
                    None
                    if read_range is None
                    else functools.partial(polled_window, dispatch)
                )
            followed = follow(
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
                read_ends=ends,
                follow_lines=n if from_end else None,
                follow_op=follow_op,
                processes=ctx.processes,
            )
            return OutputStream(followed, followed.aclose, paced=True), io
        if not opened:
            return None, io
        status = TailRead(ends)
        return tail_multi(
            order,
            read=functools.partial(
                _tail_file,
                read=stream,
                size_of=seek_size,
                read_range=read_range,
                last_lines=last_lines,
                counts=counts,
                status=status,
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
            status=status,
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
