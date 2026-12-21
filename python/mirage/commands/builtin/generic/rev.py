from collections.abc import AsyncIterator, Callable
from functools import partial

from mirage.commands.builtin.utils.operands import (
    errors_first,
    per_operand,
    say,
    split_in_order,
    split_readable,
)
from mirage.commands.builtin.utils.stream import stdin_stat, stdin_stream
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.render import format_fs_error
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import run_stream
from mirage.shell.bytes import utf8_locale
from mirage.types import PathSpec, PolymorphicReadFn, StatFn


class RevResult(IOResult):
    fatal_input: bool = False


async def _checked_read(
    path: PathSpec,
    stat: StatFn,
    read: Callable[[PathSpec], AsyncIterator[bytes]],
    io: RevResult,
) -> AsyncIterator[bytes]:
    (operand,) = await split_in_order([path], stat, "rev")
    if isinstance(operand, bytes):
        io.exit_code = 1
        await say(io, operand)
        return
    source = read(operand)
    try:
        async for chunk in source:
            yield chunk
    finally:
        await close_quietly(source)


async def _rev_output(
    output: AsyncIterator[bytes], io: RevResult
) -> AsyncIterator[bytes]:
    try:
        async for chunk in output:
            yield chunk
    except StreamRefusal as exc:
        io.fatal_input = True
        io.exit_code = exc.status
        await say(io, format_fs_error("rev", exc))
        if exc.output:
            yield exc.output
    finally:
        await close_quietly(output)


async def rev_generic(
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
) -> tuple[ByteSource | None, IOResult]:
    """Run rev over resolved operands; mirrors revGeneric.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        texts (list[str]): Non-path words, unused by rev.
        ctx (Context): Flags and stdin from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as
            ``stream(path)``.
    """
    # util-linux rev opens `-` as a file; only /dev/stdin is stdin.
    stat = stdin_stat(stat, dash=False)
    ascii_only = not utf8_locale(ctx.env, unset=True)
    io = RevResult()
    read = stdin_stream(stream, ctx.stdin, dash=False)
    if ascii_only:
        readable = paths
        err = b""
        read = partial(_checked_read, stat=stat, read=read, io=io)
    else:
        readable, err = await split_readable(paths, stat, "rev")
    if err and not readable:
        return None, IOResult(exit_code=1, stderr=err)
    zero = FlagView(ctx.flags, spec=SPECS["rev"]).as_bool("zero")
    each = partial(run_stream, "rev", {"zero": zero, "ascii_only": ascii_only})
    output = per_operand(readable, read, ctx.stdin, io, "rev", each)
    return await errors_first((_rev_output(output, io), io), err)


__all__ = ["RevResult", "rev_generic"]
