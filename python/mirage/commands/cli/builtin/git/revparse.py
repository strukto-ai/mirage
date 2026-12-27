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

import logging
import posixpath
import re
from collections.abc import Iterable

from dulwich.config import ConfigFile
from dulwich.errors import NotTreeError
from dulwich.objects import Commit, ObjectID, ShaFile, Tag, Tree
from dulwich.objectspec import parse_commit
from dulwich.refs import Ref
from dulwich.repo import BaseRepo

from mirage.bridge.sync import run_async_from_sync
from mirage.commands.cli.builtin.git.constants import (
    DWIM_RULES,
    HEAD,
    LOGS_DIR,
    ROOT_REF,
)
from mirage.commands.cli.builtin.git.errors import (
    AmbiguousArgumentError,
    BadRevisionError,
    InvalidRevisionNameError,
    PathNotAtStageError,
    PathNotInIndexError,
    PathNotInRevisionError,
    RelativePathError,
    SelectorError,
    UnresolvedRevisionError,
)
from mirage.commands.cli.builtin.git.index_file import read_index
from mirage.commands.cli.builtin.git.io import (
    exists,
    is_directory,
    read_optional,
)
from mirage.commands.cli.builtin.git.pathspec import visible_path
from mirage.commands.cli.builtin.git.ref_fields import MINIMUM_ABBREV
from mirage.commands.cli.builtin.git.refs import (
    BRANCH_PREFIX,
    SYMREF_PREFIX,
    TAG_PREFIX,
    mapped,
    parse_refspec,
)
from mirage.commands.cli.builtin.git.repo import Repo, read_config
from mirage.commands.cli.builtin.git.seen import (
    decoded,
    guarded,
    located,
    place_of,
    placed,
    rooted,
)
from mirage.commands.cli.builtin.git.types import (
    AncestryStep,
    PeelStep,
    RefUpstream,
    RevOp,
)
from mirage.commands.cli.builtin.git.util import multivar
from mirage.shell.bytes import decode_text, encode_text

logger = logging.getLogger(__name__)

ANCESTOR = "~"
PARENT = "^"
SUFFIXES = (ANCESTOR, PARENT)
# ``<rev>^{<type>}`` peels to a type; ``<rev>:<path>`` reads a tree.
PEEL_OPEN = "^{"
PEEL_CLOSE = "}"
PATH_MARK = ":"
COMMIT = "commit"
TREE = "tree"
TAG = "tag"
# Not a type any object reports: ``^{object}`` asks only that the name
# resolve to something, and hands back whatever that is.
OBJECT = "object"
STAGED = re.compile(r"[0-3]:")
# How a path read from the folder the line runs in starts.
FROM_HERE = ("./", "../")
# ``A..B`` hides A and walks B; a third dot walks both and hides only
# what they share. A leading caret hides one revision on its own.
RANGE = ".."
SYMMETRIC_DOT = "."
NEGATION = "^"
# ``A^@``, ``A^!``, ``A^-`` and ``A^-n``: a commit with its parents.
PARENT_SHORTHAND = re.compile(r"(.+)\^(@|!|-|-0*[1-9][0-9]*)", re.DOTALL)
# ``@`` alone is HEAD, and ``<name>@{...}`` reads a reflog entry, an earlier
# branch, or the ref a branch tracks.
CURRENT = "@"
SELECTOR_OPEN = "@{"
SELECTOR_CLOSE = "}"
UPSTREAM_WORDS = ("u", "upstream")
PUSH_WORD = "push"
MOVED_FROM = "checkout: moving from "
MOVED_TO = " to "


def split_operators(revision: str) -> tuple[str, tuple[RevOp, ...]]:
    """Split a revision into its base and the operators applied to it.

    git reads a revision left to right: every ``~n``, ``^n`` and
    ``^{<type>}`` applies to whatever the one before it produced, so
    ``HEAD^{commit}~1`` is the parent of HEAD and ``HEAD~1^{tree}`` is
    that parent's tree. Reading the peel as a trailing thing instead
    refused every chain that did not end in one, and reading ``^{`` as
    an ancestry step is worse than refusing: ``^`` with no digits means
    "first parent", so ``HEAD^{tree}`` would answer with HEAD's parent
    without a word. Splitting on the first ``~`` or ``^`` is safe
    because git forbids both in a ref name, so neither can belong to
    the base. Pinned against git 2.50.1.

    Args:
        revision (str): revision as the user spelled it.

    Returns:
        tuple[str, tuple[RevOp, ...]]: the base, HEAD when the revision
        is all operators, and the operators in the order they apply.

    Raises:
        AmbiguousArgumentError: when the rest holds anything but
            operators.
    """
    index = next(
        (i for i, ch in enumerate(revision) if ch in SUFFIXES),
        len(revision),
    )
    base, rest = revision[:index], revision[index:]
    ops: list[RevOp] = []
    position = 0
    while position < len(rest):
        kind = rest[position]
        # Only ``~`` and ``^`` open an operator, and reading anything
        # else as one is silent rather than loud: every other character
        # counted as another first-parent hop, so ``HEAD^x`` resolved to
        # ``HEAD^^`` and the caller was handed a commit it never named.
        # git refuses the whole expression instead, and refuses
        # ``main~٣`` with it, since the digits it counts are ASCII.
        if kind not in SUFFIXES:
            raise AmbiguousArgumentError(revision)
        if rest.startswith(PEEL_OPEN, position):
            close = rest.find(PEEL_CLOSE, position)
            if close < 0:
                raise AmbiguousArgumentError(revision)
            ops.append(PeelStep(rest[position + len(PEEL_OPEN) : close]))
            position = close + 1
            continue
        position += 1
        digits = ""
        while position < len(rest) and rest[position] in "0123456789":
            digits += rest[position]
            position += 1
        count = 1 if digits == "" else int(digits)
        ops.append(AncestryStep(first_parent=kind == ANCESTOR, count=count))
    return base or HEAD, tuple(ops)


