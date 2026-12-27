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

import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from typing import TypeVar

from mirage.commands.cli.builtin.git.constants import WILDCARD
from mirage.commands.cli.builtin.git.errors import (
    EmptyPathspecError,
    GitError,
    OutsideRepositoryError,
    RefusedMagicError,
    UnsupportedPathspecError,
)
from mirage.commands.cli.builtin.git.types import PathPattern, RepoLocation
from mirage.shell.bytes import byte_view, decode_text
from mirage.types import PathSpec
from mirage.utils.fnmatch import fnmatch
from mirage.utils.glob_walk import mark_globs
from mirage.utils.path import posix_normpath
from mirage.workspace.files import reader_of

T = TypeVar("T")

SLASH = "/"
# A pathspec's magic is letters after a colon, ended by another colon where
# the path starts like one, or words between ``:(`` and ``)``.
MAGIC = ":"
MAGIC_WORDS = ":("
TOP = "top"
EXCLUDE = "exclude"
GLOB = "glob"
LITERAL = "literal"
ICASE = "icase"
LETTERS = {"/": TOP, "!": EXCLUDE, "^": EXCLUDE}
# The rest of what git reads as a magic letter, and has no meaning for.
SPARE_LETTERS = "\"#%&',-;<=>@_`~"
# In the order git lists what a verb does not take.
WORDS = (TOP, LITERAL, GLOB, ICASE, EXCLUDE)
UNREAD_WORDS = ("attr:", "prefix:")
STARS = re.compile(r"\*\*+")
ESCAPED = re.compile(r"\\(.)", re.DOTALL)
# A step of a plain pattern with nothing in it a slash could answer to.
ONE_STEP = re.compile(r"(?:[^*?\[]|\[[^\]!^-]+\])*", re.DOTALL)


def absolute_operand(start: str, operand: str) -> str:
    """The virtual path a path operand names.

    Resolved against the directory git was told to run in, not the
    session's, because ``-C`` moves before anything else happens and a
    pathspec is read from where git ended up. Resolving against the
    session cwd instead would make ``git -C /repo add letters.txt``
    reach for a file beside the shell rather than inside the repository.

    Args:
        start (str): absolute virtual path git is running in.
        operand (str): the operand as the user spelled it.
    """
    if operand.startswith("/"):
        return posix_normpath(operand)
    return posix_normpath(f"{start}/{operand}")


def wildcard(text: str) -> bool:
    """Whether an operand is a pattern, which git takes as a path without
    looking for it in the working tree: it holds a wildcard, or its magic
    is spelled in words.

    Args:
        text (str): the operand.
    """
    return text.startswith(MAGIC_WORDS) or WILDCARD.match(text) is not None


def opens_magic(text: str) -> bool:
    """Whether a word opens as magic does, with a colon and no ASCII
    letter or digit after it: git then never takes it for a path in the
    index, whether or not that magic exists (git 2.50.1).

    Args:
        text (str): the word as typed.
    """
    after = text[1:2]
    return text.startswith(MAGIC) and not (after.isascii() and after.isalnum())


def named_file(location: RepoLocation, start: str, word: str) -> PathSpec:
    """The file whose being there makes a word a path, where no ``--``
    says so: the one it spells, the one ``:!`` or ``:^`` leaves out, or
    the one ``:/`` names from the top (git 2.50.1).

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        word (str): the word as typed.
    """
    if LETTERS.get(word[1:2]) == TOP and word.startswith(MAGIC):
        return location.worktree.join(word[2:])
    if LETTERS.get(word[1:2]) == EXCLUDE and word.startswith(MAGIC):
        word = word[2:]
    return PathSpec.from_str_path(word, cwd=start)


def path_base(location: RepoLocation) -> str:
    """The folder a path on the line is read from: the one it runs in, or
    the top of the repository outside the work tree (git 2.50.1).

    Args:
        location (RepoLocation): the discovered repository.
    """
    return location.worktree.join(location.prefix or "").virtual


