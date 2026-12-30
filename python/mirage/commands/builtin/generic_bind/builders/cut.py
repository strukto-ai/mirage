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

from mirage.commands.builtin.generic.cut import (
    cut_config,
    cut_generic,
    filter_stream,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    resolve_or_empty,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def cut(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    config = cut_config(FlagView(ctx.flags, spec=SPECS["cut"]), ctx.env)
    if isinstance(config, IOResult):
        return None, config
    files = command_files(ctx, paths)
    resolved = await resolve_or_empty(files, paths)
    files.read_operands(resolved, stops=True)
    return await cut_generic(
        config,
        resolved,
        ctx,
        dir_aware_stat(files, ctx),
        files.read,
    )


BUILDER: GenericCommand = GenericCommand(
    "cut", cut, read=True, filter_stream=filter_stream
)
