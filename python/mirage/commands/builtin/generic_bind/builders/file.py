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

from mirage.commands.builtin.generic.file import facts, file_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import CommandOutput
from mirage.types import PathSpec


async def file(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    files = command_files(ctx, paths)
    resolved = await files.resolve_glob(paths)
    ranged = files.answers("read_range")
    if not ranged:
        # A mount with no ranged read sends each file whole for its header.
        files.read_operands(resolved)
    return await file_generic(
        resolved,
        ctx,
        files.stat,
        files.read,
        files.read if ranged else None,
    )


BUILDER: GenericCommand = GenericCommand("file", file, read=True, facts=facts)
