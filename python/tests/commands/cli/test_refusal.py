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

import pytest

from mirage.commands.cli.builtin.himalaya import HIMALAYA
from mirage.commands.cli.refusal import (
    ARGPARSE_EXIT,
    _seen_usage,
    clap_argument_refusal,
    clap_conflict,
    clap_missing,
    clap_missing_operands,
    clap_option,
    clap_stray_operand,
    clap_supplied,
    clap_usage,
    clap_value_refusal,
    directory_refusal,
    git_option_refusal,
    git_usage,
    leaf_refusal,
)
from mirage.commands.cli.types import GroupedCommand
from mirage.commands.cli.walk import find_node, leaf_parse, parse_leaf, walk
from mirage.commands.spec.help import poppler_help
from mirage.commands.spec.parser import parse_command
from mirage.commands.spec.types import Argument, CommandSpec, UsageStyle
from mirage.errors.types import FsCondition
from mirage.shell.bytes import encode_text
from mirage.workspace.executor.command.flags import option_error, parse_flags
from mirage.workspace.executor.command.types import ParsedCommand

ARGPARSE_MESSAGE = b"gws gmail: unrecognized option '--nosuch'\n"


SPEC = CommandSpec(
    arguments=(
        Argument("-q", "--quiet", action="store_true", help="be quiet"),
        Argument("--no-quiet", action="store_true", help="be loud"),
        Argument("-m", metavar="msg", help="message"),
        Argument("--count", type="int", help="how many"),
        Argument(
            "--abbrev",
            type="int",
            nargs="?",
            attached_only=True,
            help="abbreviate",
        ),
        Argument("--ignore-unmatch", action="store_true", help="exit zero"),
        Argument("--no-ignore-unmatch", action="store_true", help="fail"),
        Argument(
            "-i", "--interactive-mode", action="store_true", help="too long"
        ),
    )
)
USAGE = (
    "usage: git rm [-f | --force] [-r] [--cached] [--ignore-unmatch]\n"
    "              [--quiet] [--] [<pathspec>...]\n"
    "\n"
    "    -q, --[no-]quiet      be quiet\n"
    "    -m <msg>              message\n"
    "    --count <count>       how many\n"
    "    --abbrev[=<abbrev>]   abbreviate\n"
    "    --[no-]ignore-unmatch exit zero\n"
    "    -i, --interactive-mode\n"
    "                          too long\n"
    "\n"
)


def _refused(**fields) -> ParsedCommand:
    return ParsedCommand(paths=[], texts=[], flag_kwargs={}, **fields)


# parse-options' layout, pinned against git 2.47.3: synopsis lines, then
# the rows with help from column 26, a 25-wide spelling one space short
# of it and a wider one on a line of its own, and `--[no-]` where git's
# own table spells the long so.
def test_git_usage_lays_rows_out_as_parse_options_does():
    assert git_usage("rm", SPEC) == USAGE


# log has no table, and git lists a `--no-` filter like `--no-merges`
# apart from the option it looks like a negation of.
def test_git_usage_keeps_a_negation_apart_where_git_does():
    rows = git_usage("log", SPEC)
    assert "    -q, --quiet           be quiet\n" in rows
    assert "    --no-quiet            be loud\n" in rows


def test_git_usage_closes_a_verb_without_options_with_a_blank_line():
    assert git_usage("version", CommandSpec()) == "usage: git version\n\n"


# Pinned against git 2.50.1: a long option is named without its dashes
# and a short one is a switch, both before the usage block; `-h` puts the
# usage on stdout; a boolean handed a value is refused on one line, and so
# is an option that needs a value and ends the line (git 2.47.3), a
# cluster's last letter included.
@pytest.mark.parametrize(
    ("word", "streams"),
    [
        ("--nosuch", ("", f"error: unknown option `nosuch'\n{USAGE}")),
        ("-Z", ("", f"error: unknown switch `Z'\n{USAGE}")),
        ("-h", (USAGE, "")),
        ("--quiet=1", ("", "error: option `quiet' takes no value\n")),
        ("-m", ("", "error: switch `m' requires a value\n")),
        ("-qm", ("", "error: switch `m' requires a value\n")),
        ("--count", ("", "error: option `count' requires a value\n")),
    ],
)
def test_git_option_refusal_words_it_as_parse_options_does(word, streams):
    assert git_option_refusal(word, "rm", SPEC) == streams


