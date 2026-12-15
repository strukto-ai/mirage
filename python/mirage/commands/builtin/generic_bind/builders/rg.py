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
from mirage.commands.builtin.generic.rg import facts, rg_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.generic_bind.search import search_inputs
from mirage.commands.config import Context
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def rg(
    accessor: Accessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    if paths:
        paths = await files.resolve_glob(paths)
    search = await search_inputs(files, "rg", paths, texts, ctx)
    readdir, stat = search.walk(False)
    return await rg_generic(
        paths,
        texts,
        ctx,
        readdir=readdir,
        stat=stat,
        read=search.read,
        stdin=ctx.stdin,
        unbounded=search.walk(files.answers("read_tree")),
        refused_operands=search.refused_operands,
    )


BUILDER = GenericCommand("rg", rg, read=True, cuts_input=True, facts=facts)
