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
import hashlib
import heapq
import itertools
import logging
import math
from collections.abc import Iterable, Iterator, Mapping, Sequence, Set
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Literal, TypeAlias

from dulwich.objects import Commit, ObjectID, ShaFile, Tag
from dulwich.refs import (
    HEADREF,
    LOCAL_BRANCH_PREFIX,
    LOCAL_REMOTE_PREFIX,
    LOCAL_TAG_PREFIX,
    Ref,
)
from dulwich.repo import BaseRepo

from mirage.bridge.sync import run_async_from_sync
from mirage.commands.cli.builtin.git.constants import (
    BOUNDARY_MARK,
    GRAFTED,
    HEAD,
    LEFT_MARK,
    RIGHT_MARK,
    TEMPLATE_KINDS,
)
from mirage.commands.cli.builtin.git.dates import date_clock, parse_date_mode
from mirage.commands.cli.builtin.git.diff_output import (
    DiffFlags,
    entries,
    shows,
)
from mirage.commands.cli.builtin.git.errors import (
    AmbiguousArgumentError,
    BadDateError,
    BadRevisionError,
    GitError,
    IncompatibleLogOptionsError,
    InvalidDecorateError,
    LateOptionError,
    NoSuchPathError,
    NoWalkOrderError,
    PatternCompileError,
    PatternLimitError,
    RevisionAndFilenameError,
    UnbornBranchError,
    UnrecognizedArgumentError,
    UnresolvedRevisionError,
    UsageError,
)
from mirage.commands.cli.builtin.git.format import (
    DEFAULT_DATE,
    MEDIUM,
    LogFormat,
    ReflogEntry,
    needs_decorations,
    parse_pretty,
)
from mirage.commands.cli.builtin.git.io import exists
from mirage.commands.cli.builtin.git.mailmap import (
    load_mailmap,
    mapped_identity,
    use_mailmap,
)
from mirage.commands.cli.builtin.git.pathspec import (
    named_file,
    opens_magic,
    path_base,
    pathspec_patterns,
    wildcard,
)
from mirage.commands.cli.builtin.git.pickaxe import Pickaxe
from mirage.commands.cli.builtin.git.refs import (
    ALL_REFS,
    EXCLUDE_OPTION,
    excluded_ref,
    listed_refs,
    other_heads,
)
from mirage.commands.cli.builtin.git.repo import (
    Repo,
    config_bool,
    config_values,
    read_commit,
    read_config,
)
from mirage.commands.cli.builtin.git.revparse import (
    NEGATION,
    head_branch,
    resolve_commit,
    split_revision,
)
from mirage.commands.cli.builtin.git.types import (
    DateMode,
    Decoration,
    MailmapEntry,
    PathPattern,
    RepoLocation,
)
from mirage.commands.cli.builtin.git.util import (
    MARKER,
    maybe_bool,
    multivar,
    require_vfs,
    split_marked,
    start_point,
)
from mirage.commands.config import Context
from mirage.commands.spec.constants import OPERAND
from mirage.commands.spec.flag_view import FlagView
from mirage.rs.errors import RegexError, SearchLimit
from mirage.rs.regex import LineRegex, PosixRegex, posix_regex
from mirage.shell.bytes import byte_view, decode_text, encode_text, utf8_locale
from mirage.utils.dates import iso_timestamp
from mirage.utils.fnmatch import fnmatch
from mirage.workspace.files import Files

LinePattern: TypeAlias = LineRegex | PosixRegex

logger = logging.getLogger(__name__)

BASIC_REGEXP = "basic_regexp"
EXTENDED_REGEXP = "extended_regexp"
FIXED_STRINGS = "fixed_strings"
PERL_REGEXP = "perl_regexp"
# The pattern syntax switches; the last one on the line wins.
PATTERN_SYNTAXES = (BASIC_REGEXP, EXTENDED_REGEXP, FIXED_STRINGS, PERL_REGEXP)
COMMAND_LINE_ORIGIN = "command line"
HEADER_ORIGIN = "header"
# The options that stand among a walk's revisions, by the name each is
# parsed under, and the two orders of ``--no-walk``.
PLACED_OPTIONS = (
    "all",
    "branches",
    "tags",
    "remotes",
    "glob",
    "exclude",
    "not",
    "no_walk",
    "do_walk",
)
NOT_OPTION = "--not"
NO_WALK = "--no-walk"
DO_WALK = "--do-walk"
SORTED = "sorted"
UNSORTED = "unsorted"
# What ``log`` and ``show`` label while the config names no other set.
LABELLED = (HEADREF, b"refs/stash")
LABELLED_PREFIXES = (
    LOCAL_BRANCH_PREFIX,
    LOCAL_REMOTE_PREFIX,
    LOCAL_TAG_PREFIX,
)
# How many hidden commits a limited walk takes past the point where only
# hidden ones are queued, git's SLOP.
SLOP = 5
# The diff a walk's pickaxe searches when the caller read no diff
# options: no renames paired and merges not diffed.
PLUMBING_DIFF = DiffFlags()


@dataclass(frozen=True, slots=True)
class LogFlags:
    """The parsed shape of a ``git log`` invocation.

    Args:
        max_count (int | None): ``-n``/``--max-count``, how many commits
            to print; None when unlimited.
        skip (int): ``--skip``, how many commits to pass by before that.
        oneline (bool): ``--oneline``, one abbreviated row per commit.
        reverse (bool): ``--reverse``, oldest first.
        pickaxe (Pickaxe | None): ``-S`` or ``-G``, None for neither.
        since (float | None): ``--since`` as an epoch second.
        until (float | None): ``--until`` as an epoch second.
        authors (tuple[LinePattern, ...]): author patterns, ORed together.
        greps (tuple[LinePattern, ...]): ``--grep`` patterns, any of
            which may match a line of the message.
        all_match (bool): ``--all-match``, each of which has to.
        committers (tuple[LinePattern, ...]): ``--committer``
            patterns, ORed together.
        mailmap (tuple[MailmapEntry, ...]): the worktree ``.mailmap``,
            which ``%aN``-style placeholders always read.
        use_mailmap (bool): ``log.mailmap`` or ``--[no-]mailmap``: map
            the header identities and what ``--author`` and
            ``--committer`` match.
        ignore_case (bool): ``-i``, which folds case for ``--grep``,
            ``--author`` and ``-S`` alike.
        decorate (Decoration): how commits are labelled with their
            refs; parse_flags leaves it off, and ``decoration_for``
            settles it once the repository's config can be read.
        pretty (LogFormat): how each commit renders; medium unless
            ``--oneline`` or ``--pretty``/``--format`` said otherwise.
        abbrev_commit (bool): print abbreviated ids, which
            ``--abbrev-commit`` asks for, ``--oneline`` implies and
            ``--pretty=oneline`` alone does not.
        graph (bool): ``--graph``, draw the history beside the commits.
        order (str): the walk order: newest first (``default``),
            ``topo`` (``--topo-order``, which ``--graph`` implies) or
            ``date`` (``--date-order``).
        boundary (bool): ``--boundary``, print the commits the walk
            stops at after the ones it shows.
        left_right (bool): ``--left-right``, print each commit's mark.
        side (str | None): the mark of the one side ``--left-only`` or
            ``--right-only`` shows, None for both.
        pathspecs (tuple[PathPattern, ...]): the pathspecs the history
            is limited to, none for the whole tree.
        merge_diffs (bool): whether ``-m`` or a ``--diff-merges`` asks
            for merges' diffs against their parents, though a later option
            takes the format back. Only then does a path walk keep merges'
            whole history; the first-parent diff ``--first-parent``
            implies leaves it simplified (git 2.47.3 and 2.50.1).
    """

    max_count: int | None
    oneline: bool
    reverse: bool
    since: float | None
    until: float | None
    authors: tuple[LinePattern, ...] = ()
    greps: tuple[LinePattern, ...] = ()
    committers: tuple[LinePattern, ...] = ()
    mailmap: tuple[MailmapEntry, ...] = ()
    use_mailmap: bool = True
    ignore_case: bool = False
    date: DateMode = DEFAULT_DATE
    decorate: Decoration = Decoration.NONE
    pretty: LogFormat = MEDIUM
    pickaxe: Pickaxe | None = None
    abbrev_commit: bool = False

    min_parents: int | None = None
    max_parents: int | None = None
    first_parent: bool = False
    graph: bool = False
    order: Literal["default", "topo", "date"] = "default"
    boundary: bool = False
    left_right: bool = False
    side: str | None = None
    pathspecs: tuple[PathPattern, ...] = ()
    merge_diffs: bool = False
    skip: int = 0
    all_match: bool = False