def _apply_step(
    repo: BaseRepo, commit: Commit, step: AncestryStep, revision: str
) -> Commit:
    """Apply one ancestry suffix to a commit.

    ``~n`` walks n generations along first parents; ``^n`` takes the
    n-th parent of this commit, and ``^0`` is the commit itself (git's
    way of spelling "the commit a tag points at").

    Args:
        repo (BaseRepo): repository to resolve parents against.
        commit (Commit): the commit the previous step produced.
        step (AncestryStep): the suffix to apply.
        revision (str): the whole revision, for error attribution.
    """
    if step.first_parent:
        for _ in range(step.count):
            if not commit.parents:
                raise AmbiguousArgumentError(revision)
            commit = _commit_at(repo, commit.parents[0], revision)
        return commit
    if step.count == 0:
        return commit
    if step.count > len(commit.parents):
        raise AmbiguousArgumentError(revision)
    return _commit_at(repo, commit.parents[step.count - 1], revision)


def _commit_at(repo: BaseRepo, sha: ObjectID, revision: str) -> Commit:
    """Load one commit by object id, or report the revision as unknown.

    Args:
        repo (BaseRepo): repository holding the object.
        sha (ObjectID): hex object id.
        revision (str): the whole revision, for error attribution.
    """
    obj = _object_by_id(repo, sha, revision)
    if not isinstance(obj, Commit):
        raise AmbiguousArgumentError(revision)
    return obj


def resolve_commit(repo: BaseRepo, revision: str) -> Commit:
    """Resolve a revision to a commit, ancestry suffixes included.

    dulwich resolves refs, full ids and unambiguous short ids, but knows
    nothing about ``~`` and ``^``; those are applied here, on top of
    whatever its own parser returns.

    A ``^{}`` or ``^{commit}`` peel asks for exactly what this returns
    and is honoured; a peel naming any other type is a revision this
    caller cannot use, so it is refused rather than quietly stripped.

    Args:
        repo (BaseRepo): repository to resolve against.
        revision (str): revision as the user spelled it.
    """
    base, ops = split_operators(revision)
    base = expand_selector(repo, base, revision)
    # git's first rule is the name in the git directory itself, so a
    # root ref's file wins over a branch or tag of the same name.
    root = root_ref(repo, base)
    try:
        commit = parse_commit(
            repo, encode_text(base) if root is None else root
        )
    except (KeyError, ValueError) as exc:
        raise AmbiguousArgumentError(revision) from exc
    note_ambiguity(repo, base)
    for op in ops:
        if isinstance(op, AncestryStep):
            commit = _apply_step(repo, commit, op, revision)
            continue
        # A peel this caller can use is one that lands back on a
        # commit: ``^{}`` and ``^{commit}`` do, ``^{tree}`` does not,
        # and refusing the object rather than the spelling is what lets
        # a peel sit in the middle of a chain.
        found = _peeled(repo, commit, op.want, revision)
        if not isinstance(found, Commit):
            raise AmbiguousArgumentError(revision)
        commit = found
    return commit


def range_ends(revision: str) -> tuple[str, str, bool] | None:
    """The two ends of ``A..B`` or ``A...B``, or None for one revision.

    Read the way git reads a range: the first ``..`` splits
    the operand, a dot right after it makes the range symmetric, and an
    empty end is HEAD, so ``..side`` is ``HEAD..side``. The dots of
    ``main:../a.txt`` are in its path, so it is no range.

    Args:
        revision (str): the operand as the user spelled it.

    Returns:
        tuple[str, str, bool] | None: the left end, the right end and
        whether the range is symmetric.
    """
    at = revision.find(RANGE)
    if at < 0 or PATH_MARK in revision[:at]:
        return None
    right = revision[at + len(RANGE) :]
    symmetric = right.startswith(SYMMETRIC_DOT)
    if symmetric:
        right = right[len(SYMMETRIC_DOT) :]
    return revision[:at] or HEAD, right or HEAD, symmetric


def range_commits(
    repo: BaseRepo, revision: str
) -> tuple[Commit, Commit, bool] | None:
    """Both ends of a range operand, or None when it names one revision.

    A lone ``..`` is a path to git, and mirage limits nothing by path,
    so it is no range here and fails as the revision it is not.

    Args:
        repo (BaseRepo): repository to resolve against.
        revision (str): the operand as the user spelled it.

    Returns:
        tuple[Commit, Commit, bool] | None: the left end, the right end
        and whether the range is symmetric.

    Raises:
        AmbiguousArgumentError: an end does not resolve; the message
            names the whole operand, as git's does.
    """
    ends = None if revision == RANGE else range_ends(revision)
    if ends is None:
        return None
    try:
        return (
            resolve_commit(repo, ends[0]),
            resolve_commit(repo, ends[1]),
            ends[2],
        )
    except AmbiguousArgumentError as exc:
        raise AmbiguousArgumentError(revision) from exc


def _enqueue_by_date(queue: list[Commit], commit: Commit) -> None:
    """Put ``commit`` in ``queue``: newest first, and in arrival order
    among equal dates.

    Args:
        queue (list[Commit]): the queue, newest first.
        commit (Commit): the commit to place.
    """
    at = len(queue)
    while at and queue[at - 1].commit_time < commit.commit_time:
        at -= 1
    queue.insert(at, commit)


