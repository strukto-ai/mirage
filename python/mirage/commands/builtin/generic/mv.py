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
import logging
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, replace
from functools import partial

from mirage.commands.builtin.constants import STAT_REFUSALS
from mirage.commands.builtin.generic.cp.attributes import Keeper
from mirage.commands.builtin.generic.cp.flags import (
    backup_raw,
    suffix_flag,
    target_flags,
    update_mode,
)
from mirage.commands.builtin.generic.cp.links import (
    link_stat,
    rename_link,
    renamed,
)
from mirage.commands.builtin.generic.cp.messages import (
    just_created_error,
    overwrite_type_error,
    same_file_error,
    stderr_of,
    transfer_line,
    type_mismatch_error,
)
from mirage.commands.builtin.generic.cp.operands import (
    dest_kind,
    slash_refuses_file,
    source_kind,
    split_operands,
    target_dir_error,
)
from mirage.commands.builtin.generic.cp.overwrite import (
    backup_displaces,
    dest_stat,
    overwrite_gate,
    prompter,
    update_gates,
)
from mirage.commands.builtin.generic.cp.tree import copy_entries, make_backup
from mirage.commands.builtin.generic.cp.types import (
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.generic.cp.walk import files_of, walk, within
from mirage.commands.builtin.utils.backup import backup_control, sibling_path
from mirage.commands.builtin.utils.constants import DEFAULT_BACKUP_SUFFIX
from mirage.commands.builtin.utils.copy import (
    backend_key_default,
    copy_targets,
    path_exists,
    typed_name,
)
from mirage.commands.builtin.utils.paths import followed_target
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.usage import usage_hint
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import inner_suffix, strerror_of, with_inner
from mirage.errors.posix import posix_phrase
from mirage.errors.types import (
    FsCondition,
    InvalidNameError,
    MoveError,
    StaleWriteError,
)
from mirage.io.types import ByteSource, IOResult
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import (
    FileType,
    Follow,
    LineFacts,
    MoveStrategy,
    NativeMove,
    PathSpec,
    PrimitiveMove,
    ReaddirFn,
    StatFn,
)
from mirage.utils.key_prefix import under_path
from mirage.utils.path import dotted_spelling, parent
from mirage.utils.stat_view import is_fifo
from mirage.view.types import MountIsRoot

logger = logging.getLogger(__name__)

# Bound on the --exchange staging-name probe.
_HOLDING_ATTEMPTS = 100

# What a move across mounts carries over from each source, as a rename
# keeps it: GNU mv copies and keeps the mode, owner and times.
MOVE_KEEPS = frozenset({"mode", "ownership", "timestamps"})


@dataclass(frozen=True, slots=True)
class MvFlags:
    no_clobber: bool = False
    interactive: bool = False
    verbose: bool = False
    update: str | None = None
    backup: str | None = None
    suffix: str = DEFAULT_BACKUP_SUFFIX
    target_dir: PathSpec | None = None
    no_target_dir: bool = False
    exchange: bool = False
    no_copy: bool = False
    strip_trailing_slashes: bool = False


def parse_flags(fl: FlagView) -> MvFlags:
    """Parse the mv flag bag once into a frozen struct.

    The last of ``-f``, ``-i`` and ``-n`` decides: ``-i`` asks before
    each overwrite, ``-n`` skips, ``-f`` replaces.

    Args:
        fl (FlagView): Flag view constructed with the mv spec.
    """
    update = update_mode("mv", fl)
    suffix = suffix_flag(fl)
    control = backup_control("mv", backup_raw(fl), suffix)
    answer = fl.typed_order("force", "interactive", "no_clobber")
    no_clobber = bool(answer) and answer[-1] == "no_clobber"
    exchange = fl.as_bool("exchange")
    if (
        control is not None
        and control != "none"
        and (exchange or no_clobber or update == "none-fail")
    ):
        raise UsageError(
            "mv: cannot combine --backup with --exchange, -n, or "
            f"--update=none-fail\n{usage_hint('mv')}",
            1,
        )
    target_dir, no_target = target_flags("mv", fl)
    return MvFlags(
        no_clobber=no_clobber,
        interactive=bool(answer) and answer[-1] == "interactive",
        verbose=fl.as_bool("verbose"),
        update=update,
        backup=control,
        suffix=suffix if suffix is not None else DEFAULT_BACKUP_SUFFIX,
        target_dir=target_dir,
        no_target_dir=no_target,
        exchange=exchange,
        no_copy=fl.as_bool("no_copy"),
        strip_trailing_slashes=fl.as_bool("strip_trailing_slashes"),
    )


async def _entry_gone(
    strategy: PrimitiveMove, stat: StatFn, entry: PathSpec, is_dir: bool
) -> bool:
    """Confirm a failed removal actually left something behind.

    On dirless object stores a directory vanishes with its last child, so
    a failed ``rmdir`` of a path that no longer exists (or that no longer
    lists any children — an existing empty directory is impossible there)
    is a completed removal, not an error. The listing check covers index
    backends whose per-entry stat can lag a just-unlinked child within a
    command.

    Args:
        strategy (PrimitiveMove): Transfer primitives for both mounts.
        stat (StatFn): Stats a path; raises when missing.
        entry (PathSpec): The path whose removal failed.
        is_dir (bool): Whether the entry is a directory.

    Returns:
        bool: True when nothing of the source remains at ``entry``.
    """
    if not await path_exists(stat, entry):
        return True
    if not is_dir:
        return False
    try:
        children = await strategy.readdir(entry)
    except FS_ERRORS:
        return True
    return not children


async def _target_is_fifo(stat: StatFn, target: PathSpec) -> bool:
    """Whether a move's existing target is a pipe (a process
    substitution's descriptor).

    Args:
        stat (StatFn): Stats a path; raises when missing.
        target (PathSpec): the move's target.
    """
    try:
        info = await stat(target)
    except FS_ERRORS as exc:
        logger.debug("mv: target %s gave no stat: %s", target.virtual, exc)
        return False
    return is_fifo(info)


def _replace_error(
    src: PathSpec, target: PathSpec, reason: str, across: bool
) -> str:
    """GNU's line for a target mv cannot replace.

    On one filesystem the rename refuses the overwrite itself. Across
    filesystems GNU removes the target before it copies, so the failed
    removal is what it reports (coreutils 9.7).

    Args:
        src (PathSpec): the source being moved.
        target (PathSpec): the target standing in the way.
        reason (str): the error's text, as ``strerror_of`` gives it.
        across (bool): whether the move crosses mounts.
    """
    if across:
        return (
            f"mv: inter-device move failed: '{src.raw_path}' to "
            f"'{target.raw_path}'; unable to remove target: {reason}"
        )
    return f"mv: cannot overwrite '{target.raw_path}': {reason}"


def _into_itself(src: PathSpec, target: PathSpec) -> str:
    """The line for a rename refused with EINVAL, which mv takes for a
    directory moved below itself.

    Args:
        src (PathSpec): the source being moved.
        target (PathSpec): where it was to land.
    """
    return (
        f"mv: cannot move '{src.raw_path}' to a "
        f"subdirectory of itself, '{target.raw_path}'"
    )


def _move_error(src: PathSpec, target: PathSpec, reason: str) -> str:
    """GNU's line for a source mv could not move onto its target.

    Args:
        src (PathSpec): the source being moved.
        target (PathSpec): where it was to land.
        reason (str): the error's text, as ``strerror_of`` gives it.
    """
    return f"mv: cannot move '{src.raw_path}' to '{target.raw_path}': {reason}"


async def _remove_entry(
    strategy: PrimitiveMove, stat: StatFn, entry: PathSpec, is_dir: bool
) -> str | None:
    """Remove one copied entry; why it stayed, None once it is gone.

    Args:
        strategy (PrimitiveMove): Transfer primitives for both mounts.
        stat (StatFn): Stats a path; raises when missing.
        entry (PathSpec): The entry to remove.
        is_dir (bool): Whether the entry is a directory.
    """
    try:
        await (strategy.rmdir if is_dir else strategy.unlink)(entry)
    except FS_ERRORS as exc:
        if not await _entry_gone(strategy, stat, entry, is_dir):
            return strerror_of(exc)
    return None


async def _remove_entries(
    strategy: PrimitiveMove,
    stat: StatFn,
    entries: list[tuple[PathSpec, FileType]],
    errors: list[str],
    lines: list[str] | None = None,
    mount_root: MountIsRoot | None = None,
) -> bool:
    """Remove copied source entries children first, GNU rm style.

    A failed removal is reported per entry (``mv: cannot remove ...``) and
    the remaining entries are still attempted; directories with a failed
    descendant are skipped silently like GNU, which never reports the
    not-empty ancestors of a file it could not remove. A failure is
    confirmed via ``_entry_gone`` first, so a source that already vanished
    (dirless object stores) is a completed removal, not an error.

    Args:
        strategy (PrimitiveMove): Transfer primitives for both mounts.
        stat (StatFn): Stats a path; raises when missing.
        entries (list[tuple[PathSpec, FileType]]): ``walk`` output,
            parents first; removal runs it in reverse.
        errors (list[str]): Collected stderr lines, appended in place.
        lines (list[str] | None): Verbose sink for GNU's ``removed``
            lines; None keeps the removal silent.
        mount_root (MountIsRoot | None): Whether a path is a mount root,
            which is busy: its files go, the root stays (coreutils 9.7).

    Returns:
        bool: Whether the source is fully gone.
    """
    failed: list[str] = []
    for entry, kind in reversed(entries):
        is_dir = kind == FileType.DIRECTORY
        base = entry.virtual.rstrip("/")
        if is_dir and any(f.startswith(base + "/") for f in failed):
            failed.append(base)
            continue
        reason = (
            posix_phrase(FsCondition.EBUSY)
            if is_dir and mount_root is not None and mount_root(entry.virtual)
            else await _remove_entry(strategy, stat, entry, is_dir)
        )
        if reason is not None:
            errors.append(f"mv: cannot remove '{entry.raw_path}': {reason}")
            failed.append(base)
            continue
        if lines is not None:
            noun = "directory " if is_dir else ""
            lines.append(f"removed {noun}'{entry.raw_path}'")
    return not failed


async def _holding_path(stat: StatFn, target: PathSpec) -> PathSpec | None:
    """An unused sibling of ``target`` to stage a swap through.

    The name is probed instead of assumed: renames overwrite on most
    backends, so a fixed ``.~xchg~`` would silently destroy a real file
    of that name. None means no free slot was found.

    Args:
        stat (StatFn): Stats a path; raises when missing.
        target (PathSpec): Second operand of the swap.
    """
    for attempt in range(_HOLDING_ATTEMPTS):
        tag = ".~xchg~" if attempt == 0 else f".~xchg{attempt}~"
        candidate = sibling_path(target, tag)
        if not await path_exists(stat, candidate):
            return candidate
    return None


async def _undo_exchange(
    strategy: NativeMove,
    src: PathSpec,
    target: PathSpec,
    holding: PathSpec,
    staged: bool,
    swapped: bool,
) -> bool:
    """Put a partially completed swap back the way it was.

    Args:
        strategy (NativeMove): Native rename capability.
        src (PathSpec): First operand of the swap.
        target (PathSpec): Second operand of the swap.
        holding (PathSpec): Staging path the source was parked at.
        staged (bool): Whether ``src`` reached ``holding``.
        swapped (bool): Whether ``target`` reached ``src``.

    Returns:
        bool: True when the operands are back in their original places.
    """
    if not staged:
        return True
    try:
        if swapped:
            await strategy.rename(src, target)
        await strategy.rename(holding, src)
    except FS_ERRORS as exc:
        logger.debug(
            "mv --exchange rollback failed for %s: %s", src.virtual, exc
        )
        return False
    return True


async def _exchange_pair(
    strategy: MoveStrategy,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    lines: list[str] | None,
) -> None:
    """Swap two entries through a staging name (``--exchange``).

    Both sides must exist. Deliberate divergence: GNU issues one atomic
    ``renameat2(RENAME_EXCHANGE)``, which no backend exposes, so the swap
    is staged through an unused sibling of the target and is *not* atomic.
    The staging name is probed for a free slot so an existing ``.~xchg~``
    is never clobbered, and a failure part-way rolls the operands back.
    A rule or a hide that covers both operands and not the staging name
    refuses the swap, as their files would stand uncovered there.
    Where GNU's renameat2 probe degrades a missing side to ``Unknown
    error -1``, the honest errno text is reported instead. A cross-mount
    exchange fails like GNU on a cross-device rename.

    Args:
        strategy (MoveStrategy): Complete native or primitive move
            capability.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): First operand of the swap.
        target (PathSpec): Second operand of the swap.
        errors (list[str]): Collected stderr lines, appended in place.
        lines (list[str] | None): Verbose sink; None keeps the swap silent.
    """
    refused = f"mv: cannot exchange '{src.raw_path}' and '{target.raw_path}'"
    if isinstance(strategy, PrimitiveMove):
        errors.append(f"{refused}: {posix_phrase(FsCondition.EXDEV)}")
        return
    if typed_name(src) in (".", ".."):
        errors.append(f"{refused}: {posix_phrase(FsCondition.EBUSY)}")
        return
    if not await path_exists(stat, src) or not await path_exists(stat, target):
        errors.append(f"{refused}: {posix_phrase(FsCondition.ENOENT)}")
        return
    if within(src.virtual, target.virtual) or within(
        target.virtual, src.virtual
    ):
        errors.append(_into_itself(src, target))
        return
    holding = await _holding_path(stat, target)
    if holding is None:
        errors.append(f"{refused}: {posix_phrase(FsCondition.EEXIST)}")
        return
    staged = False
    swapped = False
    try:
        await strategy.rename(src, holding)
        staged = True
        await strategy.rename(target, src)
        swapped = True
        await strategy.rename(holding, target)
    except FS_ERRORS as exc:
        restored = await _undo_exchange(
            strategy, src, target, holding, staged, swapped
        )
        errors.append(f"{refused}: {strerror_of(exc)}")
        if not restored:
            errors.append(
                f"mv: '{src.raw_path}' left at "
                f"'{holding.raw_path}' after a failed exchange"
            )
        return
    if lines is not None:
        lines.append(f"exchanged '{src.raw_path}' <-> '{target.raw_path}'")


async def mv_generic(
    paths: list[PathSpec],
    *,
    stat: StatFn,
    strategy: MoveStrategy,
    flags: MvFlags,
    backend_key: Callable[[PathSpec], str] | None = None,
    readdir: ReaddirFn | None = None,
    guard: Callable[[PathSpec, PathSpec], None] | None = None,
    copies: TransferLinks | None = None,
    stdin: ByteSource | None = None,
    mount_root: MountIsRoot | None = None,
    dispatch: DispatchFn | None = None,
    renames: Callable[[PathSpec, PathSpec], bool] | None = None,
    mount_of: Callable[[str], str] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Move sources to a destination, fanning out into a directory.

    ``NativeMove`` uses an atomic backend rename. ``PrimitiveMove`` handles
    cross-mount moves by copying the tree (parents first, via ``walk`` plus
    ``mkdir``/``write``) and then removing the source children first.
    Failures follow GNU mv on a cross-device move: a copy failure keeps the
    whole source and skips removal, a removal failure (e.g. a source mount
    with no ``unlink``) reports ``cannot remove`` and leaves the copied
    destination in place; either way the remaining sources still move.
    ``-n``/``--update``/``--backup`` gate whole source operands (rename
    semantics), never individual entries of a tree.

    Args:
        paths (list[PathSpec]): Source operands, plus the destination
            unless ``flags.target_dir`` carries it.
        stat (Callable): Stats a path; raises when missing.
        strategy (MoveStrategy): Complete native or primitive move capability.
        flags (MvFlags): Parsed mv flags.
        backend_key (Callable | None): Maps a path to its backend storage key
            for the same-file and into-own-subtree guards; defaults to the
            normalized virtual path.
        readdir (ReaddirFn | None): Directory lister for backup version
            scans and the ``-T`` empty-directory probe; the primitive
            strategy's own lister is used when None.
        copies (TransferLinks | None): Namespace entries and transfer calls
            for link-aware stat, rename, and backup operations.
        guard (Callable | None): Judges one (source, target) pair before
            the move touches anything, the backup included, raising to
            refuse it; the adapter wires the hidden-reveal check here so
            a refused move mutates nothing (no half-copy, no destination
            renamed aside by ``-b``). Consulted only for a directory
            source, since a file carries nothing below it to reveal.
        stdin (ByteSource | None): where ``-i`` reads its answers.
        mount_root (MountIsRoot | None): Whether a path is a mount root,
            which a move can neither replace nor rename aside, nor
            remove from a source moved across mounts; None outside a
            workspace.
        dispatch (DispatchFn | None): the command's dispatcher, which
            lets a source's mount refuse a tree copied across mounts;
            None outside a workspace.
        renames (Callable | None): whether a source can be renamed to its
            target, which ``PrimitiveMove`` then does through
            ``dispatch`` instead of copying it; None copies every source.
        mount_of (Callable | None): the root of the mount a path lives
            on; None outside a workspace.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files a move that skips none is about to copy, in order.
        concurrent_reads (Callable[[str], int] | None): how many folders
            the mount serving a path lists at once.

    Returns:
        tuple[ByteSource | None, IOResult]: Verbose output, with
        per-source coreutils errors on stderr and exit code 1
        when any source failed.
    """
    if copies is not None:
        stat = partial(link_stat, copies)
    key_of = backend_key if backend_key is not None else backend_key_default
    sources, dst = split_operands(
        "mv", paths, flags.target_dir, flags.no_target_dir
    )
    following = partial(dest_stat, stat, copies)
    if flags.target_dir is not None:
        err = await target_dir_error("mv", following, dst)
        if err is not None:
            return None, IOResult(stderr=encode_text(f"{err}\n"), exit_code=1)
        dst_is_dir = True
        dst_exists = True
        dst_err = None
    elif flags.no_target_dir:
        dst_is_dir = False
        dst_exists = True
        dst_err = None
    else:
        dst_exists, dst_is_dir, dst_err = await dest_kind(stat, dst)
    if readdir is None and isinstance(strategy, PrimitiveMove):
        readdir = strategy.readdir
    errors: list[str] = []
    accepted: list[str] = []
    policy = TransferPolicy(
        cmd_name="mv",
        no_clobber=flags.no_clobber,
        update=flags.update,
        backup=flags.backup,
        suffix=flags.suffix,
        ask=(
            prompter("mv", stdin, errors, accepted)
            if flags.interactive
            else None
        ),
    )
    lines: list[str] = []
    created: set[str] = set()
    if flags.strip_trailing_slashes:
        sources = [
            replace(
                src,
                raw_path=src.raw_path.rstrip("/") or "/",
                dotted=dotted_spelling(src.dotted.rstrip("/"))
                if src.dotted is not None
                else None,
            )
            if src.raw_path.endswith("/")
            else src
            for src in sources
        ]
    pairs = copy_targets(sources, dst, dst_is_dir, dst_exists, dst_err)
    if reads is not None and not (
        flags.no_clobber
        or flags.interactive
        or update_gates(flags.update)
        or flags.exchange
        or flags.no_copy
    ):
        reads(
            src
            for src, target in pairs
            if key_of(src) != key_of(target)
            and not (renames is not None and renames(src, target))
        )
    for src, target in pairs:
        # A slash makes stat follow the source link, but rename cannot
        # move it as a directory. Refuse only this operand of a batch.
        slashed_link = (
            src.raw_path.endswith("/")
            and copies is not None
            and copies.links.stat_at(src.virtual) is not None
        )
        if (
            slashed_link
            and flags.no_clobber
            and await path_exists(stat, target)
        ):
            continue
        src_kind, src_err = await source_kind(
            following if slashed_link else stat, src
        )
        if slashed_link and src_err is None and src_kind != FileType.DIRECTORY:
            src_err = FsCondition.ENOTDIR
        if src_err is not None:
            errors.append(
                f"mv: cannot stat '{src.raw_path}': {posix_phrase(src_err)}"
            )
            continue
        src_is_dir = src_kind == FileType.DIRECTORY
        if slashed_link and copies is not None:
            probe = following if target.raw_path.endswith("/") else stat
            exists, is_dir, _ = await dest_kind(probe, target)
            if exists and not is_dir:
                errors.append(type_mismatch_error("mv", src, target, True))
            elif is_dir and followed_target(
                src, copies.links.resolve
            ) == followed_target(target, copies.links.resolve):
                errors.append(same_file_error("mv", src, target))
            else:
                errors.append(
                    _move_error(src, target, posix_phrase(FsCondition.ENOTDIR))
                )
            continue
        if target.walk_error is not None and target.raw_path == "":
            # GNU stats an empty destination as the directory it is typed
            # in, as if it were `.`: a file cannot overwrite it, and a
            # directory renamed onto it is busy (coreutils 9.7).
            errors.append(
                _move_error(src, target, posix_phrase(FsCondition.EBUSY))
                if src_is_dir
                else type_mismatch_error("mv", src, target, False)
            )
            continue
        if key_of(src) == key_of(target):
            errors.append(same_file_error("mv", src, target))
            continue
        # A line that crosses mounts copies only the sources that must:
        # one that stays on its mount, with no mount below it, renames.
        move: MoveStrategy = (
            NativeMove(rename=partial(renamed, dispatch))
            if isinstance(strategy, PrimitiveMove)
            and renames is not None
            and dispatch is not None
            and renames(src, target)
            else strategy
        )
        if flags.exchange:
            await _exchange_pair(
                move,
                stat,
                src,
                target,
                errors,
                lines if flags.verbose else None,
            )
            continue
        # A source typed as `.` or `..` names no entry a rename can take,
        # so GNU's rename answers EBUSY once the gates let it run, before
        # any subdirectory verdict (coreutils 9.7). Across mounts GNU
        # copies it and then refuses to remove it; mirage refuses first.
        # A mount root as a source is busy too: the policy refuses one
        # typed, and this one is reached through a link it cannot see.
        busy = typed_name(src) in (".", "..") or (
            mount_root is not None and mount_root(src.virtual)
        )
        if not busy and key_of(target).startswith(key_of(src) + "/"):
            errors.append(_into_itself(src, target))
            continue
        if not flags.no_target_dir and target.virtual == dst.virtual:
            target_exists, target_is_dir, target_err = (
                dst_exists,
                dst_is_dir,
                dst_err,
            )
        else:
            target_exists, target_is_dir, target_err = await dest_kind(
                stat, target
            )
        # mv's own order: the destination's stat refuses before the
        # rename does. A chain that is merely absent is left to the
        # backend rename below, which answers ENOENT in the same words
        # (and on a dirless store may well succeed), unless a slash
        # asked for a directory a file source can never be.
        if target_err is not None and target_err in STAT_REFUSALS:
            errors.append(
                f"mv: cannot stat '{target.raw_path}': "
                f"{posix_phrase(target_err)}"
            )
            continue
        if slash_refuses_file(target, target_exists, src_is_dir):
            errors.append(
                _move_error(
                    src,
                    target,
                    posix_phrase(target_err or FsCondition.ENOTDIR),
                )
            )
            continue
        # GNU lets -n, --update and -i decide before it weighs a type
        # mismatch, and -u never holds a directory back (coreutils 9.7).
        gate = (
            replace(policy, update=None)
            if src_is_dir and policy.update == "older"
            else policy
        )
        if not await overwrite_gate(gate, stat, src, target, errors):
            continue
        # A backup renames the target aside, whatever its kind.
        mismatch = (
            overwrite_type_error(
                "mv", src, src_is_dir, target, target_exists, target_is_dir
            )
            if not backup_displaces(flags.backup)
            else None
        )
        if mismatch is not None:
            errors.append(mismatch)
            continue
        if key_of(target) in created and not (
            flags.no_clobber
            or update_gates(flags.update)
            or flags.backup == "numbered"
        ):
            errors.append(just_created_error("mv", src, target))
            continue
        if busy:
            errors.append(
                _move_error(src, target, posix_phrase(FsCondition.EBUSY))
            )
            continue
        if mount_root is not None and mount_root(target.virtual):
            # A mount root stands on another filesystem than the directory
            # holding it, so the rename crosses devices, and the root can
            # be neither renamed aside nor removed (coreutils 9.7). From
            # the mount holding the root, the rename meets the mount point
            # itself and is busy before it crosses anything.
            busy_phrase = posix_phrase(FsCondition.EBUSY)
            beside = mount_of is not None and mount_of(
                src.virtual
            ) == mount_of(parent(target.virtual))
            if backup_displaces(flags.backup):
                errors.append(
                    f"mv: cannot backup '{target.raw_path}': {busy_phrase}"
                )
            elif beside:
                errors.append(_move_error(src, target, busy_phrase))
            elif flags.no_copy:
                errors.append(
                    _move_error(src, target, posix_phrase(FsCondition.EXDEV))
                )
            else:
                errors.append(_replace_error(src, target, busy_phrase, True))
            continue
        across = isinstance(move, PrimitiveMove)
        # GNU refuses to replace a non-empty directory whether the target
        # was named outright (-T) or mapped under an existing destination
        # directory, so this cannot be gated on no_target_dir. It runs
        # after the clobber gate because -n and --update=none skip such a
        # target silently at exit 0, and a backup renames the target aside
        # first, so -b installs over it instead. With --no-copy a move
        # across mounts meets the other device first (all GNU 9.7).
        if (
            src_is_dir
            and target_is_dir
            and readdir is not None
            and not backup_displaces(flags.backup)
            and not (across and flags.no_copy)
        ):
            try:
                children = await readdir(target)
            except FS_ERRORS as exc:
                # Reading it as "empty" would clobber a directory whose
                # contents could not be verified.
                errors.append(
                    _replace_error(src, target, strerror_of(exc), across)
                )
                continue
            if children:
                errors.append(
                    _replace_error(
                        src,
                        target,
                        posix_phrase(FsCondition.ENOTEMPTY),
                        across,
                    )
                )
                continue
        # The reveal guard answers before the backup so a refused move
        # cannot leave the destination renamed aside; only a directory
        # source has anything below it to re-anchor, so a file passes. The
        # dispatcher is asked then too: only it judges what is in it.
        if guard is not None and src_is_dir:
            try:
                guard(src, target)
                if (
                    copies is not None
                    and isinstance(move, NativeMove)
                    and backup_displaces(flags.backup)
                ):
                    await copies.dispatch(
                        "rename", src, dst=target, admit_only=True
                    )
            except FS_ERRORS as exc:
                errors.append(_move_error(src, target, strerror_of(exc)))
                continue
        backup_strategy = (
            NativeMove(rename=partial(rename_link, copies))
            if copies is not None
            else move
        )
        if across and flags.no_copy:
            # GNU renames the target aside before its rename meets the
            # other device, and leaves it there (coreutils 9.7).
            _, ok = await make_backup(
                policy,
                backup_strategy,
                stat,
                readdir,
                target,
                errors,
                copies,
                src,
            )
            if ok:
                errors.append(
                    _move_error(src, target, posix_phrase(FsCondition.EXDEV))
                )
            continue
        source_link = (
            copies is not None
            and copies.links.stat_at(src.virtual) is not None
        )
        # Refuse an undeletable source before a backup moves the target aside.
        if (
            isinstance(move, PrimitiveMove)
            and move.check_unlink is not None
            and not source_link
        ):
            try:
                move.check_unlink(src)
            except FS_ERRORS as exc:
                errors.append(_move_error(src, target, strerror_of(exc)))
                continue
        listed: list[tuple[PathSpec, FileType]] | None = None
        if isinstance(move, PrimitiveMove) and src_is_dir and not source_link:
            # Across mounts the tree is copied file by file, so the
            # source's mount is asked, and the tree listed, before a
            # backup or a removal touches the destination. A directory
            # the mount cannot list is GNU's `cannot access` line, the
            # source and the destination left as they were (GNU has
            # made the destination directory by then).
            await before_full_walk(dispatch, src, "mv", directory=True)
            unlisted: list[str] = []
            listed = await walk(
                move.readdir,
                stat,
                src,
                "mv",
                unlisted,
                concurrent_reads=concurrent_reads,
            )
            if unlisted:
                errors.extend(unlisted)
                continue
        if (
            across
            and target_exists
            and not target_is_dir
            and not source_link
            and await _target_is_fifo(stat, target)
        ):
            # A cross-mount move removes the target first, and a pipe
            # cannot be removed: GNU stops there, keeping the source (`mv
            # f >(cat)`).
            errors.append(
                _replace_error(
                    src, target, posix_phrase(FsCondition.EPERM), across
                )
            )
            continue
        backup, ok = await make_backup(
            policy,
            backup_strategy,
            stat,
            readdir,
            target,
            errors,
            copies,
            src,
        )
        if not ok:
            continue
        if copies is not None and source_link:
            try:
                await rename_link(copies, src, target)
            except FS_ERRORS as exc:
                errors.append(_move_error(src, target, strerror_of(exc)))
                continue
            if across and flags.verbose:
                # A link moved to another mount crosses devices, which GNU
                # does by copying it and removing the original, and -v
                # says both (coreutils 9.7).
                lines.append(transfer_line(src, target, backup, "mv"))
                lines.append(f"removed '{src.raw_path}'")
                created.add(key_of(target))
                continue
        elif isinstance(move, PrimitiveMove):
            if target_err is FsCondition.ENOENT:
                # GNU's rename meets the absent parent before it falls
                # back to a copy across devices.
                errors.append(
                    _move_error(src, target, posix_phrase(target_err))
                )
                continue
            if target_is_dir and backup is None:
                # GNU removes the target before it copies across devices,
                # so an empty directory there is made anew (-v: `created
                # directory`).
                try:
                    await move.rmdir(target)
                except FS_ERRORS as exc:
                    errors.append(
                        _replace_error(src, target, strerror_of(exc), across)
                    )
                    continue
            # Across mounts GNU copies and then removes, and -v says so
            # entry by entry instead of `renamed` (coreutils 9.7). The
            # copy keeps each entry's mode, owner and times, as a rename
            # would.
            verbose = lines if flags.verbose else None
            entries = (
                listed
                if listed is not None
                else await walk(move.readdir, stat, src)
            )
            if reads is not None:
                reads(files_of(entries))
            keeper = (
                Keeper(MOVE_KEEPS, stat, dispatch)
                if dispatch is not None
                else None
            )
            copied_all = await copy_entries(
                "mv",
                move,
                stat,
                src,
                target,
                entries,
                errors,
                lines=verbose,
                copies=copies,
                root_backup=backup,
                keeper=keeper,
            )
            if keeper is not None:
                await keeper.finish()
            if not copied_all:
                # GNU keeps the whole source tree when any copy failed;
                # the destination keeps the entries that landed.
                continue
            removed_all = await _remove_entries(
                move, stat, entries, errors, verbose, mount_root
            )
            if not removed_all:
                # GNU leaves the copied destination in place and reports
                # the source entries it could not remove.
                continue
            if not src_is_dir:
                created.add(key_of(target))
            continue
        else:
            try:
                await move.rename(src, target)
            except Exception as exc:
                # A walk that moved what it listed found the source holding
                # a child written since: as in GNU's move across devices,
                # the source is what could not be removed.
                if (
                    isinstance(exc, OSError)
                    and exc.errno == errno.ENOTEMPTY
                    and exc.filename == src.virtual
                ):
                    errors.append(
                        f"mv: cannot remove '{src.raw_path}': {strerror_of(exc)}"
                    )
                    continue
                if not isinstance(exc, (MoveError, *FS_ERRORS)):
                    raise
                if isinstance(exc, MoveError):
                    errors.append(
                        f"mv: cannot remove '{src.raw_path}': {strerror_of(exc.error)}"
                    )
                    errors.append(
                        f"mv: rollback of '{target.raw_path}' incomplete: "
                        f"{exc.recovery_reason}; destination may remain"
                    )
                    if not src_is_dir and not exc.recovered:
                        created.add(key_of(target))
                    continue
                stale = exc if isinstance(exc, StaleWriteError) else None
                # A stale key inside a walk is named; other refusals, the operand.
                inner = (
                    inner_suffix(src, exc) or inner_suffix(target, exc)
                    if stale is not None
                    else ""
                )
                shown_src = with_inner(src.raw_path, inner)
                # Report the source refusal even when compensation reverted the copy.
                if stale is not None and stale.landed:
                    errors.append(
                        f"mv: cannot remove '{shown_src}': {strerror_of(exc)}"
                    )
                    if not src_is_dir and stale.recovered is not True:
                        created.add(key_of(target))
                    if stale.recovered is False:
                        reason = (
                            stale.recovery_error
                            or stale.recovery_reason
                            or "cleanup incomplete"
                        )
                        errors.append(
                            f"mv: rollback of '{target.raw_path}' incomplete: "
                            f"{reason}; destination may remain"
                        )
                    continue
                if isinstance(exc, InvalidNameError):
                    errors.append(_into_itself(src, target))
                    continue
                shown_dst = with_inner(target.raw_path, inner)
                # A refused write names the end that changed.
                changed = ""
                if stale is not None:
                    at_dst = under_path(stale.filename or "", target.virtual)
                    changed = f"'{shown_dst if at_dst else shown_src}' "
                # A backend rename that refuses (e.g. a destination whose
                # parent chain is not all directories) is one failed
                # operand, not an aborted command: GNU reports it and
                # keeps going with the remaining sources.
                errors.append(
                    f"mv: cannot move '{shown_src}' to '{shown_dst}': "
                    f"{changed}{strerror_of(exc)}"
                )
                continue
        if not src_is_dir:
            created.add(key_of(target))
        if flags.verbose:
            line = f"renamed '{src.raw_path}' -> '{target.raw_path}'"
            if backup is not None:
                line += f" (backup: '{backup.raw_path}')"
            lines.append(line)
    output = "\n".join(lines) + "\n" if lines else None
    return encode_text(output) if output else None, IOResult(
        stderr=stderr_of(errors),
        exit_code=1 if len(errors) > len(accepted) else 0,
    )


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """An mv line moves each source with everything under it, never
    through a link, into the directory ``-t`` names if it names one.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(
        follows=Follow.NONE,
        subtree=True,
        move_target=fl.as_str("target_directory"),
    )