@dataclass(frozen=True, slots=True)
class WalkEnds:
    """Where a walk starts and stops.

    Args:
        tips (tuple[Commit, ...]): the commits the line names, in its
            order, what a range hides before what it shows.
        hidden (frozenset[bytes]): the ids of the ones whose whole history
            is left out, the ``A`` of ``A..B``; the rest are walked from.
        left (frozenset[bytes]): the ids of the ``A`` of each ``A...B``.
        no_walk (str | None): ``--no-walk``: show the tips alone, newest
            first (``sorted``) or as typed (``unsorted``); None to walk.
    """

    tips: tuple[Commit, ...] = ()
    hidden: frozenset[bytes] = frozenset()
    left: frozenset[bytes] = frozenset()
    no_walk: str | None = None


@dataclass(frozen=True, slots=True)
class WalkStep:
    """One commit of a walk: drawn by ``--graph`` always, printed unless
    ``-S`` passed it by.

    Args:
        commit (Commit): the commit.
        shown (bool): whether the log prints it.
    """

    commit: Commit
    shown: bool


@dataclass(frozen=True, slots=True)
class Walk:
    """The commits a log walks, in order, and the ones a graph may draw
    an edge to.

    Args:
        steps (tuple[WalkStep, ...]): the walked commits.
        interesting (frozenset[bytes]): every commit in the walk that no
            filter leaves out, which is what makes it a parent
            ``--graph`` draws a line to. Filled only for an ordered walk.
        boundary (tuple[Commit, ...]): the ``--boundary`` commits, in
            the order they print after the walk.
        parents (Mapping[bytes, tuple[bytes, ...]]): the parents a
            path-limited walk prints each of its commits with: under
            ``--graph`` the nearest shown commits along the history it
            kept, otherwise the ones it followed; empty when the walk is
            not limited.
        marks (Mapping[bytes, str]): what ``%m`` prints for a commit on
            the left side of an ``A...B`` and for a boundary one; every
            other commit is on the right.
        left (frozenset[bytes]): the commits on the left side, boundary
            ones too, which ``--count`` tells from the rest.
    """

    steps: tuple[WalkStep, ...]
    interesting: frozenset[bytes]
    boundary: tuple[Commit, ...] = ()
    parents: Mapping[bytes, tuple[bytes, ...]] = field(default_factory=dict)
    marks: Mapping[bytes, str] = field(default_factory=dict)
    left: frozenset[bytes] = frozenset()


def _timestamp(value: str | None, flag: str, now: int) -> float | None:
    """Read a date flag as an epoch second, refusing what it cannot read.

    Accepts an ISO-8601 date or a bare epoch second. git accepts far
    more (``2 weeks ago``, ``yesterday``); anything else is refused here
    rather than silently ignored, which would quietly widen the window.
    An empty value is now, as git reads a date that says nothing
    (git 2.47: ``--since=`` lists no past commit).

    Args:
        value (str | None): the flag's value.
        flag (str): flag name, for error attribution.
        now (int): the invocation's clock, in epoch seconds.
    """
    if value is None:
        return None
    if value == "":
        return float(now)
    parsed = iso_timestamp(value)
    if parsed is not None:
        return parsed
    try:
        return float(value)
    except ValueError as exc:
        raise BadDateError(flag, value) from exc


def _window_end(
    fl: FlagView, names: tuple[str, str], flag: str, now: int
) -> float | None:
    """One end of the date window, from the last of its two spellings.

    ``--after`` and ``--since`` (``--before`` and ``--until``) set one
    limit, and each occurrence overwrites it, so the one typed last wins.

    Args:
        fl (FlagView): the log flags.
        names (tuple[str, str]): the two dests of the one limit.
        flag (str): flag name, for error attribution.
        now (int): the invocation's clock, in epoch seconds.
    """
    typed = fl.typed_order(*names)
    return _timestamp(fl.as_str(typed[-1]) if typed else None, flag, now)