def merge_bases(
    repo: BaseRepo, one: Commit, other: Commit, *others: Commit
) -> list[Commit]:
    """The common ancestors of two commits that nothing shared descends from.

    git-merge-base(1)'s best common ancestors: a common ancestor is
    better than any of its own ancestors, and the bases are the common
    ancestors nothing is better than. The other side is a hypothetical
    merge of ``other`` and ``others``. A newest-first climb spreads each
    side's reach down from its tips and stops where both sides meet:
    everything beneath a meeting is common and worse, so a second walk
    marks it for the climb to drop. A separate ancestry pass removes
    redundant candidates without relying on commit timestamps. History
    shared by every candidate cannot remove any of them. Bases come out
    newest first, equal dates in the order the climb met them (pinned
    against ``git merge-base --all`` 2.50.1).

    Args:
        repo (BaseRepo): repository whose store holds the commits.
        one (Commit): one side.
        other (Commit): the other side.
        others (Commit): further tips of the hypothetical merged side.
    """
    known = {commit.id: commit for commit in (one, other, *others)}

    def load(oid: ObjectID) -> Commit:
        if oid not in known:
            known[oid] = _commit_at(repo, oid, oid.decode())
        return known[oid]

    def parents_of(oid: ObjectID) -> list[ObjectID]:
        return load(oid).parents

    # What `one` reaches, what the merged side reaches, and what lies
    # beneath a commit both reach.
    from_one = {one.id}
    from_rest = {commit.id for commit in (other, *others)}
    beneath: set[ObjectID] = set()
    climbing: list[Commit] = []
    sinking: list[Commit] = []

    def sink_below(oid: ObjectID) -> None:
        for parent_id in parents_of(oid):
            if parent_id not in beneath:
                beneath.add(parent_id)
                _enqueue_by_date(sinking, load(parent_id))

    for tip in {c.id: c for c in (one, other, *others)}.values():
        _enqueue_by_date(climbing, tip)
    meetings: dict[ObjectID, Commit] = {}
    while climbing:
        # Mark what lies beneath the meetings down to the climb's date, so
        # the climb drops a commit beneath one before it spreads further.
        while sinking and sinking[0].commit_time >= climbing[0].commit_time:
            sink_below(sinking.pop(0).id)
        commit = climbing.pop(0)
        if commit.id in beneath:
            continue
        on_one = commit.id in from_one
        if on_one and commit.id in from_rest:
            if commit.id not in meetings:
                meetings[commit.id] = commit
                sink_below(commit.id)
            continue
        reach = from_one if on_one else from_rest
        for parent_id in parents_of(commit.id):
            if parent_id not in reach:
                reach.add(parent_id)
                _enqueue_by_date(climbing, load(parent_id))
    bases = sorted(
        (c for c in meetings.values() if c.id not in beneath),
        key=lambda c: -c.commit_time,
    )
    if len(bases) <= 1:
        return bases
    origins = {commit.id: 1 << i for i, commit in enumerate(bases)}
    reached = dict(origins)
    pending = list(origins)
    redundant: set[ObjectID] = set()
    all_origins = (1 << len(bases)) - 1
    while pending:
        oid = pending.pop(0)
        flags = reached[oid]
        if oid in origins and flags != origins[oid]:
            redundant.add(oid)
        if flags == all_origins:
            continue
        for parent in _commit_at(repo, oid, oid.decode()).parents:
            had = reached.get(parent, 0)
            if had | flags != had:
                reached[parent] = had | flags
                pending.append(parent)
    return [commit for commit in bases if commit.id not in redundant]


def split_revision(
    repo: BaseRepo, revision: str
) -> tuple[list[Commit], list[Commit], list[Commit]]:
    """The commits a walk starts from and the commits whose history it
    hides, for one operand.

    ``A..B`` walks B and hides A, ``A...B`` walks both and hides their
    merge bases, ``^A`` hides A, and ``A^@``, ``A^!`` and ``A^-`` stand
    for A and its parents (``parent_rows``). An end that does not resolve
    fails naming the whole range, and a negation that does not resolve is
    git's "bad revision", as is a negated range (pinned against git
    2.50). A tree or a blob is a revision with no history.

    Args:
        repo (BaseRepo): repository to resolve against.
        revision (str): the revision operand as spelled.

    Returns:
        tuple[list[Commit], list[Commit], list[Commit]]: the commits to
        walk from, the commits to hide, and the ``A`` of an ``A...B``.
    """
    if revision.startswith(NEGATION):
        name = revision[len(NEGATION) :]
        if not name or name.startswith(NEGATION) or RANGE in name:
            raise BadRevisionError(revision)
        try:
            shown, hidden, _ = split_revision(repo, name)
        except UnresolvedRevisionError as exc:
            raise BadRevisionError(revision) from exc
        return hidden, shown, []
    ends = range_commits(repo, revision)
    if ends is not None:
        left, right, symmetric = ends
        if symmetric:
            return [left, right], merge_bases(repo, left, right), [left]
        return [right], [left], []
    rows = parent_rows(repo, revision)
    if rows is None:
        commit = _walked_from(repo, revision)
        return [] if commit is None else [commit], [], []
    found = [
        (_commit_at(repo, ObjectID(oid.encode()), revision), hide)
        for _, oid, hide in rows
    ]
    return (
        [commit for commit, hide in found if not hide],
        [commit for commit, hide in found if hide],
        [],
    )


def _walked_from(repo: BaseRepo, revision: str) -> Commit | None:
    """The commit a walk takes a revision for, None for a tree or a blob.

    A commit-ish is tried first, so a short id a blob's also starts with
    still names the commit.

    Args:
        repo (BaseRepo): repository to resolve against.
        revision (str): the revision as spelled.
    """
    try:
        return resolve_commit(repo, revision)
    except AmbiguousArgumentError:
        found = resolve_object(repo, revision)
        while isinstance(found, Tag):
            found = _object_by_id(repo, found.object[1], revision)
        return found if isinstance(found, Commit) else None


