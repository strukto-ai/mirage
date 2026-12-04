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

from mirage.commands.spec.compile import CompiledSpec


@dataclass(frozen=True, slots=True)
class OldStyleArgv:
    """An argv whose leading option-letter cluster has been dashed out.

    Args:
        argv (list[str]): the rewritten words.
        origins (list[int]): for each rewritten word, the position it came
            from in the caller's argv; synthesized flags use the cluster's
            position.
        needs_value (str | None): the cluster letter whose argument ran
            off the end of the line, when one did.
        refusal (str | None): what the program says of a first word it
            reads as an obsolete count and cannot take, exit 1.
    """

    argv: list[str]
    origins: list[int]
    needs_value: str | None = None
    refusal: str | None = None


def expand_old_style(cs: CompiledSpec, argv: list[str]) -> OldStyleArgv:
    """Rewrite GNU tar's old option style into ordinary dashed flags.

    tar's first word, when it carries no leading dash, is a cluster of
    option letters whose arguments follow it as separate words in letter
    order: ``tar xzCf dir a.tgz`` is ``-x -z -C dir -f a.tgz``. Only the
    first word reads this way, which is GNU's own rule (``tar -v czf
    a.tgz f`` is a usage error), so a line that already starts with a
    dash is returned untouched.

    Per letter, not one ``-xzCf`` token, because the getopt cluster rules
    cannot express what a tar cluster can: it may hold several
    argument-taking letters (``tar cvfb a.tar 20 f``) and it may continue
    past one (``tar cfz a.tgz f`` gzips, where getopt would read ``z`` as
    f's value). An argument is taken verbatim, dash or not, the way GNU
    does: ``tar xzf -C ex`` looks for an archive literally named ``-C``.

    An undeclared letter becomes an undeclared flag token and is refused
    by the parser's own scan, so this function only reports the one error
    getopt cannot see: a value letter with nothing left to consume.
    Pair options are not expanded here; no tool spells old style and a
    two-token option at once.

    Args:
        cs (CompiledSpec): compiled tables naming the value-taking shorts.
        argv (list[str]): the caller's words, without the command name.
    """
    if not argv or argv[0].startswith("-"):
        return OldStyleArgv(list(argv), list(range(len(argv))))
    cluster = argv[0]
    out: list[str] = []
    origins: list[int] = []
    nxt = 1
    for ch in cluster:
        out.append(f"-{ch}")
        origins.append(0)
        if f"-{ch}" not in cs.value_spellings:
            continue
        if nxt >= len(argv):
            return OldStyleArgv(out, origins, ch)
        out.append(argv[nxt])
        origins.append(nxt)
        nxt += 1
    for idx in range(nxt, len(argv)):
        out.append(argv[idx])
        origins.append(idx)
    return OldStyleArgv(out, origins)


_COUNT_MAX = (1 << 64) - 1
_DEFAULT_COUNT = 10
# What tail counts in after an obsolete count, and how many of it.
_TAIL_UNITS = {"b": 512, "c": 1, "l": 1}
# The letters after head's obsolete count: bytes and how many each stands
# for, lines, and the options a letter turns on.
_HEAD_BYTES = {"b": 512, "k": 1024, "m": 1024 * 1024, "c": 1}
_HEAD_OPTIONS = {"q": "-q", "v": "-v", "z": "-z"}


def _leading_digits(word: str) -> str:
    """The ASCII digits a word opens with.

    Args:
        word (str): the word.
    """
    return word[: len(word) - len(word.lstrip("0123456789"))]


def _count_of(digits: str) -> int:
    """The number a run of digits spells, or one past ``_COUNT_MAX`` for
    one too large to hold, read without converting a run longer than any
    count, which Python refuses past 4300 digits.

    Args:
        digits (str): ASCII digits, leading zeros allowed.
    """
    significant = digits.lstrip("0")
    if len(significant) > len(str(_COUNT_MAX)):
        return _COUNT_MAX + 1
    return int(significant or "0")


