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


from typing import Literal

from mirage.accessor.base import Accessor
from mirage.commands.builtin.generic.gunzip import gunzip_generic
from mirage.commands.builtin.generic.gzip import facts, gzip_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    resolve_or_empty,
)
from mirage.commands.config import CommandFn, Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


def bind_gzip(command: Literal["gzip", "gunzip"]) -> CommandFn:
    """Bind a gzip-family command to the workspace's read and write operations.

    Args:
        command (Literal["gzip", "gunzip"]): installed program name.
    """
    generic = gunzip_generic if command == "gunzip" else gzip_generic

    async def run(
        accessor: Accessor,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        listing = FlagView(ctx.flags, spec=SPECS[command]).as_bool("list")
        files = command_files(ctx, paths, consume_all=listing)
        resolved = await resolve_or_empty(files, paths)
        return await generic(
            resolved,
            list(texts),
            ctx,
            files.read,
            files.write,
            files.unlink,
            files.stat,
            files.readdir,
            files.set_attrs,
        )

    return run


gzip = bind_gzip("gzip")
BUILDER = GenericCommand("gzip", gzip, write=True, facts=facts)