def pretty_format(fl: FlagView) -> LogFormat:
    """Read display formats in command-line order, as Git does.

    Each occurrence is validated before a later option replaces it.
    ``--oneline`` sets the format; its abbreviation side effect is read
    separately by the caller. Bare ``--pretty`` resets to medium, while
    bare ``--format`` is always an error (Git 2.50.1).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    pretty = MEDIUM
    for key, raw in fl.occurrences("oneline", "pretty", "format"):
        if key == "oneline":
            if raw is True:
                pretty = LogFormat(kind="oneline")
        elif isinstance(raw, str):
            pretty = parse_pretty(raw, fl.raw("date") is not None)
        elif raw is True:
            if key == "format":
                raise UnrecognizedArgumentError("--format")
            pretty = MEDIUM
    return pretty


def _pattern(
    value: str, syntax: str, ignore_case: bool, origin: str, utf8: bool
) -> LinePattern:
    """One ``--grep``, ``--author`` or ``--committer`` pattern, compiled.

    Every syntax uses mirage-rs. Basic and extended expressions keep
    regcomp's dialect; fixed strings and Perl patterns use its line
    matcher. A refusal names the pattern's origin as git does.

    Args:
        value (str): the pattern as typed.
        syntax (str): which of ``PATTERN_SYNTAXES`` reads it.
        ignore_case (bool): ``-i``/``--regexp-ignore-case``.
        origin (str): git's name for where the pattern came from.
        utf8 (bool): a UTF-8 locale: characters, not bytes, and case
            folded by Unicode.
    """
    try:
        if syntax in (PERL_REGEXP, FIXED_STRINGS):
            return LineRegex(
                [byte_view(value, utf8)],
                "perl" if syntax == PERL_REGEXP else "fixed",
                ignore_case,
                utf8,
                git=True,
            )
        return posix_regex(
            byte_view(value, utf8),
            syntax == EXTENDED_REGEXP,
            "posix",
            ignore_case,
            utf8,
        )
    except RegexError as exc:
        raise PatternCompileError(origin, value, exc.message) from exc


def _pickaxe_pattern(value: str, ignore_case: bool, utf8: bool) -> PosixRegex:
    """A ``-G`` or ``--pickaxe-regex`` pattern, compiled as git's
    diffcore-pickaxe compiles it: POSIX extended whatever -E, -F or -P
    say, ``-i`` folding case, and matched one line at a time
    (REG_NEWLINE). Linux regcomp keeps dot off NUL, unlike Darwin.

    Args:
        value (str): the pattern as typed.
        ignore_case (bool): ``-i``/``--regexp-ignore-case``.
        utf8 (bool): a UTF-8 locale.
    """
    try:
        return posix_regex(
            byte_view(value, utf8), True, "posix", ignore_case, utf8, True
        )
    except RegexError as exc:
        raise GitError(f"invalid regex: {exc.message}") from exc


def parse_flags(
    fl: FlagView, env: Mapping[str, str] | None = None
) -> LogFlags:
    """Read the raw log flag kwargs into a frozen struct.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        env (Mapping[str, str] | None): the command environment, whose
            ``TZ`` and ``GIT_TEST_DATE_NOW`` set the clock dates are
            rendered by.
    """
    oneline = fl.as_bool("oneline")
    short = False
    for name, _ in fl.occurrences(
        "abbrev_commit", "no_abbrev_commit", "oneline"
    ):
        short = name != "no_abbrev_commit"
    pretty = pretty_format(fl)
    left_only = fl.as_bool("left_only")
    right_only = fl.as_bool("right_only")
    if left_only and right_only:
        # git stops at the second of the two and names it first.
        first, _ = fl.occurrences("left_only", "right_only")[0]
        raise (
            IncompatibleLogOptionsError("--right-only", "--left-only")
            if first == "left_only"
            else IncompatibleLogOptionsError(
                "--left-only", "--right-only/--cherry"
            )
        )
    graph = fl.as_bool("graph")
    if graph and fl.as_bool("reverse"):
        raise IncompatibleLogOptionsError("--graph", "--reverse")
    order: Literal["default", "topo", "date"] = "topo" if graph else "default"
    for name in fl.typed_order("topo_order", "date_order"):
        if fl.as_bool(name):
            order = "topo" if name == "topo_order" else "date"
    ignore_case = fl.as_bool("regexp_ignore_case")
    utf8 = utf8_locale(env)
    syntax = BASIC_REGEXP
    for key, _ in fl.occurrences(*PATTERN_SYNTAXES):
        syntax = key
    committers = tuple(
        _pattern(value, syntax, ignore_case, HEADER_ORIGIN, utf8)
        for value in fl.as_list("committer")
    )
    authors = tuple(
        _pattern(value, syntax, ignore_case, HEADER_ORIGIN, utf8)
        for value in fl.as_list("author")
    )
    greps = tuple(
        _pattern(value, syntax, ignore_case, COMMAND_LINE_ORIGIN, utf8)
        for values in fl.as_list("grep")
        for value in values.split("\n")
    )
    search = fl.as_str("S")
    changed = fl.as_str("G")
    for option, value in (("-S", search), ("-G", changed)):
        if value == "":
            raise UsageError(
                "", f"error: {option} requires a non-empty argument\n"
            )
    if search is not None and changed is not None:
        raise IncompatibleLogOptionsError("-G", "-S", "--find-object")
    pickaxe = None
    if search is not None or changed is not None:
        needle: bytes | PosixRegex | None = None
        if isinstance(search, str):
            needle = (
                _pickaxe_pattern(search, ignore_case, utf8)
                if fl.as_bool("pickaxe_regex")
                else encode_text(search)
            )
        pickaxe = Pickaxe(
            needle=needle,
            changed=None
            if changed is None
            else _pickaxe_pattern(changed, ignore_case, utf8),
            ignore_case=ignore_case,
            force_text=fl.as_bool("text"),
            every=fl.as_bool("pickaxe_all"),
        )
    max_count = fl.as_int("max_count")
    clock = date_clock(env)
    return LogFlags(
        authors=authors,
        committers=committers,
        greps=greps,
        ignore_case=ignore_case,
        date=parse_date_mode(fl.as_str("date", "default"), clock),
        # git reads a negative count as no limit at all.
        max_count=None
        if max_count is not None and max_count < 0
        else max_count,
        min_parents=2 if fl.as_bool("merges") else fl.as_int("min_parents"),
        max_parents=1 if fl.as_bool("no_merges") else fl.as_int("max_parents"),
        first_parent=fl.as_bool("first_parent"),
        oneline=oneline,
        reverse=fl.as_bool("reverse"),
        skip=fl.as_int("skip", 0),
        all_match=fl.as_bool("all_match"),
        pickaxe=pickaxe,
        since=_window_end(fl, ("after", "since"), "--since", clock.now),
        until=_window_end(fl, ("before", "until"), "--until", clock.now),
        pretty=pretty,
        abbrev_commit=short,
        graph=graph,
        order=order,
        boundary=fl.as_bool("boundary"),
        left_right=fl.as_bool("left_right"),
        side=LEFT_MARK if left_only else RIGHT_MARK if right_only else None,
        merge_diffs=fl.as_bool("m")
        or any(
            value in PARENT_DIFFS for _, value in fl.occurrences("diff_merges")
        ),
    )


# The options a walk reads only with a value joined on (``--x=value``); of
# these ``log`` and its kin take ``--glob`` and ``--exclude`` either way.
JOINED_OPTIONS = ("max_parents", "min_parents", "glob", "exclude")


def bare_option(fl: FlagView) -> str | None:
    """The first of ``JOINED_OPTIONS`` a line gives no value, which makes it
    one the walk does not have; None for none. git reads the word after it
    as an operand, and says so of the option last (git 2.50.1).

    Args:
        fl (FlagView): the verb's flags.
    """
    typed = fl.occurrences(*JOINED_OPTIONS)
    bare = (name for name, value in typed if value is True)
    return next(("--" + name.replace("_", "-") for name in bare), None)


# The ``--diff-merges`` values that diff a merge against its parents, one
# by one or the first alone.
PARENT_DIFFS = frozenset(("on", "1", "m", "separate", "first-parent"))


async def walk_operands(
    ctx: Context,
    fl: FlagView,
    repo: BaseRepo,
    location: RepoLocation,
    texts: Sequence[str],
    permuted: bool = False,
) -> tuple[tuple[str, ...], tuple[PathPattern, ...]]:
    """A walk's revisions, each option of ``PLACED_OPTIONS`` where it was
    typed among them, and the pathspecs the walk is limited to; see
    ``_operands``. A count stands there as ``--do-walk``, which it also is
    but for ``shortlog`` (git 2.50.1).

    Args:
        ctx (Context): the line's context, carrying its argv.
        fl (FlagView): the verb's flags, for where the line runs.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): where it was discovered.
        texts (Sequence[str]): the operands.
        permuted (bool): whether options may follow the paths, as
            ``shortlog`` takes its own.

    Raises:
        LateOptionError: an option follows a path.
    """
    start = start_point(fl).virtual
    leading, marked = split_marked(tuple(texts), ctx.argv)
    dashed = MARKER in ctx.argv
    vfs = require_vfs(ctx)
    present = (
        frozenset()
        if dashed
        else await _present_operands(vfs, location, start, leading)
    )
    revisions, paths = await asyncio.to_thread(
        _operands,
        repo,
        leading,
        dashed,
        present,
        location.prefix is not None,
    )
    late = None if permuted else _late_option(ctx.argv, paths)
    if late is not None:
        raise LateOptionError(late)
    words = list(revisions)
    count = () if permuted else ("max_count",)
    typed = fl.occurrences(OPERAND, *PLACED_OPTIONS, *count)
    for at, (name, value) in enumerate(typed):
        if name == "max_count":
            words.insert(at, DO_WALK)
        elif name != OPERAND and value is not False:
            option = "--" + name.replace("_", "-")
            words.insert(at, option if value is True else f"{option}={value}")
    return (
        tuple(words),
        pathspec_patterns(location, path_base(location), (*paths, *marked)),
    )


def _late_option(argv: tuple[str, ...], paths: tuple[str, ...]) -> str | None:
    """The first option typed after a line's first path, None for none.

    Args:
        argv (tuple[str, ...]): the line's words.
        paths (tuple[str, ...]): the paths with no ``--`` before them.
    """
    if not paths or argv[-len(paths) :] == paths or paths[0] not in argv:
        return None
    after = argv[argv.index(paths[0]) + 1 :]
    return next((word for word in after if word.startswith("-")), None)


def names_revisions(words: tuple[str, ...]) -> bool:
    """Whether a walk's words ask for any commit, rather than leave it at
    HEAD: a revision does, and an option that lists refs, though it finds
    none.

    Args:
        words (tuple[str, ...]): the words, as ``walk_operands`` gives
            them.
    """
    modes = (NOT_OPTION, NO_WALK, DO_WALK, EXCLUDE_OPTION)
    return any(word.partition("=")[0] not in modes for word in words)


def walk_ends(
    repo: BaseRepo, words: tuple[str, ...], no_walk: str | None = None
) -> WalkEnds:
    """Where a walk's words start it and stop it, HEAD when they name
    nothing.

    The tips are in the order typed, since commits of the same second
    print in the order the walk was given them. ``--not`` swaps what the
    words after it show and hide until the next one, ``--exclude`` speaks
    to the next option that lists refs, and anything hidden makes the
    line a walk again, as ``--do-walk`` does (git 2.50.1).

    Args:
        repo (BaseRepo): the opened repository.
        words (tuple[str, ...]): the words, as ``walk_operands`` gives
            them.
        no_walk (str | None): what the verb does without ``--no-walk``.

    Raises:
        NoWalkOrderError: ``--no-walk`` names no order there is.
        UnbornBranchError: the line leaves it at HEAD, which has no commit.
    """
    # HEAD stands for itself, whatever ``--not`` says.
    tips = [] if names_revisions(words) else [_head_commit(repo)]
    hidden: set[bytes] = set()
    left: set[bytes] = set()
    excludes: list[str] = []
    negated = False
    for word in words:
        name, has_value, value = word.partition("=")
        if word == NOT_OPTION:
            negated = not negated
            continue
        if word == DO_WALK:
            no_walk = None
            continue
        if name == NO_WALK:
            no_walk = value if has_value else SORTED
            if no_walk not in (SORTED, UNSORTED):
                raise NoWalkOrderError(no_walk)
            continue
        if name == EXCLUDE_OPTION:
            excludes.append(value)
            continue
        excluded: list[Commit] = []
        if word.startswith("--"):
            shown = _ref_commits(repo, word, excludes)
            excludes = []
        else:
            shown, excluded, lefts = split_revision(repo, word)
            left.update(commit.id for commit in lefts)
        tips.extend((*excluded, *shown))
        if negated:
            excluded = shown
        # Hiding a tree or a blob hides no commit, and still walks.
        if excluded or (
            not word.startswith("--") and word.startswith(NEGATION) != negated
        ):
            no_walk = None
        hidden.update(commit.id for commit in excluded)
    return WalkEnds(tuple(tips), frozenset(hidden), frozenset(left), no_walk)


def _head_commit(repo: BaseRepo) -> Commit:
    """The commit a walk starts from when its line names none.

    Args:
        repo (BaseRepo): the opened repository.

    Raises:
        UnbornBranchError: the branch HEAD is on has no commit.
    """
    try:
        return resolve_commit(repo, HEAD)
    except AmbiguousArgumentError as exc:
        branch = head_branch(repo) if isinstance(repo, Repo) else None
        if branch is None:
            raise
        raise UnbornBranchError(branch) from exc


async def _present_operands(
    vfs: Files, location: RepoLocation, start: str, texts: Sequence[str]
) -> frozenset[str]:
    """The operands that name something in the working tree, as git
    looks before it reads an operand as a path.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        texts (Sequence[str]): the operands.
    """
    found = set()
    for text in texts:
        if text and await exists(vfs, named_file(location, start, text)):
            found.add(text)
    return frozenset(found)


def _operands(
    repo: BaseRepo,
    leading: tuple[str, ...],
    dashed: bool,
    present: frozenset[str],
    inside: bool,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Split the operands before any ``--`` into revisions and paths.

    With ``--`` on the line they are all revisions, and one that resolves
    to nothing is a bad revision. Without it each is a revision while it
    resolves as one, whatever the object, and one that also names a file
    is refused as ambiguous, though only in the work tree; the first that
    does not resolve starts the paths, which then have to name something
    in the working tree, as every later operand does, unless it is a
    wildcard pattern (git 2.47.3). Synchronous, for a worker thread:
    resolving reads objects.

    Args:
        repo (BaseRepo): the opened repository.
        leading (tuple[str, ...]): the operands before any ``--``.
        dashed (bool): whether ``--`` is on the line.
        present (frozenset[str]): the operands that name a file.
        inside (bool): whether the line runs in the work tree.
    """
    for index, text in enumerate(leading):
        try:
            # The warnings resolving it gives are left to the walk, which
            # resolves it again.
            with unwarned(repo):
                split_revision(repo, text)
        except UnresolvedRevisionError as exc:
            if dashed:
                raise BadRevisionError(text) from exc
            if text not in present and not wildcard(text):
                if opens_magic(text):
                    raise AmbiguousArgumentError(text) from exc
                raise
            for later in leading[index + 1 :]:
                if later not in present and not wildcard(later):
                    raise NoSuchPathError(later) from None
            return leading[:index], leading[index:]
        if inside and text in present:
            raise RevisionAndFilenameError(text)
    return leading, ()


