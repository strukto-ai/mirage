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


from functools import partial

from mirage.accessor.base import Accessor
from mirage.commands.builtin.generic.ls import (
    facts,
    ls_generic,
    parse_program_flags,
    stat_needed,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.tree import tree_walk
from mirage.commands.config import CommandFn, Context
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


def _listing(program: str) -> CommandFn:
    async def listing(
        accessor: Accessor,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        flags = parse_program_flags(ctx.flags, ctx.env, program)
        files = command_files(ctx, paths)
        if not paths:
            paths = [
                PathSpec(
                    virtual=ctx.cwd.virtual,
                    directory=ctx.cwd.virtual,
                    resolved=False,
                    vfs_path=ctx.cwd.vfs_path,
                )
            ]
        resolved = await files.resolve_glob(paths)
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
        readdir, stat = tree_walk(
            files.read_tree if metadata else None,
            files.readdir,
            files.stat,
            flags.recursive and files.answers("read_tree"),
        )
        return await ls_generic(
            resolved,
            list(texts),
            ctx,
            readdir,
            stat,
            flags.keyword_args(),
            program,
            files.batch_stat,
        )

    return listing


BUILDER = GenericCommand("ls", _listing("ls"), facts=facts)
DIR_BUILDER = GenericCommand(
    "dir", _listing("dir"), facts=partial(facts, program="dir")
)
VDIR_BUILDER = GenericCommand(
    "vdir", _listing("vdir"), facts=partial(facts, program="vdir")
)
