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

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import timezone, tzinfo
from enum import StrEnum
from typing import Literal, TypeAlias

from dulwich.index import ConflictedIndexEntry, IndexEntry
from dulwich.objects import Commit

from mirage.commands.cli.builtin.git.constants import (
    HUNK_CONTEXT,
    IGNORE_UNTRACKED,
    STAT_WIDTH,
)
from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.wildmatch import Wildmatch
from mirage.commands.types import Context
from mirage.rs.regex import LineRegex, PosixRegex
from mirage.types import FileStat, PathSpec
from mirage.workspace.files import Files

TreeEntry: TypeAlias = tuple[int, bytes]


@dataclass(frozen=True, slots=True)
class MailmapEntry:
    """One ``.mailmap`` line: the identity it matches and what it maps to.

    Args:
        email (str): the recorded email it matches, lowercased.
        name (str | None): the recorded name it also requires,
            lowercased; None for an entry that matches the email alone.
        mapped_name (str | None): the canonical name, None to keep the
            recorded one.
        mapped_email (str | None): the canonical email, None to keep
            the recorded one.
    """

    email: str
    name: str | None
    mapped_name: str | None
    mapped_email: str | None


@dataclass(frozen=True, slots=True)
class RepoLocation:
    """A resolved repository: where the objects live, and over what.

    ``gitdir`` and ``worktree`` are separate for the same reason they are
    in git: the two need not be nested, and a bare repository has no
    worktree at all.

    ``commondir`` is the third: a linked worktree (``git worktree add``)
    gets its own gitdir holding HEAD and the index, while the object
    database, packed-refs and branches stay in the repository it was cut
    from. The two are the same directory for an ordinary checkout, which
    is why one field carried both until worktrees turned up.

    Args:
        gitdir (PathSpec): absolute virtual path of this checkout's git
            directory, which holds HEAD and the index.
        commondir (PathSpec): absolute virtual path of the shared git
            directory, which holds objects and branches. Equal to
            ``gitdir`` unless this is a linked worktree.
        worktree (PathSpec): absolute virtual path of the working tree root.
        mount_root (PathSpec): the mount prefix both live under, which
            bounded the discovery walk.
        vfs (Files | None): the session's files, whose hides the
            repository's entries are shown under.
        overrides (tuple[tuple[str, str | None], ...]): what ``-c`` and
            ``--config-env`` set, dotted key then value, None for a
            bare name; read after every config file.
        bare (bool): the repository's own config says core.bare.
        no_work_tree (bool): the line has no work tree, so git looks for
            no file and enters none.
        prefix (str | None): the way from the top of the work tree down
            to the folder the line runs in, ending in a slash unless it
            is empty; None for a line outside the work tree.
    """

    gitdir: PathSpec
    commondir: PathSpec
    worktree: PathSpec
    mount_root: PathSpec
    vfs: "Files | None" = None
    overrides: tuple[tuple[str, str | None], ...] = ()
    bare: bool = False
    no_work_tree: bool = False
    prefix: str | None = ""


# git's refusal for a verb a read-only mount turned down, built from the
# line and the repository it opened, None when it opened none.
ReadOnlyRefusal = Callable[[list[str], Context, RepoLocation | None], GitError]


@dataclass(frozen=True, slots=True)
class PathPattern:
    """One pathspec as git reads it off the line.

    Args:
        typed (str): the word as typed, which a refusal names.
        path (str): the repository-relative path or wildcard pattern,
            empty for the whole repository.
        exclude (bool): ``:!``, leave out what it names.
        literal (bool): ``:(literal)``, a wildcard is part of a name.
        glob (bool): ``:(glob)``, a wildcard stays inside one folder and
            ``**`` goes through them.
        icase (bool): ``:(icase)``, letters match in either case.
        exact (int): how much of the start of ``path`` is the folder the
            line runs in, which matches only as it is spelled.
    """

    typed: str
    path: str
    exclude: bool = False
    literal: bool = False
    glob: bool = False
    icase: bool = False
    exact: int = 0


