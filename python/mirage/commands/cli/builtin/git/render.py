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

from mirage.commands.cli.builtin.git.types import StatusEntry, Upstream
from mirage.shell.bytes import decode_text, encode_text

UNCHANGED = " "
UNTRACKED = "?"

# Width of the label column, which git fixes per section rather than
# measuring: wide enough for the longest label the section can print
# ("typechange:" among the changes, "deleted by them:" among the
# conflicts).
LABEL_WIDTH = 12
CONFLICT_WIDTH = 17

STAGED_LABELS = {
    "M": "modified:",
    "A": "new file:",
    "D": "deleted:",
    "R": "renamed:",
    "C": "copied:",
    "T": "typechange:",
}

WORK_LABELS = {
    "A": "new file:",
    "M": "modified:",
    "D": "deleted:",
    "R": "renamed:",
    "T": "typechange:",
}

CONFLICT_LABELS = {
    "DD": "both deleted:",
    "AU": "added by us:",
    "UD": "deleted by them:",
    "UA": "added by them:",
    "DU": "deleted by us:",
    "AA": "both added:",
    "UU": "both modified:",
}

# Every escape git spells with a letter rather than an octal triple.
ESCAPES = {
    0x07: "\\a",
    0x08: "\\b",
    0x0C: "\\f",
    0x0A: "\\n",
    0x0D: "\\r",
    0x09: "\\t",
    0x0B: "\\v",
    0x22: '\\"',
    0x5C: "\\\\",
}

ON_BRANCH = "On branch "
DETACHED_AT = "HEAD detached at "
DETACHED_FROM = "HEAD detached from "
NO_BRANCH = "Not currently on any branch."
NO_COMMITS = "No commits yet"
# What ``commit`` says in its place, when it prints the report.
INITIAL_COMMIT = "Initial commit"
BRANCH_MARK = "## "
NO_COMMITS_BRANCH = "No commits yet on "

STAGED_HEADER = "Changes to be committed:"
UNMERGED_HEADER = "Unmerged paths:"
WORK_HEADER = "Changes not staged for commit:"
UNTRACKED_HEADER = "Untracked files:"

UNSTAGE_HINT = '  (use "git restore --staged <file>..." to unstage)'
UNCACHE_HINT = '  (use "git rm --cached <file>..." to unstage)'
RESOLVE_HINT = '  (use "git add <file>..." to mark resolution)'
# git widens the first hint to name `rm` as soon as the section holds a
# deletion, because `git add` alone does stage one but reads as the wrong
# advice for a file that is gone.
WORK_HINT = '  (use "git add <file>..." to update what will be committed)'
WORK_HINT_DELETED = (
    '  (use "git add/rm <file>..." to update what will be committed)'
)
DISCARD_HINT = (
    '  (use "git restore <file>..." to discard changes in working directory)'
)
EMBEDDED_HINT = (
    "  (commit or discard the untracked or modified content in submodules)"
)
UNTRACKED_HINT = (
    '  (use "git add <file>..." to include in what will be committed)'
)

CONFLICT_HEADER = (
    "You have unmerged paths.",
    '  (fix conflicts and run "git commit")',
    '  (use "git merge --abort" to abort the merge)',
)
RESOLVED_HEADER = (
    "All conflicts fixed but you are still merging.",
    '  (use "git commit" to conclude merge)',
)

CLEAN = "nothing to commit, working tree clean"
CLEAN_INITIAL = (
    'nothing to commit (create/copy files and use "git add" to track)'
)
UNSTAGED_ONLY = (
    'no changes added to commit (use "git add" and/or "git commit -a")'
)
UNTRACKED_ONLY = (
    "nothing added to commit but untracked files present (use "
    '"git add" to track)'
)
# The two things `-uno` says instead, and they are not the same line:
# with something staged git notes what it skipped, and with nothing at
# all it says the tree is empty of changes but stops short of calling it
# clean, since it did not look.
UNTRACKED_HIDDEN = (
    "Untracked files not listed (use -u option to show untracked files)"
)
CLEAN_UNSCANNED = "nothing to commit (use -u to show untracked files)"


