# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

from collections.abc import Callable
from dataclasses import replace

from mirage.commands.builtin.generic.diff import (
    diff_generic,
    facts,
    read_flags,
    same_file,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    file_size,
)
from mirage.commands.builtin.utils.links import links_of, mounts_of
from mirage.commands.builtin.utils.stream import stdin_stream
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.stream import ensure_stream
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import utf8_locale
from mirage.types import PathSpec
from mirage.utils.errors import CycleError


def _two_files(
    real: Callable[[str], str] | None, paths: list[PathSpec]
) -> bool:
    """Whether the operands name two files to read. A link loop names none,
    and ``diff_generic`` reports it.

    Args:
        real (Callable[[str], str] | None): what a link leads to; None
            where there are none.
        paths (list[PathSpec]): the operands.
    """
    if len(paths) != 2:
        return False
    try:
        return not same_file(real, *paths)
    except CycleError:
        return False


async def diff(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    # One stdin cursor for the -X files and the comparison, so a `-X -`
    # read where it was typed is not read again as an operand.
    ctx = replace(
        ctx, stdin=None if ctx.stdin is None else ensure_stream(ctx.stdin)
    )
    files = command_files(ctx, paths)
    parsed = await read_flags(
        ctx.flags, utf8_locale(ctx.env), stdin_stream(files.read, ctx.stdin)
    )
    if isinstance(parsed, IOResult):
        return None, parsed
    resolved = await files.resolve_glob(paths)
    links = links_of(ctx)
    mounts = mounts_of(ctx)
    real = links.resolve if links is not None else None
    if not (parsed.recursive or parsed.options.brief) and _two_files(
        real, resolved
    ):
        files.read_operands(resolved)
    return await diff_generic(
        parsed,
        resolved,
        ctx,
        files.read,
        files.readdir,
        files.stat,
        file_size(files, ctx),
        files.reads_files,
        mounts.concurrent_reads if mounts else None,
    )


BUILDER: GenericCommand = GenericCommand(
    "diff", diff, read=True, streams=True, facts=facts
)
