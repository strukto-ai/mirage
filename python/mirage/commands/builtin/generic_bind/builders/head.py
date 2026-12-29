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
from mirage.commands.builtin.generic.head import head_generic, parse_flags
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    resolve_or_empty,
)
from mirage.commands.config import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.observe.context import revision_for
from mirage.types import FileStat, FileType, PathSpec


async def head(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return None, parsed
    files = command_files(ctx, paths)
    resolved = await resolve_or_empty(files, paths)
    n = parsed.lines if parsed.lines is not None else 10
    if parsed.bytes_ is None and not parsed.zero_terminated and n > 0:
        await files.read_many(resolved, first_lines=n)
    count = parsed.bytes_
    opening = dir_aware_stat(files, ctx)
    # A renderer-only mount has no stored byte stream to seek in.
    ranged = files.answers("read") and files.answers("read_range")

    async def stat(path: PathSpec) -> FileStat:
        info = await opening(path)
        if (
            count is None
            or count <= 0
            or info.type is not FileType.FILE
            or ctx.vfs is None
            or not ranged
            or not files.answers("read_versioned_range")
            or revision_for(path.virtual) is not None
        ):
            return info
        # A past listing can have both an old size and an old ETag.
        # Use one live probe to choose the prefix and pin all its windows.
        if not await files.is_warm(path):
            live, _ = await ctx.vfs.dispatch(
                "stat", path, fresh=True, reuse_probe=True, reuse_listing=True
            )
            if isinstance(live, FileStat):
                info = live
        if info.fingerprint:
            files.versions[path.virtual] = info.fingerprint
        return info

    return await head_generic(
        parsed,
        resolved,
        ctx,
        stat,
        files.read,
        (files.first_lines if files.answers("first_lines") else None),
        files.read if ranged else None,
    )


BUILDER = GenericCommand(
    "head",
    head,
    aggregate=header_aggregate,
    read=True,
    pass_through=True,
    gives_back=True,
)