@contextmanager
def unwarned(repo: BaseRepo) -> Iterator[None]:
    """Drop the warnings that resolving revisions in the block gives, for
    ones the line resolves twice.

    Args:
        repo (BaseRepo): the opened repository.
    """
    warnings = repo.ambiguous if isinstance(repo, Repo) else None
    kept = 0 if warnings is None else len(warnings)
    try:
        yield
    finally:
        if warnings is not None:
            del warnings[kept:]


def peel_to_commit(repo: BaseRepo, sha: bytes) -> Commit | None:
    """Follow tag objects down to the commit a ref ultimately names.

    Args:
        repo (BaseRepo): repository whose store resolves the ids.
        sha (bytes): hex object id a ref points at.
    """
    obj = repo.object_store[ObjectID(sha)]
    while isinstance(obj, Tag):
        _, target = obj.object
        obj = repo.object_store[ObjectID(target)]
    return obj if isinstance(obj, Commit) else None


def _resolved_refs(
    repo: BaseRepo, names: Iterable[bytes]
) -> Iterator[tuple[bytes, bytes]]:
    """The named refs in that order, each with the id it holds, less a
    symbolic ref to an unborn branch.

    Args:
        repo (BaseRepo): the repository whose refs to read.
        names (Iterable[bytes]): full ref names.
    """
    for name in names:
        try:
            sha = repo.refs[Ref(name)]
        except KeyError as exc:
            logger.debug("ref %r names no commit yet: %s", name, exc)
            continue
        yield name, sha


def listed_tips(
    repo: BaseRepo, word: str, excludes: Sequence[str]
) -> list[tuple[str, str, bytes]]:
    """What the refs an option lists point at, in name order: each ref as
    the option spells it, its full name and the id. ``--all`` goes on to
    HEAD, then to the HEADs of the repository's other checkouts
    (git 2.50.1).

    Args:
        repo (BaseRepo): repository whose refs to enumerate.
        word (str): the option as typed.
        excludes (Sequence[str]): the ``--exclude`` patterns before it.
    """
    refs = [decode_text(ref) for ref in sorted(repo.refs.allkeys())]
    chosen = listed_refs(refs, word, excludes) or []
    every = word == ALL_REFS
    if every and not excluded_ref(HEAD, excludes):
        chosen.append((HEAD, HEAD))
    held = dict(_resolved_refs(repo, (encode_text(ref) for _, ref in chosen)))
    tips = [
        (short, ref, held[encode_text(ref)])
        for short, ref in chosen
        if encode_text(ref) in held
    ]
    if every and isinstance(repo, Repo):
        others = other_heads(repo.dispatch, repo.location, repo.refs)
        tips.extend(
            (name, name, sha)
            for name, _, sha in run_async_from_sync(others, repo.loop)
            if not excluded_ref(name, excludes)
        )
    return tips


def _ref_commits(
    repo: BaseRepo, word: str, excludes: Sequence[str]
) -> list[Commit]:
    """Every commit the refs an option lists point at, tags peeled.

    Args:
        repo (BaseRepo): repository whose refs to enumerate.
        word (str): the option as typed.
        excludes (Sequence[str]): the ``--exclude`` patterns before it.

    Raises:
        GitError: a ref names an object the repository lacks.
    """
    commits: list[Commit] = []
    for _, name, sha in listed_tips(repo, word, excludes):
        try:
            commit = peel_to_commit(repo, sha)
        except KeyError as exc:
            raise GitError(f"bad object {name}") from exc
        if commit is not None:
            commits.append(commit)
    return commits


def decoration_style(value: bytes) -> Decoration | None:
    """The decoration style a value names, None for none.

    A boolean word or number, ``short``, ``full`` or ``auto``, which
    decorates only a terminal and so never here.

    Args:
        value (bytes): the ``--decorate=`` or ``log.decorate`` value.
    """
    flag = maybe_bool(value)
    if flag is not None:
        return Decoration.SHORT if flag else Decoration.NONE
    if value == b"short":
        return Decoration.SHORT
    if value == b"full":
        return Decoration.FULL
    if value == b"auto":
        return Decoration.NONE
    return None


async def decoration_for(
    vfs: Files,
    location: RepoLocation,
    fl: FlagView,
    pretty: LogFormat,
) -> Decoration:
    """How a ``log`` or ``show`` line labels its commits.

    As git settles it (pinned against git 2.47.3): ``log.decorate`` sets
    the style, a value it cannot read meaning none, and the line's
    ``--decorate[=<style>]`` and ``--no-decorate`` override it, the last
    one typed winning; ``--pretty=raw`` ignores the config. A template
    that prints ``%d`` or ``%D`` is decorated even when nothing asked,
    by short names unless a style says full, and one that prints neither
    loads no labels at all.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        fl (FlagView): the line's flags.
        pretty (LogFormat): the line's format.

    Raises:
        InvalidDecorateError: a ``--decorate`` value that names no style.
    """
    style: Decoration | None = None
    for key, value in fl.occurrences("decorate", "no_decorate"):
        if key == "no_decorate":
            style = Decoration.NONE
        elif not isinstance(value, str):
            style = Decoration.SHORT
        else:
            style = decoration_style(encode_text(value))
            if style is None:
                raise InvalidDecorateError(value)
    if style is None and pretty.kind != "raw":
        configured = await config_values(vfs, location, b"log", b"decorate")
        if configured:
            style = decoration_style(configured[-1])
    if style is None:
        style = Decoration.NONE
    if pretty.kind not in TEMPLATE_KINDS:
        return style
    if not needs_decorations(pretty):
        return Decoration.NONE
    return Decoration.SHORT if style is Decoration.NONE else style