@dataclass(frozen=True, slots=True)
class HeadRef:
    """What HEAD points at: a branch, some other ref, or a raw commit.

    Args:
        branch (str | None): short branch name when HEAD is a symbolic
            ref under ``refs/heads``, None when detached.
        ref (str | None): the full ref name HEAD names, None when
            detached.
        commit (str | None): the object id HEAD holds directly, set only
            on a detached HEAD.
    """

    branch: str | None
    ref: str | None
    commit: str | None


@dataclass(frozen=True, slots=True)
class Upstream:
    """A branch's configured upstream, and how far the two have moved.

    Args:
        label (str): the upstream as git names it, ``origin/main`` or a
            local branch.
        ahead (int): commits on the branch the upstream lacks.
        behind (int): commits on the upstream the branch lacks.
        gone (bool): the upstream ref is configured but missing.
    """

    label: str
    ahead: int
    behind: int
    gone: bool


class Track(StrEnum):
    """``branch.autoSetupMerge``: the start points that give an upstream.

    Each member is spelled as the config value that picks it: ``true``
    takes a remote-tracking start point, ``always`` a local branch too,
    ``simple`` a remote one of the same name, ``inherit`` copies the
    start branch's own upstream, and ``false`` takes none.
    """

    OFF = "false"
    REMOTE = "true"
    ALWAYS = "always"
    SIMPLE = "simple"
    INHERIT = "inherit"


@dataclass(frozen=True, slots=True)
class AncestryStep:
    """One ``~`` or ``^`` suffix of a revision.

    Args:
        first_parent (bool): True for ``~n`` (walk n generations along
            first parents), False for ``^n`` (take the n-th parent).
        count (int): the number after the suffix, 1 when it was bare.
    """

    first_parent: bool
    count: int


@dataclass(frozen=True, slots=True)
class PeelStep:
    """One ``^{<type>}`` suffix of a revision.

    Args:
        want (str): the type word inside the braces, empty for ``^{}``.
    """

    want: str


RevOp = AncestryStep | PeelStep


@dataclass(frozen=True, slots=True)
class IndexState:
    """What ``.git/index`` says, split by whether a path is in conflict.

    Conflicted paths are carried apart rather than dropped, because a
    dropped one reads as unmodified: the file would compare equal to
    nothing and vanish from the report while git is refusing to commit
    because of it.

    Args:
        entries (dict[bytes, IndexEntry]): staged content, keyed by
            repository-relative path.
        conflicts (dict[bytes, ConflictedIndexEntry]): paths left
            unmerged, each holding whichever of the three stages exist.
        merging (bool): whether ``MERGE_HEAD`` is present, which is what
            distinguishes a merge in progress from its leftovers.
        version (int): the format version of the file, 2 where there is
            none.
        held (frozenset[bytes]): the paths the file had an entry for, by
            which a path is told to be new.
    """

    entries: dict[bytes, IndexEntry]
    conflicts: dict[bytes, ConflictedIndexEntry]
    merging: bool
    version: int = 2
    held: frozenset[bytes] = frozenset()


@dataclass(frozen=True, slots=True)
class StatusEntry:
    """One path's status, in the two columns git reports it in.

    The pair is git's own model, not a convenience: the left column is
    HEAD against the index and the right is the index against the
    working tree, so a file edited, staged, then edited again is ``MM``
    and appears in both sections of the long format. Collapsing the two
    into one verdict is what makes a status report unable to say that.

    Args:
        path (str): repository-relative path.
        index_status (str): the left column, one character.
        tree_status (str): the right column, one character.
        original (str | None): the path renamed from, set only for
            ``R``.
        embedded (str | None): what changed in the repository a gitlink
            records, as the long format names it after the path (``new
            commits, untracked content``); None for any other path.
        unmerged (bool): whether the two letters are a conflict code.
    """

    path: str
    index_status: str
    tree_status: str
    original: str | None = None
    embedded: str | None = None
    unmerged: bool = False