def quote_path(path: str, porcelain: bool, fully: bool = True) -> str:
    """Spell a path the way git spells it, quoting only when it must.

    git C-quotes a path holding anything that would not survive being
    read back: a quote, a backslash, a control character, or a byte
    outside ASCII. The machine-readable formats also quote a path
    holding a space, and the human-readable one does not, which is not
    an inconsistency: only the former is parsed by splitting on
    whitespace. Verified both ways against git 2.47.

    ``core.quotePath=false`` turns ``fully`` off, and a byte outside
    ASCII then passes through as itself while everything else is quoted
    as before (pinned against git 2.50).

    Args:
        path (str): repository-relative path, surrogate-escaped.
        porcelain (bool): whether a space alone forces quoting.
        fully (bool): whether a byte outside ASCII forces quoting.
    """
    raw = path.encode("utf-8", errors="surrogateescape")
    special = any(_must_quote(byte, fully) for byte in raw)
    if not special and not (porcelain and b" " in raw):
        return path
    if not special:
        return f'"{path}"'
    out = bytearray()
    for byte in raw:
        escape = ESCAPES.get(byte)
        if escape is not None:
            out += escape.encode()
        elif _must_quote(byte, fully):
            out += encode_text(f"\\{byte:03o}")
        else:
            out.append(byte)
    return '"' + decode_text(bytes(out)) + '"'


def _must_quote(byte: int, fully: bool) -> bool:
    """Whether one byte of a path forces the whole path into quotes.

    Args:
        byte (int): the byte.
        fully (bool): whether a byte outside ASCII counts.
    """
    return (
        byte in ESCAPES
        or byte < 0x20
        or byte == 0x7F
        or (fully and byte > 0x7F)
    )


def short_line(
    entry: StatusEntry, fully: bool = True, nul: bool = False
) -> str:
    """One row of ``--short`` / ``--porcelain`` output.

    Args:
        entry (StatusEntry): the row.
        fully (bool): ``core.quotePath``.
        nul (bool): the raw ``-z`` form, the new name first.
    """
    if nul:
        names = (
            entry.path
            if entry.original is None
            else f"{entry.path}\0{entry.original}"
        )
        return f"{entry.index_status}{entry.tree_status} {names}"
    path = quote_path(entry.path, True, fully)
    if entry.original is not None:
        path = f"{quote_path(entry.original, True, fully)} -> {path}"
    return f"{entry.index_status}{entry.tree_status} {path}"


def branch_line(
    branch: str | None,
    no_commits: bool,
    upstream: Upstream | None = None,
    ahead_behind: bool = True,
) -> str:
    """The ``## `` header ``--branch`` prepends to the short formats.

    Args:
        branch (str | None): the branch HEAD names, None when detached.
        no_commits (bool): whether HEAD resolves to nothing yet.
        upstream (Upstream | None): the branch's upstream, if any.
        ahead_behind (bool): count the commits, or only say they differ.
    """
    if branch is None:
        return f"{BRANCH_MARK}HEAD (no branch)"
    if no_commits:
        return f"{BRANCH_MARK}{NO_COMMITS_BRANCH}{branch}"
    if upstream is None:
        return f"{BRANCH_MARK}{branch}"
    counts = ["gone"] if upstream.gone else []
    if not ahead_behind and (upstream.ahead or upstream.behind):
        counts.append("different")
    elif upstream.ahead or upstream.behind:
        if upstream.ahead:
            counts.append(f"ahead {upstream.ahead}")
        if upstream.behind:
            counts.append(f"behind {upstream.behind}")
    shown = f" [{', '.join(counts)}]" if counts else ""
    return f"{BRANCH_MARK}{branch}...{upstream.label}{shown}"


def _commits(count: int) -> str:
    return f"{count} commit" + ("" if count == 1 else "s")


