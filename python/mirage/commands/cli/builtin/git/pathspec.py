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

import posixpath
from collections.abc import Iterable, Mapping, Sequence
from typing import TypeVar

from mirage.commands.cli.builtin.git.constants import WILDCARD
from mirage.commands.cli.builtin.git.errors import (
    EmptyPathspecError,
    OutsideRepositoryError,
    UnsupportedPathspecError,
)
from mirage.commands.cli.builtin.git.types import RepoLocation
from mirage.shell.bytes import byte_view, decode_text
from mirage.utils.fnmatch import fnmatch
from mirage.workspace.files import reader_of

T = TypeVar("T")

MAGIC = ":"
TOP = ":/"
EXCLUDE = ("!", "^")
SLASH = "/"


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
        return posixpath.normpath(operand)
    return posixpath.normpath(posixpath.join(start, operand))


def top_path(operand: str) -> str | None:
    """The root-relative path a top-magic operand names, None for any
    other operand.

    git's short magic ``:/`` reads the rest from the work tree root; a
    ``:`` ends the magic and keeps what follows as typed. ``:/!`` and
    ``:/^`` add exclusion, which this build lacks. Pinned against git
    2.51.2.

    Args:
        operand (str): the operand as the user spelled it.
    """
    if not operand.startswith(TOP):
        return None
    rest = operand[len(TOP) :].lstrip(SLASH)
    if rest.startswith(EXCLUDE):
        return None
    return rest.removeprefix(MAGIC)


def wildcard(text: str) -> bool:
    """Whether an operand is a pattern, which git takes as a path without
    looking for it in the working tree.

    Args:
        text (str): the operand.
    """
    return WILDCARD.match(text) is not None


def path_base(location: RepoLocation) -> str:
    """The folder a path on the line is read from: the one it runs in, or
    the top of the repository outside the work tree (git 2.50.1).

    Args:
        location (RepoLocation): the discovered repository.
    """
    return location.worktree.join(location.prefix or "").virtual


def repo_relative(
    location: RepoLocation, start: str, operand: str, magic: bool = True
) -> str:
    """A path operand as a repository-relative path.

    Empty string for the working tree root itself, which is what
    ``git add .`` from the top resolves to and means "everything".
    Git uses the work tree as the base when invoked from outside it,
    as is possible with --git-dir and --work-tree. A pathspec's top
    magic (``:/``) names a path from the root; ``mv`` reads its operands
    as plain paths, so it turns magic off. A path after the magic's
    ``:`` that still starts with ``/`` is refused as outside the tree,
    where git matches nothing, so no caller reads it.

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operand (str): the operand as the user spelled it.
        magic (bool): whether a ``:/`` prefix is top magic.
    """
    root = location.worktree.virtual.rstrip("/") or "/"
    prefix = root if root.endswith("/") else f"{root}/"
    top = top_path(operand) if magic else None
    if top is not None and top.startswith(SLASH):
        raise OutsideRepositoryError(operand, root)
    if top is not None:
        absolute = absolute_operand(root, top or ".")
    else:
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


def matched(paths: set[str], target: str) -> set[str]:
    """Every path a single operand selects: itself and its whole subtree.

    Both, not one or the other. A pathspec matches a path that equals it
    and a path it is a leading directory of, and the two are not
    exclusive as soon as the candidates come from more than one tree:
    restoring ``slot`` where the index holds the file ``slot`` and the
    source holds ``slot/child`` has to select both, or the file is
    deleted and the directory never written. git 2.50.1 replaces one
    with the other in either direction.

    Args:
        paths (set[str]): the candidate paths, repository-relative.
        target (str): the operand, repository-relative.
    """
    return {path for path in paths if path == target or under(path, target)}


def pathspec_patterns(
    location: RepoLocation, start: str, operands: Sequence[str]
) -> tuple[str, ...]:
    """Pathspec operands as the repository-relative patterns they name.

    A trailing slash survives, because ``docs/`` names only what lies
    under a directory where ``docs`` also names a file of that name. An
    empty operand is git's own refusal, and magic other than ``:/``
    (``:(top)``, ``:!``) is refused as unsupported rather than matched
    as a path.

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operands (Sequence[str]): the pathspecs as typed.
    """
    patterns = []
    for operand in operands:
        if not operand:
            raise EmptyPathspecError()
        if operand.startswith(MAGIC) and top_path(operand) is None:
            raise UnsupportedPathspecError(operand)
        pattern = repo_relative(location, start, operand)
        if pattern and operand.endswith(SLASH):
            pattern += SLASH
        patterns.append(pattern)
    return tuple(patterns)


