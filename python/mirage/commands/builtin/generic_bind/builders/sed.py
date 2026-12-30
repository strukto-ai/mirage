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

from mirage.commands.builtin.generic.sed import (
    facts,
    filter_stream,
    sed_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def sed(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    return await sed_generic(
        paths,
        texts,
        ctx,
        files.resolve_glob,
        files.read,
        files.answers("write"),
        files.read_operands,
    )


BUILDER: GenericCommand = GenericCommand(
    "sed",
    sed,
    write=True,
    read=True,
    gives_back=True,
    facts=facts,
    filter_stream=filter_stream,
)
