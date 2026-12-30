import re

from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    file_size,
    resolve_or_empty,
)
from mirage.commands.builtin.utils.stream_host import (
    StreamHost,
    hosted_stream,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView, spec_flag_names
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import byte_view
from mirage.types import JsonValue, PathSpec

# A second operand that od may read as where to start, not as a file.
OFFSET = re.compile(r"\+?(?:0[xX][0-9a-fA-F]+|[0-7]+[bB]?)")


async def od(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    resolved = await resolve_or_empty(files, paths)
    # mirage-rs reads every option in the order typed, each value as
    # typed, and the operands, which an offset or a label may end.
    fl = FlagView(ctx.flags, spec=SPECS["od"])
    placed = len(resolved) == 2 and OFFSET.fullmatch(resolved[1].raw_path)
    if not placed and not fl.occurrences(
        "N", "read_bytes", "j", "skip_bytes", "traditional"
    ):
        files.read_operands(resolved, stops=True)
    config: dict[str, JsonValue] = {
        "options": [
            [name, value if isinstance(value, bool) else byte_view(str(value))]
            for name, value in fl.occurrences(*spec_flag_names(SPECS["od"]))
        ],
        "operands": [byte_view(path.raw_path) for path in resolved],
    }
    host = StreamHost(
        resolved,
        files.read,
        ctx.stdin,
        None,
        ctx.cwd,
        command="od",
        sized=(
            file_size(files, ctx, opened=True)
            if files.answers("read_range")
            else None
        ),
    )
    io = IOResult()
    return hosted_stream("od", config, host, io), io


BUILDER: GenericCommand = GenericCommand("od", od, read=True, streams=True)