@dataclass(frozen=True, slots=True)
class WorkTree:
    """What one walk of the working tree found.

    Args:
        files (dict[str, FileStat]): every non-ignored file that is not
            under an untracked collapsed directory, mapped to what the
            mount said about it. The whole stat is kept rather than the
            size alone because the comparison reads the mode too, and
            the walk has already paid for it.
        untracked (list[str]): paths to report as untracked, already
            collapsed to ``dir/`` where git would collapse them.
        ignored (list[str]): paths an ignore rule covers, listed only
            for a walk that asks for them.
        caught (list[str]): where an ignore rule stopped the walk on the
            way to a path a pathspec spells: that path, or a directory
            above it.
        repos (list[str]): the directories holding a repository of their
            own (a ``.git`` inside), which the walk never enters: git
            records one as a gitlink, never its files.
    """

    files: dict[str, FileStat] = field(default_factory=dict)
    untracked: list[str] = field(default_factory=list)
    ignored: list[str] = field(default_factory=list)
    caught: list[str] = field(default_factory=list)
    repos: list[str] = field(default_factory=list)


class DateKind(StrEnum):
    """One of git's date styles, spelled as ``--date`` names it."""

    NORMAL = "default"
    RELATIVE = "relative"
    SHORT = "short"
    ISO8601 = "iso8601"
    ISO8601_STRICT = "iso8601-strict"
    RFC2822 = "rfc2822"
    HUMAN = "human"
    RAW = "raw"
    UNIX = "unix"
    STRFTIME = "format"


@dataclass(frozen=True, slots=True)
class DateMode:
    """A parsed ``--date`` value, with the clock it is rendered against.

    Args:
        kind (DateKind): the style.
        local (bool): the ``-local`` suffix: show the time in the
            session's zone rather than in the one the date carries.
        strftime (str): the ``format:`` template, empty otherwise.
        now (int): the moment ``relative`` and ``human`` count from, in
            epoch seconds, read once per invocation.
        zone (tzinfo): the session's ``TZ``, UTC without one, which is
            what a ``-local`` style shows.
    """

    kind: DateKind = DateKind.NORMAL
    local: bool = False
    strftime: str = ""
    now: int = 0
    zone: tzinfo = timezone.utc


@dataclass(frozen=True, slots=True)
class SymbolicEnd:
    """Where a chain of symbolic refs ends.

    Args:
        name (str): the last name reached.
        symbolic (bool): whether any hop was symbolic.
    """

    name: str
    symbolic: bool


class Decoration(StrEnum):
    """How ``log`` and ``show`` label a commit with the refs that point
    at it, git's decoration style: not at all, by short names, or by
    full ref names."""

    NONE = "no"
    SHORT = "short"
    FULL = "full"


class QuoteStyle(StrEnum):
    """``--shell``, ``--perl``, ``--python`` and ``--tcl``: how each
    field is quoted in a listing."""

    NONE = "none"
    SHELL = "shell"
    PERL = "perl"
    PYTHON = "python"
    TCL = "tcl"


class RefKind(StrEnum):
    """Which part of the namespace a listed ref lives in."""

    BRANCH = "branch"
    REMOTE = "remote"
    TAG = "tag"
    DETACHED = "detached"
    ROOT = "root"
    OTHER = "other"


@dataclass(frozen=True, slots=True)
class RefField:
    """One field a format or a sort key names, read once per listing.

    Args:
        text (str): the field as typed, ``*`` and argument included,
            which is how a refusal names it.
        name (str): the field alone, e.g. ``authordate``.
        deref (bool): the ``*`` prefix: read what a tag peels to.
        argument (str | None): what follows the colon, None without one.
        variant (str): the argument's choice, e.g. ``short``, ``lstrip``,
            ``track`` or ``lines``; empty for none.
        count (int): the number the variant takes: components to strip,
            an id's width or message lines.
        options (frozenset[str]): the switches an email, an upstream or
            an align collects from its comma list.
        date (str | None): a date field's style, None for the default.
    """

    text: str
    name: str
    deref: bool = False
    argument: str | None = None
    variant: str = ""
    count: int = 0
    options: frozenset[str] = frozenset()
    date: str | None = None