def parent_rows(
    repo: BaseRepo, word: str
) -> list[tuple[str, str, bool]] | None:
    """The revisions a parent shorthand stands for, each as its name, its
    id and whether its history is hidden; None for any other word.

    ``A^@`` is every parent of A, ``A^!`` is A without its parents, and
    ``A^-`` or ``A^-n`` is A without its first or nth parent. Where A is
    no commit the word is one name, as ``HEAD:a^!`` is a file's
    (git 2.50.1).

    Args:
        repo (BaseRepo): the opened repository.
        word (str): the word as typed.

    Raises:
        AmbiguousArgumentError: the parent does not exist.
    """
    match = PARENT_SHORTHAND.fullmatch(word)
    if match is None:
        return None
    base, tail = match[1], match[2]
    try:
        commit = resolve_commit(repo, base)
    except UnresolvedRevisionError as exc:
        logger.debug(
            "%r names no commit, so %r is one name: %s", base, word, exc
        )
        return None
    parents = [parent.decode() for parent in commit.parents]
    numbered = [(f"{base}^{at + 1}", oid) for at, oid in enumerate(parents)]
    if tail == "@":
        return [(name, oid, False) for name, oid in numbered]
    head = (base, commit.id.decode(), False)
    if tail == "!":
        return [head, *((name, oid, True) for name, oid in numbered)]
    index = int(tail[1:]) if len(tail) > 1 else 1
    if index > len(numbered):
        raise AmbiguousArgumentError(word)
    return [head, (*numbered[index - 1], True)]


def object_at(repo: BaseRepo, revision: str) -> ShaFile:
    """The object one id names, whatever its type.

    Only an id, full or abbreviated: a ref and an ancestry suffix are
    the caller's to try first, and this is what is left for the tree or
    blob id git also takes wherever an object is wanted. An
    abbreviation is expanded through the store rather than looked up,
    since a store answers only a whole id, and one shorter than four
    hex digits names nothing, however few objects it would match
    (git 2.47.3).

    Args:
        repo (BaseRepo): the opened repository.
        revision (str): the id as the user spelled it.

    Raises:
        KeyError: when no object carries that id.
    """
    wanted = encode_text(revision)
    try:
        return repo[ObjectID(wanted)]
    except KeyError:
        if len(wanted) < MINIMUM_ABBREV:
            raise
        found = list(repo.object_store.iter_prefix(wanted))
        if len(found) != 1:
            raise
        return repo[found[0]]


def _object_by_id(repo: BaseRepo, sha: ObjectID, revision: str) -> ShaFile:
    """Load one object by id, or report the revision as unknown.

    Args:
        repo (BaseRepo): repository holding the object.
        sha (ObjectID): hex object id.
        revision (str): the whole revision, for error attribution.
    """
    try:
        return repo.object_store[sha]
    except KeyError as exc:
        raise AmbiguousArgumentError(revision) from exc


def unwrapped(repo: BaseRepo, obj: ShaFile, revision: str) -> ShaFile:
    """What an object stands for once every tag wrapper is off.

    An annotated tag can point at another one, so this is a walk rather
    than a single hop. Anything that is no tag is already what it
    stands for and comes back untouched.

    Every reading that wants a particular kind of object goes through
    this: a bare id names the tag itself, so a caller asking for a
    tree-ish or for the tree behind ``<rev>:<path>`` has one to take
    off, and git takes it off in both places.

    Args:
        repo (BaseRepo): the opened repository.
        obj (ShaFile): the object to unwrap.
        revision (str): the whole revision, for error attribution.
    """
    tagged = isinstance(obj, Tag)
    while isinstance(obj, Tag):
        obj = _object_by_id(repo, obj.object[1], revision)
    if tagged and located(repo, obj) is None:
        raise AmbiguousArgumentError(revision)
    return obj


def _peeled(repo: BaseRepo, obj: ShaFile, want: str, revision: str) -> ShaFile:
    """Follow a ``^{<type>}`` peel from the object the stem named.

    A tag is unwrapped until the type asked for is reached, which for
    ``^{}`` and for every non-tag type means unwrapping it entirely.
    ``^{tag}`` is the one spelling that stops before the first hop, so
    ``v1^{tag}`` is the tag object itself rather than a refusal saying
    the commit behind it is no tag. ``^{tree}`` then takes a commit's
    tree, git's one implicit step; every other spelling has to already
    name the type it asks for, so ``HEAD^{blob}`` is refused rather
    than answered with something else.

    A lightweight tag is still refused by ``^{tag}``: the name resolves
    straight to a commit, so there is no tag object to stop at and the
    type check below is what says so.

    Args:
        repo (BaseRepo): the opened repository.
        obj (ShaFile): the object the stem resolved to.
        want (str): the type word inside the braces, empty for ``^{}``.
        revision (str): the whole revision, for error attribution.
    """
    if want == OBJECT:
        # An existence check, not a type. Every object reports a
        # concrete type name, so comparing one against ``object``
        # refuses every expression that spells it; gitrevisions(7) has
        # it return the named object and nothing else, which for an
        # annotated tag is the tag rather than the commit behind it.
        return obj
    if want != TAG:
        obj = unwrapped(repo, obj, revision)
    if want == "":
        return obj
    if want == TREE and isinstance(obj, Commit):
        rooted(repo, obj.tree, revision)
        obj = _object_by_id(repo, obj.tree, revision)
    if obj.type_name.decode() != want:
        raise AmbiguousArgumentError(revision)
    return obj


def _at_path(repo: BaseRepo, rev: str, path: str, revision: str) -> ShaFile:
    """The object a ``<rev>:<path>`` names inside a tree.

    Args:
        repo (BaseRepo): the opened repository.
        rev (str): the revision before the colon.
        path (str): the path after it, repository-relative unless it
            starts with a dot (``_from_top``).
        revision (str): the whole revision, for error attribution.

    Raises:
        InvalidRevisionNameError: the revision names nothing.
        PathNotInRevisionError: its tree holds no such path.
    """
    try:
        named = resolve_object(repo, rev)
    except AmbiguousArgumentError as exc:
        raise InvalidRevisionNameError(rev) from exc
    # A tag is no tree and holds no path, so it comes off first: the
    # rev half is a tree-ish, and ``<tag-id>:a.txt`` reads the blob
    # through it exactly as ``v1:a.txt`` does.
    holder = unwrapped(repo, named, revision)
    if isinstance(holder, Commit):
        rooted(repo, holder.tree)
        holder = _object_by_id(repo, holder.tree, revision)
    whole = _from_top(repo, path)
    held = _held(repo, holder, whole, revision)
    if held is None:
        on_disk = _on_disk(repo, whole)
        below = None if on_disk else _below_here(repo, path)
        if below and _held(repo, holder, below, revision) is None:
            below = None
        raise PathNotInRevisionError(whole, rev, on_disk, below)
    found, place = held
    return placed(repo, found, place, revision)


