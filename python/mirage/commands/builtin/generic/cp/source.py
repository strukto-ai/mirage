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

from dataclasses import replace
from functools import partial

from mirage.commands.builtin.constants import STAT_REFUSALS
from mirage.commands.builtin.generic.cp.directory import copy_directory
from mirage.commands.builtin.generic.cp.linked import symlinked, symlinked_tree
from mirage.commands.builtin.generic.cp.links import link_name, rename_link
from mirage.commands.builtin.generic.cp.messages import (
    copy_failed,
    debug_line,
    into_itself_error,
    just_created_error,
    overwrite_type_error,
    same_file_error,
    special_file_error,
    transfer_line,
    type_mismatch_error,
)
from mirage.commands.builtin.generic.cp.operands import (
    dest_kind,
    slash_refuses_file,
)
from mirage.commands.builtin.generic.cp.overwrite import (
    backup_displaces,
    onto_directory,
    overwrite_gate,
    removed_first,
    repeated_source,
)
from mirage.commands.builtin.generic.cp.run import CpRun
from mirage.commands.builtin.generic.cp.transfer import (
    copy_entry,
    refuse_clone,
    removed_for_retry,
    transfer_file,
)
from mirage.commands.builtin.generic.cp.tree import (
    made_parents,
    make_backup,
    make_link,
)
from mirage.commands.builtin.generic.cp.types import TransferLinks
from mirage.commands.builtin.utils.backup import backup_target
from mirage.commands.builtin.utils.links import (
    name_location,
    stdin_link,
    typed_link,
)
from mirage.commands.builtin.utils.paths import followed_target
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.types import (
    LINK_TARGET_KEY,
    CopyDeref,
    CopyStrategy,
    FileStat,
    FileType,
    NativeMove,
    PathSpec,
    PrimitiveCopy,
)
from mirage.utils.path import resolve_path


async def copy_source(run: CpRun, src: PathSpec, target: PathSpec) -> None:
    """Copy one source of a cp line, or report what kept it from its target.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the source operand.
        target (PathSpec): where it goes: the destination operand, or a
            name inside it.
    """
    flags, copies, errors = run.flags, run.copies, run.errors
    if copies is not None and flags.dereference is CopyDeref.NEVER:
        # /dev/stdin is Linux's link to the descriptor, which no store
        # holds, so the policy copies it as it does a namespace link.
        link = typed_link(copies.links, src, copies.cwd) or stdin_link(
            src, run.stdin
        )
        if link is not None:
            await _copy_link(run, copies, src, target, link)
            return
    src_kind, src_err = await run.trees.kind(src)
    if src_err is not None:
        errors.append(
            f"cp: cannot stat '{src.raw_path}': {posix_phrase(src_err)}"
        )
        return
    src_is_dir = src_kind == FileType.DIRECTORY
    if src_is_dir and not flags.recursive:
        errors.append(
            f"cp: -r not specified; omitting directory '{src.raw_path}'"
        )
        return
    if flags.parents and not await made_parents(
        run.strategy,
        run.stat,
        src,
        run.dst,
        run.cwd,
        errors,
        run.announced,
        run.keeper,
    ):
        return
    if (
        flags.no_target_dir
        and not src_is_dir
        and target.walk_error is not None
        and target.raw_path == ""
    ):
        # Under -T, GNU stats an empty destination as the directory it
        # is typed in, which a file cannot overwrite (coreutils 9.7).
        # A directory source it merges into the working directory;
        # mirage refuses that at the create, since reading the empty
        # name as the working directory is what `walk_error` is for.
        errors.append(type_mismatch_error("cp", src, target, False))
        return
    if flags.link is not None and copies is not None and not src_is_dir:
        # A link or a hard link is made at the name, so a link standing
        # there is a taken name rather than what it leads to.
        target = link_name(copies, target) or target
    same_file = _is_same_file(run, src, target, src_is_dir)
    if same_file and not (
        copies is not None
        and run.frees_names
        and link_name(copies, target) is not None
    ):
        await _copy_onto_itself(run, src, target, src_kind)
        return
    # GNU copies a directory into its own subtree too: everything but
    # the new copy itself, before it says it could not (cp -r d d).
    into_itself = flags.recursive and run.key_of(target).startswith(
        run.key_of(src) + "/"
    )
    if flags.link == "symbolic" and run.dispatch is not None:
        if not src_is_dir:
            await symlinked(
                run.dispatch,
                run.stat,
                src,
                target,
                flags,
                run.policy,
                copies,
                errors,
                run.announced,
            )
            return
        if run.readdir is not None:
            await symlinked_tree(
                run.dispatch,
                run.stat,
                run.readdir,
                src,
                target,
                flags,
                run.policy,
                copies,
                errors,
                run.announced,
            )
            if into_itself:
                errors.append(into_itself_error(src, target))
            return
    landing = await _landing(run, src, src_is_dir, target)
    if landing is None:
        return
    target, target_exists, target_is_dir = landing
    key = run.key_of(src)
    repeat = repeated_source(
        run.first_copy.get(key), src, target, src_is_dir, flags, run.key_of
    )
    if repeat is not None:
        errors.append(repeat[0])
        run.warned += repeat[1]
        return
    run.first_copy.setdefault(key, target)
    if into_itself:
        errors.append(into_itself_error(src, target))
    if flags.recursive and src_is_dir:
        await copy_directory(
            run,
            src,
            src_kind,
            target,
            target_exists,
            target_is_dir,
            into_itself,
        )
    else:
        await _copy_file(run, src, src_kind, target, target_is_dir, same_file)


