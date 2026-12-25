from collections.abc import Mapping
from dataclasses import dataclass
from functools import partial

from mirage.commands.builtin.utils.operands import per_operand
from mirage.commands.builtin.utils.stream import stdin_stream
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.types import CommandOutput, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import refused, scan
from mirage.rs.stream import run_stream
from mirage.shell.bytes import byte_view
from mirage.types import JsonValue, PathSpec, ReadStreamFn


@dataclass(frozen=True, slots=True)
class FmtFlags:
    width: int | None = None
    goal: int | None = None
    prefix: str | None = None
    split_only: bool = False
    tagged: bool = False
    crown: bool = False
    uniform: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> FmtFlags | IOResult:
    """fmt's options, -w and -g read by mirage-rs before any operand is
    resolved.

    Args:
        flags (Mapping[str, FlagValue]): the parsed flags.

    Returns:
        FmtFlags | IOResult: the flags, or fmt's refusal of a width.
    """
    fl = FlagView(flags, spec=SPECS["fmt"])
    try:
        values = scan("fmt", fl.texts("width", "goal"))
    except StreamRefusal as refusal:
        return refused(refusal)
    width, goal = values.get("width"), values.get("goal")
    return FmtFlags(
        width=width if isinstance(width, int) else None,
        goal=goal if isinstance(goal, int) else None,
        prefix=fl.as_str("prefix"),
        split_only=fl.as_bool("split_only"),
        tagged=fl.as_bool("tagged_paragraph"),
        crown=fl.as_bool("crown_margin"),
        uniform=fl.as_bool("uniform_spacing"),
    )


def fmt_generic(
    parsed: FmtFlags,
    paths: list[PathSpec],
    ctx: Context,
    stream: ReadStreamFn,
) -> CommandOutput:
    """Run fmt over resolved operands; mirrors fmtGeneric.

    Each operand is reflowed on its own.

    Args:
        parsed (FmtFlags): the options, read before the operands were.
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags and stdin from the dispatcher.
        stream (ReadStreamFn): Reads each file and refuses directories.
    """
    config: dict[str, JsonValue] = {
        "width": parsed.width,
        "goal": parsed.goal,
        "prefix": None if parsed.prefix is None else byte_view(parsed.prefix),
        "split_only": parsed.split_only,
        "tagged": parsed.tagged,
        "crown": parsed.crown,
        "uniform": parsed.uniform,
    }
    io = IOResult()
    read = stdin_stream(stream, ctx.stdin)
    each = partial(run_stream, "fmt", config)
    return per_operand(paths, read, ctx.stdin, io, "fmt", each), io


__all__ = ["fmt_generic", "parse_flags"]
