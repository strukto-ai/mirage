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

from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass
from enum import Enum
from typing import Literal, Protocol

from mirage.commands.builtin.rg_glob import IgnoreSources
from mirage.commands.builtin.utils.constants import GREP_STDIN_LABEL
from mirage.core.generic.types import RowActionKind
from mirage.types import FileStat, PathSpec


@dataclass(frozen=True, slots=True)
class ExecAction:
    """One ``-exec``, ``-execdir``, ``-ok`` or ``-okdir`` action: the
    command words and how it is run.

    Args:
        argv (tuple[str, ...]): the words between ``-exec`` and its
            terminator, ``{}`` still in place.
        batch (bool): ``{} +`` (one run over every match) rather than
            ``;`` (one run per match).
        in_dir (bool): ``-execdir``: the command runs in the match's
            directory and ``{}`` is ``./`` and the match's name.
        ask (bool): ``-ok`` and ``-okdir``: find asks on stderr before
            each run and runs it only on an answer starting ``y`` or
            ``Y``, with no standard input of its own.
    """

    argv: tuple[str, ...]
    batch: bool = False
    in_dir: bool = False
    ask: bool = False


@dataclass(frozen=True, slots=True)
class RowAction:
    """One of find's row actions, in the position it was written.

    Args:
        kind (RowActionKind): ``-print``, ``-print0``, ``-ls`` or
            ``-delete``.
        file (str | None): ``-fprint`` and ``-fprint0``'s file as typed,
            None for a row printed to the output.
    """

    kind: RowActionKind
    file: str | None = None


@dataclass(frozen=True, slots=True)
class PrintfLiteral:
    """A run of ``-printf`` output that is the same for every row.

    Args:
        text (str): the text, escapes already expanded.
    """

    text: str


@dataclass(frozen=True, slots=True)
class PrintfDirective:
    """A ``%`` directive a row renders: ``%p``, ``%s``, ``%y`` and so on.

    Args:
        code (str): the letter after the ``%``.
    """

    code: str


@dataclass(frozen=True, slots=True)
class PrintfTime:
    """A ``%T`` directive: the row's modification time in one field.

    Args:
        letter (str): the letter after ``%T``.
    """

    letter: str


PrintfPart = PrintfLiteral | PrintfDirective | PrintfTime


@dataclass(frozen=True, slots=True)
class PrintfAction:
    """One ``-printf`` action: each row it reaches, rendered through a
    format compiled once by mirage-rs.

    Args:
        format (str): the format as typed, escapes and directives
            unexpanded.
        parts (tuple[PrintfPart, ...]): the format as literal runs and
            directives.
        needs_stat (bool): a directive reads the row's stat.
        file (str | None): ``-fprintf``'s file as typed, None for a row
            printed to the output.
    """

    format: str
    parts: tuple[PrintfPart, ...] = ()
    needs_stat: bool = False
    file: str | None = None


FindAction = ExecAction | RowAction | PrintfAction


class RegexSyntax(Enum):
    """The regex dialect a search pattern is written in.

    One translator per dialect turns it into host source: ``BASIC`` and
    ``EXTENDED`` are glibc's (grep's default and -E) and ``PERL`` is
    PCRE2's (grep -P, rg -P). The value is also the spelling a
    pushed-down search carries.
    """

    BASIC = "basic"
    EXTENDED = "extended"
    PERL = "perl"


@dataclass(frozen=True, slots=True)
class SearchTerms:
    """What grep or rg asks a mount's search, read off the line once.

    Args:
        texts (tuple[str, ...]): plain texts, one held by every match.
        whole_word (bool): each is needed only as a whole word.
        ignore_case (bool): the match folds case.
        line_output (bool): the output shows matching lines and nothing
            positional, so a file's matching lines can stand in for it.
        reads_binary (bool): the walk searches binary files as text (-a,
            rg's --text, --binary or -z), so no search stands in for it.
    """

    texts: tuple[str, ...]
    whole_word: bool
    ignore_case: bool
    line_output: bool
    reads_binary: bool


@dataclass(frozen=True, slots=True)
class FileGlob:
    """One --include/--exclude rule: a basename glob and its verdict.

    Args:
        glob (str): the basename pattern, fnmatch wildcards.
        admit (bool): True for --include, False for --exclude.
    """

    glob: str
    admit: bool


@dataclass(frozen=True, slots=True)
class WalkFilters:
    """GNU's file-selection flags, threaded as one value.

    ``file_globs`` holds the --include/--exclude rules in command-line
    order (the order decides ties, see ``file_admitted``), and
    ``exclude_dir`` prunes directories from the -r walk. The empty value
    admits everything, which is what every caller without the flags
    passes.
    """

    file_globs: tuple[FileGlob, ...] = ()
    exclude_dir: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class GrepFlags:
    """Parsed grep flags (TS GrepFlags parity); the complete set grep honors."""

    ignore_case: bool
    invert: bool
    line_numbers: bool
    byte_offsets: bool
    count_only: bool
    files_only: bool
    files_without_match: bool
    whole_word: bool
    line_regexp: bool
    fixed_string: bool
    syntax: RegexSyntax
    only_matching: bool
    quiet: bool
    no_messages: bool
    recursive: bool
    with_filename: bool
    no_filename: bool
    max_count: int | None
    after_context: int | None
    before_context: int | None
    binary_mode: str
    filters: WalkFilters
    skip_directories: bool = False
    skip_devices: bool = False
    null_data: bool = False
    null: bool = False
    initial_tab: bool = False
    group_separator: bytes | None = b"--"
    label: str = GREP_STDIN_LABEL
    dereference: bool = False


