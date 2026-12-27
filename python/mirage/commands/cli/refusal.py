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

from mirage.commands.cli.commander import (
    COMMANDER_EXIT,
    missing_value,
    unknown_option,
)
from mirage.commands.cli.constants import (
    CLAP_EXIT,
    CLICK_EXIT,
    GIT_JOINED_VALUES,
    GIT_LONG_OPTIONS,
    GIT_SYNOPSES,
    GIT_USAGE_GAP,
    GIT_USAGE_WIDTH,
    GIT_WALK_VALUES,
    GIT_WALKERS,
    HELP_EXIT,
    POPPLER_EXIT,
    SHORTLOG_JOINED_VALUES,
    USAGE_EXIT,
)
from mirage.commands.cli.types import GroupedCommand, OptionalCommandRoot
from mirage.commands.spec.compile import (
    argument_dest,
    compile_spec,
    expand_long,
    option_spellings,
    positional_name,
    positional_required,
)
from mirage.commands.spec.constants import OPERAND, flag_kwarg_name
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.help import (
    clap_unexpected_argument,
    operand_slot,
    option_metavar,
    poppler_help,
    usage_line,
)
from mirage.commands.spec.parser import ParsedArgs, parse_command
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    UsageStyle,
    WordKind,
)
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.shell.bytes import encode_text
from mirage.workspace.executor.command.types import ParsedCommand

ARGPARSE_EXIT = 2
LONG_PREFIX = "--"
END_OF_OPTIONS = "--"
NEGATION = "--no-"
HELP_SWITCH = "-h"


def click_parts(
    name: str, spec: CommandSpec
) -> tuple[str, list[tuple[str, str]], list[tuple[str, str]]]:
    """Click usage and rows shared by help and man, as in hf 1.16.4.

    Args:
        name (str): installed program and subcommand path.
        spec (CommandSpec): grammar including the help option.
    """
    compiled = compile_spec(spec)
    usage = [name]
    if compiled.options or spec.add_help:
        usage.append("[OPTIONS]")
    operands: list[tuple[str, str]] = []
    for arg in spec.arguments:
        if arg.names[0].startswith("-"):
            continue
        slot = positional_name(arg)
        required = positional_required(arg)
        if not required:
            slot = f"[{slot}]"
        if arg.nargs in ("+", "*", "REMAINDER"):
            slot += "..."
        usage.append(slot)
        text = arg.help or ""
        if required:
            text = f"{text}  [required]".lstrip()
        operands.append((slot, text))
    if spec.subcommands:
        optional = isinstance(spec, OptionalCommandRoot)
        usage.extend(("[COMMAND]" if optional else "COMMAND", "[ARGS]..."))
    options: list[tuple[str, str]] = []
    for opt in compiled.options:
        label = ", ".join(opt.names)
        if opt.action not in ("store_true", "count"):
            if opt.choices:
                label += " [" + "|".join(opt.choices) + "]"
            else:
                label += " INTEGER" if opt.type == "int" else " TEXT"
        text = opt.help or ""
        if "--help" in opt.names:
            text = "Show this message and exit."
        if opt.default is not None:
            text = f"{text}  [default: {opt.default}]".lstrip()
        options.append((label, text))
    if spec.add_help and "--help" not in compiled.dest:
        options.append(("-h, --help", "Show this message and exit."))
    return "Usage: " + " ".join(usage), operands, options


def click_error(name: str, spec: CommandSpec, message: str) -> str:
    """Click's usage and diagnostic for the invoked command."""
    usage, _, _ = click_parts(name, spec)
    return f"{usage}\nTry '{name} --help' for help.\n\nError: {message}\n"


def click_unknown(
    name: str, spec: CommandSpec, token: str, *, command: bool = False
) -> str:
    """Show hf's available commands or options from the installed tree.

    Args:
        name (str): installed command path.
        spec (CommandSpec): grammar at that path.
        token (str): unknown command or option spelling.
        command (bool): whether the token was a subcommand.
    """
    usage, _, rows = click_parts(name, spec)
    kind = "command" if command else "option"
    if not command:
        token = token.partition("=")[0]
    lines = [
        usage,
        f"Try '{name} --help' for help.",
        "",
        f"Error: No such {kind} '{token}'.",
    ]
    if not command and spec.subcommands and " " not in name:
        return "\n".join(lines) + "\n"
    if spec.subcommands:
        kind = "command"
        rows = sorted(
            (child.name, child.description or "") for child in spec.subcommands
        )
    if rows:
        lines.extend(("", f"Available {kind}s for '{name}':"))
        lines.extend(f"  {label.ljust(30)} {text}" for label, text in rows)
        lines.extend(("", f"Run '{name} --help' for full details."))
    if not command and token.startswith("--"):
        normalized = token.replace("_", "-")
        matches = sorted(
            spelling
            for opt in compile_spec(spec).options
            if any(s.startswith(normalized) for s in opt.names)
            for spelling in opt.names
            if spelling.startswith("--")
        )
        if matches:
            lines.extend(("", f"Did you mean: {', '.join(matches)}?"))
    return "\n".join(lines) + "\n"


