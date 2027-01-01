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
from functools import partial

from mirage.commands.spec import constants
from mirage.commands.spec.builtins import is_builtin_grammar
from mirage.commands.spec.checks import check_value
from mirage.commands.spec.compile import (
    CompiledSpec,
    compile_spec,
    positional_name,
    positional_required,
)
from mirage.commands.spec.constants import (
    ARG_PLACEHOLDER,
    PARSE_KEPT_CHARS,
    PARSES_KEPT,
    flag_kwarg_name,
)
from mirage.commands.spec.flag_view import FlagBag
from mirage.commands.spec.oldstyle import (
    expand_obsolete_count,
    expand_old_style,
)
from mirage.commands.spec.scan import Scan
from mirage.commands.spec.types import (
    Argument,
    Attached,
    CommandSpec,
    ParsedFlagValue,
    ValueType,
    WordKind,
)
from mirage.commands.spec.word_choice import WordChoices
from mirage.types import LineFacts, PathSpec
from mirage.utils.path import resolve_path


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
    fresh = partial(
        _parse_line,
        spec,
        cs,
        argv,
        cwd,
        cmd_name,
        env,
        unknown_is_operand,
        abbreviations,
    )
    if sum(map(len, argv)) > PARSE_KEPT_CHARS:
        return fresh()
    key: Hashable = (
        tuple(argv),
        cwd,
        cmd_name,
        unknown_is_operand,
        None if abbreviations is None else tuple(abbreviations),
        tuple(env.get(v) if env else None for v in cs.env_by_dest.values()),
    )
    parses: dict[Hashable, ParsedArgs] | None = spec.__dict__.get("_parses")
    if parses is None:
        parses = {}
        object.__setattr__(spec, "_parses", parses)
    kept = parses.get(key)
    if kept is None:
        kept = fresh()
        if len(parses) >= PARSES_KEPT:
            parses.clear()
        parses[key] = kept
    return kept


def _parse_line(
    spec: CommandSpec,
    cs: CompiledSpec,
    argv: list[str],
    cwd: str,
    cmd_name: str,
    env: Mapping[str, str] | None,
    unknown_is_operand: bool,
    abbreviations: Sequence[str] | None,
) -> ParsedArgs:
    """One parse, read afresh (``parse_command``).

    Args:
        spec (CommandSpec): the grammar to read the line against.
        cs (CompiledSpec): its compiled tables.
        argv (list[str]): the words after the command name.
        cwd (str): directory a relative path operand resolves against.
        cmd_name (str): the program name.
        env (Mapping[str, str] | None): the session environment.
        unknown_is_operand (bool): whether another parser reads this line
            after mirage.
        abbreviations (Sequence[str] | None): that parser's long options.
    """
    builtin = is_builtin_grammar(cmd_name, spec)
    # tar's old option style is expanded before anything else reads the line,
    # so classification, routing and dispatch all scan the same dashed words.
    old = (
        expand_old_style(cs, argv)
        if spec.old_option_style
        else expand_obsolete_count(cmd_name, argv)
        if builtin and cmd_name in constants.OBSOLETE_COUNTS
        else None
    )
    scan = Scan(
        spec,
        cs,
        argv,
        old,
        cwd,
        cmd_name if builtin and not unknown_is_operand else "",
        unknown_is_operand,
        abbreviations,
    )
    scan.run()
    flags = scan.flags
    # Snapshot before defaults land, because "typed" and "present" stop
    # being the same set one line below. A dialect that echoes the
    # options a line carried (clap's missing-argument usage) needs the
    # former, and dict order is the order they were scanned in.
    typed_dests = list(flags)
    env_dests = _fill_absent(flags, cs, env)
    _check_filled(scan, typed_dests)
    slots = _supplied_slots(cs, flags, len(scan.raw_args), scan.program)
    args = _classify_operands(
        scan, slots, builtin and cmd_name in constants.STDIN_SCRIPT_COMMANDS
    )
    raw_path_flags = {
        flag_kwarg_name(name): flags[name]
        for name, kind in cs.kind_by_dest.items()
        if kind == "path" and name in flags
    }
    path_flag_values = _resolve_path_flags(flags, cs, cwd, cmd_name)
    refusals = scan.refusals
    return ParsedArgs(
        flags=flags,
        args=args,
        raw_path_flags=raw_path_flags,
        path_flag_values=path_flag_values,
        raw_operands=[
            (word, kind)
            for word, (_, kind) in zip(scan.raw_args, args, strict=True)
        ],
        text_flag_values=[
            part
            for name, kind in cs.kind_by_dest.items()
            if kind != "path"
            for part in _bag_values(flags, name)
        ],
        word_kinds=scan.word_kinds,
        word_bases=scan.word_bases,
        word_roles=_word_roles(scan),
        attached=scan.attached,
        supplied_path_values=_supplied_paths(flags, cs, typed_dests),
        invalid_options=scan.invalid_options,
        ambiguous_options=scan.ambiguous_options,
        option_error_kinds=refusals.kinds,
        refused_at=refusals.at,
        needs_value_options=scan.needs_value_options,
        invalid_value_options=refusals.values,
        ambiguous_value_options=refusals.ambiguous_values,
        invalid_int_options=refusals.ints,
        invalid_float_options=refusals.floats,
        missing_required_options=[
            name for name in cs.required_dests if name not in flags
        ],
        missing_required_operands=_missing_operands(
            cs, slots, len(scan.raw_args)
        ),
        typed_dests=typed_dests,
        env_dests=env_dests,
        old_option_needs_value=old.needs_value if old is not None else None,
        old_option_refusal=old.refusal if old is not None else None,
        builtin=builtin,
    )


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