def tracking_lines(upstream: Upstream, ahead_behind: bool = True) -> list[str]:
    """What the long status says about a branch and its upstream.

    Pinned against git 2.47.3 and 2.50.1.

    Args:
        upstream (Upstream): the branch's upstream.
    """
    name = upstream.label
    if upstream.gone:
        return [
            f"Your branch is based on '{name}', but the upstream is gone.",
            '  (use "git branch --unset-upstream" to fixup)',
        ]
    if not upstream.ahead and not upstream.behind:
        return [f"Your branch is up to date with '{name}'."]
    if not ahead_behind:
        return [
            f"Your branch and '{name}' refer to different commits.",
            '  (use "git status --ahead-behind" for details)',
        ]
    if not upstream.behind:
        return [
            f"Your branch is ahead of '{name}' by {_commits(upstream.ahead)}.",
            '  (use "git push" to publish your local commits)',
        ]
    if not upstream.ahead:
        return [
            f"Your branch is behind '{name}' by "
            f"{_commits(upstream.behind)}, and can be fast-forwarded.",
            '  (use "git pull" to update your local branch)',
        ]
    return [
        f"Your branch and '{name}' have diverged,",
        f"and have {upstream.ahead} and {upstream.behind} different commits "
        "each, respectively.",
        '  (use "git pull" if you want to integrate the remote branch with '
        "yours)",
    ]


def gitlink_letters(rows: list[StatusEntry]) -> list[StatusEntry]:
    """The entries as short status shows them: a gitlink whose repository
    only has changes of its own reads ``m``, or ``?`` for untracked content
    alone, where porcelain keeps ``M`` (git 2.47.3). Mirrors TS
    ``gitlinkLetters``.

    Args:
        rows (list[StatusEntry]): the status entries.
    """
    out = []
    for row in rows:
        note = row.embedded
        if note is None or "new commits" in note or row.tree_status != "M":
            out.append(row)
            continue
        letter = "m" if "modified content" in note else "?"
        out.append(replace(row, tree_status=letter))
    return out


def short_format(
    rows: list[StatusEntry],
    header: str | None,
    fully: bool = True,
    nul: bool = False,
) -> str:
    """The whole of ``--short`` / ``--porcelain`` output.

    Args:
        rows (list[StatusEntry]): every row, already in git's order.
        header (str | None): the ``## `` line, or None without
            ``--branch``.
        fully (bool): ``core.quotePath``.
        nul (bool): the raw ``-z`` form.
    """
    lines = [] if header is None else [header]
    lines.extend(short_line(row, fully, nul) for row in rows)
    end = "\0" if nul else "\n"
    return "".join(f"{line}{end}" for line in lines)


def _section(
    header: str, hints: tuple[str, ...], entries: list[str]
) -> list[str]:
    """One block of the long format, or nothing when it has no entries.

    Args:
        header (str): the section's own line.
        hints (tuple[str, ...]): the parenthesised advice under it.
        entries (list[str]): already-rendered entry lines.
    """
    if not entries:
        return []
    return [header, *hints, *entries, ""]


def _labelled(label: str, path: str, width: int) -> str:
    """One entry line: a tab, a padded label, then the path.

    Args:
        label (str): the label including its colon.
        path (str): the path as it should read.
        width (int): the column the path starts at.
    """
    return f"\t{label:<{width}}{path}"


def _changed_path(row: StatusEntry, letter: str, fully: bool) -> str:
    """The path of an entry line, after the one it was renamed from.

    Args:
        row (StatusEntry): the row.
        letter (str): the section's own column of it.
        fully (bool): ``core.quotePath``.
    """
    path = quote_path(row.path, False, fully)
    if letter != "R" or row.original is None:
        return path
    return f"{quote_path(row.original, False, fully)} -> {path}"


