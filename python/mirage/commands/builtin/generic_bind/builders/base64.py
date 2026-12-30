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

from mirage.commands.builtin.generic.base64_cmd import (
    base64_generic,
    parse_flags,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    resolve_or_empty,
)
from mirage.commands.spec.types import CommandName
from mirage.commands.types import CommandFn, Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


def _base64(program: CommandName) -> CommandFn:
    """GNU base64 or base32 as run by ``program``.

    Args:
        program (CommandName): ``base64`` or ``base32``.
    """

    async def base64(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        parsed = parse_flags(program, ctx.flags)
        if isinstance(parsed, IOResult):
            return None, parsed
        files = command_files(ctx, paths)
        resolved = await resolve_or_empty(files, paths)
        return await base64_generic(
            parsed,
            resolved,
            ctx,
            files.read,
            dir_aware_stat(files, ctx),
        )

    return base64


BUILDERS: tuple[GenericCommand, ...] = tuple(
    GenericCommand(program, _base64(program), read=True, streams=True)
    for program in (CommandName.BASE64, CommandName.BASE32)
)