@dataclass(frozen=True, slots=True)
class FieldValue:
    """A field's value for one ref.

    Args:
        text (str): what the field prints.
        number (int | None): what it sorts by when it sorts as a number
            (a size, a count, a date's instant); None to sort as text.
    """

    text: str
    number: int | None = None


@dataclass(frozen=True, slots=True)
class RefFormat:
    """A ``--format`` string, parsed once for every ref it renders.

    Args:
        pieces (tuple[str | RefField, ...]): literal text, its escapes
            already expanded, and fields, ``align`` and ``if`` blocks
            among them, in order.
        quote (QuoteStyle): how each field, or each outermost block, is
            quoted.
    """

    pieces: tuple[str | RefField, ...]
    quote: QuoteStyle = QuoteStyle.NONE


@dataclass(frozen=True, slots=True)
class RefSortKey:
    """One ``--sort`` key.

    Args:
        field (RefField): the field compared.
        reverse (bool): the leading ``-``.
        version (bool): the ``version:`` (``v:``) prefix.
    """

    field: RefField
    reverse: bool = False
    version: bool = False


@dataclass(frozen=True, slots=True, weakref_slot=True)
class RefObject:
    """An object as ref fields read it: its id, type and content.

    Args:
        oid (str): the hex object id.
        type (str): ``commit``, ``tag``, ``tree`` or ``blob``.
        raw (bytes): the object's content, headers and all.
    """

    oid: str
    type: str
    raw: bytes


@dataclass(frozen=True, slots=True)
class RefUpstream:
    """A branch's upstream as the ``upstream`` field reads it.

    Args:
        ref (str): the remote-tracking (or local) ref it follows.
        remote (str): ``branch.<name>.remote``.
        merge (str): ``branch.<name>.merge``.
        ahead (int): commits on the branch the upstream lacks.
        behind (int): commits on the upstream the branch lacks.
        gone (bool): the upstream ref does not exist.
    """

    ref: str
    remote: str
    merge: str
    ahead: int = 0
    behind: int = 0
    gone: bool = False


@dataclass(frozen=True, slots=True)
class RefItem:
    """One listed ref, with what its fields are read from.

    Args:
        name (str): the full ref name, ``HEAD`` for a detached HEAD.
        oid (str): the object the ref resolves to.
        kind (RefKind): which part of the namespace it lives in.
        symref (str | None): the ref a symbolic ref points at.
        obj (RefObject | None): the object, when a field reads it.
        peeled (RefObject | None): what a tag peels to, when a ``*``
            field reads it.
        upstream (RefUpstream | None): a branch's upstream, when an
            ``upstream`` field reads it.
        worktree (str): the worktree a branch is checked out in.
    """

    name: str
    oid: str
    kind: RefKind
    symref: str | None = None
    obj: RefObject | None = None
    peeled: RefObject | None = None
    upstream: RefUpstream | None = None
    worktree: str = ""


@dataclass(frozen=True, slots=True)
class RefContext:
    """What a ref's fields read beyond the ref itself, once per listing.

    Args:
        known (frozenset[str]): every name that resolves, which is what
            decides whether a shortened name is ambiguous.
        strict (bool): ``core.warnAmbiguousRefs``: a short name is
            ambiguous if any other rule finds a ref under it, not only
            an earlier one.
        head (str | None): the ref HEAD resolves to, ``HEAD`` when it is
            detached, None when it names nothing.
        head_description (str): how a detached HEAD row names itself,
            e.g. ``(HEAD detached at 1a2b3c4)``.
        abbrev (int): how many hex digits a short id keeps.
        abbreviations (Mapping[str, int]): minimum unique widths for the
            object ids abbreviated by this listing.
        mailmap (tuple[MailmapEntry, ...]): for the ``mailmap`` options.
        date (DateMode): the clock date fields render by.
        suffixes (tuple[str, ...]): ``versionsort.suffix``.
    """

    known: frozenset[str] = frozenset()
    strict: bool = True
    head: str | None = None
    head_description: str = ""
    abbrev: int = 7
    abbreviations: Mapping[str, int] = field(default_factory=dict)
    mailmap: tuple[MailmapEntry, ...] = ()
    date: DateMode = DateMode()
    suffixes: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class Refspec:
    """One ``[+]<src>[:<dst>]`` refspec.

    Args:
        src (str): the remote ref, or a pattern with one ``*``.
        dst (str | None): the local ref it lands in, None for
            FETCH_HEAD alone.
        force (bool): the leading ``+``, which allows a non-fast-forward.
    """

    src: str
    dst: str | None
    force: bool


