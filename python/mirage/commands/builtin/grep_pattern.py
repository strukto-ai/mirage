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
from collections.abc import AsyncIterator, Callable, Sequence

from mirage.commands.builtin.types import RegexSyntax
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.io.types import materialize
from mirage.rs.errors import RegexError
from mirage.rs.regex import LineRegex, LineSyntax
from mirage.shell.bytes import decode_text, encode_text, text_view
from mirage.types import PathSpec

_SURROGATE = re.compile(r"[\ud800-\udfff]")

NEVER_MATCH = r"(?!)"
# The matcher options, as GNU grep names them: each one picks the
# dialect, and two different ones on a line are refused.
MATCHERS = {"E": RegexSyntax.EXTENDED, "P": RegexSyntax.PERL}
# The options that name a matcher, and the one each names.
MATCHER_OPTIONS = {
    "basic_regexp": "G",
    "extended_regexp": "E",
    "fixed_strings": "F",
    "perl_regexp": "P",
}
CONFLICTING_MATCHERS = "conflicting matchers specified"


def pattern_arg(texts: Sequence[str], flags: FlagView) -> str | None:
    """Resolve the pattern-list argument from -e values or the positional.

    Args:
        texts (Sequence[str]): positional TEXT operands.
        flags (FlagView): typed view over raw flag kwargs.

    Returns:
        str | None: POSIX newline-joined pattern list (each -e value may
            itself be a newline-separated list), or None when neither -e nor
            a positional pattern was supplied.
    """
    patterns = pattern_arguments(texts, flags)
    return "\n".join(patterns) if patterns else None


def pattern_arguments(texts: Sequence[str], flags: FlagView) -> list[str]:
    """The -e values, or the positional where there are none, as typed.

    Args:
        texts (Sequence[str]): positional TEXT operands.
        flags (FlagView): typed view over raw flag kwargs.
    """
    return flags.as_list("regexp") or list(texts[:1])


def inline_patterns(
    texts: Sequence[str], flags: FlagView
) -> tuple[str, ...] | None:
    """Preserve inline argument boundaries before joining the pattern list."""
    # Program-file preparation keeps the key with an empty list after merging.
    if flags.typed_order("file"):
        return None
    patterns = pattern_arguments(texts, flags)
    # The public strings carry no representation for invalid UTF-8 bytes.
    if not patterns or any(_SURROGATE.search(text) for text in patterns):
        return None
    return tuple(patterns)


def pattern_lines(name: str, data: bytes) -> list[str]:
    """The patterns a -f file holds, one a line; an empty file holds none.
    rg takes a CRLF for a line's end, where grep keeps the CR.

    Args:
        name (str): grep, rg or zgrep.
        data (bytes): the file's content.
    """
    text = decode_text(data)
    if name == "rg":
        text = text.replace("\r\n", "\n")
    return text.removesuffix("\n").split("\n") if text else []


def typed_patterns(flags: FlagView, files: list[list[str]]) -> list[str]:
    """The -e values and the -f files' patterns, in the order typed.

    Args:
        flags (FlagView): typed view over raw flag kwargs.
        files (list[list[str]]): the patterns of each -f file.
    """
    return _as_typed(flags, [[p] for p in flags.as_list("regexp")], files)


def pattern_origins(
    flags: FlagView, files: list[tuple[PathSpec, int]]
) -> list[str]:
    """Where each pattern of grep's list is from, in the order typed:
    ``FILE:LINE`` for a line of a -f file, and nothing for one on the
    command line, where each line of an -e value is a pattern.

    Args:
        flags (FlagView): typed view over raw flag kwargs.
        files (list[tuple[PathSpec, int]]): each -f file, and how many
            patterns it holds.
    """
    return _as_typed(
        flags,
        [[""] * (p.count("\n") + 1) for p in flags.as_list("regexp")],
        [
            [f"{path.raw_path}:{line + 1}" for line in range(count)]
            for path, count in files
        ],
    )


def _as_typed(
    flags: FlagView, given: list[list[str]], read: list[list[str]]
) -> list[str]:
    """What the -e options and the -f files give, in the order typed.

    Args:
        flags (FlagView): typed view over raw flag kwargs.
        given (list[list[str]]): what each -e gives.
        read (list[list[str]]): what each -f gives.
    """
    parts = {"regexp": iter(given), "file": iter(read)}
    return [
        item
        for name, _ in flags.occurrences("regexp", "file")
        for item in next(parts[name], [])
    ]