def _tail_count(argv: list[str]) -> list[str] | str | None:
    """The options tail's obsolete first word stands for, its refusal of
    one, or None for a line that is not in the obsolete form.

    The form is one option and at most one file, ``[+-][NUM][bcl][f]``:
    a count from the end, or from the start under ``+``, in 512-byte
    blocks, bytes or lines, then ``f`` to follow. ``--`` may stand before
    the file. Measured on coreutils 9.7: ``tail +2 f`` and ``tail -2 --
    f`` read it, ``tail +2 f g`` and ``tail +2 -q f`` name a file ``+2``.

    Args:
        argv (list[str]): the words after the command name, one at least.
    """
    word, rest = argv[0], argv[1:]
    alone = not rest or (
        len(rest) == 1 and not (rest[0].startswith("-") and len(rest[0]) > 1)
    )
    if not alone and not (len(rest) <= 2 and rest[0] == "--"):
        return None
    if word[:1] not in ("+", "-") or word in ("-", "-c"):
        return None
    body = word[1:]
    digits = _leading_digits(body)
    unit = body[len(digits) : len(digits) + 1]
    unit = unit if unit in _TAIL_UNITS else ""
    follow = body[len(digits) + len(unit) :]
    if follow not in ("", "f"):
        return None
    count = _count_of(digits) if digits else _DEFAULT_COUNT
    if count > _COUNT_MAX:
        return f"tail: invalid number: '{word}': Numerical result out of range"
    count *= _TAIL_UNITS.get(unit, 1)
    if count > _COUNT_MAX:
        return f"tail: invalid number: '{word}'"
    sign = "+" if word[0] == "+" else ""
    option = "-c" if unit in ("b", "c") else "-n"
    return [option, f"{sign}{count}"] + (["-f"] if follow else [])


def _head_count(word: str) -> list[str] | str | None:
    """The options head's obsolete first word stands for, its refusal of
    one, or None for a word that is not a dash and a digit.

    ``-NUM`` and then letters, each read in turn: ``b``, ``k`` and ``m``
    count bytes in blocks of 512, 1024 and 1048576, ``c`` single bytes,
    ``l`` lines, and ``q``, ``v`` and ``z`` are the options. A count too
    large to hold is every line or byte there is.

    Args:
        word (str): the first word after the command name.
    """
    if word[:1] != "-" or not _leading_digits(word[1:2]):
        return None
    body = word[1:]
    digits = _leading_digits(body)
    option, scale = "-n", 1
    options: list[str] = []
    for letter in body[len(digits) :]:
        if letter in _HEAD_BYTES:
            option, scale = "-c", _HEAD_BYTES[letter]
        elif letter == "l":
            option, scale = "-n", 1
        elif letter in _HEAD_OPTIONS:
            options.append(_HEAD_OPTIONS[letter])
        else:
            return (
                f"head: invalid trailing option -- {letter}\n"
                "Try 'head --help' for more information."
            )
    return [option, str(min(_count_of(digits) * scale, _COUNT_MAX))] + options


def expand_obsolete_count(cmd_name: str, argv: list[str]) -> OldStyleArgv:
    """Rewrite the obsolete count head and tail take as their first word
    into the options it stands for: ``head -2`` is ``-n 2``, ``tail +2``
    is ``-n +2`` and ``tail -3c`` is ``-c 3``.

    Only the first word reads this way. A digit option anywhere else is
    left for the scan, which refuses it in the program's own words. A
    first word the program refuses is left out of the scan, so it is
    never read as a file to open.

    Args:
        cmd_name (str): ``head`` or ``tail``.
        argv (list[str]): the caller's words, without the command name.
    """
    same = OldStyleArgv(list(argv), list(range(len(argv))))
    if not argv:
        return same
    words = _tail_count(argv) if cmd_name == "tail" else _head_count(argv[0])
    if words is None:
        return same
    if isinstance(words, str):
        return OldStyleArgv(argv[1:], list(range(1, len(argv))), refusal=words)
    return OldStyleArgv(
        words + argv[1:], [0] * len(words) + list(range(1, len(argv)))
    )


__all__ = ["OldStyleArgv", "expand_obsolete_count", "expand_old_style"]