def repo_relative(location: RepoLocation, start: str, operand: str) -> str:
    """A path operand as a repository-relative path.

    Empty string for the working tree root itself, which is what
    ``git add .`` from the top resolves to and means "everything".
    Git uses the work tree as the base when invoked from outside it,
    as is possible with --git-dir and --work-tree.

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operand (str): the operand as the user spelled it.
    """
    root = location.worktree.virtual.rstrip("/") or "/"
    prefix = root if root.endswith("/") else f"{root}/"
    base = start if start == root or start.startswith(prefix) else root
    absolute = absolute_operand(base, operand)
    if absolute == root:
        return ""
    if not absolute.startswith(prefix):
        raise OutsideRepositoryError(operand, root)
    return absolute[len(prefix) :]


def under(path: str, directory: str) -> bool:
    """Whether a repository-relative path sits inside a directory.

    An empty directory is the working tree root, which everything is
    under.

    Args:
        path (str): repository-relative path.
        directory (str): repository-relative directory.
    """
    return not directory or path.startswith(f"{directory}/")


def _magic_of(operand: str) -> tuple[frozenset[str], str]:
    """The magic a pathspec opens with, and the path after it.

    Args:
        operand (str): the pathspec as typed.

    Raises:
        GitError: git has no such magic, or not that pair.
        UnsupportedPathspecError: git has it and this build does not.
    """
    if not operand.startswith(MAGIC):
        return frozenset(), operand
    if operand.startswith(MAGIC_WORDS):
        words, closed, path = operand[len(MAGIC_WORDS) :].partition(")")
        if not closed:
            raise GitError(
                f"Missing ')' at the end of pathspec magic in '{operand}'"
            )
        found = [word for word in words.split(",") if word]
        for word in found:
            if word.startswith(UNREAD_WORDS):
                raise UnsupportedPathspecError(operand)
            if word not in WORDS:
                raise GitError(
                    f"Invalid pathspec magic '{word}' in '{operand}'"
                )
        if GLOB in found and LITERAL in found:
            raise GitError(f"{operand}: 'literal' and 'glob' are incompatible")
        return frozenset(found), path
    at = len(MAGIC)
    letters = set()
    while operand[at : at + 1] in LETTERS:
        letters.add(LETTERS[operand[at]])
        at += 1
    spare = operand[at : at + 1]
    if spare and spare in SPARE_LETTERS:
        raise GitError(
            f"Unimplemented pathspec magic '{spare}' in '{operand}'"
        )
    return frozenset(letters), operand[at + (spare == MAGIC) :]


def _entered(prefix: str, path: str) -> int:
    """How much of a folder's path a relative one still goes through.

    Args:
        prefix (str): the folder the line runs in, repository-relative,
            ending in a slash unless it is empty.
        path (str): the path as typed.
    """
    if path.startswith(SLASH):
        return 0
    steps = posix_normpath(path).split(SLASH)
    held = prefix.split(SLASH)[:-1]
    kept = held[: max(0, len(held) - steps.count(".."))]
    return sum(len(name) + 1 for name in kept)


def folder_pattern(folder: str) -> PathPattern:
    """The pathspec for everything in one folder.

    Args:
        folder (str): the folder, repository-relative.
    """
    return PathPattern(".", folder, literal=True)


def pathspec_patterns(
    location: RepoLocation,
    start: str,
    operands: Sequence[str],
    alone: str = "",
) -> tuple[PathPattern, ...]:
    """Pathspec operands as git reads them.

    A trailing slash survives, because ``docs/`` names only what lies
    under a directory where ``docs`` also names a file of that name. A
    path from the top is taken as it is typed, and a lone colon is the
    folder the line runs in. An empty operand is git's own refusal.

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operands (Sequence[str]): the pathspecs as typed.
        alone (str): the folder exclusions leave out of when nothing
            else is named: the whole repository, or for ``grep``,
            ``ls-files`` and ``rm`` the one the line runs in.
    """
    patterns = []
    for operand in operands:
        if not operand:
            raise EmptyPathspecError()
        magic, path = _magic_of(operand)
        exact = 0
        if TOP not in magic:
            typed = path
            try:
                path = repo_relative(location, start, typed or ".")
            except OutsideRepositoryError as exc:
                root = location.worktree.virtual
                raise OutsideRepositoryError(operand, root, typed) from exc
            if path and typed.endswith((SLASH, "/.")):
                path += SLASH
            exact = _entered(location.prefix or "", typed)
        patterns.append(
            PathPattern(
                operand,
                path,
                EXCLUDE in magic,
                LITERAL in magic,
                GLOB in magic,
                ICASE in magic,
                exact,
            )
        )
    if patterns and all(pattern.exclude for pattern in patterns):
        patterns.append(folder_pattern(alone))
    return tuple(patterns)