def pathspec_selects(
    path: str, patterns: Sequence[str], directory: bool = False
) -> bool:
    """Whether a repository-relative path is one a pathspec names.

    git's default pathspec: a path it spells, a directory the path lies
    under (``docs`` and ``docs/`` both name ``docs/a.md``, only ``docs``
    names a file ``docs``), or a wildcard pattern matching the whole
    path. A wildcard crosses ``/``, so ``*.c`` finds ``sub/x.c``, and
    matches bytes, so ``??.txt`` is what names ``é.txt`` (pinned
    against git 2.54). A tree a diff does not descend into is also named
    by a pathspec inside it, which is how ``diff-tree A -- dir/x``
    prints ``dir``.

    Args:
        path (str): repository-relative path, surrogate-escaped.
        patterns (Sequence[str]): patterns from ``pathspec_patterns``.
        directory (bool): whether the path is a tree left undescended.
    """
    return any(_selects(path, pattern, directory) for pattern in patterns)


def named_whole(directory: str, patterns: Sequence[str]) -> bool:
    """Whether a pathspec names a directory as a whole.

    Args:
        directory (str): repository-relative directory, no trailing slash.
        patterns (Sequence[str]): patterns from ``pathspec_patterns``.
    """
    return pathspec_selects(directory, patterns) or pathspec_selects(
        f"{directory}/", patterns
    )


def narrowed_untracked(
    names: Iterable[str], files: Iterable[str], patterns: Sequence[str]
) -> list[str]:
    """The untracked names a pathspec keeps, a directory collapsing only
    where the pathspec names it whole.

    Args:
        names (Iterable[str]): the names a walk listed, a collapsed
            directory ending in ``/``.
        files (Iterable[str]): every untracked file under the collapsed
            directories the pathspec does not name whole.
        patterns (Sequence[str]): patterns from ``pathspec_patterns``.
    """
    every = list(files)
    kept: set[str] = set()
    for name in names:
        if not name.endswith("/"):
            if pathspec_selects(name, patterns):
                kept.add(name)
            continue
        directory = name[:-1]
        if named_whole(directory, patterns):
            kept.add(name)
            continue
        for path in every:
            if path.startswith(name) and pathspec_selects(path, patterns):
                kept.add(_deepest_named(directory, path, patterns))
    return sorted(kept)


def _deepest_named(directory: str, path: str, patterns: Sequence[str]) -> str:
    """The first directory below ``directory`` a pathspec names whole on
    the way to a file, else the file.

    Args:
        directory (str): the collapsed directory, itself not named whole.
        path (str): the untracked file under it.
        patterns (Sequence[str]): patterns from ``pathspec_patterns``.
    """
    at = directory
    for piece in path[len(directory) + 1 :].split("/")[:-1]:
        at = f"{at}/{piece}"
        if named_whole(at, patterns):
            return f"{at}/"
    return path


def pattern_roots(
    patterns: Iterable[str], literal: bool = False
) -> tuple[str, ...] | None:
    """Where a walk has to go to see every path some patterns name.

    Each pattern's leading literal part: the path it spells, or the
    directory above its first wildcard. None when one of them names the
    whole tree (``.``, ``*.c``), or when there are none.

    Args:
        patterns (Iterable[str]): repository-relative patterns or paths.
        literal (bool): the operands are paths, as ``git add`` and
            ``git rm`` take them, so a wildcard is part of a name.
    """
    roots = []
    for pattern in patterns:
        stem = pattern.removesuffix(SLASH)
        wild = [
            stem.find(mark) for mark in "*?[\\" if not literal and mark in stem
        ]
        if wild:
            stem = stem[: min(wild)].rpartition(SLASH)[0]
        if not stem:
            return None
        roots.append(stem)
    return tuple(roots) or None


def _selects(path: str, pattern: str, directory: bool) -> bool:
    """Whether one pattern names a path; see ``pathspec_selects``.

    Args:
        path (str): repository-relative path, surrogate-escaped.
        pattern (str): one repository-relative pattern.
        directory (bool): whether the path is a tree left undescended.
    """
    stem = pattern.removesuffix(SLASH)
    if under(path, stem) or path == pattern:
        return True
    if directory and (path == stem or under(stem, path)):
        return True
    return fnmatch(byte_view(path), byte_view(pattern))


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
