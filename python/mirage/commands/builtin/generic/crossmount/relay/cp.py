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

from collections.abc import Awaitable, Callable, Iterable
from dataclasses import replace
from functools import partial
from typing import Any

from mirage.commands.builtin.generic.cp.cp import cp_generic as generic_cp
from mirage.commands.builtin.generic.cp.flags import parse_flags
from mirage.commands.builtin.generic.cp.types import TransferLinks
from mirage.commands.builtin.generic.crossmount.types import CrossResult
from mirage.commands.builtin.generic.crossmount.utils import (
    flat_scopes,
    parent_followed,
    stat_op,
    transfer_primitives,
)
from mirage.commands.builtin.utils.links import (
    link_location,
    link_view,
    mount_view,
    typed_link,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.types import FileStat, PathSpec
from mirage.view.types import LinkSubtree, MountView
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.files import Files, reader_of
from mirage.workspace.planner.types import ReadTree
from mirage.workspace.planner.walk import dispatched_read_tree, subtree_walk


def _device_of(
    reader: NamespaceReader, mounts: MountView, virtual: str
) -> str:
    """The mount a name sits on, as link(2) finds it: the links above the
    name followed, the name itself kept.

    Args:
        reader (NamespaceReader): the links as the session sees them.
        mounts (MountView): the mount boundaries.
        virtual (str): absolute virtual path.
    """
    return mounts.root_of(parent_followed(reader, virtual))


def _duplicates(
    reader: NamespaceReader, mounts: MountView, src: PathSpec, target: PathSpec
) -> bool:
    """Whether a source is copied without a read: it and its target sit on
    one mount once the links above both are followed, and that mount's
    store copies.

    Args:
        reader (NamespaceReader): the links as the session sees them.
        mounts (MountView): the mount boundaries.
        src (PathSpec): the source.
        target (PathSpec): where its copy goes.
    """
    here = parent_followed(reader, src.virtual)
    there = parent_followed(reader, target.virtual)
    return (
        mounts.root_of(here) == mounts.root_of(there)
        and mounts.answers is not None
        and mounts.answers(here, "copy")
    )


async def _own_filesystem(
    readdir: Callable[..., Awaitable[list[str]]],
    mounts: MountView,
    starts: set[str],
    path: PathSpec,
    **kwargs: Any,
) -> list[str]:
    """List a directory for ``cp -x``: a mount root below the operands
    is empty, so the copy makes the mount point and reads nothing on the
    other filesystem, as GNU's --one-file-system does.

    Args:
        readdir (Callable): the relayed readdir.
        mounts (MountView): the mount boundaries.
        starts (set[str]): the operands, whose own mounts are copied.
        path (PathSpec): the directory to list.
        **kwargs: forwarded untouched.
    """
    if path.virtual not in starts and mounts.is_root(path.virtual):
        return []
    return await readdir(path, **kwargs)


async def _own_tree(
    read_tree: ReadTree,
    mounts: MountView,
    starts: set[str],
    path: PathSpec,
    **kwargs: Any,
) -> dict[str, FileStat] | None:
    """A subtree read as ``cp -x`` uses it: none of a mount root that is no
    operand, which ``_own_filesystem`` lists as empty.

    Args:
        read_tree (ReadTree): the subtree read.
        mounts (MountView): the mount boundaries.
        starts (set[str]): the operands, whose own mounts are copied.
        path (PathSpec): the directory being read.
        **kwargs (Any): the read's options.
    """
    if path.virtual not in starts and mounts.is_root(path.virtual):
        return None
    return await read_tree(path, **kwargs)


def _own_links(
    subtree: LinkSubtree,
    mounts: MountView,
    starts: set[str],
    directory: str,
) -> list[tuple[str, FileStat]]:
    """The links below a directory that ``cp -x`` reaches: none under a
    mount root its listing leaves empty, at or below the directory.

    Args:
        subtree (LinkSubtree): the namespace's link walk.
        mounts (MountView): the mount boundaries.
        starts (set[str]): the operands, whose own mounts are copied.
        directory (str): the copied directory.
    """
    below = directory.rstrip("/") + "/"
    rows = []
    for virtual, stat in subtree(directory):
        root = mounts.root_of(virtual).rstrip("/") or "/"
        if root in starts or not f"{root}/".startswith(below):
            rows.append((virtual, stat))
    return rows


async def run_cp(
    scopes: list[PathSpec],
    flag_kwargs: dict[str, FlagValue],
    dispatch: DispatchFn,
    storage_key: Callable[[PathSpec], str] | None = None,
    vfs: Files | None = None,
    cwd: str = "/",
    stdin: ByteSource | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
) -> CrossResult:
    """Copy operands that span mounts via the shared generic cp.

    Pure wiring: the generic runs in its primitive mode (no native copy),
    reading from the source mount and writing to the destination mount
    through dispatch-relayed primitives.

    Args:
        scopes (list[PathSpec]): Path operands in command-line order.
        flag_kwargs (dict): Flags parsed against the shared cp spec.
        dispatch (DispatchFn): Workspace operation dispatcher.
        storage_key (Callable | None): Maps an operand to its storage
            identity so two prefixes over one store compare equal.
        vfs (Files | None): The namespace's links, which a copy
            that does not follow them recreates by name.
        cwd (str): The working directory a typed link source resolves
            against.
        stdin (ByteSource | None): where ``-i`` reads its answers.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files the command is about to read, in order.
    """
    mounts = mount_view(vfs)
    fl = FlagView(flag_kwargs, spec=SPECS["cp"])
    stat = stat_op(dispatch)
    strategy = transfer_primitives(dispatch)
    links = link_view(vfs)
    read_tree: ReadTree = dispatched_read_tree(
        dispatch,
        mounts,
        None if links is None else partial(link_location, links),
        crossing=True,
    )
    if fl.as_bool("one_file_system") and vfs is not None and mounts:
        starts = {s.virtual for s in scopes}
        read_tree = partial(_own_tree, read_tree, mounts, starts)
        strategy = replace(
            strategy,
            readdir=partial(_own_filesystem, strategy.readdir, mounts, starts),
        )
        if links is not None:
            links = replace(
                links,
                subtree=partial(_own_links, links.subtree, mounts, starts),
            )
    return await generic_cp(
        flat_scopes(scopes),
        stat=stat,
        strategy=strategy,
        flags=parse_flags(fl),
        backend_key=storage_key,
        link_at=(
            partial(typed_link, links, cwd=cwd) if links is not None else None
        ),
        copies=(
            TransferLinks(
                links=links,
                dispatch=dispatch,
                cwd=cwd,
                relay=strategy,
                relay_stat=stat,
            )
            if links is not None
            else None
        ),
        stdin=stdin,
        dispatch=dispatch,
        cwd=cwd,
        device_of=(
            partial(_device_of, reader_of(vfs), mounts)
            if vfs is not None and mounts is not None
            else None
        ),
        duplicates=(
            partial(_duplicates, reader_of(vfs), mounts)
            if vfs is not None and mounts is not None
            else None
        ),
        reads=reads,
        concurrent_reads=mounts.concurrent_reads if mounts else None,
        root_of=mounts.root_of if mounts else None,
        answers=mounts.answers if mounts else None,
        walker=lambda: subtree_walk(read_tree, strategy.readdir, stat, mounts),
    )