def plain_patterns(
    location: RepoLocation,
    start: str,
    operands: Sequence[str],
    taken: frozenset[str],
) -> tuple[PathPattern, ...]:
    """Pathspecs of a verb that takes paths and no patterns, as
    ``ls-tree`` and ``check-ignore`` do.

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operands (Sequence[str]): the pathspecs as typed.
        taken (frozenset[str]): the magic the verb takes.

    Raises:
        RefusedMagicError: one opens with other magic.
    """
    for operand in operands:
        magic = _magic_of(operand)[0] - taken
        if magic:
            raise RefusedMagicError(
                operand, [word for word in WORDS if word in magic]
            )
    return pathspec_patterns(location, start, operands)


def pathspec_selects(
    path: str, patterns: Sequence[PathPattern], directory: bool = False
) -> bool:
    """Whether a repository-relative path is one a pathspec names, and
    none leaves out.

    git's default pathspec: a path it spells, a directory the path lies
    under (``docs`` and ``docs/`` both name ``docs/a.md``, only ``docs``
    names a file ``docs``), or a wildcard pattern matching the whole
    path. A wildcard crosses ``/``, so ``*.c`` finds ``sub/x.c``, and
    matches bytes, so ``??.txt`` is what names ``é.txt`` (pinned
    against git 2.54). A tree a diff does not descend into is also named
    by a pathspec inside it, which is how ``diff-tree A -- dir/x``
    prints ``dir``, and no exclusion leaves it out (git 2.50.1).

    Args:
        path (str): repository-relative path, surrogate-escaped.
        patterns (Sequence[PathPattern]): the pathspecs.
        directory (bool): whether the path is a tree left undescended.
    """
    if not any(
        matches(path, pattern, directory)
        for pattern in patterns
        if not pattern.exclude
    ):
        return False
    return directory or not left_out(path, patterns)


def left_out(path: str, patterns: Sequence[PathPattern]) -> bool:
    """Whether an exclusion among the pathspecs leaves a path out.

    Args:
        path (str): repository-relative path, surrogate-escaped.
        patterns (Sequence[PathPattern]): the pathspecs.
    """
    return any(matches(path, item) for item in patterns if item.exclude)


def named_whole(directory: str, patterns: Sequence[PathPattern]) -> bool:
    """Whether a pathspec names an untracked directory itself: spells it or
    one above it, or matches its path with the slash git lists it by, as
    ``*`` and ``u/*`` match ``u/`` and ``?`` does not (git 2.50.1).

    Args:
        directory (str): repository-relative directory, no trailing slash.
        patterns (Sequence[PathPattern]): the pathspecs.
    """
    return any(
        matches(f"{directory}/", item) for item in patterns if not item.exclude
    )


def opens_directories(
    untracked: Iterable[str], patterns: Sequence[PathPattern]
) -> bool:
    """Whether telling what the pathspecs keep takes the files of an
    untracked directory a walk listed by its name alone.

    Args:
        untracked (Iterable[str]): the names listed, a collapsed
            directory ending in ``/``.
        patterns (Sequence[PathPattern]): the pathspecs.
    """
    return any(
        name.endswith("/") and not _taken_whole(name[:-1], patterns)
        for name in untracked
    )


def _taken_whole(directory: str, patterns: Sequence[PathPattern]) -> bool:
    """Whether every file a directory may hold is one the pathspecs keep.

    Args:
        directory (str): repository-relative directory, no trailing slash.
        patterns (Sequence[PathPattern]): the pathspecs.
    """
    return covers(directory, patterns) and not any(
        _reaches(directory, item) for item in patterns if item.exclude
    )


