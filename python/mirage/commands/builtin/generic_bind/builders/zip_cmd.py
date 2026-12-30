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


from contextlib import aclosing

from mirage.commands.builtin.generic.zip_cmd import (
    facts,
    parse_flags,
    zip_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.archive_io import walk_of
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import (
    dispatch_of,
    links_of,
    mount_view,
    mounts_of,
)
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec
from mirage.utils.timezone import zone_from_env


async def zip_cmd(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    if not paths:
        raise ValueError("zip: usage: zip archive.zip file1 [file2 ...]")
    walk = walk_of(files, dispatch_of(ctx), "zip", mounts_of(ctx))
    async with aclosing(walk.reads):
        return await zip_generic(
            await files.resolve_glob(paths),
            stream=normalized_read(files.read),
            dispatch=dispatch_of(ctx),
            cwd=ctx.cwd,
            stat=files.stat,
            walk=walk,
            flags=parse_flags(ctx.flags),
            links=links_of(ctx),
            mounts=mount_view(ctx.vfs),
            stdin=ctx.stdin,
            zone=zone_from_env(ctx.env),
            ids=ctx.ids,
            reads=files.reads_files,
        )


BUILDER: GenericCommand = GenericCommand(
    "zip", zip_cmd, write=True, facts=facts
)
