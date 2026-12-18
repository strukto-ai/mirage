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

from dataclasses import dataclass
from enum import Enum

from mirage.core.generic.types import RowActionKind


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
