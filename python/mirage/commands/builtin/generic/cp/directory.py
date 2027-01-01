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

from mirage.commands.builtin.generic.cp.links import (
    link_in_the_way,
    link_mover,
)
from mirage.commands.builtin.generic.cp.messages import (
    copy_failed,
    debug_line,
    just_created_error,
    transfer_line,
    tree_lines,
)
from mirage.commands.builtin.generic.cp.overwrite import (
    holds_directory,
    onto_directory,
    overwrite_gate,
    removed_first,
)
from mirage.commands.builtin.generic.cp.run import CpRun
from mirage.commands.builtin.generic.cp.transfer import copy_entry
from mirage.commands.builtin.generic.cp.tree import (
    clear_for_directory,
    copy_entries,
    copy_tree_links,
    make_backup,
    mirror_dirs,
)
from mirage.commands.builtin.generic.cp.walk import files_of, within
from mirage.commands.builtin.utils.paths import spelled_from
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition, OperationNotSupportedError
from mirage.types import FileType, NativeCopy, PathSpec, PrimitiveCopy
from mirage.utils.path import parent


async def copy_directory(
    run: CpRun,
    src: PathSpec,
    src_kind: FileType | None,
    target: PathSpec,
    target_exists: bool,
    target_is_dir: bool,
    into_itself: bool,
) -> None:
    """Copy one directory operand and everything below it.

    Args:
        run (CpRun): the line's copy.
        src (PathSpec): the directory.
        src_kind (FileType | None): what its stat answered.
        target (PathSpec): where it goes.
        target_exists (bool): whether something stands there.
        target_is_dir (bool): whether that is a directory.
        into_itself (bool): whether the target lies below the source, so
            the copy leaves its own new tree out.
    """
    if run.guards_created and run.key_of(target) in run.created:
        # As a file would be, but a directory is asked nothing.
        run.errors.append(just_created_error("cp", src, target))
        return
    # A whole-tree copy reads nothing here; any other copy goes file by
    # file, so the source's mount is asked before the destination is
    # touched. It cannot honor a merge's per-entry rules either (a Drive
    # copy adds a second entry of the same name, a Box one refuses the
    # tree), so only a fresh destination takes it.
    whole_tree = run.whole_trees and not into_itself and not target_exists
    if not whole_tree:
        await run.trees.admit(src, src_kind)
    if target_exists and not target_is_dir:
        freed = await clear_for_directory(
            run.policy,
            run.copies,
            run.stat,
            src,
            target,
            run.errors,
            run.announced,
        )
        if freed is None:
            return
        target = freed
    strategy = run.strategy
    if isinstance(strategy, PrimitiveCopy):
        await _copy_walked(run, strategy, src, src_kind, target, into_itself)
        return
    if whole_tree:
        if await _copied_whole(run, strategy, src, target):
            return
        await before_full_walk(
            run.dispatch, src, "cp", directory=src_kind is FileType.DIRECTORY
        )
    await _copy_found(run, strategy, src, target, into_itself)


async def _copy_walked(
    run: CpRun,
    strategy: PrimitiveCopy,
    src: PathSpec,
    src_kind: FileType | None,
    target: PathSpec,
    into_itself: bool,
) -> None:
    """Copy a tree entry by entry as its walk lists it.

    Args:
        run (CpRun): the line's copy.
        strategy (PrimitiveCopy): what reads and writes each entry.
        src (PathSpec): the directory.
        src_kind (FileType | None): what its stat answered.
        target (PathSpec): where it goes.
        into_itself (bool): whether the target lies below the source.
    """
    flags, copies = run.flags, run.copies
    entries, next_files = await run.trees.entries(src, src_kind, run.errors)
    if into_itself:
        entries = [
            (path, kind)
            for path, kind in entries
            if not within(path.virtual, target.virtual)
        ]
    if run.reads is not None and next_files is not None:
        run.reads([*files_of(entries), *next_files])
    left_out: list[str] = []
    await copy_entries(
        "cp",
        strategy,
        run.stat,
        src,
        target,
        entries,
        run.errors,
        policy=run.policy,
        lines=run.announced,
        copies=copies,
        blocked=left_out,
        keeper=run.keeper,
        aside=run.aside,
        remove_first=run.unlink,
        copied_lines=await debug_line(flags, strategy, run.stat, src),
        refuse_link=run.refuse_link,
        remove_refused=run.remove_refused,
        clone=run.clone,
    )
    if copies is not None:
        await copy_tree_links(
            copies,
            flags.dereference,
            src,
            target,
            run.errors,
            run.announced,
            run.policy,
            blocked=left_out,
            refuse_link=run.refuse_link,
            keeper=run.keeper,
            clone=run.clone,
        )


