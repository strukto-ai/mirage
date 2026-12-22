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


from mirage.accessor.base import Accessor
from mirage.commands.builtin.generic.stat import facts, stat_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.io.types import ByteSource, IOResult
from mirage.types import MetadataFields, PathSpec


def _metadata_fields(flags: FlagView) -> MetadataFields:
    # Only bare, space-separated -c conversions. Leave formatting and
    # option precedence to stat itself for every other invocation.
    fmt = flags.as_str("format")
    if not fmt or flags.typed_order(
        "file_system", "dereference", "printf", "terse", "cached"
    ):
        return MetadataFields.ALL
    fields = MetadataFields.BASIC
    for word in fmt.split(" "):
        if word == "%s":
            fields |= MetadataFields.SIZE
        elif word == "%h":
            fields |= MetadataFields.NLINK
        elif word == "%Y":
            fields |= MetadataFields.MODIFIED
        elif word != "%n":
            return MetadataFields.ALL
    return fields


async def stat(
    accessor: Accessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    flags = FlagView(ctx.flags, spec=SPECS["stat"])
    files = command_files(ctx, paths, metadata_fields=_metadata_fields(flags))
    resolved = await files.resolve_glob(paths)
    return await stat_generic(
        resolved, list(texts), ctx, files.stat, files.read_many
    )


BUILDER = GenericCommand("stat", stat, facts=facts)
