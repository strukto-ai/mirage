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
from typing import Literal

from mirage.commands.builtin.generic.cp.cp import cp_generic as generic_cp
from mirage.commands.builtin.generic.cp.cp import facts
from mirage.commands.builtin.generic.cp.flags import parse_flags
from mirage.commands.builtin.generic.crossmount.utils import transfer_links_of
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import (
    dispatch_of,
    links_of,
    mount_root,
    mounts_of,
    serves,
    typed_link,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.context import session_umask
from mirage.core.api.base import BackendClient
from mirage.core.generic.find import walk_find
from mirage.core.generic.types import FindArgs, Type
from mirage.errors.fs import enotsup
from mirage.io.types import ByteSource, IOResult
from mirage.types import NativeCopy, PathSpec, PrimitiveCopy
from mirage.view.namespace_view import paths_scoped
from mirage.workspace.planner.walk import subtree_walk, tree_walk


async def cp(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    parsed = parse_flags(FlagView(ctx.flags, spec=SPECS["cp"]))
    # A native copy or find answers for a whole tree in one call, so the
    # dispatcher declines one whose tree the caller's view restricts; cp
    # takes the entry-by-entry walk up front there, which is where GNU's
    # per-entry refusals are worded.
    native = not paths_scoped(paths, mount_root(ctx))
    copy = files.copy if native and files.answers("copy") else None
    write = files.write if files.answers("write") else None

    async def refused_mkdir(path: PathSpec, parents: bool = False) -> None:
        # A directory creation cp may not use here, refused once the
        # dispatcher has judged the path as the create it would be: a
        # read-only mount, a hide or a policy answers first.
        if ctx.vfs is not None:
            await ctx.vfs.dispatch("write", path, admit_only=True)
        raise enotsup("backend", "mkdir", path)

    # Without a file transfer capability, creating directories would
    # leave an uncopyable destination tree. Keep the refusal guarded.
    mkdir = (
        refused_mkdir
        if copy is None and write is None
        else files.mkdir
        if files.answers("mkdir")
        else None
    )
    resolved = await files.resolve_glob(paths)
    # The tree to copy, walked from the mount's read_tree where it
    # answers, so stat classifies entries from the listing instead of
    # re-fetching, matching find.
    walk_readdir, walk_stat = tree_walk(
        files.read_tree, files.readdir, files.stat, files.answers("read_tree")
    )

    async def find(
        src: PathSpec,
        type: Literal["f", "d"],
        unreadable: list[str] | None = None,
    ) -> list[str]:
        refused: list[str] | None = None if unreadable is None else []
        rows = walk_find(
            src,
            readdir=walk_readdir,
            stat=walk_stat,
            args=FindArgs(tree=Type(type)),
            unreadable=refused,
        )
        results = sorted([row async for run in rows for row in run])
        if unreadable is not None and refused is not None:
            unreadable.extend("/" + path.strip("/") for path in refused)
        return ["/" + path.strip("/") for path in results]

    strategy: NativeCopy | PrimitiveCopy
    if copy is None and write is not None:
        # A native copy moves a tree in one backend call and read_tree
        # lists it, neither of which passes an entry through the guard
        # the way a read does; while a path rule scopes cp, or a hide
        # could cover an entry under an operand (a one-call listing
        # names hidden entries and the per-file read then prints them
        # in its refusal), the primitive walk copies entry by entry
        # (the cross-mount relay's own path), which is also where GNU's
        # per-entry refusals are worded.
        strategy = PrimitiveCopy(
            read=files.read,
            write=write,
            mkdir=files.mkdir,
            readdir=files.readdir,
        )
    else:
        strategy = NativeCopy(
            copy=files.copy,
            find=find,
            dir_copy=(
                files.dir_copy
                if native and files.answers("dir_copy")
                else None
            ),
            mkdir=mkdir,
        )
    links = links_of(ctx)
    mounts = mounts_of(ctx)
    cwd = ctx.cwd.virtual
    return await generic_cp(
        resolved,
        strategy=strategy,
        stat=files.stat,
        flags=parsed,
        readdir=files.readdir,
        link_at=(
            partial(typed_link, links, cwd=cwd) if links is not None else None
        ),
        copies=(
            transfer_links_of(
                links,
                ctx.vfs.dispatch,
                cwd,
                partial(serves, mounts, mount_root(ctx)),
            )
            if links is not None and ctx.vfs is not None
            else None
        ),
        stdin=ctx.stdin,
        dispatch=dispatch_of(ctx),
        umask=session_umask(
            ctx.session.access() if ctx.session is not None else None
        ),
        cwd=cwd,
        reads=files.reads_files,
        concurrent_reads=mounts.concurrent_reads if mounts else None,
        root_of=mounts.root_of if mounts else None,
        answers=mounts.answers if mounts else None,
        walker=(
            (
                lambda: subtree_walk(
                    files.read_tree, files.readdir, files.stat, mounts
                )
            )
            if files.answers("read_tree")
            else None
        ),
    )


BUILDER: GenericCommand = GenericCommand("cp", cp, write=True, facts=facts)
