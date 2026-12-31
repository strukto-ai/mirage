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

from codecs import BOM_UTF8
from collections.abc import Sequence

from mirage.commands.cli.builtin.git.constants import GITIGNORE, INFO_EXCLUDE
from mirage.commands.cli.builtin.git.io import read_optional
from mirage.commands.cli.builtin.git.types import (
    IgnoreFile,
    IgnoreRule,
    RepoLocation,
)
from mirage.commands.cli.builtin.git.wildmatch import SLASH, Wildmatch
from mirage.shell.bytes import decode_text
from mirage.types import PathSpec
from mirage.workspace.files import Files


def _relative(prefix: str, path: str) -> str:
    """Spell a repository-relative path relative to a filter's directory.

    A ``.gitignore`` names paths from its own directory down, so the same
    path is a different string to each filter on the stack.

    Args:
        prefix (str): the filter's directory, repository-relative, empty
            at the root.
        path (str): repository-relative path being tested.
    """
    return path[len(prefix) + 1 :] if prefix else path


def _without_blanks(line: str) -> str:
    """A line without the spaces that end it, but for one a backslash keeps.

    Args:
        line (str): the line.
    """
    kept = line.rstrip(" ")
    quoted = (len(kept) - len(kept.rstrip("\\"))) % 2
    return line[: len(kept) + quoted]


def parse_rules(data: bytes) -> tuple[IgnoreRule, ...]:
    """Parse one ignore file into rules, in file order, past a byte order
    mark, blank lines and comments.

    Args:
        data (bytes): the file's contents.
    """
    rules: list[IgnoreRule] = []
    text = decode_text(data.removeprefix(BOM_UTF8))
    for number, raw in enumerate(text.split("\n"), start=1):
        line = _without_blanks(raw.removesuffix("\r"))
        if not line or line.startswith("#"):
            continue
        negated = line.startswith("!")
        pattern = line[1:] if negated else line
        dir_only = pattern.endswith(SLASH)
        pattern = pattern.removesuffix(SLASH)
        anchored = SLASH in pattern
        rules.append(
            IgnoreRule(
                number,
                line,
                Wildmatch(pattern.removeprefix(SLASH)),
                negated,
                dir_only,
                anchored,
            )
        )
    return tuple(rules)


def _deciding(
    rules: Sequence[IgnoreRule], prefix: str, path: str, is_dir: bool
) -> IgnoreRule | None:
    """The last rule of one file that matches an entry, None for none.

    The entry's own path decides, not the directories above it: git stops
    at the first one a rule covers, so ``u/*`` says nothing of ``u``
    itself (git 2.50.1).

    Args:
        rules (Sequence[IgnoreRule]): the file's rules, in file order.
        prefix (str): the file's directory, repository-relative.
        path (str): repository-relative path.
        is_dir (bool): whether the path names a directory, which decides
            whether a ``build/`` pattern can match it.
    """
    own = _relative(prefix, path)
    name = own.rpartition(SLASH)[2]
    return next(
        (
            rule
            for rule in reversed(rules)
            if (is_dir or not rule.dir_only)
            and rule.pattern.matches(own if rule.anchored else name)
        ),
        None,
    )


def last_match(
    files: Sequence[IgnoreFile], path: str, is_dir: bool
) -> tuple[IgnoreFile, IgnoreRule] | None:
    """The rule that decides a path: the deepest file's last matching line.

    Args:
        files (Sequence[IgnoreFile]): the files governing the path's
            directory, innermost last.
        path (str): repository-relative path.
        is_dir (bool): whether the path names a directory.
    """
    for found in reversed(files):
        rule = _deciding(found.rules, found.prefix, path, is_dir)
        if rule is not None:
            return found, rule
    return None


class IgnoreStack:
    """The ``.gitignore`` files governing one directory, innermost last.

    Immutable, and pushed rather than mutated, so a walk hands each
    subdirectory its own stack and cannot forget to pop one on the way
    back up.

    Precedence runs the opposite way to the list: a deeper file wins
    over a shallower one, so the search runs from the end. Within one
    file the last matching pattern wins, which is how a ``!`` line
    un-ignores something the lines above it caught.

    Args:
        filters (list[tuple[str, Sequence[IgnoreRule]]]): each directory
            prefix and the rules of the file it holds.
        commanded (Sequence[IgnoreRule]): the rules the command line gives.
    """

    def __init__(
        self,
        filters: list[tuple[str, Sequence[IgnoreRule]]],
        commanded: Sequence[IgnoreRule] = (),
    ) -> None:
        self._filters = filters
        self._commanded = commanded

    def push(self, prefix: str, patterns: bytes) -> "IgnoreStack":
        """A new stack with one more ``.gitignore`` on top.

        Args:
            prefix (str): the directory the file was found in,
                repository-relative.
            patterns (bytes): the file's contents.
        """
        return IgnoreStack(
            [*self._filters, (prefix, parse_rules(patterns))], self._commanded
        )

    def commanded(self, patterns: bytes) -> "IgnoreStack":
        """A new stack whose command-line rules outrank every file's.

        Args:
            patterns (bytes): the rules, one per line.
        """
        return IgnoreStack(self._filters, parse_rules(patterns))

    def is_ignored(self, path: str, is_dir: bool = False) -> bool:
        """Whether an ignore rule covers one entry, whose directories the
        caller has already asked about on the way down.

        Args:
            path (str): repository-relative path.
            is_dir (bool): whether the path names a directory.
        """
        for prefix, rules in reversed([*self._filters, ("", self._commanded)]):
            rule = _deciding(rules, prefix, path, is_dir)
            if rule is not None:
                return not rule.negated
        return False


async def load_ignores(
    vfs: Files, commondir: PathSpec, worktree: PathSpec
) -> IgnoreStack:
    """The root of the ignore stack: the repository's own two files.

    ``.git/info/exclude`` sits below the root ``.gitignore`` because it
    is the repository's private list and a tracked ``.gitignore`` should
    be able to override it.

    ``core.excludesFile``, the per-user global list, is deliberately not
    read. It names a path on whichever machine git ran on, and a mount
    has no way to reach that machine's home directory; honoring it would
    mean reading the operator's own file and applying it to somebody
    else's repository.

    Args:
        vfs (Files): the session's files.
        commondir (PathSpec): absolute virtual path of the shared git
            directory, whose ``info`` a linked worktree reads too.
        worktree (PathSpec): absolute virtual path of the working tree root.
    """
    stack = IgnoreStack([])
    private = await read_optional(vfs, commondir.join(INFO_EXCLUDE))
    if private is not None:
        stack = stack.push("", private)
    root = await read_optional(vfs, worktree.join(GITIGNORE))
    if root is not None:
        stack = stack.push("", root)
    return stack


async def load_ignore_files(
    vfs: Files, location: RepoLocation
) -> list[IgnoreFile]:
    """The repository's two rule files, as ``check-ignore`` reports them.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
    """
    files: list[IgnoreFile] = []
    exclude = location.commondir.join(INFO_EXCLUDE)
    private = await read_optional(vfs, exclude)
    if private is not None:
        top = f"{location.worktree.virtual.rstrip('/')}/"
        source = exclude.virtual.removeprefix(top)
        files.append(IgnoreFile("", source, parse_rules(private)))
    root = await read_optional(vfs, location.worktree.join(GITIGNORE))
    if root is not None:
        files.append(IgnoreFile("", GITIGNORE, parse_rules(root)))
    return files