def narrowed_untracked(
    listed: Iterable[str],
    files: Iterable[str],
    patterns: Sequence[PathPattern],
    keep_empty: bool = False,
) -> list[str]:
    """The untracked names a pathspec keeps, a directory collapsing only
    where the pathspec names it, and staying only while one of its files is
    kept (git 2.50.1).

    Args:
        listed (Iterable[str]): the names a walk listed, a collapsed
            directory ending in ``/``.
        files (Iterable[str]): every untracked file under the collapsed
            directories, where ``opens_directories`` asks for them.
        patterns (Sequence[PathPattern]): the pathspecs.
        keep_empty (bool): keep a directory that is named with none of its
            files kept, as ``ls-files --directory`` does.
    """
    every = [path for path in files if pathspec_selects(path, patterns)]
    kept: set[str] = set()
    for name in listed:
        directory = name.removesuffix("/")
        if name == directory:
            if pathspec_selects(name, patterns):
                kept.add(name)
            continue
        inside = [path for path in every if path.startswith(name)]
        if not named_whole(directory, patterns):
            kept.update(
                _deepest_named(directory, path, patterns) for path in inside
            )
        elif keep_empty or inside or _taken_whole(directory, patterns):
            kept.add(name)
    return sorted(kept)


def _deepest_named(
    directory: str, path: str, patterns: Sequence[PathPattern]
) -> str:
    """The first directory below ``directory`` a pathspec names whole on
    the way to a file, else the file.

    Args:
        directory (str): the collapsed directory, itself not named whole.
        path (str): the untracked file under it.
        patterns (Sequence[PathPattern]): the pathspecs.
    """
    at = directory
    for piece in path[len(directory) + 1 :].split("/")[:-1]:
        at = f"{at}/{piece}"
        if named_whole(at, patterns):
            return f"{at}/"
    return path


def pattern_roots(patterns: Iterable[PathPattern]) -> tuple[str, ...] | None:
    """Where every path some pathspecs name lies: what a search is asked
    about. None when one of them names the whole tree (``.``, ``*.c``),
    or when there are none.

    Args:
        patterns (Iterable[PathPattern]): the pathspecs.
    """
    roots = [_root_of(pattern) for pattern in patterns if not pattern.exclude]
    return tuple(roots) if roots and all(roots) else None


def _root_of(pattern: PathPattern) -> str:
    """The path a pathspec spells, or the directory above its first
    wildcard; empty for the whole tree.

    Args:
        pattern (PathPattern): the pathspec.
    """
    stem = stem_of(pattern.path)
    if pattern.icase:
        stem = stem_of(stem[: pattern.exact])
    fixed = (
        len(stem) if pattern.literal else _literal_length(stem, pattern.exact)
    )
    return stem if fixed == len(stem) else stem[:fixed].rpartition(SLASH)[0]


def covers(directory: str, patterns: Iterable[PathPattern]) -> bool:
    """Whether a pathspec names everything a directory may hold.

    Args:
        directory (str): repository-relative directory, empty at the root.
        patterns (Iterable[PathPattern]): the pathspecs.
    """
    return any(
        _holds(directory, item) for item in patterns if not item.exclude
    )


def may_hold(path: str, patterns: Iterable[PathPattern]) -> bool:
    """Whether a walk goes to a path for some pathspecs: one names it, or
    may name something below it if it is a directory.

    Args:
        path (str): repository-relative path.
        patterns (Iterable[PathPattern]): the pathspecs.
    """
    return any(_reaches(path, item) for item in patterns if not item.exclude)


def left_whole(directory: str, patterns: Iterable[PathPattern]) -> bool:
    """Whether an exclusion leaves out all a directory may hold, which a
    walk then never reads.

    Args:
        directory (str): repository-relative directory.
        patterns (Iterable[PathPattern]): the pathspecs.
    """
    return any(_holds(directory, item) for item in patterns if item.exclude)


def may_skip(directory: str, patterns: Iterable[PathPattern]) -> bool:
    """Whether an exclusion may leave out a folder below a directory whole,
    so that a walk lists it a folder at a time. One that ends in a wildcard
    other than ``*``, as ``*.md`` does, is taken to name files.

    Args:
        directory (str): repository-relative directory.
        patterns (Iterable[PathPattern]): the pathspecs.
    """
    for item in patterns:
        if item.exclude and _reaches(directory, item):
            last = stem_of(item.path).rpartition(SLASH)[2]
            if item.literal or last.endswith("*") or not WILDCARD.match(last):
                return True
    return False


