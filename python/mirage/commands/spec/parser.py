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

from collections.abc import Hashable, Mapping, Sequence
from dataclasses import dataclass, field

from mirage.commands.spec import constants
from mirage.commands.spec.builtin_specs import SPECS
from mirage.commands.spec.builtins import is_builtin_grammar
from mirage.commands.spec.compile import (
    CompiledSpec,
    compile_spec,
    expand_git_long,
    expand_long,
    expand_table_long,
    positional_name,
    positional_required,
)
from mirage.commands.spec.constants import (
    ARG_PLACEHOLDER,
    FLOAT_VALUE,
    INT_VALUE,
    NO_LONG_OPTIONS,
    NUMERIC_SHORT,
    PARSE_KEPT_CHARS,
    PARSES_KEPT,
    SOLE_ARGUMENT_LONG_OPTIONS,
    WORD_CHOICE_OPTIONS,
    flag_kwarg_name,
)
from mirage.commands.spec.flag_view import FlagBag
from mirage.commands.spec.oldstyle import (
    expand_obsolete_count,
    expand_old_style,
)
from mirage.commands.spec.types import (
    Argument,
    Attached,
    CommandSpec,
    NegativeNumberArgument,
    ParsedFlagValue,
    UsageStyle,
    ValueType,
    WordKind,
)
from mirage.commands.spec.word_choice import (
    WordChoices,
    WordMatch,
    match_word,
    value_classes,
)
from mirage.types import LineFacts, PathSpec
from mirage.utils.path import resolve_path


def _word_choice_arguments() -> tuple[Argument, ...]:
    """The builtin ``Argument`` objects whose choices are word choices.

    WORD_CHOICE_OPTIONS names them as (command, spelling) pairs
    because that is how the measurement reads; this resolves each pair
    to the one object the builtin spec declares, so ``_word_choice_dests``
    can test ``is`` rather than compare strings. A pair that names no
    option is a rotted entry and fails loudly here, at import.
    """
    found: list[Argument] = []
    for name, spelling in sorted(WORD_CHOICE_OPTIONS):
        options = [o for o in SPECS[name].arguments if spelling in o.names]
        if not options:
            raise ValueError(
                f"WORD_CHOICE_OPTIONS names {name} "
                f"{spelling}, which that spec does not declare"
            )
        found.extend(options)
    return tuple(found)


_WORD_CHOICE_ARGUMENTS = _word_choice_arguments()


def _word_choice_dests(spec: CommandSpec) -> frozenset[str]:
    """Which of this spec's choice sets GNU matches as word choices.

    Decided by ``Argument`` identity, not by the command's name: a mount
    may register its own `tee` (commands/config.py), and a name is not
    an identity. Identity is also the only signal that survives
    registration, which parses an enriched COPY of the spec (config.py
    appends --help/--version, once per backend), while every declared
    Argument stays the same object.

    Read off the spec rather than kept on its CompiledSpec, as the
    TypeScript twin reads it: the tables describe the grammar, and
    whether a choice set is tee's is a fact about which Argument objects
    the spec holds.

    Args:
        spec (CommandSpec): the grammar being parsed.
    """
    return frozenset(
        next((name for name in o.names if name.startswith("--")), o.names[0])
        for o in spec.arguments
        if o.choices and any(o is table for table in _WORD_CHOICE_ARGUMENTS)
    )


@dataclass
class ParsedArgs:
    flags: dict[str, ParsedFlagValue]
    args: list[tuple[str, ValueType]]
    # Selected PATH values before cwd resolution; keys match parse_to_kwargs.
    raw_path_flags: dict[str, ParsedFlagValue] = field(default_factory=dict)
    path_flag_values: list[str] = field(default_factory=list)
    raw_operands: list[tuple[str, ValueType]] = field(default_factory=list)
    text_flag_values: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    word_kinds: list[ValueType | None] = field(default_factory=list)
    # Per-position base directory, aligned with word_kinds: the absolute
    # path a word resolves against when an operand_base option (tar's -C)
    # moved it, and None when the session cwd still applies. Only a spec
    # declaring operand_base ever fills this.
    word_bases: list[str | None] = field(default_factory=list)
    # Per-position role, aligned with word_kinds: OPTION for a word the
    # scan read as an option, VALUE for an option's detached value,
    # OPERAND for an argument, None for a word the scan never reads.
    word_roles: list[WordKind | None] = field(default_factory=list)
    # Each value typed onto its option word (`--file=x`, `-fx`), in scan
    # order. ``word_paths`` reads the PATH ones.
    attached: list[Attached] = field(default_factory=list)
    # PATH values no word typed, which a default or the environment
    # supplied, resolved.
    supplied_path_values: list[str] = field(default_factory=list)
    # GNU-shaped option errors, reported (never raised) by the parser:
    # undeclared options ('--bogus' or the offending cluster char 'Y'),
    # abbreviated longs matching several options (typed prefix, matched
    # spellings in declaration order), declared value flags that ran out
    # of line ('--max-depth', 'm'), values outside a declared choices set
    # (canonical spelling, value, allowed values), non-integer values on
    # int-typed options (canonical spelling, value), and absent required
    # options (canonical spelling).
    invalid_options: list[str] = field(default_factory=list)
    ambiguous_options: list[tuple[str, tuple[str, ...]]] = field(
        default_factory=list
    )
    # One tag per refusal in scan encounter order ("invalid",
    # "unexpected_value", "ambiguous", "needs_value", "int", "float",
    # "value"), so the refusal names the FIRST offending token like GNU
    # (grep --c --bogus reports --c; reversed reports --bogus; numfmt
    # --from=bad --bogus reports the value). Each tag's detail is the next
    # entry of that tag's own list. "unexpected_value" is a
    # boolean long handed a value, which getopt_long refuses in its own
    # words rather than as an unrecognized option; its entry in
    # invalid_options is the option's canonical spelling with the typed
    # value ("--byte-offset=2"), so the two tags share one list and the
    # renderer tells them apart by the tag.
    option_error_kinds: list[str] = field(default_factory=list)
    # How many tape entries (``flags.occurrences``) the scan had read when
    # it made each refusal, one per ``option_error_kinds`` tag. GNU's
    # getopt loop stops at the first word it refuses, after it has taken
    # every option before it, so a program that checks its own options in
    # the order typed (sort) reads these first: `sort --sort=bogus -S`
    # refuses the word, not the missing value. du's loop goes on past
    # each one, so it reads them all.
    refused_at: list[int] = field(default_factory=list)
    needs_value_options: list[str] = field(default_factory=list)
    # Values outside a declared choices set, in scan order. The two
    # lists are the two wordings GNU picks between and the kinds tape
    # above is what orders them against each other: a value that is a
    # prefix of two candidates reads `ambiguous argument 'ie'`, one that
    # is a prefix of none reads `invalid argument 'a'`, and both print
    # the same candidate block. Only the WORD_CHOICE_OPTIONS tables
    # can fill the ambiguous one, because only a prefix can be
    # ambiguous and every other choices set compares the whole word.
    invalid_value_options: list[tuple[str, str, WordChoices]] = field(
        default_factory=list
    )
    ambiguous_value_options: list[tuple[str, str, WordChoices]] = field(
        default_factory=list
    )
    invalid_int_options: list[tuple[str, str]] = field(default_factory=list)
    invalid_float_options: list[tuple[str, str]] = field(default_factory=list)
    missing_required_options: list[str] = field(default_factory=list)
    # Display names of required operand slots the line left empty, in
    # declaration order. Reported rather than raised, like every other
    # entry here, so the dialect that words it is the caller's choice.
    missing_required_operands: list[str] = field(default_factory=list)
    # Dests the line actually carried, in scan order, excluding the ones
    # a declared default filled in afterwards. A usage line that echoes
    # what was supplied (clap's) needs exactly this distinction: a
    # defaulted option is invisible there, a typed one is not.
    typed_dests: list[str] = field(default_factory=list)
    # Dests the session environment filled (``Argument.env``) because the
    # line typed none of them, in declaration order: on the line as far
    # as a rule reads it, which a declared default is not.
    env_dests: list[str] = field(default_factory=list)
    # The old-style cluster letter whose argument ran off the end of the
    # line (`tar xzf` with no archive). Its own report because GNU tar
    # words it differently and exits differently from every getopt
    # refusal above, and because it outranks all of them: tar counts the
    # cluster's argument needs before argp ever validates a letter, so
    # `tar Qf` and `tar fQ` both name f, not Q.
    old_option_needs_value: str | None = None
    # What head or tail says of an obsolete count it cannot take
    # (`head -2x`, a count tail cannot hold), exit 1. It outranks every
    # scan refusal: the program reads its first word before getopt runs.
    old_option_refusal: str | None = None
    # Whether ``spec`` is the builtin's own grammar (is_builtin_grammar).
    builtin: bool = False
    # What a line of this parse does (``line_facts``), kept beside the
    # parse so every reader of one command shares one reading and lives
    # and dies with it; keyed by what a fact reads beyond the parse, at
    # most PARSES_KEPT of them.
    facts: dict[Hashable, LineFacts] = field(
        default_factory=dict, compare=False, repr=False
    )

    def paths(self) -> list[str]:
        return [v for v, k in self.args if k == "path"]

    def texts(self) -> list[str]:
        return [v for v, k in self.args if k != "path"]