async def displayed(
    vfs: Files,
    location: RepoLocation,
    fl: FlagView,
    pretty: LogFormat,
) -> tuple[tuple[MailmapEntry, ...], bool, Decoration]:
    """How ``log`` and ``show`` present commits, once the repository's
    config can be read: the worktree ``.mailmap``, whether the header
    identities map through it (``log.mailmap`` unless the line's
    ``--[no-]mailmap`` says otherwise), and the decoration style.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        fl (FlagView): the line's flags.
        pretty (LogFormat): the line's format.

    Raises:
        BadConfigValueError: a ``log.mailmap`` git cannot read as a
            boolean.
        InvalidDecorateError: a ``--decorate`` value that names no style.
    """
    return (
        await load_mailmap(vfs, location),
        use_mailmap(
            fl, await config_bool(vfs, location, b"log", b"mailmap", True)
        ),
        await decoration_for(vfs, location, fl, pretty),
    )


def _label_excludes(repo: BaseRepo) -> list[str] | None:
    """The patterns of the refs the config leaves unlabelled, None while
    it names no set of its own: no ``log.excludeDecoration``, and no
    ``log.initialDecorationSet=all`` (git 2.50.1).

    Args:
        repo (BaseRepo): the opened repository.
    """
    if not isinstance(repo, Repo):
        return None
    cfg = run_async_from_sync(
        read_config(repo.dispatch, repo.location), repo.loop
    )
    excluded = multivar(cfg, (b"log",), b"excludedecoration")
    initial = multivar(cfg, (b"log",), b"initialdecorationset")
    if not excluded and initial[-1:] != [b"all"]:
        return None
    return [decode_text(pattern) for pattern in excluded]


def _labelled(name: bytes, excluded: Sequence[str] | None) -> bool:
    """Whether a ref is labelled.

    An exclude pattern names a ref or a folder of them, with or without
    its ``refs/``, or is a glob whose ``*`` crosses a ``/`` (git 2.50.1).

    Args:
        name (bytes): the full ref name.
        excluded (Sequence[str] | None): the exclude patterns, None for
            the default set.
    """
    if excluded is None:
        return name in LABELLED or name.startswith(LABELLED_PREFIXES)
    ref = decode_text(name)
    for pattern in excluded:
        full = pattern
        if pattern != HEAD and not pattern.startswith("refs/"):
            full = f"refs/{pattern}"
        full = full.removesuffix("/")
        if fnmatch(ref, full) or ref.startswith(f"{full}/"):
            return False
    return True


def decorations(
    repo: BaseRepo,
    style: Decoration = Decoration.SHORT,
    every: bool = False,
) -> dict[bytes, list[str]] | None:
    """Ref labels per commit, in the order git prints them; None for a
    line that prints none.

    git walks refs alphabetically and prepends each label, so a
    commit's labels read in reverse ref order; HEAD is pulled to the
    front, spelled ``HEAD -> branch`` when attached (the branch's own
    label is absorbed) and ``HEAD`` alone when detached. Pinned against
    git 2.50. A shallow repository's boundary commits lead with
    ``grafted`` (git 2.47.3).

    Args:
        repo (BaseRepo): repository whose refs to enumerate.
        style (Decoration): ``FULL`` keeps each ref's whole name,
            ``NONE`` loads nothing; anything else shortens it.
        every (bool): label every ref, as ``rev-list`` does, not only
            the ones ``log`` and ``show`` do.
    """
    if style is Decoration.NONE:
        return None
    full = style is Decoration.FULL
    excluded = [] if every else _label_excludes(repo)
    labels: dict[bytes, list[str]] = {}
    names = [
        name
        for name in sorted(repo.refs.allkeys())
        if name != HEADREF and _labelled(name, excluded)
    ]
    for name, sha in _resolved_refs(repo, names):
        try:
            commit = peel_to_commit(repo, sha)
        except KeyError as exc:
            logger.debug("ref %r names an object we lack: %s", name, exc)
            continue
        if commit is None:
            continue
        labels.setdefault(commit.id, []).insert(0, _ref_label(name, full))
    if _labelled(HEADREF, excluded):
        _decorate_head(repo, labels, full)
    for sha in sorted(repo.get_shallow()):
        labels.setdefault(sha, []).insert(0, GRAFTED)
    return labels


def _ref_label(name: bytes, full: bool) -> str:
    """One ref's decoration label, in git's spelling, by its short or
    its full name.

    Args:
        name (bytes): the full ref name.
        full (bool): keep the whole name.
    """
    text = decode_text(name)
    if name.startswith(LOCAL_TAG_PREFIX):
        return f"tag: {text if full else text[len(LOCAL_TAG_PREFIX) :]}"
    if full:
        return text
    if name.startswith(LOCAL_BRANCH_PREFIX):
        return text[len(LOCAL_BRANCH_PREFIX) :]
    if name.startswith(LOCAL_REMOTE_PREFIX):
        return text[len(LOCAL_REMOTE_PREFIX) :]
    return text


def _decorate_head(
    repo: BaseRepo, labels: dict[bytes, list[str]], full: bool
) -> None:
    """Prepend the HEAD label, absorbing that of the branch it is on; a
    HEAD on any other ref stands alone (git 2.50.1).

    Args:
        repo (BaseRepo): repository whose HEAD to read.
        labels (dict[bytes, list[str]]): per-commit labels to amend.
        full (bool): label by full ref names.
    """
    try:
        chain, sha = repo.refs.follow(HEADREF)
    except KeyError:
        return
    if sha is None:
        return
    commit = peel_to_commit(repo, sha)
    if commit is None:
        return
    names = labels.setdefault(commit.id, [])
    branch = _ref_label(chain[-1], full)
    if chain[-1].startswith(LOCAL_BRANCH_PREFIX) and branch in names:
        names.remove(branch)
        names.insert(0, f"HEAD -> {branch}")
    else:
        names.insert(0, "HEAD")