# parse-options names the last two options an abbreviation matched, each
# with the `no-` it was matched under, puts the usage after it on stderr
# and exits 129 (git 2.56.0; 2.50.1 put the usage on stdout).
def test_git_words_an_ambiguous_abbreviation_its_own_way():
    parsed = _refused(
        ambiguous_options=[("--no-m=x", ("--no-merged", "--no-move"))],
        option_error_kinds=["ambiguous"],
    )
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, parsed, "rm", SPEC
    ) == (
        b"error: ambiguous option: no-m=x "
        b"(could be --no-merged or --no-move)\n" + USAGE.encode(),
        129,
        None,
    )


# The usage `-h` asks for is help: stdout and exit 0 (git 2.56.0).
def test_git_answers_dash_h_with_the_usage_and_exit_zero():
    parsed = _refused(invalid_options=["-h"], option_error_kinds=["invalid"])
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, parsed, "rm", SPEC
    ) == (b"", 0, USAGE.encode())


def test_git_names_a_short_cluster_letter_the_parser_reports_bare():
    parsed = _refused(invalid_options=["Z"], option_error_kinds=["invalid"])
    msg, code, shown = leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, parsed, "rm", SPEC
    )
    assert (msg, code, shown) == (
        f"error: unknown switch `Z'\n{USAGE}".encode(),
        129,
        None,
    )


@pytest.mark.parametrize(
    ("needy", "line"),
    [
        ("--count", b"error: option `count' requires a value\n"),
        ("m", b"error: switch `m' requires a value\n"),
    ],
)
def test_git_words_a_missing_value_on_one_line(needy, line):
    parsed = _refused(
        needs_value_options=[needy], option_error_kinds=["needs_value"]
    )
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, parsed, "rm", SPEC
    ) == (line, 129, None)


# The verbs that walk history read these words themselves, and refuse them
# in their own words with exit 128 (git 2.50.1).
@pytest.mark.parametrize("verb", ["log", "rev-list", "shortlog"])
def test_git_words_a_walk_value_as_its_revision_parser_does(verb):
    needy = _refused(
        needs_value_options=["--skip"], option_error_kinds=["needs_value"]
    )
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, needy, verb, SPEC
    ) == (b"fatal: Option '--skip' requires a value\n", 128, None)
    count = _refused(
        invalid_int_options=[("--skip", "x")], option_error_kinds=["int"]
    )
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, count, verb, SPEC
    ) == (b"fatal: 'x': not an integer\n", 128, None)


# An option a walk knows only as --x=value is, bare, one it does not have.
@pytest.mark.parametrize(
    "verb,option,line,code",
    [
        ("log", "--min-parents", "fatal: unrecognized argument: {}\n", 128),
        ("reflog", "--max-parents", "fatal: unrecognized argument: {}\n", 128),
        ("log", "--glob", "fatal: Option '{}' requires a value\n", 128),
        ("shortlog", "--glob", "error: unknown option `{}'\n", 129),
        ("shortlog", "--exclude", "error: unknown option `{}'\n", 129),
        ("shortlog", "--min-parents", "error: unknown option `{}'\n", 129),
        ("rev-list", "--min-parents", "", 129),
        (
            "rev-list",
            "--diff-merges",
            "fatal: Option '{}' requires a value\n",
            128,
        ),
    ],
)
def test_git_words_an_option_it_knows_only_joined_as_unknown(
    verb: str, option: str, line: str, code: int
):
    parsed = _refused(
        needs_value_options=[option], option_error_kinds=["needs_value"]
    )
    usage = git_usage(verb, SPEC) if code == 129 else ""
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, parsed, verb, SPEC
    ) == ((line.format(option) + usage).encode(), code, None)


def test_the_default_style_is_left_exactly_as_it_was():
    # Every other installed CLI has to keep argparse's shape and its
    # exit 2: an installed name is not a GNU tool with a pinned exit.
    parsed = _refused(
        invalid_options=["--nosuch"], option_error_kinds=["invalid"]
    )
    assert leaf_refusal(
        UsageStyle.ARGPARSE, ARGPARSE_MESSAGE, parsed, "rm", SPEC
    ) == (ARGPARSE_MESSAGE, ARGPARSE_EXIT, None)