async def _copied_whole(
    run: CpRun, strategy: NativeCopy, src: PathSpec, target: PathSpec
) -> bool:
    """Copy a tree in one backend call, and return whether that settled it.

    Args:
        run (CpRun): the line's copy.
        strategy (NativeCopy): the backend's own copy.
        src (PathSpec): the directory.
        target (PathSpec): where it goes, a name nothing stands at.

    Returns:
        bool: False when the backend cannot copy this tree in one call,
        so its files are left to copy one by one.
    """
    if strategy.dir_copy is None:
        return False
    flags, copies = run.flags, run.copies
    tree = (
        await tree_lines(
            strategy,
            run.stat,
            src,
            target,
            src.virtual.rstrip("/"),
            target.virtual.rstrip("/"),
            flags,
        )
        if flags.verbose
        else []
    )
    try:
        await strategy.dir_copy(src, target)
    except OperationNotSupportedError:
        return False
    except OSError as exc:
        reason = fs_strerror(exc)
        if reason is None:
            raise
        run.errors.append(
            f"cp: cannot open directory '{src.raw_path}': {reason}"
            if getattr(exc, "filename", None) == src.virtual
            else f"cp: cannot create directory '{target.raw_path}': {reason}"
        )
        return True
    run.lines.extend(tree)
    if copies is not None:
        await copy_tree_links(
            copies,
            flags.dereference,
            src,
            target,
            run.errors,
            run.announced,
            run.policy,
            refuse_link=run.refuse_link,
            keeper=run.keeper,
        )
    return True


async def _copy_found(
    run: CpRun,
    strategy: NativeCopy,
    src: PathSpec,
    target: PathSpec,
    into_itself: bool,
) -> None:
    """Copy a tree with the backend's own copy of each file its search
    finds.

    Per-entry policy forfeits ``dir_copy``, as does a tree copy the
    dispatcher declines or the backend cannot make in one call, so the
    tree's directories are recreated here: a files-only pass would drop
    every directory that holds no files (GNU keeps them).

    Args:
        run (CpRun): the line's copy.
        strategy (NativeCopy): the backend's own copy.
        src (PathSpec): the directory.
        target (PathSpec): where it goes.
        into_itself (bool): whether the target lies below the source.
    """
    src_base = src.virtual.rstrip("/")
    dst_base = target.virtual.rstrip("/")
    # A directory the walk may not open is GNU's line; it is made at the
    # destination and the rest of the tree still copies.
    unreadable: list[str] = []
    blocked, made = await mirror_dirs(
        strategy,
        run.stat,
        src,
        target,
        src_base,
        dst_base,
        run.errors,
        run.policy,
        run.copies,
        into_itself,
        run.announced,
        unreadable,
        run.keeper,
    )
    files = await strategy.find(src, type="f", unreadable=unreadable)
    run.errors.extend(
        "cp: cannot access "
        f"'{spelled_from(PathSpec.from_str_path(root), src).raw_path}': "
        f"{posix_phrase(FsCondition.EACCES)}"
        for root in dict.fromkeys(unreadable)
    )
    for path in files:
        if into_itself and within(path, dst_base):
            continue
        if any(within(path, root) for root in blocked):
            continue
        landing = dst_base + path[len(src_base) :]
        await _copy_found_file(
            run,
            strategy,
            spelled_from(PathSpec.from_str_path(path), src),
            spelled_from(PathSpec.from_str_path(landing), target),
            made is not None and parent(landing) not in made,
        )
    if run.copies is not None:
        await copy_tree_links(
            run.copies,
            run.flags.dereference,
            src,
            target,
            run.errors,
            run.announced,
            run.policy,
            blocked=[PathSpec.from_str_path(root).virtual for root in blocked],
            refuse_link=run.refuse_link,
            keeper=run.keeper,
            clone=run.clone,
        )


async def _copy_found_file(
    run: CpRun,
    strategy: NativeCopy,
    src: PathSpec,
    target: PathSpec,
    in_standing_dir: bool,
) -> None:
    """Copy one file of a tree with the backend's own copy.

    Args:
        run (CpRun): the line's copy.
        strategy (NativeCopy): the backend's own copy.
        src (PathSpec): the file, spelled below its operand.
        target (PathSpec): where it goes.
        in_standing_dir (bool): whether its directory stood before this
            copy, so a directory may stand at the file's name.
    """
    errors, copies = run.errors, run.copies
    standing = await link_in_the_way(
        copies,
        src,
        target,
        run.refuse_link is not None or run.frees_names,
        run.announced,
    )
    if standing is not None:
        errors.append(standing)
        return
    if not await overwrite_gate(
        run.policy, run.stat, src, target, errors, copies
    ):
        return
    if in_standing_dir and await holds_directory(run.stat, target):
        errors.append(onto_directory("cp", src, target, run.flags.backup))
        return
    if run.refuse_link is not None and await run.refuse_link(src, target):
        return
    if run.clone is not None:
        await run.clone(src, target)
        return
    backup, ok = await make_backup(
        run.policy,
        link_mover(copies, target) or run.aside or strategy,
        run.stat,
        run.readdir,
        target,
        errors,
        copies,
        src,
    )
    if not ok:
        return
    if run.unlink is not None and not await removed_first(
        run.unlink, run.stat, target, errors, run.announced
    ):
        return
    if run.flags.verbose:
        run.lines.append(transfer_line(src, target, backup))
    if run.keeper is not None:
        await run.keeper.prepare(src, target)
    try:
        await copy_entry(strategy, copies, src, target)
    except FS_ERRORS as exc:
        errors.append(copy_failed("cp", src, target, exc))
        return
    run.lines.extend(await debug_line(run.flags, strategy, run.stat, src))
    if run.keeper is not None:
        await run.keeper.copied(src, target)