def hf_format_refusal(
    name: str, spec: CommandSpec, words: Sequence[str]
) -> str | None:
    """hf 1.16.4 checks output flags before Click handles help or operands.

    Even a repeat of the same flag conflicts, with both spellings intact.

    Args:
        name (str): installed command path.
        spec (CommandSpec): leaf declaring the output formats.
        words (Sequence[str]): arguments after the command path.
    """
    formats = compile_spec(spec).choices_by_dest.get("--format")
    if not formats:
        return None
    first = None
    unknown = None
    args = iter(words)
    for word in args:
        if word == END_OF_OPTIONS:
            break
        flag, equal, value = word.partition("=")
        if flag != "--format" and word not in ("--json", "-q", "--quiet"):
            if word.startswith("-q") and unknown is None:
                unknown = "-q"
            continue
        if first is not None:
            return f"Error: '{first}' and '{flag}' are mutually exclusive.\n"
        first = flag
        if flag == "--format":
            mode = value if equal else next(args, None)
            if mode is None:
                return "Error: Option '--format' requires a value.\n"
            if mode not in formats:
                return (
                    f"Error: Invalid value for '--format': '{mode}'. "
                    f"Valid values: {', '.join(sorted(formats))}.\n"
                )
    return click_unknown(name, spec, unknown) if unknown else None


def _click_leaf_refusal(
    prog: str, spec: CommandSpec, parsed: ParsedCommand | ParsedArgs
) -> str | None:
    kind = next(iter(parsed.option_error_kinds), None)
    if kind == "needs_value" and parsed.needs_value_options:
        option = parsed.needs_value_options[0]
        return f"Error: Option '{option}' requires an argument.\n"
    if kind in ("invalid", "unexpected_value") and parsed.invalid_options:
        token = parsed.invalid_options[0].partition("=")[0]
        if not token.startswith("-"):
            token = f"-{token}"
        if kind == "unexpected_value":
            return f"Error: Option '{token}' does not take a value.\n"
        return click_unknown(prog, spec, token)
    if kind == "int" and parsed.invalid_int_options:
        option, raw = parsed.invalid_int_options[0]
        return click_error(
            prog,
            spec,
            f"Invalid value for '{option}': '{raw}' is not a valid integer.",
        )
    if kind == "value" and parsed.invalid_value_options:
        dest, raw, _ = parsed.invalid_value_options[0]
        for opt in compile_spec(spec).options:
            if dest in opt.names:
                labels = " / ".join(f"'{s}'" for s in opt.names)
                choices = ", ".join(f"'{s}'" for s in opt.choices)
                return click_error(
                    prog,
                    spec,
                    f"Invalid value for {labels}: '{raw}' is not one of {choices}.",
                )
    return None


def git_usage(path: str, spec: CommandSpec) -> str:
    """git's usage block for one verb, as parse-options prints it.

    The synopsis lines come first, the first after ``usage: `` and each
    next one after ``   or: ``, then a blank line, one row per option and
    a closing blank line. The lines are git's own (``GIT_SYNOPSES``); the
    rows are the leaf's spec in git's layout, so the block lists exactly
    the options mirage takes: four spaces, the short and long spellings,
    ``--[no-]`` where the spec declares a long's negation beside it, the
    value's name, then the description from column 26, or under that
    column on a line of its own when the spellings run past it. Pinned
    against git 2.47.3.

    Args:
        path (str): the verb's path under git ("branch", "stash list").
        spec (CommandSpec): the leaf's grammar.
    """
    lines = GIT_SYNOPSES.get(path, (f"git {path}",))
    text = f"usage: {lines[0]}\n" + "".join(
        f"   or: {line}\n" for line in lines[1:]
    )
    if path == "check-ref-format":
        return text
    rows = _git_rows(path, spec)
    if rows:
        text += "\n" + "".join(rows)
    return text + "\n"


def _git_rows(path: str, spec: CommandSpec) -> list[str]:
    """One usage row per option, a negation folded where git folds it.

    git spells a long ``--[no-]name`` where its own table does
    (``GIT_LONG_OPTIONS``), and the row then stands for the plain
    boolean ``--no-name`` mirage declares beside it too. A ``--no-``
    option git lists apart (``--no-merges`` filters rather than
    negates) keeps a row of its own.

    Args:
        path (str): the verb's path under git, for its table.
        spec (CommandSpec): the leaf's grammar.
    """
    table = GIT_LONG_OPTIONS.get(path, ())
    options = compile_spec(spec).options
    negations = {
        long
        for opt in options
        for short, long in (option_spellings(opt),)
        if long is not None
        and long.startswith(NEGATION)
        and short is None
        and opt.action in ("store_true", "count")
        and f"[no-]{long[len(NEGATION) :]}" in table
    }
    rows: list[str] = []
    for opt in options:
        short, long = option_spellings(opt)
        if long in negations:
            continue
        if long is not None and f"{NEGATION}{long[2:]}" in negations:
            long = f"--[no-]{long[2:]}"
        spelled = ", ".join(name for name in (short, long) if name)
        if opt.action not in ("store_true", "count"):
            named = argument_dest(opt).lstrip("-")
            value = f"<{opt.metavar or named}>"
            if opt.nargs != "?":
                spelled += f" {value}"
            else:
                spelled += f"[={value}]" if long else f"[{value}]"
        left = f"    {spelled}"
        gap = (
            " " * (GIT_USAGE_WIDTH + GIT_USAGE_GAP - len(left))
            if len(left) <= GIT_USAGE_WIDTH + 1
            else "\n" + " " * (GIT_USAGE_WIDTH + GIT_USAGE_GAP)
        )
        rows.append(f"{left}{gap}{opt.help or ''}\n")
    return rows


