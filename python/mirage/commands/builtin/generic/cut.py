from collections.abc import AsyncIterator, Mapping, Sequence

from mirage.commands.builtin.utils.operands import (
    in_order,
    normalized_read,
    reported_stream,
    split_in_order,
)
from mirage.commands.builtin.utils.stream import (
    resolve_source,
    stdin_stat,
    stdin_stream,
    stream_output,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import refused
from mirage.rs.stream import open_stream
from mirage.shell.bytes import byte_view, utf8_locale
from mirage.types import (
    FilterStream,
    JsonValue,
    PathSpec,
    PolymorphicReadFn,
    StatFn,
)

OPTIONS = (
    "bytes",
    "characters",
    "fields",
    "F",
    "delimiter",
    "no_partial",
    "complement",
    "only_delimited",
    "args_O",
    "output_delimiter",
    "w",
    "whitespace_delimited",
    "zero_terminated",
)


def cut_config(
    fl: FlagView, env: Mapping[str, str] | None
) -> dict[str, JsonValue] | IOResult:
    """cut's engine config, refused by the engine before any operand is
    resolved.

    Every option goes as typed, in typed order, a switch as the empty
    text. A ``--whitespace-delimited`` without ``=`` goes as null, since
    ``--whitespace-delimited=`` reads as a prefix of ``trimmed``. The
    locale says whether a character is UTF-8 or a byte; with none set it
    is UTF-8.

    Args:
        fl (FlagView): the line's flags.
        env (Mapping[str, str] | None): the command's environment.

    Returns:
        dict[str, JsonValue] | IOResult: the config, or cut's refusal.
    """
    options: list[JsonValue] = [
        [name, byte_view(value) if isinstance(value, str) else bare]
        for name, value in fl.occurrences(*OPTIONS)
        if value is not False
        for bare in [None if name == "whitespace_delimited" else ""]
    ]
    config: dict[str, JsonValue] = {
        "options": options,
        "utf8": utf8_locale(env, unset=True),
    }
    try:
        open_stream("cut", config)
    except StreamRefusal as refusal:
        return refused(refusal)
    return config


def filter_stream(
    fl: FlagView,
    operands: Sequence[str | PathSpec],
    env: Mapping[str, str],
    cwd: str,
) -> FilterStream | None:
    """The stream a cut line runs as when it names no file and reads its
    standard input; None for one that names a file, or that cut refuses.

    Args:
        fl (FlagView): the line's flags.
        operands (Sequence[str | PathSpec]): its operands, in order.
        env (Mapping[str, str]): the environment it is handed.
        cwd (str): its working directory.
    """
    if operands:
        return None
    config = cut_config(fl, env)
    if isinstance(config, IOResult):
        return None
    return FilterStream("cut", config, requests=False)


async def cut_generic(
    config: Mapping[str, JsonValue],
    paths: list[PathSpec],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
) -> tuple[ByteSource | None, IOResult]:
    """Run cut over resolved operands; mirrors cutGeneric.

    Args:
        config (Mapping[str, JsonValue]): ``cut_config``'s config, read
            before the operands were.
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Stdin from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as ``stream(path)``.
    """
    order = await split_in_order(paths, stdin_stat(stat), "cut")
    if order and all(isinstance(p, bytes) for p in order):
        return None, IOResult(
            exit_code=1,
            stderr=b"".join(p for p in order if isinstance(p, bytes)),
        )
    io = IOResult(exit_code=int(any(isinstance(p, bytes) for p in order)))
    if not order:
        engine = open_stream("cut", config)
        return stream_output(engine, resolve_source(ctx.stdin)), io
    read = stdin_stream(normalized_read(stream), ctx.stdin)

    async def output(path: PathSpec) -> AsyncIterator[bytes]:
        source = reported_stream(
            stream_output(open_stream("cut", config), read(path)),
            io,
            path,
            "cut",
        )
        try:
            async for chunk in source:
                yield chunk
        finally:
            await close_quietly(source)

    return in_order(order, io, output), io


__all__ = ["cut_config", "cut_generic"]
