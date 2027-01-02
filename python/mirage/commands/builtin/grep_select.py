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

import fnmatch
from collections.abc import Callable

from mirage.commands.builtin.types import FileGlob, WalkFilters
from mirage.commands.spec.flag_view import FlagView
from mirage.utils.filetype import name_matches
from mirage.view.types import MountView


def parse_file_globs(fl: FlagView) -> tuple[FileGlob, ...]:
    """The --include/--exclude rules a line typed, in line order, an
    --exclude-from's globs (read by the executor) where it stood.

    Args:
        fl (FlagView): spec-bound view of the parsed flag bag.
    """
    return tuple(
        FileGlob(glob=glob, admit=name == "include")
        for name, glob in fl.texts("include", "exclude", "exclude_from")
    )


def _tested_names(path: str, typed: bool) -> list[str]:
    """What a name glob is matched against: an entry's base name, and for an
    operand its name as typed and each part of that after a slash, so
    ``--exclude-dir sub`` passes over ``d/sub`` and ``./sub`` but not
    ``sub/`` (grep 3.11). The operand a bare ``grep -r`` implies has none.

    Args:
        path (str): the entry's path, or the operand as typed.
        typed (bool): whether the line names it.
    """
    if not typed:
        return [path.rstrip("/").rsplit("/", 1)[-1]]
    parts = [
        path[at:]
        for at in range(1, len(path))
        if path[at - 1] == "/" and path[at] != "/"
    ]
    return [path, *parts] if path else []


def _named_by(names: list[str], glob: str) -> bool:
    return any(fnmatch.fnmatchcase(name, glob) for name in names)


def file_admitted(
    path: str, filters: WalkFilters, typed: bool = False
) -> bool:
    """GNU's --include/--exclude gate for one candidate file.

    Globs match with fnmatch wildcards, case sensitively, what
    ``_tested_names`` gives. The rules resolve in command-line order: the
    last matching rule decides, and a file matching none is admitted only
    when the first rule is an exclude (both pinned against GNU 3.11, where
    ``--include='*.txt' --exclude='*.txt'`` skips a .txt file and the
    reversed order searches it). An operand --include passes over is silently
    no match, not an error.

    Args:
        path (str): candidate file path, any path space.
        filters (WalkFilters): the parsed selection flags.
        typed (bool): whether the path is an operand, as typed.
    """
    rules = filters.file_globs
    if not rules:
        return True
    names = _tested_names(path, typed)
    verdict = not rules[0].admit
    for rule in rules:
        if _named_by(names, rule.glob):
            verdict = rule.admit
    return verdict


def dir_admitted(path: str, filters: WalkFilters, typed: bool = False) -> bool:
    """Whether grep opens this directory, as --exclude-dir says: one its walk
    meets, or one the line names, walked or not.

    Args:
        path (str): candidate directory path, any path space.
        filters (WalkFilters): the parsed selection flags.
        typed (bool): whether the path is an operand, as typed.
    """
    if not filters.exclude_dir:
        return True
    names = _tested_names(path, typed)
    return not any(_named_by(names, glob) for glob in filters.exclude_dir)


def excluded_by(mounts: MountView | None) -> Callable[[str], bool] | None:
    """A walked file's test against its mount's ``exclude``: whether the
    patterns the mount names for the command running match the file's
    name. A root's patterns are looked up the first time a file under it
    is tested and kept for the command, as read-ahead keeps the walk
    limit it first finds for a folder, so a walk pays a lookup a mount
    rather than a file. None when the mounts carry no ``exclude``.

    Args:
        mounts (MountView | None): the command's mounts.
    """
    if mounts is None or mounts.exclude is None:
        return None
    lookup = mounts.exclude
    root_of = mounts.root_of
    known: dict[str, tuple[str, ...]] = {}

    def excluded(path: str) -> bool:
        root = root_of(path)
        globs = known.get(root)
        if globs is None:
            globs = known[root] = lookup(path)
        return bool(globs) and name_matches(path, globs)

    return excluded