def git_option_refusal(
    word: str, path: str, spec: CommandSpec
) -> tuple[str, str]:
    """parse-options' answer to a word the verb does not take.

    ``-h`` asks for the usage block, which goes to stdout and exits 0
    (git 2.56); everything else here exits 129. A boolean
    long handed a value is refused on one line, and so is an option
    that needs a value and ends the line without one (it reaches the
    operands when the verb takes free text). Anything else is an option
    the verb does not have: a long one is an "option" and a short one a
    "switch", both named without their dashes and quoted with a
    backquote-apostrophe pair, and the usage block follows on stderr.
    Pinned against git 2.50.1 and 2.47.3.

    Args:
        word (str): the offending word with its dashes ('--nosuch',
            '-Z', '--quiet=1').
        path (str): the verb's path under git, for its synopsis.
        spec (CommandSpec): the leaf's grammar, for its rows.

    Returns:
        The refusal's stdout and its stderr.
    """
    usage = git_usage(path, spec)
    if word == HELP_SWITCH:
        return usage, ""
    name, eq, _ = word.partition("=")
    if (
        eq
        and name.startswith(LONG_PREFIX)
        and any(
            name in opt.names and opt.action in ("store_true", "count")
            for opt in compile_spec(spec).options
        )
    ):
        return "", f"error: option `{name[2:]}' takes no value\n"
    noun = "option" if word.startswith(LONG_PREFIX) else "switch"
    last = word if word.startswith(LONG_PREFIX) else f"-{word[-1]}"
    if not eq and any(
        last in opt.names
        and opt.action not in ("store_true", "count")
        and opt.nargs != "?"
        for opt in compile_spec(spec).options
    ):
        return "", f"error: {noun} `{last.lstrip('-')}' requires a value\n"
    return "", f"error: unknown {noun} `{word.lstrip('-')}'\n{usage}"


def _git_walk_refusal(
    word: str, path: str, spec: CommandSpec
) -> tuple[bytes, int]:
    """A walk's answer to an option it does not have: one line for ``log``
    and its kin, the usage block alone for ``rev-list``, and both for
    ``shortlog``, which keeps the dashes (git 2.50.1).

    Args:
        word (str): the option as typed.
        path (str): the verb's path under git.
        spec (CommandSpec): the leaf's grammar, for its usage block.

    Returns:
        The stderr and the exit code.
    """
    if path not in ("rev-list", "shortlog"):
        return encode_text(f"fatal: unrecognized argument: {word}\n"), 128
    line = f"error: unknown option `{word}'\n" if path == "shortlog" else ""
    return encode_text(line + git_usage(path, spec)), USAGE_EXIT


def clap_supplied(
    spec: CommandSpec, typed: Sequence[str], env: Mapping[str, str]
) -> list[str]:
    """The options a clap usage line echoes back, in clap's order.

    clap reprints the options the line carried, in the order they were
    typed, then the ones an environment variable supplied. A *defaulted*
    option is not among them: pinned against ntn 0.21.9, whose --limit
    declares ``[default: 25]`` and never appears unless it was typed.

    Args:
        spec (CommandSpec): the leaf's grammar, for spellings and value
            names.
        typed (Sequence[str]): dests the line carried, in scan order.
            Canonical dashed spellings, the key space the parser records
            flags under.
        env (Mapping[str, str]): the session environment, read for the
            options that declare a variable.
    """
    by_dest = {argument_dest(opt): opt for opt in compile_spec(spec).options}
    bits: list[str] = []
    for dest in typed:
        opt = by_dest.get(dest)
        if opt is None:
            continue
        if opt.action in ("store_true", "count"):
            bits.append(dest)
        else:
            bits.append(f"{dest} <{option_metavar(opt)}>")
    for dest, opt in by_dest.items():
        if opt.env is None or dest in typed or opt.env not in env:
            continue
        bits.append(f"{dest} <{option_metavar(opt)}>")
    return bits


def clap_operands(spec: CommandSpec) -> list[str]:
    """Every operand slot of a leaf, as a clap usage line spells them.

    Args:
        spec (CommandSpec): the leaf's grammar.
    """
    compiled = compile_spec(spec)
    slots = [operand_slot(operand) for operand in compiled.positional]
    rest = compiled.rest
    if rest is not None:
        slots.append(
            operand_slot(rest, ellipsis=not positional_required(rest))
        )
    return slots


def clap_option(opt: Argument) -> str:
    """An option as a clap usage line names it: its long spelling, then
    the name of the value it takes, in brackets after ``=`` when the value
    is optional, and once for each value when it takes a fixed number
    (``--pair <V> <V>``).

    Args:
        opt (Argument): the option.
    """
    dest = argument_dest(opt)
    if opt.action in ("store_true", "count"):
        return dest
    if opt.nargs == "?":
        return f"{dest}[=<{option_metavar(opt)}>]"
    values = opt.nargs if isinstance(opt.nargs, int) else 1
    return " ".join([dest, *[f"<{option_metavar(opt)}>"] * values])


def _angled(slot: str) -> str:
    return slot.replace("[", "<").replace("]", ">")