class _Simplifier:
    """git's default history simplification, for a walk limited to paths.

    A commit is shown when it is not TREESAME to its parents, its tree and
    theirs holding the same entries at the paths: a root when the paths hold
    anything, a commit with one parent when it changed them, and a merge
    only when no parent is TREESAME to it. A merge TREESAME to a parent
    leads on to the first such parent alone, so history the paths came by
    some other way drops out. A parent the walk hid on its way down does not
    count, while one it was told to hide (``^A``, a range's left end, the
    merge base of ``A...B``) does (git 2.47.3). A merge with no parent that
    counts is shown when it differs from any, and ``--first-parent`` still
    counts the second (git 2.50.1). When merges are diffed against each
    parent (``-m``, ``--diff-merges=first-parent``) git keeps their whole
    history instead: a merge leads on to every parent and is shown when it
    differs from any of them, or always where ``--graph`` draws the history.

    Args:
        repo (BaseRepo): repository holding the commits.
        patterns (tuple[PathPattern, ...]): the pathspecs.
        full (bool): keep merges' whole history.
        graph (bool): ``--graph``.
        bottoms (frozenset[bytes]): the commits the walk was told to
            hide.
    """

    def __init__(
        self,
        repo: BaseRepo,
        patterns: tuple[PathPattern, ...],
        full: bool = False,
        graph: bool = False,
        bottoms: frozenset[bytes] = frozenset(),
    ) -> None:
        self._repo = repo
        self._patterns = patterns
        self._full = full
        self._graph = graph
        self._bottoms = bottoms
        self._views: dict[bytes, bytes | None] = {}
        self._nearest: dict[bytes, tuple[bytes, ...]] = {}
        self._hidden: Set[bytes] = frozenset()
        self.followed: dict[bytes, tuple[bytes, ...]] = {}
        self.shown: dict[bytes, bool] = {}

    def _view(self, sha: bytes) -> bytes | None:
        """A digest of the entries one commit holds at the paths, None
        when they hold nothing.

        The walk only asks whether two commits hold the same entries, so
        only the digest is kept, and a path log over a long history does
        not hold every file at every commit.

        Args:
            sha (bytes): the commit id.
        """
        if sha not in self._views:
            held = entries(
                self._repo,
                read_commit(self._repo, sha).tree,
                True,
                self._patterns,
            )
            self._views[sha] = (
                hashlib.sha1(
                    b"".join(
                        b"%o %s\0%s" % (mode, path, oid)
                        for path, (mode, oid) in sorted(held.items())
                    ),
                    usedforsecurity=False,
                ).digest()
                if held
                else None
            )
        return self._views[sha]

    def follow(
        self, commit: Commit, parents: Sequence[bytes], hidden: Set[bytes]
    ) -> list[bytes]:
        """Settle whether a walked commit is shown, and the parents it
        leads on to.

        Args:
            commit (Commit): the commit, just taken off the queue.
            parents (Sequence[bytes]): the parents the walk would follow.
            hidden (Set[bytes]): the commits hidden so far.
        """
        self._hidden = hidden

        def counts(parent: bytes) -> bool:
            return parent not in hidden or parent in self._bottoms

        mine = self._view(commit.id)
        followed = list(parents)
        counted = [parent for parent in parents if counts(parent)]
        # --first-parent hands over one parent of several.
        weighed = commit.parents[: len(parents) + 1]
        compared = counted if any(map(counts, weighed)) else parents
        if not commit.parents:
            shown = mine is not None
        elif len(commit.parents) == 1:
            shown = mine != self._view(commit.parents[0])
        elif self._full:
            shown = self._graph or any(self._view(p) != mine for p in compared)
        else:
            same = next((p for p in counted if self._view(p) == mine), None)
            shown = same is None and any(
                self._view(p) != mine for p in compared
            )
            if same is not None:
                followed = [same]
        self.shown[commit.id] = shown
        self.followed[commit.id] = tuple(followed)
        return followed

    def rewritten(self, commit: Commit) -> tuple[bytes, ...]:
        """A shown commit's parents as ``--graph`` sees them: each followed
        parent, or the nearest shown commits it leads on to when it is
        not shown itself, a hidden one standing for itself.

        Args:
            commit (Commit): a shown commit.
        """
        out: dict[bytes, None] = {}
        for parent in self.followed.get(commit.id, ()):
            out.update(dict.fromkeys(self._shown_below(parent)))
        return tuple(out)

    def _known(self, sha: bytes) -> tuple[bytes, ...] | None:
        """The nearest shown commits at or below one, None while they are
        not worked out yet.

        Args:
            sha (bytes): the commit id.
        """
        if self.shown.get(sha) or sha in self._hidden:
            return (sha,)
        if sha not in self.followed:
            return ()
        return self._nearest.get(sha)

    def _shown_below(self, sha: bytes) -> tuple[bytes, ...]:
        """The nearest shown commits at or below one the walk followed,
        itself when it is shown.

        Worked out from the bottom on a stack of its own, since a path
        can go unchanged for longer than the interpreter can recurse.

        Args:
            sha (bytes): the commit id.
        """
        stack = [sha]
        while stack:
            top = stack[-1]
            if self._known(top) is not None:
                stack.pop()
                continue
            waiting = [p for p in self.followed[top] if self._known(p) is None]
            if waiting:
                stack.extend(reversed(waiting))
                continue
            out: dict[bytes, None] = {}
            for parent in self.followed[top]:
                out.update(dict.fromkeys(self._known(parent) or ()))
            self._nearest[top] = tuple(out)
            stack.pop()
        return self._known(sha) or ()


def _hide(
    shas: Iterable[bytes], hidden: set[bytes], known: Mapping[bytes, Commit]
) -> None:
    """Hide commits, and all that is known to lie below them.

    Args:
        shas (Iterable[bytes]): the ids to hide.
        hidden (set[bytes]): takes every id hidden.
        known (Mapping[bytes, Commit]): the commits read so far, by id.
    """
    stack = list(shas)
    while stack:
        sha = stack.pop()
        if sha not in hidden:
            hidden.add(sha)
            stack.extend(known[sha].parents if sha in known else ())


def _hide_tips(ends: WalkEnds, hidden: set[bytes]) -> None:
    """Hide what a line hides before any walk: the tips it says and their
    parents (git 2.50.1).

    Args:
        ends (WalkEnds): where the walk starts and stops.
        hidden (set[bytes]): takes every id hidden.
    """
    known: dict[bytes, Commit] = {c.id: c for c in ends.tips}
    hidden.update(ends.hidden)
    for sha in ends.hidden:
        _hide(known[sha].parents, hidden, known)


def _walk_history(
    repo: BaseRepo,
    ends: WalkEnds,
    first_parent: bool,
    left: set[bytes],
    simplify: _Simplifier | None = None,
) -> Iterator[Commit]:
    """Walk history from a set of commits, newest first, along every
    parent.

    Ordered by committer time with ties broken by insertion, which is
    what a git log without ``--topo-order`` prints. Each commit is
    visited once however many branches reach it.

    A hidden commit takes its whole ancestry out of the walk, through every
    parent even under ``--first-parent``, which is how git carries a range's
    exclusion. Its parents are hidden from the start and theirs once it
    leaves the queue, with everything known to lie below, which settles what
    a merge limited to paths is compared with. With anything hidden the walk
    is git's limited one: it holds what it finds, so a commit that a later
    hidden one turns out to reach still drops out, and it runs past the
    point where every queued commit is hidden by git's slop of five hidden
    commits, restarted whenever one is dated no older than the last shown
    one. That slack is what keeps a history whose dates run backwards from
    leaking commits the hidden side reaches late. Synchronous, for a worker
    thread.

    Args:
        repo (BaseRepo): repository to walk.
        ends (WalkEnds): where the walk starts and stops.
        first_parent (bool): ``--first-parent``.
        left (set[bytes]): the ``A`` of each ``A...B``, to which the walk
            adds every parent it goes on to from one.
        simplify (_Simplifier | None): the path limiting that picks which
            parents a commit leads on to, None to follow them all.
    """
    seen: dict[bytes, Commit] = {}
    excluded: set[bytes] = set()
    queue: list[Commit] = []
    held: list[Commit] = []

    def add(commit: Commit) -> None:
        if commit.id not in seen:
            seen[commit.id] = commit
            queue.append(commit)

    for commit in ends.tips:
        add(commit)
    _hide_tips(ends, excluded)
    limited = bool(ends.hidden)
    slop = SLOP
    date = math.inf
    while queue:
        queue.sort(key=lambda commit: -commit.commit_time)
        commit = queue.pop(0)
        if commit.id in excluded:
            for below in commit.parents:
                _hide((below,), excluded, seen)
                if below not in seen:
                    add(read_commit(repo, below))
                    _hide(seen[below].parents, excluded, seen)
            if not queue:
                break
            newest = max(queued.commit_time for queued in queue)
            if date <= newest or any(
                queued.id not in excluded for queued in queue
            ):
                slop = SLOP
            else:
                slop -= 1
            if slop == 0:
                break
            continue
        date = commit.commit_time
        parents: Sequence[bytes] = (
            commit.parents[:1] if first_parent else commit.parents
        )
        if simplify is not None:
            parents = simplify.follow(commit, parents, excluded)
        if commit.id in left:
            left.update(parents)
        if limited:
            held.append(commit)
        else:
            yield commit
        for parent in parents:
            if parent not in seen:
                add(read_commit(repo, parent))
    yield from (commit for commit in held if commit.id not in excluded)


