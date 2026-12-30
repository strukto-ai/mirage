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


from mirage.commands.builtin.generic.sort import facts
from mirage.commands.builtin.generic.sort import sort_generic as generic_sort
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    resolve_or_empty,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def sort(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    paths = await resolve_or_empty(files, paths)
    return await generic_sort(
        paths,
        read=files.read,
        write_bytes=(files.write if files.answers("write") else None),
        stdin=ctx.stdin,
        flags=ctx.flags,
        cwd=ctx.cwd,
        ids=ctx.ids,
        env=ctx.env,
        read_operands=files.read_operands,
    )


BUILDER: GenericCommand = GenericCommand(
    "sort", sort, write=True, read=True, streams=True, facts=facts
)