def clap_usage(
    prog: str,
    spec: CommandSpec,
    used: Sequence[str] | None = None,
    missing: Sequence[str] = (),
    operands: int = 0,
    dropped: Sequence[str] = (),
) -> str:
    """A leaf's ``Usage:`` line as clap prints it under a refusal.

    With nothing used, clap prints the leaf's own usage: ``[OPTIONS]`` when
    a line may leave an option out (clap_builder's ``needs_options_tag``:
    one neither required, nor in the required group, nor help or version),
    the required options, the required group, then every operand slot.
    Otherwise it rebuilds the line as clap_builder's
    ``get_required_usage_from`` walks it: the required options in declared
    order, then those a used option requires, then what the line used, in
    the order it was typed, the group in place of any of its members, and
    the operand slots, angled once typed: pinned against ast-grep 0.51.3,
    himalaya 2.2.1 and clap_builder 4.6.7.

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the leaf's grammar.
        used (Sequence[str] | None): options the line used, by canonical
            spelling in typed order; None prints the leaf's own usage.
        missing (Sequence[str]): required options it did not supply.
        operands (int): how many operands it typed.
        dropped (Sequence[str]): options left out of the line, the later
            of two that conflict.
    """
    compiled = compile_spec(spec)
    by_dest = {argument_dest(opt): opt for opt in compiled.options}
    group = spec.required_group if isinstance(spec, GroupedCommand) else ()
    required = [argument_dest(opt) for opt in compiled.options if opt.required]
    bits = [prog]
    if used is None:
        if any(
            not opt.required
            and argument_dest(opt) not in group
            and not {"--help", "--version"} & set(opt.names)
            for opt in compiled.options
        ):
            bits.append("[OPTIONS]")
        named = required
    else:
        named = [*required, *missing, *used]
    shown: list[str] = []
    for dest in named:
        if dest in by_dest and dest not in (*group, *dropped, *shown):
            shown.append(dest)
    bits += [clap_option(by_dest[dest]) for dest in shown]
    if group:
        bits.append(
            "<" + "|".join(clap_option(by_dest[d]) for d in group) + ">"
        )
    for index, operand in enumerate(compiled.positional):
        slot = operand_slot(operand)
        bits.append(_angled(slot) if index < operands else slot)
    rest = compiled.rest
    if rest is not None:
        if rest.nargs == "REMAINDER":
            bits.append(f"[-- <{rest.names[0]}>...]")
        else:
            slot = operand_slot(rest, ellipsis=True)
            typed = operands > len(compiled.positional)
            bits.append(_angled(slot) if typed else slot)
    line = " ".join(bits)
    if (
        used is None
        and isinstance(spec, GroupedCommand)
        and spec.name == "api"
    ):
        return f"Usage: {line}\n       {line} <COMMAND>"
    return f"Usage: {line}"


def _matched(spec: CommandSpec, argv: Sequence[str]) -> list[str]:
    """What clap's matcher holds once it has read ``argv``: the options
    and operand slots typed, in the order clap took them, less the one
    still pending. clap commits a value only when it reads the next
    argument, so an option whose value is the last word, or the slot the
    trailing run of operands fills, is not in it yet.

    The operands are the words the whole line's parse reads as operands,
    at the places it reads them: a prefix that stops inside an option's
    values (``--pair left`` of ``--pair left right``) reads a value as an
    operand, so no prefix can place one. An option once typed stays typed
    as the line goes on, so the word each was first typed at is found by
    halving the line's prefixes instead of parsing every one: a refusal
    after thousands of globbed paths parses the line a few dozen times.

    Args:
        spec (CommandSpec): the node's grammar.
        argv (Sequence[str]): the words before the refused flag.
    """
    size = len(argv)
    if size == 0:
        return []
    compiled = compile_spec(spec)
    slots = [*compiled.positional]
    if compiled.rest is not None:
        slots.append(compiled.rest)
    parses: dict[int, ParsedArgs] = {}

    def prefix(end: int) -> ParsedArgs:
        if end not in parses:
            parses[end] = parse_command(spec, list(argv[:end]), "/")
        return parses[end]

    def typed_at(dest: str) -> int:
        low, high = 1, size
        while low < high:
            middle = (low + high) // 2
            if dest in prefix(middle).typed_dests:
                high = middle
            else:
                low = middle + 1
        return low - 1

    whole = prefix(size)
    operand_at = [
        at
        for at, role in enumerate(whole.word_roles)
        if role is WordKind.OPERAND
    ]
    count = len(operand_at)
    events = [
        (typed_at(dest), 0, rank, dest)
        for rank, dest in enumerate(whole.typed_dests)
    ]
    events += [
        (operand_at[index], 1, index, argument_dest(slot))
        for index, slot in enumerate(slots[:count])
    ]
    run = 0
    while run < count and operand_at[count - 1 - run] == size - 1 - run:
        run += 1
    if not slots or run == 0:
        pending = 0
    elif count > len(slots):
        pending = count - max(len(slots), count - run + 1) + 1
    else:
        pending = 1
    held = {
        compiled.dest.get(word if word.startswith("-") else f"-{word}")
        for word in prefix(size - 1).needs_value_options
    }
    order: list[str] = []
    for at, operand, _, dest in sorted(events):
        if operand and at >= size - pending:
            continue
        if dest in held and at >= size - 2:
            continue
        if dest not in order:
            order.append(dest)
    return order