def test_git_keeps_the_argparse_wording_for_errors_it_shares():
    # A refusal git has no wording of its own for keeps the spec
    # machinery's message, and only the exit code moves.
    assert leaf_refusal(
        UsageStyle.GIT, ARGPARSE_MESSAGE, _refused(), "rm", SPEC
    ) == (ARGPARSE_MESSAGE, 129, None)


def test_clap_names_the_empty_slot_and_echoes_what_was_supplied():
    # Pinned against the real ntn 0.21.9 (integ/ntn_conformance.ts runs
    # the same line through it): the slot is named under a fixed
    # heading, the usage line carries the options the line actually
    # typed, and the footer points at --help.
    spec = CommandSpec(
        arguments=(
            Argument("--json", action="store_true"),
            Argument("--limit", type="int"),
            Argument("PAGE_ID"),
        )
    )
    msg = clap_missing_operands(
        "ntn pages get", spec, ["PAGE_ID"], ["--json"], {}
    )
    assert msg.decode() == (
        "error: the following required arguments were not provided:\n"
        "  <PAGE_ID>\n\n"
        "Usage: ntn pages get --json <PAGE_ID>\n\n"
        "For more information, try '--help'.\n"
    )


def test_clap_usage_echoes_typed_options_in_the_order_typed():
    spec = CommandSpec(
        arguments=(
            Argument("--limit", type="int"),
            Argument("--sort"),
            Argument("ID"),
        )
    )
    # No metavar declared, so both names derive from the long spelling.
    assert clap_supplied(spec, ["--limit", "--sort"], {}) == [
        "--limit <LIMIT>",
        "--sort <SORT>",
    ]
    assert clap_supplied(spec, ["--sort", "--limit"], {}) == [
        "--sort <SORT>",
        "--limit <LIMIT>",
    ]


def test_clap_usage_appends_env_sourced_options_after_the_typed_ones():
    # An env-sourced option counts as supplied and lands last, which is
    # what the real binary prints with NOTION_API_VERSION set.
    spec = CommandSpec(
        arguments=(
            Argument("--json", action="store_true"),
            Argument(
                "--notion-version", metavar="VERSION", env="NOTION_API_VERSION"
            ),
            Argument("PAGE_ID"),
        )
    )
    env = {"NOTION_API_VERSION": "2025-09-03"}
    assert clap_supplied(spec, ["--json"], env) == [
        "--json",
        "--notion-version <VERSION>",
    ]
    # Unset, it is simply not supplied.
    assert clap_supplied(spec, ["--json"], {}) == ["--json"]


def test_clap_usage_skips_a_dest_the_leaf_does_not_declare():
    spec = CommandSpec(arguments=(Argument("--limit", type="int"),))
    assert clap_supplied(spec, ["--nope", "--limit"], {}) == [
        "--limit <LIMIT>"
    ]


def test_clap_usage_names_an_optional_rest_slot_with_its_ellipsis():
    spec = CommandSpec(
        arguments=(Argument("PATH"), Argument("BODY", nargs="*"))
    )
    assert clap_missing_operands("tool send", spec, ["PATH"], [], {}) == (
        b"error: the following required arguments were not provided:\n"
        b"  <PATH>\n\nUsage: tool send <PATH> [BODY]...\n\n"
        b"For more information, try '--help'.\n"
    )


# clap's own usage shows [OPTIONS] only for an option a line may leave out
# (clap_builder 4.6.7's needs_options_tag): a required one, a member of the
# required group, and help do not count, so a leaf of only those shows
# none, and one optional option brings it back.
def test_clap_usage_lists_options_only_when_one_may_be_left_out():
    only_required = GroupedCommand(
        name="run",
        required_group=("--pattern",),
        arguments=(
            Argument("-p", "--pattern", metavar="PATTERN"),
            Argument("--lang", required=True, metavar="LANG"),
            Argument("-h", "--help", action="store_true"),
            Argument("FILE"),
        ),
    )
    with_optional = GroupedCommand(
        name="run",
        required_group=("--pattern",),
        arguments=(*only_required.arguments, Argument("--color")),
    )
    tail = "--lang <LANG> <--pattern <PATTERN>> <FILE>"
    assert clap_usage("x run", only_required) == f"Usage: x run {tail}"
    assert clap_usage("x run", with_optional) == (
        f"Usage: x run [OPTIONS] {tail}"
    )


