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

from mirage.commands.builtin.aggregators import header_aggregate
from mirage.commands.builtin.generic.tail.tail import (
    parse_flags,
    tail_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    file_size,
    resolve_or_empty,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def tail(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return None, parsed
    counts = parsed.counts
    follow = parsed.following.follow
    files = command_files(
        ctx,
        paths,
        pipe_copy="early_stop"
        if counts.from_line == 1 and not follow and not parsed.verbose
        else None,
    )
    resolved = await resolve_or_empty(files, paths)
    n = counts.lines if counts.lines is not None else 10
    count = counts.byte_count if counts.byte_count is not None else n
    if (
        not follow
        and counts.byte_count is None
        and counts.from_line is None
        and counts.from_byte is None
        and counts.terminator == 10
        and n > 0
    ):
        await files.read_many(resolved, last_lines=n)
    return await tail_generic(
        parsed,
        resolved,
        ctx,
        dir_aware_stat(files, ctx),
        files.read,
        (files.read if files.answers("read_range") else None),
        (files.last_lines if files.answers("last_lines") else None),
        (files.follow if files.answers("follow") else None),
        size_of=file_size(
            files, ctx, opened=True, seeking=not follow and count != 0
        ),
    )


BUILDER: GenericCommand = GenericCommand(
    "tail", tail, aggregate=header_aggregate, read=True
)