def clap_value_refusal(
    prog: str,
    spec: CommandSpec,
    argv: Sequence[str],
    index: int,
    command: bool = False,
) -> str:
    """clap's refusal of a value attached to a flag that takes none
    (``--help=x``, ``--json=x``), as clap 4.6's ``write_args`` builds its
    usage line: every required option, then the options the line gave
    before the flag, in order, then the flag; then the groups, the
    required one first and the others in the order a member was first
    typed, each in place of its members; then the operand slots no group
    holds, angled once typed, and ``<COMMAND>`` where the node needs a
    verb. What clap holds pending is not counted as typed (``_matched``).

    Args:
        prog (str): the full display path of the node.
        spec (CommandSpec): the node's grammar.
        argv (Sequence[str]): the node's words, as typed.
        index (int): where the flag stands in ``argv``.
        command (bool): whether the node needs a verb after it.
    """
    flag, _, value = argv[index].partition("=")
    compiled = compile_spec(spec)
    by_dest = {argument_dest(opt): opt for opt in compiled.options}
    slots = [*compiled.positional]
    if compiled.rest is not None:
        slots.append(compiled.rest)
    by_slot = {argument_dest(slot): slot for slot in slots}
    grouped = spec if isinstance(spec, GroupedCommand) else GroupedCommand()
    required = [argument_dest(opt) for opt in compiled.options if opt.required]
    required += [
        dest for dest, slot in by_slot.items() if positional_required(slot)
    ]
    entries: list[str | tuple[str, ...]] = [*required]
    if grouped.required_group:
        entries.append(grouped.required_group)
    for dest in _matched(spec, argv[:index]):
        if dest not in required:
            entries.append(dest)
        entries += [
            group
            for group in grouped.groups
            if dest in group and group not in entries
        ]
    entries.append(compiled.dest.get(flag, flag))
    groups = [entry for entry in entries if isinstance(entry, tuple)]
    members = {member for group in groups for member in group}
    bits = [prog]
    for entry in entries:
        if isinstance(entry, tuple) or entry in members or entry in by_slot:
            continue
        shown = clap_option(by_dest[entry]) if entry in by_dest else entry
        if shown not in bits:
            bits.append(shown)
    bits += [
        "<"
        + "|".join(_group_member(name, by_dest, by_slot) for name in group)
        + ">"
        for group in dict.fromkeys(groups)
    ]
    typed = {entry for entry in entries if entry in by_slot}
    for dest, slot in by_slot.items():
        if dest in members:
            continue
        if slot.nargs == "REMAINDER":
            bits.append(f"[-- <{dest}>...]")
            continue
        text = operand_slot(slot, ellipsis=slot is compiled.rest)
        shut = dest in typed and dest not in grouped.empty_operands
        bits.append(_angled(text) if shut else text)
    usage = "Usage: " + " ".join(bits)
    if command:
        usage += " <COMMAND>"
    return (
        f"error: unexpected value '{value}' for '{flag}' found; no more "
        f"were expected\n\n{usage}\n\nFor more information, try '--help'.\n"
    )


def _group_member(
    name: str, by_dest: Mapping[str, Argument], by_slot: Mapping[str, Argument]
) -> str:
    """One member of a group as clap's ``format_group`` names it: an
    option with its value, an operand by its bare name.

    Args:
        name (str): the member's option spelling or operand name.
        by_dest (Mapping[str, Argument]): the node's options.
        by_slot (Mapping[str, Argument]): the node's operand slots.
    """
    if name in by_dest:
        return clap_option(by_dest[name])
    if name in by_slot:
        return positional_name(by_slot[name])
    return name


def clap_conflict(
    prog: str,
    spec: CommandSpec,
    first: str,
    second: str,
    used: Sequence[str],
    operands: int,
) -> str:
    """clap's refusal of two options that cannot be used together: the
    earlier one typed is named first, and the usage line leaves the later
    one out.

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the leaf's grammar.
        first (str): the option typed first, by canonical spelling.
        second (str): the option typed after it.
        used (Sequence[str]): options the line used, in typed order.
        operands (int): how many operands it typed.
    """
    by_dest = {argument_dest(opt): opt for opt in compile_spec(spec).options}
    usage = clap_usage(prog, spec, used, operands=operands, dropped=(second,))
    return (
        f"error: the argument '{clap_option(by_dest[first])}' cannot be used "
        f"with '{clap_option(by_dest[second])}'\n\n{usage}\n\n"
        "For more information, try '--help'.\n"
    )


def clap_missing(
    prog: str,
    spec: CommandSpec,
    missing: Sequence[str],
    group: bool,
    used: Sequence[str],
    operands: int,
    conditional: Sequence[str] = (),
) -> str:
    """clap's refusal of required arguments a line left out: each named
    on a line of its own, the options first and then the group.

    clap_builder's usage walks its required graph (what is required, and
    what a typed option ``requires``) before what the line used, and only
    then the options required by another's value (``required_if_eq``).

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the leaf's grammar.
        missing (Sequence[str]): required options left out, by canonical
            spelling: those the grammar or a typed option requires.
        group (bool): whether no option of the required group was typed.
        used (Sequence[str]): options the line used, in typed order.
        operands (int): how many operands it typed.
        conditional (Sequence[str]): options left out that are required
            once another option is typed.
    """
    by_dest = {argument_dest(opt): opt for opt in compile_spec(spec).options}
    named = [clap_option(by_dest[dest]) for dest in (*missing, *conditional)]
    if group and isinstance(spec, GroupedCommand):
        members = (clap_option(by_dest[d]) for d in spec.required_group)
        named.append("<" + "|".join(members) + ">")
    lines = "\n".join(f"  {one}" for one in named)
    usage = clap_usage(
        prog,
        spec,
        [*used, *conditional],
        missing=missing,
        operands=operands,
    )
    return (
        "error: the following required arguments were not provided:\n"
        f"{lines}\n\n{usage}\n\nFor more information, try '--help'.\n"
    )


