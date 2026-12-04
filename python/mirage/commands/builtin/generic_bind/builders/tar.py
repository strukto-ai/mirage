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
from mirage.commands.builtin.generic.crossmount.utils import (
    transfer_primitives,
)
from mirage.commands.builtin.generic.tar import (
    facts,
    matched,
    parse_flags,
    tar_generic,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.archive_io import (
    is_dir_of,
    relay_is_dir_of,
    walk_of,
)
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import dispatch_of
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.commands.config import Context
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec, SetAttrFields


async def tar(
    accessor: Accessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    if isinstance(parsed, IOResult):
        return None, parsed
    files = command_files(ctx, paths)
    # A word at a time, so a glob's matches stay with the word typed.
    resolved: list[PathSpec] = []
    counts: list[int] = []
    for path in paths:
        found = await files.resolve_glob([path])
        resolved.extend(found)
        counts.append(len(found))
    parsed = matched(parsed, counts)
    dispatch = dispatch_of(ctx)
    walk = walk_of(files, dispatch, "tar")

    async def set_attrs(path: PathSpec, fields: SetAttrFields) -> None:
        await files.set_attrs(path, fields)

    if dispatch is not None and not parsed.sources:
        # -t reads and -x writes wherever cwd or -C says, which needs
        # not be this mount, so both run on dispatch-relayed calls and
        # each path routes to the mount that owns it. Only -c, -r and -u
        # stay on this mount's own walk: their planner walks this mount's
        # tree.
        prim = transfer_primitives(dispatch)
        return await tar_generic(
            parsed,
            resolved,
            list(texts),
            ctx,
            prim["read_stream"],
            prim["stat"],
            walk,
            relay_is_dir_of(dispatch),
            relay=True,
            set_attrs=set_attrs,
        )
    return await tar_generic(
        parsed,
        resolved,
        list(texts),
        ctx,
        normalized_read(files.read),
        files.stat,
        walk,
        is_dir_of(files),
        set_attrs=set_attrs,
    )


BUILDER = GenericCommand("tar", tar, write=True, facts=facts)