async def _copy_link(
    run: CpRun,
    copies: TransferLinks,
    src: PathSpec,
    target: PathSpec,
    link: FileStat,
) -> None:
    """Copy a source that is a link as the link it is.

    The router followed the operand, but the policy copies the link
    itself, whatever it leads to (coreutils 9.7). Onto a destination that
    is no directory the link replaces the name as typed, never what a link
    standing there leads to.

    Args:
        run (CpRun): the line's copy.
        copies (TransferLinks): the namespace's links.
        src (PathSpec): the source operand.
        target (PathSpec): where it goes.
        link (FileStat): the link standing at the source's name.
    """
    errors = run.errors
    named = resolve_path(src.raw_path, copies.cwd)
    landing = (
        target.virtual
        if target is not run.dst
        else resolve_path(run.dst.raw_path, copies.cwd)
    )
    if named == landing:
        errors.append(same_file_error("cp", src, target))
        return
    repeat = repeated_source(
        run.first_link.get(named), src, target, False, run.flags, run.key_of
    )
    if repeat is not None:
        errors.append(repeat[0])
        run.warned += repeat[1]
        return
    run.first_link.setdefault(named, target)
    if await _just_created(run, src, target):
        return
    if await make_link(
        copies,
        replace(PathSpec.from_str_path(named), raw_path=src.raw_path),
        replace(PathSpec.from_str_path(landing), raw_path=target.raw_path),
        str(link.extra.get(LINK_TARGET_KEY) or ""),
        run.policy,
        errors,
        run.announced,
        run.refuse_link,
    ):
        run.created.add(run.key_of(target))


async def _just_created(run: CpRun, src: PathSpec, target: PathSpec) -> bool:
    """Whether a file this line made stands at the target, which refuses
    the source.

    ``-i`` asks first: GNU only meets the just-created rule once the
    answer says to replace.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the source.
        target (PathSpec): where it goes.
    """
    if not run.guards_created or run.key_of(target) not in run.created:
        return False
    if run.policy.ask is None or await run.policy.ask(target):
        run.errors.append(just_created_error("cp", src, target))
    return True


def _is_same_file(
    run: CpRun, src: PathSpec, target: PathSpec, src_is_dir: bool
) -> bool:
    """Whether a source and its target are one file. The router followed
    the destination operand, but a name appended inside a directory can
    itself link back to the source.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the source.
        target (PathSpec): where it goes.
        src_is_dir (bool): whether the source is a directory.
    """
    if run.key_of(src) == run.key_of(target):
        return True
    return (
        target is not run.dst
        and not src_is_dir
        and run.flags.link is None
        and run.copies is not None
        and run.copies.links.stat_at(target.virtual) is not None
        and followed_target(target, run.copies.links.resolve) == src.virtual
    )


async def _copy_onto_itself(
    run: CpRun, src: PathSpec, target: PathSpec, src_kind: FileType | None
) -> None:
    """Answer a source that is its own target.

    A file is already its own hard link (coreutils 9.7: ``cp -l f f`` says
    nothing). ``-n`` and ``--update=none`` skip the name before it is
    compared, and ``--update=none-fail`` refuses it.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the source.
        target (PathSpec): the same file.
        src_kind (FileType | None): what its stat answered.
    """
    flags, errors = run.flags, run.errors
    if flags.no_clobber or flags.update in ("none", "none-fail"):
        await overwrite_gate(run.policy, run.stat, src, target, errors)
    elif (
        flags.force
        and flags.backup is not None
        and backup_displaces(flags.backup)
        and flags.link is None
        and src_kind == FileType.FILE
        and src.raw_path == target.raw_path
        and target is run.dst
    ):
        await _back_up_in_place(run, src, flags.backup)
    elif flags.link != "hard" or src_kind == FileType.DIRECTORY:
        errors.append(same_file_error("cp", src, target))


