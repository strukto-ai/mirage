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
from mirage.commands.builtin.generic.tree import (
    facts,
    listing_reads,
    parse_flags,
    tree_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import mounts_of
from mirage.commands.config import Context
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec
from mirage.workspace.planner.walk import lists_locally, tree_walk


async def tree(
    accessor: Accessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return parsed.stdout, parsed
    files = command_files(ctx, paths)
    resolved = await files.resolve_glob(paths)
    mounts = mounts_of(ctx)
    whole = files.answers("read_tree")
    reads = (
        None
        if any(lists_locally(mounts, path) for path in resolved)
        else listing_reads(parsed, mounts)
    )
    readdir, stat = tree_walk(
        files.read_tree, files.readdir, files.stat, False, reads=reads
    )
    return await tree_generic(
        parsed,
        resolved,
        list(texts),
        ctx,
        readdir,
        stat,
        unbounded=tree_walk(
            files.read_tree,
            files.readdir,
            files.stat,
            whole,
            reads=None if whole else reads,
        ),
        read=files.read,
        reads=reads,
    )


BUILDER = GenericCommand("tree", tree, facts=facts)
