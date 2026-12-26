from mirage.commands.builtin.generic.numfmt import (
    numfmt_generic as generic_numfmt,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def numfmt(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, spec=SPECS["numfmt"])
    return await generic_numfmt(
        *texts,
        stdin=ctx.stdin,
        to_mode=fl.as_str("to") or "none",
        from_mode=fl.as_str("from") or "none",
        suffix=fl.as_str("suffix") or "",
        from_unit=fl.as_str("from_unit"),
        to_unit=fl.as_str("to_unit"),
        round_mode=fl.as_str("round") or "from-zero",
        padding=fl.as_str("padding"),
        layout=fl.as_str("format"),
        invalid=fl.as_str("invalid") or "abort",
        grouping=fl.as_bool("grouping"),
        fields=[str(value) for _, value in fl.occurrences("field")],
        delimiters=[str(value) for _, value in fl.occurrences("delimiter")],
        headers=[
            "1" if value is True else str(value)
            for _, value in fl.occurrences("header")
        ],
        zero_terminated=fl.as_bool("zero_terminated"),
    )


BUILDER = GenericCommand("numfmt", numfmt)