def test_clap_usage_omits_a_merely_defaulted_option():
    # GNU-style defaults are invisible to clap's usage line: only what
    # the line carried (or an env supplied) is echoed. The parser hands
    # over typed dests precisely so this stays true.
    spec = CommandSpec(
        arguments=(
            Argument("--limit", type="int", default="25"),
            Argument("ID"),
        )
    )
    assert clap_supplied(spec, [], {}) == []


# A clap leaf whose matcher is one of a required group, beside a flag, an
# option with an optional value, a required option and two operand slots.
GROUPED = GroupedCommand(
    name="run",
    required_group=("--pattern", "--kind"),
    arguments=(
        Argument("-p", "--pattern", metavar="PATTERN"),
        Argument("-k", "--kind", metavar="KIND"),
        Argument("-r", "--rewrite", metavar="FIX"),
        Argument("--color", nargs="?", metavar="WHEN"),
        Argument("-U", "--update-all", action="store_true"),
        Argument("--lang", required=True, metavar="LANG"),
        Argument("file", metavar="FILE"),
        Argument("paths", nargs="*", metavar="PATHS"),
    ),
)
GROUP = "<--pattern <PATTERN>|--kind <KIND>>"


@pytest.mark.parametrize(
    "name,shown",
    [
        ("--update-all", "--update-all"),
        ("--color", "--color[=<WHEN>]"),
        ("--rewrite", "--rewrite <FIX>"),
    ],
    ids=["flag", "optional-value", "value"],
)
def test_clap_names_an_option_by_what_it_takes(name, shown):
    opt = next(a for a in GROUPED.arguments if a.names[-1] == name)
    assert clap_option(opt) == shown


@pytest.mark.parametrize(
    "spec,kwargs,usage",
    [
        (
            GROUPED,
            {},
            f"Usage: x run [OPTIONS] --lang <LANG> {GROUP} <FILE> [PATHS]...",
        ),
        (
            GROUPED,
            {
                "used": ["--update-all", "--pattern"],
                "missing": ["--rewrite"],
                "operands": 2,
            },
            "Usage: x run --lang <LANG> --rewrite <FIX> --update-all "
            f"{GROUP} <FILE> <PATHS>...",
        ),
        (
            GROUPED,
            {
                "used": ["--rewrite", "--color"],
                "dropped": ["--color"],
                "operands": 1,
            },
            f"Usage: x run --lang <LANG> --rewrite <FIX> {GROUP} <FILE> [PATHS]...",
        ),
        (
            CommandSpec(
                name="exec", arguments=(Argument("cmd", nargs="REMAINDER"),)
            ),
            {},
            "Usage: x run [-- <cmd>...]",
        ),
    ],
    ids=["own", "required-then-typed", "conflict-dropped", "remainder"],
)
def test_clap_usage_lists_what_is_required_then_what_the_line_used(
    spec, kwargs, usage
):
    # The required options, then what a typed option requires, then the
    # used options in typed order, the group in place of its members, and
    # operand slots angled once typed: clap_builder 4.6.7 prints these
    # lines for this grammar (a typed --update-all requiring --rewrite),
    # as ast-grep 0.51.3 and himalaya 2.2.1 do for theirs.
    assert clap_usage("x run", spec, **kwargs) == usage


def test_clap_conflict_names_the_earlier_option_and_drops_the_later():
    assert clap_conflict(
        "x run", GROUPED, "--pattern", "--kind", ["--pattern", "--kind"], 1
    ) == (
        "error: the argument '--pattern <PATTERN>' cannot be used with "
        f"'--kind <KIND>'\n\nUsage: x run --lang <LANG> {GROUP} <FILE> "
        "[PATHS]...\n\nFor more information, try '--help'.\n"
    )