async def _back_up_in_place(run: CpRun, src: PathSpec, control: str) -> None:
    """Back up a file named as its own destination.

    The manual's special case: with ``--force`` and ``--backup``, a regular
    file named as its own destination is backed up, a copy, since the file
    stays where it is. Only the name typed twice is: one reached through a
    directory is the same file. ``--reflink=always`` wants that copy cloned
    too.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the file.
        control (str): the canonical backup control.
    """
    copies, errors = run.copies, run.errors
    if run.clone is None:
        backup, ok = await make_backup(
            replace(run.policy, rename=None),
            run.strategy,
            run.stat,
            run.readdir,
            src,
            errors,
            copies,
        )
        if ok and backup is not None and run.flags.verbose:
            run.lines.append(transfer_line(src, backup, None))
        return
    try:
        backup_at = await backup_target(
            copies.relay.readdir if copies is not None else run.readdir,
            src,
            control,
            run.flags.suffix,
        )
    except FS_ERRORS as exc:
        errors.append(
            f"cp: cannot backup '{src.raw_path}': {fs_strerror(exc)}"
        )
        return
    if backup_at is not None:
        await refuse_clone(
            run.device_of,
            replace(run.policy, backup=None),
            run.stat,
            run.readdir,
            run.dispatch,
            None,
            run.remove_refused,
            copies,
            errors,
            run.announced,
            src,
            backup_at,
        )


async def _landing(
    run: CpRun, src: PathSpec, src_is_dir: bool, target: PathSpec
) -> tuple[PathSpec, bool, bool] | None:
    """Where a source lands, whether something stands there, and whether
    that is a directory; None where the target cannot take it, reported.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the source.
        src_is_dir (bool): whether it is a directory.
        target (PathSpec): where it goes.
    """
    flags, copies, errors = run.flags, run.copies, run.errors
    if not flags.no_target_dir and target.virtual == run.dst.virtual:
        exists, is_dir, refused = run.dst_kind
    else:
        exists, is_dir, refused = await dest_kind(run.following, target)
    if refused is not None and refused in STAT_REFUSALS:
        errors.append(
            f"cp: cannot stat '{target.raw_path}': {posix_phrase(refused)}"
        )
        return None
    # The create fails on the absent parent before the slash matters,
    # so a chain verdict keeps its ENOENT (`cp f deep/missing/`).
    if slash_refuses_file(target, exists, src_is_dir):
        refused = refused or FsCondition.ENOTDIR
    if refused is not None:
        noun = "directory" if src_is_dir else "regular file"
        # GNU announces a file before the create this refuses; a
        # directory's line waits for its mkdir.
        if flags.verbose and not src_is_dir:
            run.lines.append(transfer_line(src, target, None))
        errors.append(
            f"cp: cannot create {noun} '{target.raw_path}': "
            f"{posix_phrase(refused)}"
        )
        return None
    if src_is_dir and (copies is None or not backup_displaces(flags.backup)):
        # A directory onto a non-directory is refused before any gate,
        # unless a backup moves the entry aside; a file a directory stands
        # in the way of waits for the gates.
        mismatch = overwrite_type_error(
            "cp", src, src_is_dir, target, exists, is_dir
        )
        if mismatch is not None:
            errors.append(mismatch)
            return None
    if exists:
        return target, exists, is_dir
    if copies is not None and not src_is_dir and run.frees_names:
        # A backup moves, and --remove-destination removes, a dangling
        # link itself, and the copy then lands at its name.
        displaced = link_name(copies, target)
        if displaced is not None:
            return displaced, exists, is_dir
    if (
        flags.link != "hard"
        and run.link_at is not None
        and run.link_at(target) is not None
    ):
        # A dangling link: the stat followed it to nothing, but the
        # name is taken. The reference will not create the file it
        # points at (POSIX would), and the link is a non-directory
        # to a tree. A hard link meets the taken name instead.
        if src_is_dir:
            errors.append(type_mismatch_error("cp", src, target, True))
            return None
        if flags.verbose:
            run.lines.append(transfer_line(src, target, None))
        errors.append(
            f"cp: not writing through dangling symlink '{target.raw_path}'"
        )
        return None
    return target, exists, is_dir


