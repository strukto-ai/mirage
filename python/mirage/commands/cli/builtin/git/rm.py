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

import asyncio
from collections.abc import Sequence, Set
from dataclasses import dataclass, replace

from dulwich.index import IndexEntry

from mirage.commands.cli.builtin.git.changes import (
    ADDED,
    DELETED,
    MODIFIED,
    TYPE_CHANGED,
    embedded_change,
    head_entries,
    work_changes,
)
from mirage.commands.cli.builtin.git.constants import (
    GIT_DIR,
    GITLINK,
    IGNORE_NONE,
)
from mirage.commands.cli.builtin.git.discover import follow_gitfile
from mirage.commands.cli.builtin.git.embedded import embedded_location
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    NoPathspecRemoveError,
    NotRecursiveError,
    PathspecError,
    RemovalRefusedError,
    RemovePathError,
    SparsePathsError,
    SubmoduleLinkError,
)
from mirage.commands.cli.builtin.git.index_file import (
    assumed,
    intent_to_add,
    read_index,
    write_index,
)
from mirage.commands.cli.builtin.git.io import (
    blocking_ancestor,
    is_link,
    lstat,
    read_names,
    refuse_mount,
    remove_empty_parents,
    remove_file,
    remove_tree,
    stat_of,
)
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    goes_into,
    left_out,
    matched,
    path_base,
    pathspec_patterns,
    pathspec_selects,
    repo_relative,
    stem_of,
    visible_entries,
)
from mirage.commands.cli.builtin.git.restore import refuse_ruled_under
from mirage.commands.cli.builtin.git.seen import check_rules, ruled_under
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.submodules import (
    absorb,
    accounted,
    check_modules,
    edit_section,
    stage_modules,
    submodules,
)
from mirage.commands.cli.builtin.git.tree import Tree
from mirage.commands.cli.builtin.git.types import (
    IndexState,
    PathPattern,
    RepoLocation,
    WorkTree,
)
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
)
from mirage.commands.cli.builtin.git.worktree import UNTRACKED_NO, scan
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileType, PathSpec
from mirage.workspace.files import Files

UNSTAGED_MODULES = (
    "please stage your changes to .gitmodules or stash them to proceed"
)


@dataclass(frozen=True, slots=True)
class RmFlags:
    """The parsed shape of a ``git rm`` invocation.

    Args:
        recursive (bool): ``-r``, allow a directory operand.
        cached (bool): ``--cached``, unstage only and keep the file.
        force (bool): ``-f``, remove even over uncommitted changes.
        quiet (bool): ``-q``, print no ``rm`` line per path.
        ignore_unmatch (bool): ``--ignore-unmatch``, an operand naming
            nothing is not an error.
        sparse (bool): ``--sparse``, remove skip-worktree entries too.
    """

    recursive: bool
    cached: bool
    force: bool
    quiet: bool
    ignore_unmatch: bool
    sparse: bool = False


