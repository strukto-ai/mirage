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

from collections.abc import Iterable, Sequence

from mirage.commands.spec import constants
from mirage.commands.spec.checks import (
    Refusals,
    check_value,
    word_choice_dests,
)
from mirage.commands.spec.compile import (
    CompiledSpec,
    expand_git_long,
    expand_long,
    expand_table_long,
)
from mirage.commands.spec.flag_view import FlagBag
from mirage.commands.spec.oldstyle import OldStyleArgv
from mirage.commands.spec.types import (
    Attached,
    CommandSpec,
    NegativeNumberArgument,
    ParsedFlagValue,
    UsageStyle,
    ValueType,
)
from mirage.utils.path import resolve_path


class Scan:
    """One reading of a line's words against its grammar, in the order typed.

    This is getopt_long's reading, but for what the program that reads the
    line does its own way: ``program`` names the builtin whose measured
    tables in ``constants`` hold. Both a table and the builtin's name are
    facts about one real program, so a mount's own command registered under
    a builtin's name has neither.

    The flag bag, the operands and every refusal stay on the scan, for the
    parser to settle what the line left out.

    Args:
        spec (CommandSpec): the grammar.
        cs (CompiledSpec): its compiled tables.
        argv (list[str]): the words as the caller holds them.
        old (OldStyleArgv | None): the words the scan reads in their place,
            where the program takes an old option style.
        cwd (str): the directory a relative path resolves against.
        program (str): the builtin whose own grammar this is, else empty.
        passes_through (bool): whether another parser reads the line next,
            so a dashed word this grammar does not declare is its to refuse.
        abbreviations (Sequence[str] | None): the long options of that
            parser, which an abbreviated one is resolved against.
    """

    def __init__(
        self,
        spec: CommandSpec,
        cs: CompiledSpec,
        argv: list[str],
        old: OldStyleArgv | None,
        cwd: str,
        program: str,
        passes_through: bool,
        abbreviations: Sequence[str] | None,
    ) -> None:
        self.spec = spec
        self.cs = cs
        self.argv = argv
        self.cwd = cwd
        self.program = program
        self.passes_through = passes_through
        self.abbreviations = abbreviations
        self.clap = spec.usage_style is UsageStyle.CLAP
        # The words read, and the position in argv each one came from: tar's
        # old cluster is one word per letter here, every one of them at the
        # cluster's own position.
        self.words = old.argv if old is not None else argv
        self.origins = (
            old.origins if old is not None else list(range(len(argv)))
        )
        # Whether a dashed word nothing declares is an operand rather than
        # refused, and whether the program has no long-option parser at all,
        # so never expands an abbreviation. A line handed on puts such a word
        # in the node's textual rest slot when it has one (git's `log -p`,
        # and a script root whose whole line is forwarded) and refuses it
        # here when it has none (`pager --frobnicate`). The rest kind can
        # answer that for a CLI's node and could not for a GNU command: a
        # node's textual rest is the pass-through slot, while basename's is a
        # list of names, and eleven GNU specs share basename's shape.
        self.no_long_options = (
            cs.rest_kind is not None
            and cs.rest_kind != "path"
            and not cs.remainder
            if passes_through
            else program in constants.NO_LONG_OPTIONS
        )
        self.dashed_operands = self.no_long_options or (
            spec.allow_dashed_operands
            if passes_through
            else program in constants.SOLE_ARGUMENT_LONG_OPTIONS
        )
        # git's --all stands for the refs where it was typed among the
        # revisions, so the tape of a line handed on keeps the operands too.
        self.tapes_operands = (
            passes_through
            or program in constants.IN_ORDER_OPERANDS
            or program in constants.OWN_OPTION_LOOP
            or program in constants.TAPED_OPERANDS
            or (self.clap and cs.rest is None)
        )
        self.word_choice_dests = word_choice_dests(spec)

        self.flags: FlagBag[ParsedFlagValue] = FlagBag()
        self.refusals = Refusals(kinds=[], tape=self.flags.occurrences)
        self.invalid_options: list[str] = []
        self.ambiguous_options: list[tuple[str, tuple[str, ...]]] = []
        self.needs_value_options: list[str] = []
        # The operands, where each stood in argv, and the directory it
        # resolves against.
        self.raw_args: list[str] = []
        self.raw_indices: list[int] = []
        self.raw_bases: list[str] = []
        self.attached: list[Attached] = []
        # Per-position kinds aligned with argv (None = a word the scan never
        # reads, such as tar's empty old-style cluster). Positions, not value
        # sets, so the same word can be TEXT in one slot and PATH in another:
        #   grep  *.txt  *.txt                  -> [TEXT, PATH]
        #   find  /data  -name  *.txt           -> [PATH, TEXT, TEXT]
        #   tar   ""  f.txt                     -> [None, PATH]
        self.word_kinds: list[ValueType | None] = [None] * len(argv)
        # The positions the scan stood on: an option word or an operand.
        self.scanned = [False] * len(argv)
        # The directory the next path operand resolves against, and where it
        # was for each word already read. It only ever moves for a spec that
        # declares operand_base, so every other command records None
        # throughout and the classifier keeps using the session cwd.
        self.base = cwd
        self.word_bases: list[str | None] = [None] * len(argv)

        self.at = 0
        self.stopped = False
        self.end_of_flags = False
        self.excluding = False
        # The letters of a cluster after one getopt refused, which a program
        # that reads past a refusal reads on as a cluster of their own in the
        # same word (`du -ydx` refuses y, then the depth x).
        self.unread: str | None = None

    def run(self) -> None:
        """Read the words to the end, or to where the program stops."""
        while self.at < len(self.words) and not self.stopped:
            word = self.words[self.at] if self.unread is None else self.unread
            self.unread = None
            slot = self.origins[self.at]
            # Keep option words literal: the shape heuristic would treat
            # `-o/data/out` as a relative path. Values and operands receive
            # their own kinds.
            self.word_kinds[slot] = "str"
            self.scanned[slot] = True
            self._read(word)

    def _read(self, word: str) -> None:
        """Read one word as what it is where it stands.

        Args:
            word (str): the word.
        """
        if word in self.spec.ignore_tokens:
            # Expression syntax, never an operand of the declared kind:
            # `find /d \( -name x \) ! -empty` would otherwise classify "(",
            # ")" and "!" as PATH operands, giving find three phantom start
            # points on top of the real one.
            self.at += 1
            return
        if self.end_of_flags or self._is_member(word):
            self._take_operand(word)
            return
        if self.program == "unzip" and self.raw_args and word == "-x":
            self.excluding = True
        if word in constants.SPELLED_WORDS.get(self.program, ()):
            self.flags.occurrences.append((constants.SPELLED, word))
        if word == "--":
            self.end_of_flags = True
            self.at += 1
        elif self._refuses_dashed_value(word):
            return
        elif word.startswith("--"):
            self._read_long(word)
        elif (
            word.startswith("-")
            and len(word) > 1
            and (
                self.program not in constants.LETTER_OPTIONS
                or constants.DASH_LETTER.match(word)
            )
        ):
            self._read_short(word)
        else:
            self._take_operand(word)
            # argparse's REMAINDER: the first operand ends option parsing,
            # so a script's own flags reach the script instead of being read
            # as the interpreter's.
            if self.cs.remainder:
                self.end_of_flags = True

    def _is_member(self, word: str) -> bool:
        """Whether unzip takes a word for a member pattern: after the
        archive, Info-ZIP reads only the first ``-x`` and ``-d[DIR]`` as
        options.

        Args:
            word (str): the word.
        """
        return (
            self.program == "unzip"
            and bool(self.raw_args)
            and (self.excluding or word != "-x")
            and ("-d" in self.flags or not word.startswith("-d"))
        )

    def _refuses_dashed_value(self, word: str) -> bool:
        """Whether clap takes no value for an option from the dashed word
        after it. An option it knows ends the line there; one it does not
        know is what it names, so the scan goes on to it.

        Args:
            word (str): the word before the dashed one.
        """
        cs = self.cs
        if not self.clap or self.at + 1 >= len(self.words):
            return False
        following = self.words[self.at + 1]
        if (
            not following.startswith("-")
            or following == "-"
            or not (
                word in cs.long_value_spellings or word in cs.value_spellings
            )
            or _accepts_negative_number(cs, word, following)
        ):
            return False
        option = (
            following.partition("=")[0]
            if following.startswith("--")
            else following[:2]
        )
        if option not in cs.dest and option not in ("--", "-h"):
            self.at += 1
            return True
        self.needs_value_options.append(word)
        self.refusals.refuse("needs_value")
        self.stopped = True
        return True

    def _read_long(self, word: str) -> None:
        """Read a word that starts with two dashes.

        Args:
            word (str): the word.
        """
        cs = self.cs
        if (
            self.program in constants.SOLE_ARGUMENT_LONG_OPTIONS
            and len(self.argv) != 1
        ):
            # gnulib's parse_long_options reads argv[1] only when it is the
            # whole line, so outside that one-argument window the program has
            # no long options to recognize and the word is an operand whether
            # or not it is declared: `expr --help x` is a syntax error on
            # `x`, not a help request.
            self._take_operand(word)
            return
        cut = (
            -1
            if self.program in constants.WHOLE_WORD_LONG_OPTIONS
            else word.find("=")
        )
        typed = word if cut == -1 else word[:cut]
        value = None if cut == -1 else word[cut + 1 :]
        spelling = self._spelled_out(word, typed)
        if spelling is None:
            self.at += 1
            return
        arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
        if spelling in cs.variadic_spellings:
            self._read_variadic(spelling, value)
        elif value is not None:
            self._read_long_value(word, spelling, value, arity)
        elif spelling in cs.long_bool_spellings:
            self._read_flag(spelling)
        elif arity is not None or spelling in cs.long_value_spellings:
            if self.at + (arity or 1) >= len(self.words):
                self._refuse("needs_value", spelling, spelling)
                self.at += 1
            elif arity is None:
                self._take_next(spelling)
            else:
                self._take_values(spelling, arity)
        elif self.dashed_operands:
            self._take_operand(word)
        else:
            self._refuse("invalid", word, word)
            self.at += 1

    def _read_long_value(
        self, word: str, spelling: str, value: str, arity: int | None
    ) -> None:
        """Read a long option typed with its value, ``--name=value``.

        Args:
            word (str): the word as typed.
            spelling (str): the option it names.
            value (str): what follows the ``=``.
            arity (int | None): how many values the option takes, None for
                the usual one or none.
        """
        cs = self.cs
        boolean = spelling in cs.long_bool_spellings
        if arity == 1:
            self._take_values(spelling, arity, value)
            return
        if arity is None and (
            spelling in cs.long_value_spellings
            or spelling in cs.long_optional_spellings
        ):
            self._take_attached(spelling, value)
            return
        if (
            arity is None
            and self.dashed_operands
            and not (self.passes_through and boolean)
        ):
            # A CLI's pass-through slot takes a word its node does not know;
            # a flag it declares, handed a value, is still that flag misused
            # (clap's "unexpected value").
            self._take_operand(word)
            return
        if arity is None and boolean:
            # getopt_long knows the option, so it refuses the VALUE and names
            # the option without it, which is a different message from the
            # unrecognized one (`grep --byte-offset=2` is "option
            # '--byte-offset' doesn't allow an argument", not "unrecognized
            # option '--byte-offset=2'"). Reported as the canonical spelling
            # plus the typed value, because GNU names the canonical one even
            # for an abbreviation -- `grep --byte=2` answers for
            # --byte-offset -- and because the programs that word this as an
            # unknown option quote the value along with it.
            self._refuse("unexpected_value", word, f"{spelling}={value}")
        else:
            # An option of several values has no `=` form (jq refuses
            # `--arg=name` as an unknown option).
            self._refuse("invalid", word, word)
        self.at += 1

    def _spelled_out(self, word: str, typed: str) -> str | None:
        """The option a long word names; the word itself where it names
        none, and None for an abbreviation of several, refused.

        getopt_long: an exact spelling always wins; otherwise an unambiguous
        prefix expands to its declared spelling (grep --rec) and an ambiguous
        one is refused with every possibility. A program with no long-option
        parser keeps exact-only matching: its unknown dash tokens are
        operands, not typos. expr inside its one-argument window is a real
        getopt_long call, so ``expr --h`` does resolve to --help.

        Args:
            word (str): the word as typed, which glibc names, ``=value``
                and all (``ls: option '--re=x' is ambiguous``).
            typed (str): its option part.
        """
        cs = self.cs
        if typed in cs.dest:
            return typed
        table = constants.LONG_OPTION_TABLES.get(self.program)
        found: tuple[str, ...]
        if self.abbreviations is not None:
            resolved = expand_git_long(self.abbreviations, typed)
            if not isinstance(resolved, tuple):
                return (
                    resolved
                    if resolved is not None and resolved in cs.dest
                    else typed
                )
            found = resolved
        elif table is not None:
            # The program's own table decides, since a prefix of an option
            # mirage never declared is still ambiguous.
            found = expand_table_long(table, typed)
            if len(found) == 1:
                group = next((g for g in table if g[0] == found[0]), ())
                return next((name for name in group if name in cs.dest), typed)
        elif not self.no_long_options and self.spec.allow_abbrev:
            synonyms = {
                spelling: same
                for (name, spelling), same in constants.LONG_SYNONYMS.items()
                if name == self.program
            }
            found = expand_long(cs, typed, synonyms)
            if len(found) == 1:
                return found[0]
        else:
            return typed
        if not found:
            return typed
        self.ambiguous_options.append((word, found))
        self.refusals.refuse("ambiguous")
        return None

    def _read_variadic(self, spelling: str, value: str | None) -> None:
        """Read an option that takes every word up to the next option.

        Args:
            spelling (str): the option.
            value (str | None): the value typed onto it, if one was.
        """
        words = self.words
        stop = self.at + 1
        if value is None and stop < len(words) and words[stop] != "--":
            stop += 1
        while (
            stop < len(words)
            and not words[stop].startswith("--")
            and words[stop] not in self.cs.dest
        ):
            stop += 1
        taken = stop - self.at - 1 + (value is not None)
        if taken:
            self._take_values(spelling, taken, value)
        else:
            self._refuse("needs_value", spelling, spelling)
            self.at += 1

    def _read_short(self, word: str) -> None:
        """Read a word that starts with one dash.

        Args:
            word (str): the word.
        """
        cs = self.cs
        if self.program == "xxd" and word[1] in "hv":
            # xxd stops at the first help or version switch. In `-n -v`, -v
            # was already read as the value of -n.
            self._set_bool(word[:2])
            self.stopped = True
            return
        if (
            self.program in constants.NEGATIVE_NUMBER_OPERANDS
            and constants.NEGATIVE_NUMBER.match(word)
        ):
            self._take_operand(word)
            self.end_of_flags = True
            return
        if cs.numeric_dest is not None and constants.NUMERIC_SHORT.match(word):
            self.flags.occurrences.append((cs.numeric_dest, word[1:]))
            self.flags[cs.numeric_dest] = word[1:]
            self.at += 1
            return
        # A word the spec declares whole is that option, never a shorter one
        # with the rest attached as its value: pdftotext's -layout is not -l
        # given "ayout".
        whole = word in cs.bool_spellings or word in cs.value_spellings
        if self._read_short_value(word, whole):
            return
        if word in cs.bool_spellings:
            self._read_flag(word)
        else:
            self._read_cluster(word, whole)

    def _read_short_value(self, word: str, whole: bool) -> bool:
        """Read a short option that takes a value, and say whether the word
        is one with its value at hand.

        Args:
            word (str): the word.
            whole (bool): whether the grammar declares the whole word.
        """
        cs = self.cs
        if not whole:
            for spelling in cs.attach_spellings:
                if word.startswith(spelling) and len(word) > len(spelling):
                    self._take_attached(spelling, word[len(spelling) :])
                    return True
        for spelling in cs.value_spellings:
            if word != spelling and (whole or not word.startswith(spelling)):
                continue
            value = self._value_onto(word[len(spelling) :])
            arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
            if arity is not None:
                self._take_fixed(spelling, arity, value)
                return True
            if value is not None:
                self._take_attached(spelling, value)
                return True
            if self.at + 1 < len(self.words):
                self._take_next(spelling)
                return True
        return False

    def _read_cluster(self, word: str, whole: bool) -> None:
        """Read a word of several short options, or refuse the letter that
        is none.

        Args:
            word (str): the word.
            whole (bool): whether the grammar declares the whole word.
        """
        cs = self.cs
        digits = (
            _match_digit_cluster(word, cs)
            if self.program in constants.DIGIT_OPTIONS
            else None
        )
        if digits is not None and cs.numeric_dest is not None:
            bools, number, rest = digits
            self._set_bools(bools)
            self.flags.occurrences.append((cs.numeric_dest, number))
            self.flags.pop(cs.numeric_dest, None)
            self.flags[cs.numeric_dest] = number
            if rest is None:
                self.at += 1
                return
            word = rest
        letters = [f"-{letter}" for letter in word[1:]]
        if all(
            name in cs.bool_spellings
            and name not in cs.detached_optional_spellings
            for name in letters
        ):
            self._set_bools(letters)
            self.at += 1
            return
        # A missing value leaves the exact option intact (xxd -cols).
        mixed = None if whole else _match_mixed_cluster(word, cs)
        if mixed is not None and self._read_mixed_cluster(word, *mixed):
            return
        needy = (
            word
            if word in cs.value_spellings
            else mixed[1]
            if mixed is not None
            else None
        )
        # Git and unzip pass unknown words through, but a known switch at the
        # end of the line still requires its value.
        if needy is not None and (
            not self.dashed_operands
            or self.abbreviations is not None
            or self.program == "unzip"
        ):
            # getopt reads the cluster's letters in turn, so a program
            # checking its own options sees them first. GNU reports the flag
            # character.
            if mixed is not None:
                self._set_bools(mixed[0])
            self._refuse("needs_value", needy, needy[1:])
            self.at += 1
        elif self.dashed_operands or (
            not self.program
            and not self.clap
            and constants.NUMERIC_SHORT.match(word)
        ):
            self._take_operand(word)
        else:
            self._refuse_letter(word)

    def _read_mixed_cluster(
        self, word: str, bools: list[str], spelling: str, value: str | None
    ) -> bool:
        """Read a cluster that ends in an option with a value, and say
        whether the value was at hand.

        Args:
            word (str): the word.
            bools (list[str]): the flags before that option.
            spelling (str): the option.
            value (str | None): what follows it in the word.
        """
        cs = self.cs
        if (
            self.abbreviations is not None
            and spelling == "-n"
            and cs.numeric_dest == "--max-count"
        ):
            # Git's revision walker only reads -n at the start of a word.
            self._take_operand(word)
            return True
        arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
        follows = self.at + 1 < len(self.words)
        if (
            arity is None
            and value is None
            and spelling in cs.detached_optional_spellings
            and not (follows and _is_value(self.words[self.at + 1]))
        ):
            self._set_bools([*bools, spelling])
            self.at += 1
            return True
        if arity is None and value is None and not follows:
            return False
        self._set_bools(bools)
        value = self._value_onto(value or "")
        if arity is not None:
            self._take_fixed(spelling, arity, value)
        elif value is not None:
            self._take_attached(spelling, value)
        else:
            self._take_next(spelling)
        return True

    def _refuse_letter(self, word: str) -> None:
        """Refuse the first letter of a cluster that is no option, which is
        what GNU reports, not the word.

        Args:
            word (str): the cluster.
        """
        cs = self.cs
        at = next(
            (
                at
                for at, letter in enumerate(word[1:], 1)
                if f"-{letter}" not in cs.bool_spellings
                and f"-{letter}" not in cs.value_spellings
            ),
            1,
        )
        # The letters before it are read first, so jq's `-hx` is help and
        # sort's `-cCx` refuses `-cC`.
        self._set_bools(
            f"-{letter}"
            for letter in word[1:at]
            if f"-{letter}" in cs.bool_spellings
        )
        self._refuse("invalid", f"-{word[at]}", word[at])
        rest = (
            word[at + 1 :]
            if self.program in constants.READS_PAST_REFUSAL
            else ""
        )
        # A dash inside a cluster is a letter getopt refuses too, never the
        # start of a long option (`du -y-`).
        while rest.startswith("-"):
            self._refuse("invalid", "--", "-")
            rest = rest[1:]
        if rest:
            self.unread = f"-{rest}"
        else:
            self.at += 1

    def _read_flag(self, spelling: str) -> None:
        """Read a flag, or an option whose value may follow it as a word of
        its own.

        Args:
            spelling (str): the option.
        """
        if (
            spelling in self.cs.detached_optional_spellings
            and self.at + 1 < len(self.words)
            and (
                _is_value(self.words[self.at + 1])
                or (
                    self.spec.usage_style is UsageStyle.COBRA
                    and spelling.startswith("--")
                )
            )
        ):
            self._take_next(spelling)
        else:
            self._set_bool(spelling)
            self.at += 1

    def _take_operand(self, word: str) -> None:
        """Keep an operand, where it stood and what it resolves against.

        Args:
            word (str): the operand.
        """
        self.raw_args.append(word)
        self.raw_indices.append(self.origins[self.at])
        self.raw_bases.append(self.base)
        if self.tapes_operands:
            self.flags.occurrences.append((constants.OPERAND, word))
        self.at += 1

    def _take_next(self, spelling: str) -> None:
        """Take the next word as an option's value.

        Args:
            spelling (str): the option.
        """
        value = self.words[self.at + 1]
        slot = self.origins[self.at + 1]
        self._set_value(spelling, value)
        self.word_kinds[slot] = self.cs.kind_of[spelling]
        if self.cs.dest_of(spelling) == self.cs.base_dest:
            self.word_bases[slot] = self.base
        self._rebase(spelling, value)
        self.at += 2

    def _take_attached(self, spelling: str, value: str) -> None:
        """Take the value typed onto an option's word.

        Args:
            spelling (str): the option.
            value (str): the value.
        """
        self._set_value(spelling, value)
        self._keep_attached(spelling, value, self.cs.kind_of[spelling])
        self._rebase(spelling, value)
        self.at += 1

    def _take_fixed(
        self, spelling: str, arity: int, attached: str | None
    ) -> None:
        """Take a short option's values, or refuse a line that ends before
        the last of them.

        Args:
            spelling (str): the option.
            arity (int): how many values it takes.
            attached (str | None): the first, typed onto its word.
        """
        if self.at + arity - (attached is not None) < len(self.words):
            self._take_values(spelling, arity, attached)
        else:
            self._refuse("needs_value", spelling, spelling[1:])
            self.at += 1

    def _take_values(
        self, spelling: str, arity: int, attached: str | None = None
    ) -> None:
        """Take a group of values, the words after the option and before
        them the one typed onto it.

        Args:
            spelling (str): the option.
            arity (int): how many values, the attached one included.
            attached (str | None): the value typed onto its word.
        """
        cs = self.cs
        held = attached is not None
        after = self.at + 1
        words = self.words[after : after + arity - held]
        self._set_value(
            spelling, words if attached is None else [attached, *words]
        )
        kinds = cs.value_types_by_dest.get(
            cs.dest_of(spelling), (cs.kind_of[spelling],) * arity
        )
        for offset in range(len(words)):
            self.word_kinds[self.origins[after + offset]] = kinds[
                offset + held
            ]
        if attached is not None:
            self._keep_attached(spelling, attached, kinds[0])
        self.at = after + len(words)

    def _keep_attached(
        self, spelling: str, value: str, kind: ValueType
    ) -> None:
        """Keep a value typed onto its option word, with the option as typed
        and the directory a PATH value resolves against: the operand base
        for the base option itself (``-C a -Cb`` is ``a/b``), else the cwd,
        as a detached value of the same option resolves.

        Args:
            spelling (str): the option.
            value (str): the value.
            kind (ValueType): what the value is.
        """
        cs = self.cs
        slot = self.origins[self.at]
        word = self.argv[slot]
        option = (
            word[: len(word) - len(value)]
            if value and word.endswith(value)
            else word
        ).removesuffix("=")
        moves = (
            cs.base_dest is not None and cs.dest_of(spelling) == cs.base_dest
        )
        self.attached.append(
            Attached(
                slot, option, value, self.base if moves else self.cwd, kind
            )
        )

    def _value_onto(self, value: str) -> str | None:
        """The value typed onto a short option, one leading ``=`` dropped
        for a program that reads ``-x=VALUE`` as ``VALUE``; None where
        nothing follows the letter.

        Args:
            value (str): what follows the option letter.
        """
        if not value:
            return None
        return (
            value.removeprefix("=")
            if self.program in constants.EQUALS_SHORT_VALUES
            else value
        )

    def _rebase(self, spelling: str, value: str) -> None:
        """Move the directory later operands resolve against.

        Only the spec's declared ``operand_base`` option moves it, the way a
        chdir does: relative to wherever the previous occurrence left it, so
        ``-C d1 ... -C ../d2`` lands in ``d1/../d2``. The resolved absolute
        path replaces the raw value in the flag bag, so the later path-flag
        pass has nothing left to resolve.

        Args:
            spelling (str): the option.
            value (str): its value.
        """
        dest = self.cs.base_dest
        if dest is None or self.cs.dest_of(spelling) != dest:
            return
        self.base = resolve_path(value, self.base)
        bag = self.flags.get(dest)
        if isinstance(bag, list) and bag:
            # An accumulating option already appended the raw value; the
            # resolved one replaces it so nothing resolves it twice.
            bag[-1] = self.base
        else:
            self.flags[dest] = self.base

    def _set_value(self, spelling: str, value: str | list[str]) -> None:
        """Record a value flag occurrence under its canonical dest.

        Both spellings of one option land on the same key, so the last
        occurrence wins regardless of spelling (GNU: ``cp --update=all -u``
        is ``--update=older``) and ``multiple`` options accumulate in true
        command-line order (``sort -k1 --key=2`` is ``[1, 2]``).

        Every value is checked the moment it is read, as GNU's getopt loop
        and argparse's ``type=`` do, so ``numfmt --to=bogus --to=si`` is
        refused for ``bogus`` although the bag keeps only ``si``, and
        ``--from=bad1 --to=bad2`` names ``bad1``. Only what the environment
        or a default fills in afterwards is checked after the scan.

        Args:
            spelling (str): the option as typed.
            value (str | list[str]): one scalar or a fixed-width group.
        """
        flags = self.flags
        name = self.cs.dest_of(spelling)
        stored = [
            check_value(
                self.refusals, self.cs, self.word_choice_dests, name, part
            )
            for part in ([value] if isinstance(value, str) else value)
        ]
        flags.occurrences.extend((name, part) for part in stored)
        if name in self.cs.multiple_dests:
            previous = flags.get(name)
            if isinstance(previous, list):
                previous.extend(stored)
            else:
                flags[name] = stored
        elif isinstance(value, list):
            flags[name] = stored
        else:
            flags.pop(name, None)
            flags[name] = stored[0]

    def _set_bool(self, spelling: str) -> None:
        """Record a boolean flag occurrence under its canonical dest.

        A count flag accumulates occurrences into an int (``-vvv`` and
        ``-v -v -v`` both land as 3); every other boolean flag is sticky
        True.

        Args:
            spelling (str): the option as typed.
        """
        flags = self.flags
        name = self.cs.dest_of(spelling)
        flags.occurrences.append((name, True))
        if name in self.cs.count_dests:
            counted = flags.get(name)
            flags[name] = counted + 1 if isinstance(counted, int) else 1
        else:
            flags.pop(name, None)
            flags[name] = True

    def _set_bools(self, spellings: Iterable[str]) -> None:
        """Record several boolean flags, in order.

        Args:
            spellings (Iterable[str]): the options as typed.
        """
        for spelling in spellings:
            self._set_bool(spelling)

    def _refuse(self, kind: str, word: str, detail: str) -> None:
        """Refuse an option, or leave it on the tape where a program that
        runs its own option loop reports it.

        Args:
            kind (str): the refusal's tag.
            word (str): the option word as that program names it.
            detail (str): what the refusal's own list holds of it.
        """
        if self.program in constants.OWN_OPTION_LOOP:
            self.flags.occurrences.append((constants.REFUSED, word))
            return
        found = (
            self.needs_value_options
            if kind == "needs_value"
            else self.invalid_options
        )
        found.append(detail)
        self.refusals.refuse(kind)


