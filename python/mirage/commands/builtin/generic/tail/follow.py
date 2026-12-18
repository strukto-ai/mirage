import asyncio
import inspect
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Mapping,
)
from contextlib import aclosing
from typing import Any, Callable

from mirage.commands.builtin.generic.tail.types import TailFlags
from mirage.commands.builtin.utils.constants import STDIN_HEADER_NAME
from mirage.commands.builtin.utils.operands import report_fs_error
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    operand_header,
    ranged_stream,
)
from mirage.errors.constants import FS_ERRORS, READ_FAILURES
from mirage.errors.fs import enoent, fs_strerror
from mirage.execution.process.session import SessionProcesses
from mirage.io.cooperative import chunks
from mirage.io.stream import OutputStream, close_quietly, slice_stream
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import (
    FileStat,
    FileType,
    PathSpec,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.quote import shell_quote

# What a waited-for name is announced as when it turns up: a missing file
# has appeared, an untailable one (a directory) has become accessible.
APPEARED = "has appeared;  following new file"


ACCESSIBLE = "has become accessible"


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


async def counted(source: Any, box: list[int]) -> AsyncGenerator[bytes, None]:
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
    return slice_stream(counted(read(path), seen), offset, size)


async def polled_stat(dispatch: DispatchFn, path: PathSpec) -> FileStat:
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


async def polled_window(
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


async def polled_read(
    dispatch: DispatchFn, path: PathSpec
) -> AsyncGenerator[bytes, None]:
    """A follow poll's whole read, streamed as the backend answers it:
    what it holds now, at the dispatcher, for a backend with no ranged
    read, which the poll skips through to the bytes it has not shown.

    A direct read, as ``polled_window`` is.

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


async def follow(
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
    follow_op: Callable[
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
        follow_lines (int | None): the count of last lines ``follow_op``
            is asked for; None when the count is not lines from the end,
            and the file is polled.
        follow_op (Callable[[PathSpec, int, float],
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
                    follow_op is not None
                    and follow_lines is not None
                    and opened == 1
                    and not pending
                    and not flags.follow_name
                    and writer is None
                    and not is_stdin(p)
                ):
                    added = await follow_op(p, follow_lines, flags.interval)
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


async def unfollowable(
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