@dataclass(frozen=True, slots=True)
class StatusRow:
    """One path's status before renames pair, as the row ``status``
    hands over.

    An added and a deleted path stay two rows, so a hide drops either
    alone and the renderer pairs only the renames the session sees.

    Args:
        path (PathSpec): where it sits in the session's tree.
        name (str): Git's repository-relative name; a collapsed
            untracked directory ends in ``/``.
        index_status (str): HEAD against the index, ``?`` untracked and
            ``!`` ignored.
        tree_status (str): the index against the working tree.
        end (tuple[int, bytes] | None): the file-type bits and blob id
            of a staged add or delete, which a rename pairs by.
        unmerged (bool): whether the two letters are a conflict code.
        embedded (str | None): what changed in the repository a gitlink
            records, as ``EmbeddedChange.note``.
        tree_end (tuple[int, bytes] | None): ``end`` for the working
            tree's own add or delete.
    """

    path: PathSpec
    name: str
    index_status: str
    tree_status: str
    end: tuple[int, bytes] | None = None
    unmerged: bool = False
    embedded: str | None = None
    tree_end: tuple[int, bytes] | None = None


ConfigBlock = tuple[bytes, bool]


@dataclass(frozen=True, slots=True)
class ConfigLine:
    """One line of a config file, as the writer reads it.

    Args:
        start (int): its first physical line.
        end (int): one past its last (a value continued by a backslash
            runs on).
        header (ConfigBlock | None): a header's name as a key's stem
            (section lowercased, then the subsection) and whether that
            is the older ``[section.sub]`` spelling, all lowercased.
        noted (bool): a header with a comment after it on its line.
        name (bytes | None): a variable's name, lowercased; beside a
            header when the variable shares its line.
        comment (bool): a comment line.
        header_end (int): where the header ends on its line, when a
            variable shares that line.
    """

    start: int
    end: int
    header: ConfigBlock | None = None
    noted: bool = False
    name: bytes | None = None
    comment: bool = False
    header_end: int = 0


@dataclass(frozen=True, slots=True)
class Pickaxe:
    """A ``-S`` or ``-G`` search, which git runs on every file pair a
    diff compares, once renames are paired.

    Args:
        needle (bytes | PosixRegex | None): ``-S``'s string, or its
            pattern under ``--pickaxe-regex``; None for ``-G``.
        changed (PosixRegex | None): ``-G``'s pattern; None for ``-S``.
        ignore_case (bool): ``-i``, which folds a ``-S`` string's ASCII
            letters.
        force_text (bool): ``--text``: ``-G`` reads a binary side's
            lines too.
        every (bool): ``--pickaxe-all``: one matching pair keeps every
            pair its comparison found.
    """

    needle: bytes | PosixRegex | None = None
    changed: PosixRegex | None = None
    ignore_case: bool = False
    force_text: bool = False
    every: bool = False