def _is_value(word: str) -> bool:
    """Whether the word after an option with an optional value is that
    value: one with no dash, a lone dash or a negative number.

    Args:
        word (str): the word.
    """
    return (
        not word.startswith("-")
        or word == "-"
        or constants.NEGATIVE_NUMBER.match(word) is not None
    )


def _accepts_negative_number(
    cs: CompiledSpec, spelling: str, value: str
) -> bool:
    """Clap's allow_negative_numbers requires a digit after the dash.

    Args:
        cs (CompiledSpec): compiled grammar.
        spelling (str): option as typed.
        value (str): following dashed word.
    """
    if value.startswith("-.") or not constants.FLOAT_VALUE.match(value):
        return False
    return any(
        isinstance(opt, NegativeNumberArgument) and spelling in opt.names
        for opt in cs.options
    )


def _match_mixed_cluster(
    tok: str,
    cs: CompiledSpec,
) -> tuple[list[str], str, str | None] | None:
    """Match a getopt-style cluster of bool flags ending in a value flag.

    An optional-value short (getopt's ``x::``) takes whatever follows
    it in the cluster as its value, as getopt does, so ``date -uIs`` is
    ``-u -Is``; with nothing after it, it is one more bool flag.

    Args:
        tok (str): token like "-ne" or "-nepat".
        cs (CompiledSpec): compiled spec tables.

    Returns:
        tuple[list[str], str, str | None] | None: (bool flag spellings,
            value flag spelling, attached value or None when the value
            comes from the next token), or None when any character is
            unknown or no value flag terminates the cluster.
    """
    bools: list[str] = []
    chars = tok[1:]
    for idx, ch in enumerate(chars):
        name = f"-{ch}"
        rest = chars[idx + 1 :]
        if name in cs.detached_optional_spellings:
            return bools, name, rest or None
        if rest and name in cs.attach_spellings:
            return bools, name, rest
        if name in cs.bool_spellings:
            bools.append(name)
            continue
        if name in cs.value_spellings:
            return bools, name, (rest if rest else None)
        return None
    return None


