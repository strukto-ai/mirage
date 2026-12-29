import inspect
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Collection,
    Mapping,
    Sequence,
)
from dataclasses import dataclass
from typing import Any

from mirage.commands.builtin.utils.constants import CHAR_DEVICE_MAX_BYTES
from mirage.commands.builtin.utils.limit import truncate_stream
from mirage.commands.builtin.utils.links import mounts_of
from mirage.commands.builtin.utils.operands import (
    normalized_read,
    operand_lines,
    operands_io,
    report_fs_error,
    say,
    split_opened,
)
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    operand_header,
    resolve_source,
    shows_headers,
    stdin_stat,
    stdin_stream,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import REFUSED
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.errors.constants import FS_ERRORS, READ_FAILURES
from mirage.errors.fs import fs_error
from mirage.errors.types import FsCondition
from mirage.io.async_line_iterator import SharedInput
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import check_memory, memory_room
from mirage.io.stream import async_chain, close_quietly, ensure_stream
from mirage.io.types import CommandOutput, IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.observe.context import revision_for
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import loop_refused, refused, scan
from mirage.rs.select import progress
from mirage.rs.stream import close_stream, open_stream
from mirage.types import (
    FileStat,
    FileType,
    Limit,
    PathSpec,
    PolymorphicReadFn,
    ReadStreamFn,
    StatFn,
)