def _fill_absent(
    flags: FlagBag[ParsedFlagValue],
    cs: CompiledSpec,
    env: Mapping[str, str] | None,
) -> list[str]:
    """Fill the options the line left out from the variables they declare,
    then from their defaults, and return the dests a variable filled.

    Both land as if typed, before the choices and required checks and before
    PATH values are resolved, so a PATH default routes and a default always
    satisfies required. A variable goes in first because it outranks a
    default. A multiple dest holds lists, so what fills it is a one-element
    list.

    Args:
        flags (FlagBag[ParsedFlagValue]): the parsed flag bag.
        cs (CompiledSpec): compiled spec tables.
        env (Mapping[str, str] | None): the session environment.
    """
    supplied = {
        name: value
        for name, variable in cs.env_by_dest.items()
        if name not in flags and (value := env.get(variable) if env else None)
    }
    for name, value in [*supplied.items(), *cs.defaults.items()]:
        if name not in flags:
            flags[name] = [value] if name in cs.multiple_dests else value
    return list(supplied)


def _check_filled(scan: Scan, typed_dests: list[str]) -> None:
    """Check what a default or the environment filled in; every typed value
    was checked as it was read.

    A word-choice dest canonicalizes here too, so a default spelled as a
    prefix reaches the command as the candidate it names.

    Args:
        scan (Scan): the line's scan.
        typed_dests (list[str]): the dests the line typed.
    """
    cs, flags = scan.cs, scan.flags
    for name in dict.fromkeys(
        [*cs.int_dests, *cs.float_dests, *cs.choices_by_dest]
    ):
        if name in typed_dests:
            continue
        values = _bag_values(flags, name)
        stored = [
            check_value(scan.refusals, cs, scan.word_choice_dests, name, part)
            for part in values
        ]
        if stored != values:
            flags[name] = (
                stored if isinstance(flags.get(name), list) else stored[0]
            )


def _supplied_slots(
    cs: CompiledSpec,
    flags: Mapping[str, ParsedFlagValue],
    count: int,
    program: str,
) -> list[Argument]:
    """The operand slots this line's operands go to, in order. A flag that
    stands in for a slot (``provided_by``) leaves it out, one of a program's
    ``MODE_OPTIONS`` only as the last of them typed, and an optional slot
    takes only a word no required slot needs.

    Args:
        cs (CompiledSpec): compiled spec tables.
        flags (Mapping[str, ParsedFlagValue]): the parsed flag bag.
        count (int): how many operands the line carries.
        program (str): the builtin whose own grammar this is, else empty.
    """
    modes = {cs.dest_of(n) for n in constants.MODE_OPTIONS.get(program, ())}
    overridden = [name for name in flags if name in modes][:-1]
    slots = [
        op
        for op in cs.positional
        if not any(
            (dest := cs.dest_of(name)) in flags and dest not in overridden
            for name in op.provided_by
        )
    ]
    required = sum(positional_required(op) for op in slots) + (
        cs.rest is not None and positional_required(cs.rest)
    )
    supplied: list[Argument] = []
    for op in slots:
        if positional_required(op):
            required -= 1
        elif count - len(supplied) <= required:
            continue
        supplied.append(op)
    return supplied


def _missing_operands(
    cs: CompiledSpec, slots: list[Argument], count: int
) -> list[str]:
    """The required slots the line left empty, by display name.

    Args:
        cs (CompiledSpec): compiled spec tables.
        slots (list[Argument]): the slots its operands go to.
        count (int): how many operands the line carries.
    """
    rest = [] if cs.rest is None else [cs.rest]
    return [
        positional_name(op) or ARG_PLACEHOLDER
        for index, op in enumerate([*slots, *rest])
        if positional_required(op) and count <= index
    ]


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


