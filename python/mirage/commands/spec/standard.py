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

from collections.abc import Mapping, Sequence
from itertools import takewhile

from mirage.commands.constants import ROOT_CWD
from mirage.commands.spec.builtins import is_builtin_grammar, registered_spec
from mirage.commands.spec.constants import (
    BZIP2_FAMILY,
    EXTRA_STANDARD,
    HELP_OPTION,
    STANDARD_AFTER_SCAN,
    STANDARD_BEFORE_SCAN,
    STANDARD_LAST_WINS,
    STANDARD_SPELLINGS,
    VERSION_OPTION,
)
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.help import render_help
from mirage.commands.spec.parser import (
    ParsedArgs,
    parse_command,
    parse_to_kwargs,
)
from mirage.commands.spec.synopsis import SYNOPSES
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.version import __version__


def version_line(name: str) -> bytes:
    """The ``--version`` answer of a command.

    Args:
        name (str): The command name as invoked.
    """
    return f"{name} (Mirage) {__version__}\n".encode()


def pcre2_line() -> bytes:
    """The ``--pcre2-version`` answer: mirage translates PCRE2 patterns
    and has no JIT."""
    return f"PCRE2 (Mirage) {__version__} is available (JIT is unavailable)\n".encode()


def help_page(name: str, spec: CommandSpec) -> bytes:
    """The ``--help`` page of a command.

    The page lists ``--help`` and ``--version`` as well. Only the
    builtin itself gets GNU's synopsis line; a mount command that
    borrows the name keeps the line its own spec renders.

    Args:
        name (str): The command name as invoked.
        spec (CommandSpec): The command's grammar, as declared or as
            registered.
    """
    synopsis = SYNOPSES.get(name) if is_builtin_grammar(name, spec) else None
    return render_help(
        name, registered_spec(name, spec), synopsis=synopsis
    ).encode()


def has_injected_help(spec: CommandSpec | None) -> bool:
    """Whether the registration answers ``--help`` for this spec.

    Args:
        spec (CommandSpec | None): The registered spec.
    """
    return spec is not None and any(o is HELP_OPTION for o in spec.arguments)


def has_injected_version(spec: CommandSpec | None) -> bool:
    """Whether the registration answers ``--version`` for this spec.

    Args:
        spec (CommandSpec | None): The registered spec.
    """
    return spec is not None and any(
        o is VERSION_OPTION for o in spec.arguments
    )


def _spelled(option: Argument) -> str:
    return next(
        (n for n in option.names if n.startswith("--")), option.names[0]
    )


def short_first_flag(
    spec: CommandSpec, argv: Sequence[str], spellings: Mapping[str, str]
) -> tuple[str, bool] | None:
    """Where a BZIP2_FAMILY program's flag scan stops: it reads every
    short cluster, letter by letter, and then every long option by its
    whole word, each pass in line order up to ``--``. A standard option
    stops it with the option it answers as and True; a flag it does not
    know, with the word it sits in and False. None when it reads the
    line through.

    Args:
        spec (CommandSpec): the registered spec.
        argv (Sequence[str]): the words after the command name.
        spellings (Mapping[str, str]): each other spelling's standard
            option.
    """
    declared = {n: _spelled(o) for o in spec.arguments for n in o.names}
    words = list(takewhile(lambda word: word != "--", argv))
    shorts = [w for w in words if w.startswith("-") and w[1:2] not in "-"]
    flags = [(w, f"-{letter}") for w in shorts for letter in w[1:]]
    flags += [(w, w) for w in words if w.startswith("--")]
    for word, flag in flags:
        if flag not in declared:
            return word, False
        option = declared[flag]
        option = spellings.get(option, option)
        if option in ("--help", "--version"):
            return option, True
    return None


def _parse(name: str, spec: CommandSpec, words: list[str]) -> ParsedArgs:
    return parse_command(spec, words, ROOT_CWD.virtual, name)


def _has_option_error(parsed: ParsedArgs) -> bool:
    return bool(
        parsed.option_error_kinds
        or parsed.old_option_needs_value is not None
        or parsed.old_option_refusal is not None
    )


def _answer(name: str, spec: CommandSpec, option: str) -> bytes:
    if option == "--help":
        return help_page(name, spec)
    return pcre2_line() if option == "--pcre2-version" else version_line(name)


def _loop_answer(
    name: str,
    spec: CommandSpec,
    whole: ParsedArgs,
    offered: list[str],
    shorts: dict[str, str],
) -> str | None:
    """The standard option a STANDARD_AFTER_SCAN program answers once its
    loop is done: the last one read, or the version over the help page.

    Args:
        name (str): The command name as invoked.
        spec (CommandSpec): The registered spec.
        whole (ParsedArgs): The whole line, parsed.
        offered (list[str]): The standard spellings the spec answers.
        shorts (dict[str, str]): Each short spelling's long one.
    """
    keys = {option.lstrip("-").replace("-", "_"): option for option in offered}
    fl = FlagView(parse_to_kwargs(whole), spec=spec)
    typed = [
        shorts.get(keys[key], keys[key])
        for key, value in fl.occurrences(*keys)
        if value is True
    ]
    if not typed:
        return None
    if name in STANDARD_LAST_WINS:
        return typed[-1]
    return "--version" if "--version" in typed else typed[0]


