from mirage.commands.builtin.generic.truncate import parse_flags
from mirage.commands.builtin.generic.truncate import (
    truncate_generic as generic_truncate,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileStat, PathSpec


async def truncate(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    flags = parse_flags(ctx.flags)
    if isinstance(flags, IOResult):
        return None, flags
    files = command_files(ctx, paths)
    truncate_fn = files.truncate
    paths = await files.resolve_glob(paths)
    vfs = ctx.vfs

    async def followed(path: PathSpec) -> FileStat:
        return await (files.stat(path) if vfs is None else vfs.stat(path))

    return await generic_truncate(
        paths,
        flags=flags,
        stat=files.stat,
        truncate_fn=truncate_fn,
        reference_stat=followed,
    )


BUILDER: GenericCommand = GenericCommand("truncate", truncate, write=True)