def _held(
    repo: BaseRepo, tree: ShaFile, path: str, revision: str
) -> tuple[ShaFile, str] | None:
    """The object a tree holds at a path and the place it stands, None
    when it holds none the session sees.

    The path is the tree's own, so it stands where the tree does: a
    commit's at the root, a subtree named by id where it was found. A
    hidden place is one the history never had.

    Args:
        repo (BaseRepo): the opened repository.
        tree (ShaFile): the tree; a blob holds nothing.
        path (str): the path in it.
        revision (str): the whole revision, for error attribution.
    """
    if not isinstance(tree, Tree) or path.startswith("/") or "//" in path:
        return None
    relative = path.removesuffix("/")
    try:
        _mode, sha = tree.lookup_path(
            lambda oid: decoded(repo.object_store[oid]), encode_text(relative)
        )
    except (KeyError, NotTreeError, ValueError):
        return None
    place = posixpath.join(place_of(repo, tree.id), relative)
    if _is_hidden(repo, place):
        return None
    found = _object_by_id(repo, sha, revision)
    if path.endswith("/") and not isinstance(found, Tree):
        return None
    return found, place


def _is_hidden(repo: BaseRepo, path: str) -> bool:
    """Whether a rule keeps a repository-relative path from the session.

    Args:
        repo (BaseRepo): the opened repository.
        path (str): the path.
    """
    return (
        isinstance(repo, Repo)
        and guarded(repo)
        and not visible_path(repo.location, path)
    )


def _from_top(repo: BaseRepo, path: str) -> str:
    """The path of a ``<rev>:<path>`` from the top of the repository: one
    that starts with ``./`` or ``../`` is read from the folder the line
    runs in.

    Args:
        repo (BaseRepo): the opened repository.
        path (str): the path as typed.

    Raises:
        RelativePathError: the line runs outside the work tree, or the
            path climbs out of it.
    """
    if not path.startswith(FROM_HERE) or not isinstance(repo, Repo):
        return path
    prefix = repo.location.prefix
    if prefix is None:
        raise RelativePathError(path, None)
    whole = posixpath.normpath(prefix + path)
    if f"{whole}/".startswith("../"):
        raise RelativePathError(path, repo.location.worktree.virtual)
    if whole == ".":
        return ""
    return whole + "/" if path.endswith("/") else whole


def _below_here(repo: BaseRepo, path: str) -> str | None:
    """A path as it would be read from the folder the line runs in, None
    at the top or for one typed that way already.

    Args:
        repo (BaseRepo): the opened repository.
        path (str): the path as typed.
    """
    prefix = repo.location.prefix if isinstance(repo, Repo) else None
    return prefix + path if prefix and not path.startswith(FROM_HERE) else None


def _on_disk(repo: BaseRepo, path: str) -> bool:
    """Whether a repository-relative path is there in the working tree,
    for the session to see; a path through a file is not.

    Args:
        repo (BaseRepo): the opened repository.
        path (str): the path, repository-relative.
    """
    if (
        not path
        or path.startswith("/")
        or not isinstance(repo, Repo)
        or _is_hidden(repo, path)
    ):
        return False
    where = repo.location.worktree.join(path)
    try:
        probe = is_directory if path.endswith("/") else exists
        return run_async_from_sync(probe(repo.dispatch, where), repo.loop)
    except NotADirectoryError:
        return False


def _in_index(repo: BaseRepo, spec: str) -> ShaFile:
    """The object ``:<path>`` or ``:<n>:<path>`` names in the index.

    The staged entry at stage 0, or at the merge stage given. A path the
    index holds at another stage, or not at all, is refused in git's
    words, and one typed from the folder the line runs in as a revision
    that names nothing (git 2.50.1).

    Args:
        repo (BaseRepo): the opened repository.
        spec (str): what follows the leading colon.

    Raises:
        PathNotAtStageError: the index holds it at another stage.
        PathNotInIndexError: the index does not hold it.
        AmbiguousArgumentError: nor the path ``:./<path>`` names.
    """
    staged = STAGED.match(spec)
    stage = int(spec[0]) if staged else 0
    typed = spec[staged.end() :] if staged else spec
    if not isinstance(repo, Repo):
        raise PathNotInIndexError(typed, False)
    path = _from_top(repo, typed)
    state = run_async_from_sync(
        read_index(repo.dispatch, repo.location.gitdir), repo.loop
    )

    def held(name: str) -> dict[int, ObjectID]:
        # The object at each stage the index holds a path at. A hidden
        # place is one the index never held, in the same words.
        if _is_hidden(repo, name):
            return {}
        key = encode_text(name)
        entries = [state.entries.get(key)]
        conflicted = state.conflicts.get(key)
        if conflicted is not None:
            entries += [conflicted.ancestor, conflicted.this, conflicted.other]
        return {
            at: ObjectID(entry.sha)
            for at, entry in enumerate(entries)
            if entry is not None
        }

    stages = held(path)
    if stage in stages:
        return placed(
            repo,
            _object_by_id(repo, stages[stage], spec),
            path,
            PATH_MARK + spec,
        )
    if stages:
        raise PathNotAtStageError(path, stage, min(stages))
    below = _below_here(repo, typed)
    lower = held(below) if below else {}
    missing = PathNotInIndexError(
        path,
        _on_disk(repo, path),
        (below, min(lower)) if below and lower else None,
    )
    if spec.startswith(FROM_HERE):
        raise AmbiguousArgumentError(PATH_MARK + spec) from missing
    raise missing