@pytest.mark.parametrize(
    "spec,missing,conditional,group,listed,usage",
    [
        (
            GROUPED,
            ["--rewrite"],
            [],
            True,
            f"  --rewrite <FIX>\n  {GROUP}\n",
            "Usage: x run --lang <LANG> --rewrite <FIX> --update-all "
            f"{GROUP} <FILE> [PATHS]...",
        ),
        (
            GROUPED,
            [],
            ["--rewrite"],
            True,
            f"  --rewrite <FIX>\n  {GROUP}\n",
            "Usage: x run --lang <LANG> --update-all --rewrite <FIX> "
            f"{GROUP} <FILE> [PATHS]...",
        ),
        (
            CommandSpec(
                name="plain",
                arguments=(Argument("--lang", required=True, metavar="LANG"),),
            ),
            ["--lang"],
            [],
            False,
            "  --lang <LANG>\n",
            "Usage: x run --lang <LANG>",
        ),
    ],
    ids=[
        "required-option-and-group",
        "conditional-option-and-group",
        "option",
    ],
)
def test_clap_missing_lists_the_options_then_the_group(
    spec, missing, conditional, group, listed, usage
):
    # clap_builder 4.6.7 on this grammar: --rewrite required by a typed
    # --update-all (`requires`) is named before it in the usage line; one
    # required once --update-all is typed (`required_if_eq`) after it.
    assert clap_missing(
        "x run", spec, missing, group, ["--update-all"], 0, conditional
    ) == (
        "error: the following required arguments were not provided:\n"
        f"{listed}\n{usage}\n\nFor more information, try '--help'.\n"
    )


@pytest.mark.parametrize(
    "argv,word,usage",
    [
        (["--bogus"], "--bogus", f"[OPTIONS] --lang <LANG> {GROUP} <FILE>"),
        (["-p", "a", "--bogus=1"], "--bogus", f"--lang <LANG> {GROUP} <FILE>"),
        (["f", "--bogus"], "--bogus", f"--lang <LANG> {GROUP} <FILE>"),
        (["-p", "a"], "--gone", f"[OPTIONS] --lang <LANG> {GROUP} <FILE>"),
    ],
    ids=["first-word", "after-an-option", "after-an-operand", "not-typed"],
)
def test_an_unknown_argument_s_usage_rebuilds_what_came_before_it(
    argv, word, usage
):
    # clap prints the leaf's own usage when nothing came before the word.
    assert _seen_usage("x run", GROUPED, argv, word) == (
        f"Usage: x run {usage} [PATHS]..."
    )


# A clap leaf with the groups clap's derive makes beside a required
# option: a one-member group, a group holding a member this grammar leaves
# out (named as clap prints it), an optional operand and one clap lets go
# empty.
VALUED = GroupedCommand(
    name="copy",
    groups=(("--mailbox",), ("--json", "--plain")),
    empty_operands=("EXTRA",),
    arguments=(
        Argument("-j", "--json", action="store_true"),
        Argument("--quiet", action="store_true"),
        Argument("-m", "--mailbox", metavar="NAME"),
        Argument("-t", "--to", required=True, metavar="NAME"),
        Argument("-f", "--from", metavar="NAME"),
        Argument("SOURCE", nargs="?"),
        Argument("EXTRA", nargs="*"),
    ),
)
SLOTS = "[SOURCE] [EXTRA]..."


# What clap 4.6's write_args prints for a refused `--quiet=x`: every
# required option first, given or not, then the options clap has taken,
# the flag, the groups in the order a member was typed, then the operand
# slots. clap commits a value only when it reads the next argument, so
# an option whose value is the last word, or the operand typed last, is
# not counted; a committed operand is angled unless it may be empty.
@pytest.mark.parametrize(
    "argv,usage",
    [
        ([], f"--to <NAME> --quiet {SLOTS}"),
        (
            ["-f", "B", "--to", "A"],
            f"--to <NAME> --from <NAME> --quiet {SLOTS}",
        ),
        (["--to", "A", "-f", "B"], f"--to <NAME> --quiet {SLOTS}"),
        (["--quiet"], f"--to <NAME> --quiet {SLOTS}"),
        (["-jf", "B"], f"--to <NAME> --quiet <--json|--plain> {SLOTS}"),
        (["s"], f"--to <NAME> --quiet {SLOTS}"),
        (
            ["s", "e", "--json"],
            "--to <NAME> --quiet <--json|--plain> <SOURCE> [EXTRA]...",
        ),
        (
            ["s", "e", "e", "--json"],
            "--to <NAME> --quiet <--json|--plain> <SOURCE> [EXTRA]...",
        ),
        (
            ["--json", "-m", "M", "--from=B"],
            "--to <NAME> --from <NAME> --quiet <--json|--plain> "
            f"<--mailbox <NAME>> {SLOTS}",
        ),
    ],
    ids=[
        "nothing-typed",
        "required-pending",
        "option-pending",
        "flag-typed-twice",
        "cluster-option-pending",
        "operand-pending",
        "operands-committed",
        "operand-run-committed",
        "groups-in-typed-order",
    ],
)
def test_clap_value_refusal_names_what_clap_holds(argv, usage):
    assert clap_value_refusal(
        "x copy", VALUED, [*argv, "--quiet=x"], len(argv)
    ) == (
        "error: unexpected value 'x' for '--quiet' found; no more were "
        f"expected\n\nUsage: x copy {usage}\n\nFor more information, try "
        "'--help'.\n"
    )


