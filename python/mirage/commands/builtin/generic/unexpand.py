from collections.abc import Mapping
from dataclasses import dataclass

from mirage.commands.builtin.generic.expand import convert_tabs
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.types import CommandOutput
from mirage.types import PathSpec, ReadStreamFn


@dataclass(frozen=True, slots=True)
class UnexpandFlags:
    tabs: tuple[str, ...] = ()
    all_spaces: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> UnexpandFlags:
    """Collect the tab lists in order for validation by the Rust stream.

    A tab list implies -a, and --first-only overrides both (GNU 9.7).

    Args:
        flags (Mapping[str, FlagValue]): the dispatcher's flag bag.
    """
    fl = FlagView(flags, spec=SPECS["unexpand"])
    tabs = fl.as_list("tabs")
    return UnexpandFlags(
        tabs=tuple(tabs),
        all_spaces=(fl.as_bool("all") or bool(tabs))
        and not fl.as_bool("first_only"),
    )


def unexpand_generic(
    paths: list[PathSpec],
    ctx: Context,
    stream: ReadStreamFn,
) -> CommandOutput:
    """Run unexpand over resolved operands; mirrors unexpandGeneric.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags and stdin from the dispatcher.
        stream (ReadStreamFn): Reads each file and refuses directories.
    """
    parsed = parse_flags(ctx.flags)
    return convert_tabs(
        "unexpand",
        parsed.tabs,
        paths,
        ctx,
        stream,
        all=parsed.all_spaces,
    )


__all__ = ["unexpand_generic"]