def refs_named(known: Iterable[str], name: str) -> list[str]:
    """Every ref git's rev-parse rules find for a name, in rule order.

    More than one is a name git calls ambiguous, and the first is the
    one it reads.

    Args:
        known (Iterable[str]): every ref name.
        name (str): the name as typed.
    """
    names = set(known)
    return [
        ref
        for ref in dict.fromkeys(
            rule.replace("{}", name) for rule in DWIM_RULES
        )
        if ref in names
    ]


def tracking_ref(
    cfg: ConfigFile, branch: str, known: frozenset[str]
) -> RefUpstream | None:
    """The ref a branch's upstream lands in.

    ``branch.<name>.merge`` is mapped through the remote's fetch
    refspecs; a branch following a remote with none that map it has no
    upstream at all, and one following ``.`` follows a local ref.

    Args:
        cfg (ConfigFile): the repository's config.
        branch (str): the branch's short name.
        known (frozenset[str]): every name that resolves, for ``.``.
    """
    section = (b"branch", encode_text(branch))
    remotes = multivar(cfg, section, b"remote")
    merges = multivar(cfg, section, b"merge")
    if not remotes or not merges:
        return None
    remote, merged = decode_text(remotes[-1]), decode_text(merges[0])
    target = _fetched_as(cfg, remote, merged)
    if target is not None:
        return RefUpstream(ref=target, remote=remote, merge=merged)
    if remote != ".":
        return None
    found = next(iter(refs_named(known, merged)), merged)
    return RefUpstream(ref=found, remote=remote, merge=merged)


def _fetched_as(cfg: ConfigFile, remote: str, name: str) -> str | None:
    """Where a remote's fetch refspecs put one of its refs.

    Args:
        cfg (ConfigFile): the repository's config.
        remote (str): the remote's name.
        name (str): the ref on the remote.
    """
    for text in multivar(cfg, (b"remote", encode_text(remote)), b"fetch"):
        spec = parse_refspec(decode_text(text))
        if spec.src.startswith("^"):
            continue
        target = mapped(spec, name)
        if target:
            return target
    return None


def head_branch(repo: Repo) -> str | None:
    """The branch HEAD is on, by its short name, None when detached.

    Args:
        repo (Repo): the opened repository.
    """
    raw = repo.refs.read_loose_ref(Ref(HEAD.encode())) or b""
    text = decode_text(raw)
    if not text.startswith(SYMREF_PREFIX):
        return None
    return text[len(SYMREF_PREFIX) :].strip().removeprefix(BRANCH_PREFIX)


def _log_rows(repo: Repo, ref: str) -> list[bytes] | None:
    """A ref's reflog, oldest first, None when it has none.

    Args:
        repo (Repo): the opened repository.
        ref (str): the ref name, ``HEAD`` or a full ``refs/`` name.
    """
    root = repo.location.gitdir if ref == HEAD else repo.location.commondir
    data = run_async_from_sync(
        read_optional(repo.dispatch, root.join(LOGS_DIR, ref)), repo.loop
    )
    return None if data is None else [row for row in data.splitlines() if row]


def _logged_id(repo: Repo, stem: str, count: int, revision: str) -> str:
    """The id a ref held ``count`` moves ago, as its reflog tells it.

    Args:
        repo (Repo): the opened repository.
        stem (str): the name before the selector; empty for the current
            branch, or HEAD itself when detached.
        count (int): how many entries back.
        revision (str): the whole revision, which a failure names.

    Raises:
        AmbiguousArgumentError: the name has no reflog.
    """
    branch = head_branch(repo) if not stem else None
    shown = stem or branch or HEAD
    known = [decode_text(ref) for ref in repo.refs.allkeys()]
    full = f"{BRANCH_PREFIX}{branch}" if branch else None
    for ref in [full] if full else refs_named(known, shown):
        rows = _log_rows(repo, ref)
        if rows is None:
            continue
        if count >= len(rows):
            raise SelectorError(
                f"log for '{shown}' only has {len(rows)} entries"
            )
        return rows[-1 - count].split(b" ")[1].decode()
    raise AmbiguousArgumentError(revision)


def _previous_branch(repo: Repo, count: int, revision: str) -> str:
    """The branch or commit HEAD left ``count`` checkouts ago.

    Args:
        repo (Repo): the opened repository.
        count (int): how many checkouts back.
        revision (str): the whole revision, which a failure names.

    Raises:
        AmbiguousArgumentError: HEAD has not moved that many times.
    """
    seen = 0
    for row in reversed(_log_rows(repo, HEAD) or []):
        message = decode_text(row.partition(b"\t")[2])
        if not message.startswith(MOVED_FROM):
            continue
        seen += 1
        if seen == count:
            return message[len(MOVED_FROM) :].partition(MOVED_TO)[0]
    raise AmbiguousArgumentError(revision)


def _selected_branch(repo: Repo, stem: str) -> str:
    """The branch ``<stem>@{upstream}`` asks about.

    Args:
        repo (Repo): the opened repository.
        stem (str): the name before the selector, empty for the current
            branch.

    Raises:
        SelectorError: HEAD is on no branch, or no such branch exists.
    """
    if not stem or stem == HEAD:
        branch = head_branch(repo)
        if branch is None:
            raise SelectorError("HEAD does not point to a branch")
        return branch
    if (
        repo.refs.read_loose_ref(Ref(encode_text(f"{BRANCH_PREFIX}{stem}")))
        is None
    ):
        raise SelectorError(f"no such branch: '{stem}'")
    return stem


def _push_remote(cfg: ConfigFile, branch: str) -> str:
    """The remote a branch pushes to, by the settings in git's order.

    Args:
        cfg (ConfigFile): the repository's config.
        branch (str): the branch's short name.
    """
    section = (b"branch", encode_text(branch))
    named = (
        multivar(cfg, section, b"pushremote")
        or multivar(cfg, (b"remote",), b"pushdefault")
        or multivar(cfg, section, b"remote")
    )
    return decode_text(named[-1]) if named else "origin"