# The required group stands before the others, a member typed shows only
# inside it, and a node that needs a verb closes the line with one.
def test_clap_value_refusal_puts_the_required_group_first_and_a_verb_last():
    refused = clap_value_refusal(
        "x run", GROUPED, ["-p", "a", "f", "--update-all=x"], 3, command=True
    )
    assert refused.splitlines()[2] == (
        f"Usage: x run --lang <LANG> --update-all {GROUP} <FILE> [PATHS]... "
        "<COMMAND>"
    )


# Every operand of a run into one slot is held together until clap reads
# the next argument, so the slot stays square however many were typed.
def test_clap_value_refusal_holds_a_run_of_operands_into_one_slot():
    refused = clap_value_refusal(
        "x run", GROUPED, ["f", "a", "b", "--update-all=x"], 3
    )
    assert refused.splitlines()[2] == (
        f"Usage: x run --lang <LANG> --update-all {GROUP} <FILE> [PATHS]..."
    )


# A glob can put thousands of paths before the refused flag. Where an
# option was first typed only moves forward as the line grows, and the
# operands come from the whole line's parse, so the refusal halves the
# line's prefixes rather than parsing one per word: 2,000 paths, an option
# typed halfway, take a few dozen parses, not 2,000 growing ones.
def test_clap_value_refusal_parses_a_long_line_a_few_dozen_times(monkeypatch):
    real = parse_command
    calls = 0

    def counted(*args, **kwargs):
        nonlocal calls
        calls += 1
        return real(*args, **kwargs)

    monkeypatch.setattr("mirage.commands.cli.refusal.parse_command", counted)
    paths = [f"f{n}" for n in range(1000)]
    argv = [*paths, "-p", "a", *paths, "--update-all=x"]
    refused = clap_value_refusal("x run", GROUPED, argv, len(argv) - 1)
    assert refused.splitlines()[2] == (
        f"Usage: x run --lang <LANG> --update-all {GROUP} <FILE> <PATHS>..."
    )
    assert calls < 60


# A prefix that stops inside an option's values reads a value as an
# operand, so the operands are placed by the whole line's parse. These are
# what clap 4.6.7 prints for a leaf whose --two takes two values and whose
# FILE may be left out: a file typed last is still pending, so its slot
# stays square, and the option names its value once for each it takes.
TWO = CommandSpec(
    name="x",
    arguments=(
        Argument("--two", nargs=2, metavar="V"),
        Argument("FILE", nargs="?"),
    ),
)


@pytest.mark.parametrize(
    ("argv", "usage"),
    [
        (["--two", "a", "b", "f"], "Usage: x --two <V> <V> --help [FILE]"),
        (["--two", "a", "b"], "Usage: x --help [FILE]"),
        (["f", "--two", "a", "b"], "Usage: x --help <FILE>"),
        (["--two", "a"], "Usage: x --help [FILE]"),
    ],
    ids=["file-pending", "no-file", "file-typed-first", "one-value"],
)
def test_clap_value_refusal_places_operands_by_the_whole_line(argv, usage):
    refused = clap_value_refusal("x", TWO, [*argv, "--help=x"], len(argv))
    assert refused.splitlines()[2] == usage


def test_clap_exits_two_like_argparse_but_for_its_own_reason():
    assert leaf_refusal(
        UsageStyle.CLAP, ARGPARSE_MESSAGE, _refused(), "rm", SPEC
    ) == (ARGPARSE_MESSAGE, 2, None)


CLAP_FOOTER = "\n\nFor more information, try '--help'.\n"