@dataclass(frozen=True, slots=True)
class DiffFlags:
    """One interpretation of Git diff options, shared by all tree readers."""

    name_only: bool = False
    name_status: bool = False
    stat: bool = False
    stat_width: int = STAT_WIDTH
    stat_name_width: int = 0
    stat_count: int = 0
    ignore: str = ""
    numstat: bool = False
    shortstat: bool = False
    summary: bool = False
    patch: bool = False
    no_patch: bool = False
    check: bool = False
    terminator: str = "\n"
    renames: int | None = None
    merge: str = "off"
    raw: bool = False
    abbrev: bool = False
    function_context: bool = False
    force_text: bool = False
    context: int = HUNK_CONTEXT
    quote_path_fully: bool = True
    pathspecs: tuple[PathPattern, ...] = ()
    pickaxe: Pickaxe | None = None
    diff_filter: tuple[frozenset[str], bool] | None = None
    prefixes: tuple[str, str] = ("a/", "b/")
    index_width: int | None = None
    raw_width: int | None = None
    work_tree: bool = False
    reversed_sides: bool = False
    relative: str = ""
    binary: bool = False
    submodules: str = IGNORE_UNTRACKED
    same_as_index: frozenset[bytes] = frozenset()
    unmerged: Mapping[
        bytes,
        tuple[
            TreeEntry | None,
            TreeEntry | None,
            TreeEntry | None,
        ],
    ] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class Change:
    """A paired tree delta; every output format consumes these same rows.

    Args:
        path (bytes): the path the change is listed by.
        old_path (bytes): the path it had, a rename's source.
        old (TreeEntry | None): the old (mode, id).
        new (TreeEntry | None): the new (mode, id).
        status (str): the change's letter.
        score (int): a rename's similarity.
        names (tuple[bytes, bytes] | None): the two files ``--no-index``
            compares, ``/dev/null`` for a side with none; None for a change
            to one path.
    """

    path: bytes
    old_path: bytes
    old: TreeEntry | None
    new: TreeEntry | None
    status: str
    score: int = 0
    names: tuple[bytes, bytes] | None = None


DEFAULT_DATE = DateMode()


@dataclass(frozen=True, slots=True)
class LogFormat:
    """The parsed value of ``--pretty``/``--format``.

    Args:
        kind (str): a preset name, or ``format``/``tformat`` for a
            placeholder template. ``format`` separates entries with a
            newline; ``tformat`` terminates each entry with one, and is
            what a bare ``%`` string means.
        template (str | None): the placeholder string, None for presets.
    """

    kind: str
    template: str | None = None


MEDIUM = LogFormat(kind="medium")


@dataclass(frozen=True, slots=True)
class ReflogEntry:
    """One move of a ref, as a log prints it beside its commit.

    Args:
        oid (bytes): the id the ref moved to.
        when (int): the epoch second it did.
        who (str): who moved it, ``Name <email>``.
        message (str): why.
        selector (str): the entry as the line names its ref, ``main@{0}``.
        short (str): the same with the ref's name shortened.
    """

    oid: bytes
    when: int
    who: str
    message: str
    selector: str
    short: str


LinePattern: TypeAlias = LineRegex | PosixRegex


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


@dataclass(frozen=True)
class IgnoreRule:
    """One pattern of an ignore file and the line that holds it.

    Args:
        line (int): the line's number, from one.
        text (str): the pattern as the file spells it.
        pattern (Wildmatch): what it matches by.
        negated (bool): a ``!`` line, which un-ignores what the lines above
            it caught.
        dir_only (bool): a trailing ``/``, which matches a folder alone.
        anchored (bool): a slash before that one, which matches from the
            file's own folder down, where any other matches a name.
    """

    line: int
    text: str
    pattern: Wildmatch
    negated: bool = False
    dir_only: bool = False
    anchored: bool = False


@dataclass(frozen=True)
class IgnoreFile:
    """One ignore file's rules and where they came from.

    Args:
        prefix (str): the directory the rules govern,
            repository-relative, empty at the root.
        source (str): the file's name as ``check-ignore`` reports it.
        rules (tuple[IgnoreRule, ...]): its patterns, in file order.
    """

    prefix: str
    source: str
    rules: tuple[IgnoreRule, ...]