def _pushed_as(cfg: ConfigFile, remote: str, branch: str) -> str | None:
    """Where a remote's push refspecs send a branch; None without any.

    Args:
        cfg (ConfigFile): the repository's config.
        remote (str): the remote's name.
        branch (str): the branch's short name.

    Raises:
        SelectorError: a refspec is malformed, or none takes the branch.
    """
    texts = multivar(cfg, (b"remote", encode_text(remote)), b"push")
    if not texts:
        return None
    specs = []
    for raw in texts:
        text = decode_text(raw)
        spec = parse_refspec(text)
        if spec.dst and ("*" in spec.src) != ("*" in spec.dst):
            raise SelectorError(f"invalid refspec '{text}'")
        specs.append(spec)
    for spec in specs:
        target = mapped(spec, f"{BRANCH_PREFIX}{branch}")
        if target:
            return target
    raise SelectorError(
        f"push refspecs for '{remote}' do not include '{branch}'"
    )


def _upstream_of(repo: Repo, branch: str) -> tuple[ConfigFile, RefUpstream]:
    """The ref a branch tracks.

    Args:
        repo (Repo): the opened repository.
        branch (str): the branch's short name.

    Raises:
        SelectorError: none is configured, or the remote does not store it.
    """
    cfg = run_async_from_sync(
        read_config(repo.dispatch, repo.location), repo.loop
    )
    section = (b"branch", encode_text(branch))
    merges = multivar(cfg, section, b"merge")
    if not multivar(cfg, section, b"remote") or not merges:
        raise SelectorError(f"no upstream configured for branch '{branch}'")
    known = frozenset(decode_text(ref) for ref in repo.refs.allkeys())
    found = tracking_ref(cfg, branch, known)
    if found is None:
        raise SelectorError(
            f"upstream branch '{decode_text(merges[0])}' not stored as a "
            "remote-tracking branch"
        )
    return cfg, found


def _push_target(repo: Repo, branch: str, revision: str) -> str:
    """The remote-tracking ref a push of a branch would update, as
    ``push.default`` says; ``simple`` is the default.

    Args:
        repo (Repo): the opened repository.
        branch (str): the branch's short name.
        revision (str): the whole revision, which a failure names.

    Raises:
        SelectorError: the branch has no such destination.
    """
    cfg = run_async_from_sync(
        read_config(repo.dispatch, repo.location), repo.loop
    )
    modes = multivar(cfg, (b"push",), b"default")
    mode = decode_text(modes[-1]).lower() if modes else "simple"
    section = (b"branch", encode_text(branch))
    remote = _push_remote(cfg, branch)
    destination = _pushed_as(cfg, remote, branch)
    if destination is not None:
        tracked = _fetched_as(cfg, remote, destination)
        if tracked is None:
            raise SelectorError(
                f"push destination '{destination}' on remote '{remote}' "
                "has no local tracking branch"
            )
        return tracked
    if mode == "nothing":
        raise SelectorError(
            "push has no destination (push.default is 'nothing')"
        )
    if mode in ("current", "matching"):
        target = _fetched_as(cfg, remote, f"{BRANCH_PREFIX}{branch}")
        if target is None:
            raise AmbiguousArgumentError(revision)
        return target
    _, upstream = _upstream_of(repo, branch)
    if mode == "upstream":
        return upstream.ref
    pushes = multivar(cfg, section, b"pushremote") or multivar(
        cfg, (b"remote",), b"pushdefault"
    )
    away = decode_text(pushes[-1]) if pushes else upstream.remote
    if _fetched_as(cfg, away, f"{BRANCH_PREFIX}{branch}") is None:
        raise SelectorError(
            f"push destination '{BRANCH_PREFIX}{branch}' on remote "
            f"'{away}' has no local tracking branch"
        )
    if away != upstream.remote or upstream.merge != f"{BRANCH_PREFIX}{branch}":
        raise SelectorError(
            "cannot resolve 'simple' push to a single destination"
        )
    return upstream.ref


def expand_selector(repo: BaseRepo, name: str, revision: str) -> str:
    """What a name reads as once ``@`` and any ``@{...}`` are read.

    A plain name comes back as it is. ``@{n}`` becomes the id the ref held
    n moves ago, ``@{-n}`` the n-th branch left behind, and ``@{upstream}``
    and ``@{push}`` the remote-tracking ref. A selector git reads as a date
    is not built, and names nothing.

    Args:
        repo (BaseRepo): the opened repository.
        name (str): the name, operators already split off.
        revision (str): the whole revision, which a failure names.

    Raises:
        AmbiguousArgumentError: the selector names nothing.
        SelectorError: the selector is one git refuses in its own words.
    """
    if name == CURRENT:
        return HEAD
    at = name.rfind(SELECTOR_OPEN)
    if at < 0 or not name.endswith(SELECTOR_CLOSE):
        return name
    if not isinstance(repo, Repo):
        return name
    stem = expand_selector(repo, name[:at], revision) if at else ""
    inner = name[at + len(SELECTOR_OPEN) : -len(SELECTOR_CLOSE)]
    word = inner.lower()
    if inner.isascii() and inner.isdigit():
        return _logged_id(repo, stem, int(inner), revision)
    if not stem and inner[:1] == "-" and inner[1:].isascii():
        if inner[1:].isdigit() and int(inner[1:]) > 0:
            return _previous_branch(repo, int(inner[1:]), revision)
    if word in UPSTREAM_WORDS:
        return _upstream_of(repo, _selected_branch(repo, stem))[1].ref
    if word == PUSH_WORD:
        return _push_target(repo, _selected_branch(repo, stem), revision)
    raise AmbiguousArgumentError(revision)


def tree_id(repo: BaseRepo, revision: str) -> ObjectID:
    """The tree a revision stands for, a commit's or a tree's own.

    Args:
        repo (BaseRepo): the opened repository.
        revision (str): the revision as the user spelled it.

    Raises:
        AmbiguousArgumentError: it names something with no tree.
    """
    found = unwrapped(repo, resolve_object(repo, revision), revision)
    if isinstance(found, Commit):
        return ObjectID(found.tree)
    if isinstance(found, Tree):
        return found.id
    raise AmbiguousArgumentError(revision)