def _himalaya_refusal(words: list[str]) -> tuple[str, int]:
    """What a himalaya leaf answers a bad line with, walked and parsed
    the way the executor runs it.

    Args:
        words (list[str]): the words after the head.
    """
    result = walk("himalaya", HIMALAYA.spec, words)
    assert result.leaf is not None
    prog = " ".join(["himalaya", *result.path])
    grammar = leaf_parse(HIMALAYA.spec, result.leaf, result.path)
    parsed = parse_flags(
        list(result.argv),
        grammar.spec,
        prog,
        "/",
        unknown_is_operand=grammar.unknown_is_operand,
        abbreviations=grammar.abbreviations,
    )
    error = clap_argument_refusal(
        prog, grammar.spec, parsed, result.argv, grammar.mirage_help
    )
    if error is not None:
        return error.decode(), 2
    refusal = option_error(prog, parsed)
    assert refusal is not None
    msg, code, shown = leaf_refusal(
        UsageStyle.CLAP,
        refusal[0],
        parsed,
        " ".join(result.path),
        result.leaf,
        prog,
        result.argv,
    )
    assert shown is None
    return msg.decode(), code


# Each line and what the real himalaya 2.2.1 answers it with: a bad value
# names the option with its placeholder, an unknown option prints the
# leaf's usage line (with a tip where a `--` slot could take it), a
# missing required option echoes the operand slots, angled once typed,
# and a value on a flag names the groups a typed member opened (integ's
# hm_flag_value_names_a_given_required_option_first and
# hm_flag_value_names_groups_in_the_order_typed).
@pytest.mark.parametrize(
    ("words", "message"),
    [
        (
            ["mailbox", "list", "--counts", "--counts", "--help"],
            "error: the argument '--counts' cannot be used multiple times\n\n"
            "Usage: himalaya mailbox list [OPTIONS]" + CLAP_FOOTER,
        ),
        (
            ["mailbox", "list", "--bad", "--counts", "--counts", "--help"],
            "error: unexpected argument '--bad' found\n\n"
            "Usage: himalaya mailbox list [OPTIONS]" + CLAP_FOOTER,
        ),
        (
            ["mailbox", "list", "extra", "--help"],
            "error: unexpected argument 'extra' found\n\n"
            "Usage: himalaya mailbox list [OPTIONS]" + CLAP_FOOTER,
        ),
        (
            ["envelope", "list", "-p"],
            "error: a value is required for '--page <N>' but none was "
            "supplied" + CLAP_FOOTER,
        ),
        (
            ["envelope", "list", "--page", "x"],
            "error: invalid value 'x' for '--page <N>': invalid digit "
            "found in string" + CLAP_FOOTER,
        ),
        (
            ["flag", "add", "1", "-f", "nope"],
            "error: invalid value 'nope' for '--flag <FLAG>'\n"
            "  [possible values: seen, answered, flagged, draft]"
            + CLAP_FOOTER,
        ),
        (
            ["envelope", "list", "--bogus"],
            "error: unexpected argument '--bogus' found\n\n"
            "Usage: himalaya envelope list [OPTIONS]" + CLAP_FOOTER,
        ),
        (
            ["message", "send", "--bogus"],
            "error: unexpected argument '--bogus' found\n\n"
            "  tip: to pass '--bogus' as a value, use '-- --bogus'\n\n"
            "Usage: himalaya message send [OPTIONS] [-- <MESSAGE>...]"
            + CLAP_FOOTER,
        ),
        (
            ["message", "copy", "1"],
            "error: the following required arguments were not provided:\n"
            "  --to <NAME>\n\n"
            "Usage: himalaya message copy --to <NAME> <MESSAGE-IDS>..."
            + CLAP_FOOTER,
        ),
        (
            ["message", "copy"],
            "error: the following required arguments were not provided:\n"
            "  --to <NAME>\n\n"
            "Usage: himalaya message copy --to <NAME> [MESSAGE-IDS]..."
            + CLAP_FOOTER,
        ),
        (
            ["message", "copy", "--to", "A", "-f", "INBOX", "--json=x"],
            "error: unexpected value 'x' for '--json' found; no more were "
            "expected\n\nUsage: himalaya message copy --to <NAME> --json "
            "[MESSAGE-IDS]..." + CLAP_FOOTER,
        ),
        (
            ["flag", "add", "1", "--flag=seen", "--json=x"],
            "error: unexpected value 'x' for '--json' found; no more were "
            "expected\n\nUsage: himalaya flag add --json <MESSAGE-IDS> "
            "<--flag <FLAG>>" + CLAP_FOOTER,
        ),
        (
            ["message", "send", "--json=x"],
            "error: unexpected value 'x' for '--json' found; no more were "
            "expected\n\nUsage: himalaya message send --json "
            "[-- <MESSAGE>...]" + CLAP_FOOTER,
        ),
    ],
)
def test_a_clap_leaf_refuses_a_bad_option_as_himalaya_does(words, message):
    assert _himalaya_refusal(words) == (message, 2)