def _sort_commits(
    commits: list[Commit],
    order: Literal["topo", "date"],
    parents: Mapping[bytes, tuple[bytes, ...]] | None = None,
) -> list[Commit]:
    """Order a walk's commits so no parent comes before any of its
    children.

    A commit is ready once every child of it in the list is printed;
    children outside the list do not hold it back, and every parent
    counts, ``--first-parent`` or not. ``topo`` prints the commit a
    printed child made ready last before the next tip in walk order, so
    a merge's last parent's line runs to its end before an earlier
    parent's: git 2.50.1 prints ``M P2b P2a P1b P1a base`` for a merge
    ``M`` of ``P1b`` and ``P2b`` whatever their dates. ``date`` prints the
    newest ready commit, ties in the order they became ready, the tips
    first in walk order.

    Args:
        commits (list[Commit]): the walk, newest first.
        order (Literal["topo", "date"]): ``--topo-order`` or
            ``--date-order``.
        parents (Mapping[bytes, tuple[bytes, ...]] | None): the parents
            to order by, each commit's own when None.
    """

    def parents_of(commit: Commit) -> Sequence[bytes]:
        return commit.parents if parents is None else parents[commit.id]

    by_id: dict[bytes, Commit] = {commit.id: commit for commit in commits}
    unprinted_children: dict[bytes, int] = dict.fromkeys(by_id, 0)
    for listed in commits:
        for parent_id in parents_of(listed):
            if parent_id in unprinted_children:
                unprinted_children[parent_id] += 1
    tips = [c for c in commits if not unprinted_children[c.id]]
    printed: list[Commit] = []

    def print_commit(commit: Commit) -> list[Commit]:
        printed.append(commit)
        freed = []
        for parent_id in parents_of(commit):
            if parent_id in unprinted_children:
                unprinted_children[parent_id] -= 1
                if not unprinted_children[parent_id]:
                    freed.append(by_id[parent_id])
        return freed

    if order == "topo":
        freed: list[Commit] = []
        upcoming = iter(tips)
        while True:
            current = freed.pop() if freed else next(upcoming, None)
            if current is None:
                return printed
            freed.extend(print_commit(current))
    # The ready commits on a heap keyed newest first and then earliest
    # readied, so the next one to print is at its top.
    arrivals = itertools.count()
    ready = [(-tip.commit_time, next(arrivals), tip.id) for tip in tips]
    heapq.heapify(ready)
    while ready:
        for parent in print_commit(by_id[heapq.heappop(ready)[2]]):
            heapq.heappush(
                ready, (-parent.commit_time, next(arrivals), parent.id)
            )
    return printed


def _in_window(when: int, flags: LogFlags) -> bool:
    """Whether a date is inside ``--since``/``--until``.

    Args:
        when (int): the commit's date, or a reflog's move's.
        flags (LogFlags): the parsed invocation.
    """
    if flags.since is not None and when < flags.since:
        return False
    return flags.until is None or when <= flags.until


def _hits(pattern: LinePattern, text: str) -> bool:
    """Whether a ``--grep``, ``--author`` or ``--committer`` pattern
    matches ``text``.

    Args:
        pattern (LinePattern): the compiled pattern.
        text (str): the line or identity.

    Raises:
        PatternLimitError: a -P search gave up at PCRE2's match limit.
    """
    if isinstance(pattern, PosixRegex):
        return (
            pattern.search_blocking(byte_view(text, pattern.utf8)) is not None
        )
    try:
        return pattern.matches_blocking(byte_view(text, pattern.utf8))
    except SearchLimit as exc:
        raise PatternLimitError from exc


def _message_matches(
    message: bytes, greps: tuple[LinePattern, ...], every: bool
) -> bool:
    """Whether the ``--grep`` patterns match the message.

    git searches the message a line at a time, so ``^`` and ``$`` anchor
    to a line, and never the author or committer header.

    Args:
        message (bytes): the commit message.
        greps (tuple[LinePattern, ...]): the ``--grep`` patterns.
        every (bool): ``--all-match``: each has to match some line.
    """
    # A byte that is no part of a character stays itself, as git matches it.
    lines = decode_text(message).split("\n")
    matched = (any(_hits(grep, line) for line in lines) for grep in greps)
    return all(matched) if every else any(matched)


def _ident_matches(
    ident: bytes,
    patterns: tuple[LinePattern, ...],
    mailmap: tuple[MailmapEntry, ...],
) -> bool:
    """Whether an ``--author`` or ``--committer`` pattern matches.

    Args:
        ident (bytes): the recorded ``Name <email>``.
        patterns (tuple[LinePattern, ...]): the alternatives.
        mailmap (tuple[MailmapEntry, ...]): the entries that map the
            identity first, empty under ``--no-mailmap``.
    """
    # The map is read as text, so the identity is looked up the same way;
    # one it leaves alone is matched as its own bytes.
    text = decode_text(ident)
    mapped = mapped_identity(text, mailmap)
    subject = decode_text(ident) if mapped == text else mapped
    return any(_hits(pattern, subject) for pattern in patterns)


def _filters_pass(commit: Commit, flags: LogFlags) -> bool:
    """Whether a commit passes ``--author``, ``--grep``, ``--merges``,
    ``--no-merges`` and kin.

    Several ``--author``s or several ``--grep``s are alternatives, except
    that ``--all-match`` asks for every ``--grep``, while an ``--author``
    and a ``--grep`` must both match.

    Args:
        commit (Commit): the commit.
        flags (LogFlags): the parsed invocation.
    """
    mailmap = flags.mailmap if flags.use_mailmap else ()
    for ident, patterns in (
        (commit.author, flags.authors),
        (commit.committer, flags.committers),
    ):
        if patterns and not _ident_matches(ident, patterns, mailmap):
            return False
    if flags.greps and not _message_matches(
        commit.message, flags.greps, flags.all_match
    ):
        return False
    count = len(commit.parents)
    if flags.min_parents is not None and count < flags.min_parents:
        return False
    return not (
        flags.max_parents is not None
        and flags.max_parents >= 0
        and count > flags.max_parents
    )


def _boundary_of(
    repo: BaseRepo,
    steps: list[WalkStep],
    dropped: Set[bytes],
    order: Literal["topo", "date"] | None,
    parents: Mapping[bytes, tuple[bytes, ...]],
    followed: Mapping[bytes, tuple[bytes, ...]],
) -> list[Commit]:
    """The commits ``--boundary`` prints after the walk, in git's order.

    A boundary commit is a parent, any parent, of a walked commit that
    the walk did not take itself: a hidden one, one a filter left out, or
    one past ``-n``. A pickaxe does not leave a commit out of the walk, so
    the parents of a commit it passed by count too; the paths do.

    They print in the reverse of the order the walked commits first name
    them in, except that none comes before a child of its own (git 2.50.1).

    Args:
        repo (BaseRepo): repository holding the commits.
        steps (list[WalkStep]): the walked commits.
        dropped (Set[bytes]): the commits of the side the line leaves
            out, which bound nothing.
        order (Literal["topo", "date"] | None): ``date`` under
            ``--date-order``. None where git has not read whose child
            each is: under ``--no-walk`` without paths.
        parents (Mapping[bytes, tuple[bytes, ...]]): the parents the
            walk prints its commits with, each commit's own when absent.
        followed (Mapping[bytes, tuple[bytes, ...]]): the parents paths
            cut a commit down to, each commit's own when absent.
    """
    walked = {step.commit.id for step in steps} | dropped
    named = dict.fromkeys(
        parent
        for step in steps
        for parent in parents.get(step.commit.id, tuple(step.commit.parents))
        if parent not in walked
    )
    found = [read_commit(repo, sha) for sha in reversed(named)]
    if order is None:
        return found
    return _sort_commits(
        found,
        order,
        {c.id: followed.get(c.id, tuple(c.parents)) for c in found},
    )


def _named_commits(
    ends: WalkEnds, first_parent: bool, simplify: _Simplifier | None
) -> Iterator[Commit]:
    """The commits a line names, each once, for ``--no-walk``.

    Args:
        ends (WalkEnds): the commits, and the order they print in.
        first_parent (bool): ``--first-parent``.
        simplify (_Simplifier | None): the path limiting that settles
            which are shown, None for no paths.
    """
    hidden: set[bytes] = set()
    _hide_tips(ends, hidden)
    named = {c.id: c for c in ends.tips if c.id not in hidden}
    commits = list(named.values())
    if ends.no_walk == SORTED:
        commits.sort(key=lambda commit: -commit.commit_time)
    for commit in commits:
        if simplify is not None:
            parents = commit.parents[:1] if first_parent else commit.parents
            simplify.follow(commit, parents, frozenset())
        yield commit


