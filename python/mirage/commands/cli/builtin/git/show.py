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
from dataclasses import replace

from dulwich.objects import Blob, Commit, ObjectID, ShaFile, Tag, Tree
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.constants import (
    HEAD,
    LEFT_MARK,
    RIGHT_MARK,
    TERMINATED_KINDS,
    TREE,
)
from mirage.commands.cli.builtin.git.dates import show_date
from mirage.commands.cli.builtin.git.diff import compared
from mirage.commands.cli.builtin.git.diff_output import (
    DiffFlags,
    changed_entries,
    commit_deltas,
    commit_entry,
    commit_result,
    commit_shown,
    commit_sides,
    entries,
    read_diff_flags,
    shows,
)
from mirage.commands.cli.builtin.git.errors import (
    AmbiguousArgumentError,
    GitError,
    UnrecognizedArgumentError,
    UsageError,
)
from mirage.commands.cli.builtin.git.history import (
    DO_WALK,
    NO_WALK,
    NOT_OPTION,
    UNSORTED,
    LogFlags,
    WalkEnds,
    bare_option,
    decorations,
    displayed,
    in_print_order,
    listed_tips,
    names_revisions,
    parse_flags,
    unwarned,
    walk_ends,
    walk_operands,
    walked,
)
from mirage.commands.cli.builtin.git.io import exists
from mirage.commands.cli.builtin.git.log import logged
from mirage.commands.cli.builtin.git.pathspec import (
    named_file,
    path_base,
    pathspec_patterns,
    wildcard,
)
from mirage.commands.cli.builtin.git.ref_fields import ident_date
from mirage.commands.cli.builtin.git.refs import EXCLUDE_OPTION
from mirage.commands.cli.builtin.git.repo import Abbreviator
from mirage.commands.cli.builtin.git.revparse import (
    NEGATION,
    parent_rows,
    range_ends,
    resolve_commit,
    resolve_object,
    tree_id,
)
from mirage.commands.cli.builtin.git.rows import (
    Delta,
    Side,
    deltas,
    shown_sides,
)
from mirage.commands.cli.builtin.git.seen import (
    decoded,
    located,
    place_named,
    shown_items,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.types import PathPattern, RepoLocation
from mirage.commands.cli.builtin.git.util import (
    check_operands,
    lone_help,
    option_operand,
    require_vfs,
    split_marked,
    start_point,
    verb_usage,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult, Rows
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec


def _tagger_lines(ident: str, flags: LogFlags) -> str:
    """The tagger as the format shows a person: nothing for oneline, the
    date under medium, ``TaggerDate`` under fuller, and the name alone
    otherwise.

    Args:
        ident (str): the tag's ``tagger`` header value.
        flags (LogFlags): the parsed invocation.
    """
    kind = flags.pretty.kind
    marker = ident.find(" <")
    close = ident.find(">", max(marker, 0))
    date = ident_date(ident)
    if kind == "oneline" or marker == -1 or close == -1 or date is None:
        return ""
    who = ident[: close + 1]
    when = show_date(date[0], date[1], flags.date)
    if kind == "medium":
        return f"Tagger: {who}\nDate:   {when}\n"
    if kind == "fuller":
        return f"Tagger:     {who}\nTaggerDate: {when}\n"
    return f"Tagger: {who}\n"


def _tag_block(
    repo: BaseRepo, tag: Tag, flags: LogFlags
) -> tuple[str, ShaFile]:
    """What ``git show`` prints for an annotated tag ahead of the object
    it points at, and that object.

    ``tag <name>``, the tagger, then the rest of the tag from its blank
    line on, which is its message as written, signature and all. Pinned
    against git 2.50.1.

    Args:
        repo (BaseRepo): repository to read.
        tag (Tag): the annotated tag.
        flags (LogFlags): the parsed invocation.
    """
    text = decode_text(tag.as_raw_string())
    end = text.find("\n\n")
    fields = (text if end == -1 else text[:end]).split("\n")

    def value(key: str) -> str:
        return next(
            (
                line[len(key) + 1 :]
                for line in fields
                if line.startswith(f"{key} ")
            ),
            "",
        )

    block = f"tag {value('tag')}\n{_tagger_lines(value('tagger'), flags)}"
    target = repo.object_store[ObjectID(encode_text(value("object")))]
    return block + ("" if end == -1 else text[end + 1 :]), target


def _names_of(repo: BaseRepo, word: str) -> list[tuple[str, bool]]:
    """The names one revision stands for, each with whether it hides it:
    the ends of a range, or what a parent shorthand stands for.

    Args:
        repo (BaseRepo): repository to read.
        word (str): the revision as typed.
    """
    if word.startswith(NEGATION):
        names = _names_of(repo, word[len(NEGATION) :])
        return [(name, not hides) for name, hides in names]
    ends = range_ends(word)
    if ends is not None:
        left, right, symmetric = ends
        return [(left, not symmetric), (right, False)]
    parents = parent_rows(repo, word)
    if parents is not None:
        return [(name, hides) for name, _, hides in parents]
    return [(word, False)]


def _named_objects(
    repo: BaseRepo, words: tuple[str, ...]
) -> list[tuple[str, ShaFile]]:
    """Each object a line shows, under its name, HEAD when it names none.
    What a ref an option lists points at is left out where the session
    cannot see it.

    A tree it lists is read here, so an entry git refuses refuses the
    line before anything prints; a tag's tree the session cannot see is
    left to ``render`` to skip. Synchronous, for a worker thread.

    Args:
        repo (BaseRepo): repository to read.
        words (tuple[str, ...]): the words, as ``walk_operands`` gives
            them.
    """
    objects: list[tuple[str, ShaFile]] = []
    excludes: list[str] = []
    negated = False
    for word in words if names_revisions(words) else (HEAD,):
        option, _, value = word.partition("=")
        if word == NOT_OPTION:
            negated = not negated
        elif option == EXCLUDE_OPTION:
            excludes.append(value)
        elif option in (NO_WALK, DO_WALK):
            continue
        elif word.startswith("--"):
            tips = [] if negated else listed_tips(repo, word, excludes)
            for name, _, sha in tips:
                obj = located(repo, repo.object_store[ObjectID(sha)])
                if obj is not None:
                    objects.append((name, obj))
            excludes = []
        else:
            objects += [
                (name, resolve_object(repo, name))
                for name, hides in _names_of(repo, word)
                if hides == negated
            ]
    for _, obj in objects:
        target = obj
        while isinstance(target, Tag):
            target = repo.object_store[ObjectID(target.object[1])]
        if isinstance(target, Tree) and (
            obj is target or located(repo, target) is not None
        ):
            decoded(target)
    return objects


def _groups_of(
    repo: BaseRepo, ends: WalkEnds, flags: LogFlags, diff: DiffFlags
) -> dict[ObjectID, list[tuple[Commit, str]]]:
    """What prints where a line names each commit: the commit, under what
    ``%m`` says of it, unless the line's options leave it out.

    Under ``--boundary`` git walks from the first one alone. Its boundary
    prints with it, and every later one prints whatever the filters say,
    marked as boundary if it was (git 2.50.1). Synchronous, for a worker
    thread.

    Args:
        repo (BaseRepo): repository to read.
        ends (WalkEnds): the commits the line names.
        flags (LogFlags): the parsed invocation.
        diff (DiffFlags): the diff the pickaxe searches.
    """
    tips = ends.tips[:1] if flags.boundary else ends.tips
    hidden = ends.hidden & {tip.id for tip in tips}
    walk = walked(
        repo, WalkEnds(tips, hidden, ends.left, UNSORTED), flags, diff
    )

    def row(commit: Commit) -> tuple[Commit, str]:
        side = LEFT_MARK if commit.id in ends.left else RIGHT_MARK
        return commit, walk.marks.get(commit.id, side)

    printed = [row(commit) for commit in in_print_order(walk, flags)]
    if not flags.boundary:
        return {shown[0].id: [shown] for shown in printed}
    groups = {
        tip.id: [row(tip)]
        for tip in ends.tips
        if tip.id not in ends.hidden and shows(repo, tip, diff)
    }
    return groups | {tip.id: printed for tip in tips}


def _render(
    repo: BaseRepo,
    objects: list[tuple[str, ShaFile]],
    flags: LogFlags,
    diff: DiffFlags,
    sides: dict[bytes, list[Side]],
    groups: dict[ObjectID, list[tuple[Commit, str]]],
) -> bytes:
    """Render every resolved object a line names, synchronously.

    Runs on a worker thread: peeling, walking the tree and reading
    blobs all fetch through the dispatcher, so this must not sit on the
    loop that answers those fetches. A blank line goes ahead of every
    tag and tree but the first thing shown, and ahead of every later
    commit unless the format ends each entry itself (oneline, tformat);
    a blob takes none and counts for none. A commit named twice prints
    once.

    Args:
        repo (BaseRepo): repository to read.
        objects (list[tuple[str, ShaFile]]): each name as typed and the
            object it resolved to.
        flags (LogFlags): the parsed invocation.
        diff (DiffFlags): the diff options.
        sides (dict[bytes, list[Side]]): the comparisons of each commit
            that prints, as the session sees them.
        groups (dict[ObjectID, list[tuple[Commit, str]]]): what prints where
            the line names each commit (``_groups_of``).
    """
    decor = decorations(repo, flags.decorate)
    ids = Abbreviator(repo)
    terminated = flags.pretty.kind in TERMINATED_KINDS
    parts: list[bytes] = []
    left = dict(groups)
    shown_one = False
    for name, obj in objects:
        target = obj
        tagged = isinstance(target, Tag)
        while isinstance(target, Tag):
            block, target = _tag_block(repo, target, flags)
            parts.append(encode_text(("\n" if shown_one else "") + block))
            shown_one = True
        # A tag can point past every commit at a tree or a blob, which
        # is shown only where the session sees it.
        if tagged and located(repo, target) is None:
            continue
        if isinstance(target, Blob):
            parts.append(target.data)
        elif isinstance(target, Tree):
            parts.append(
                (b"\n" if shown_one else b"")
                + encode_text(f"tree {name}\n\n")
                + b"".join(
                    entry + (b"/" if mode == TREE else b"") + b"\n"
                    for entry, mode, _ in shown_items(
                        repo, target, place_named(repo, name, target.id)
                    )
                )
            )
            shown_one = True
        else:
            for commit, mark in left.pop(target.id, ()):
                entry = commit_entry(
                    repo,
                    ids,
                    commit,
                    flags,
                    diff,
                    sides[commit.id],
                    decor,
                    diff.summary
                    and not diff.no_patch
                    and flags.pretty.kind != "oneline",
                    mark=mark,
                )
                parts.append(
                    (
                        diff.terminator.encode()
                        if shown_one and not terminated
                        else b""
                    )
                    + entry
                )
                shown_one = True
    return b"".join(parts)


async def show(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Show each object a line names, in order.

    A commit as its log entry and its diff against its parent, an
    annotated tag as its own block ahead of what it points at, a tree as
    its listing and a blob as its bytes. Every name resolves before
    anything prints (pinned against git 2.50.1).

    The line is read as ``log`` reads its own: paths limit the diff and
    leave out a commit that changes none of them, as a filter leaves out
    one it does not match, and a range, a count or ``--do-walk`` makes the
    whole line a walk that prints as ``log`` would, trees, blobs and tags
    left out (git 2.50.1).

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    check_operands(ctx, texts)
    parsed = parse_flags(fl, ctx.env)
    repo, location = await opened(ctx, fl)
    diff = await read_diff_flags(
        vfs, location, fl, default_merge="dense-combined"
    )
    words, patterns = await walk_operands(ctx, fl, repo, location, texts)
    if (bare := bare_option(fl)) is not None:
        raise UnrecognizedArgumentError(bare)
    mailmap, mapped, decorate = await displayed(
        vfs, location, fl, parsed.pretty
    )
    parsed = replace(
        parsed,
        mailmap=mailmap,
        use_mailmap=mapped,
        decorate=decorate,
        pathspecs=patterns,
    )
    diff = replace(diff, pathspecs=patterns, pickaxe=parsed.pickaxe)

    def resolved() -> tuple[WalkEnds, list[tuple[str, ShaFile]]]:
        # On a worker thread: resolving reads objects.
        ends = walk_ends(repo, words, UNSORTED)
        if ends.no_walk is None:
            return ends, []
        with unwarned(repo):
            return ends, _named_objects(repo, words)

    ends, objects = await asyncio.to_thread(resolved)
    if ends.no_walk is None:
        return await logged(repo, location, ends, parsed, diff)
    groups = await asyncio.to_thread(_groups_of, repo, ends, parsed, diff)
    commits = {c.id: c for group in groups.values() for c, _ in group}
    rows, spans = await asyncio.to_thread(
        commit_deltas, repo, location, list(commits.values()), diff
    )

    async def render(shown: list[Delta]) -> ByteSource | None:
        sides = commit_shown(shown, spans)
        return await asyncio.to_thread(
            _render, repo, objects, parsed, diff, sides, groups
        )

    return None, IOResult(rows=Rows(rows, render))


async def _second_tree(
    ctx: Context,
    fl: FlagView,
    repo: BaseRepo,
    location: RepoLocation,
    words: tuple[str, ...],
) -> tuple[str | None, tuple[str, ...]]:
    """The other tree-ish a line names, and the paths that follow it.

    The word after the first is a tree-ish if it resolves, and a path
    when it does not but exists or is a pattern; anything else names
    nothing.

    Args:
        ctx (Context): the line's context.
        fl (FlagView): parsed flags.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        words (tuple[str, ...]): the operands after the first.

    Raises:
        AmbiguousArgumentError: the next word names nothing.
    """
    if not words:
        return None, ()
    try:
        await asyncio.to_thread(resolve_object, repo, words[0])
    except GitError as exc:
        where = named_file(location, start_point(fl).virtual, words[0])
        if wildcard(words[0]) or await exists(require_vfs(ctx), where):
            return None, words
        raise AmbiguousArgumentError(words[0]) from exc
    return words[0], words[1:]


def _two_trees(
    repo: BaseRepo,
    first: str,
    second: str,
    recursive: bool,
    patterns: tuple[PathPattern, ...],
) -> Side:
    left, right = tree_id(repo, first), tree_id(repo, second)
    if recursive:
        return changed_entries(repo, left, right, patterns)
    return (
        entries(repo, left, recursive, patterns),
        entries(repo, right, recursive, patterns),
    )


async def diff_tree(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Compare a commit with its parents, or two trees.

    Operands after ``--`` are pathspecs, read once the commit has
    resolved; they limit every block to the paths they name.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    vfs = require_vfs(ctx)
    revisions, pathspecs = split_marked(tuple(texts), ctx.argv)
    if (
        option_operand(ctx, texts, lone_help(ctx, texts)) is not None
        or not revisions
    ):
        raise UsageError("", verb_usage(ctx))
    repo, location = await opened(ctx, fl)
    parsed = await read_diff_flags(
        vfs, location, fl, default_patch=False, porcelain=False
    )
    first = revisions[0]
    second, spare = await _second_tree(ctx, fl, repo, location, revisions[1:])
    patterns = pathspec_patterns(
        location, path_base(location), (*spare, *pathspecs)
    )
    recursive = fl.as_bool("r") or parsed.patch
    if second is not None:
        pair = await asyncio.to_thread(
            _two_trees, repo, first, second, recursive, patterns
        )
        return compared(repo, location, parsed, pair, fl)
    found = await asyncio.to_thread(resolve_object, repo, first)
    if isinstance(found, Tree):
        return None, IOResult(
            stderr=encode_text(
                f"error: object {found.id.decode()} is a tree, not a commit\n"
            )
        )
    commit = await asyncio.to_thread(resolve_commit, repo, first)
    parsed = replace(parsed, pathspecs=patterns)
    sides = await asyncio.to_thread(
        commit_sides, repo, commit, parsed, recursive, fl.as_bool("root")
    )
    rows = deltas(location, sides)
    quiet = fl.as_bool("quiet")
    report = quiet or fl.as_bool("exit_code")
    header = b"" if fl.as_bool("no_commit_id") else commit.id + b"\n"

    async def render(shown: list[Delta]) -> ByteSource | None:
        bodies, changed = await asyncio.to_thread(
            commit_result,
            repo,
            Abbreviator(repo),
            commit,
            parsed,
            shown_sides(shown, len(sides)),
            report,
            quiet,
        )
        if changed:
            io.exit_code = 1
        return b"".join(header + b for b in bodies if b is not None) or None

    io = IOResult(rows=Rows(rows, render))
    return None, io