# parse_leaf answers a ParsedArgs, whose texts and paths are methods: the
# operands are read from its args, or every slot would read as typed.
def test_a_clap_refusal_reads_the_operands_of_a_parsed_args_too():
    result = walk("himalaya", HIMALAYA.spec, ["message", "copy"])
    assert result.leaf is not None
    prog = "himalaya message copy"
    parsed = parse_leaf(HIMALAYA, result, "/", prog)
    msg, code, _ = leaf_refusal(
        UsageStyle.CLAP, b"", parsed, "message copy", result.leaf, prog
    )
    assert (msg.decode(), code) == (
        "error: the following required arguments were not provided:\n"
        "  --to <NAME>\n\n"
        "Usage: himalaya message copy --to <NAME> [MESSAGE-IDS]..."
        + CLAP_FOOTER,
        2,
    )


def test_a_clap_operand_typed_without_its_double_dash_is_refused():
    send = find_node(HIMALAYA.spec, ["message", "send"])
    assert send is not None
    leaf = send[0]
    assert (
        clap_stray_operand("himalaya message send", leaf, ["hello"], ["hello"])
        == (
            "error: unexpected argument 'hello' found\n\n"
            "Usage: himalaya message send [OPTIONS] [-- <MESSAGE>...]"
            + CLAP_FOOTER
        ).encode()
    )
    assert (
        clap_stray_operand(
            "himalaya message send", leaf, ["hello"], ["--", "hello"]
        )
        is None
    )


def test_commander_words_a_short_option_left_without_its_value():
    spec = CommandSpec(arguments=(Argument("-d", "--depth", metavar="n"),))
    parsed = _refused(
        needs_value_options=["d"], option_error_kinds=["needs_value"]
    )
    assert leaf_refusal(
        UsageStyle.COMMANDER, ARGPARSE_MESSAGE, parsed, "crawl", spec
    ) == (b"error: option '-d, --depth <n>' argument missing\n", 2, None)


@pytest.mark.parametrize(
    "fields",
    [
        {"needs_value_options": ["-z"], "option_error_kinds": ["needs_value"]},
        {"invalid_int_options": [("-d", "x")], "option_error_kinds": ["int"]},
    ],
)
def test_commander_keeps_the_argparse_wording_it_has_none_of_its_own_for(
    fields,
):
    spec = CommandSpec(arguments=(Argument("-d", "--depth", metavar="n"),))
    assert leaf_refusal(
        UsageStyle.COMMANDER,
        ARGPARSE_MESSAGE,
        _refused(**fields),
        "crawl",
        spec,
    ) == (ARGPARSE_MESSAGE, 2, None)


def test_a_poppler_leaf_answers_a_bad_option_with_its_help_and_exit_99():
    spec = CommandSpec(arguments=(Argument("-f", type="int", help="first"),))
    assert leaf_refusal(
        UsageStyle.POPPLER,
        ARGPARSE_MESSAGE,
        _refused(),
        "",
        spec,
        "pdftotext",
    ) == (encode_text(poppler_help("pdftotext", spec)), 99, None)


def test_a_directory_refusal_is_worded_in_the_programs_dialect():
    assert directory_refusal(
        "tar", "nope", FsCondition.ENOENT, UsageStyle.ARGPARSE
    ) == (
        b"tar: cannot change directory to 'nope': No such file or directory\n",
        1,
    )
    assert directory_refusal(
        "git", "nope", FsCondition.ENOTDIR, UsageStyle.GIT
    ) == (b"fatal: cannot change to 'nope': Not a directory\n", 128)
