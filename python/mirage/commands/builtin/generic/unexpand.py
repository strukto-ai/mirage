from collections.abc import Mapping
from dataclasses import dataclass

from mirage.commands.builtin.generic.expand import convert_tabs
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec, PolymorphicReadFn, StatFn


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


async def unexpand_generic(
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
) -> tuple[ByteSource | None, IOResult]:
    """Run unexpand over resolved operands; mirrors unexpandGeneric.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        texts (list[str]): Non-path words, unused by unexpand.
        ctx (Context): Flags and stdin from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as
            ``stream(path)``.
    """
    parsed = parse_flags(ctx.flags)
    return await convert_tabs(
        "unexpand",
        parsed.tabs,
        paths,
        ctx,
        stat,
        stream,
        all=parsed.all_spaces,
    )


__all__ = ["unexpand_generic"]