def _staged_entries(rows: list[StatusEntry], fully: bool) -> list[str]:
    """The entry lines of the "Changes to be committed" section.

    Args:
        rows (list[StatusEntry]): every row.
        fully (bool): ``core.quotePath``.
    """
    lines = []
    for row in rows:
        if row.unmerged or row.index_status in (UNCHANGED, UNTRACKED, "!"):
            continue
        label = STAGED_LABELS.get(row.index_status, "modified:")
        path = _changed_path(row, row.index_status, fully)
        lines.append(_labelled(label, path, LABEL_WIDTH))
    return lines


def _work_entries(rows: list[StatusEntry], fully: bool) -> list[str]:
    """The entry lines of the "Changes not staged for commit" section.

    Args:
        rows (list[StatusEntry]): every row.
        fully (bool): ``core.quotePath``.
    """
    lines = []
    for row in rows:
        if row.unmerged or row.tree_status in (UNCHANGED, UNTRACKED, "!"):
            continue
        label = WORK_LABELS.get(row.tree_status, "modified:")
        path = _changed_path(row, row.tree_status, fully)
        if row.embedded is not None:
            path = f"{path} ({row.embedded})"
        lines.append(_labelled(label, path, LABEL_WIDTH))
    return lines


def _unmerged_entries(rows: list[StatusEntry], fully: bool) -> list[str]:
    """The entry lines of the "Unmerged paths" section.

    Args:
        rows (list[StatusEntry]): every row.
        fully (bool): ``core.quotePath``.
    """
    lines = []
    for row in rows:
        if not row.unmerged:
            continue
        lines.append(
            _labelled(
                CONFLICT_LABELS[f"{row.index_status}{row.tree_status}"],
                quote_path(row.path, False, fully),
                CONFLICT_WIDTH,
            )
        )
    return lines


def _untracked_entries(rows: list[StatusEntry], fully: bool) -> list[str]:
    """The entry lines of the "Untracked files" section.

    Args:
        rows (list[StatusEntry]): every row.
        fully (bool): ``core.quotePath``.
    """
    return [
        f"\t{quote_path(row.path, False, fully)}"
        for row in rows
        if row.index_status == UNTRACKED
    ]


def _trailer(
    staged: list[str],
    work: list[str],
    unmerged: list[str],
    untracked: list[str],
    no_commits: bool,
    hide_untracked: bool,
) -> list[str]:
    """git's closing line, which says what the sections above did not.

    Exactly one line, or none: the line exists to explain why
    ``git commit`` would refuse, so with something already staged there
    is nothing to explain and git says nothing. ``-uno`` does not add a
    line, it substitutes the two that mention untracked files, which is
    why it is threaded through here rather than appended by the caller.

    Args:
        staged (list[str]): rendered staged entries.
        work (list[str]): rendered unstaged entries.
        unmerged (list[str]): rendered unmerged entries.
        untracked (list[str]): rendered untracked entries.
        no_commits (bool): whether HEAD resolves to nothing yet.
        hide_untracked (bool): whether ``-uno`` suppressed the scan.
    """
    if staged:
        return [UNTRACKED_HIDDEN] if hide_untracked else []
    if work or unmerged:
        return [UNSTAGED_ONLY]
    if untracked:
        return [UNTRACKED_ONLY]
    if no_commits:
        return [CLEAN_INITIAL]
    return [CLEAN_UNSCANNED if hide_untracked else CLEAN]