async def pattern_list(
    name: str,
    texts: Sequence[str],
    flags: FlagView,
    stream: Callable[[PathSpec], AsyncIterator[bytes]],
    usage: str,
) -> list[str]:
    """Every pattern a line gives: each -e value and each line of a -f file,
    or the positional where there are neither. The list is empty where the
    -f files hold none.

    Args:
        name (str): grep, rg or zgrep.
        texts (Sequence[str]): positional TEXT operands.
        flags (FlagView): typed view over raw flag kwargs.
        stream (Callable[[PathSpec], AsyncIterator[bytes]]): reads a -f
            pattern file.
        usage (str): usage error message when no pattern was supplied.
    """
    files = [
        pattern_lines(name, await materialize(stream(file)))
        for file in flags.as_paths("file")
    ]
    if files:
        return typed_patterns(flags, files)
    patterns = pattern_arguments(texts, flags)
    # Program-file preparation keeps the option once it read the files.
    if not patterns and flags.raw("file") is None:
        raise UsageError(usage)
    return patterns


async def resolve_pattern(
    texts: Sequence[str],
    flags: FlagView,
    stream: Callable[[PathSpec], AsyncIterator[bytes]],
    usage: str,
) -> tuple[str, bool]:
    """``pattern_list`` as grep reads it: a newline in an argument separates
    patterns too.

    Args:
        texts (Sequence[str]): positional TEXT operands.
        flags (FlagView): typed view over raw flag kwargs.
        stream (Callable[[PathSpec], AsyncIterator[bytes]]): reads a -f
            pattern file.
        usage (str): usage error message when no pattern was supplied.

    Returns:
        tuple[str, bool]: (newline-separated pattern list, never_match) where
            never_match is True when -f supplied zero patterns, which match
            nothing (-F escaping must be skipped for the sentinel).
    """
    patterns = await pattern_list("grep", texts, flags, stream, usage)
    return ("\n".join(patterns), False) if patterns else (NEVER_MATCH, True)


def matcher_syntax(fl: FlagView, prog: str = "grep") -> RegexSyntax:
    """The dialect grep's matcher options pick, refusing a mixture.

    GNU grep 3.11 keeps one matcher: -G, -E, -F and -P each name one,
    repeating the same is harmless, and any two different ones are
    ``conflicting matchers specified`` (exit 2) in either order. -F is
    carried as ``fixed_string``, so it only takes part in the check.

    Args:
        fl (FlagView): the grep (or zgrep) flag view.
        prog (str): the name the refusal carries.

    Raises:
        UsageError: two different matchers were given.
    """
    chosen = {
        matcher
        for dest, matcher in MATCHER_OPTIONS.items()
        if fl.as_bool(dest)
    }
    if len(chosen) > 1:
        raise UsageError(f"{prog}: {CONFLICTING_MATCHERS}")
    for matcher in chosen:
        if matcher in MATCHERS:
            return MATCHERS[matcher]
    return RegexSyntax.BASIC


def pattern_warnings(matcher: LineRegex, prog: str = "grep") -> bytes:
    """GNU grep's compile-time warnings for a pattern list, as stderr.

    Only an extended expression has any: GNU warns about a repetition
    operator at the start of an expression (`grep: warning: * at start
    of expression`), once per occurrence, which is also how GNU reads
    `(?<=...)`.

    Args:
        matcher (LineRegex): the compiled pattern list.
        prog (str): the name the warning carries.
    """
    return encode_text(
        "".join(f"{prog}: warning: {w}\n" for w in matcher.warnings)
    )


def compile_pattern(
    pattern: str,
    ignore_case: bool = False,
    fixed_string: bool = False,
    whole_word: bool = False,
    syntax: RegexSyntax = RegexSyntax.EXTENDED,
    utf8: bool = False,
    line_regexp: bool = False,
    origins: Sequence[str] = (),
) -> LineRegex:
    """Compile a pattern list into one matcher.

    A refusal is GNU grep's wording, and exits 2 as grep does.

    Args:
        pattern (str): newline-separated pattern list.
        ignore_case (bool): True if -i flag is set.
        fixed_string (bool): True if -F flag is set.
        whole_word (bool): True if -w flag is set.
        syntax (RegexSyntax): the dialect the patterns are written in.
        utf8 (bool): the lines are text under a UTF-8 locale.
        line_regexp (bool): -x, which overrides -w and spans the whole line.
        origins (Sequence[str]): from ``pattern_origins``.

    Raises:
        UsageError: a pattern GNU grep refuses.
    """
    # GNU grep 3.11: -x overrides -w in either order.
    whole_word = whole_word and not line_regexp
    kind: LineSyntax = (
        "fixed"
        if fixed_string
        else "perl"
        if syntax is RegexSyntax.PERL
        else "basic"
        if syntax is RegexSyntax.BASIC
        else "extended"
    )
    try:
        return LineRegex(
            pattern.split("\n"),
            kind,
            ignore_case,
            utf8,
            whole_word,
            line_regexp,
            origins=origins,
        )
    except RegexError as exc:
        raise UsageError(f"grep: {text_view(exc.message)}") from exc
