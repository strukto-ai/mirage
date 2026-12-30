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

from mirage.commands.builtin.generic.fold import fold_generic, parse_flags
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stream,
    resolve_or_empty,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import CommandOutput, IOResult
from mirage.types import PathSpec


async def fold(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return None, parsed
    files = command_files(ctx, paths)
    resolved = await resolve_or_empty(files, paths)
    files.read_operands(resolved, stops=True)
    return fold_generic(parsed, resolved, ctx, dir_aware_stream(files, ctx))


BUILDER: GenericCommand = GenericCommand("fold", fold, read=True, streams=True)
