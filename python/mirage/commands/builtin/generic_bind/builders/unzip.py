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


from mirage.commands.builtin.generic.unzip import facts, unzip_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    file_size,
    resolve_or_empty,
)
from mirage.commands.builtin.utils.links import dispatch_of, mounts_of
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def unzip(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths, consume_all=True)
    resolved = await resolve_or_empty(files, paths)
    mounts = mounts_of(ctx)
    size = file_size(files, ctx, opened=True, seeking=True)

    async def sized(path: PathSpec) -> int | None:
        if (
            mounts is None
            or mounts.answers is None
            or not mounts.answers(path.virtual, "read_versioned_range")
            or (mounts.pinned is not None and mounts.pinned(path.virtual))
        ):
            return None
        known = await size(path)
        return known if files.versions.get(path.virtual) else None

    # Extraction writes wherever cwd or -d says, which need not be this
    # mount, so the dispatcher routes each path to the mount that owns it.
    return await unzip_generic(
        resolved,
        texts,
        ctx,
        files.read,
        dispatch_of(ctx),
        sized=sized if files.answers("read_range") else None,
    )


BUILDER: GenericCommand = GenericCommand(
    "unzip", unzip, write=True, facts=facts
)
