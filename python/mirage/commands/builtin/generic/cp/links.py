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

from mirage.commands.builtin.generic.cp.messages import (
    same_file_error,
    transfer_line,
)
from mirage.commands.builtin.generic.cp.types import TransferLinks
from mirage.commands.builtin.utils.links import name_location
from mirage.errors.constants import FS_ERRORS
from mirage.errors.types import DotWalkLoop
from mirage.runtime.types import DispatchFn
from mirage.types import FileStat, NativeMove, PathSpec

logger = logging.getLogger(__name__)


async def entry_at(dispatch: DispatchFn, spec: PathSpec) -> FileStat | None:
    """What stands at a path, asked through the dispatcher; None where nothing
    does, which is where a new link goes.

    Args:
        dispatch (DispatchFn): the dispatcher.
        spec (PathSpec): the path.
    """
    try:
        there, _ = await dispatch("stat", spec)
    except (FileNotFoundError, NotADirectoryError, DotWalkLoop):
        return None
    return there if isinstance(there, FileStat) else None


async def link_stat(copies: TransferLinks, path: PathSpec) -> FileStat:
    """Stat an entry itself for overwrite and backup decisions.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        path (PathSpec): Entry being transferred or replaced.
    """
    return copies.links.stat_at(path.virtual) or await copies.relay_stat(path)


async def rename_link(
    copies: TransferLinks, src: PathSpec, target: PathSpec
) -> None:
    """Rename through the namespace, including its admission checks.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        src (PathSpec): Entry being renamed.
        target (PathSpec): Destination entry.
    """
    await copies.dispatch("rename", src, dst=target)


def link_name(copies: TransferLinks, target: PathSpec) -> PathSpec | None:
    """The destination as the link standing at its name, None where none
    does.

    The router follows a destination to what its link leads to, which is
    what a plain copy writes, through the link. GNU's backup renames the
    destination itself, a link included, and the copy then lands at the
    name, so a backup is made of this and the copy goes here: through
    the mount's own copy, which keeps the source's mode, or through the
    dispatcher where the name sits on another mount (``owns``).

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        target (PathSpec): the destination, as the router left it.
    """
    where = name_location(copies.links, target, copies.cwd)
    if where is None or copies.links.stat_at(where) is None:
        return None
    if where == target.virtual:
        return target
    return PathSpec(
        virtual=where,
        directory=where[: where.rfind("/") + 1] or "/",
        vfs_path=where.strip("/"),
        raw_path=target.raw_path,
    )


def link_mover(
    copies: TransferLinks | None, path: PathSpec
) -> NativeMove | None:
    """What backs up a link standing at a tree entry's destination: a
    rename of the link itself, as GNU's backup moves the name aside
    (coreutils 9.7); None where no link stands there.

    Args:
        copies (TransferLinks | None): Namespace facts and transfer calls.
        path (PathSpec): the entry's destination, as the walk spells it.
    """
    if copies is None or copies.links.stat_at(path.virtual) is None:
        return None
    return NativeMove(rename=partial(rename_link, copies))


async def link_in_the_way(
    copies: TransferLinks | None,
    entry: PathSpec,
    entry_dst: PathSpec,
    meets_name: bool,
    lines: list[str] | None,
) -> str | None:
    """GNU's refusal of a tree entry whose destination holds a link the
    copy would write through: one leading back to the entry is the same
    file, and one leading nowhere is not written through, ``-v`` naming
    the copy first; None where the copy goes ahead (coreutils 9.7).

    A copy that meets the name rather than writing through it, a ``-l``
    link, a backup or ``--remove-destination``, deals with the link
    itself and is never refused here.

    Args:
        copies (TransferLinks | None): Namespace facts and transfer calls.
        entry (PathSpec): the file being copied.
        entry_dst (PathSpec): its destination, as the walk spells it.
        meets_name (bool): whether the copy deals with the name itself.
        lines (list[str] | None): verbose output.
    """
    if (
        meets_name
        or copies is None
        or copies.links.stat_at(entry_dst.virtual) is None
    ):
        return None
    if copies.links.resolve(entry_dst.virtual) == copies.links.resolve(
        entry.virtual
    ):
        return same_file_error("cp", entry, entry_dst)
    try:
        led = await copies.links.target_stat(entry_dst.virtual)
    except FS_ERRORS as exc:
        # A target it may not stat leads somewhere: the copy's own gates
        # meet the refusal and name it.
        logger.debug("cp: link at %s not followed: %s", entry_dst.virtual, exc)
        return None
    if led is not None:
        return None
    if lines is not None:
        lines.append(transfer_line(entry, entry_dst, None))
    return f"cp: not writing through dangling symlink '{entry_dst.raw_path}'"


async def unlinked(dispatch: DispatchFn, path: PathSpec) -> None:
    """Unlink one path through the dispatcher, a link itself.

    Args:
        dispatch (DispatchFn): the dispatcher.
        path (PathSpec): the path.
    """
    await dispatch("unlink", path)


async def renamed(dispatch: DispatchFn, src: PathSpec, dst: PathSpec) -> None:
    """Rename one path through the dispatcher, a link itself.

    Args:
        dispatch (DispatchFn): the dispatcher.
        src (PathSpec): the path renamed.
        dst (PathSpec): its new name.
    """
    await dispatch("rename", src, dst=dst)
