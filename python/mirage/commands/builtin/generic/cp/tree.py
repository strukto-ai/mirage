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
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import replace
from functools import partial

from mirage.commands.builtin.generic.cp.attributes import Keeper
from mirage.commands.builtin.generic.cp.links import (
    entry_at,
    link_in_the_way,
    link_mover,
    link_name,
    link_stat,
    rename_link,
)
from mirage.commands.builtin.generic.cp.messages import (
    same_file_error,
    special_file_error,
    transfer_line,
    type_mismatch_error,
)
from mirage.commands.builtin.generic.cp.overwrite import (
    backup_displaces,
    holds_directory,
    onto_directory,
    overwrite_gate,
    removed_first,
)
from mirage.commands.builtin.generic.cp.transfer import transfer_file
from mirage.commands.builtin.generic.cp.types import (
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.generic.cp.walk import walk, within
from mirage.commands.builtin.utils.backup import backup_target
from mirage.commands.builtin.utils.copy import (
    backend_key_default,
    is_directory,
    path_exists,
    typed_name,
)
from mirage.commands.builtin.utils.paths import (
    descendant_path,
    entry_kind,
    spelled_from,
)
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.stream import close_quietly, prime_stream
from mirage.types import (
    LINK_TARGET_KEY,
    CopyDeref,
    CopyStrategy,
    FileStat,
    FileType,
    NativeCopy,
    NativeMove,
    PathSpec,
    PrimitiveCopy,
    PrimitiveMove,
    ReaddirFn,
    StatFn,
)
from mirage.utils.errors import CycleError
from mirage.utils.path import parent, resolve_path

logger = logging.getLogger(__name__)


async def copy_entries(
    cmd_name: str,
    strategy: PrimitiveCopy | PrimitiveMove,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    entries: list[tuple[PathSpec, FileType]],
    errors: list[str],
    *,
    policy: TransferPolicy | None = None,
    lines: list[str] | None = None,
    copies: TransferLinks | None = None,
    root_backup: PathSpec | None = None,
    blocked: list[str] | None = None,
    keeper: Keeper | None = None,
    remove_first: Callable[[PathSpec], Awaitable[None]] | None = None,
    aside: NativeMove | None = None,
    copied_lines: Sequence[str] = (),
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None = None,
    remove_refused: Callable[[PathSpec], Awaitable[None]] | None = None,
    clone: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None,
) -> bool:
    """Copy a walked source tree entry by entry with GNU per-entry errors.

    The shared primitive-transfer loop of cp and mv. A directory that
    cannot be made, or whose name a non-directory holds that no backup
    moves aside, leaves its own tree out; a failed read or write is
    reported; either way the remaining entries still copy, like GNU
    cp/mv on a cross-device transfer. Every error line carries
    ``fs_strerror``, so a backend missing the needed op
    (``OperationNotSupportedError``) reports ``Operation not supported``
    instead of aborting the command. A FIFO
    or device is GNU's failed recreate (``special_file_error``), never
    read.
    ``-n``/``--update``/``--backup`` apply per file entry, like GNU
    during a recursive merge.

    Args:
        cmd_name (str): Command name for the error prefix (``cp``/``mv``).
        strategy (PrimitiveCopy | PrimitiveMove): Transfer primitives for
            both mounts.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): Source operand the entries were walked from.
        target (PathSpec): Destination root for the copied tree.
        entries (list[tuple[PathSpec, FileType]]): ``walk`` output,
            parents first.
        errors (list[str]): Collected stderr lines, appended in place.
        policy (TransferPolicy | None): Per-entry overwrite policy; None
            overwrites unconditionally.
        lines (list[str] | None): Verbose sink, a file's line written
            before its create; None keeps the copy silent.
        copies (TransferLinks | None): Namespace links to preserve verbatim.
        root_backup (PathSpec | None): the backup the caller made of the
            target, which the source's own line notes.
        blocked (list[str] | None): filled with the source directories
            whose trees were left out, for a caller that copies their
            links next.
        keeper (Keeper | None): sets each copy's kept attributes.
        remove_first (Callable[[PathSpec], Awaitable[None]] | None):
            under ``--remove-destination``, what removes a file standing
            at an entry's destination first.
        copied_lines (Sequence[str]): what follows each copied file's
            verbose line, ``--debug``'s report.
        refuse_link (Callable | None): refuses a file whose ``-l`` link would
            leave its mount, True when it did (``hard_link_refused``).
        remove_refused (Callable[[PathSpec], Awaitable[None]] | None):
            under ``-f``, what removes a file at an entry's destination
            the copy may not open (``transfer_file``).
        clone (Callable[[PathSpec, PathSpec], Awaitable[None]] | None):
            under ``--reflink=always``, what refuses each file in place
            of copying it (``refuse_clone``).

    Returns:
        bool: Whether every entry landed.
    """
    copied_all = True
    blocked = [] if blocked is None else blocked
    made: set[str] = set()
    for entry, kind in entries:
        if any(within(entry.virtual, root) for root in blocked):
            continue
        entry_dst = descendant_path(
            target,
            target.virtual.rstrip("/")
            + entry.virtual[len(src.virtual.rstrip("/")) :],
        )
        if kind == FileType.DIRECTORY:
            try:
                exists, is_dir = await entry_kind(stat, entry_dst)
                if is_dir:
                    if keeper is not None:
                        keeper.dirs.append((entry, entry_dst))
                    continue
                free = (
                    not exists
                    or await clear_for_directory(
                        policy or TransferPolicy(cmd_name=cmd_name),
                        copies,
                        stat,
                        entry,
                        entry_dst,
                        errors,
                        lines,
                    )
                    is not None
                )
                if free:
                    await strategy.mkdir(entry_dst)
            except FS_ERRORS as exc:
                errors.append(
                    f"{cmd_name}: cannot create directory "
                    f"'{entry_dst.raw_path}': {fs_strerror(exc)}"
                )
            else:
                if free:
                    made.add(entry_dst.virtual)
                    if keeper is not None:
                        await keeper.made_dir(entry, entry_dst)
                    if lines is not None:
                        lines.append(
                            f"created directory '{entry_dst.raw_path}'"
                            if cmd_name == "mv"
                            else f"'{entry.raw_path}' -> "
                            f"'{entry_dst.raw_path}'"
                        )
                    continue
            copied_all = False
            blocked.append(entry.virtual)
            continue
        link = (
            copies.links.stat_at(entry.virtual) if copies is not None else None
        )
        if copies is not None and link is not None:
            error_count = len(errors)
            await make_link(
                copies,
                entry,
                entry_dst,
                str(link.extra.get(LINK_TARGET_KEY) or ""),
                policy or TransferPolicy(cmd_name=cmd_name),
                errors,
                lines,
                refuse_link,
            )
            if len(errors) > error_count:
                copied_all = False
            continue
        if cmd_name == "cp" and entry.virtual == entry_dst.virtual:
            # A followed link that leads to its own destination is one
            # file: -n and --update=none[-fail] deal with the name first,
            # a file is its own hard link already, and nothing else may
            # touch it (coreutils 9.7).
            error_count = len(errors)
            if policy is not None and (
                policy.no_clobber or policy.update in ("none", "none-fail")
            ):
                await overwrite_gate(policy, stat, entry, entry_dst, errors)
            elif refuse_link is None:
                errors.append(same_file_error("cp", entry, entry_dst))
            if len(errors) > error_count:
                copied_all = False
            continue
        frees = remove_first is not None or (
            policy is not None and backup_displaces(policy.backup)
        )
        standing = (
            await link_in_the_way(
                copies,
                entry,
                entry_dst,
                refuse_link is not None or frees,
                lines,
            )
            if cmd_name == "cp"
            else None
        )
        if standing is not None:
            errors.append(standing)
            copied_all = False
            continue
        error_count = len(errors)
        if policy is not None and not await overwrite_gate(
            policy,
            stat,
            entry,
            entry_dst,
            errors,
            copies if isinstance(strategy, PrimitiveCopy) else None,
        ):
            if len(errors) > error_count:
                copied_all = False
            continue
        if (
            entry is not src
            and parent(entry_dst.virtual) not in made
            and await holds_directory(stat, entry_dst)
        ):
            backup_control = policy.backup if policy is not None else None
            errors.append(
                onto_directory(cmd_name, entry, entry_dst, backup_control)
            )
            copied_all = False
            continue
        refusal = special_file_error(cmd_name, kind, entry_dst)
        if refusal is not None:
            if lines is not None:
                lines.append(transfer_line(entry, entry_dst, None, cmd_name))
            errors.append(refusal)
            copied_all = False
            continue
        if refuse_link is not None and await refuse_link(entry, entry_dst):
            copied_all = False
            continue
        if clone is not None:
            await clone(entry, entry_dst)
            copied_all = False
            continue
        backup = root_backup if entry is src else None
        if policy is not None:
            backup, ok = await make_backup(
                policy,
                (link_mover(copies, entry_dst) if cmd_name == "cp" else None)
                or aside
                or strategy,
                stat,
                strategy.readdir,
                entry_dst,
                errors,
                copies,
                entry,
            )
            if not ok:
                copied_all = False
                continue
        if remove_first is not None and not await removed_first(
            remove_first, stat, entry_dst, errors, lines
        ):
            copied_all = False
            continue
        if lines is not None:
            lines.append(transfer_line(entry, entry_dst, backup, cmd_name))
        if keeper is not None:
            await keeper.prepare(entry, entry_dst)
        if not await transfer_file(
            strategy, entry, entry_dst, cmd_name, errors, remove_refused
        ):
            copied_all = False
            continue
        if lines is not None:
            lines.extend(copied_lines)
        if keeper is not None:
            await keeper.copied(entry, entry_dst)
    return copied_all


async def _duplicate_for_backup(
    strategy: CopyStrategy | PrimitiveMove | NativeMove,
    stat: StatFn,
    target: PathSpec,
    backup: PathSpec,
    errors: list[str],
    cmd_name: str,
    rename: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None,
) -> bool:
    """Materialize the backup: mv renames the target away, and so does cp
    for a file where its mount can rename; otherwise cp copies it.

    A directory target needs a tree transfer, not a byte copy: the
    primitive (cross-mount) strategies walk it entry by entry and a native
    copy defers to ``dir_copy``, while a native rename already carries a
    whole subtree.

    Args:
        strategy: Transfer strategy owning the needed primitives.
        stat (StatFn): Stats a path; raises when missing.
        target (PathSpec): The destination being replaced.
        backup (PathSpec): The backup destination.
        errors (list[str]): Collected stderr lines, appended in place.
        cmd_name (str): Command name for error prefixes.
        rename (Callable | None): renames a file aside on its own mount
            (``TransferPolicy.rename``).

    Returns:
        bool: True when the backup landed in full.
    """
    if isinstance(strategy, NativeMove):
        await strategy.rename(target, backup)
        return True
    target_is_dir = await is_directory(stat, target)
    if rename is not None and not target_is_dir:
        try:
            await rename(target, backup)
            return True
        except OSError as exc:
            if classify(exc) not in (FsCondition.ENOTSUP, FsCondition.EXDEV):
                raise
            logger.debug("backup of %s copied: %s", target.virtual, exc)
    if isinstance(strategy, (PrimitiveCopy, PrimitiveMove)):
        if not target_is_dir:
            data = await prime_stream(strategy.read(target))
            try:
                await strategy.write(backup, data=data)
            finally:
                await close_quietly(data)
            return True
        entries = await walk(strategy.readdir, stat, target)
        copied_all = await copy_entries(
            cmd_name, strategy, stat, target, backup, entries, errors
        )
        return copied_all
    if not target_is_dir:
        await strategy.copy(target, backup)
        return True
    if strategy.dir_copy is None:
        errors.append(
            f"{cmd_name}: cannot backup '{target.raw_path}': "
            f"{posix_phrase(FsCondition.ENOTSUP)}"
        )
        return False
    await strategy.dir_copy(target, backup)
    return True


async def _restore_backup_link(
    copies: TransferLinks,
    backup: PathSpec,
    link: FileStat,
    cmd_name: str,
    errors: list[str],
) -> None:
    """Restore a displaced backup link, removing any partial copy first.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        backup (PathSpec): Backup entry to restore.
        link (FileStat): The original link's row.
        cmd_name (str): Command name for error prefixes.
        errors (list[str]): Collected errors, including restoration failures.
    """
    try:
        if await path_exists(partial(link_stat, copies), backup):
            await copies.dispatch("unlink", backup)
        await copies.dispatch(
            "symlink",
            backup,
            target=str(link.extra.get(LINK_TARGET_KEY) or ""),
        )
    except FS_ERRORS as exc:
        errors.append(
            f"{cmd_name}: cannot restore backup "
            f"'{backup.raw_path}': {fs_strerror(exc)}"
        )


async def make_backup(
    policy: TransferPolicy,
    strategy: CopyStrategy | PrimitiveMove | NativeMove,
    stat: StatFn,
    readdir: ReaddirFn | None,
    target: PathSpec,
    errors: list[str],
    copies: TransferLinks | None = None,
    src: PathSpec | None = None,
) -> tuple[PathSpec | None, bool]:
    """Back up an existing target before it is overwritten.

    Args:
        policy (TransferPolicy): Overwrite policy carrying the control.
        strategy: Transfer strategy owning the needed primitives.
        stat (StatFn): Stats a path; raises when missing.
        readdir (ReaddirFn | None): Directory lister for the version scan.
        target (PathSpec): The destination being replaced.
        errors (list[str]): Collected stderr lines, appended in place.
        copies (TransferLinks | None): Namespace facts and transfer calls.
        src (PathSpec | None): The source, which a backup named like it
            would destroy, so that transfer is refused.

    Returns:
        tuple[PathSpec | None, bool]: The backup path (None when no
        backup was needed) and whether the transfer may proceed.
    """
    if policy.backup is None:
        return None, True
    # A link standing at the name is backed up too, one leading nowhere
    # included, which a stat that follows links misses.
    if not await path_exists(stat, target) and (
        copies is None or copies.links.stat_at(target.virtual) is None
    ):
        return None, True
    try:
        # A failed version scan must not degrade to ".~1~"/the simple
        # suffix: that would overwrite existing backup history.
        backup = await backup_target(
            copies.relay.readdir if copies is not None else readdir,
            target,
            policy.backup,
            policy.suffix,
        )
    except FS_ERRORS as exc:
        errors.append(
            f"{policy.cmd_name}: cannot backup "
            f"'{target.raw_path}': {fs_strerror(exc)}"
        )
        return None, False
    if backup is None:
        return None, True
    if src is not None and backend_key_default(backup) == backend_key_default(
        src
    ):
        verb = "moved" if policy.cmd_name == "mv" else "copied"
        errors.append(
            f"{policy.cmd_name}: backing up '{target.raw_path}' might destroy "
            f"source;  '{src.raw_path}' not {verb}"
        )
        return None, False
    backup_link = (
        copies.links.stat_at(backup.virtual)
        if copies is not None and not isinstance(strategy, NativeMove)
        else None
    )
    removed_link = False
    made = False
    try:
        if copies is not None and backup_link is not None:
            await copies.dispatch("unlink", backup)
            removed_link = True
        made = await _duplicate_for_backup(
            strategy,
            stat,
            target,
            backup,
            errors,
            policy.cmd_name,
            policy.rename,
        )
    except FS_ERRORS as exc:
        errors.append(
            f"{policy.cmd_name}: cannot backup "
            f"'{target.raw_path}': {fs_strerror(exc)}"
        )
        return None, False
    finally:
        if (
            removed_link
            and not made
            and copies is not None
            and backup_link is not None
        ):
            await _restore_backup_link(
                copies, backup, backup_link, policy.cmd_name, errors
            )
    if not made:
        return None, False
    return backup, True


async def clear_for_directory(
    policy: TransferPolicy,
    copies: TransferLinks | None,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    lines: list[str] | None,
) -> PathSpec | None:
    """Free a non-directory's name for a directory copied onto it.

    GNU refuses the overwrite unless a backup moves the entry aside, and
    then renames it to its backup name. A source typed as ``.`` or ``..``
    is never backed up, so the entry is removed instead, which ``-v``
    reports. No gate or ``-i`` question applies to a directory source
    (coreutils 9.7). Outside a workspace nothing can rename the entry,
    so the overwrite is refused as it is without a backup. A link at the
    name is the entry moved or removed, not what it leads to, and the
    tree then lands at its name (``link_name``).

    Args:
        policy (TransferPolicy): The command's overwrite policy.
        copies (TransferLinks | None): The dispatcher that renames or
            removes the entry; None outside a workspace.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): The directory being copied.
        target (PathSpec): The non-directory holding its name.
        errors (list[str]): Collected stderr lines, appended in place.
        lines (list[str] | None): Verbose sink for the removal.

    Returns:
        PathSpec | None: The name freed for the directory, None when it
        stays taken.
    """
    if copies is None or not backup_displaces(policy.backup):
        errors.append(type_mismatch_error(policy.cmd_name, src, target, True))
        return None
    target = link_name(copies, target) or target
    if typed_name(src) in (".", ".."):
        try:
            await copies.dispatch("unlink", target)
        except FS_ERRORS as exc:
            errors.append(
                f"{policy.cmd_name}: cannot remove '{target.raw_path}': "
                f"{fs_strerror(exc)}"
            )
            return None
        if lines is not None:
            lines.append(f"removed '{target.raw_path}'")
        return target
    _, ok = await make_backup(
        policy,
        NativeMove(rename=partial(rename_link, copies)),
        stat,
        None,
        target,
        errors,
        copies,
        src,
    )
    return target if ok else None


async def make_link(
    copies: TransferLinks,
    src: PathSpec,
    target: PathSpec,
    text: str,
    policy: TransferPolicy,
    errors: list[str],
    lines: list[str] | None,
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None = None,
) -> bool:
    """Copy a symlink through the shared overwrite and backup policy.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        src (PathSpec): The link being copied.
        target (PathSpec): Its destination entry, without dereferencing.
        text (str): Link target verbatim.
        policy (TransferPolicy): Per-entry overwrite policy.
        errors (list[str]): Per-entry errors.
        lines (list[str] | None): Optional verbose output.
        refuse_link (Callable | None): refuses a ``-l`` link of the
            symlink itself that would leave its mount, once the
            overwrite gates let it through.

    Returns:
        bool: Whether the link was created; False on a skip or error.
    """
    stat = partial(link_stat, copies)
    target_link = copies.links.stat_at(target.virtual)
    there = target_link or await entry_at(copies.dispatch, target)
    if there is not None and there.type == FileType.DIRECTORY:
        # A backup moves no directory aside, so the link's own create
        # meets it (coreutils 9.7).
        errors.append(
            f"{policy.cmd_name}: cannot create symbolic link "
            f"'{target.raw_path}': {posix_phrase(FsCondition.EEXIST)}"
            if backup_displaces(policy.backup)
            else type_mismatch_error(policy.cmd_name, src, target, False)
        )
        return False
    if not await overwrite_gate(policy, stat, src, target, errors):
        return False
    if refuse_link is not None and await refuse_link(src, target):
        return False
    backup, ok = await make_backup(
        policy,
        (
            NativeMove(rename=partial(rename_link, copies))
            if target_link is not None
            else copies.relay
        ),
        stat,
        copies.relay.readdir,
        target,
        errors,
        copies,
        src,
    )
    if not ok:
        return False
    if lines is not None:
        lines.append(transfer_line(src, target, backup, policy.cmd_name))
    try:
        if await path_exists(stat, target):
            await copies.dispatch("unlink", target)
        await copies.dispatch("symlink", target, target=text)
    except FS_ERRORS as exc:
        errors.append(
            f"{policy.cmd_name}: cannot create symbolic link "
            f"'{target.raw_path}': {fs_strerror(exc)}"
        )
        return False
    return True


async def copy_tree_links(
    copies: TransferLinks,
    deref: CopyDeref,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    lines: list[str] | None,
    policy: TransferPolicy,
    seen: tuple[str, ...] = (),
    blocked: Sequence[str] = (),
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None = None,
    keeper: Keeper | None = None,
    clone: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None,
) -> None:
    """Recreate the links below a copied directory, which its copy could
    not see.

    Without ``-L`` each lands as a link with its target verbatim, dangling
    and looping ones included. Under ``-L`` each is what it leads to: a
    file's bytes, a directory's whole tree (the links below it included),
    and ``cannot stat`` for one that leads nowhere or loops (coreutils
    9.7). A link that leads back into a tree being copied is refused as
    GNU names it, ``cannot copy cyclic symbolic link``, rather than
    copied until the name is too long, which is where GNU stops.

    Args:
        copies (TransferLinks): the namespace's links and the dispatcher.
        deref (CopyDeref): the line's link policy.
        src (PathSpec): the copied directory.
        target (PathSpec): where it was copied to.
        errors (list[str]): per-entry diagnostics.
        lines (list[str] | None): ``-v``'s lines, None without ``-v``.
        policy (TransferPolicy): Per-entry overwrite and backup policy.
        seen (tuple[str, ...]): the directories being copied above this
            one, which a followed link must not lead back into.
        blocked (Sequence[str]): source directories whose trees the copy
            left out, so their links are left out too.
        refuse_link (Callable | None): refuses a ``-l`` link, of a link
            or of what it leads to, that would leave its mount.
        keeper (Keeper | None): sets what each copy of a followed link
            carries from what it leads to.
        clone (Callable | None): refuses a followed file
            ``--reflink=always`` wants cloned (``refuse_clone``).
    """
    base = src.virtual.rstrip("/") or "/"
    dst_base = target.virtual.rstrip("/")
    # Under --attributes-only a backup renames the destination aside, so
    # the copy then makes a new empty file, as the line's own copy does.
    aside = (
        NativeMove(rename=partial(rename_link, copies))
        if copies.content is not None
        else None
    )
    shown_src = src.raw_path.rstrip("/") or src.raw_path
    shown_dst = target.raw_path.rstrip("/") or target.raw_path
    below = sorted(copies.links.subtree(base), key=lambda row: row[0])
    for virtual, row in below:
        if any(within(virtual, root) for root in blocked):
            continue
        rel = virtual[len(base.rstrip("/")) + 1 :]
        landing = f"{dst_base}/{rel}"
        shown = f"{shown_src}/{rel}"
        if deref is not CopyDeref.ALWAYS:
            text = str(row.extra.get(LINK_TARGET_KEY) or "")
            await make_link(
                copies,
                replace(PathSpec.from_str_path(virtual), raw_path=shown),
                replace(
                    PathSpec.from_str_path(landing),
                    raw_path=f"{shown_dst}/{rel}",
                ),
                text,
                policy,
                errors,
                lines,
                refuse_link,
            )
            continue
        try:
            resolved = copies.links.resolve(virtual)
        except CycleError:
            errors.append(
                f"cp: cannot stat '{shown}': {posix_phrase(FsCondition.ELOOP)}"
            )
            continue
        leads = await copies.links.target_stat(virtual)
        if leads is None:
            errors.append(
                f"cp: cannot stat '{shown}': "
                f"{posix_phrase(FsCondition.ENOENT)}"
            )
            continue
        placed = replace(
            PathSpec.from_str_path(landing), raw_path=f"{shown_dst}/{rel}"
        )
        if leads.type != FileType.DIRECTORY:
            entry = replace(PathSpec.from_str_path(resolved), raw_path=shown)
            await copy_entries(
                "cp",
                copies.content or copies.relay,
                copies.relay_stat,
                entry,
                placed,
                [(entry, leads.type)],
                errors,
                policy=policy,
                lines=lines,
                copies=copies,
                aside=aside,
                refuse_link=refuse_link,
                keeper=keeper,
                clone=clone,
            )
            continue
        inside = resolved.rstrip("/") or "/"
        followed = replace(PathSpec.from_str_path(inside), raw_path=shown)
        # A directory that leads to its own destination is one file,
        # unless the copy deals with each name below it instead: -n and
        # --update=none[-fail] skip them, and -l finds each its own link
        # (coreutils 9.7).
        if inside == landing.rstrip("/") and not (
            policy.no_clobber
            or policy.update in ("none", "none-fail")
            or refuse_link is not None
        ):
            errors.append(same_file_error("cp", followed, placed))
            continue
        # A link into a directory it stands below, or into one being
        # copied above this tree, leads back into the copy.
        if virtual.startswith(inside.rstrip("/") + "/") or any(
            inside == d or d.startswith(inside.rstrip("/") + "/")
            for d in (*seen, base)
        ):
            errors.append(f"cp: cannot copy cyclic symbolic link '{shown}'")
            continue
        # A link standing at the directory's name is no directory to copy
        # into: a backup moves it aside, and nothing else gets past it.
        if (
            link_name(copies, placed) is not None
            and await clear_for_directory(
                policy,
                copies,
                copies.relay_stat,
                followed,
                placed,
                errors,
                lines,
            )
            is None
        ):
            continue
        entries = await walk(
            copies.relay.readdir,
            copies.relay_stat,
            followed,
            "cp",
            errors,
            copies.links,
        )
        roots: list[str] = []
        await copy_entries(
            "cp",
            copies.content or copies.relay,
            copies.relay_stat,
            followed,
            placed,
            entries,
            errors,
            policy=policy,
            lines=lines,
            copies=copies,
            blocked=roots,
            aside=aside,
            refuse_link=refuse_link,
            keeper=keeper,
            clone=clone,
        )
        await copy_tree_links(
            copies,
            deref,
            followed,
            placed,
            errors,
            lines,
            policy,
            (*seen, base),
            roots,
            refuse_link,
            keeper,
            clone,
        )


async def made_parents(
    strategy: CopyStrategy,
    stat: StatFn,
    src: PathSpec,
    dst: PathSpec,
    cwd: str,
    errors: list[str],
    lines: list[str] | None,
    keeper: Keeper | None,
) -> bool:
    """Make the directories ``--parents`` puts a source under, each named
    as the source was typed; False when one could not be made.

    Args:
        strategy (CopyStrategy): the copy, whose ``mkdir`` makes them; a
            backend without one has its directories implied.
        stat (StatFn): stats each one.
        src (PathSpec): the source.
        dst (PathSpec): the destination directory.
        cwd (str): the working directory each typed prefix resolves
            against.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output, which names each one.
        keeper (Keeper | None): notes each one made, whose attributes
            ``-p`` takes from the source's own.
    """
    words = src.raw_path.split("/")[:-1]
    for depth in range(1, len(words) + 1):
        typed = "/".join(words[:depth])
        if typed.strip("/.") == "":
            continue
        named = dst.raw_path.rstrip("/") + "/" + typed
        made = replace(
            PathSpec.from_str_path(
                resolve_path(dst.virtual.rstrip("/") + "/" + typed, "/")
            ),
            raw_path=named,
        )
        exists, is_dir = await entry_kind(stat, made)
        if is_dir:
            continue
        if strategy.mkdir is None:
            continue
        if exists:
            errors.append(f"cp: '{named}' exists but is not a directory")
            return False
        try:
            await strategy.mkdir(made)
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot make directory '{named}': {fs_strerror(exc)}"
            )
            return False
        if lines is not None:
            lines.append(f"{typed} -> {named}")
        if keeper is not None:
            source = replace(
                PathSpec.from_str_path(resolve_path(typed, cwd)),
                raw_path=typed,
            )
            await keeper.made_dir(source, made)
    return True


