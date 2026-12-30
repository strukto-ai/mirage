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
import posixpath
from collections.abc import Sequence
from dataclasses import replace

from dulwich.index import IndexEntry
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.changes import (
    head_entries,
    index_entries,
    staged_entries,
    work_entries,
)
from mirage.commands.cli.builtin.git.constants import STDERR
from mirage.commands.cli.builtin.git.diff_output import (
    changed_entries,
    compare,
    differs,
    filtered,
    limited,
    narrowed,
    read_diff_flags,
    render_changes,
    with_unmerged,
)
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    InvalidOptionError,
    NoMergeBaseError,
    NotARepositoryError,
    OutsideRepositoryError,
    UsageError,
)
from mirage.commands.cli.builtin.git.history import walk_operands
from mirage.commands.cli.builtin.git.index_file import (
    read_index,
    refuse_unresolved,
)
from mirage.commands.cli.builtin.git.io import exists
from mirage.commands.cli.builtin.git.no_index import path_changes
from mirage.commands.cli.builtin.git.pathspec import (
    folder_pattern,
    named_file,
    path_base,
    pathspec_patterns,
    pathspec_selects,
    repo_relative,
    visible_path,
    wildcard,
)
from mirage.commands.cli.builtin.git.repo import Abbreviator, config_values
from mirage.commands.cli.builtin.git.revparse import (
    merge_bases,
    range_commits,
    resolve_commit,
    resolve_object,
    tree_id,
)
from mirage.commands.cli.builtin.git.rows import deltas, shown_sides
from mirage.commands.cli.builtin.git.seen import shown_entries
from mirage.commands.cli.builtin.git.session import (
    opened,
    require_work_tree,
    without_repository,
)
from mirage.commands.cli.builtin.git.tree import tree_entries
from mirage.commands.cli.builtin.git.types import (
    Change,
    Delta,
    DiffFlags,
    IndexState,
    PathPattern,
    RepoLocation,
    WhitespaceRules,
)
from mirage.commands.cli.builtin.git.util import (
    lone_help,
    option_operand,
    require_vfs,
    split_marked,
    start_point,
    verb_usage,
)
from mirage.commands.cli.builtin.git.whitespace import (
    check_changes,
    parse_rules,
)
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult, Rows
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec
from mirage.workspace.files import Files

# Deliberate divergence, verified against git 2.47.3 on a real
# repository. The patch is correct and applies cleanly, and file
# headers, mode lines, blob abbreviations and hunk function context
# match git exactly, but a hunk can still sit a line off where git's
# does (`@@ -3,6 +3,10 @@` against `@@ -4,6 +4,10 @@`): where a
# changed block could sit at more than one equivalent place, git picks
# its own, so a blank line can be attributed to the additions on one
# side and the context on the other. Closing this means matching that
# choice; until then do not claim byte parity for diff bodies. `log`,
# `log --oneline`, `show`'s header and `branch` ARE byte-identical.


Tree = dict[bytes, tuple[int, bytes]]

# What --check adds to the exit status when it finds an error.
CHECK_FAILED = 2

NO_INDEX_USAGE = "usage: git diff --no-index [<options>] <path> <path>\n"
NO_REPOSITORY = (
    "warning: Not a git repository. Use --no-index to compare two paths "
    "outside a working tree\n"
)


def _sides(
    repo: BaseRepo, texts: tuple[str, ...]
) -> tuple[Tree | None, Tree | None, bytes]:
    """Resolve the two sides a diff compares, synchronously.

    No revision compares the index with the working tree, one compares
    that revision with it, and two compare them with each other.
    ``A..B`` is the two-revision form written as one operand, and
    ``A...B`` compares B with the merge base of the two, which is what
    a branch changed since it forked; with several bases git warns and
    takes the first (pinned against git 2.50).

    Runs on a worker thread, because resolving fetches through the
    dispatcher.

    Args:
        repo (BaseRepo): repository to read.
        texts (tuple[str, ...]): the revision operands.

    Returns:
        tuple: the old side's entries, None for the index; the new
            side's, None for the working tree; and any warning.
    """
    warning = b""
    ends = range_commits(repo, texts[0]) if len(texts) == 1 else None
    if ends is None:
        if not texts:
            return None, None, warning
        old = resolve_commit(repo, texts[0])
        if len(texts) == 1:
            return (
                shown_entries(repo, tree_entries(repo, old.tree)),
                None,
                warning,
            )
        new = resolve_commit(repo, texts[1])
    else:
        old, new, symmetric = ends
        if symmetric:
            bases = merge_bases(repo, old, new)
            if not bases:
                raise NoMergeBaseError(texts[0])
            old = bases[0]
            if len(bases) > 1:
                warning = encode_text(
                    f"warning: {texts[0]}: multiple merge bases, "
                    f"using {old.id.decode()}\n"
                )
    return (*changed_entries(repo, old.tree, new.tree), warning)