def walked(
    repo: BaseRepo,
    ends: WalkEnds,
    flags: LogFlags,
    diff: DiffFlags = PLUMBING_DIFF,
) -> Walk:
    """The commits a log walks, in the order it walks them.

    Order of operations is git's: walk history, drop what the filters
    reject, pass ``--skip`` commits by, and cut at ``-n`` printed commits. A
    topological or date order needs the whole walk first (git's limited
    walk), and is taken over the commits inside the date window before the
    other filters run. The pickaxe is the one filter that leaves a commit in
    the walk: git still draws it into the graph and only declines to print
    it, which is why ``--graph -S`` shows ``...`` rows.

    ``-n`` cannot be pushed into the walker when a pickaxe is active,
    because the limit counts commits that survive the filter, not
    commits visited.

    Args:
        repo (BaseRepo): repository to walk.
        ends (WalkEnds): where the walk starts and stops.
        flags (LogFlags): the parsed invocation.
        diff (DiffFlags): the diff the pickaxe searches: its renames,
            its merge diff and its paths.

    Raises:
        IncompatibleLogOptionsError: ``--graph`` has no walk to draw.
    """
    if ends.no_walk is not None and flags.graph:
        raise IncompatibleLogOptionsError(NO_WALK, "--graph")
    if flags.max_count == 0:
        return Walk((), frozenset())
    diff = replace(diff, pickaxe=flags.pickaxe)
    simplify = (
        _Simplifier(
            repo,
            flags.pathspecs,
            flags.merge_diffs,
            flags.graph,
            ends.hidden,
        )
        if flags.pathspecs
        else None
    )
    lefts = set(ends.left)
    source: Iterator[Commit] = (
        commit
        for commit in (
            _walk_history(repo, ends, flags.first_parent, lefts, simplify)
            if ends.no_walk is None
            else _named_commits(ends, flags.first_parent, simplify)
        )
        if _in_window(commit.commit_time, flags)
    )
    dropped: set[bytes] = set()
    if flags.side is not None:
        # git ends the walk, and so its marks, before it leaves one out.
        whole = list(source)
        keep_left = flags.side == LEFT_MARK
        dropped = {c.id for c in whole if (c.id in lefts) != keep_left}
        source = (commit for commit in whole if commit.id not in dropped)
    interesting: frozenset[bytes] = frozenset()
    # The parents a path-limited walk prints its commits with: the ones
    # ``--graph`` draws, and for a merge the paths cut down to the parent
    # it follows, which only ``--boundary`` ever prints, that one parent.
    parents: dict[bytes, tuple[bytes, ...]] = {}
    if flags.order != "default":
        # The commits the paths leave out still take their place in the
        # order, merges leading only to the parent they follow; they
        # drop out after, which is where a log draws its graph from.
        window = list(source)
        if simplify is not None and flags.graph:
            parents = {
                c.id: simplify.rewritten(c)
                for c in window
                if simplify.shown[c.id]
            }
        interesting = frozenset(
            commit.id
            for commit in window
            if _filters_pass(commit, flags)
            and (simplify is None or simplify.shown[commit.id])
        )
        source = iter(
            _sort_commits(
                window,
                flags.order,
                simplify.followed if simplify is not None else None,
            )
        )
    steps: list[WalkStep] = []
    marks: dict[bytes, str] = {}
    printed = 0
    skipped = 0
    for commit in source:
        if not _filters_pass(commit, flags) or (
            simplify is not None and not simplify.shown[commit.id]
        ):
            continue
        if skipped < flags.skip:
            skipped += 1
            continue
        shown = shows(repo, commit, diff)
        steps.append(WalkStep(commit, shown))
        if commit.id in lefts:
            marks[commit.id] = LEFT_MARK
        printed += shown
        if flags.max_count is not None and printed >= flags.max_count:
            break
    if flags.reverse:
        # Every commit prints after the walk, with the marks it ended on.
        marks = dict.fromkeys(lefts, LEFT_MARK)
    on_left = frozenset(marks)
    if not flags.boundary:
        return Walk(
            tuple(steps),
            interesting,
            parents=parents,
            marks=marks,
            left=on_left,
        )
    order: Literal["topo", "date"] = (
        "date" if flags.order == "date" else "topo"
    )
    boundary = [
        commit
        for commit in _boundary_of(
            repo,
            steps,
            dropped,
            order if ends.no_walk is None or flags.pathspecs else None,
            parents,
            simplify.followed if simplify is not None else {},
        )
        if shows(repo, commit, diff)
    ]
    if simplify is not None:
        for commit in boundary:
            if simplify.shown.get(commit.id) is False:
                parents[commit.id] = simplify.followed[commit.id]
    ids = {commit.id for commit in boundary}
    return Walk(
        tuple(steps),
        interesting | ids,
        tuple(boundary),
        parents,
        marks | dict.fromkeys(ids, BOUNDARY_MARK),
        on_left | (lefts & ids),
    )


def _reads(flags: LogFlags) -> bool:
    """Whether a log leaves commits out for what they hold.

    Args:
        flags (LogFlags): the parsed invocation.
    """
    counted = flags.min_parents, flags.max_parents
    return (
        any((flags.authors, flags.committers, flags.greps, flags.pathspecs))
        or flags.pickaxe is not None
        or any(end is not None for end in counted)
    )


def reflog_steps(
    repo: BaseRepo,
    entries: Iterable[ReflogEntry],
    flags: LogFlags,
    diff: DiffFlags,
    whole: bool,
) -> list[tuple[Commit, ReflogEntry]]:
    """The moves of a ref a log prints, each with the commit it was to.

    The filters, ``--skip`` and ``-n`` read as they do in ``walked``, but
    for ``--since`` and ``--until``, which take the date of the move
    (git 2.50.1); a path keeps the moves to a commit that changed it.

    Args:
        repo (BaseRepo): repository holding the commits.
        entries (Iterable[ReflogEntry]): the moves, newest first.
        flags (LogFlags): the parsed invocation.
        diff (DiffFlags): the diff the pickaxe searches.
        whole (bool): whether the output prints more of a commit than its
            id. Without it, and with nothing to filter by, none is read.
    """
    whole = whole or _reads(flags) or diff.diff_filter is not None
    simplify = (
        _Simplifier(repo, flags.pathspecs, flags.merge_diffs)
        if flags.pathspecs
        else None
    )
    steps: list[tuple[Commit, ReflogEntry]] = []
    skipped = 0
    for entry in entries:
        if flags.max_count is not None and len(steps) >= flags.max_count:
            break
        if not _in_window(entry.when, flags):
            continue
        if whole:
            commit = read_commit(repo, entry.oid)
            if not _filters_pass(commit, flags):
                continue
            if simplify is not None:
                simplify.follow(commit, commit.parents, frozenset())
                if not simplify.shown[commit.id]:
                    continue
            if skipped >= flags.skip and not shows(repo, commit, diff):
                continue
        else:
            named = ShaFile.from_raw_string(
                Commit.type_num, b"", ObjectID(entry.oid)
            )
            assert isinstance(named, Commit)
            commit = named
        if skipped < flags.skip:
            skipped += 1
            continue
        steps.append((commit, entry))
    return steps


def select(
    repo: BaseRepo,
    ends: WalkEnds,
    flags: LogFlags,
    diff: DiffFlags = PLUMBING_DIFF,
) -> list[Commit]:
    """The commits a log invocation prints, in the order it prints them.

    The walk's printed commits, reversed last when asked: reversing
    after the cut is what makes ``-S <name> --reverse`` name the commit
    that introduced a string rather than the most recent one to touch
    it.

    Args:
        repo (BaseRepo): repository to walk.
        ends (WalkEnds): where the walk starts and stops.
        flags (LogFlags): the parsed invocation.
        diff (DiffFlags): the diff the pickaxe searches.
    """
    return in_print_order(walked(repo, ends, flags, diff), flags)


def in_print_order(walk: Walk, flags: LogFlags) -> list[Commit]:
    """The commits a walk prints, in the order it prints them: the
    shown ones, then the ``--boundary`` ones, all of them reversed
    under ``--reverse``.

    Args:
        walk (Walk): the walk.
        flags (LogFlags): the parsed invocation.
    """
    selected = [step.commit for step in walk.steps if step.shown]
    selected.extend(walk.boundary)
    if flags.reverse:
        selected.reverse()
    return selected
