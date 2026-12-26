from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal

from mirage.commands.builtin.utils.operands import (
    in_order,
    reported_stream,
)
from mirage.commands.builtin.utils.stream import (
    resolve_source,
    stdin_stream,
    stream_output,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.types import CommandOutput, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import open_stream
from mirage.shell.bytes import byte_view, encode_text
from mirage.types import PathSpec, ReadStreamFn


@dataclass(frozen=True, slots=True)
class ExpandFlags:
    tabs: tuple[str, ...] = ()
    initial_only: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> ExpandFlags:
    """Collect the tab lists in order for validation by the Rust stream.

    Args:
        flags (Mapping[str, FlagValue]): the dispatcher's flag bag.
    """
    fl = FlagView(flags, spec=SPECS["expand"])
    return ExpandFlags(
        tabs=tuple(fl.as_list("tabs")),
        initial_only=fl.as_bool("initial"),
    )


def expand_generic(
    paths: list[PathSpec],
    ctx: Context,
    stream: ReadStreamFn,
) -> CommandOutput:
    """Run expand over resolved operands; mirrors expandGeneric.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags and stdin from the dispatcher.
        stream (ReadStreamFn): Reads each file and refuses directories.
    """
    parsed = parse_flags(ctx.flags)
    return convert_tabs(
        "expand",
        parsed.tabs,
        paths,
        ctx,
        stream,
        initial_only=parsed.initial_only,
    )


def convert_tabs(
    command: Literal["expand", "unexpand"],
    tabs: tuple[str, ...],
    paths: list[PathSpec],
    ctx: Context,
    stream: ReadStreamFn,
    **options: bool,
) -> CommandOutput:
    """Run one tab conversion across the input files in operand order.

    Args:
        command (Literal["expand", "unexpand"]): The Rust stream to open.
        tabs (tuple[str, ...]): The tab lists in command-line order.
        paths (list[PathSpec]): Resolved input operands.
        ctx (Context): Supplies standard input.
        stream (ReadStreamFn): Reads each file.
        **options (bool): The command's conversion options.
    """
    try:
        engine = open_stream(
            command, {"tabs": [byte_view(tab) for tab in tabs], **options}
        )
    except (ValueError, StreamRefusal) as exc:
        return None, IOResult(exit_code=1, stderr=encode_text(f"{exc}\n"))
    io = IOResult()
    read = stdin_stream(stream, ctx.stdin)
    source = (
        in_order(paths, io, lambda p: reported_stream(read(p), io, p, command))
        if paths
        else resolve_source(ctx.stdin)
    )
    return stream_output(engine, source), io


__all__ = ["ExpandFlags", "convert_tabs", "expand_generic", "parse_flags"]