def _reaches(path: str, pattern: PathPattern) -> bool:
    """Whether a pathspec names a path, or may name something below it.

    Args:
        path (str): repository-relative path.
        pattern (PathPattern): the pathspec.
    """
    return matches(path, pattern, True) or _leads_to(path, pattern)


def _holds(directory: str, pattern: PathPattern) -> bool:
    """Whether a pathspec names everything a directory may hold: it spells
    the directory or one above it, or ends in a wildcard that goes through
    folders and matches from there.

    Args:
        directory (str): repository-relative directory, empty at the root.
        pattern (PathPattern): the pathspec.
    """
    name, spelled = _folded(directory, pattern)
    stem = stem_of(spelled)
    if name == stem or under(name, stem):
        return True
    return (
        not pattern.literal
        and len(spelled) > pattern.exact
        and spelled.endswith("/**" if pattern.glob else "*")
        and matches(f"{directory}/" if directory else "", pattern)
    )


def _leads_to(directory: str, pattern: PathPattern) -> bool:
    """Whether a wildcard pathspec may match below a directory, told one
    step at a time up to the first wildcard that goes through folders.

    Args:
        directory (str): repository-relative directory.
        pattern (PathPattern): the pathspec.
    """
    if pattern.literal:
        return False
    name, spelled = _folded(directory, pattern)
    wanted = _marked(spelled, pattern.exact).split(SLASH)
    steps = byte_view(name).split(SLASH)
    for step, want in zip(steps, wanted, strict=False):
        if "**" in want if pattern.glob else not ONE_STEP.fullmatch(want):
            return True
        if not fnmatch(step, want):
            return False
    return len(wanted) > len(steps)


def spelled_out(pattern: PathPattern) -> bool:
    """Whether a pathspec is one path as spelled, with nothing in it to
    match by: what ``add`` asks before it says a path is ignored.

    Args:
        pattern (PathPattern): the pathspec.
    """
    return pattern.literal or not (
        pattern.glob
        or pattern.icase
        or WILDCARD.match(pattern.path[pattern.exact :])
    )


def matched(paths: Iterable[str], pattern: PathPattern) -> set[str]:
    """Every path a single pathspec selects: itself and its whole subtree.

    Both, not one or the other. A pathspec matches a path that equals it
    and a path it is a leading directory of, and the two are not
    exclusive as soon as the candidates come from more than one tree:
    restoring ``slot`` where the index holds the file ``slot`` and the
    source holds ``slot/child`` has to select both, or the file is
    deleted and the directory never written. git 2.50.1 replaces one
    with the other in either direction.

    Args:
        paths (Iterable[str]): the candidate paths, repository-relative.
        pattern (PathPattern): the pathspec.
    """
    return {path for path in paths if matches(path, pattern)}


def unmet(
    patterns: Sequence[PathPattern], met: Collection[PathPattern]
) -> list[str]:
    """The pathspecs git says it does not know, as typed: the ones no path
    answered to, and with none answered to, the exclusions it never came
    to as well (git 2.50.1).

    Args:
        patterns (Sequence[PathPattern]): the pathspecs.
        met (Collection[PathPattern]): the ones a path answered to.
    """
    return [
        pattern.typed
        for pattern in patterns
        if not met or not (pattern.exclude or pattern in met)
    ]


def goes_into(path: str, pattern: PathPattern) -> bool:
    """Whether a pathspec names a path by a directory above it.

    Args:
        path (str): repository-relative path, surrogate-escaped.
        pattern (PathPattern): the pathspec.
    """
    name, spelled = _folded(path, pattern)
    stem = stem_of(spelled)
    return name != stem and under(name, stem)


def matches(path: str, pattern: PathPattern, directory: bool = False) -> bool:
    """Whether one pathspec names a path, itself an exclusion or not; see
    ``pathspec_selects``.

    Args:
        path (str): repository-relative path, surrogate-escaped.
        pattern (PathPattern): the pathspec.
        directory (bool): whether the path is a tree left undescended.
    """
    name, spelled = _folded(path, pattern)
    stem = stem_of(spelled)
    if under(name, stem) or name == spelled:
        return True
    if directory and (name == stem or under(stem, name)):
        return True
    if pattern.literal:
        return False
    if pattern.glob:
        return _glob_matches(name, spelled, pattern.exact)
    return fnmatch(byte_view(name), _marked(spelled, pattern.exact))


