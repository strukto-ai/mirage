from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)

from mirage.commands.builtin.utils.operands import (
    names_output,
    split_readable,
)
from mirage.commands.builtin.utils.stream import (
    resolve_source,
    stdin_stat,
    stdin_stream,
    stream_output,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import OPERAND, REFUSED
from mirage.commands.spec.flag_view import FlagView, typed_values
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.io.constants import IO_BUFFER_SIZE
from mirage.io.spool import ByteSpool
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import loop_refused, refused, scan
from mirage.rs.stream import open_stream
from mirage.types import JsonValue, LineFacts, PathSpec, StatFn

# The words uniq's option loop checks as it takes them: the counts, the
# method words and the operands, which uniq's getopt hands over in turn.
_TYPED = (
    OPERAND,
    "skip_fields",
    "skip_chars",
    "check_chars",
    "all_repeated",
    "group",
)
# What a method option typed with no word stands for.
_BARE = {
    "D": ("all_repeated", "none"),
    "all_repeated": ("all_repeated", "none"),
    "group": ("group", "separate"),
}


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What uniq refuses among the words typed before a refused option.

    GNU uniq checks each count, method word and operand as its getopt
    loop takes it, and the loop stops at the first word getopt refuses,
    so `uniq --group=bogus --nope` refuses the method word and `uniq a b
    c --nope` the extra operand.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; uniq's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: uniq's stderr and exit status, or None
            when nothing before the word is refused.
    """
    fl = FlagView(ctx.flags, spec=SPECS["uniq"])
    typed = typed_values(fl.occurrences_before(refusals[0][0], *_TYPED))
    return loop_refused("uniq", [*typed, (REFUSED, "")])


def uniq_flags(
    flags: Mapping[str, FlagValue], operands: Sequence[str] = ()
) -> dict[str, JsonValue] | IOResult:
    """uniq's options, its counts, method words and operands refused by
    the engine in the order typed, before any operand is read.

    Args:
        flags (Mapping[str, FlagValue]): the parsed flags, each operand's
            glob spread over its matches.
        operands (Sequence[str]): the operands as typed, glob matches in
            place; a call whose flags carry no tape reads them after
            every option.

    Returns:
        dict[str, JsonValue] | IOResult: the flags, or uniq's refusal.
    """
    fl = FlagView(flags, spec=SPECS["uniq"])
    typed = typed_values(
        [
            _BARE[name] if value is True else (name, value)
            for name, value in fl.occurrences("D", *_TYPED)
        ]
    )
    if all(name != OPERAND for name, _ in typed):
        typed.extend((OPERAND, word) for word in operands)
    for name in (
        "count",
        "repeated",
        "unique",
        "ignore_case",
        "zero_terminated",
    ):
        if fl.as_bool(name):
            typed.append((name, ""))
    try:
        return scan("uniq", typed)
    except StreamRefusal as refusal:
        return refused(refusal)


async def uniq_generic(
    parsed: dict[str, JsonValue],
    paths: list[PathSpec],
    *,
    read_stream: Callable[..., AsyncIterator[bytes]],
    write_bytes: Callable[..., Awaitable[None]] | None = None,
    stdin: ByteSource | None = None,
    stat: StatFn | None = None,
    utf8: bool = False,
) -> tuple[ByteSource | None, IOResult]:
    """Run uniq over resolved operands, GNU semantics; mirrors uniqGeneric.

    Args:
        parsed (dict[str, JsonValue]): the options, read before the operands were.
        paths (list[PathSpec]): INPUT and OUTPUT, glob-resolved.
        read_stream (Callable[..., AsyncIterator[bytes]]): bound reader.
        write_bytes (Callable[..., Awaitable[None]] | None): bound writer
            for OUTPUT.
        stdin (ByteSource | None): the line's input.
        stat (StatFn | None): bound stat.
        utf8 (bool): whether the line's locale is a UTF-8 one.
    """
    read_stream = stdin_stream(read_stream, stdin)
    if paths and stat is not None:
        # The input is stat'ed before the lazy stream starts, so a missing
        # or unreadable one is reported in uniq's own words rather than
        # surfacing mid-drain.
        _, err = await split_readable(paths[:1], stdin_stat(stat), "uniq")
        if err:
            return None, IOResult(exit_code=1, stderr=err)
    if paths:
        source = read_stream(paths[0])
    else:
        source = resolve_source(stdin)
    engine = open_stream("uniq", {**parsed, "utf8": utf8})
    output: ByteSource = stream_output(engine, source)
    if len(paths) == 2 and paths[1].raw_path != "-":
        if write_bytes is None:
            await close_quietly(output)
            return None, IOResult(
                exit_code=1, stderr=b"uniq: output is not writable\n"
            )
        # Consume before writing: Mirage preserves a shared INPUT/OUTPUT;
        # GNU truncates it when opening the output.
        async with ByteSpool() as stored:
            await stored.fill(output)
            await write_bytes(paths[1], stored.stream(piece=IO_BUFFER_SIZE))
        return b"", IOResult()
    return output, IOResult()


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A uniq line writes its second operand.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(writes=names_output(operands))


__all__ = ["facts", "uniq_flags", "uniq_generic"]
