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

import errno
from collections.abc import Awaitable, Callable
from dataclasses import replace
from functools import partial

from mirage.commands.builtin.generic.cp.links import (
    link_name,
    renamed,
    unlinked,
)
from mirage.commands.builtin.generic.cp.messages import (
    relative_link_error,
    transfer_line,
)
from mirage.commands.builtin.generic.cp.operands import source_kind
from mirage.commands.builtin.generic.cp.overwrite import (
    backup_displaces,
    onto_directory,
    overwrite_gate,
    removed_first,
)
from mirage.commands.builtin.generic.cp.tree import make_backup
from mirage.commands.builtin.generic.cp.types import (
    CpFlags,
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.generic.cp.walk import within
from mirage.commands.builtin.utils.copy import is_directory, path_exists
from mirage.commands.builtin.utils.paths import entry_kind, spelled_from
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror, is_aborting, strerror_of
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.runtime.types import DispatchFn
from mirage.types import FileType, NativeMove, PathSpec, ReaddirFn, StatFn


async def symlinked(
    dispatch: DispatchFn,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    flags: CpFlags,
    policy: TransferPolicy,
    copies: TransferLinks | None,
    errors: list[str],
    lines: list[str] | None,
) -> None:
    """``-s``: link a source rather than copy it, the link reading the
    source as typed. The link goes at the destination's own name, a link
    standing there included, once the overwrite gates, a backup and
    ``--remove-destination`` have run; a file still at the name stays,
    with ``File exists``, unless ``-f`` replaces it. ``-v`` names the
    link before it is made, so a refused one is named too, and a
    relative source is refused only into a directory that exists: into
    a missing one the link itself fails (coreutils 9.7).

    Args:
        dispatch (DispatchFn): makes the link.
        stat (StatFn): stats the destination.
        src (PathSpec): the source.
        target (PathSpec): where the link goes.
        flags (CpFlags): the parsed flags.
        policy (TransferPolicy): the overwrite gates and backup.
        copies (TransferLinks | None): finds a link standing at the name.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output.
    """
    refusal = relative_link_error(src, target)
    if refusal is not None and await is_directory(
        stat, PathSpec.from_str_path(target.directory)
    ):
        if lines is not None:
            lines.append(transfer_line(src, target, None))
        errors.append(refusal)
        return
    name = (None if copies is None else link_name(copies, target)) or target
    if not await overwrite_gate(policy, stat, src, name, errors):
        return
    if await is_directory(stat, name):
        errors.append(onto_directory("cp", src, name, flags.backup))
        return
    backup, ok = await make_backup(
        policy,
        NativeMove(rename=partial(renamed, dispatch)),
        stat,
        None,
        name,
        errors,
        copies,
        src,
    )
    if not ok:
        return
    if flags.remove_destination and not await removed_first(
        partial(unlinked, dispatch), stat, name, errors, lines
    ):
        return
    if lines is not None:
        lines.append(transfer_line(src, target, backup))
    try:
        if await path_exists(stat, name):
            if not flags.force:
                raise FileExistsError(
                    errno.EEXIST, "File exists", name.virtual
                )
            await dispatch("unlink", name)
        await dispatch("symlink", name, target=src.raw_path)
    except FS_ERRORS as exc:
        errors.append(
            f"cp: cannot create symbolic link '{target.raw_path}' to "
            f"'{src.raw_path}': {fs_strerror(exc)}"
        )


async def symlinked_tree(
    dispatch: DispatchFn,
    stat: StatFn,
    readdir: ReaddirFn,
    src: PathSpec,
    target: PathSpec,
    flags: CpFlags,
    policy: TransferPolicy,
    copies: TransferLinks | None,
    errors: list[str],
    lines: list[str] | None,
) -> None:
    """``-s -r``: make a source tree's directories and link each file in
    it, each entry spelled under the source as typed, so a relative
    source is refused file by file, as a single file is. A destination
    inside the source is left out of the walk.

    Args:
        dispatch (DispatchFn): makes the directories and links.
        stat (StatFn): stats each entry.
        readdir (ReaddirFn): lists each directory.
        src (PathSpec): the source directory.
        target (PathSpec): where its copy goes.
        flags (CpFlags): the parsed flags.
        policy (TransferPolicy): the overwrite gates and backup.
        copies (TransferLinks | None): finds a link standing at a name.
        errors (list[str]): collects the error lines.
        lines (list[str] | None): verbose output.
    """
    stack = [(src, target)]
    while stack:
        here, there = stack.pop()
        try:
            if not await path_exists(stat, there):
                await dispatch("mkdir", there)
                if lines is not None:
                    lines.append(transfer_line(here, there, None))
            names = sorted(await readdir(here))
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot create directory '{there.raw_path}': "
                f"{fs_strerror(exc)}"
            )
            continue
        for name in reversed(names):
            entry = spelled_from(PathSpec.from_str_path(name), here)
            if within(entry.virtual, target.virtual):
                continue
            leaf = name.rstrip("/").rpartition("/")[2]
            landing = replace(
                PathSpec.from_str_path(there.virtual.rstrip("/") + "/" + leaf),
                raw_path=there.raw_path.rstrip("/") + "/" + leaf,
            )
            try:
                kind, condition = await source_kind(stat, entry)
            except Exception as exc:
                if is_aborting(exc):
                    raise
                errors.append(
                    f"cp: cannot stat '{entry.raw_path}': {strerror_of(exc)}"
                )
                continue
            if condition is not None and condition != FsCondition.ENOENT:
                errors.append(
                    f"cp: cannot stat '{entry.raw_path}': {posix_phrase(condition)}"
                )
                continue
            if kind == FileType.DIRECTORY:
                stack.append((entry, landing))
            else:
                await symlinked(
                    dispatch,
                    stat,
                    entry,
                    landing,
                    flags,
                    policy,
                    copies,
                    errors,
                    lines,
                )