@dataclass(frozen=True, slots=True)
class HeadFlags:
    lines: int | None = None
    bytes_: int | None = None
    quiet: bool = False
    verbose: bool = False
    zero_terminated: bool = False


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What head refuses among the options typed before a refused word.

    GNU head checks each count as its getopt loop takes it, and the loop
    stops at the first word getopt refuses, so `head -n x --nope` refuses
    the count.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; head's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: head's stderr and exit status, or None
            when nothing before the word is refused.
    """
    fl = FlagView(ctx.flags, spec=SPECS["head"])
    typed = fl.texts_before(refusals[0][0], "lines", "bytes")
    return loop_refused("head", [*typed, (REFUSED, "")])


def parse_flags(flags: Mapping[str, FlagValue]) -> HeadFlags | IOResult:
    """head's options, -n and -c read by mirage-rs before any operand is
    resolved.

    Args:
        flags (Mapping[str, FlagValue]): the parsed flags.

    Returns:
        HeadFlags | IOResult: the flags, or head's refusal of a count.
    """
    fl = FlagView(flags, spec=SPECS["head"])
    typed = fl.texts("lines", "bytes")
    try:
        values = scan("head", typed)
    except StreamRefusal as refusal:
        return refused(refusal)
    # Validate every count, then use the unit specified last.
    unit = typed[-1][0] if typed else None
    lines = None if unit == "bytes" else values["lines"]
    bytes_ = None if unit == "lines" else values["bytes"]
    assert lines is None or isinstance(lines, int)
    assert bytes_ is None or isinstance(bytes_, int)
    # The last of -q and -v decides, as in GNU head.
    order = fl.typed_order("quiet", "silent", "verbose")
    headers = order[-1] if order else None
    return HeadFlags(
        lines=lines,
        bytes_=bytes_,
        quiet=headers in ("quiet", "silent"),
        verbose=headers == "verbose",
        zero_terminated=fl.as_bool("zero_terminated"),
    )


async def head_stream(
    src: bytes | AsyncIterator[bytes],
    *,
    n: int | None = None,
    c: int | None = None,
    zero_terminated: bool = False,
) -> AsyncIterator[bytes]:
    """Select the first bytes or records, leaving unread shared input owned.

    Args:
        src (bytes | AsyncIterator[bytes]): The input source.
        n (int | None): The record count, negative to exclude a suffix.
        c (int | None): The byte count, negative to exclude a suffix.
        zero_terminated (bool): Whether NUL terminates records.
    """
    count = c if c is not None else n if n is not None else 10
    engine = open_stream(
        "select",
        {
            "mode": "first" if count >= 0 else "except_last",
            "unit": "bytes" if c is not None else "records",
            "count": str(abs(count)),
            "terminator": 0 if zero_terminated else 10,
        },
    )
    source = ensure_stream(src)
    budget = YieldBudget()
    try:
        if engine.done():
            return
        async for chunk in source:
            await budget.run()
            selected = 0
            for offset in range(0, len(chunk), CHUNK_SIZE):
                output = engine.feed(chunk[offset : offset + CHUNK_SIZE])
                while True:
                    done = engine.done()
                    if done and isinstance(src, SharedInput) and src.seekable:
                        consumed = progress(engine).consumed
                        src.lines.unread(chunk[offset + consumed :])
                    if count >= 0:
                        selected += len(output)
                    elif output:
                        yield output
                    if done:
                        if selected:
                            yield chunk[:selected]
                        return
                    if not engine.busy():
                        break
                    await budget.run()
                    output = engine.drain()
                await budget.run()
            if count < 0:
                check_memory(progress(engine).retained)
            if selected:
                yield chunk[:selected]
        if output := engine.finish():
            yield output
        while engine.busy():
            await budget.run()
            if output := engine.drain():
                yield output
    finally:
        await close_stream(engine)
        await close_quietly(source)


async def head_multi(
    paths: list[PathSpec | bytes],
    *,
    read: Callable[..., Any],
    io: IOResult | None = None,
    n: int | None = None,
    c: int | None = None,
    show_headers: bool = False,
    zero_terminated: bool = False,
    unread: Mapping[str, bytes] | None = None,
    refused: Collection[str] = frozenset(),
) -> AsyncIterator[bytes]:
    """Run head over multiple already-resolved paths.

    Globs are expanded by the caller, so ``paths`` is a flat list of concrete
    entries. When ``show_headers`` is set a ``==> path <==`` banner is emitted
    before each file it opens (POSIX/GNU head with multiple files), separated
    by a blank line from the one before. The per-file source is produced
    lazily by ``read`` so only one file streams at a time, preserving early
    exit (``cat big | head -5``).

    Args:
        paths (list[PathSpec | bytes]): Resolved paths, only
            ``.virtual`` read, and the stderr line of each operand that
            did not open, said on ``io`` where it stood.
        read (Callable[..., Any]): Bound reader called as ``read(path)``;
            returns bytes, an awaitable of bytes, or an async byte iterator.
        io (IOResult | None): the result the lines are said on; None
            when every operand opens and reads.
        unread (Mapping[str, bytes] | None): operands that opened but do
            not read (a directory): each prints its header, then its line.
        refused (Collection[str]): filled by ``read`` with the operands
            whose open it refused, which print no header, as GNU opens a
            file before it heads it.
    """
    unread = unread or {}
    lines = operand_lines(paths, unread)
    printed = False
    for i, p in enumerate(paths):
        if isinstance(p, bytes):
            if io is not None:
                await say(io, lines.pop(i))
            continue
        body: AsyncIterator[bytes] | None = None
        first: bytes | None = None
        if p.raw_path not in unread:
            source = read(p)
            if inspect.isawaitable(source):
                source = await source
            body = head_stream(
                source, n=n, c=c, zero_terminated=zero_terminated
            )
            first = await anext(body, None)
        try:
            if show_headers and p.virtual not in refused:
                yield operand_header(p, printed)
                printed = True
            if body is None:
                if io is not None:
                    await say(io, lines.pop(i))
                continue
            if first is not None:
                yield first
            async for chunk in body:
                yield chunk
        finally:
            if body is not None:
                await close_quietly(body)


async def head_generic(
    parsed: HeadFlags,
    paths: list[PathSpec],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
    first_lines: Callable[[PathSpec, int], Awaitable[bytes | None]]
    | None = None,
    read_range: ReadStreamFn | None = None,
) -> CommandOutput:
    """Run head over resolved operands, GNU semantics; mirrors headGeneric.

    The wiring resolves globs and binds the backend ops; everything else
    lives here so factory builders and bespoke backend commands agree:
    the header rule, the per-operand report-and-continue
    split, and the stdin fallback. Headers count the operands as given
    (GNU heads on operand count, so a failed operand still forces
    headers on the survivors). A line count (``-n N``, or the default
    10) is asked of ``first_lines`` first, so a mount that can fetch the
    start of a file on its own (a ``LIMIT`` on a table) does not send
    the rest. The opening stat selects byte prefixes even when the length
    is unknown. Only resume a range when the mount can hold every
    window to the same version and the length is known. Otherwise
    use one bounded request or a single stream through EOF.

    Args:
        parsed (HeadFlags): the options, read before the operands were.
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags and stdin from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as
            ``stream(path)``.
        first_lines (Callable[[PathSpec, int], Awaitable[bytes | None]]
            | None): the mount's ``first_lines`` called as
            ``first_lines(path, n)``; None, or an answer of None, reads
            the file.
        read_range (ReadStreamFn | None): a seekable mount's byte reader,
            called as ``read_range(path, offset=offset, size=width)``.
    """
    stat = stdin_stat(stat)
    stream = stdin_stream(stream, ctx.stdin)
    if paths:
        show_headers = shows_headers(parsed.verbose, parsed.quiet, len(paths))
        count = parsed.bytes_
        devices: set[PathSpec] = set()
        prefixes: dict[PathSpec, bool] = {}
        mounts = mounts_of(ctx) if read_range is not None else None

        async def remember_stat(p: PathSpec) -> FileStat:
            info = await stat(p)
            if count is None and info.type is FileType.CHAR_DEVICE:
                devices.add(p)
            elif (
                read_range is not None
                and count is not None
                and count > 0
                and info.type is FileType.FILE
                and (info.size is None or count < info.size)
            ):
                prefixes[p] = (
                    info.size is not None
                    and bool(info.fingerprint)
                    and mounts is not None
                    and mounts.answers is not None
                    and mounts.answers(p.virtual, "read_versioned_range")
                )
            return info

        order, unread = await split_opened(paths, remember_stat, "head")
        if not any(isinstance(p, PathSpec) for p in order):
            return None, operands_io(
                b"".join(operand_lines(order, unread).values())
            )
        io = operands_io(b"")
        if unread or any(isinstance(p, bytes) for p in order):
            io.exit_code = 1
        read = normalized_read(stream)
        n = parsed.lines if parsed.lines is not None else 10
        pushed = (
            first_lines is not None
            and parsed.bytes_ is None
            and not parsed.zero_terminated
            and n > 0
        )

        refused: set[str] = set()

        async def shared(
            p: PathSpec, stdin: SharedInput
        ) -> AsyncIterator[bytes]:
            # The line's one standard input on a directory, read from
            # where the last reader left it and never closed: the read it
            # refuses is reported like any operand's, after its header.
            try:
                async for chunk in stdin:
                    yield chunk
            except READ_FAILURES as exc:
                await report_fs_error(io, "head", p, exc)

        def source_for(p: PathSpec) -> AsyncIterator[bytes]:
            if is_stdin(p) and isinstance(ctx.stdin, SharedInput):
                # Any other is handed over itself, so a file's keeps what
                # head leaves of it for the next reader.
                if ctx.stdin.directory is None:
                    return ctx.stdin
                return shared(p, ctx.stdin)

            async def bounded() -> AsyncIterator[bytes]:
                source: AsyncIterator[bytes] | None = None
                try:
                    if p in devices:
                        source = read(p)
                        async for chunk in truncate_stream(
                            source, io, Limit(max_bytes=CHAR_DEVICE_MAX_BYTES)
                        ):
                            yield chunk
                        return
                    if pushed and first_lines is not None and not is_stdin(p):
                        lines = await first_lines(p, n)
                        if lines is not None:
                            yield lines
                            return
                    if (
                        read_range is not None
                        and count is not None
                        and p in prefixes
                        and revision_for(p.virtual) is None
                    ):
                        pinned = prefixes[p]
                        offset = 0
                        while offset < count:
                            width = min(1 << 20, count - offset)
                            room = memory_room()
                            if room is not None:
                                width = min(width, room)
                            if not pinned and width < count:
                                source = read(p)
                            else:
                                if width == 0:
                                    raise MemoryExhausted()
                                source = read_range(
                                    p, offset=offset, size=width
                                )
                            start = offset
                            async for chunk in source:
                                offset += len(chunk)
                                yield chunk
                            if not pinned:
                                return
                            if offset == start:
                                raise fs_error(p, FsCondition.EIO)
                        return
                    source = read(p)
                    async for chunk in source:
                        yield chunk
                except FS_ERRORS as exc:
                    # Reported as it happens, so a reader that stops at the
                    # header still leaves the status; the next operand
                    # still prints. One whose open was refused prints no
                    # header; a read that fails once the stat passed (a
                    # table past its read cap) keeps it.
                    if not isinstance(exc, READ_FAILURES):
                        refused.add(p.virtual)
                    await report_fs_error(io, "head", p, exc)
                finally:
                    if source is not None:
                        await close_quietly(source)

            return bounded()

        return head_multi(
            order,
            read=source_for,
            io=io,
            n=parsed.lines,
            c=parsed.bytes_,
            show_headers=show_headers,
            zero_terminated=parsed.zero_terminated,
            unread=unread,
            refused=refused,
        ), io
    source = resolve_source(ctx.stdin)
    body = head_stream(
        source,
        n=parsed.lines,
        c=parsed.bytes_,
        zero_terminated=parsed.zero_terminated,
    )
    if parsed.verbose and not parsed.quiet:
        # -v heads a stdin nobody named with the name it gives `-`.
        body = async_chain([operand_header(None), body])
    return body, IOResult()
