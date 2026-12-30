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

import asyncio
from collections import Counter
from dataclasses import replace

from mirage.commands.builtin.aggregators import header_aggregate
from mirage.commands.builtin.generic.head import head_generic, parse_flags
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    resolve_or_empty,
)
from mirage.commands.builtin.utils.links import mounts_of
from mirage.commands.types import Context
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
    ranged = (
        count is not None
        and count > 0
        and files.answers("read")
        and files.answers("read_range")
    )
    versioned = ranged and files.answers("read_versioned_range")
    mounts = mounts_of(ctx) if versioned else None

    async def snapshot(path: PathSpec, info: FileStat) -> FileStat:
        if ctx.vfs is None:
            return info
        # A bounded cache may hold a different version than the listing.
        # Let one read serve that copy without pinning it to the listed ETag.
        if (
            mounts is not None
            and mounts.keeps_bodies is not None
            and mounts.keeps_bodies(path.virtual)
            and await files.is_warm(path)
        ):
            return replace(info, size=None, fingerprint=None)
        live, _ = await ctx.vfs.dispatch(
            "stat", path, fresh=True, reuse_probe=True, reuse_listing=True
        )
        if not isinstance(live, FileStat):
            return replace(info, size=None, fingerprint=None)
        if live.fingerprint:
            files.versions[path.virtual] = live.fingerprint
        return live

    # Each spelling must open successfully. Concurrent opens of the same
    # file then share the size and ETag used for all its range reads.
    counts = (
        Counter(p.virtual for p in resolved)
        if versioned and len(resolved) > 1
        else Counter()
    )
    snapshots: dict[str, asyncio.Task[FileStat]] = {}

    async def stat(path: PathSpec) -> FileStat:
        info = await opening(path)
        if (
            not versioned
            or info.type is not FileType.FILE
            or revision_for(path.virtual) is not None
        ):
            return info
        if counts[path.virtual] < 2:
            return await snapshot(path, info)
        if path.virtual not in snapshots:
            snapshots[path.virtual] = asyncio.create_task(snapshot(path, info))
        return await snapshots[path.virtual]

    return await head_generic(
        parsed,
        resolved,
        ctx,
        stat,
        files.read,
        (files.first_lines if files.answers("first_lines") else None),
        files.read if ranged else None,
    )


BUILDER: GenericCommand = GenericCommand(
    "head",
    head,
    aggregate=header_aggregate,
    read=True,
    pass_through=True,
    gives_back=True,
)