@dataclass(slots=True)
class _Refusals:
    """The values the per-value checks refused, in the order read.

    ``kinds`` is the scan's shared ``option_error_kinds`` tape: every
    refusal also drops its tag (``int``, ``float``, ``value``) there,
    beside the scan's own tags, so the reporter can tell which list holds
    the FIRST refusal on the line, the one GNU stops at. ``tape`` is the
    flags' occurrence tape and ``at`` how many entries it held when each
    refusal was made.
    """

    kinds: list[str]
    tape: list[tuple[str, str | bool | int]] = field(default_factory=list)
    at: list[int] = field(default_factory=list)
    ints: list[tuple[str, str]] = field(default_factory=list)
    floats: list[tuple[str, str]] = field(default_factory=list)
    values: list[tuple[str, str, WordChoices]] = field(default_factory=list)
    ambiguous_values: list[tuple[str, str, WordChoices]] = field(
        default_factory=list
    )

    def refuse(self, kind: str) -> None:
        """Tag one refusal and keep how far the tape got.

        Args:
            kind (str): the refusal's tag.
        """
        self.at.append(len(self.tape))
        self.kinds.append(kind)


def _check_value(
    refusals: _Refusals,
    cs: CompiledSpec,
    word_choice_dests: frozenset[str],
    dest: str,
    value: str,
) -> str:
    """Run one value through its dest's int, float and choices checks.

    Int-typed values are refused before choices, argparse's order (type
    conversion runs before the choices test), and one value is refused
    once: a non-numeric value on an int option that also declares
    choices reports the conversion failure, not the choice list.

    A declared ``choices`` set compares the WHOLE word, argparse's rule,
    unless the option declaring it is one of the word-choice tables the
    parser owns, in which case an unambiguous prefix resolves
    to its candidate. The resolved word is what the caller stores, so a
    command reads `none` where the line typed `non` and never learns the
    difference. Which sets those are was settled by ``compile_spec``, by
    ``Argument`` identity rather than by the command's name, so a
    registered command that borrows the name `tee` still compares the
    whole word. ``_word_choice_dests`` settled which they are.

    Args:
        refusals (_Refusals): the lists to report into.
        cs (CompiledSpec): compiled spec tables.
        word_choice_dests (frozenset[str]): this spec's word-choice sets,
            from _word_choice_dests.
        dest (str): the value's dest.
        value (str): the raw value.

    Returns:
        str: the value to store -- the canonical candidate when an
            word-choice prefix resolved, otherwise the value as typed.
    """
    if dest in cs.int_dests and not INT_VALUE.match(value):
        refusals.ints.append((dest, value))
        refusals.refuse("int")
        return value
    if dest in cs.float_dests and not FLOAT_VALUE.match(value):
        refusals.floats.append((dest, value))
        refusals.refuse("float")
        return value
    allowed = cs.choices_by_dest.get(dest)
    if allowed is None:
        return value
    if dest in word_choice_dests:
        match = match_word(value, allowed)
        if isinstance(match, WordMatch):
            return match.word
        if match.kind == "ambiguous":
            refusals.ambiguous_values.append((dest, value, allowed))
            refusals.refuse("ambiguous_value")
            return value
        refusals.values.append((dest, value, allowed))
        refusals.refuse("value")
        return value
    for group in value_classes(allowed):
        if value in group:
            return group[0]
    refusals.values.append((dest, value, allowed))
    refusals.refuse("value")
    return value