async def mirror_dirs(
    strategy: NativeCopy,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    src_base: str,
    dst_base: str,
    errors: list[str],
    policy: TransferPolicy,
    copies: TransferLinks | None,
    into_itself: bool,
    lines: list[str] | None = None,
    unreadable: list[str] | None = None,
    keeper: Keeper | None = None,
) -> tuple[list[str], set[str] | None]:
    """Recreate a source tree's directories under the destination root.

    Only needed on the per-entry policy path, where a whole-tree
    ``dir_copy`` cannot be used: without this, a directory holding no
    files would never appear at the destination, and an entirely empty
    tree would copy to nothing. A backend exposing no ``mkdir``
    (directories are implied by keys) is a no-op. Parents sort before
    children so a nested tree lands in order.

    A directory that cannot be made, or whose name a non-directory
    holds that no backup moves aside, is GNU's line and its tree is left
    out; its siblings still copy, as GNU's walk goes on (coreutils 9.7).

    Args:
        strategy (NativeCopy): Native copy capability.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): Source root.
        target (PathSpec): Destination root.
        src_base (str): Source root's virtual path, no trailing slash.
        dst_base (str): Destination root's virtual path, no trailing slash.
        errors (list[str]): Collected stderr lines, appended in place.
        policy (TransferPolicy): The copy's overwrite policy, whose
            backup moves a non-directory out of a directory's way.
        copies (TransferLinks | None): The dispatcher that moves it.
        into_itself (bool): Whether the destination lies inside the
            source; its subtree is then left out, as the file pass does.
        lines (list[str] | None): Verbose sink for the directories this
            creates, which GNU also reports; one already at the
            destination is merged into silently. None keeps them silent.
        unreadable (list[str] | None): Collects the source directories
            the walk may not open, which are still made at the
            destination; None lets the refusal propagate.
        keeper (Keeper | None): notes each directory made, whose
            attributes ``-p`` sets at the end.

    Returns:
        tuple[list[str], set[str] | None]: the source directories whose
        trees the file pass leaves out, and the destination directories
        this made, whose entries cannot be taken yet (None where the
        backend has no directories).
    """
    if strategy.mkdir is None:
        return [], None
    mounts = [
        found
        for found in [
            src_base,
            *await strategy.find(src, type="d", unreadable=unreadable),
        ]
        if not (into_itself and within(found, dst_base))
    ]
    blocked: list[str] = []
    made: set[str] = set()
    # Shortest first so a parent is created before its children. The name is
    # the tiebreak because `sorted` is stable and set iteration over strings
    # is PYTHONHASHSEED-dependent, so sibling directories of equal length
    # would otherwise come out in a different order run to run.
    for entry_mount in sorted(set(mounts), key=lambda p: (len(p), p)):
        if any(within(entry_mount, root) for root in blocked):
            continue
        dst_mount = dst_base + entry_mount[len(src_base) :]
        entry_dst = spelled_from(PathSpec.from_str_path(dst_mount), target)
        entry = spelled_from(PathSpec.from_str_path(entry_mount), src)
        try:
            # A directory meets a link at its name as the link itself,
            # where a file writes through it (GNU's lstat for a directory
            # source, coreutils 9.7).
            exists, is_dir = await entry_kind(stat, entry_dst)
            if is_dir:
                if keeper is not None:
                    keeper.dirs.append((entry, entry_dst))
                continue
            free = (
                not exists
                or await clear_for_directory(
                    policy, copies, stat, entry, entry_dst, errors, lines
                )
                is not None
            )
            if free:
                await strategy.mkdir(entry_dst)
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot create directory "
                f"'{entry_dst.raw_path}': {fs_strerror(exc)}"
            )
        else:
            if free:
                made.add(dst_mount)
                if keeper is not None:
                    await keeper.made_dir(entry, entry_dst)
                if lines is not None:
                    lines.append(
                        f"'{entry.raw_path}' -> '{entry_dst.raw_path}'"
                    )
                continue
        blocked.append(entry_mount)
    return blocked, made
