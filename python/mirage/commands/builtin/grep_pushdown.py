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

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol

from pydantic import TypeAdapter

from mirage.commands.builtin.rg_glob import IgnoreRules
from mirage.commands.builtin.types import (
    EnterFolder,
    FolderSearch,
    FolderWalk,
    GrepFlags,
    NextReads,
    RegexSyntax,
    RgFlags,
)
from mirage.rs.stream import OpenStream
from mirage.types import (
    PathSpec,
    ReaddirFn,
    ReadStreamFn,
    SearchMode,
    SearchSyntax,
    StatFn,
)

SearchLookup = Literal["none", "containing", "grouped"]


@dataclass(frozen=True, slots=True)
class SearchHints:
    texts: tuple[str, ...]
    whole_word: bool
    ignore_case: bool


@dataclass(frozen=True, slots=True)
class CompiledHints:
    """The texts to ask an index for: ``grouped`` for ``search_files``,
    ``containing`` for ``files_containing`` and ``lines_containing``. A grouped
    lookup with no texts of its own asks for ``containing``."""

    grouped: SearchHints | None
    containing: SearchHints | None
    outer_ignore_case: bool | None = None


@dataclass(frozen=True, slots=True)
class SearchOriginals:
    patterns: tuple[str, ...]
    syntax: SearchSyntax
    modes: tuple[SearchMode, ...]


def _originals(
    patterns: tuple[str, ...],
    syntax: SearchSyntax,
    modes: tuple[tuple[SearchMode, bool], ...],
) -> SearchOriginals:
    return SearchOriginals(
        patterns, syntax, tuple(sorted(mode for mode, on in modes if on))
    )


def grep_originals(
    patterns: tuple[str, ...] | None, f: GrepFlags, utf8: bool
) -> SearchOriginals | None:
    if patterns is None or f.syntax == RegexSyntax.PERL:
        return None
    syntax = (
        SearchSyntax.GREP_FIXED
        if f.fixed_string
        else SearchSyntax.GREP_EXTENDED
        if f.syntax == RegexSyntax.EXTENDED
        else SearchSyntax.GREP_BASIC
    )
    return _originals(
        patterns,
        syntax,
        (
            (SearchMode.BYTES, not utf8),
            (SearchMode.INSENSITIVE, f.ignore_case),
            (SearchMode.LINE, f.line_regexp),
            (SearchMode.WORD, f.whole_word and not f.line_regexp),
            (SearchMode.NUL_RECORDS, f.null_data),
            (SearchMode.TEXT, not f.null_data and f.binary_mode == "text"),
            (
                SearchMode.SKIP_BINARY,
                not f.null_data and f.binary_mode == "without-match",
            ),
        ),
    )


def rg_originals(
    patterns: tuple[str, ...] | None,
    f: RgFlags,
    outer_ignore_case: bool | None,
) -> SearchOriginals | None:
    if patterns is None or outer_ignore_case is None:
        return None
    syntax = (
        SearchSyntax.RIPGREP_FIXED if f.fixed_string else SearchSyntax.RIPGREP
    )
    return _originals(
        patterns,
        syntax,
        (
            (SearchMode.BYTES, not f.unicode),
            (SearchMode.INSENSITIVE, outer_ignore_case),
            (SearchMode.LINE, f.line_regexp),
            (SearchMode.WORD, f.whole_word),
            (SearchMode.MULTILINE, f.multiline),
            (SearchMode.DOTALL, f.multiline and f.multiline_dotall),
            (SearchMode.CRLF, f.crlf),
            (SearchMode.NUL_RECORDS, f.null_data),
            (SearchMode.TEXT, not f.null_data and f.text),
            (SearchMode.BINARY, not (f.null_data or f.text) and f.binary),
            (SearchMode.NO_BOM, f.encoding == "none"),
        ),
    )


def folder_name(folder: PathSpec) -> str:
    """How a message names a folder operand: as typed, or ``.`` where the
    line named none. A typed empty path, which names no file, stays empty.

    Args:
        folder (PathSpec): the operand.
    """
    unnamed = folder.raw_path == "" and folder.walk_error is None
    return "." if unnamed else folder.raw_path


async def list_folder(folder: str) -> FolderSearch:
    """Lists every operand with ``readdir``.

    Args:
        folder (str): the operand's virtual path.
    """
    return FolderWalk(None)


# What a walk also needs of the folder operands.
BesideSearch = Callable[[Sequence[PathSpec]], Awaitable[None]]


@dataclass(frozen=True, slots=True)
class SearchInputs:
    """What a grep or rg walk reads through once its search is bound.

    Args:
        read (ReadStreamFn): the file reader.
        readdir (ReaddirFn): the listing the walk takes.
        stat (StatFn): the stat the walk takes.
        settled (Callable[[str], FolderSearch | None]): what is known of a
            folder operand without entering it: refused, over the limit, or
            None where it is not settled yet or is to be walked.
        retained_read (Callable | None): a whole file held by the search,
            admitted again for a read outside the pattern matcher.
        unpruned (tuple[ReaddirFn, StatFn] | None): the listing and stat of
            every file, where ``readdir`` names only the files a search
            index found; None where it names them all.
        enter (EnterFolder): takes the walk into a folder operand.
        next (NextReads | None): where the walk names the files it reads
            next; None where they are not read together.
    """

    read: ReadStreamFn
    readdir: ReaddirFn
    stat: StatFn
    settled: Callable[[str], FolderSearch | None]
    retained_read: Callable[[PathSpec], Awaitable[bytes | None]] | None = None
    unpruned: tuple[ReaddirFn, StatFn] | None = None
    enter: EnterFolder = list_folder
    next: NextReads | None = None


class BindSearch(Protocol):
    """Binds one search of the operands (``search_inputs``). ``beside`` is
    called with the folder operands as their mounts are asked, for what the
    walk also needs of each, and waited for with the answers."""

    def __call__(
        self,
        f: GrepFlags | RgFlags,
        hints: CompiledHints | None,
        fixed_pattern: str | None,
        originals: SearchOriginals | None,
        stream: OpenStream | None,
        /,
        ignores: IgnoreRules | None = None,
        beside: BesideSearch | None = None,
    ) -> Awaitable[SearchInputs]: ...


@dataclass(frozen=True, slots=True)
class SearchBinding:
    """Select readers and lend the matcher while checking an ordered prefix."""

    lookup: SearchLookup
    inputs: BindSearch


HINTS = TypeAdapter(CompiledHints)


def compiled_hints(stream: OpenStream) -> CompiledHints:
    """Read the command's candidate hints before its first file begins."""
    return HINTS.validate_json(stream.metadata())


def search_terms(needles: tuple[bytes, ...] | None) -> tuple[str, ...] | None:
    """Keep a literal query from git grep or ast-grep only if every term fits."""
    if needles is None or any(len(n) < 3 for n in needles):
        return None
    return tuple(n.decode("ascii") for n in needles)