def long_format(
    rows: list[StatusEntry],
    branch: str | None,
    detached: str,
    no_commits: bool,
    merging: bool,
    hide_untracked: bool,
    fully: bool = True,
    upstream: Upstream | None = None,
    ahead_behind: bool = True,
    unborn: str = NO_COMMITS,
) -> str:
    """The default, human-readable status report.

    Args:
        rows (list[StatusEntry]): every row, already in git's order.
        branch (str | None): the branch HEAD names, None when detached.
        detached (str): the line naming a detached HEAD, used only
            when ``branch`` is None.
        no_commits (bool): whether HEAD resolves to nothing yet.
        merging (bool): whether a merge is in progress.
        hide_untracked (bool): whether ``-uno`` suppressed the scan.
        fully (bool): ``core.quotePath``.
        upstream (Upstream | None): the branch's upstream, if any.
        ahead_behind (bool): count the commits, or only say they differ.
        unborn (str): what a branch with no commit is told as.
    """
    staged = _staged_entries(rows, fully)
    unmerged = _unmerged_entries(rows, fully)
    work = _work_entries(rows, fully)
    untracked = _untracked_entries(rows, fully)
    lines = [f"{ON_BRANCH}{branch}" if branch is not None else detached]
    if upstream is not None:
        lines.extend([*tracking_lines(upstream, ahead_behind), ""])
    if no_commits:
        lines.extend(["", unborn, ""])
    if merging:
        lines.extend(CONFLICT_HEADER if unmerged else RESOLVED_HEADER)
        lines.append("")
    # A merge in progress removes the unstage hint, because unstaging is
    # not what resolving a conflict means and git stops offering it.
    if merging:
        staged_hints: tuple[str, ...] = ()
    else:
        staged_hints = (UNCACHE_HINT if no_commits else UNSTAGE_HINT,)
    lines.extend(_section(STAGED_HEADER, staged_hints, staged))
    lines.extend(_section(UNMERGED_HEADER, (RESOLVE_HINT,), unmerged))
    # Read off the rendered lines rather than the rows, so the hint can
    # only ever describe entries this section actually prints: an
    # unmerged path can also carry a D and is reported elsewhere.
    deleted = any(line.startswith(f"\t{WORK_LABELS['D']}") for line in work)
    # git adds a line when a gitlink's repository has changes of its own,
    # which no ``git add`` here records.
    content = any("content" in (row.embedded or "") for row in rows)
    lines.extend(
        _section(
            WORK_HEADER,
            (
                WORK_HINT_DELETED if deleted else WORK_HINT,
                DISCARD_HINT,
                *((EMBEDDED_HINT,) if content else ()),
            ),
            work,
        )
    )
    lines.extend(_section(UNTRACKED_HEADER, (UNTRACKED_HINT,), untracked))
    ignored = [
        f"\t{quote_path(row.path, False, fully)}"
        for row in rows
        if row.index_status == "!"
    ]
    lines.extend(
        _section(
            "Ignored files:",
            (
                '  (use "git add -f <file>..." to include '
                "in what will be committed)",
            ),
            ignored,
        )
    )
    lines.extend(
        _trailer(staged, work, unmerged, untracked, no_commits, hide_untracked)
    )
    return "".join(f"{line}\n" for line in lines)


def relative_path(path: str, prefix: str) -> str:
    """A repository-relative path as seen from a directory inside the tree.

    Computed on the names alone, as git computes it: the
    virtual paths never meet the host's working directory. A directory
    row keeps its slash, so the one git runs inside prints ``./``.

    Args:
        path (str): repository-relative path, ``/``-terminated for a
            directory.
        prefix (str): the invocation directory relative to the work
            tree, empty at its root.
    """
    if not prefix:
        return path
    base = prefix.split("/")
    parts = [part for part in path.split("/") if part]
    shared = 0
    while (
        shared < len(base)
        and shared < len(parts)
        and base[shared] == parts[shared]
    ):
        shared += 1
    name = "/".join([".."] * (len(base) - shared) + parts[shared:]) or "."
    return name + ("/" if path.endswith("/") else "")


def relative_entries(
    rows: list[StatusEntry], prefix: str
) -> list[StatusEntry]:
    """Render status paths relative to an invocation inside the work tree.

    Args:
        rows (list[StatusEntry]): repository-relative status entries.
        prefix (str): invocation directory relative to the work tree.
    """
    if not prefix:
        return rows
    return [
        replace(
            row,
            path=relative_path(row.path, prefix),
            original=relative_path(row.original, prefix)
            if row.original is not None
            else None,
        )
        for row in rows
    ]