def _set_value_flag(
    flags: dict[str, ParsedFlagValue],
    refusals: _Refusals,
    cs: CompiledSpec,
    word_choice_dests: frozenset[str],
    spelling: str,
    value: str | list[str],
) -> None:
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
        flags (dict): parsed flag bag, updated in place.
        refusals (_Refusals): where a dropped value's refusal lands.
        cs (CompiledSpec): compiled spec tables.
        word_choice_dests (frozenset[str]): this spec's word-choice sets.
        spelling (str): dashed spelling as typed.
        value (str | list[str]): one scalar or a fixed-width group.
    """
    name = cs.dest_of(spelling)
    stored = [
        _check_value(refusals, cs, word_choice_dests, name, part)
        for part in ([value] if isinstance(value, str) else value)
    ]
    if isinstance(flags, FlagBag):
        flags.occurrences.extend((name, part) for part in stored)
    if name in cs.multiple_dests:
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


def _bag_values(
    flags: Mapping[str, ParsedFlagValue], dest_name: str
) -> list[str]:
    """The values the bag holds for one dest.

    The bare boolean form of an optional-value flag is exempt from the
    per-value checks, so it reads as no value at all.

    Args:
        flags (Mapping[str, ParsedFlagValue]): the parsed flag bag.
        dest_name (str): the dest to read.
    """
    value = flags.get(dest_name)
    if isinstance(value, list):
        return value
    return [value] if isinstance(value, str) else []


def _rebase(
    flags: dict[str, ParsedFlagValue],
    cs: CompiledSpec,
    spelling: str,
    value: str,
    base: str,
) -> str:
    """Fold one option occurrence into the operand base directory.

    Called after every value-flag record. Only the spec's declared
    ``operand_base`` option moves the base, and it moves it the way a
    chdir does: relative to wherever the previous occurrence left it, so
    ``-C d1 ... -C ../d2`` lands in ``d1/../d2``. The resolved absolute
    path replaces the raw value in the flag bag, so the later path-flag
    pass has nothing left to resolve.

    Args:
        flags (dict): parsed flag bag, updated in place.
        cs (CompiledSpec): compiled spec tables.
        spelling (str): dashed spelling as typed.
        value (str): the flag's value.
        base (str): the base directory in effect before this occurrence.

    Returns:
        str: the base directory in effect after this occurrence.
    """
    if cs.base_dest is None or cs.dest_of(spelling) != cs.base_dest:
        return base
    moved = resolve_path(value, base)
    bag = flags.get(cs.base_dest)
    if isinstance(bag, list) and bag:
        # An accumulating option already appended the raw value; the
        # resolved one replaces it so nothing resolves it twice.
        bag[-1] = moved
    else:
        flags[cs.base_dest] = moved
    return moved


def _first_text_operand(
    flags: FlagBag[ParsedFlagValue],
    cs: CompiledSpec,
    text_when: tuple[str, ...],
    in_order: bool,
) -> int | None:
    """The first operand a text_when option turns textual, or None.

    Called after the scan, when the bag holds every option the line
    carried and its tape every option occurrence and operand in scan
    order. A program that reads its whole line first (tar's -x) turns
    every operand textual, wherever the option sits; one that files each
    operand as it reads it (IN_ORDER_OPERANDS) turns only the operands
    typed after the first such option.

    Args:
        flags (FlagBag[ParsedFlagValue]): the parsed flag bag.
        cs (CompiledSpec): compiled spec tables.
        text_when (tuple[str, ...]): the rest slot's text_when spellings.
        in_order (bool): whether the program files each operand as it
            reads it.
    """
    dests = {cs.dest_of(name) for name in text_when}
    if not in_order:
        return 0 if any(dest in flags for dest in dests) else None
    operands = 0
    for name, _ in flags.occurrences:
        if name in dests:
            return operands
        if name == constants.OPERAND:
            operands += 1
    return None


def _set_bool_flag(
    flags: dict[str, ParsedFlagValue],
    cs: CompiledSpec,
    spelling: str,
) -> None:
    """Record a boolean flag occurrence under its canonical dest.

    A count flag accumulates occurrences into an int (``-vvv`` and
    ``-v -v -v`` both land as 3); every other boolean flag is sticky
    True.

    Args:
        flags (dict): parsed flag bag, updated in place.
        cs (CompiledSpec): compiled spec tables.
        spelling (str): dashed spelling as typed.
    """
    name = cs.dest_of(spelling)
    if isinstance(flags, FlagBag):
        flags.occurrences.append((name, True))
    if name in cs.count_dests:
        prev = flags.get(name)
        flags[name] = prev + 1 if isinstance(prev, int) else 1
    else:
        flags.pop(name, None)
        flags[name] = True


def _accepts_negative_number(
    cs: CompiledSpec, spelling: str, value: str
) -> bool:
    """Clap's allow_negative_numbers requires a digit after the dash.

    Args:
        cs (CompiledSpec): compiled grammar.
        spelling (str): option as typed.
        value (str): following dashed word.
    """
    if value.startswith("-.") or not FLOAT_VALUE.match(value):
        return False
    return any(
        isinstance(opt, NegativeNumberArgument) and spelling in opt.names
        for opt in cs.options
    )


def _attached(value: str, equals: bool) -> str:
    """An attached short-option value, one leading ``=`` dropped for a
    program that reads ``-x=VALUE`` as ``VALUE`` (EQUALS_SHORT_VALUES).

    Args:
        value (str): the value as it follows the option letter.
        equals (bool): whether this program drops the ``=``.
    """
    return value[1:] if equals and value.startswith("=") else value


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


def parse_command(
    spec: CommandSpec,
    argv: list[str],
    cwd: str,
    cmd_name: str = "",
    env: Mapping[str, str] | None = None,
    *,
    unknown_is_operand: bool = False,
    abbreviations: Sequence[str] | None = None,
) -> ParsedArgs:
    """Read one command line against a spec.

    Args:
        spec (CommandSpec): the grammar to read the line against.
        argv (list[str]): the words after the command name.
        cwd (str): directory a relative path operand resolves against.
        cmd_name (str): the program name, for the refusal wording and
            for the handful of measured per-program rules the grammar
            cannot state (NO_LONG_OPTIONS, SOLE_ARGUMENT_LONG_OPTIONS).
        env (Mapping[str, str] | None): the session environment, so an
            option declaring one gets its value from there.
        unknown_is_operand (bool): whether another parser reads this
            line after mirage. False is a GNU command, where mirage is
            the only parser the line will meet, so a dashed word the
            spec does not declare is `unrecognized option`. True is an
            installed CLI's node, where the spec is deliberately
            partial: mirage's `git log` declares the flags mirage
            enforces and git owns the rest, so an undeclared dashed word
            is handed back as an operand for git to refuse in git's own
            words and exit (`fatal: unrecognized argument: -p`).
            Keyword-only and last, because it is a fact about the call
            rather than about the spec, and nothing on CommandSpec may
            say it: the shared grammar stays what POSIX and argparse can
            both express. It says nothing about ``choices``, which
            compares the whole word for every spec unless the option
            declaring the set is one of the builtin word-choice
            declarations -- an identity the spec itself settles, so
            it is not a fact about the caller at all.
        abbreviations (Sequence[str] | None): the same kind of fact
            about the program reading the line: its own full table of
            long options (git's ``--[no-]`` notation), when it resolves
            an abbreviated long option against that table the way git's
            parse-options does. A partial spec cannot answer whether
            ``--no-m`` is ambiguous, since the option git would also
            match is one mirage never declared, so the program's table
            is what is asked; an empty table is a program that takes
            whole words only (git's revision walkers). None leaves the
            getopt_long reading against the spec.

    Returns:
        ParsedArgs: the flag bag, operands, and every refusal the line
            earned. The reading is kept on the spec, keyed by everything
            it depends on (the environment only through the variables the
            spec declares), so every reader of one command shares one
            parse: read it, never change it. Words longer than
            PARSE_KEPT_CHARS in all are read afresh each time.
    """
    cs = compile_spec(spec)
    parses: dict[Hashable, ParsedArgs] | None = None
    key: Hashable = None
    if sum(map(len, argv)) <= PARSE_KEPT_CHARS:
        key = (
            tuple(argv),
            cwd,
            cmd_name,
            unknown_is_operand,
            None if abbreviations is None else tuple(abbreviations),
            tuple(
                env.get(v) if env else None for v in cs.env_by_dest.values()
            ),
        )
        parses = spec.__dict__.get("_parses")
        if parses is None:
            parses = {}
            object.__setattr__(spec, "_parses", parses)
        kept = parses.get(key)
        if kept is not None:
            return kept
    word_choice_dests = _word_choice_dests(spec)

    # tar's old option style is expanded before anything else reads the
    # line, so classification, routing and dispatch all scan the same
    # dashed words; scan_origins maps each of them back to the caller's
    # argv slot (every synthesized token to the cluster's own slot).
    builtin = is_builtin_grammar(cmd_name, spec)
    old = (
        expand_old_style(cs, argv)
        if spec.old_option_style
        else expand_obsolete_count(cmd_name, argv)
        if builtin and cmd_name in constants.OBSOLETE_COUNTS
        else None
    )
    scan_argv = old.argv if old is not None else argv
    scan_origins = old.origins if old is not None else list(range(len(argv)))

    flags: FlagBag[ParsedFlagValue] = FlagBag()
    # Every scalar value-flag occurrence, in scan order, beside the bag
    # that keeps only the last of each. Appended to by _set_value_flag
    # and read by nobody here: it leaves on the parse result.
    raw_args: list[str] = []
    # raw_indices[k] = argv position of raw_args[k]
    raw_indices: list[int] = []
    # Per-position operand kinds aligned with the caller's argv (None =
    # a word the scan never reads, such as tar's empty old-style
    # cluster). Positions, not value sets, so the same word can be TEXT
    # in one slot and PATH in another:
    #   grep  *.txt  *.txt                  -> [TEXT, PATH]
    #   find  /data  -name  *.txt           -> [PATH, TEXT, TEXT]
    #   tar   ""  f.txt                     -> [None, PATH]
    # scan_origins/raw_indices map the parser's views back to argv slots
    # (scan_argv spells a tar cluster as one word per letter, raw_args
    # keeps only operands); kinds must be written at the original
    # positions or one expanded cluster shifts every later kind onto the
    # wrong word.
    word_kinds: list[ValueType | None] = [None] * len(argv)
    # The positions the scan stood on: an option word or an operand.
    scanned = [False] * len(argv)
    # The directory the next path operand resolves against, and where it
    # was for each word already read. It only ever moves for a spec that
    # declares operand_base, so every other command records None
    # throughout and the classifier keeps using the session cwd.
    base = cwd
    word_bases: list[str | None] = [None] * len(argv)
    raw_bases: list[str] = []
    typed_onto: list[Attached] = []
    invalid_options: list[str] = []
    ambiguous_options: list[tuple[str, tuple[str, ...]]] = []
    option_error_kinds: list[str] = []
    refusals = _Refusals(kinds=option_error_kinds, tape=flags.occurrences)
    needs_value_options: list[str] = []
    # Who owns a dashed word the spec does not declare. The caller
    # already answered that by which reader it called.
    if unknown_is_operand:
        # Where the word goes is still the grammar's to say: it lands in
        # a textual rest slot when the node has one (git's `log -p`, and
        # a script root whose whole line is forwarded) and is refused
        # here when the node declares no slot for it (`pager
        # --frobnicate`). The rest kind can answer that here and could
        # not answer it for a GNU command: a CLI node's textual rest IS
        # the pass-through slot, while basename's is a list of names,
        # and eleven GNU specs share basename's shape.
        no_long_option_parser = (
            cs.rest_kind is not None
            and cs.rest_kind != "path"
            and not cs.remainder
        )
        lenient_dash_operands = (
            no_long_option_parser or spec.allow_dashed_operands
        )
        outside_sole_argument = False
        digit_options = False
        equals_values = False
        in_order_operands = False
        # git's --all stands for the refs where it was typed among the
        # revisions, so the tape keeps the operands too.
        taped_operands = True
        spelled_words: frozenset[str] = frozenset()
        letter_options = False
        negative_numbers = False
        whole_words = False
        own_loop = False
        reads_on = False
        synonyms: dict[str, str] = {}
        long_table = None
    else:
        # getopt_long, with exactly two exceptions, both named rather
        # than derived from the spec because nothing in a declaration
        # tells them apart: see NO_LONG_OPTIONS and
        # SOLE_ARGUMENT_LONG_OPTIONS for the measurements and for why
        # #1107's "declares no long options" predicate cannot work. A
        # program with no long-option parser prints a dash word it does
        # not know instead of refusing it, and never expands an
        # abbreviation.
        # Both tables name one real program, so both are gated on this
        # spec being that program's own grammar: a mount may register a
        # command under a builtin's name (nothing refuses it), and the
        # sole-argument rule turns such a spec's declared `--mode=x`
        # into an operand its handler then never sees.
        no_long_option_parser = builtin and cmd_name in NO_LONG_OPTIONS
        # gnulib's parse_long_options reads argv[1] only when it is the
        # whole line, so outside that one-argument window the program
        # has no long options AT ALL and even an exact `--help` is an
        # operand.
        sole_argument = builtin and cmd_name in SOLE_ARGUMENT_LONG_OPTIONS
        outside_sole_argument = sole_argument and len(argv) != 1
        # A dash-leading word this program answers by printing it as an
        # operand rather than by refusing it.
        lenient_dash_operands = no_long_option_parser or sole_argument
        # Gated the same way: the digit letters and the synonym pairs
        # are the real program's own tables, not facts any declaration
        # states.
        digit_options = builtin and cmd_name in constants.DIGIT_OPTIONS
        equals_values = builtin and cmd_name in constants.EQUALS_SHORT_VALUES
        in_order_operands = builtin and cmd_name in constants.IN_ORDER_OPERANDS
        taped_operands = builtin and cmd_name in constants.TAPED_OPERANDS
        spelled_words = (
            constants.SPELLED_WORDS.get(cmd_name, frozenset())
            if builtin
            else frozenset()
        )
        letter_options = builtin and cmd_name in constants.LETTER_OPTIONS
        negative_numbers = (
            builtin and cmd_name in constants.NEGATIVE_NUMBER_OPERANDS
        )
        whole_words = builtin and cmd_name in constants.WHOLE_WORD_LONG_OPTIONS
        own_loop = builtin and cmd_name in constants.OWN_OPTION_LOOP
        reads_on = builtin and cmd_name in constants.READS_PAST_REFUSAL
        synonyms = {
            spelling: same
            for (name, spelling), same in constants.LONG_SYNONYMS.items()
            if builtin and name == cmd_name
        }
        long_table = (
            constants.LONG_OPTION_TABLES.get(cmd_name) if builtin else None
        )

    def refused_on_tape(word: str) -> bool:
        """Leave a refusal on the tape, where a program that runs its own
        option loop reports it, and say whether it went there.

        Args:
            word (str): the option word as the program names it.
        """
        if own_loop:
            flags.occurrences.append((constants.REFUSED, word))
        return own_loop

    def record_operand(word: str) -> None:
        raw_args.append(word)
        raw_indices.append(scan_origins[i])
        raw_bases.append(base)
        if (
            in_order_operands
            or own_loop
            or taped_operands
            or (clap and cs.rest is None)
        ):
            flags.occurrences.append((constants.OPERAND, word))

    def record_values(
        spelling: str, arity: int, attached: str | None = None
    ) -> int:
        """Store a group of option values and classify its detached words."""
        detached = arity - (attached is not None)
        values = ([attached] if attached is not None else []) + scan_argv[
            i + 1 : i + detached + 1
        ]
        _set_value_flag(
            flags, refusals, cs, word_choice_dests, spelling, values
        )
        kinds = cs.value_types_by_dest.get(
            cs.dest_of(spelling), (cs.kind_of[spelling],) * arity
        )
        for offset in range(detached):
            word_kinds[scan_origins[i + offset + 1]] = kinds[
                offset + (attached is not None)
            ]
        if attached is not None:
            record_attached(spelling, attached, kinds[0])
        return detached + 1

    def record_attached(
        spelling: str, value: str, kind: ValueType | None = None
    ) -> None:
        """Keep a value typed onto its option word, with the option as
        typed and the directory a PATH value resolves against: the
        operand base for the base option itself (``-C a -Cb`` is
        ``a/b``), else the cwd, as a detached value of the same option
        resolves."""
        slot = scan_origins[i]
        word = argv[slot]
        option = (
            word[: len(word) - len(value)].removesuffix("=")
            if value and word.endswith(value)
            else word.removesuffix("=")
        )
        moves = (
            cs.base_dest is not None and cs.dest_of(spelling) == cs.base_dest
        )
        typed_onto.append(
            Attached(
                slot,
                option,
                value,
                base if moves else cwd,
                kind or cs.kind_of[spelling],
            )
        )

    i = 0
    end_of_flags = False
    clap = spec.usage_style is UsageStyle.CLAP
    unzip = builtin and cmd_name == "unzip"
    unzip_exclusions = False
    # The letters of a cluster after one getopt refused, which a program
    # that reads past a refusal reads on as a cluster of their own in the
    # same word (`du -ydx` refuses y, then the depth x).
    cluster_rest: str | None = None

    while i < len(scan_argv):
        tok = cluster_rest if cluster_rest is not None else scan_argv[i]
        cluster_rest = None
        # Keep option words literal: the shape heuristic would treat
        # `-o/data/out` as a relative path. Synthesized tar flags mark the
        # original cluster here; values and operands receive their own kinds.
        word_kinds[scan_origins[i]] = "str"
        scanned[scan_origins[i]] = True

        # After the archive, Info-ZIP reads only the first -x and
        # -d[DIR] as options. Other dash words are member patterns.
        if end_of_flags or (
            unzip
            and raw_args
            and (unzip_exclusions or tok != "-x")
            and ("-d" in flags or not tok.startswith("-d"))
        ):
            record_operand(tok)
            i += 1
            continue

        if unzip and raw_args and tok == "-x":
            unzip_exclusions = True

        if tok in spelled_words:
            flags.occurrences.append((constants.SPELLED, tok))

        if tok == "--":
            end_of_flags = True
            i += 1
            continue

        if (
            clap
            and i + 1 < len(scan_argv)
            and scan_argv[i + 1].startswith("-")
            and scan_argv[i + 1] != "-"
            and (tok in cs.long_value_spellings or tok in cs.value_spellings)
            and not _accepts_negative_number(cs, tok, scan_argv[i + 1])
        ):
            following = scan_argv[i + 1]
            option = (
                following.partition("=")[0]
                if following.startswith("--")
                else following[:2]
            )
            if option not in cs.dest and option not in ("--", "-h"):
                i += 1
                continue
            needs_value_options.append(tok)
            refusals.refuse("needs_value")
            break

        if tok.startswith("--"):
            if outside_sole_argument:
                # Outside gnulib's one-argument window the program has no
                # long options to recognize, so the word is an operand
                # whether or not it is declared: `expr --help x` is a
                # syntax error on `x`, not a help request.
                record_operand(tok)
                i += 1
                continue
            # getopt_long: an exact spelling always wins; otherwise an
            # unambiguous prefix expands to its declared spelling
            # (grep --rec) and an ambiguous one is refused with every
            # possibility. A program with no long-option parser keeps
            # exact-only matching: its unknown dash tokens are operands,
            # not typos. expr inside its window is a real getopt_long
            # call, so `expr --h` does resolve to --help.
            eq = -1 if whole_words else tok.find("=")
            typed = tok if eq == -1 else tok[:eq]
            spelling = typed
            if typed not in cs.dest and abbreviations is not None:
                resolved = expand_git_long(abbreviations, typed)
                if isinstance(resolved, tuple):
                    ambiguous_options.append((tok, resolved))
                    refusals.refuse("ambiguous")
                    i += 1
                    continue
                if resolved is not None and resolved in cs.dest:
                    spelling = resolved
            elif typed not in cs.dest and long_table is not None:
                # The program's own table decides, since a prefix of an
                # option mirage never declared is still ambiguous.
                found = expand_table_long(long_table, typed)
                if len(found) > 1:
                    ambiguous_options.append((tok, found))
                    refusals.refuse("ambiguous")
                    i += 1
                    continue
                if found:
                    group = next(
                        (g for g in long_table if g[0] == found[0]), ()
                    )
                    spelling = next(
                        (name for name in group if name in cs.dest), typed
                    )
            elif (
                typed not in cs.dest
                and not no_long_option_parser
                and spec.allow_abbrev
            ):
                expansions = expand_long(cs, typed, synonyms)
                if len(expansions) == 1:
                    spelling = expansions[0]
                elif len(expansions) > 1:
                    # glibc names the word as typed, `=value` and all
                    # (`ls: option '--re=x' is ambiguous`).
                    ambiguous_options.append((tok, expansions))
                    refusals.refuse("ambiguous")
                    i += 1
                    continue
            etok = spelling if eq == -1 else spelling + tok[eq:]
            arity = cs.nargs_by_dest.get(cs.dest_of(spelling))
            if spelling in cs.variadic_spellings:
                stop = i + 1
                if (
                    eq == -1
                    and stop < len(scan_argv)
                    and scan_argv[stop] != "--"
                ):
                    stop += 1
                while (
                    stop < len(scan_argv)
                    and not scan_argv[stop].startswith("--")
                    and scan_argv[stop] not in cs.dest
                ):
                    stop += 1
                detached = stop - i - 1
                if eq != -1:
                    i += record_values(spelling, detached + 1, tok[eq + 1 :])
                elif detached:
                    i += record_values(spelling, detached)
                else:
                    needs_value_options.append(spelling)
                    refusals.refuse("needs_value")
                    i += 1
            elif etok in cs.long_bool_spellings:
                if (
                    etok in cs.detached_optional_spellings
                    and i + 1 < len(scan_argv)
                    and (
                        spec.usage_style is UsageStyle.COBRA
                        or not scan_argv[i + 1].startswith("-")
                        or scan_argv[i + 1] == "-"
                        or constants.NEGATIVE_NUMBER.match(scan_argv[i + 1])
                    )
                ):
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        etok,
                        scan_argv[i + 1],
                    )
                    word_kinds[scan_origins[i + 1]] = cs.kind_of[etok]
                    i += 2
                else:
                    _set_bool_flag(flags, cs, etok)
                    i += 1
            elif arity == 1 and eq != -1:
                i += record_values(spelling, arity, tok[eq + 1 :])
            elif arity is not None and eq == -1 and i + arity < len(scan_argv):
                i += record_values(spelling, arity)
            elif (
                arity is None
                and etok in cs.long_value_spellings
                and i + 1 < len(scan_argv)
            ):
                _set_value_flag(
                    flags,
                    refusals,
                    cs,
                    word_choice_dests,
                    etok,
                    scan_argv[i + 1],
                )
                word_kinds[scan_origins[i + 1]] = cs.kind_of[etok]
                if cs.dest_of(etok) == cs.base_dest:
                    word_bases[scan_origins[i + 1]] = base
                base = _rebase(flags, cs, etok, scan_argv[i + 1], base)
                i += 2
            elif arity is not None:
                if eq == -1:
                    if not refused_on_tape(spelling):
                        needs_value_options.append(spelling)
                        refusals.refuse("needs_value")
                elif not refused_on_tape(tok):
                    # Multi-value options have no `=` form (jq refuses
                    # `--arg=name` as an unknown option).
                    invalid_options.append(tok)
                    refusals.refuse("invalid")
                i += 1
            else:
                if eq != -1 and (
                    spelling in cs.long_value_spellings
                    or spelling in cs.long_optional_spellings
                ):
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        spelling,
                        tok[eq + 1 :],
                    )
                    record_attached(spelling, tok[eq + 1 :])
                    base = _rebase(flags, cs, spelling, tok[eq + 1 :], base)
                elif etok in cs.long_value_spellings:
                    # Declared value flag at end of line with no argument.
                    if not refused_on_tape(etok):
                        needs_value_options.append(etok)
                        refusals.refuse("needs_value")
                elif lenient_dash_operands and not (
                    unknown_is_operand
                    and eq != -1
                    and spelling in cs.long_bool_spellings
                ):
                    # A CLI's pass-through slot takes a word its node does
                    # not know; a flag it declares, handed a value, is
                    # still that flag misused (clap's "unexpected value").
                    record_operand(tok)
                elif eq != -1 and spelling in cs.long_bool_spellings:
                    # A boolean long handed a value. getopt_long knows
                    # the option, so it refuses the VALUE and names the
                    # option without it, which is a different message
                    # from the unrecognized one below (`grep
                    # --byte-offset=2` is "option '--byte-offset'
                    # doesn't allow an argument", not "unrecognized
                    # option '--byte-offset=2'"). Reported as the
                    # CANONICAL spelling plus the typed value, because
                    # GNU names the canonical one even for an
                    # abbreviation -- `grep --byte=2` answers for
                    # --byte-offset -- and because the programs that
                    # word this as an unknown option quote the value
                    # along with it.
                    if not refused_on_tape(tok):
                        invalid_options.append(spelling + tok[eq:])
                        refusals.refuse("unexpected_value")
                elif not refused_on_tape(tok):
                    invalid_options.append(tok)
                    refusals.refuse("invalid")
                i += 1
            continue

        # A dash word with no letter after the dash is an operand to jq
        # (`-1`, `-.`, `- x`), so it falls through to the operands below.
        if (
            tok.startswith("-")
            and len(tok) > 1
            and (not letter_options or constants.DASH_LETTER.match(tok))
        ):
            # xxd stops at the first help or version switch. In `-n -v`,
            # the parser already consumed -v as the value of -n.
            if builtin and cmd_name == "xxd" and tok[1] in "hv":
                _set_bool_flag(flags, cs, tok[:2])
                break
            if negative_numbers and constants.NEGATIVE_NUMBER.match(tok):
                record_operand(tok)
                end_of_flags = True
                i += 1
                continue
            if cs.numeric_dest is not None and NUMERIC_SHORT.match(tok):
                if isinstance(flags, FlagBag):
                    flags.occurrences.append((cs.numeric_dest, tok[1:]))
                flags[cs.numeric_dest] = tok[1:]
                i += 1
                continue
            # A word the spec declares whole is that option, never a
            # shorter one with the rest attached as its value: pdftotext's
            # -layout is not -l given "ayout".
            whole = tok in cs.bool_spellings or tok in cs.value_spellings
            matched_optional = False
            for vf in cs.attach_spellings:
                if tok.startswith(vf) and len(tok) > len(vf) and not whole:
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        vf,
                        tok[len(vf) :],
                    )
                    record_attached(vf, tok[len(vf) :])
                    base = _rebase(flags, cs, vf, tok[len(vf) :], base)
                    i += 1
                    matched_optional = True
                    break
            if matched_optional:
                continue
            matched_value = False
            for vf in cs.value_spellings:
                arity = cs.nargs_by_dest.get(cs.dest_of(vf))
                if (
                    arity is not None
                    and tok.startswith(vf)
                    and (tok == vf or not whole)
                ):
                    fixed_attached = tok[len(vf) :]
                    remaining = arity - bool(fixed_attached)
                    if i + remaining < len(scan_argv):
                        i += record_values(vf, arity, fixed_attached or None)
                    else:
                        needs_value_options.append(vf[1:])
                        refusals.refuse("needs_value")
                        i += 1
                    matched_value = True
                    break
                if tok == vf and i + 1 < len(scan_argv):
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        vf,
                        scan_argv[i + 1],
                    )
                    word_kinds[scan_origins[i + 1]] = cs.kind_of[vf]
                    if cs.dest_of(vf) == cs.base_dest:
                        word_bases[scan_origins[i + 1]] = base
                    base = _rebase(flags, cs, vf, scan_argv[i + 1], base)
                    i += 2
                    matched_value = True
                    break
                if tok.startswith(vf) and len(tok) > len(vf) and not whole:
                    attached_value = _attached(tok[len(vf) :], equals_values)
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        vf,
                        attached_value,
                    )
                    record_attached(vf, attached_value)
                    base = _rebase(flags, cs, vf, attached_value, base)
                    i += 1
                    matched_value = True
                    break
            if matched_value:
                continue

            if tok in cs.bool_spellings:
                if (
                    tok in cs.detached_optional_spellings
                    and i + 1 < len(scan_argv)
                    and (
                        not scan_argv[i + 1].startswith("-")
                        or scan_argv[i + 1] == "-"
                        or constants.NEGATIVE_NUMBER.match(scan_argv[i + 1])
                    )
                ):
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        tok,
                        scan_argv[i + 1],
                    )
                    word_kinds[scan_origins[i + 1]] = cs.kind_of[tok]
                    i += 2
                else:
                    _set_bool_flag(flags, cs, tok)
                    i += 1
                continue

            count_dest = cs.numeric_dest if digit_options else None
            digit_cluster = (
                _match_digit_cluster(tok, cs)
                if count_dest is not None
                else None
            )
            if count_dest is not None and digit_cluster is not None:
                cluster_bools, digits, rest = digit_cluster
                for name in cluster_bools:
                    _set_bool_flag(flags, cs, name)
                if isinstance(flags, FlagBag):
                    flags.occurrences.append((count_dest, digits))
                flags.pop(count_dest, None)
                flags[count_dest] = digits
                if rest is None:
                    i += 1
                    continue
                tok = rest

            all_bool = True
            for ch in tok[1:]:
                if (
                    f"-{ch}" not in cs.bool_spellings
                    or f"-{ch}" in cs.detached_optional_spellings
                ):
                    all_bool = False
                    break
            if all_bool and len(tok) > 1:
                for ch in tok[1:]:
                    _set_bool_flag(flags, cs, f"-{ch}")
                i += 1
                continue

            # A missing value leaves the exact option intact (xxd -cols).
            mixed = None if whole else _match_mixed_cluster(tok, cs)
            if mixed is not None:
                cluster_bools, vflag, attached = mixed
                # Git's revision walker only reads -n at the start of a word.
                if (
                    abbreviations is not None
                    and vflag == "-n"
                    and cs.numeric_dest == "--max-count"
                ):
                    record_operand(tok)
                    i += 1
                    continue
                arity = cs.nargs_by_dest.get(cs.dest_of(vflag))
                if arity is not None:
                    remaining = arity - (attached is not None)
                    for name in cluster_bools:
                        _set_bool_flag(flags, cs, name)
                    if i + remaining < len(scan_argv):
                        i += record_values(vflag, arity, attached)
                    else:
                        needs_value_options.append(vflag[1:])
                        refusals.refuse("needs_value")
                        i += 1
                    continue
                if (
                    vflag in cs.detached_optional_spellings
                    and attached is None
                    and (
                        i + 1 >= len(scan_argv)
                        or (
                            scan_argv[i + 1].startswith("-")
                            and scan_argv[i + 1] != "-"
                            and not constants.NEGATIVE_NUMBER.match(
                                scan_argv[i + 1]
                            )
                        )
                    )
                ):
                    for name in (*cluster_bools, vflag):
                        _set_bool_flag(flags, cs, name)
                    i += 1
                    continue
                if attached is not None:
                    attached = _attached(attached, equals_values)
                    for name in cluster_bools:
                        _set_bool_flag(flags, cs, name)
                    _set_value_flag(
                        flags, refusals, cs, word_choice_dests, vflag, attached
                    )
                    record_attached(vflag, attached)
                    base = _rebase(flags, cs, vflag, attached, base)
                    i += 1
                    continue
                if i + 1 < len(scan_argv):
                    for name in cluster_bools:
                        _set_bool_flag(flags, cs, name)
                    _set_value_flag(
                        flags,
                        refusals,
                        cs,
                        word_choice_dests,
                        vflag,
                        scan_argv[i + 1],
                    )
                    word_kinds[scan_origins[i + 1]] = cs.kind_of[vflag]
                    if cs.dest_of(vflag) == cs.base_dest:
                        word_bases[scan_origins[i + 1]] = base
                    base = _rebase(flags, cs, vflag, scan_argv[i + 1], base)
                    i += 2
                    continue

            # Git and unzip pass unknown words through, but a known
            # switch at the end of the line still requires its value.
            if (tok in cs.value_spellings or mixed is not None) and (
                not lenient_dash_operands or abbreviations is not None or unzip
            ):
                # A declared value flag (alone or ending a cluster) with no
                # argument left on the line. GNU reports the flag character.
                if tok in cs.value_spellings:
                    needy = tok[1:]
                else:
                    assert mixed is not None
                    needy = mixed[1][1:]
                    # getopt reads the cluster's letters in turn, so a
                    # program checking its own options sees them first.
                    for name in mixed[0]:
                        _set_bool_flag(flags, cs, name)
                if not refused_on_tape(f"-{needy}"):
                    needs_value_options.append(needy)
                    refusals.refuse("needs_value")
            elif lenient_dash_operands or (
                not builtin and not clap and NUMERIC_SHORT.match(tok)
            ):
                record_operand(tok)
            else:
                # GNU reports the first offending character, not the token.
                at = next(
                    (
                        at
                        for at, ch in enumerate(tok[1:], 1)
                        if f"-{ch}" not in cs.bool_spellings
                        and f"-{ch}" not in cs.value_spellings
                    ),
                    1,
                )
                bad = tok[at]
                # The letters before it are read first, so jq's `-hx` is
                # help and sort's `-cCx` refuses `-cC`.
                for ch in tok[1:at]:
                    if f"-{ch}" in cs.bool_spellings:
                        _set_bool_flag(flags, cs, f"-{ch}")
                if not refused_on_tape(f"-{bad}"):
                    invalid_options.append(bad)
                    refusals.refuse("invalid")
                rest = tok[at + 1 :] if reads_on else ""
                # A dash inside a cluster is a letter getopt refuses
                # too, never the start of a long option (`du -y-`).
                while rest.startswith("-"):
                    invalid_options.append("-")
                    refusals.refuse("invalid")
                    rest = rest[1:]
                if rest:
                    cluster_rest = f"-{rest}"
                    continue
            i += 1
            continue

        record_operand(tok)
        # argparse's REMAINDER: the first operand ends option parsing,
        # so a script's own flags reach the script instead of being read
        # as the interpreter's.
        if cs.remainder:
            end_of_flags = True
        i += 1

    # Snapshot before defaults land, because "typed" and "present" stop
    # being the same set one line below. A dialect that echoes the
    # options a line carried (clap's missing-argument usage) needs the
    # former, and dict order is the order they were scanned in.
    typed_dests = list(flags)

    # An option's declared variable lands exactly where a default does,
    # so it gets the same coercion, the same choices test, the same PATH
    # resolution and the same required credit. Filling it after the
    # parse instead would leave an int unchecked and a path a bare
    # string. It goes in ahead of the defaults because it outranks one,
    # it yields to anything the line typed, and it lands below the
    # snapshot because clap's usage line distinguishes an option the
    # line carried from one the environment supplied.
    env_dests: list[str] = []
    for dest_name, variable in cs.env_by_dest.items():
        if dest_name in flags:
            continue
        supplied = env.get(variable) if env else None
        if not supplied:
            continue
        env_dests.append(dest_name)
        if dest_name in cs.multiple_dests:
            flags[dest_name] = [supplied]
        else:
            flags[dest_name] = supplied

    # Declared defaults land as if typed, before choices/required checks
    # and before PATH/TEXT flag-value collection, so a PATH default
    # resolves and routes and a default always satisfies required. A
    # multiple dest holds lists, so its default is a one-element list.
    for dest_name, default in cs.defaults.items():
        if dest_name not in flags:
            if dest_name in cs.multiple_dests:
                flags[dest_name] = [default]
            else:
                flags[dest_name] = default

    # Every typed value was checked as it was read; what a default or
    # the environment filled in afterwards is checked here. A word-choice
    # dest canonicalizes here too, so a default spelled as a prefix
    # reaches the command as the candidate it names.
    checked = dict.fromkeys(
        [*cs.int_dests, *cs.float_dests, *cs.choices_by_dest]
    )
    for dest_name in checked:
        if dest_name in typed_dests:
            continue
        values = _bag_values(flags, dest_name)
        stored = [
            _check_value(refusals, cs, word_choice_dests, dest_name, part)
            for part in values
        ]
        if stored and stored != values:
            flags[dest_name] = (
                stored if isinstance(flags.get(dest_name), list) else stored[0]
            )

    missing_required_options = [
        dest_name for dest_name in cs.required_dests if dest_name not in flags
    ]

    # A required slot the line left empty. Counted against the surviving
    # slots rather than the declared ones, so a flag standing in for a
    # slot (provided_by) satisfies it the same way a word would.
    slots = [
        op
        for op in cs.positional
        if not any(cs.dest_of(name) in flags for name in op.provided_by)
    ]
    required = sum(positional_required(op) for op in slots) + (
        cs.rest is not None and positional_required(cs.rest)
    )
    # An optional slot can consume only words not needed by required slots.
    supplying: list[Argument] = []
    for op in slots:
        if positional_required(op):
            required -= 1
        elif len(raw_args) - len(supplying) <= required:
            continue
        supplying.append(op)
    positional = tuple(op.type for op in supplying)
    missing_required_operands = [
        positional_name(op) or ARG_PLACEHOLDER
        for index, op in enumerate(supplying)
        if positional_required(op) and len(raw_args) <= index
    ]
    if (
        cs.rest is not None
        and positional_required(cs.rest)
        and len(raw_args) <= len(supplying)
    ):
        missing_required_operands.append(
            positional_name(cs.rest) or ARG_PLACEHOLDER
        )

    # A flag can turn the rest slot textual for this line only: tar's -x
    # makes every operand a member name rather than a file, and jq's
    # --args makes the operands typed after it positional strings rather
    # than input files. Only classification moves: unknown dash tokens stay
    # as strict as the declared kind makes them.
    text_from = (
        _first_text_operand(flags, cs, cs.rest.text_when, in_order_operands)
        if cs.rest is not None
        else None
    )

    # Overflow operands past the declared positional slots pass through
    # classified like the last slot (TEXT when there is none), so a
    # fixed-arity command receives them and raises its own extra-operand
    # UsageError (#452). The parser classifies, it never drops or raises.
    overflow_kind = positional[-1] if positional else "str"

    stdin_script = (
        cmd_name in constants.STDIN_SCRIPT_COMMANDS
        and is_builtin_grammar(cmd_name, spec)
    )
    classified: list[tuple[str, ValueType]] = []
    raw_operands: list[tuple[str, ValueType]] = []
    for j, arg in enumerate(raw_args):
        slot = supplying[j] if j < len(supplying) else cs.rest
        if slot is not None and arg not in spec.ignore_tokens:
            _check_value(refusals, cs, frozenset(), slot.names[0], arg)
        kind: ValueType
        if arg in spec.ignore_tokens:
            # Expression syntax, never an operand of the declared kind:
            # `find /d \( -name x \)` would otherwise classify "(" and
            # ")" as PATH operands, giving find two phantom start points
            # (`/(`, `/)`) on top of the real one.
            kind = "str"
        elif j < len(positional):
            kind = positional[j]
        elif text_from is not None and j >= text_from:
            kind = "str"
        elif cs.rest_kind is not None:
            kind = cs.rest_kind
        else:
            kind = overflow_kind
        if stdin_script and kind == "path" and arg == "-":
            kind = "str"
        if kind == "path":
            # Against the base an operand_base option left in effect at
            # this position, which is the session cwd for every command
            # that declares none.
            classified.append((resolve_path(arg, raw_bases[j]), "path"))
            raw_operands.append((arg, "path"))
            if raw_bases[j] != cwd:
                word_bases[raw_indices[j]] = raw_bases[j]
        else:
            classified.append((arg, kind))
            raw_operands.append((arg, kind))
        word_kinds[raw_indices[j]] = kind

    raw_path_flags: dict[str, ParsedFlagValue] = {}
    path_flag_values: list[str] = []
    for flag_name, kind in cs.kind_by_dest.items():
        if kind != "path" or flag_name not in flags:
            continue
        value = flags[flag_name]
        raw_path_flags[flag_kwarg_name(flag_name)] = value
        if isinstance(value, list) and flag_name in cs.value_types_by_dest:
            kinds = cs.value_types_by_dest[flag_name]
            paired = [
                resolve_path(part, cwd)
                if kinds[index % len(kinds)] == "path"
                else part
                for index, part in enumerate(value)
            ]
            flags[flag_name] = paired
            path_flag_values.extend(
                part
                for index, part in enumerate(paired)
                if kinds[index % len(kinds)] == "path"
            )
        elif isinstance(value, list):
            resolved_list = [
                "-"
                if part == "-"
                and cmd_name in ("grep", "rg", "sed", "awk")
                and flag_name in ("-f", "--file")
                else resolve_path(part, cwd)
                for part in value
            ]
            flags[flag_name] = resolved_list
            path_flag_values.extend(resolved_list)
        elif isinstance(value, str):
            if (
                value == "-"
                and constants.STDOUT_DASH_OPTIONS.get(cmd_name) == flag_name
            ):
                continue
            resolved = resolve_path(value, cwd)
            flags[flag_name] = resolved
            path_flag_values.append(resolved)

    text_flag_values: list[str] = []
    for flag_name, kind in cs.kind_by_dest.items():
        if kind == "path" or flag_name not in flags:
            continue
        value = flags[flag_name]
        if isinstance(value, list):
            text_flag_values.extend(value)
        elif isinstance(value, str):
            text_flag_values.append(value)

    flags.occurrences = [
        (
            name,
            resolve_path(value, cwd)
            if cs.kind_by_dest.get(name) == "path"
            and isinstance(value, str)
            and not (
                value == "-"
                and constants.STDOUT_DASH_OPTIONS.get(cmd_name) == name
            )
            else value,
        )
        for name, value in flags.occurrences
    ]
    operand_slots = set(raw_indices)
    word_roles: list[WordKind | None] = [
        WordKind.OPERAND
        if slot in operand_slots
        else WordKind.OPTION
        if scanned[slot]
        else WordKind.VALUE
        if word_kinds[slot] is not None
        else None
        for slot in range(len(argv))
    ]
    supplied_path_values: list[str] = []
    for name, kind in cs.kind_by_dest.items():
        if kind != "path" or name not in flags or name in typed_dests:
            continue
        value = flags[name]
        parts = value if isinstance(value, list) else [value]
        types = cs.value_types_by_dest.get(name, ("path",))
        supplied_path_values += [
            part
            for index, part in enumerate(parts)
            if isinstance(part, str)
            and part != "-"
            and types[index % len(types)] == "path"
        ]
    parsed = ParsedArgs(
        flags=flags,
        args=classified,
        raw_path_flags=raw_path_flags,
        path_flag_values=path_flag_values,
        raw_operands=raw_operands,
        text_flag_values=text_flag_values,
        word_kinds=word_kinds,
        word_bases=word_bases,
        word_roles=word_roles,
        attached=typed_onto,
        supplied_path_values=supplied_path_values,
        invalid_options=invalid_options,
        ambiguous_options=ambiguous_options,
        option_error_kinds=option_error_kinds,
        refused_at=refusals.at,
        needs_value_options=needs_value_options,
        invalid_value_options=refusals.values,
        ambiguous_value_options=refusals.ambiguous_values,
        invalid_int_options=refusals.ints,
        invalid_float_options=refusals.floats,
        missing_required_options=missing_required_options,
        missing_required_operands=missing_required_operands,
        typed_dests=typed_dests,
        env_dests=env_dests,
        old_option_needs_value=old.needs_value if old is not None else None,
        old_option_refusal=old.refusal if old is not None else None,
        builtin=builtin,
    )
    if parses is not None:
        if len(parses) >= PARSES_KEPT:
            parses.clear()
        parses[key] = parsed
    return parsed


def word_paths(
    parsed: ParsedArgs, argv: Sequence[str], cwd: str, *, operands: bool
) -> list[PathSpec | None]:
    """The path each word of a parsed line names, aligned with argv.

    A PATH value or operand resolves against its word's base and an
    attached value lands on its option word. An empty value names no
    file, nor does a ``-`` operand (standard input); an option's ``-``
    resolves like any other value, since only some commands read it as
    standard input (``cp -t -`` copies into a directory named ``-``).
    Built on demand, because
    every line is parsed and only a reader of its words needs this, and
    operands only when asked, because a builtin's operand paths come
    from the classifier and a line can carry many thousands of them.

    Args:
        parsed (ParsedArgs): the parse of ``argv``.
        argv (Sequence[str]): the words the parse read.
        cwd (str): the working directory they were read under.
        operands (bool): whether a path operand gets its path too, or
            only the options' values.
    """
    skip = (
        {WordKind.OPTION} if operands else {WordKind.OPTION, WordKind.OPERAND}
    )
    typed = [
        (slot, word, parsed.word_bases[slot] or cwd)
        for slot, word in enumerate(argv)
        if parsed.word_kinds[slot] == "path"
        and parsed.word_roles[slot] not in skip
    ]
    paths: list[PathSpec | None] = [None] * len(argv)
    attached = [
        (a.slot, a.value, a.base) for a in parsed.attached if a.kind == "path"
    ]
    for slot, value, against in (*typed, *attached):
        stdin = value == "-" and parsed.word_roles[slot] is WordKind.OPERAND
        if value != "" and not stdin:
            paths[slot] = PathSpec.from_str_path(value, cwd=against)
    return paths


def parse_to_kwargs(parsed: ParsedArgs) -> dict[str, ParsedFlagValue]:
    result: FlagBag[ParsedFlagValue] = FlagBag()
    if isinstance(parsed.flags, FlagBag):
        result.occurrences = [
            (flag_kwarg_name(name), value)
            for name, value in parsed.flags.occurrences
        ]
    for key, value in parsed.flags.items():
        result[flag_kwarg_name(key)] = value
    return result