def _seen_usage(
    prog: str,
    spec: CommandSpec,
    argv: Sequence[str],
    word: str,
    suggestion: str | None = None,
) -> str:
    """The usage line clap prints under an unknown argument: the leaf's
    own when nothing came before it, else one rebuilt from the options
    and operands the line typed before it.

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the leaf's grammar.
        argv (Sequence[str]): the leaf's words, as typed.
        word (str): the unknown argument.
        suggestion (str | None): the suggested option destination.
    """
    index = next(
        (
            i
            for i, typed in enumerate(argv)
            if typed == word or typed.split("=", 1)[0] == word
        ),
        None,
    )
    before = parse_command(spec, list(argv[: index or 0]), "/")
    used = list(before.typed_dests)
    if suggestion:
        used.append(suggestion)
    if not used and not before.args:
        return clap_usage(prog, spec)
    return clap_usage(prog, spec, used, operands=len(before.args))


def clap_missing_operands(
    prog: str,
    spec: CommandSpec,
    missing: Sequence[str],
    typed: Sequence[str],
    env: Mapping[str, str],
) -> bytes:
    """clap's refusal for required operands the line did not supply.

    Pinned against ntn 0.21.9: the empty slots are listed one per line
    under a fixed heading, then a usage line that carries the options
    the line supplied and every operand slot, then the "try --help"
    footer. The usage line names only what was supplied, which is why it
    is rebuilt here rather than taken from the help page.

    Args:
        prog (str): the full display path of the leaf ("ntn pages get").
        spec (CommandSpec): the leaf's grammar.
        missing (Sequence[str]): bare names of the empty required slots.
        typed (Sequence[str]): dests the line carried, in scan order.
        env (Mapping[str, str]): the session environment.
    """
    named = "\n".join(f"  <{name}>" for name in missing)
    bits = [prog, *clap_supplied(spec, typed, env), *clap_operands(spec)]
    usage = " ".join(bits)
    return encode_text(
        "error: the following required arguments were not provided:\n"
        f"{named}\n\nUsage: {usage}\n\n"
        "For more information, try '--help'.\n"
    )


def clap_argument_refusal(
    prog: str,
    spec: CommandSpec,
    parsed: ParsedCommand,
    argv: Sequence[str],
    mirage_help: bool,
) -> bytes | None:
    """Check clap's argument counts in order, stopping at help or a parse error.

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the grammar that parsed the line.
        parsed (ParsedCommand): flags and operands in their original order.
        argv (Sequence[str]): the leaf's words, as typed.
        mirage_help (bool): whether help short-circuits the leaf.
    """
    compiled = compile_spec(spec)
    single = {
        flag_kwarg_name(argument_dest(opt)): opt
        for opt in compiled.options
        if argument_dest(opt) not in compiled.multiple_dests
        and opt.action != "count"
    }
    fl = FlagView(parsed.flag_kwargs, spec)
    names = [OPERAND, *single]
    entries = (
        fl.occurrences_before(parsed.refused_at[0], *names)
        if parsed.refused_at
        else fl.occurrences(*names)
    )
    counts: dict[str, int] = {}
    operands = 0
    for name, value in entries:
        if name == OPERAND:
            operands += 1
            if compiled.rest is None and operands > len(compiled.positional):
                error = clap_unexpected_argument(str(value))
                break
            continue
        if mirage_help and name == "help":
            return None
        opt = single[name]
        counts[name] = counts.get(name, 0) + 1
        if counts[name] > (opt.nargs if isinstance(opt.nargs, int) else 1):
            error = (
                f"error: the argument '{clap_option(opt)}' "
                "cannot be used multiple times"
            )
            break
    else:
        if parsed.refused_at and mirage_help and fl.as_bool("help"):
            return clap_leaf_refusal(prog, spec, parsed, argv)
        return None
    api = isinstance(spec, GroupedCommand) and spec.name == "api"
    help_word = "help" if api else "--help"
    return encode_text(
        f"{error}\n\n{clap_usage(prog, spec)}\n\n"
        f"For more information, try '{help_word}'.\n"
    )


def clap_stray_operand(
    prog: str, spec: CommandSpec, typed: Sequence[str], argv: Sequence[str]
) -> bytes | None:
    """clap's refusal of an operand a `-- `-only slot was typed without.

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the leaf's grammar.
        typed (Sequence[str]): the operands the line carried.
        argv (Sequence[str]): the words after the head, as typed.
    """
    rest = compile_spec(spec).rest
    if rest is None or rest.nargs != "REMAINDER" or not typed:
        return None
    if END_OF_OPTIONS in argv:
        return None
    usage = usage_line(prog, spec, [], UsageStyle.CLAP)
    return encode_text(
        f"{clap_unexpected_argument(typed[0])}\n\n{usage}\n\n"
        "For more information, try '--help'.\n"
    )


