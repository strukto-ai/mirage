from collections.abc import AsyncIterator, Mapping
from dataclasses import asdict, dataclass

from mirage.commands.builtin.utils.constants import CHAR_DEVICE_MAX_BYTES
from mirage.commands.builtin.utils.limit import truncate_stream
from mirage.commands.builtin.utils.links import own_output
from mirage.commands.builtin.utils.operands import (
    in_order,
    normalized_read,
    operands_io,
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
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.rs.stream import open_stream
from mirage.shell.bytes import encode_text
from mirage.types import (
    FileStat,
    FileType,
    Limit,
    PathSpec,
    PolymorphicReadFn,
    StatFn,
)


@dataclass(frozen=True, slots=True)
class CatFlags:
    number_lines: bool = False
    number_nonblank: bool = False
    show_ends: bool = False
    squeeze_blank: bool = False
    show_tabs: bool = False
    show_nonprinting: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> CatFlags:
    fl = FlagView(flags, spec=SPECS["cat"])
    show_all = fl.as_bool("show_all")
    return CatFlags(
        number_lines=fl.as_bool("number"),
        number_nonblank=fl.as_bool("number_nonblank"),
        show_ends=(fl.as_bool("show_ends") or fl.as_bool("e") or show_all),
        squeeze_blank=fl.as_bool("squeeze_blank"),
        show_tabs=(fl.as_bool("show_tabs") or fl.as_bool("t") or show_all),
        show_nonprinting=(
            fl.as_bool("show_nonprinting")
            or fl.as_bool("e")
            or fl.as_bool("t")
            or show_all
        ),
    )


def wants_display(parsed: CatFlags) -> bool:
    """Whether cat rewrites bytes for display.

    Args:
        parsed (CatFlags): the invocation's resolved display options.
    """
    return any(
        (
            parsed.number_lines,
            parsed.number_nonblank,
            parsed.show_ends,
            parsed.squeeze_blank,
            parsed.show_tabs,
            parsed.show_nonprinting,
        )
    )


async def cat_generic(
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
    parsed: CatFlags | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Run cat over resolved operands, GNU semantics; mirrors catGeneric.

    The wiring resolves globs and binds the backend ops; everything else
    lives here so factory builders and bespoke backend commands agree:
    flag parsing, the per-operand report-and-continue split, and the stdin
    fallback. Every operand streams in order as the consumer reads.
    A read that fails after its stat keeps what it printed, is reported,
    and the next operand still prints.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        texts (list[str]): Non-path words, unused by cat.
        ctx (Context): Flags and stdin from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as
            ``stream(path)``.
        parsed (CatFlags | None): flags already parsed by the builder.
    """
    stat = stdin_stat(stat)
    stream = stdin_stream(stream, ctx.stdin)
    parsed = parsed if parsed is not None else parse_flags(ctx.flags)
    display = wants_display(parsed)
    read = normalized_read(stream)
    if paths:
        devices: set[str] = set()

        async def remember_stat(p: PathSpec) -> FileStat:
            row = await stat(p)
            if row.type is FileType.CHAR_DEVICE:
                devices.add(p.virtual)
            return row

        order = await split_in_order(paths, remember_stat, "cat")
        if not any(isinstance(p, PathSpec) for p in order):
            return None, operands_io(
                b"".join(p for p in order if isinstance(p, bytes))
            )
        io = IOResult()
        if any(isinstance(p, bytes) for p in order):
            io.exit_code = 1

        writes = own_output(ctx)

        def output(p: PathSpec) -> AsyncIterator[bytes]:
            source = read(p)
            if p.virtual in devices:
                source = truncate_stream(
                    source, io, Limit(max_bytes=CHAR_DEVICE_MAX_BYTES)
                )
            if writes(p):
                source = _unless_output(source, io, p)
            return reported_stream(source, io, p, "cat")

        source: ByteSource = in_order(order, io, output)
        if display:
            return display_lines(source, parsed), io
        return source, io
    source = resolve_source(ctx.stdin)
    if display:
        return display_lines(source, parsed), IOResult()
    return source, IOResult()


async def _unless_output(
    source: AsyncIterator[bytes], io: IOResult, path: PathSpec
) -> AsyncIterator[bytes]:
    """The operand cat's own stdout writes: GNU copies none of it once
    it holds bytes, as reading a file while it grows would never end.

    Args:
        source (AsyncIterator[bytes]): the operand's bytes.
        io (IOResult): the result the refusal is reported on.
        path (PathSpec): the operand.
    """
    try:
        async for chunk in source:
            if chunk:
                io.stderr = (await materialize(io.stderr)) + encode_text(
                    f"cat: {path.raw_path}: input file is output file\n"
                )
                io.exit_code = 1
                return
            yield chunk
    finally:
        await close_quietly(source)


def display_lines(source: ByteSource, parsed: CatFlags) -> OutputStream:
    """Render cat's display flags in the shared byte stream.

    Args:
        source (ByteSource): The concatenated input operands.
        parsed (CatFlags): The display flags.
    """
    return stream_output(open_stream("cat", asdict(parsed)), source)
