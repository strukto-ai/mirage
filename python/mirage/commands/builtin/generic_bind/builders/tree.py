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


from mirage.commands.builtin.generic.tree import (
    TreeFlags,
    facts,
    listing_reads,
    opens_name,
    parse_flags,
    reads_types_only,
    tree_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import links_of, mounts_of
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import MetadataFields, PathSpec
from mirage.workspace.planner.types import ReadTree
from mirage.workspace.planner.walk import (
    lists_locally,
    paged_subtrees,
    tree_walk,
)


def _metadata_fields(flags: TreeFlags) -> MetadataFields:
    # Even a plain tree prints symlink targets from the entry's extra data.
    fields = MetadataFields.BASIC | MetadataFields.EXTRA
    if flags.perms or flags.classify:
        fields |= MetadataFields.MODE
    if flags.owner:
        fields |= MetadataFields.UID
    if flags.group:
        fields |= MetadataFields.GID
    if (
        flags.sizes
        or flags.du
        or flags.si
        or flags.human
        or flags.sort == "size"
    ):
        fields |= MetadataFields.SIZE
    if flags.dates or flags.sort in ("mtime", "ctime"):
        fields |= MetadataFields.MODIFIED
    if (flags.dates and flags.change_time) or flags.sort == "ctime":
        fields |= MetadataFields.CTIME
    return fields


async def tree(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return parsed.stdout, parsed
    files = command_files(ctx, paths, metadata_fields=_metadata_fields(parsed))
    resolved = await files.resolve_glob(paths)
    mounts = mounts_of(ctx)
    whole = (
        files.answers("read_tree")
        and parsed.max_depth is None
        and not parsed.follow
    )
    local = any(lists_locally(mounts, path) for path in resolved)
    read_tree: ReadTree = files.read_tree
    if (
        whole
        and not local
        and files.answers("walk_tree")
        and reads_types_only(parsed)
    ):
        read_tree = paged_subtrees(
            read_tree,
            files.walk_tree,
            lambda folder: not opens_name(parsed, folder.rpartition("/")[2]),
            links_of(ctx),
            frozenset({".gitignore"} if parsed.gitignore else ()),
        )
    reads = None if local else listing_reads(parsed, mounts, whole, read_tree)
    readdir, stat = tree_walk(
        read_tree, files.readdir, files.stat, whole, reads=reads
    )
    return await tree_generic(
        parsed,
        resolved,
        ctx,
        readdir,
        stat,
        read=files.read,
        stat_path=files.stat_path,
        reads=reads,
    )


BUILDER: GenericCommand = GenericCommand("tree", tree, facts=facts)
