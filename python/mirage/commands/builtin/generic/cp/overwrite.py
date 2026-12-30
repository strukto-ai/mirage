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
from collections.abc import Awaitable, Callable

from mirage.commands.builtin.generic.cp.messages import type_mismatch_error
from mirage.commands.builtin.generic.cp.types import (
    CpFlags,
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.utils.copy import is_directory, path_exists
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import enoent, fs_strerror, is_aborting, strerror_of
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition, NoMountError
from mirage.io.async_line_iterator import AsyncLineIterator
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.types import CopyDeref, FileStat, FileType, PathSpec, StatFn
from mirage.utils.dates import iso_timestamp
from mirage.utils.quote import shell_quote_always
from mirage.view.namespace_view import followed_stat

logger = logging.getLogger(__name__)


def prompter(
    cmd_name: str,
    stdin: ByteSource | None,
    errors: list[str],
    accepted: list[str],
) -> Callable[[PathSpec], Awaitable[bool]]:
    """GNU's ``-i``: ask on stderr before replacing a target and read one
    line of stdin as the answer. Only a line starting with ``y`` or ``Y``
    is yes (rpmatch in the C locale); the end of input is no.

    Args:
        cmd_name (str): ``cp`` or ``mv``.
        stdin (ByteSource | None): the command's standard input.
        errors (list[str]): the stderr record the question joins.
        accepted (list[str]): the targets answered yes, which are no
            failure.
    """
    replies = AsyncLineIterator(stdin) if stdin is not None else None

    async def ask(target: PathSpec) -> bool:
        errors.append(
            f"{cmd_name}: overwrite {shell_quote_always(target.raw_path)}? "
        )
        reply = await replies.readline() if replies is not None else None
        if reply is None or reply[:1] not in (b"y", b"Y"):
            return False
        accepted.append(target.virtual)
        return True

    return ask


def update_gates(mode: str | None) -> bool:
    """Whether an ``--update`` mode can skip or fail an individual entry.

    ``all`` copies unconditionally, so it needs no per-entry decision and
    must not cost a target probe or forfeit a whole-tree ``dir_copy``.

    Args:
        mode (str | None): Update mode from ``update_mode``.
    """
    return mode is not None and mode != "all"


def backup_displaces(control: str | None) -> bool:
    """Whether a backup control actually moves an existing target aside.

    ``none`` is a no-op control, so it needs no per-entry decision.

    Args:
        control (str | None): Canonical control from ``backup_control``.
    """
    return control is not None and control != "none"


async def dest_stat(
    stat: StatFn, copies: TransferLinks | None, path: PathSpec
) -> FileStat:
    """stat(2) of a destination, over a table whose stat is lstat(2).

    cp opens its destination the way open(2) does, through a link at the
    name: a link to a directory is that directory, one to a file is the
    file it writes through, and one that leads nowhere is no destination
    at all (cp then refuses to write through it).

    Args:
        stat (StatFn): the table's stat, a link's own row for a link.
        copies (TransferLinks | None): Namespace facts, None outside a
            workspace, where no link stands anywhere.
        path (PathSpec): the destination.
    """
    links = copies.links if copies is not None else None
    row = await followed_stat(stat, links, path)
    if row.type == FileType.SYMLINK:
        raise enoent(path)
    return row


async def holds_directory(stat: StatFn, path: PathSpec) -> bool:
    """Whether a directory stands where a file is about to be copied.

    A probe the backend refuses answers False, so the create that follows
    reports the refusal in its own words, as it did before the probe.

    Args:
        stat (StatFn): Stats a path; raises when missing.
        path (PathSpec): The file's destination.
    """
    try:
        return await is_directory(stat, path)
    except FS_ERRORS as exc:
        logger.debug(
            "cp: destination probe of %s failed: %s", path.virtual, exc
        )
        return False


def onto_directory(
    cmd_name: str, src: PathSpec, target: PathSpec, backup: str | None
) -> str:
    """GNU's line for a file a directory stands in the way of.

    It is met once the overwrite gates let the file through (``-n`` and
    ``-u`` skip it, ``-i`` asks first). Under a backup cp tries the
    create, which the directory refuses; otherwise it refuses the
    overwrite itself (coreutils 9.7).

    Args:
        cmd_name (str): the command the line names.
        src (PathSpec): the file being copied.
        target (PathSpec): the directory standing there.
        backup (str | None): the canonical backup control.
    """
    if backup_displaces(backup):
        return (
            f"{cmd_name}: cannot create regular file '{target.raw_path}': "
            f"{posix_phrase(FsCondition.EISDIR)}"
        )
    return type_mismatch_error(cmd_name, src, target, False)


async def overwrite_gate(
    policy: TransferPolicy,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    copies: TransferLinks | None = None,
) -> bool:
    """Decide whether an existing target may be replaced.

    ``-n`` and ``--update=none`` skip silently; ``--update=none-fail``
    records GNU's ``not replacing`` error; ``--update=older`` replaces
    only when the source is strictly newer. A source or target with no
    usable mtime always replaces (freshness cannot be proven). ``-i``
    asks last, once the target survived the update checks.

    A copy that writes through a link at the target's name compares
    the source with what the link leads to; one whose backup moves the
    link aside compares with the link itself (GNU cp 9.7).

    Args:
        policy (TransferPolicy): Overwrite policy for this command.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): Source entry.
        target (PathSpec): Destination entry.
        errors (list[str]): Collected stderr lines, appended in place.
        copies (TransferLinks | None): Namespace facts for a copy that
            writes through a link at the target's name; None for one
            that renames onto it or copies a link as a link.

    Returns:
        bool: True when the transfer should proceed.
    """
    if (
        not policy.no_clobber
        and not update_gates(policy.update)
        and policy.ask is None
    ):
        # No gating flag: skip the target probe entirely so API-backed
        # mounts pay no extra stat per entry.
        return True

    def after_stat_error(path: PathSpec, exc: Exception) -> bool:
        if is_aborting(exc):
            raise exc
        if isinstance(
            exc, (FileNotFoundError, NotADirectoryError, NoMountError)
        ):
            return True
        errors.append(
            f"{policy.cmd_name}: cannot stat '{path.raw_path}': {strerror_of(exc)}"
        )
        return False

    try:
        target_info = await stat(target)
    except Exception as exc:
        return after_stat_error(target, exc)
    if policy.no_clobber or policy.update == "none":
        return False
    if policy.update == "none-fail":
        errors.append(f"{policy.cmd_name}: not replacing '{target.raw_path}'")
        return False
    if policy.update == "older":
        try:
            src_info = await stat(src)
        except Exception as exc:
            return after_stat_error(src, exc)
        if copies is not None and policy.backup is None:
            try:
                target_info = await dest_stat(stat, copies, target)
            except Exception as exc:
                return after_stat_error(target, exc)
        src_ts = iso_timestamp(src_info.modified)
        target_ts = iso_timestamp(target_info.modified)
        if (
            src_ts is not None
            and target_ts is not None
            and src_ts <= target_ts
        ):
            return False
    if policy.ask is not None:
        return await policy.ask(target)
    return True


def repeated_source(
    earlier: PathSpec | None,
    src: PathSpec,
    target: PathSpec,
    src_is_dir: bool,
    flags: CpFlags,
    key_of: Callable[[PathSpec], str],
) -> tuple[str, bool] | None:
    """GNU's verdict on a source this cp already began to copy.

    Copied again to the same place, it is a warning and is skipped. A
    directory meeting a second place would be a hard link to a
    directory, which cp refuses unless -L or -H followed it there; a
    file is copied again (coreutils 9.7). A file under a backup that
    moves the first copy aside goes on to the just-created rule.

    Args:
        earlier (PathSpec | None): where its first copy went, None if
            it has none.
        src (PathSpec): the source operand.
        target (PathSpec): where it would land this time.
        src_is_dir (bool): whether the source is a directory.
        flags (CpFlags): parsed cp flags.
        key_of (Callable[[PathSpec], str]): the backend key of a path.

    Returns:
        tuple[str, bool] | None: the stderr line and whether it is only
        a warning, or None to copy it.
    """
    if earlier is None:
        return None
    if key_of(earlier) == key_of(target):
        if not src_is_dir and backup_displaces(flags.backup):
            return None
        noun = "directory" if src_is_dir else "file"
        return (
            f"cp: warning: source {noun} '{src.raw_path}' "
            "specified more than once",
            True,
        )
    if src_is_dir and flags.dereference is CopyDeref.NEVER:
        return (
            f"cp: will not create hard link '{target.raw_path}' "
            f"to directory '{earlier.raw_path}'",
            False,
        )
    return None


async def forced(
    dispatch: DispatchFn, lines: list[str] | None, path: PathSpec
) -> None:
    """Remove, under ``-f``, a file the copy may not open, which ``-v``
    names as cp does.

    Args:
        dispatch (DispatchFn): the dispatcher.
        lines (list[str] | None): verbose output; None keeps it silent.
        path (PathSpec): the file.
    """
    await dispatch("unlink", path)
    if lines is not None:
        lines.append(f"removed '{path.raw_path}'")


async def removed_first(
    unlink: Callable[[PathSpec], Awaitable[None]],
    stat: StatFn,
    dst: PathSpec,
    errors: list[str],
    lines: list[str] | None,
) -> bool:
    """``--remove-destination``: remove a file at the destination before
    the copy, a link standing there itself rather than what it leads to;
    False when it could not be removed.

    Args:
        unlink (Callable[[PathSpec], Awaitable[None]]): removes a path.
        stat (StatFn): stats the destination.
        dst (PathSpec): the destination.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output, which names the removal.
    """
    if not await path_exists(stat, dst):
        return True
    try:
        await unlink(dst)
    except FS_ERRORS as exc:
        errors.append(
            f"cp: cannot remove '{dst.raw_path}': {fs_strerror(exc)}"
        )
        return False
    if lines is not None:
        lines.append(f"removed '{dst.raw_path}'")
    return True