def clap_leaf_refusal(
    prog: str,
    spec: CommandSpec,
    parsed: ParsedCommand | ParsedArgs,
    argv: Sequence[str] = (),
) -> bytes | None:
    """clap's refusal for a leaf's option error, None when not one of them.

    Pinned against himalaya 2.2.1 and ast-grep 0.51.3: a bad value names
    the option with its placeholder and says no usage line; an unknown
    option prints a usage line built from what came before it, with a tip
    to pass it after ``--`` wherever the leaf takes operands; and a
    missing required option echoes what the line supplied the way a
    missing operand does.

    Args:
        prog (str): the full display path of the leaf.
        spec (CommandSpec): the leaf's grammar.
        parsed (ParsedCommand): the parse result.
        argv (Sequence[str]): the leaf's words, as typed.
    """
    api = isinstance(spec, GroupedCommand) and spec.name == "api"
    help_word = "help" if api else "--help"
    footer = f"\n\nFor more information, try '{help_word}'.\n"
    compiled = compile_spec(spec)
    by_dest = {argument_dest(opt): opt for opt in compiled.options}

    def shown(spelling: str) -> str:
        word = spelling if spelling.startswith("-") else f"-{spelling}"
        dest = compiled.dest.get(word, word)
        opt = by_dest.get(dest)
        return word if opt is None else f"{dest} <{option_metavar(opt)}>"

    for kind in parsed.option_error_kinds:
        if kind == "needs_value" and parsed.needs_value_options:
            dest = parsed.needs_value_options[0]
            return encode_text(
                f"error: a value is required for '{shown(dest)}' "
                f"but none was supplied{footer}"
            )
        if kind in ("invalid", "unexpected_value") and parsed.invalid_options:
            token = parsed.invalid_options[0]
            valued = kind == "unexpected_value" or (
                spec.add_help and token.startswith("--help=")
            )
            if valued and token in argv:
                return encode_text(
                    clap_value_refusal(
                        prog, spec, argv, list(argv).index(token)
                    )
                )
            word = token if token.startswith("-") else f"-{token}"
            if word.startswith("--"):
                word = word.split("=", 1)[0]
            matches = expand_long(compiled, word)
            suggestion = None
            tip = ""
            if len(matches) == 1 and matches[0] != word:
                suggestion = compiled.dest[matches[0]]
                tip = f"\n\n  tip: a similar argument exists: '{matches[0]}'"
            elif compiled.positional or compiled.rest is not None:
                tip = (
                    f"\n\n  tip: to pass '{word}' as a value, use '-- {word}'"
                )
            if api and not word.startswith("--"):
                usage = clap_usage(prog, spec)
            else:
                usage = _seen_usage(prog, spec, argv, word, suggestion)
            return encode_text(
                f"{clap_unexpected_argument(word)}{tip}\n\n{usage}{footer}"
            )
        if kind == "int" and parsed.invalid_int_options:
            dest, value = parsed.invalid_int_options[0]
            return encode_text(
                f"error: invalid value '{value}' for '{shown(dest)}': "
                f"invalid digit found in string{footer}"
            )
        if kind == "value" and parsed.invalid_value_options:
            dest, value, _ = parsed.invalid_value_options[0]
            opt = by_dest[dest]
            allowed = ", ".join(opt.choices)
            return encode_text(
                f"error: invalid value '{value}' for '{shown(dest)}'\n"
                f"  [possible values: {allowed}]{footer}"
            )
    if parsed.missing_required_options:
        wanted = [shown(dest) for dest in parsed.missing_required_options]
        missing = "\n".join(f"  {one}" for one in wanted)
        operands = (
            len(parsed.args)
            if isinstance(parsed, ParsedArgs)
            else len(parsed.texts) + len(parsed.paths)
        )
        usage = clap_usage(
            prog,
            spec,
            parsed.typed_dests,
            missing=parsed.missing_required_options,
            operands=operands,
        )
        return encode_text(
            "error: the following required arguments were not provided:\n"
            f"{missing}\n\n{usage}{footer}"
        )
    return None


def commander_leaf_refusal(
    argparse_message: bytes,
    parsed: ParsedCommand | ParsedArgs,
    spec: CommandSpec,
) -> tuple[bytes, int, bytes | None]:
    """A leaf's option refusal in commander's words.

    Args:
        argparse_message (bytes): the default dialect's message, kept for
            a refusal commander words the same.
        parsed (ParsedCommand | ParsedArgs): parse result, read for the
            offending token.
        spec (CommandSpec): the leaf's grammar.
    """
    kinds = parsed.option_error_kinds
    kind = kinds[0] if kinds else None
    if kind in ("invalid", "unexpected_value") and parsed.invalid_options:
        token = parsed.invalid_options[0]
        word = token if token.startswith("-") else f"-{token}"
        return encode_text(unknown_option(word, [spec])), COMMANDER_EXIT, None
    if kind == "needs_value" and parsed.needs_value_options:
        token = parsed.needs_value_options[0]
        word = token if token.startswith("-") else f"-{token}"
        worded = missing_value(word, spec)
        if worded is not None:
            return encode_text(worded), COMMANDER_EXIT, None
    return argparse_message, COMMANDER_EXIT, None