def note_ambiguity(repo: BaseRepo, name: str) -> None:
    """Put git's ``refname is ambiguous`` warning on the repository's
    list when two refs answer to a name, as git does each time it reads
    one.

    Args:
        repo (BaseRepo): the opened repository.
        name (str): the name as typed.
    """
    if not isinstance(repo, Repo) or repo.ambiguous is None:
        return
    known = (decode_text(ref) for ref in repo.refs.allkeys())
    # A root ref's file is one more name git's rules find, ahead of the
    # rest.
    root = 0 if root_ref(repo, name) is None else 1
    if len(refs_named(known, name)) + root > 1:
        repo.ambiguous.append(f"warning: refname '{name}' is ambiguous.\n")


def root_ref(repo: BaseRepo, name: str) -> ObjectID | None:
    """The id a root ref names, None when the name is none or its file is
    missing.

    FETCH_HEAD and its kind live in the git directory itself, and git
    reads one by the id that leads its first line: FETCH_HEAD's lines go
    on to say where each ref came from, which no ref parser takes
    (pinned against git 2.47.3).

    Args:
        repo (BaseRepo): the opened repository.
        name (str): the name as typed.
    """
    if not isinstance(repo, Repo) or ROOT_REF.fullmatch(name) is None:
        return None
    data = run_async_from_sync(
        read_optional(repo.dispatch, repo.location.gitdir.join(name)),
        repo.loop,
    )
    if data is None:
        return None
    first = data.split(b"\n", 1)[0].split(maxsplit=1)
    return ObjectID(first[0]) if first else None


def _named_object(repo: BaseRepo, name: str, revision: str) -> ShaFile:
    """The object a name or id stands for, an annotated tag unpeeled.

    A name two refs answer to reads as the first, with git's warning
    that it is ambiguous (pinned against git 2.47.3).

    Args:
        repo (BaseRepo): the opened repository.
        name (str): the name or id, operators already split off.
        revision (str): the whole revision, which a failure names.
    """
    name = expand_selector(repo, name, revision)
    known = [decode_text(ref) for ref in repo.refs.allkeys()]
    named = refs_named(known, name)
    # git's first rule is the name in the git directory itself, so a
    # root ref's file wins over a branch or tag of the same name.
    root = root_ref(repo, name)
    if root is not None:
        note_ambiguity(repo, name)
        obj = _object_by_id(repo, root, revision)
    elif named:
        try:
            sha = repo.refs[Ref(encode_text(named[0]))]
        except KeyError as exc:
            raise AmbiguousArgumentError(revision) from exc
        note_ambiguity(repo, name)
        obj = _object_by_id(repo, ObjectID(sha), revision)
    else:
        try:
            obj = object_at(repo, name)
        except (KeyError, ValueError) as exc:
            raise AmbiguousArgumentError(revision) from exc
    # An id, or a ref pointing past every commit, names an object with no
    # place: it is shown where the session sees it, else names nothing.
    if located(repo, obj) is None:
        raise AmbiguousArgumentError(revision)
    return obj


def tag_object(repo: BaseRepo, stem: str) -> Tag | None:
    """The tag object a name or id denotes, None when it names no tag.

    Read before the stem is resolved, and only for ``^{tag}``: every
    other peel type sits at or below the commit, so unwrapping an
    annotated tag on the way is git's own rule and costs nothing, while
    ``^{tag}`` is the one spelling that has to stop above it. Resolving
    the stem the ordinary way cannot serve it, because the commit-ish
    reading peels the tag before anything else sees it.

    Both spellings a tag answers to are tried, the ref and a raw id,
    and anything that is not a tag object reads as no tag: a lightweight
    tag names a commit directly, which is why git refuses ``^{tag}`` on
    one.

    Args:
        repo (BaseRepo): the opened repository.
        stem (str): the revision before the peel.
    """
    ref = Ref(encode_text(f"{TAG_PREFIX}{stem}"))
    try:
        found = (
            repo.object_store[ObjectID(repo.refs[ref])]
            if ref in repo.refs.allkeys()
            else object_at(repo, stem)
        )
    except (KeyError, ValueError):
        return None
    return found if isinstance(found, Tag) else None


def resolve_object(repo: BaseRepo, revision: str) -> ShaFile:
    """The object a revision names, whatever type it turns out to be.

    The whole grammar a caller that wants an object rather than a
    commit has to read: ``HEAD:a.txt`` is the blob at a path,
    ``HEAD^{tree}`` is a commit's tree, ``v1^{}`` is what a tag points
    at, and a bare id of any type is itself. A commit-ish is tried
    first because that is what the operand is normally spelled with,
    and it is the only reading that understands ancestry.

    Args:
        repo (BaseRepo): repository to resolve against.
        revision (str): revision as the user spelled it.
    """
    if revision.startswith(PATH_MARK):
        return _in_index(repo, revision[len(PATH_MARK) :])
    if PATH_MARK in revision:
        rev, _, path = revision.partition(PATH_MARK)
        return _at_path(repo, rev, path, revision)
    base, ops = split_operators(revision)
    if not ops:
        # A name or id stands for exactly the object it names, so an
        # annotated tag is the tag rather than the commit behind it: git
        # does not peel one until a caller asks for a commit-ish, and
        # ``git rev-parse v1`` prints the tag's id.
        return _named_object(repo, revision, revision)
    # Every operator but ``^{tag}`` and ``^{object}`` unwraps a tag,
    # which is git's own rule and costs nothing here. A base that names
    # nothing fails naming the whole revision, as git's does.
    obj = _named_object(repo, base, revision)
    for op in ops:
        if isinstance(op, PeelStep):
            obj = _peeled(repo, obj, op.want, revision)
            continue
        commit = unwrapped(repo, obj, revision)
        if not isinstance(commit, Commit):
            raise AmbiguousArgumentError(revision)
        obj = _apply_step(repo, commit, op, revision)
    return obj