async def diff(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Diff the working tree, staged content or commits.

    No revision compares the index with the working tree, and one
    compares that revision with it, as git does; two diff against each
    other. With --cached or --staged, compare the index with the named
    revision, HEAD by default, or the empty tree on an unborn branch.
    Operands after ``--`` are pathspecs, read once the revisions have
    resolved, as git reads them, and every format shows only the paths
    they name. --check prints the whitespace errors and conflict markers
    the change adds in place of every format, and exits 2 for any; after it,
    -s leaves nothing to print or fail on, as in git.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    cached = fl.as_bool("cached") or fl.as_bool("staged")
    word = option_operand(ctx, texts, STDERR)
    if word is not None:
        leading, _ = split_marked(tuple(texts), ctx.argv)
        if cached or any(not text.startswith("-") for text in leading):
            raise UsageError("", verb_usage(ctx))
        raise InvalidOptionError(word, verb_usage(ctx))
    standing, note = fl.as_bool("no_index"), ""
    try:
        repo, location = await opened(ctx, fl)
    except NotARepositoryError as exc:
        if exc.gitdir is not None:
            raise
        repo, location = await without_repository(ctx, fl)
        note = "" if standing else NO_REPOSITORY
        standing = True
    parsed = await read_diff_flags(vfs, location, fl)
    rules = None
    if parsed.check:
        values = await config_values(vfs, location, b"core", b"whitespace")
        rules = parse_rules(values[-1] if values else None)
    start = start_point(fl).virtual
    if standing or _leaves(
        location, start, split_marked(tuple(texts), ctx.argv)
    ):
        return await _path_diff(
            vfs, repo, location, start, texts, parsed, rules, fl, note
        )
    warning = b""
    revisions, patterns = await walk_operands(ctx, fl, repo, location, texts)
    state_side: Tree = {}
    if cached:
        state = await read_index(vfs, location.gitdir)
        refuse_unresolved(state)
        if len(revisions) > 1:
            raise GitError("--cached accepts at most one revision")

        def base() -> Tree:
            # The named revision, HEAD by default, or the empty tree on an
            # unborn branch, read on a worker thread.
            if revisions:
                commit = resolve_commit(repo, revisions[0])
                return shown_entries(repo, tree_entries(repo, commit.tree))
            return shown_entries(repo, head_entries(repo) or {})

        before = await asyncio.to_thread(base)
        after = shown_entries(repo, staged_entries(state))
    else:
        old, new, warning = await asyncio.to_thread(_sides, repo, revisions)
        if new is None:
            await require_work_tree(vfs, location)
            state = await read_index(vfs, location.gitdir)
            after = await _work_side(
                vfs, repo, location, state, replace(parsed, pathspecs=patterns)
            )
            state_side = shown_entries(repo, index_entries(state, after))
            before = state_side if old is None else old
            if old is None and state.conflicts:
                parsed = replace(
                    parsed,
                    unmerged=_unmerged_sides(
                        repo, location, state, patterns, before, after
                    ),
                )
            parsed = replace(parsed, work_tree=True)
        else:
            before, after = old or {}, new
    return compared(
        repo,
        location,
        replace(
            parsed,
            pathspecs=patterns,
            same_as_index=_same_as_index(state_side, after)
            if parsed.work_tree
            else frozenset(),
        ),
        (before, after),
        fl,
        warning,
        rules,
    )


def _leaves(
    location: RepoLocation,
    start: str,
    operands: tuple[tuple[str, ...], tuple[str, ...]],
) -> bool:
    """Whether a line names two paths of which one is outside the
    repository, which git compares as they stand (git 2.50.1).

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operands (tuple[tuple[str, ...], tuple[str, ...]]): the words
            before any ``--`` and the ones after it.
    """
    words = operands[0] or operands[1]
    if len(words) != 2 or all(operands):
        return False
    try:
        for word in words:
            repo_relative(location, start, word)
    except OutsideRepositoryError:
        return True
    return False


async def _path_diff(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    start: str,
    texts: list[str],
    parsed: DiffFlags,
    rules: WhitespaceRules | None,
    fl: FlagView,
    note: str,
) -> tuple[ByteSource | None, IOResult]:
    """``git diff --no-index``: two paths compared as they stand, exit 1
    when they differ.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the repository whose ids and settings show, one
            with nothing in it outside any.
        location (RepoLocation): where that repository is.
        start (str): absolute virtual path git is running in.
        texts (list[str]): the operands.
        parsed (DiffFlags): the output options.
        rules (WhitespaceRules | None): what --check calls an error; None
            without it.
        fl (FlagView): parsed flags.
        note (str): what a refusal of the operands says first.

    Raises:
        UsageError: there are not two paths, or the line asks for the index.
    """
    for name in ("cached", "staged"):
        if fl.as_bool(name):
            refused = f"error: unknown option `{name}'\n"
            raise UsageError("", refused + NO_INDEX_USAGE)
    if len(texts) != 2:
        raise UsageError("", note + NO_INDEX_USAGE)
    old, new = reversed(texts) if parsed.reversed_sides else texts
    rows = await path_changes(vfs, repo, start, (old, new), parsed.renames)
    body, status = await asyncio.to_thread(
        _answered,
        repo,
        rows,
        replace(parsed, relative=""),
        fl.as_bool("quiet"),
        True,
        rules,
    )
    return body or None, IOResult(exit_code=status)


def _answered(
    repo: BaseRepo,
    rows: list[Change],
    parsed: DiffFlags,
    quiet: bool,
    report: bool,
    rules: WhitespaceRules | None,
) -> tuple[bytes, int]:
    """What a comparison prints, and its exit status. Synchronous, for a
    worker thread: it reads blobs.

    Args:
        repo (BaseRepo): repository to read.
        rows (list[Change]): the paired deltas.
        parsed (DiffFlags): the output options.
        quiet (bool): print nothing.
        report (bool): answer 1 when anything differs.
        rules (WhitespaceRules | None): what --check calls an error; None
            without it.
    """
    kept = filtered(with_unmerged(rows, parsed), parsed)
    changed = report and differs(repo, kept, parsed, quiet)
    if quiet:
        return b"", int(changed)
    if rules is None or parsed.no_patch:
        body = render_changes(repo, Abbreviator(repo), rows, parsed)
        return body, int(changed)
    body = check_changes(repo, kept, rules, parsed.relative)
    return body, int(changed) | (CHECK_FAILED if body else 0)


def _same_as_index(index: Tree, work: Tree) -> frozenset[bytes]:
    return frozenset(
        path for path, side in work.items() if index.get(path) == side
    )


def compared(
    repo: BaseRepo,
    location: RepoLocation,
    parsed: DiffFlags,
    sides: tuple[Tree, Tree],
    fl: FlagView,
    warning: bytes = b"",
    rules: WhitespaceRules | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Answer one comparison: its rows, and exit 1 when asked to say
    whether anything differs.

    Args:
        repo (BaseRepo): repository to read.
        location (RepoLocation): the discovered repository.
        parsed (DiffFlags): the output options, pathspecs included.
        sides (tuple[Tree, Tree]): the old side and the new.
        fl (FlagView): parsed flags.
        warning (bytes): what to print on stderr first.
        rules (WhitespaceRules | None): what --check calls an error; None
            without it.
    """
    quiet = fl.as_bool("quiet")
    report = quiet or fl.as_bool("exit_code")
    patterns = parsed.pathspecs
    if parsed.reversed_sides:
        sides = sides[1], sides[0]
    limits = limited(sides[0], patterns), limited(sides[1], patterns)
    rows = deltas(location, [narrowed(limits, parsed)])

    async def render(shown: list[Delta]) -> ByteSource | None:
        [(old_side, new_side)] = shown_sides(shown, 1)

        def output() -> tuple[bytes, int]:
            changes = compare(repo, old_side, new_side, parsed.renames)
            return _answered(repo, changes, parsed, quiet, report, rules)

        body, io.exit_code = await asyncio.to_thread(output)
        return body or None

    io = IOResult(stderr=warning if warning else None, rows=Rows(rows, render))
    return None, io


async def _path_operands(
    ctx: Context,
    fl: FlagView,
    repo: BaseRepo,
    location: RepoLocation,
    words: tuple[str, ...],
) -> None:
    """Refuse a bare word a plumbing diff cannot read as a path.

    With no ``--`` a word that exists, or a pattern, is a path; one that
    names a revision is a misuse, and anything else is unknown.

    Args:
        ctx (Context): the line's context.
        fl (FlagView): parsed flags.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        words (tuple[str, ...]): the operands before any ``--``.

    Raises:
        UsageError: a word names a revision.
        AmbiguousArgumentError: a word names nothing.
    """
    vfs = require_vfs(ctx)
    start = start_point(fl).virtual
    for word in words:
        if wildcard(word):
            continue
        if await exists(vfs, named_file(location, start, word)):
            continue
        await asyncio.to_thread(resolve_object, repo, word)
        raise UsageError("", verb_usage(ctx))


async def _work_side(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    flags: DiffFlags,
) -> Tree:
    """The working tree as a diff's side, reading only what the pathspecs
    name or, with none, the folder ``--relative`` shows.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index as read.
        flags (DiffFlags): the output options, pathspecs included.
    """
    patterns = flags.pathspecs
    if flags.relative and not patterns:
        patterns = (folder_pattern(posixpath.dirname(flags.relative)),)
    return await work_entries(
        vfs, repo, location, state, patterns, flags.submodules
    )


def _unmerged_sides(
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    patterns: Sequence[PathPattern],
    before: Tree,
    after: Tree,
) -> dict[
    bytes,
    tuple[
        tuple[int, bytes] | None,
        tuple[int, bytes] | None,
        tuple[int, bytes] | None,
    ],
]:
    """Each conflicted path's stages and work file, and the sides fitted.

    The index side of a conflict is its stage 2, which is what the
    ordinary row beside the ``U`` compares the file with; a path with no
    stage 2 has no such row.

    Args:
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): the parsed index.
        patterns (Sequence[PathPattern]): the pathspecs, empty for
            everything.
        before (Tree): the index side, filled in here.
        after (Tree): the working tree side, emptied of a path with no
            stage 2.
    """
    sides: dict[
        bytes,
        tuple[
            tuple[int, bytes] | None,
            tuple[int, bytes] | None,
            tuple[int, bytes] | None,
        ],
    ] = {}
    for path, conflict in state.conflicts.items():
        name = decode_text(path)
        if not visible_path(location, name):
            after.pop(path, None)
            continue
        ours = _stage_of(repo, path, conflict.this)
        work = after.get(path)
        if not patterns or pathspec_selects(name, patterns):
            theirs = _stage_of(repo, path, conflict.other)
            sides[path] = (ours, theirs, work)
        if ours is None:
            after.pop(path, None)
        else:
            before[path] = ours
    return sides


def _stage_of(
    repo: BaseRepo, path: bytes, entry: IndexEntry | None
) -> tuple[int, bytes] | None:
    """One conflict stage as a side, its blob guarded by the path's rules.

    Args:
        repo (BaseRepo): the opened repository.
        path (bytes): the conflicted path.
        entry (IndexEntry | None): the stage, None when it is absent.
    """
    if entry is None:
        return None
    stage = (entry.mode, entry.sha)
    shown_entries(repo, {path: stage})
    return stage


async def diff_files(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Compare the index with the working tree, in plumbing's defaults.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the paths.
        ctx (Context): the line's context.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    if option_operand(ctx, texts, lone_help(ctx, texts)) is not None:
        raise UsageError("", verb_usage(ctx))
    words, marked = split_marked(tuple(texts), ctx.argv)
    repo, location = await opened(ctx, fl, work_tree=True)
    await _path_operands(ctx, fl, repo, location, words)
    patterns = pathspec_patterns(
        location, start_point(fl).virtual, (*words, *marked)
    )
    parsed = replace(
        await read_diff_flags(
            vfs, location, fl, default_patch=False, porcelain=False
        ),
        pathspecs=patterns,
    )
    state = await read_index(vfs, location.gitdir)
    after = await _work_side(vfs, repo, location, state, parsed)
    before = shown_entries(repo, index_entries(state, after))
    unmerged = _unmerged_sides(repo, location, state, patterns, before, after)
    return compared(
        repo,
        location,
        replace(parsed, work_tree=True, unmerged=unmerged),
        (before, after),
        fl,
    )


async def diff_index(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Compare a tree with the working tree, or with the index.

    A file staged and left alone reports the staged id; only one that
    differs from the index reports the all-zero id. With ``--cached`` a
    path ``add -N`` put there shows too, as an added empty file, where
    ``git diff`` leaves it out (git 2.50.1).

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the tree-ish, then the paths.
        ctx (Context): the line's context.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    if option_operand(ctx, texts, lone_help(ctx, texts)) is not None:
        raise UsageError("", verb_usage(ctx))
    words, marked = split_marked(tuple(texts), ctx.argv)
    if not words:
        raise UsageError("", verb_usage(ctx))
    cached = fl.as_bool("cached")
    repo, location = await opened(ctx, fl, work_tree=not cached)
    tree = await asyncio.to_thread(tree_id, repo, words[0])
    await _path_operands(ctx, fl, repo, location, words[1:])
    patterns = pathspec_patterns(
        location, path_base(location), (*words[1:], *marked)
    )
    parsed = replace(
        await read_diff_flags(
            vfs, location, fl, default_patch=False, porcelain=False
        ),
        pathspecs=patterns,
    )
    before = await asyncio.to_thread(
        lambda: shown_entries(repo, tree_entries(repo, tree))
    )
    state = await read_index(vfs, location.gitdir)
    if cached:
        return compared(
            repo,
            location,
            parsed,
            (before, shown_entries(repo, index_entries(state))),
            fl,
        )
    after = await _work_side(vfs, repo, location, state, parsed)
    staged = shown_entries(repo, index_entries(state, after))
    if fl.as_bool("m"):
        after = {**staged, **after}
    return compared(
        repo,
        location,
        replace(
            parsed,
            work_tree=True,
            same_as_index=_same_as_index(staged, after),
        ),
        (before, after),
        fl,
    )