def leaf_refusal(
    style: UsageStyle,
    argparse_message: bytes,
    parsed: ParsedCommand | ParsedArgs,
    path: str,
    spec: CommandSpec,
    prog: str = "",
    argv: Sequence[str] = (),
) -> tuple[bytes, int, bytes | None]:
    """The message and exit code a leaf answers a bad option with.

    A leaf usage error exits 2 under argparse's style regardless of the
    GNU USAGE_EXIT table, because an installed CLI name is never a GNU
    tool with its own pinned exit. git exits 129 for the same mistake,
    which is neither that nor its own 128 for a fatal. clap exits 2,
    agreeing with argparse by coincidence rather than by lineage.
    poppler's readers print their help page and exit 99.

    git answers in parse-options' words, and some of them print the
    verb's usage block: after an unknown option or an ambiguous
    abbreviation on stderr, and on stdout for ``-h``, which exits 0
    (git 2.56). A missing value is
    one line, a long named an "option" and a short one a "switch"
    (pinned against git 2.50.1).

    Args:
        style (UsageStyle): the dialect the CLI's root declares.
        argparse_message (bytes): the message the spec machinery built,
            used as-is for argparse and for anything another style words
            the same.
        parsed (ParsedCommand): parse result, read for the offending
            token when the style rewrites the message.
        path (str): the leaf's path under its head word, for git's
            synopsis.
        spec (CommandSpec): the leaf's grammar, for git's option rows.
        prog (str): the leaf's display path, for clap's usage line.
        argv (Sequence[str]): the leaf's words, as typed, for what clap's
            usage line echoes back.

    Returns:
        The stderr, the exit code and the stdout, None when the refusal
        writes nothing there.
    """
    if style is UsageStyle.CLICK:
        click = _click_leaf_refusal(prog, spec, parsed)
        return (
            encode_text(click) if click else argparse_message,
            CLICK_EXIT,
            None,
        )
    if style is UsageStyle.CLAP:
        if argparse_message.startswith(b"error:"):
            return argparse_message, CLAP_EXIT, None
        worded = clap_leaf_refusal(prog, spec, parsed, argv)
        return worded or argparse_message, CLAP_EXIT, None
    if style is UsageStyle.POPPLER:
        return encode_text(poppler_help(prog, spec)), POPPLER_EXIT, None
    if style is UsageStyle.COMMANDER:
        return commander_leaf_refusal(argparse_message, parsed, spec)
    if style is not UsageStyle.GIT:
        return argparse_message, ARGPARSE_EXIT, None
    kinds = parsed.option_error_kinds
    kind = kinds[0] if kinds else None
    if kind == "ambiguous" and parsed.ambiguous_options:
        token, candidates = parsed.ambiguous_options[0]
        first, second = (list(candidates) + ["", ""])[:2]
        line = (
            f"error: ambiguous option: {token[2:]} "
            f"(could be {first} or {second})\n"
        )
        return encode_text(line + git_usage(path, spec)), USAGE_EXIT, None
    if kind == "needs_value" and parsed.needs_value_options:
        needy = parsed.needs_value_options[0]
        if needy == "n" and path in ("log", "reflog", "rev-list"):
            return b"error: -n requires an argument\n", 128, None
        joined = (
            SHORTLOG_JOINED_VALUES if path == "shortlog" else GIT_JOINED_VALUES
        )
        if needy in joined and path in GIT_WALKERS:
            return *_git_walk_refusal(needy, path, spec), None
        if needy in GIT_WALK_VALUES and path in GIT_WALKERS:
            return (
                encode_text(f"fatal: Option '{needy}' requires a value\n"),
                128,
                None,
            )
        named = (
            f"option `{needy[2:]}'"
            if needy.startswith(LONG_PREFIX)
            else f"switch `{needy.lstrip('-')}'"
        )
        return (
            encode_text(f"error: {named} requires a value\n"),
            USAGE_EXIT,
            None,
        )
    if kind == "int" and path in GIT_WALKERS:
        _, value = parsed.invalid_int_options[0]
        return encode_text(f"fatal: '{value}': not an integer\n"), 128, None
    if kind in ("invalid", "unexpected_value") and parsed.invalid_options:
        token = parsed.invalid_options[0]
        word = token if token.startswith("-") else f"-{token}"
        shown, refused = git_option_refusal(word, path, spec)
        return (
            encode_text(refused),
            USAGE_EXIT if refused else HELP_EXIT,
            encode_text(shown) or None,
        )
    return argparse_message, USAGE_EXIT, None


def directory_refusal(
    prog: str, path: str, reason: FsCondition, style: UsageStyle
) -> tuple[bytes, int]:
    """Render failure to enter a CLI's declared operand base.

    Args:
        prog (str): installed program name.
        path (str): directory as the user supplied it.
        reason (FsCondition): dispatcher refusal condition.
        style (UsageStyle): the program's diagnostic style.
    """
    if style is UsageStyle.GIT:
        return encode_text(
            f"fatal: cannot change to '{path}': {posix_phrase(reason)}\n"
        ), 128
    return encode_text(
        f"{prog}: cannot change directory to '{path}': {posix_phrase(reason)}\n"
    ), 1