def parse_flags(fl: FlagView) -> RmFlags:
    """Read the raw rm flag kwargs into a frozen struct.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    return RmFlags(
        recursive=fl.as_bool("r"),
        cached=fl.as_bool("cached"),
        force=fl.as_bool("force"),
        quiet=fl.as_bool("quiet"),
        ignore_unmatch=fl.as_bool("ignore_unmatch"),
        sparse=fl.as_bool("sparse"),
    )


def select(
    patterns: Sequence[PathPattern],
    tracked: set[str],
    flags: RmFlags,
    skipped: Set[str] = frozenset(),
) -> list[str]:
    """Which tracked paths the pathspecs remove, in index order.

    Every pathspec is checked before anything is removed, which is git's
    order too: a line with one bad pathspec removes nothing. A directory
    is refused without ``-r`` rather than expanded, a wildcard that
    crosses one is not, and a pathspec that names nothing tracked is a
    fatal unless ``--ignore-unmatch`` says otherwise. An untracked file
    is "nothing tracked": git has nothing to remove it from.

    Args:
        patterns (Sequence[PathPattern]): the pathspecs.
        tracked (set[str]): repository-relative paths the index holds.
        flags (RmFlags): the parsed flags.
        skipped (Set[str]): the ones with a skip-worktree entry, which
            stay.
    """
    selected: set[str] = set()
    for pattern in patterns:
        if pattern.exclude:
            continue
        hits = matched(tracked, pattern)
        if not hits and not flags.ignore_unmatch:
            raise PathspecError(pattern.typed)
        hits -= skipped
        if not flags.recursive and any(
            goes_into(path, pattern) for path in hits
        ):
            raise NotRecursiveError(pattern.typed)
        selected |= hits
    return sorted(path for path in selected if not left_out(path, patterns))


def _listed(
    state: IndexState, patterns: Sequence[PathPattern], selected: list[str]
) -> list[tuple[str, bool]]:
    """The selected paths as ``rm`` goes through them, each with whether it
    is a submodule: an unmerged one once for each of its stages, or for the
    first alone where a pathspec spells it (git 2.50.1).

    Args:
        state (IndexState): the index.
        patterns (Sequence[PathPattern]): the pathspecs.
        selected (list[str]): the paths, in index order.
    """
    spelled = {pattern.path for pattern in patterns if not pattern.exclude}
    found: list[tuple[str, bool]] = []
    for path in selected:
        key = encode_text(path)
        stages = state.conflicts.get(key)
        held = (
            [state.entries[key]]
            if stages is None
            else [stages.ancestor, stages.this, stages.other]
        )
        kinds = [entry.mode == GITLINK for entry in held if entry is not None]
        found += [(path, k) for k in (kinds[:1] if path in spelled else kinds)]
    return found


async def shadowed(
    vfs: Files,
    worktree: PathSpec,
    paths: list[str],
    missing: dict[str, str],
) -> set[str]:
    """Which absent paths a link above them is only hiding.

    git lstats a tracked path to decide whether it still has local work
    to lose, and that lstat resolves every component above the file, so
    a symlink standing where a directory was does not hide the file: it
    points the check at whatever lies at the other end, which is some
    other file entirely and therefore a local change. The walk answers
    the opposite way on purpose, because git's own diff refuses to
    follow a leading link and reports the path deleted, which is why
    ``git status`` says ``D`` here and ``git rm`` still refuses.
    Nothing is compared: two files agreeing byte for byte are still two
    files, and git refuses that case too. Pinned against git 2.50.1.

    Args:
        vfs (Files): the session's files.
        worktree (PathSpec): absolute virtual path of the working tree root.
        paths (list[str]): the selected paths that hold an index entry.
        missing (dict[str, str]): what the walk said about each path.
    """
    found: set[str] = set()
    for path in paths:
        if missing.get(path) != DELETED:
            continue
        if await blocking_ancestor(vfs, worktree, path) is None:
            continue
        if await vfs.exists(worktree.join(path)):
            found.add(path)
    return found


async def submodule_change(
    vfs: Files, location: RepoLocation, path: str, entry: IndexEntry
) -> str | None:
    """What would be lost with a submodule's folder: anything in it that is
    not in the commit the index records, whatever the settings that quiet
    ``status`` say, and all of it where that cannot be told. An empty
    folder holds nothing to lose.

    A ``.git`` folder is a change in itself, since the history in it would
    go too. Pinned against git 2.50.1, except that git does not see new
    commits in a repository whose ``.git`` folder the same line has moved;
    here they are refused as in any other.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        path (str): the submodule, repository-relative.
        entry (IndexEntry): its index entry.
    """
    folder = location.worktree.join(path)
    info = await lstat(vfs, folder)
    if info is None:
        return DELETED
    if info.type is not FileType.DIRECTORY:
        return TYPE_CHANGED
    own = await stat_of(vfs, folder.join(GIT_DIR))
    if own is None:
        return MODIFIED if await read_names(vfs, folder) else None
    if own.type is FileType.DIRECTORY:
        return MODIFIED
    try:
        inner = await embedded_location(vfs, folder)
        if inner is None or not await accounted(vfs, inner):
            return MODIFIED
        change = await embedded_change(
            vfs, location.worktree, path, entry.sha, IGNORE_NONE
        )
    except GitError:
        return MODIFIED
    return MODIFIED if change is not None else None


async def refuse_lost_work(
    vfs: Files,
    location: RepoLocation,
    tree: Tree,
    entries: dict[bytes, IndexEntry],
    found: WorkTree,
    paths: list[str],
    cached: bool,
) -> None:
    """Refuse a removal that would throw away uncommitted work.

    git's own three-way test per path: whether the index differs from
    HEAD, and whether the working tree differs from the index. A path
    that differs both ways is refused outright; one that differs one
    way is refused unless ``--cached`` keeps the file. A file already
    gone from the working tree has no local change to lose, which is
    what makes ``git rm <deleted>`` the way to stage a deletion, and what
    ``add -N`` put there has nothing staged to lose. Pinned against git
    2.50.1.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        tree (Tree): HEAD's tree, empty before the first commit.
        entries (dict[bytes, IndexEntry]): the entries to compare.
        found (WorkTree): what the walk of the working tree found.
        paths (list[str]): the selected paths that hold one of them.
        cached (bool): whether ``--cached`` was given.
    """
    chosen = {encode_text(path): entries[encode_text(path)] for path in paths}
    unstaged = await work_changes(vfs, location.worktree, chosen, found)
    for key, entry in chosen.items():
        path = decode_text(key)
        if entry.mode == GITLINK and not intent_to_add(entry):
            change = await submodule_change(vfs, location, path, entry)
            if change is not None:
                unstaged[path] = change
    hidden = await shadowed(vfs, location.worktree, paths, unstaged)
    both: list[str] = []
    staged: list[str] = []
    local: list[str] = []
    for path in paths:
        entry = chosen[encode_text(path)]
        gone = unstaged.get(path) == DELETED or (
            assumed(entry)
            and await lstat(vfs, location.worktree.join(path)) is None
        )
        if gone and path not in hidden:
            continue
        recorded = tree.get(encode_text(path))
        staged_changes = (
            recorded is None
            or recorded[1] != entry.sha
            or recorded[0] != entry.mode
        )
        local_changes = (
            unstaged.get(path) in (ADDED, MODIFIED, TYPE_CHANGED)
            or path in hidden
        )
        if cached and intent_to_add(entry):
            continue
        if local_changes and staged_changes:
            both.append(path)
        elif not cached:
            if staged_changes:
                staged.append(path)
            if local_changes:
                local.append(path)
    if both or staged or local:
        raise RemovalRefusedError(both, staged, local)


async def clear_worktree(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    listed: Sequence[tuple[str, bool]],
    warned: list[str],
) -> bool:
    """Delete every selected path from the working tree.

    A submodule's folder goes with everything in it, and its section in
    ``.gitmodules`` with it. The folders above it stay, and a file standing
    where it was is always fatal.

    A directory standing where a tracked file was is the one deletion a
    mount cannot make: ``unlink`` is not the call that empties a tree,
    and git reports the strerror rather than removing what it never
    tracked. It reports it in index order and only while nothing has
    been deleted yet; once one path is gone the rest of the loop
    tolerates a failure and the line still succeeds. That is git's own
    rule rather than a reading of it, and it is observable both ways:
    ``git rm slot z.txt`` is fatal with the index untouched, while
    ``git rm a.txt slot`` exits 0 with both entries unstaged and the
    directory still on disk. Pinned against git 2.50.1.

    A tracked symlink to a directory is not this case and must not be
    read as one: it is removed as the link it is, which is why the
    lstat is asked before the type.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        listed (Sequence[tuple[str, bool]]): the paths to delete, in index
            order, each with whether it is a submodule.
        warned (list[str]): what the verb says on stderr, added to.

    Returns:
        bool: whether ``.gitmodules`` is now to be staged.
    """
    removed = False
    edited: set[str] = set()
    for path, submodule in listed:
        absolute = location.worktree.join(path)
        if submodule:
            info = await lstat(vfs, absolute)
            if info is not None:
                if info.type is not FileType.DIRECTORY:
                    raise GitError(f"could not remove '{path}'")
                await remove_tree(vfs, absolute)
            removed = True
            # An unmerged path is here once for each of its stages.
            if path not in edited and await edit_section(
                vfs, location, state, path, None, warned
            ):
                edited.add(path)
            continue
        if not await is_link(vfs, absolute):
            info = await stat_of(vfs, absolute)
            if info is not None and info.type is FileType.DIRECTORY:
                if not removed:
                    raise RemovePathError(path)
                continue
        await remove_file(vfs, absolute)
        await remove_empty_parents(vfs, absolute, location.worktree)
        removed = True
    return bool(edited)


async def admit(
    vfs: Files,
    location: RepoLocation,
    selected: Sequence[str],
    modules: Sequence[str],
) -> None:
    """Ask the rules about everything a line removes, before any of it goes.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        selected (Sequence[str]): the paths to delete.
        modules (Sequence[str]): the submodules among them, which go with
            everything in them.

    Raises:
        PolicyDenied: a rule refuses one of them.
    """
    for path in selected:
        check_rules(location, path)
    for path in modules:
        if ruled_under(location, path):
            folder = location.worktree.join(path)
            await refuse_ruled_under(vfs, location, folder)


async def check_submodules(
    vfs: Files, location: RepoLocation, paths: list[str], cached: bool
) -> None:
    """Refuse a submodule git could not take away: one reached through a
    link, one whose ``.git`` file leads nowhere, or, as mirage's own rule,
    one holding a mount.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        paths (list[str]): the submodules, repository-relative.
        cached (bool): whether ``--cached`` was given, which leaves the
            folder itself alone.
    """
    for path in paths:
        folder = location.worktree.join(path)
        above = await blocking_ancestor(vfs, location.worktree, path)
        if above is not None and await is_link(vfs, above):
            root = location.worktree.virtual.rstrip("/") + "/"
            raise SubmoduleLinkError(path, above.virtual.removeprefix(root))
        info = None if above is not None else await lstat(vfs, folder)
        if info is None:
            continue
        if info.type is FileType.SYMLINK and not cached:
            raise SubmoduleLinkError(path, path)
        if info.type is not FileType.DIRECTORY:
            continue
        if not cached:
            refuse_mount(vfs, folder)
        own = await stat_of(vfs, folder.join(GIT_DIR))
        if own is not None and own.type is not FileType.DIRECTORY:
            pointer = folder.join(GIT_DIR)
            await follow_gitfile(vfs, pointer, f"{path}/{GIT_DIR}", True)


async def rm(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Remove paths from the index, and from the working tree too.

    ``--cached`` leaves the file where it is and only stops tracking it.
    Without ``-f`` a path carrying uncommitted work is refused rather
    than deleted, which is the one check that makes the verb safe to
    hand an agent: there is no reflog here to recover a file from.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts)
    flags = parse_flags(fl)
    if not texts:
        raise NoPathspecRemoveError()
    repo, location = await opened(ctx, fl, work_tree=not flags.cached)
    state = await read_index(vfs, location.gitdir)
    tracked = decoded(
        set(visible_entries(location, state.entries))
        | set(visible_entries(location, state.conflicts))
    )
    start = path_base(location)
    here = repo_relative(location, start, ".")
    modules = submodules(state)
    # `in/` names a submodule too, which the index holds as `in`.
    patterns = [
        replace(pattern, path=stem_of(pattern.path))
        if stem_of(pattern.path) in modules
        else pattern
        for pattern in pathspec_patterns(location, start, texts, here)
    ]
    skipped: set[str] = set()
    if not flags.sparse:
        skipped = decoded(
            path
            for path, entry in state.entries.items()
            if entry.skip_worktree
        )
    linked = sorted(
        path
        for path in (modules & tracked) - skipped
        if pathspec_selects(path, patterns)
    )
    chosen = sorted(
        {p for p, module in _listed(state, patterns, linked) if module}
    )
    if chosen:
        await check_modules(vfs, location, state, UNSTAGED_MODULES)
    selected = select(patterns, tracked, flags, skipped)
    listed = _listed(state, patterns, selected)
    hits = {
        pattern: matched(tracked, pattern)
        for pattern in patterns
        if not pattern.exclude
    }
    # git names an exclusion too where nothing but such entries is matched.
    alone = not any(found - skipped for found in hits.values())
    sparse = [
        pattern.typed
        for pattern in patterns
        if (
            alone
            if pattern.exclude
            else hits[pattern] and hits[pattern] <= skipped
        )
    ]
    warned: list[str] = []
    advised = bool(sparse) and not flags.ignore_unmatch
    if advised:
        warned.append(f"{SparsePathsError(sparse)}\n")
    printed = ""
    try:
        await check_submodules(vfs, location, chosen, flags.cached)
        if chosen and not flags.cached:
            # Before any history moves, which a refusal would not undo.
            await admit(vfs, location, selected, chosen)
            await absorb(vfs, repo, location, state, chosen, warned)
        if not flags.force:
            entries = dict(state.entries)
            for path in linked:
                stages = state.conflicts.get(encode_text(path))
                # git compares an unmerged path with our side of it, where
                # that is a submodule.
                ours = stages.this if stages is not None else None
                if ours is not None and ours.mode == GITLINK:
                    entries[encode_text(path)] = ours
            checkable = [
                path for path, _ in listed if encode_text(path) in entries
            ]
            walked = await scan(
                vfs,
                location,
                tracked,
                UNTRACKED_NO,
                patterns=patterns,
            )
            tree = await asyncio.to_thread(head_entries, repo) or {}
            await refuse_lost_work(
                vfs,
                location,
                tree,
                entries,
                walked,
                checkable,
                flags.cached,
            )
        if not chosen and not flags.cached:
            await admit(vfs, location, selected, chosen)
        if not flags.quiet:
            printed = "".join(f"rm '{path}'\n" for path, _ in listed)
        if not flags.cached and await clear_worktree(
            vfs, location, state, listed, warned
        ):
            await stage_modules(vfs, location, state)
    except GitError as exc:
        # git prints these lines before it deletes anything, so a deletion
        # that fails leaves them printed.
        exc.report, exc.warned = printed, "".join(warned)
        raise
    # Last, because the deletions above can fail: git writes the
    # index only once the working tree is done with, so a refused
    # deletion leaves the entry staged exactly as it stood rather
    # than staging a removal that never happened.
    for path in selected:
        state.entries.pop(encode_text(path), None)
        state.conflicts.pop(encode_text(path), None)
    await write_index(vfs, location, state)
    return encode_text(printed) or None, IOResult(
        exit_code=SparsePathsError.exit_code if advised else 0,
        stderr=encode_text("".join(warned)) or None,
    )