def stem_of(path: str) -> str:
    """A path without its trailing slash, but for one that is only a slash:
    what a rooted path after the top magic leaves, which names nothing.

    Args:
        path (str): the path.
    """
    return path[:-1] if len(path) > 1 and path.endswith(SLASH) else path


def _folded(path: str, pattern: PathPattern) -> tuple[str, str]:
    """A path and a pathspec's own, as they are to be compared: ``icase``
    lowers ASCII letters past the folder the line runs in.

    Args:
        path (str): repository-relative path, surrogate-escaped.
        pattern (PathPattern): the pathspec.
    """
    if not pattern.icase:
        return path, pattern.path
    at = pattern.exact

    def lowered(text: str) -> str:
        rest = re.sub(r"[A-Z]+", lambda found: found[0].lower(), text[at:])
        return text[:at] + rest

    return lowered(path), lowered(pattern.path)


def _literal_length(pattern: str, exact: int) -> int:
    """How much of a pattern's start stands for itself.

    Args:
        pattern (str): the pattern.
        exact (int): how much of it is the folder the line runs in.
    """
    return next(
        (at for at, c in enumerate(pattern) if at >= exact and c in "*?[\\"),
        len(pattern),
    )


def _marked(pattern: str, exact: int = 0) -> str:
    """A pattern as the matcher reads one, byte for byte, with its own mark
    for each character that stands for itself: one a backslash quotes, or
    one in the name of the folder the line runs in.

    Args:
        pattern (str): the pattern.
        exact (int): how much of it is that folder.
    """
    typed = byte_view(pattern[exact:])
    return mark_globs(byte_view(pattern[:exact])) + ESCAPED.sub(
        lambda found: mark_globs(found[1]), typed
    )


def _glob_matches(path: str, pattern: str, exact: int) -> bool:
    """Whether a ``:(glob)`` pattern matches a whole path.

    git drops the literal start of both first, so ``**`` right after it
    stands at a start too. A ``**`` that is a whole step goes through any
    number of folders, none among them unless it ends the pattern, and
    any other wildcard stays inside one step (git 2.50.1, on 1,500
    generated patterns).

    Args:
        path (str): repository-relative path, surrogate-escaped.
        pattern (str): the pattern.
        exact (int): how much of it is the folder the line runs in.
    """
    fixed = _literal_length(pattern, exact)
    if path[:fixed] != pattern[:fixed]:
        return False
    wanted = _marked(pattern[fixed:]).split(SLASH)
    steps = byte_view(path[fixed:]).split(SLASH)
    # The steps of the path each part of the pattern may start at.
    starts = {0}
    for index, part in enumerate(wanted):
        if STARS.fullmatch(part):
            last = index == len(wanted) - 1
            first = min(starts) + last
            starts = set(range(first, len(steps) + 1))
        else:
            starts = {
                at + 1
                for at in starts
                if at < len(steps) and fnmatch(steps[at], part)
            }
        if not starts:
            return False
    return len(steps) in starts


def visible_path(location: RepoLocation, relative: str) -> bool:
    """Whether a repository entry belongs to the session's visible tree.

    For what git does to the index, never what it prints: a verb that
    stages, removes or resets acts only on the entries the session sees,
    and a hidden tracked file (absent from a worktree scan) is not
    taken for a deletion. What git prints it hands over as rows, which
    the command boundary filters.

    Args:
        location (RepoLocation): repository and the session's files.
        relative (str): Git's repository-relative entry name.
    """
    return location.vfs is None or reader_of(location.vfs).visible(
        location.worktree.join(relative)
    )


def decoded(paths: Iterable[bytes]) -> set[str]:
    """Repository-relative paths as text.

    Args:
        paths (Iterable[bytes]): index, conflict or tree keys.
    """
    return {decode_text(path) for path in paths}


def visible_entries(
    location: RepoLocation, entries: Mapping[bytes, T]
) -> dict[bytes, T]:
    """A session view of Git entries; the persistent mapping stays intact.

    Args:
        location (RepoLocation): repository and the invocation's namespace.
        entries (Mapping[bytes, T]): index or tree entries keyed by Git names.
    """
    return {
        path: entry
        for path, entry in entries.items()
        if visible_path(location, decode_text(path))
    }