async def _copy_file(
    run: CpRun,
    src: PathSpec,
    src_kind: FileType | None,
    target: PathSpec,
    target_is_dir: bool,
    same_file: bool,
) -> None:
    """Copy one file operand.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the file.
        src_kind (FileType | None): what its stat answered.
        target (PathSpec): where it goes.
        target_is_dir (bool): whether a directory stands there.
        same_file (bool): whether the target is a link to the source.
    """
    flags, copies, errors = run.flags, run.copies, run.errors
    if await _just_created(run, src, target):
        return
    if not await overwrite_gate(
        run.policy, run.stat, src, target, errors, copies
    ):
        return
    if target_is_dir:
        errors.append(onto_directory("cp", src, target, flags.backup))
        return
    refusal = (
        special_file_error("cp", src_kind, target) if flags.recursive else None
    )
    if refusal is not None:
        if flags.verbose:
            run.lines.append(transfer_line(src, target, None))
        errors.append(refusal)
        return
    copier: CopyStrategy = run.strategy
    mover: CopyStrategy | NativeMove = run.aside or run.strategy
    source_name = None
    # A backup moves, and --remove-destination removes, a link
    # standing at the name rather than what it leads to.
    if copies is not None and (
        run.policy.backup is not None or run.unlink is not None
    ):
        linked = link_name(copies, target)
        if linked is not None:
            target = linked
            if (
                same_file
                and flags.link is None
                and (
                    run.clone is None
                    or name_location(copies.links, src, copies.cwd)
                    == target.virtual
                )
            ):
                source_name = PathSpec.from_str_path(
                    src.raw_path, cwd=copies.cwd
                )
            mover = NativeMove(rename=partial(rename_link, copies))
            if copies.owns is not None and not copies.owns(target.virtual):
                copier = copies.content or copies.relay
    if run.refuse_link is not None and await run.refuse_link(src, target):
        return
    if run.clone is not None and source_name is None:
        await run.clone(src, target)
        run.lines.extend(await debug_line(flags, copier, run.stat, src))
        return
    backup, ok = await make_backup(
        run.policy, mover, run.stat, run.readdir, target, errors, copies, src
    )
    if not ok:
        return
    if run.unlink is not None and not await removed_first(
        run.unlink, run.stat, target, errors, run.announced
    ):
        return
    if flags.verbose:
        run.lines.append(transfer_line(src, target, backup))
    # Moving the link can also remove the name cp opens for reading.
    # Recheck that spelling, including a chain through the moved link.
    if (
        source_name is not None
        and copies is not None
        and followed_target(source_name, copies.links.resolve)
        == target.virtual
    ):
        await _name_moved_away(run, copies, src, target, backup)
        return
    if run.keeper is not None:
        await run.keeper.prepare(src, target)
    if not await _bytes_copied(run, copier, src, target):
        return
    run.lines.extend(await debug_line(flags, copier, run.stat, src))
    if run.keeper is not None:
        await run.keeper.copied(src, target)
    run.created.add(run.key_of(target))


async def _name_moved_away(
    run: CpRun,
    copies: TransferLinks,
    src: PathSpec,
    target: PathSpec,
    backup: PathSpec | None,
) -> None:
    """Report a source whose own name the backup moved, and move it back.

    Args:
        run (CpRun): the line's copy.
        copies (TransferLinks): the namespace's links.
        src (PathSpec): the source.
        target (PathSpec): the name the link stood at.
        backup (PathSpec | None): where it went; None where it was
            removed.
    """
    run.errors.append(
        f"cp: cannot open '{src.raw_path}' for reading: "
        f"{posix_phrase(FsCondition.ENOENT)}"
    )
    if backup is None:
        return
    try:
        await rename_link(copies, backup, target)
    except FS_ERRORS as exc:
        run.errors.append(
            f"cp: cannot restore backup '{backup.raw_path}': "
            f"{fs_strerror(exc)}"
        )
        return
    if run.flags.verbose:
        run.lines.append(
            f"'{backup.raw_path}' -> '{target.raw_path}' (unbackup)"
        )


async def _bytes_copied(
    run: CpRun, copier: CopyStrategy, src: PathSpec, target: PathSpec
) -> bool:
    """Copy a file's bytes, once more under ``-f`` after a target that
    would not open is removed, and return whether they arrived.

    Args:
        run (CpRun): the line's copy.
        copier (CopyStrategy): what copies them.
        src (PathSpec): the file.
        target (PathSpec): where it goes.
    """
    errors = run.errors
    if isinstance(copier, PrimitiveCopy):
        return await transfer_file(
            copier, src, target, "cp", errors, run.remove_refused
        )
    try:
        await copy_entry(copier, run.copies, src, target)
    except FS_ERRORS as exc:
        theirs = getattr(exc, "filename", None) == src.virtual
        if not await removed_for_retry(
            run.remove_refused,
            target,
            None if theirs else exc,
            "cp",
            errors,
            [copy_failed("cp", src, target, exc)],
        ):
            return False
        try:
            await copy_entry(copier, run.copies, src, target)
        except FS_ERRORS as again:
            errors.append(copy_failed("cp", src, target, again))
            return False
    return True
