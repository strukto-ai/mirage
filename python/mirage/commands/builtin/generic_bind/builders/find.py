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

from mirage.commands.builtin.generic.find import facts, find_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    command_files,
    resolve_or_empty,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.core.generic.find_eval import tree_metadata_fields
from mirage.io.types import ByteSource, IOResult
from mirage.types import MetadataFields, PathSpec


def _metadata_fields(ctx: Context, texts: list[str]) -> MetadataFields:
    expr = ctx.find
    if expr is None:
        return (
            MetadataFields.ALL if texts or ctx.flags else MetadataFields.BASIC
        )
    if expr.actions:
        return MetadataFields.ALL
    fields = tree_metadata_fields(expr.tree)
    # Flat bounds can be applied outside the predicate tree.
    if (
        expr.uses_empty
        or expr.min_size is not None
        or expr.max_size is not None
    ):
        fields |= MetadataFields.SIZE
    if expr.mtime_min is not None or expr.mtime_max is not None or expr.newer:
        fields |= MetadataFields.MODIFIED
    return fields


async def find(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(
        ctx, paths, metadata_fields=_metadata_fields(ctx, texts)
    )
    return await find_walk(
        files, await resolve_or_empty(files, paths), texts, ctx
    )


async def find_walk(
    files: CommandFiles,
    resolved: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Walk readdir/stat for find.

    Only an unbounded walk asks for a whole subtree. A depth bound
    lets find list siblings together without reading past that depth.

    Args:
        files (CommandFiles): the command's files.
        resolved (list[PathSpec]): the glob-resolved start points.
        texts (list[str]): the raw expression words.
        ctx (Context): the invocation's context.
    """
    return await find_generic(
        resolved,
        texts,
        ctx,
        readdir=files.readdir,
        stat=files.stat,
        read_tree=files.read_tree,
        whole=files.answers("read_tree"),
        walk_tree=files.walk_tree if files.answers("walk_tree") else None,
        hint_depth=True,
        stat_path=files.stat_path,
    )


BUILDER: GenericCommand = GenericCommand("find", find, facts=facts)
