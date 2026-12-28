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

from mirage.commands.builtin.generic.cmp import cmp_generic, parse_flags
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    file_size,
)
from mirage.commands.config import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def cmp_cmd(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags, texts)
    if isinstance(parsed, IOResult):
        return None, parsed
    files = command_files(ctx, paths)
    resolved = await files.resolve_glob(paths)
    if parsed.limit is None and not any(parsed.skip):
        files.read_operands(resolved)
    return await cmp_generic(
        parsed,
        resolved,
        texts,
        ctx,
        files.read,
        file_size(files, ctx),
        file_size(files, ctx, opened=True),
    )


BUILDER = GenericCommand("cmp", cmp_cmd, read=True, streams=True)
