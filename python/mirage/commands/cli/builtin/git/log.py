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
from collections.abc import Iterator, Mapping
from dataclasses import replace

from dulwich.objects import Commit
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.constants import (
    HEAD,
    TEMPLATE_KINDS,
    TERMINATED_KINDS,
)
from mirage.commands.cli.builtin.git.diff_output import (
    COMBINED_MODE,
    DiffFlags,
    commit_deltas,
    commit_entry,
    commit_output,
    commit_shown,
    is_combined,
    parse_diff_flags,
    renames_enabled,
    separator_line,
)
from mirage.commands.cli.builtin.git.format import (
    FULL_SHA,
    Cut,
    Decorations,
    abbreviated_ids,
    commit_header,
    preset_block,
    render_template,
)
from mirage.commands.cli.builtin.git.graph import CommitGraph
from mirage.commands.cli.builtin.git.history import (
    LogFlags,
    Walk,
    WalkStep,
    decorations,
    displayed,
    in_print_order,
    parse_flags,
    ref_commits,
    walk_ends,
    walk_operands,
    walked,
)
from mirage.commands.cli.builtin.git.objects import abbrev_for
from mirage.commands.cli.builtin.git.repo import Abbreviator, config_bool
from mirage.commands.cli.builtin.git.rows import Delta, Side
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.types import Decoration
from mirage.commands.cli.builtin.git.util import (
    check_operands,
    require_vfs,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult, Rows
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec

# How ``--boundary`` marks a commit outside ``--graph``, and the word a
# block preset's header starts with.
BOUNDARY_PREFIX = b"- "
COMMIT_WORD = b"commit "


def _marked(entry: bytes, kind: str) -> bytes:
    """A ``--boundary`` commit's entry outside ``--graph``: a oneline row
    starts ``- ``, and a block preset's header reads ``commit - <id>``;
    a user format and email print it as they print any commit (git
    2.47.3).

    Args:
        entry (bytes): the entry as any commit's would read.
        kind (str): the pretty format's kind.
    """
    if kind == "oneline":
        return BOUNDARY_PREFIX + entry
    if kind in TEMPLATE_KINDS or not entry.startswith(COMMIT_WORD):
        return entry
    return COMMIT_WORD + BOUNDARY_PREFIX + entry[len(COMMIT_WORD) :]


def _rendered(
    commits: list[Commit],
    flags: LogFlags,
    width: int,
    cut: Cut,
    decor: Decorations | None,
    boundary: frozenset[bytes] = frozenset(),
    parents: Mapping[bytes, tuple[bytes, ...]] | None = None,
    terminator: str = "\n",
) -> bytes:
    """The bytes a log invocation prints for its selected commits.

    ``format:`` separates entries with a newline and ends without one,
    and an entry that renders empty still claims its separator, so
    ``--pretty=format:`` prints one newline per commit past the first;
    a block preset separates its entries the same way. ``tformat:``
    (and any bare ``%`` string) and oneline terminate every entry
    instead. Pinned against git 2.37 and 2.54.

    Args:
        commits (list[Commit]): the selected commits, in print order.
        flags (LogFlags): the parsed invocation.
        width (int): abbreviated id width for this repository.
        cut (Cut): how an id prints at a width, learned for the commits'
            ids.
        decor (Decorations | None): ref labels when the format asked.
        boundary (frozenset[bytes]): the ``--boundary`` commits.
        parents (Mapping[bytes, tuple[bytes, ...]] | None): the parents a
            path-limited walk prints its commits with.
        terminator (str): separator or terminator between commits.
    """
    terminated = flags.pretty.kind in TERMINATED_KINDS
    drawn = parents or {}
    entries = (
        (
            commit,
            commit_header(
                commit,
                flags,
                width,
                cut,
                decor,
                drawn.get(commit.id),
                terminator,
            ),
        )
        for commit in commits
    )
    return (b"" if terminated else terminator.encode()).join(
        _marked(entry, flags.pretty.kind) if commit.id in boundary else entry
        for commit, entry in entries
    )


def _graph_rows(body: str, diff: DiffFlags) -> Iterator[str]:
    """Keep each NUL-delimited record together, even on renames.

    Args:
        body (str): a diff block, possibly ending in a text patch.
        diff (DiffFlags): output options for the block.
    """
    start = 0
    listing = diff.terminator == "\0"
    while start < len(body):
        if listing and not diff.name_only and body.startswith("diff ", start):
            listing = False
        if listing and (
            diff.name_only
            or diff.name_status
            or (diff.raw and body[start] == ":")
            or (diff.numstat and body[start] in "0123456789-")
        ):
            end = body.index("\0", start)
            paths = 0
            if not diff.name_only:
                field = body[start:end]
                if diff.name_status or body[start] == ":":
                    status = field.rsplit(" ", 1)[-1]
                    rename = (
                        status.startswith(("R", "C")) and status[1:].isdigit()
                    )
                    paths = 2 if rename else 1
                elif field.count("\t") == 2 and field.endswith("\t"):
                    paths = 2
            for _ in range(paths):
                end = body.index("\0", end + 1)
        else:
            end = start if body[start] == "\0" else body.find("\n", start)
            if end < 0:
                yield body[start:]
                break
        yield body[start : end + 1]
        start = end + 1


def _graphed(
    repo: BaseRepo,
    walk: Walk,
    flags: LogFlags,
    decor: Decorations | None,
    diff: DiffFlags,
    sides: dict[bytes, list[Side]] | None,
) -> bytes:
    """The bytes a ``--graph`` log prints, commit by commit.

    Every walked commit moves the graph on, printed or not, so a commit
    the pickaxe passed by leaves a ``...`` row. A printed commit gets the
    graph's lines up to its own, then its header, then its text with the
    next graph line in front of each further line, then whatever lines
    the graph still owes. The formats that separate entries (medium and
    its kin, ``format:``) put the separator behind a padding line, so
    the graph never shows a gap; the ones that terminate entries
    (oneline, ``tformat:``) do the same after each entry. A padding line
    is skipped wherever the text before it ended without a newline,
    since it would then land on that text's own line.

    With a diff each block (one per parent under ``-m``) is an entry of
    its own, each naming its parent, and every diff line sits behind a
    padding line, the one between the message and the diff included.
    That line is ``---`` when both a diffstat and a patch follow, and is
    left out for oneline, except before a combined diff, which git
    prints from its own path: a merge's combined diff gets the line
    even when nothing follows it, as does an empty ``--summary`` outside
    oneline, and the combined diff's ``mode`` lines and its
    ``--name-only`` or ``--name-status`` rows go out with no graph in
    front of them at all (git 2.47.3). Synchronous, for a worker thread:
    the diffs read objects.

    Args:
        repo (BaseRepo): the opened repository.
        walk (Walk): the walked commits and the ones an edge may lead
            to.
        flags (LogFlags): the parsed invocation.
        decor (Decorations | None): ref labels per commit, when the
            format prints any.
        diff (DiffFlags): output options, including the log terminator.
        sides (dict[bytes, list[Side]] | None): each shown commit's
            comparisons, as the session sees them, when a diff was
            asked for.
    """
    width = diff.raw_width or abbrev_for(repo)
    steps = (*walk.steps, *(WalkStep(c, True) for c in walk.boundary))
    graph = CommitGraph(
        walk.interesting.__contains__,
        flags.first_parent,
        [step.commit for step in steps],
        frozenset(commit.id for commit in walk.boundary),
        walk.parents or None,
    )
    mailmap = flags.mailmap if flags.use_mailmap else ()
    fmt = flags.pretty
    user = fmt.kind in TEMPLATE_KINDS
    terminated = fmt.kind in TERMINATED_KINDS
    empty = user and not fmt.template
    length = (
        FULL_SHA
        if fmt.kind == "oneline" and not flags.abbrev_commit
        else width
    )
    ids = Abbreviator(repo)

    def abbreviate(oid: bytes) -> str:
        return ids.cut(oid, width)

    def shortened(oid: bytes) -> str:
        return ids.cut(oid, length)

    out = ""
    shown_one = False
    missing_newline = False
    for step in steps:
        commit = step.commit
        graph.walk(commit)
        if not step.shown:
            continue
        merged = fmt.kind == "oneline" and len(commit.parents) > 1
        ids.learn_blocking(
            [
                *abbreviated_ids(
                    commit,
                    fmt,
                    flags.abbrev_commit,
                    walk.parents.get(commit.id),
                ),
                *(commit.parents if merged else []),
            ]
            if width < FULL_SHA
            else []
        )
        bodies = (
            commit_output(repo, ids, commit, diff, sides[commit.id])
            if sides is not None
            else []
        )
        blocks = [
            (
                commit.parents[index].decode() if len(bodies) > 1 else None,
                body.decode("utf-8", "surrogateescape"),
            )
            for index, body in enumerate(bodies)
            if body is not None
        ]
        for parent, body in blocks or [(None, "")]:
            if shown_one and not terminated:
                if not missing_newline and diff.terminator == "\n":
                    out += graph.filler()
                out += diff.terminator
            shown_one = True
            out += graph.lead_in()
            source = ""
            if not user and parent is not None:
                digits = length if fmt.kind == "oneline" else FULL_SHA
                source = f" (from {ids.cut(parent, digits)})"
            labels = (
                render_template("%d", commit, abbreviate, decor)
                if flags.decorate is not Decoration.NONE
                else ""
            )
            if fmt.kind == "oneline":
                out += (
                    f"{render_template('%h', commit, shortened, decor)}"
                    f"{source}{labels} "
                )
                text = render_template("%s", commit, shortened, decor)
            elif user:
                text = render_template(
                    fmt.template or "",
                    commit,
                    abbreviate,
                    decor,
                    flags.date,
                    flags.mailmap,
                    walk.parents.get(commit.id),
                )
            else:
                head, *rest = preset_block(
                    commit,
                    fmt.kind,
                    abbreviate,
                    flags.date,
                    mailmap,
                    walk.parents.get(commit.id),
                )
                out += f"{head}{source}{labels}\n{graph.next_row()}"
                text = "".join(f"{line}\n" for line in rest)
            missing_newline = not text.endswith("\n")
            out += graph.around(text)
            if terminated and not empty:
                if not missing_newline:
                    out += graph.filler()
                out += diff.terminator
            if not blocks:
                continue
            combined = is_combined(commit, diff)
            if body == "" and not (
                combined or (diff.summary and fmt.kind != "oneline")
            ):
                continue
            separator = "" if empty else separator_line(commit, fmt.kind, diff)
            if separator:
                out += graph.filler() + separator
            names = combined and (diff.name_only or diff.name_status)
            for line in _graph_rows(body, diff):
                bare = names or (combined and line.startswith(COMBINED_MODE))
                out += line if bare else graph.filler() + line
    return encode_text(out)


async def log(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Show commit logs.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    flags = ctx.flags
    fl = FlagView(flags)
    check_operands(ctx, texts)
    parsed = parse_flags(fl, ctx.env)
    repo, location = await opened(ctx, fl)
    revisions, patterns, dashed = await walk_operands(
        ctx, fl, repo, location, texts
    )
    parsed = replace(parsed, pathspecs=patterns)
    mailmap, mapped, decorate = await displayed(
        vfs, location, fl, parsed.pretty
    )
    parsed = replace(
        parsed, mailmap=mailmap, use_mailmap=mapped, decorate=decorate
    )
    diff_flags = parse_diff_flags(fl, default_patch=False)
    # The pickaxe searches the diff, renames paired, whether or not
    # any of it is printed, which is how ``-S -m`` comes to name the
    # parent each printed entry matched against.
    diffing = parsed.pickaxe is not None or any(
        (
            diff_flags.patch,
            diff_flags.stat,
            diff_flags.name_only,
            diff_flags.name_status,
            diff_flags.numstat,
            diff_flags.shortstat,
            diff_flags.summary,
            diff_flags.raw,
        )
    )
    if diffing:
        diff_flags = parse_diff_flags(
            fl,
            default_patch=False,
            default_renames=await renames_enabled(vfs, location),
            quote_path_fully=await config_bool(
                vfs, location, b"core", b"quotepath", True
            ),
        )
    elif fl.as_str("diff_filter", "").islower():
        # Git 2.50 only expands an exclusion-only filter when producing diffs.
        diff_flags = replace(diff_flags, diff_filter=(frozenset(), False))
    diff_flags = replace(
        diff_flags, pickaxe=parsed.pickaxe, pathspecs=patterns
    )

    def collect() -> tuple[list[Commit], Walk, Decorations | None]:
        # On a worker thread: dulwich's walker is synchronous and fetches
        # objects as it goes, so it has to sit off the event loop that
        # serves those fetches; enumerating refs (--all) and peeling tags
        # for the decoration table fetch the same way.
        starts, hidden = walk_ends(repo, revisions or (HEAD,), dashed)
        if parsed.all_refs:
            starts.extend(ref_commits(repo))
        decor = decorations(repo, parsed.decorate)
        walk = walked(repo, starts, parsed, tuple(hidden), diff_flags)
        return in_print_order(walk, parsed), walk, decor

    commits, walk, decor = await asyncio.to_thread(collect)
    boundary = frozenset(commit.id for commit in walk.boundary)
    if not diffing:
        width = diff_flags.raw_width or abbrev_for(repo)
        out = (
            await asyncio.to_thread(
                _graphed, repo, walk, parsed, decor, diff_flags, None
            )
            if parsed.graph
            else _rendered(
                commits,
                parsed,
                width,
                (
                    await Abbreviator(repo).learn(
                        oid
                        for commit in (commits if width < FULL_SHA else [])
                        for oid in abbreviated_ids(
                            commit,
                            parsed.pretty,
                            parsed.abbrev_commit,
                            walk.parents.get(commit.id),
                        )
                    )
                ).cut,
                decor,
                boundary,
                walk.parents,
                diff_flags.terminator,
            )
        )
        return out or None, IOResult()
    shown_commits = (
        [*(step.commit for step in walk.steps if step.shown), *walk.boundary]
        if parsed.graph
        else commits
    )
    rows, spans = await asyncio.to_thread(
        commit_deltas, repo, location, shown_commits, diff_flags
    )
    # A commit whose summary is empty still gets the blank line under its
    # header, as ``show`` gives one, though not under oneline (git
    # 2.47.3).
    summary = (
        diff_flags.summary
        and not diff_flags.no_patch
        and parsed.pretty.kind != "oneline"
    )

    async def render(shown: list[Delta]) -> ByteSource | None:
        sides = commit_shown(shown, spans)
        if parsed.graph:
            out = await asyncio.to_thread(
                _graphed, repo, walk, parsed, decor, diff_flags, sides
            )
        else:
            blocks = []
            ids = Abbreviator(repo)
            for commit in commits:
                entry = await asyncio.to_thread(
                    commit_entry,
                    repo,
                    ids,
                    commit,
                    parsed,
                    diff_flags,
                    sides[commit.id],
                    decor,
                    summary,
                    walk.parents.get(commit.id),
                )
                if commit.id in boundary:
                    entry = _marked(entry, parsed.pretty.kind)
                blocks.append(entry)
            out = (
                b""
                if parsed.pretty.kind in TERMINATED_KINDS
                else diff_flags.terminator.encode()
            ).join(blocks)
        return out or None

    return None, IOResult(rows=Rows(rows, render))