class FolderListing(Protocol):
    """The folders below an operand, listed from a search index's pages."""

    def children(self, folder: str) -> AsyncGenerator[str, None]:
        """A folder's entries, as the pages reach them.

        Args:
            folder (str): the folder's virtual path.
        """
        ...

    async def names_up_to(self, folder: str, last: str) -> list[str]:
        """The names in a folder up to a last one that the page at hand
        knows, before its first entry.

        Args:
            folder (str): the folder's virtual path.
            last (str): the last name wanted.
        """
        ...


@dataclass(frozen=True, slots=True)
class FolderRefused:
    """A folder operand whose mount refused the search or whose index failed:
    it is reported and the search goes on.

    Args:
        message (str): what the mount or its index said.
    """

    message: str


@dataclass(frozen=True, slots=True)
class FolderOverLimit:
    """A folder operand only an index may search, by its mount's walk limit,
    and none did."""


@dataclass(frozen=True, slots=True)
class FolderWalk:
    """A folder operand to walk.

    Args:
        listing (FolderListing | None): how a search index's pages list it,
            None to list with ``readdir``.
    """

    listing: FolderListing | None


# What a walk does with a folder operand.
type FolderSearch = FolderRefused | FolderOverLimit | FolderWalk

# Takes a walk into a folder operand, leaves the one before and answers what to
# do there.
type EnterFolder = Callable[[str], Awaitable[FolderSearch]]


@dataclass(frozen=True, slots=True)
class NextReads:
    """What a walk may do with the files it has yet to read.

    Args:
        open (Callable[[], bool]): whether the command still wants files read
            ahead.
        name (Callable[[PathSpec, FileStat | None], bool]): name a file the
            walk reads next. False when it is not read ahead: the search has
            its bytes, or its answer.
        reached (Callable[[], None]): the command is at the next of the files
            named, and past the one before.
        room (Callable[[], bool]): whether the walk may go on: not past a
            file that a limit may stop it at.
    """

    open: Callable[[], bool]
    name: Callable[[PathSpec, FileStat | None], bool]
    reached: Callable[[], None]
    room: Callable[[], bool]


TypeChange = tuple[Literal["clear", "add"], str]
TypeSelection = tuple[str, bool]


@dataclass(frozen=True, slots=True)
class RgFlags:
    """Normalized rg options, mirrored by TypeScript's RgFlags.

    parse_flags resolves mutually overriding options in command-line order.
    max_depth counts children at depth 1. null terminates filenames;
    null_data selects NUL-delimited records. type_changes preserves add/clear
    order; type_selections pairs each type name with an exclusion bit.
    threads is -j, None when the line left ripgrep to pick. text is -a,
    which turns binary detection off; binary is -a, --binary or -uuu,
    which also searches the files a walk would skip as binary. encoding is
    -E: auto, none, or the WHATWG name of the encoding a label named.
    regex_size_limit and dfa_size_limit are ripgrep's compile limits in
    bytes, None for its own. ignore_sources is which ignore files the walk
    reads, after --no-ignore and its kin. no_ignore_messages silences what
    the ignore files say about themselves. mmap is --mmap or --no-mmap,
    None when the line left ripgrep to pick.
    """

    ignore_case: bool
    smart_case: bool
    invert: bool
    whole_word: bool
    line_regexp: bool
    fixed_string: bool
    line_numbers: bool
    column: bool
    vimgrep: bool
    byte_offsets: bool
    only_matching: bool
    replace: str | None
    trim: bool
    max_columns: int | None
    max_columns_preview: bool
    null: bool
    path_separator: str | None
    quiet: bool
    count_only: bool
    count_matches: bool
    include_zero: bool
    files_only: bool
    files_without_match: bool
    list_files: bool
    type_list: bool
    with_filename: bool
    no_filename: bool
    heading: bool
    passthru: bool
    max_count: int | None
    stop_on_nonmatch: bool
    context_after: int
    context_before: int
    context_separator: str | None
    field_match_separator: str
    field_context_separator: str
    globs: tuple[str, ...]
    iglobs: tuple[str, ...]
    glob_case_insensitive: bool
    type_changes: tuple[TypeChange, ...]
    type_selections: tuple[TypeSelection, ...]
    hidden: bool
    ignore_sources: IgnoreSources
    max_depth: int | None
    max_filesize: int | None
    follow: bool
    one_file_system: bool
    binary: bool
    sort: str | None
    sort_reverse: bool
    no_messages: bool
    null_data: bool = False
    no_ignore_messages: bool = False
    crlf: bool = False
    multiline: bool = False
    multiline_dotall: bool = False
    stats: bool = False
    json: bool = False
    search_zip: bool = False
    pre: str | None = None
    pre_globs: tuple[str, ...] = ()
    engine: str = "default"
    threads: int | None = None
    text: bool = False
    unicode: bool = True
    encoding: str = "auto"
    regex_size_limit: int | None = None
    dfa_size_limit: int | None = None
    mmap: bool | None = None


@dataclass(slots=True)
class Tally:
    """What one haystack's search selected, beside what it printed.

    Args:
        selected (bool): a line was selected.
        binary (bool): a binary-file notice stood in for the lines.
        skipped (bool): a walked binary file was left, which no count or
            listing names but --files-without-match's status counts.
        matches (int): the matches in the selected lines, counted for
            --stats and --json.
        matched_lines (int): the selected lines, counted for them.
        searched (int): the bytes read before the search stopped.
        nul (int | None): the first NUL's offset, a binary file's.
        error (str | None): what ended the search early, in ripgrep's
            words: a -P search that gave up at the backtracking limit.
    """

    selected: bool = False
    binary: bool = False
    skipped: bool = False
    matches: int = 0
    matched_lines: int = 0
    searched: int = 0
    nul: int | None = None
    error: str | None = None