def _match_digit_cluster(
    tok: str, cs: CompiledSpec
) -> tuple[list[str], str, str | None] | None:
    """Match a cluster of bool flags and digit options (``-d10``).

    For a DIGIT_OPTIONS program the digits are option letters too, and
    getopt hands them over one at a time into one number: every digit of
    the word joins it, wherever it sits (``-1d0`` is ten). A value option
    ends the cluster and takes the rest of the word, as getopt reads it
    (``grep -1m2`` is ``-1 -m2``).

    Args:
        tok (str): token like "-d10" or "-10d".
        cs (CompiledSpec): compiled spec tables.

    Returns:
        tuple[list[str], str, str | None] | None: (bool flag spellings,
            the digits, the value option and what follows it as a token
            of its own, None when no value option ends the cluster), or
            None when a character is neither or no digit is present.
    """
    bools: list[str] = []
    digits: list[str] = []
    chars = tok[1:]
    for idx, ch in enumerate(chars):
        if "0" <= ch <= "9":
            digits.append(ch)
        elif f"-{ch}" in cs.bool_spellings:
            bools.append(f"-{ch}")
        elif digits and f"-{ch}" in cs.value_spellings:
            return bools, "".join(digits), "-" + chars[idx:]
        else:
            return None
    return (bools, "".join(digits), None) if digits else None
