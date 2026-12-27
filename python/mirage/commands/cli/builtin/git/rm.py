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
from dataclasses import dataclass

from dulwich.index import IndexEntry

from mirage.commands.cli.builtin.git.changes import (
    ADDED,
    DELETED,
    MODIFIED,
    TYPE_CHANGED,
    head_entries,
    work_changes,
)
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    NoPathspecRemoveError,
    NotRecursiveError,
    PathspecError,
    RemovalRefusedError,
    RemovePathError,
    SparsePathsError,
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
    remove_empty_parents,
    remove_file,
    stat_of,
)
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    goes_into,
    left_out,
    matched,
    path_base,
    pathspec_patterns,
    repo_relative,
    visible_entries,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.tree import Tree
from mirage.commands.cli.builtin.git.types import (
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
from mirage.shell.bytes import encode_text
from mirage.types import FileType, PathSpec
from mirage.workspace.files import Files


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
        entries (dict[bytes, IndexEntry]): the index.
        found (WorkTree): what the walk of the working tree found.
        paths (list[str]): the selected paths that hold an index entry.
        cached (bool): whether ``--cached`` was given.
    """
    chosen = {encode_text(path): entries[encode_text(path)] for path in paths}
    unstaged = await work_changes(vfs, location.worktree, chosen, found)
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
    selected: list[str],
    lines: str,
) -> None:
    """Delete every selected path from the working tree.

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
        selected (list[str]): the paths to delete, in index order.
        lines (str): the ``rm`` lines already printed, for a refusal to
            carry on stdout the way git prints them anyway.
    """
    removed = False
    for path in selected:
        absolute = location.worktree.join(path)
        if not await is_link(vfs, absolute):
            info = await stat_of(vfs, absolute)
            if info is not None and info.type is FileType.DIRECTORY:
                if not removed:
                    raise RemovePathError(path, lines)
                continue
        await remove_file(vfs, absolute)
        await remove_empty_parents(vfs, absolute, location.worktree)
        removed = True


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
    patterns = pathspec_patterns(location, start, texts, here)
    skipped: set[str] = set()
    if not flags.sparse:
        skipped = decoded(
            path
            for path, entry in state.entries.items()
            if entry.skip_worktree
        )
    selected = select(patterns, tracked, flags, skipped)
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
    warned = ""
    if sparse and not flags.ignore_unmatch:
        warned = f"{SparsePathsError(sparse)}\n"
    lines = (
        "" if flags.quiet else "".join(f"rm '{path}'\n" for path in selected)
    )
    try:
        if not flags.force:
            checkable = [
                path for path in selected if encode_text(path) in state.entries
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
                state.entries,
                walked,
                checkable,
                flags.cached,
            )
        if not flags.cached:
            await clear_worktree(
                vfs,
                location,
                selected,
                lines,
            )
    except GitError as exc:
        exc.warned = warned
        raise
    # Last, because the deletions above can fail: git writes the
    # index only once the working tree is done with, so a refused
    # deletion leaves the entry staged exactly as it stood rather
    # than staging a removal that never happened.
    for path in selected:
        state.entries.pop(encode_text(path), None)
        state.conflicts.pop(encode_text(path), None)
    await write_index(vfs, location.gitdir, state)
    return encode_text(lines) or None, IOResult(
        exit_code=SparsePathsError.exit_code if warned else 0,
        stderr=encode_text(warned) or None,
    )
