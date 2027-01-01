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


from mirage.commands.builtin.generic.rg import (
    facts,
    rg_generic,
    run_mode,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.generic_bind.search import search_binding
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import MetadataFields, PathSpec


def _metadata_fields(flags: FlagView) -> MetadataFields:
    if run_mode(flags) != "files":
        return MetadataFields.ALL
    fields = MetadataFields.BASIC
    for name, value in flags.occurrences("max_filesize", "sort", "sortr"):
        if name == "max_filesize":
            fields |= MetadataFields.SIZE
        elif value == "modified":
            fields |= MetadataFields.MODIFIED
        elif value == "accessed":
            fields |= MetadataFields.ATIME
        elif value not in ("path", "none"):
            return MetadataFields.ALL
    return fields


async def rg(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    flags = FlagView(ctx.flags, spec=SPECS["rg"])
    files = command_files(ctx, paths, metadata_fields=_metadata_fields(flags))
    if paths:
        paths = await files.resolve_glob(paths)
    return await search_binding(
        files,
        paths,
        ctx,
        lambda binding: rg_generic(
            paths,
            texts,
            ctx,
            readdir=files.readdir,
            stat=files.stat,
            read=files.read,
            stdin=ctx.stdin,
            binding=binding,
        ),
    )


BUILDER: GenericCommand = GenericCommand(
    "rg", rg, read=True, cuts_input=True, facts=facts
)
