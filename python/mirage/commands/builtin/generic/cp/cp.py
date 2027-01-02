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

from collections.abc import Callable, Iterable, Sequence
from dataclasses import replace
from functools import partial

from mirage.commands.builtin.generic.cp.attributes import (
    Keeper,
    attributes_only,
)
from mirage.commands.builtin.generic.cp.flags import after
from mirage.commands.builtin.generic.cp.linked import hard_link_refused
from mirage.commands.builtin.generic.cp.links import (
    rename_link,
    renamed,
    unlinked,
)
from mirage.commands.builtin.generic.cp.messages import stderr_of
from mirage.commands.builtin.generic.cp.operands import (
    dest_kind,
    parented_targets,
    split_operands,
    target_dir_error,
)
from mirage.commands.builtin.generic.cp.overwrite import (
    backup_displaces,
    dest_stat,
    forced,
    prompter,
    update_gates,
)
from mirage.commands.builtin.generic.cp.run import CpRun
from mirage.commands.builtin.generic.cp.source import copy_source
from mirage.commands.builtin.generic.cp.transfer import (
    attached_read,
    refuse_clone,
)
from mirage.commands.builtin.generic.cp.types import (
    CpFlags,
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.generic.cp.walk import SourceTrees, apart_sources
from mirage.commands.builtin.utils.copy import (
    backend_key_default,
    copy_targets,
)
from mirage.commands.builtin.utils.stream import attached_stat, is_stdin
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.usage import usage_hint
from mirage.context import session_umask
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import error_virtual_path, fs_strerror
from mirage.io.types import ByteSource, IOResult
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import (
    CopyDeref,
    CopyStrategy,
    FileStat,
    LineFacts,
    NativeMove,
    PathSpec,
    PrimitiveCopy,
    ReaddirFn,
    StatFn,
)
from mirage.view.types import MountRoot
from mirage.workspace.planner.walk import SiblingReads


async def cp_generic(
    paths: list[PathSpec],
    *,
    stat: StatFn,
    strategy: CopyStrategy,
    flags: CpFlags,
    backend_key: Callable[[PathSpec], str] | None = None,
    readdir: ReaddirFn | None = None,
    link_at: Callable[[PathSpec], FileStat | None] | None = None,
    copies: TransferLinks | None = None,
    stdin: ByteSource | None = None,
    dispatch: DispatchFn | None = None,
    umask: int | None = None,
    cwd: str = "/",
    device_of: Callable[[str], str] | None = None,
    duplicates: Callable[[PathSpec, PathSpec], bool] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    root_of: MountRoot | None = None,
    walker: Callable[[], tuple[ReaddirFn, StatFn]] | None = None,
    answers: Callable[[str, str], bool] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Copy sources to a destination, fanning out into a directory.

    ``NativeCopy`` uses backend ``copy``/``find`` operations for an efficient
    same-store copy. ``PrimitiveCopy`` handles cross-mount copies by walking
    via ``readdir``/``stat`` and applying ``mkdir`` or
    ``write(read(...))`` to each entry. ``--update``/``--backup``
    force the per-entry native loop (a whole-tree ``dir_copy`` cannot
    honor per-file decisions).

    Args:
        paths (list[PathSpec]): Source operands, plus the destination
            unless ``flags.target_dir`` carries it.
        stat (Callable): Stats a path; raises when missing.
        strategy (CopyStrategy): Complete native or primitive copy capability.
        flags (CpFlags): Parsed cp flags.
        backend_key (Callable | None): Maps a path to its backend storage key
            for the same-file and into-own-subtree guards; defaults to the
            normalized virtual path.
        readdir (ReaddirFn | None): Directory lister for backup version
            scans; the primitive strategy's own lister is used when None.
        link_at (Callable | None): The link standing at the name a
            destination was typed as, its own row, None where none stands
            (the router has followed the operand by the time cp runs);
            None outside a workspace.
        copies (TransferLinks | None): The namespace's links and the dispatcher
            that makes them, so a link is copied as a link where the
            policy says to; None outside a workspace, where no link can
            stand.
        stdin (ByteSource | None): where ``-i`` reads its answers.
        dispatch (DispatchFn | None): the command's dispatcher, which
            lets a source's mount refuse a tree copied file by file;
            None outside a workspace.
        umask (int | None): the session's creation mask, which a new
            copy's mode is under; the current session's when None.
        cwd (str): the working directory a typed ``--parents`` prefix
            resolves against.
        device_of (Callable[[str], str] | None): the mount a path lives
            on, which a ``-l`` link cannot leave; None where one mount
            holds every path.
        duplicates (Callable | None): whether a source's mount copies it to
            its target by itself, so nothing reads it; None where every
            source may be read.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files a copy that skips none is about to read, in order.
        concurrent_reads (Callable[[str], int] | None): how many folders
            the mount serving a path lists at once, and how many sources
            it is asked for together.
        root_of (MountRoot | None): the mount serving a path; None where
            one serves every source.
        walker (Callable[[], tuple[ReaddirFn, StatFn]] | None): the listing
            and the stat one walk of a source's tree takes (``subtree_walk``);
            None walks with the strategy's own.
        answers (Callable[[str, str], bool] | None): whether a mount has
            its own walk guard. Without that information a dispatched
            walk waits for its turn.

    Returns:
        tuple[ByteSource | None, IOResult]: Verbose output, with
        per-source coreutils errors on stderr and exit code 1
        when any source failed.
    """
    key_of = backend_key if backend_key is not None else backend_key_default
    try:
        sources, dst = split_operands(
            "cp", paths, flags.target_dir, flags.no_target_dir
        )
    except UsageError as refused:
        raise after(flags.warnings, refused) from refused
    if (
        isinstance(strategy, PrimitiveCopy)
        and flags.dereference is not CopyDeref.NEVER
        and any(is_stdin(src, dash=False) for src in sources)
    ):
        # A source naming standard input copies what the descriptor has
        # open, its bytes read off the descriptor, never store to store.
        stat = partial(attached_stat, stat, stdin)
        strategy = replace(
            strategy,
            read=partial(attached_read, strategy.read, stdin),
            copy=None,
        )
    following = partial(dest_stat, stat, copies)
    if flags.target_dir is not None:
        err = await target_dir_error("cp", following, dst)
        if err is not None:
            return None, IOResult(
                stderr=stderr_of([*flags.warnings, err]), exit_code=1
            )
        dst_is_dir = True
        dst_exists = True
        dst_err = None
    elif flags.no_target_dir:
        dst_is_dir = False
        dst_exists = True
        dst_err = None
    else:
        dst_exists, dst_is_dir, dst_err = await dest_kind(following, dst)
    if flags.parents and not dst_is_dir:
        return None, IOResult(
            stderr=stderr_of(
                [
                    *flags.warnings,
                    "cp: with --parents, the destination must be a directory",
                    usage_hint("cp"),
                ]
            ),
            exit_code=1,
        )
    if readdir is None and isinstance(strategy, PrimitiveCopy):
        readdir = strategy.readdir
    if (
        not isinstance(strategy, PrimitiveCopy)
        or flags.no_clobber
        or flags.interactive
        or update_gates(flags.update)
        or flags.link
        or flags.attributes_only
        or flags.reflink == "always"
    ):
        reads = None
    kept = flags.preserve & {"mode", "ownership", "timestamps", "xattr"}
    keeper = (
        Keeper(
            kept,
            stat,
            dispatch,
            session_umask() if umask is None else umask,
            flags.default_mode,
        )
        if dispatch is not None
        else None
    )
    cloning = (
        flags.reflink == "always"
        and not flags.attributes_only
        and flags.link is None
    )
    if flags.attributes_only and dispatch is not None:
        strategy = attributes_only(strategy, stat, dispatch)
        if copies is not None:
            # What the relay copies where a link leads off the copy's
            # mount moves no bytes either; a backup still copies them.
            copies = replace(
                copies,
                content=attributes_only(
                    copies.relay, copies.relay_stat, dispatch
                ),
            )
    # A backup under --attributes-only renames the destination aside, so
    # the copy then makes a new empty file: copying it
    # would go through the strategy, which moves no bytes.
    aside = (
        NativeMove(rename=partial(rename_link, copies))
        if flags.attributes_only and copies is not None
        else None
    )
    unlink = (
        partial(unlinked, dispatch)
        if flags.remove_destination and dispatch is not None
        else None
    )
    errors: list[str] = list(flags.warnings)
    accepted: list[str] = []
    policy = TransferPolicy(
        cmd_name="cp",
        no_clobber=flags.no_clobber,
        update=flags.update,
        backup=flags.backup,
        suffix=flags.suffix,
        ask=(
            prompter("cp", stdin, errors, accepted)
            if flags.interactive
            else None
        ),
        rename=partial(renamed, dispatch) if dispatch is not None else None,
    )
    whole_trees = (
        not isinstance(strategy, PrimitiveCopy)
        and strategy.dir_copy is not None
        and not (
            flags.no_clobber
            or flags.interactive
            or update_gates(flags.update)
            or backup_displaces(flags.backup)
            or (keeper is not None and keeper.per_entry)
            or unlink is not None
            or cloning
        )
    )
    lines: list[str] = []
    announced = lines if flags.verbose else None
    remove_refused = (
        partial(forced, dispatch, announced)
        if flags.force and dispatch is not None
        else None
    )
    refuse_link = (
        partial(
            hard_link_refused,
            flags,
            device_of,
            stat,
            unlink,
            partial(unlinked, dispatch) if dispatch is not None else None,
            errors,
            announced,
        )
        if flags.link == "hard"
        else None
    )
    clone = (
        partial(
            refuse_clone,
            device_of,
            policy,
            stat,
            readdir,
            dispatch,
            unlink,
            remove_refused,
            copies,
            errors,
            announced,
        )
        if cloning
        else None
    )
    guards_created = not (
        flags.no_clobber
        or update_gates(flags.update)
        or flags.backup == "numbered"
    )
    try:
        pairs = (
            parented_targets(sources, dst)
            if flags.parents
            else copy_targets(
                sources, dst, dst_is_dir, dst_exists, dst_err, dotdot="."
            )
        )
    except FS_ERRORS as refused:
        if not flags.warnings:
            raise
        # What the options earned comes before the target's refusal.
        said = f"cp: {error_virtual_path(refused)}: {fs_strerror(refused)}"
        return None, IOResult(
            stderr=stderr_of([*flags.warnings, said]), exit_code=1
        )
    if reads is not None and not flags.recursive:
        reads(
            src
            for src, target in pairs
            if key_of(src) != key_of(target)
            and not (duplicates is not None and duplicates(src, target))
        )
    # A copy made earlier on the line may land on a later source, so that
    # one is asked for in its turn. A backup and --parents make names besides
    # the targets, so under them every source is.
    links = copies.links if copies is not None else None
    together, whole = (
        ([], [])
        if flags.parents or backup_displaces(flags.backup)
        else apart_sources(pairs, links, key_of)
    )
    look = partial(
        dest_stat,
        SiblingReads(concurrent_reads).stats(stat, together, root_of=root_of),
        copies,
    )

    def own_walk() -> tuple[ReaddirFn, StatFn]:
        assert isinstance(strategy, PrimitiveCopy)
        return strategy.readdir, stat

    # A mount's own guard can refuse a tree. Ask it in operand order
    # before starting any later walk. On other mounts the dispatcher's
    # walk-limit checks themselves list the trees, and can run together.
    ahead = (
        [
            src
            for src in whole
            if dispatch is None
            or (
                answers is not None
                and not answers(src.virtual, "before_full_walk")
            )
        ]
        if flags.recursive and isinstance(strategy, PrimitiveCopy)
        else []
    )
    trees = SourceTrees(
        walker or own_walk,
        look,
        lambda src, directory: before_full_walk(
            dispatch, src, "cp", directory=directory
        ),
        links,
        ahead,
        concurrent_reads,
        root_of,
    )
    run = CpRun(
        flags=flags,
        strategy=strategy,
        stat=stat,
        following=following,
        readdir=readdir,
        key_of=key_of,
        policy=policy,
        trees=trees,
        dst=dst,
        dst_kind=(dst_exists, dst_is_dir, dst_err),
        cwd=cwd,
        stdin=stdin,
        link_at=link_at,
        copies=copies,
        dispatch=dispatch,
        device_of=device_of,
        keeper=keeper,
        aside=aside,
        unlink=unlink,
        remove_refused=remove_refused,
        refuse_link=refuse_link,
        clone=clone,
        reads=reads,
        frees_names=backup_displaces(flags.backup) or unlink is not None,
        whole_trees=whole_trees,
        guards_created=guards_created,
        errors=errors,
        warned=len(flags.warnings),
        lines=lines,
        announced=announced,
    )
    for src, target in pairs:
        await copy_source(run, src, target)
    if keeper is not None:
        await keeper.finish()
    output = "\n".join(lines) + "\n" if lines else None
    return encode_text(output) if output else None, IOResult(
        stderr=stderr_of(errors),
        exit_code=1 if len(errors) > run.warned + len(accepted) else 0,
    )


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A cp line reads below its sources when it copies recursively
    (``-r``, ``-R``, ``-a``), and copies into the directory ``-t`` names
    if it names one.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(
        reads_subtree=any(
            fl.as_bool(dest) for dest in ("recursive", "archive")
        ),
        move_target=fl.as_str("target_directory"),
    )
