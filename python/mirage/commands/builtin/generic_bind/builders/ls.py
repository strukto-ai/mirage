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


import logging
from functools import partial
from typing import Any

from mirage.commands.builtin.generic.ls import (
    facts,
    listing_reads,
    lists_name,
    ls_generic,
    parse_program_flags,
    reads_types_only,
    stat_needed,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    command_files,
)
from mirage.commands.builtin.utils.links import links_of, mounts_of
from mirage.commands.types import CommandFn, Context
from mirage.core.api.base import BackendClient
from mirage.errors.constants import FS_ERRORS
from mirage.io.stream import OutputStream
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileStat, FileType, MetadataFields, PathSpec
from mirage.view.types import LinkView, MountView
from mirage.workspace.planner.types import ReadTree, WalkCall
from mirage.workspace.planner.walk import (
    SiblingReads,
    lists_locally,
    paged_subtrees,
    tree_walk,
)

logger = logging.getLogger(__name__)


async def _file_row(
    files: CommandFiles, mounts: MountView | None, path: PathSpec
) -> FileStat | None:
    """The row of a file operand that needs no listing to tell it from a
    directory: the command's batch holds it, or a listing its mount keeps.
    None for a link, whose listing says where it leads.

    Args:
        files (CommandFiles): the command's files.
        mounts (MountView | None): the mount boundaries.
        path (PathSpec): the operand.
    """
    row = await files.batch_stat(path)
    if (
        row is not None
        or mounts is None
        or mounts.keeps_stat is None
        or path.dotted is not None
        or path.walk_error is not None
        or not await mounts.keeps_stat(path.virtual)
    ):
        return row
    row = await files.stat(path)
    return None if row.type in (FileType.DIRECTORY, FileType.SYMLINK) else row


def _listed_once(
    read_tree: ReadTree | None, readdir: WalkCall, links: LinkView | None
) -> tuple[WalkCall, ReadTree | None]:
    """``readdir`` and ``read_tree`` of operands not stat'ed first: a file
    that is no directory to one is not asked of the other. A link gives way
    to ``readdir``, which follows it.

    Args:
        read_tree (ReadTree | None): the walk's ``read_tree``.
        readdir (WalkCall): the walk's ``readdir``.
        links (LinkView | None): the namespace's symlink facts.
    """
    if read_tree is None:
        return readdir, None
    refused: dict[str, NotADirectoryError] = {}

    async def level(
        path: PathSpec, **options: Any
    ) -> dict[str, FileStat] | None:
        try:
            return await read_tree(path, **options)
        except NotADirectoryError as exc:
            if links is None or links.stat_at(path.virtual) is None:
                refused[path.virtual] = exc
            raise

    async def listing(path: PathSpec, **options: Any) -> list[str]:
        refusal = refused.pop(path.virtual, None)
        if refusal is not None:
            raise refusal
        names: list[str] = await readdir(path, **options)
        return names

    return listing, level


def _listing(program: str) -> CommandFn:
    async def listing(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        flags = parse_program_flags(ctx.flags, ctx.env, program)
        types_only = reads_types_only(flags)
        files = command_files(
            ctx,
            paths,
            metadata_fields=MetadataFields.BASIC
            if types_only
            else MetadataFields.ALL,
        )
        if not paths:
            paths = [
                PathSpec(
                    virtual=ctx.cwd.virtual,
                    directory=ctx.cwd.virtual,
                    resolved=False,
                    vfs_path=ctx.cwd.vfs_path,
                )
            ]
        # ls lists what its words match, so their listings can come with
        # theirs.
        resolved = await files.resolve_glob(
            paths, below=0 if flags.list_dir or flags.recursive else 1
        )
        metadata = stat_needed(flags)
        # -d already stats every operand. Directory filters suggest a
        # listing, where a separate probe per file buys nothing. Keep
        # true stat batches and the fast path for plain file operands.
        prefer_listing = flags.list_dir or (
            not metadata and (flags.all_files or bool(flags.ignore))
        )
        if len(resolved) > 1 and not (
            prefer_listing and files.answers("individual_stat_requests")
        ):
            await files.read_many(resolved, first_lines=0)
        whole = flags.recursive and files.answers("read_tree")
        mounts = mounts_of(ctx)
        local = any(lists_locally(mounts, path) for path in resolved)
        reads = None
        if whole and mounts is not None and not local:
            # An operand the batch above answered is no directory to list,
            # and one it failed is the listing's to report.
            operands: list[PathSpec] = []
            for path in resolved:
                try:
                    if await files.batch_stat(path) is None:
                        operands.append(path)
                except FS_ERRORS as exc:
                    logger.debug("%s is not listed: %s", path.virtual, exc)
            reads = SiblingReads(mounts.concurrent_reads, operands, whole=True)
        elif not local:
            reads = listing_reads(flags, mounts)
        read_tree = files.read_tree if metadata else None
        if (
            read_tree is not None
            and whole
            and not local
            and files.answers("walk_tree")
            and not (flags.all_files and not flags.ignore)
            and types_only
        ):
            read_tree = paged_subtrees(
                read_tree,
                files.walk_tree,
                lambda folder: (
                    not lists_name(flags, folder.rsplit("/", 1)[-1])
                ),
                links_of(ctx),
            )
        listed, levels = _listed_once(read_tree, files.readdir, links_of(ctx))
        readdir, stat = tree_walk(
            levels,
            listed,
            files.stat,
            whole,
            reads=reads,
        )
        try:
            output, io = await ls_generic(
                resolved,
                ctx,
                readdir,
                stat,
                flags=flags,
                program=program,
                batch_stat=partial(_file_row, files, mounts),
            )
        except BaseException:
            if reads is not None:
                await reads.aclose()
            raise
        if reads is None:
            return output, io
        if isinstance(output, bytes):
            await reads.aclose()
            return output, io
        return OutputStream(output, reads.aclose), io

    return listing


BUILDER: GenericCommand = GenericCommand("ls", _listing("ls"), facts=facts)
DIR_BUILDER = GenericCommand(
    "dir", _listing("dir"), facts=partial(facts, program="dir")
)
VDIR_BUILDER = GenericCommand(
    "vdir", _listing("vdir"), facts=partial(facts, program="vdir")
)