def _letters(spec: CommandSpec, option: str) -> set[str]:
    """The letters a cluster may spell *option* with.

    Args:
        spec (CommandSpec): The registered spec.
        option (str): the option, by the name its spec gives it.
    """
    return {
        n[1]
        for o in spec.arguments
        if _spelled(o) == option
        for n in o.names
        if len(n) == 2 and n[0] == "-" and n != "--"
    }


def _spells(word: str, letters: set[str]) -> bool:
    return (
        word[:1] == "-" and word[1:2] != "-" and bool(letters & set(word[1:]))
    )


def _position(
    name: str, spec: CommandSpec, argv: list[str], option: str
) -> tuple[int, int] | None:
    """Where the parser first reads *option*: the word's index, and how
    much of a cluster it had read, 0 for a word it takes whole (part of
    ``--version`` is another option). A cluster holding one of its letters
    is read letter by letter, as getopt reads it, so of two letters in
    one cluster the earlier one comes first (``xz -hV`` prints the help
    page, ``xz -Vh`` the version) and a bad letter after it comes too
    late (``xz -hx`` prints the help page).

    Parsing growing prefixes of the line, instead of looking for the
    spelling, leaves ``--``, a remainder operand and an option's value
    to the parser: ``sort -o --version --version`` writes to a file
    named ``--version`` and answers the second one.

    Args:
        name (str): The command name as invoked.
        spec (CommandSpec): The registered spec.
        argv (list[str]): The words after the command name.
        option (str): ``--help``, ``--version`` or a short spelling of
            one.
    """
    letters = _letters(spec, option)
    for index, word in enumerate(argv):
        if _spells(word, letters):
            for read in range(2, len(word) + 1):
                words = [*argv[:index], word[:read]]
                if option in _parse(name, spec, words).typed_dests:
                    return index, read
        elif option in _parse(name, spec, argv[: index + 1]).typed_dests:
            return index, 0
    return None


def standard_request(
    name: str, spec: CommandSpec | None, argv: list[str]
) -> bytes | None:
    """The ``--help`` page or version line that *argv* asks for.

    The executor asks before routing, since neither answer belongs to
    a backend: ``rm --version /ro/x`` must not meet the read-only
    refusal, and ``mv --help /ram/a /disk/b`` must not move the file.
    The rules are GNU's getopt loop (coreutils 9.7):

    - the standard option the parser reaches first answers, so
      ``cat --help --version`` prints the help page;
    - an option error ahead of it wins, so ``cat --bogus --version``
      is a usage error, while ``cat --version --bogus`` prints the
      version;
    - a word counts only if the parser reads it as the option, so
      ``grep -e --version`` searches for ``--version``.

    Builtins in STANDARD_BEFORE_SCAN answer ahead of every option, and
    those in STANDARD_AFTER_SCAN only when the whole line parses, with
    the option ``_loop_answer`` picks. ripgrep's --pcre2-version is one
    of its standard options (EXTRA_STANDARD). A BZIP2_FAMILY program
    answers where its own scan stops (``short_first_flag``).

    Args:
        name (str): The command name as invoked.
        spec (CommandSpec | None): The command's registered spec.
        argv (list[str]): The words after the command name.

    Returns:
        bytes | None: The answer, or None to run the command as usual.
    """
    if spec is None:
        return None
    offered = []
    if has_injected_help(spec):
        offered.append("--help")
    if has_injected_version(spec):
        offered.append("--version")
    builtin = is_builtin_grammar(name, spec)
    shorts = STANDARD_SPELLINGS.get(name, {}) if builtin else {}
    offered.extend(short for short, long in shorts.items() if long in offered)
    if builtin:
        offered.extend(EXTRA_STANDARD.get(name, ()))
    if not offered:
        return None
    if builtin and name in BZIP2_FAMILY:
        stop = short_first_flag(spec, argv, shorts)
        if stop is None or not stop[1] or stop[0] not in offered:
            return None
        return _answer(name, spec, stop[0])
    whole = _parse(name, spec, argv)
    if builtin and name in STANDARD_AFTER_SCAN:
        if _has_option_error(whole):
            return None
        answer = _loop_answer(name, spec, whole, offered, shorts)
        return None if answer is None else _answer(name, spec, answer)
    reached: list[tuple[tuple[int, int], str]] = []
    clusters = [word for word in argv if word[:1] == "-" and word[1:2] != "-"]
    for option in offered:
        if option not in whole.typed_dests:
            letters = _letters(spec, option) if clusters else set()
            if not any(_spells(word, letters) for word in clusters):
                continue
        position = _position(name, spec, argv, option)
        if position is not None:
            reached.append((position, option))
    if not reached:
        return None
    (index, read), option = min(reached, key=lambda pair: pair[0])
    ahead = (
        [*argv[:index], argv[index][: read - 1]] if read > 2 else argv[:index]
    )
    if not (builtin and name in STANDARD_BEFORE_SCAN) and _has_option_error(
        _parse(name, spec, ahead)
    ):
        return None
    return _answer(name, spec, shorts.get(option, option))


__all__ = [
    "has_injected_help",
    "has_injected_version",
    "help_page",
    "pcre2_line",
    "short_first_flag",
    "standard_request",
    "version_line",
]
