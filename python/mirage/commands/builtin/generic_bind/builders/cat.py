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

from mirage.commands.builtin.aggregators import concat_aggregate
from mirage.commands.builtin.generic.cat import (
    cat_generic,
    parse_flags,
    wants_display,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    resolve_or_empty,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def cat(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    files = command_files(
        ctx,
        paths,
        pipe_copy=None if wants_display(parsed) else "follow_reader",
    )
    resolved = await resolve_or_empty(files, paths)
    await files.read_many(resolved)
    return await cat_generic(
        resolved,
        ctx,
        dir_aware_stat(files, ctx),
        files.read,
        parsed,
    )


BUILDER: GenericCommand = GenericCommand(
    "cat", cat, aggregate=concat_aggregate, read=True, pass_through=True
)
