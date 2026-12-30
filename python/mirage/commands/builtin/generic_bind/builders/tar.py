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


from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import aclosing

from mirage.commands.builtin.generic.crossmount.utils import (
    file_stream_op,
    stat_op,
)
from mirage.commands.builtin.generic.tar import (
    facts,
    matched,
    parse_flags,
    tar_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.archive_io import (
    is_dir_of,
    relay_is_dir_of,
    walk_of,
)
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    command_files,
    file_size,
)
from mirage.commands.builtin.utils.links import dispatch_of, mounts_of
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec, ReadStreamFn, SetAttrFields


def _windowed(
    read: Callable[[PathSpec], AsyncIterator[bytes]], files: CommandFiles
) -> ReadStreamFn:
    """The relayed whole read, with a byte window read through the
    command's files, which take one on any mount.

    Args:
        read (Callable[[PathSpec], AsyncIterator[bytes]]): the relayed
            whole read.
        files (CommandFiles): the command's files.
    """

    def stream(
        path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        if not offset and size is None:
            return read(path)
        return files.read(path, offset, size)

    return stream


def _archive_size(
    files: CommandFiles, ctx: Context
) -> Callable[[PathSpec], Awaitable[int | None]]:
    """An archive's length where the mount that holds it reads byte
    ranges (``file_size``), so tar opens it past what it passes over;
    None reads it through.

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): the invocation's context.
    """
    mounts = mounts_of(ctx)
    size = file_size(files, ctx, opened=True)

    async def sized(path: PathSpec) -> int | None:
        if (
            mounts is None
            or mounts.answers is None
            or not mounts.answers(path.virtual, "read_range")
        ):
            return None
        return await size(path)

    return sized


async def tar(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return None, parsed
    files = command_files(ctx, paths)
    # A word at a time, so a glob's matches stay with the word typed.
    resolved: list[PathSpec] = []
    counts: list[int] = []
    for path in paths:
        found = await files.resolve_glob([path])
        resolved.extend(found)
        counts.append(len(found))
    parsed = matched(parsed, counts)
    dispatch = dispatch_of(ctx)
    walk = walk_of(files, dispatch, "tar", mounts_of(ctx))

    async def set_attrs(path: PathSpec, fields: SetAttrFields) -> None:
        await files.set_attrs(path, fields)

    if dispatch is not None and not parsed.sources:
        # -t reads and -x writes wherever cwd or -C says, which needs
        # not be this mount, so both run on dispatch-relayed calls and
        # each path routes to the mount that owns it. Only -c, -r and -u
        # stay on this mount's own walk: their planner walks this mount's
        # tree.
        return await tar_generic(
            parsed,
            resolved,
            texts,
            ctx,
            _windowed(file_stream_op(dispatch), files),
            stat_op(dispatch),
            walk,
            relay_is_dir_of(dispatch),
            relay=True,
            set_attrs=set_attrs,
            sized=_archive_size(files, ctx),
        )
    async with aclosing(walk.reads):
        return await tar_generic(
            parsed,
            resolved,
            texts,
            ctx,
            normalized_read(files.read),
            files.stat,
            walk,
            is_dir_of(files),
            set_attrs=set_attrs,
            reads=files.reads_files,
        )


BUILDER: GenericCommand = GenericCommand("tar", tar, write=True, facts=facts)