@dataclass(frozen=True, slots=True)
class RefFilter:
    """The commits and objects a listing is narrowed by, resolved.

    Args:
        contains (tuple[bytes, ...]): the ``--contains`` commits.
        no_contains (tuple[bytes, ...]): the ``--no-contains`` commits.
        merged (frozenset[bytes] | None): every commit reachable from a
            ``--merged`` commit, None without one.
        no_merged (frozenset[bytes] | None): every commit reachable from
            a ``--no-merged`` commit, None without one.
        points_at (tuple[bytes, ...]): the ``--points-at`` objects.
    """

    contains: tuple[bytes, ...]
    no_contains: tuple[bytes, ...]
    merged: frozenset[bytes] | None
    no_merged: frozenset[bytes] | None
    points_at: tuple[bytes, ...]


@dataclass(frozen=True, slots=True)
class Delta:
    """One path a comparison changed, as the row git hands over.

    Unpaired: a rename is the delete of its source and the add of its
    destination, two rows each naming its own path, so a hide drops
    either side alone and the renderer pairs only what is left.

    Args:
        path (PathSpec): where the entry sits in the session's tree.
        name (bytes): Git's repository-relative name.
        old (TreeEntry | None): (mode, id) before; None when
            added.
        new (TreeEntry | None): (mode, id) after; None when
            deleted.
        side (int): which of the command's comparisons it belongs to.
    """

    path: PathSpec
    name: bytes
    old: TreeEntry | None
    new: TreeEntry | None
    side: int = 0


@dataclass(frozen=True, slots=True)
class DiffLine:
    """One line a listing prints, and the entry it names.

    Args:
        path (PathSpec): where the entry sits in the session's tree.
        text (str): the line as printed, terminator included.
    """

    path: PathSpec
    text: str


@dataclass
class SubmoduleLinks:
    """The ``.git`` files of a submodule and of those inside it, which name
    git directories outside its folder and move with it.

    Args:
        places (list[tuple[str, PathSpec]]): the git directories, each with
            where the folder it belongs to is below the submodule's.
        warned (list[str]): what git says on stderr as it looks for the ones
            inside, once the folder has moved.
        fault (GitError | None): what stops it there.
    """

    places: list[tuple[str, PathSpec]] = field(default_factory=list)
    warned: list[str] = field(default_factory=list)
    fault: GitError | None = None


@dataclass(frozen=True, slots=True)
class DiffStat:
    """One changed path as the diffstat table renders it.

    Args:
        path (str): repository-relative path.
        insertions (int): lines added, 0 for a binary file.
        deletions (int): lines removed, 0 for a binary file.
        binary (bool): whether either side sniffs as binary.
        old_size (int): byte length of the old blob, 0 when created or when
            both sides hold the same one.
        unmerged (bool): whether the row only says the path is in conflict.
        new_size (int): byte length of the new blob, 0 when deleted.
    """

    path: str
    insertions: int
    deletions: int
    binary: bool
    old_size: int
    new_size: int
    unmerged: bool = False


@dataclass(frozen=True, slots=True)
class Advertisement:
    """What a remote publishes before anything is fetched.

    Args:
        refs (dict[str, str]): every ref name and the object id it holds,
            ``HEAD`` included when the remote has one.
        peeled (dict[str, str]): the commit each annotated tag peels to.
        head (str | None): the ref HEAD points at, None when it is
            detached or the remote does not say.
        symrefs (dict[str, str]): every symbolic ref and its target, for
            a remote that says.
    """

    refs: dict[str, str] = field(default_factory=dict)
    peeled: dict[str, str] = field(default_factory=dict)
    head: str | None = None
    symrefs: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class WhitespaceRules:
    """What ``core.whitespace`` has git call an error."""

    at_eol: bool
    at_eof: bool
    before_tab: bool
    spaces: bool
    tabs: bool
    cr: bool
    tab_width: int


Tree: TypeAlias = dict[bytes, TreeEntry]

Decorations = dict[bytes, list[str]]

# An id cut to a width as git prints it: lengthened until no other
# object shares the prefix (``Abbreviator.cut``).
Cut = Callable[[bytes, int], str]

# One comparison: the old side's entries, then the new side's.
Side = tuple[Tree, Tree]
