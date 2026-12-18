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

from collections.abc import Callable
from dataclasses import dataclass, field
from enum import StrEnum
from itertools import product
from typing import TypeAlias


class SearchSyntax(StrEnum):
    RIPGREP = "ripgrep"  # rg regex
    RIPGREP_FIXED = "ripgrep-fixed"  # rg -F
    GREP_BASIC = "grep-basic"  # grep or grep -G
    GREP_EXTENDED = "grep-extended"  # grep -E
    GREP_FIXED = "grep-fixed"  # grep -F


class SearchMode(StrEnum):
    INSENSITIVE = (
        "insensitive"  # Ignore case after resolving -i and smart case.
    )
    WORD = "word"  # Match whole words.
    LINE = "line"  # Match a whole record.
    MULTILINE = "multiline"  # Allow matches across records.
    DOTALL = "dotall"  # Let dot match newlines in multiline mode.
    BYTES = "bytes"  # Use byte-oriented matching rules.
    CRLF = "crlf"  # Recognize CRLF record boundaries.
    NUL_RECORDS = "nul-records"  # Separate records with NUL.
    TEXT = "text"  # Search binary input as text.
    BINARY = "binary"  # Apply rg's explicit --binary policy.
    SKIP_BINARY = "skip-binary"  # Apply grep's binary-without-match policy.
    NO_BOM = "no-bom"  # Disable rg's automatic BOM handling.


@dataclass(frozen=True, slots=True)
class Substring:
    """The file must contain these exact UTF-8 bytes."""

    text: str


@dataclass(frozen=True, slots=True)
class FoldedSubstring:
    """Compare UTF-8 bytes after folding ASCII A–Z on both sides."""

    text: str


@dataclass(frozen=True, slots=True)
class AllOf:
    """Every part must occur in the same file, in any order."""

    parts: tuple["SubstringFilter", ...]


@dataclass(frozen=True, slots=True)
class AnyOf:
    """At least one part must occur in the file."""

    parts: tuple["SubstringFilter", ...]


Leaf: TypeAlias = Substring | FoldedSubstring
SubstringFilter: TypeAlias = Leaf | AllOf | AnyOf


@dataclass(frozen=True, slots=True)
class FileSearchQuery:
    """What to search for and which files are eligible.

    Every matching file satisfies ``prefilter``. None rules out nothing.
    Patterns are ordered alternatives. Syntax and modes describe their
    effective matching rules. All three are None when withheld. An empty
    modes tuple means the defaults for this syntax.

    Keep uncertain files, ignore files and repository markers. Mirage
    verifies candidates against the original pattern.

    Pass paths relative to the scope to both checks. False lets the mount
    skip the file or subtree. ``max_filesize`` limits regular files in bytes.
    """

    prefilter: SubstringFilter | None
    patterns: tuple[str, ...] | None = None
    syntax: SearchSyntax | None = None
    modes: tuple[SearchMode, ...] | None = None
    should_search_file: Callable[[str], bool] = field(
        default=lambda _key: True
    )
    should_enter_directory: Callable[[str], bool] = field(
        default=lambda _key: True
    )
    max_filesize: int | None = None

    def __post_init__(self) -> None:
        if not _valid_originals(self):
            raise ValueError("Supply patterns, syntax and modes together")

    def literal_groups(self) -> tuple[tuple[Leaf, ...], ...] | None:
        """Require all leaves in at least one group. None permits every file.

        Large products may omit factors to stay within 64 leaf occurrences.
        """
        node = self.prefilter
        if node is None:
            return None
        while _size(node)[1] > _MAX_LEAVES:
            weaker = _weaken(node)
            if weaker is node:
                return None
            node = weaker
        return _groups(node)


_MAX_LEAVES = 64


def _size(node: SubstringFilter) -> tuple[int, int]:
    """Count groups and leaf occurrences before expanding products."""
    if not isinstance(node, (AllOf, AnyOf)):
        return 1, 1
    groups, leaves = (1, 0) if isinstance(node, AllOf) else (0, 0)
    for part in node.parts:
        n, count = _size(part)
        if isinstance(node, AllOf):
            leaves = leaves * n + groups * count
            groups *= n
        else:
            groups += n
            leaves += count
        if leaves > _MAX_LEAVES:
            break
    return groups, leaves


def _weaken(node: SubstringFilter) -> SubstringFilter:
    """Drop the last factor of the first conjunction. Keep every alternative."""
    if isinstance(node, AllOf):
        return (
            node.parts[0] if len(node.parts) == 2 else AllOf(node.parts[:-1])
        )
    if isinstance(node, AnyOf):
        for i, part in enumerate(node.parts):
            weaker = _weaken(part)
            if weaker is not part:
                return AnyOf((*node.parts[:i], weaker, *node.parts[i + 1 :]))
    return node


def _groups(node: SubstringFilter) -> tuple[tuple[Leaf, ...], ...]:
    if isinstance(node, AnyOf):
        return tuple(group for part in node.parts for group in _groups(part))
    if isinstance(node, AllOf):
        return tuple(
            tuple(leaf for group in combination for leaf in group)
            for combination in product(*map(_groups, node.parts))
        )
    return ((node,),)


def _valid_originals(query: FileSearchQuery) -> bool:
    if query.patterns is query.syntax is query.modes is None:
        return True
    return (
        isinstance(query.patterns, tuple)
        and bool(query.patterns)
        and all(isinstance(pattern, str) for pattern in query.patterns)
        and isinstance(query.syntax, SearchSyntax)
        and isinstance(query.modes, tuple)
        and all(isinstance(mode, SearchMode) for mode in query.modes)
        and query.modes == tuple(sorted(set(query.modes)))
    )


def _file_search_query_arg(value: FileSearchQuery | None) -> FileSearchQuery:
    if not isinstance(value, FileSearchQuery):
        raise TypeError("search_files() needs a FileSearchQuery")
    return value