async def hard_link_refused(
    flags: CpFlags,
    device_of: Callable[[str], str] | None,
    stat: StatFn,
    unlink: Callable[[PathSpec], Awaitable[None]] | None,
    free: Callable[[PathSpec], Awaitable[None]] | None,
    errors: list[str],
    lines: list[str] | None,
    src: PathSpec,
    dst: PathSpec,
) -> bool:
    """Refuse a ``-l`` copy that link(2) would refuse; False for one
    that goes ahead.

    A link that would leave its source's mount is EXDEV. GNU's order,
    pinned on coreutils 9.7 over a tmpfs: ``-n`` and ``--update`` have
    skipped already, ``--remove-destination`` removes the name first,
    an occupied name is ``File exists`` unless ``-f``, ``-i`` or ``-b``
    got past it (none of them touches it), and ``-v`` names the copy
    before the refusal.

    On one mount a taken name, a link standing there included, is
    ``File exists``, unless ``-i``, ``-b`` or ``--remove-destination``
    deal with it, or ``-f``, which removes it first, a link itself
    rather than what it leads to (coreutils 9.7). Mirage keeps no hard
    links, so a name an earlier ``-l`` copy made is taken too, where GNU
    finds the source's own inode there and says nothing.

    Args:
        flags (CpFlags): the parsed flags.
        device_of (Callable[[str], str] | None): the mount a path lives
            on; None where one mount holds every path.
        stat (StatFn): stats the destination, a link's own row for a
            link.
        unlink (Callable | None): ``--remove-destination``'s removal.
        free (Callable | None): what removes a taken name under ``-f``.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output.
        src (PathSpec): the file.
        dst (PathSpec): where its link would go.
    """
    if flags.link != "hard":
        return False
    if device_of is None or device_of(src.virtual) == device_of(dst.virtual):
        if (
            unlink is not None
            or flags.interactive
            or backup_displaces(flags.backup)
            or not await path_exists(stat, dst)
        ):
            return False
        if flags.force and free is not None:
            return not await removed_first(free, stat, dst, errors, None)
        if lines is not None:
            lines.append(transfer_line(src, dst, None))
        errors.append(
            f"cp: cannot create hard link '{dst.raw_path}' to "
            f"'{src.raw_path}': {posix_phrase(FsCondition.EEXIST)}"
        )
        return True
    why = FsCondition.EXDEV
    if unlink is not None:
        if not await removed_first(unlink, stat, dst, errors, lines):
            return True
    elif (
        not (
            flags.force or flags.interactive or backup_displaces(flags.backup)
        )
        and (await entry_kind(stat, dst))[0]
    ):
        why = FsCondition.EEXIST
    if lines is not None:
        lines.append(transfer_line(src, dst, None))
    errors.append(
        f"cp: cannot create hard link '{dst.raw_path}' to "
        f"'{src.raw_path}': {posix_phrase(why)}"
    )
    return True