def _classify_operands(
    scan: Scan, slots: list[Argument], stdin_script: bool
) -> list[tuple[str, ValueType]]:
    """Each operand with its kind, a path resolved against the base an
    ``operand_base`` option left in effect where it stood.

    Overflow operands past the declared slots pass through classified like
    the last slot (TEXT when there is none), so a fixed-arity command
    receives them and raises its own extra-operand UsageError (#452). The
    parser classifies, it never drops or raises.

    Args:
        scan (Scan): the line's scan, whose word tables take each operand's
            kind and base.
        slots (list[Argument]): the slots the operands go to.
        stdin_script (bool): whether a lone ``-`` is standard input, which
            names no path.
    """
    cs = scan.cs
    # A flag can turn the rest slot textual for this line only: tar's -x
    # makes every operand a member name rather than a file, and jq's
    # --args makes the operands typed after it positional strings rather
    # than input files. Only classification moves: unknown dash tokens stay
    # as strict as the declared kind makes them.
    text_from = (
        _first_text_operand(
            scan.flags,
            cs,
            cs.rest.text_when,
            scan.program in constants.IN_ORDER_OPERANDS,
        )
        if cs.rest is not None
        else None
    )
    past_slots = cs.rest_kind or (slots[-1].type if slots else "str")
    args: list[tuple[str, ValueType]] = []
    for index, word in enumerate(scan.raw_args):
        slot = slots[index] if index < len(slots) else cs.rest
        # Expression syntax is an operand, which a rule may name, but never
        # one of the declared kind: `find /d \( -name x \) ! -empty` starts
        # at /d alone.
        expression = word in scan.spec.ignore_tokens
        if slot is not None and not expression:
            check_value(scan.refusals, cs, frozenset(), slot.names[0], word)
        kind: ValueType
        if expression:
            kind = "str"
        elif index < len(slots):
            kind = slots[index].type
        elif text_from is not None and index >= text_from:
            kind = "str"
        else:
            kind = past_slots
        if stdin_script and kind == "path" and word == "-":
            kind = "str"
        position = scan.raw_indices[index]
        scan.word_kinds[position] = kind
        if kind == "path":
            base = scan.raw_bases[index]
            args.append((resolve_path(word, base), kind))
            if base != scan.cwd:
                scan.word_bases[position] = base
        else:
            args.append((word, kind))
    return args


def _resolve_path_flags(
    flags: FlagBag[ParsedFlagValue],
    cs: CompiledSpec,
    cwd: str,
    cmd_name: str,
) -> list[str]:
    """Resolve the PATH values in the flag bag and on its tape, and return
    those the bag holds.

    Args:
        flags (FlagBag[ParsedFlagValue]): the parsed flag bag.
        cs (CompiledSpec): compiled spec tables.
        cwd (str): the directory a relative path resolves against.
        cmd_name (str): the command, for the options whose ``-`` is a
            standard stream.
    """
    stdout_dash = constants.STDOUT_DASH_OPTIONS.get(cmd_name)
    path_values: list[str] = []
    for name, kind in cs.kind_by_dest.items():
        value = flags.get(name)
        if kind != "path" or (value == "-" and name == stdout_dash):
            continue
        if isinstance(value, list):
            kinds = cs.value_types_by_dest.get(name, ("path",))
            dash_reads_stdin = cmd_name in (
                "grep",
                "rg",
                "sed",
                "awk",
            ) and name in ("-f", "--file")
            resolved: list[str] = []
            for index, part in enumerate(value):
                if kinds[index % len(kinds)] == "path":
                    if not (part == "-" and dash_reads_stdin):
                        part = resolve_path(part, cwd)
                    path_values.append(part)
                resolved.append(part)
            flags[name] = resolved
        elif isinstance(value, str):
            flags[name] = resolve_path(value, cwd)
            path_values.append(resolve_path(value, cwd))
    flags.occurrences = [
        (
            name,
            resolve_path(value, cwd)
            if cs.kind_by_dest.get(name) == "path"
            and isinstance(value, str)
            and not (value == "-" and name == stdout_dash)
            else value,
        )
        for name, value in flags.occurrences
    ]
    return path_values


def _word_roles(scan: Scan) -> list[WordKind | None]:
    """What each word of the line is: an operand, an option word, an
    option's detached value, or None for one the scan never read.

    Args:
        scan (Scan): the line's scan.
    """
    operands = set(scan.raw_indices)
    return [
        WordKind.OPERAND
        if position in operands
        else WordKind.OPTION
        if scan.scanned[position]
        else WordKind.VALUE
        if kind is not None
        else None
        for position, kind in enumerate(scan.word_kinds)
    ]


def _supplied_paths(
    flags: Mapping[str, ParsedFlagValue],
    cs: CompiledSpec,
    typed_dests: list[str],
) -> list[str]:
    """The PATH values no word typed, which a default or a variable
    supplied.

    Args:
        flags (Mapping[str, ParsedFlagValue]): the flag bag, resolved.
        cs (CompiledSpec): compiled spec tables.
        typed_dests (list[str]): the dests the line typed.
    """
    return [
        part
        for name, kind in cs.kind_by_dest.items()
        if kind == "path" and name not in typed_dests
        for types in [cs.value_types_by_dest.get(name, ("path",))]
        for index, part in enumerate(_bag_values(flags, name))
        if part != "-" and types[index % len(types)] == "path"
    ]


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
