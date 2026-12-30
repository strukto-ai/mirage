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

from mirage.commands.spec import SPECS
from mirage.commands.spec.builtins import registered_spec
from mirage.commands.spec.compile import compile_spec
from mirage.commands.spec.parser import parse_command
from mirage.commands.spec.types import Argument, CommandSpec


def test_choices_violation_is_reported_not_raised():
    parsed = parse_command(
        SPECS["tee"], ["--output-error=bogus", "/f"], "/", "tee"
    )
    assert parsed.invalid_value_options == [
        (
            "--output-error",
            "bogus",
            ("warn", "warn-nopipe", "exit", "exit-nopipe"),
        ),
    ]
    ok = parse_command(SPECS["tee"], ["--output-error=warn", "/f"], "/", "tee")
    assert ok.invalid_value_options == []


# `tee --output-error` is one of the three spec-declared choices sets
# that GNU really matches as word choices, so the parser resolves a
# prefix and rewrites the bag to the canonical word. Measured on
# coreutils 9.7: `tee --output-error=exit-n` exits 0 (exit-nopipe) and
# `=w` is `ambiguous argument 'w'`.
def test_an_unambiguous_prefix_resolves_to_the_canonical_word():
    parsed = parse_command(
        SPECS["tee"], ["--output-error=warn-", "/f"], "/", "tee"
    )
    assert parsed.flags["--output-error"] == "warn-nopipe"
    assert parsed.invalid_value_options == []
    assert parsed.ambiguous_value_options == []


def test_an_exact_word_is_left_alone_and_not_read_as_a_prefix():
    parsed = parse_command(
        SPECS["tee"], ["--output-error=warn", "/f"], "/", "tee"
    )
    assert parsed.flags["--output-error"] == "warn"
    assert parsed.invalid_value_options == []


# The second table, so the rule is the option's and not one command's:
# measured on 9.7, `numfmt --to=s` is `si` and `--to=ie` is ambiguous
# between `iec` and `iec-i`.
def test_the_other_word_choice_table_resolves_its_own_prefixes():
    parsed = parse_command(SPECS["numfmt"], ["--to=s", "1"], "/", "numfmt")
    assert parsed.flags["--to"] == "si"
    assert parsed.ambiguous_value_options == []
    ambiguous = parse_command(SPECS["numfmt"], ["--to=ie", "1"], "/", "numfmt")
    assert ambiguous.option_error_kinds == ["ambiguous_value"]
    assert ambiguous.ambiguous_value_options == [
        ("--to", "ie", ("none", "si", "iec", "iec-i")),
    ]


def test_an_ambiguous_prefix_lands_in_its_own_list_and_on_the_tape():
    parsed = parse_command(
        SPECS["tee"], ["--output-error=w", "/f"], "/", "tee"
    )
    assert parsed.option_error_kinds == ["ambiguous_value"]
    assert parsed.ambiguous_value_options == [
        (
            "--output-error",
            "w",
            ("warn", "warn-nopipe", "exit", "exit-nopipe"),
        ),
    ]
    assert parsed.invalid_value_options == []
    # The value the line typed stays in the bag: nothing resolved it, and
    # the renderer names the word as typed.
    assert parsed.flags["--output-error"] == "w"


def test_the_empty_value_is_reported_ambiguous_not_invalid():
    parsed = parse_command(SPECS["tee"], ["--output-error=", "/f"], "/", "tee")
    assert parsed.ambiguous_value_options == [
        ("--output-error", "", ("warn", "warn-nopipe", "exit", "exit-nopipe")),
    ]


def test_prefix_matching_is_case_sensitive():
    parsed = parse_command(
        SPECS["tee"], ["--output-error=W", "/f"], "/", "tee"
    )
    assert parsed.invalid_value_options == [
        (
            "--output-error",
            "W",
            ("warn", "warn-nopipe", "exit", "exit-nopipe"),
        ),
    ]


# Prefix matching is opt-in per (command, option), so a choices set that
# is NOT one of the three compares the whole word, which is argparse's
# own rule for `choices`. CPython is the measured case: on 3.11.15
# `--check-hash-based-pycs a` and `al` are both refused where gnulib
# would have resolved them to `always`.
def test_a_choices_set_outside_the_table_takes_no_prefix():
    parsed = parse_command(
        SPECS["python3"],
        ["--check-hash-based-pycs=a", "-c", "x"],
        "/",
        "python3",
    )
    assert parsed.flags["--check-hash-based-pycs"] == "a"
    assert parsed.invalid_value_options == [
        ("--check-hash-based-pycs", "a", ("always", "default", "never")),
    ]


def test_a_choices_set_outside_the_table_still_takes_the_exact_word():
    parsed = parse_command(
        SPECS["python3"],
        ["--check-hash-based-pycs=always", "-c", "x"],
        "/",
        "python3",
    )
    assert parsed.flags["--check-hash-based-pycs"] == "always"
    assert parsed.invalid_value_options == []


# The empty word has no ambiguity wording to reach outside the table:
# nothing is an exact match, so it is invalid like any other
# non-candidate, and ambiguous_value_options stays empty.
def test_a_choices_set_outside_the_table_reports_the_empty_word_invalid():
    parsed = parse_command(
        SPECS["python3"],
        ["--check-hash-based-pycs=", "-c", "x"],
        "/",
        "python3",
    )
    assert parsed.invalid_value_options == [
        ("--check-hash-based-pycs", "", ("always", "default", "never")),
    ]
    assert parsed.ambiguous_value_options == []


# A mount author's own command is not a GNU program, so its choices are
# argparse's: `--mode=rem` is refused rather than resolved to `remove`.
# Nothing the author can write opts a custom spec into the table, which
# names three builtin Argument OBJECTS and is tested by identity.
@pytest.mark.parametrize("name", ["--mode", "mode"])
def test_a_custom_spec_never_inherits_word_choice(name):
    spec = CommandSpec(arguments=(Argument(name, choices=("read", "remove")),))
    parsed = parse_command(
        spec, [name, "rem"] if name.startswith("-") else ["rem"], "/", "mycmd"
    )
    assert (
        parsed.flags[name] if name.startswith("-") else parsed.texts()[0]
    ) == "rem"
    assert parsed.invalid_value_options == [
        (name, "rem", ("read", "remove")),
    ]
    # Even naming it after a real word-choice option changes nothing.
    named = CommandSpec(arguments=(Argument("--to", choices=("none", "si")),))
    assert parse_command(
        named, ["--to=s"], "/", "mycmd"
    ).invalid_value_options == [
        ("--to", "s", ("none", "si")),
    ]


# A mount may register a command under a builtin's own name, so the
# name is not the identity. A custom `tee` that reproduces GNU tee's
# `--output-error` field for field still compares the whole word: the
# option it declares is its own object, not the one the builtin spec
# holds. Argument is a frozen dataclass, so this lookalike is `==` to the
# builtin's and hashes with it -- only `is` tells them apart, which is
# why the table is not a frozenset of options.
def test_a_command_that_borrows_a_builtin_name_borrows_no_word_choice():
    lookalike = Argument(
        "--output-error",
        nargs="?",
        attached_only=True,
        choices=("warn", "warn-nopipe", "exit", "exit-nopipe"),
    )
    builtin = next(
        o for o in SPECS["tee"].arguments if "--output-error" in o.names
    )
    assert lookalike == builtin and lookalike is not builtin
    parsed = parse_command(
        CommandSpec(arguments=(lookalike,)),
        ["--output-error=exit-n"],
        "/",
        "tee",
    )
    assert parsed.flags["--output-error"] == "exit-n"
    assert parsed.invalid_value_options == [
        (
            "--output-error",
            "exit-n",
            ("warn", "warn-nopipe", "exit", "exit-nopipe"),
        ),
    ]


# The registry never hands the parser the spec the builtin declared: it
# appends --help/--version and parses the COPY (commands/registry.py), so
# `spec is SPECS[name]` is False for every builtin by the time a line is
# read. Identity of the Argument survives that copy, which is the whole
# reason the table names options rather than specs -- keying on the spec
# would disable word choices everywhere while every unit test that passes
# SPECS[name] straight in kept passing.
def test_word_choice_survives_the_copy_the_registry_parses():
    tee = SPECS["tee"]
    registered = registered_spec("tee", tee)
    assert registered is not tee
    parsed = parse_command(registered, ["--output-error=exit-n"], "/", "tee")
    assert parsed.flags["--output-error"] == "exit-nopipe"
    assert parsed.invalid_value_options == []


# A spec built to look exactly like tee's is equal to it field for field
# but compiles to tables of its own, as compile_spec caches per spec object.
# The word-choice decision is read off the spec all the same, so the clone
# never inherits it and the real tee never loses it, whichever of the two
# compiled first. Both directions are checked because the wrong one is
# order-dependent.
def test_a_structural_twin_of_a_builtin_spec_shares_no_word_choice():
    tee = SPECS["tee"]
    twin = CommandSpec(
        description=tee.description,
        arguments=tuple(
            Argument(
                *o.names,
                **{
                    f: getattr(o, f)
                    for f in o.__dataclass_fields__
                    if f != "names"
                },
            )
            for o in tee.arguments
        ),
    )
    assert twin == tee and twin is not tee
    assert compile_spec(twin) is compile_spec(twin)
    assert compile_spec(twin) is not compile_spec(tee)
    assert parse_command(
        twin, ["--output-error=exit-n"], "/", "tee"
    ).invalid_value_options == [
        (
            "--output-error",
            "exit-n",
            ("warn", "warn-nopipe", "exit", "exit-nopipe"),
        ),
    ]
    # and the builtin still resolves, whichever was compiled first
    assert (
        parse_command(tee, ["--output-error=exit-n"], "/", "tee").flags[
            "--output-error"
        ]
        == "exit-nopipe"
    )


# An installed CLI's node is outside the table for the same reason, so
# `gh issue list --state=o` is refused where GNU would resolve it. The
# CLI's group level already enforces its choices exactly
# (walk._finish_node), so a leaf that prefix-matched would make one
# Argument.choices mean two things inside one tree. unknown_is_operand
# says nothing about this: it governs the dash word, not the value.
def test_a_cli_node_compares_the_whole_choice_word():
    spec = CommandSpec(
        arguments=(Argument("--state", choices=("open", "closed", "all")),)
    )
    parsed = parse_command(
        spec, ["--state=o"], "/", "gh", unknown_is_operand=True
    )
    assert parsed.flags["--state"] == "o"
    assert parsed.invalid_value_options == [
        ("--state", "o", ("open", "closed", "all")),
    ]
    exact = parse_command(
        spec, ["--state=open"], "/", "gh", unknown_is_operand=True
    )
    assert exact.flags["--state"] == "open"
    assert exact.invalid_value_options == []
    # The same spec parsed without the flag answers identically, which
    # is the point: the choice rule is the table's, not the call's.
    strict = parse_command(spec, ["--state=o"], "/", "gh")
    assert strict.invalid_value_options == [
        ("--state", "o", ("open", "closed", "all")),
    ]


def test_choices_exempt_bare_optional_value_form():
    parsed = parse_command(SPECS["tee"], ["--output-error", "/f"], "/", "tee")
    assert parsed.flags["--output-error"] is True
    assert parsed.invalid_value_options == []


def test_choices_check_every_value_of_a_multiple_flag():
    spec = CommandSpec(
        arguments=(Argument("-m", action="append", choices=("x", "y")),)
    )
    parsed = parse_command(spec, ["-m", "x", "-m", "z"], "/")
    assert parsed.invalid_value_options == [("-m", "z", ("x", "y"))]


def test_every_occurrence_of_a_word_choice_flag_is_resolved_as_read():
    # Each occurrence goes through the table as it is scanned, so the one
    # the bag drops is still refused and the one it keeps is still
    # rewritten to its candidate.
    parsed = parse_command(
        SPECS["numfmt"], ["--to=ie", "--to=s", "1"], "/", "numfmt"
    )
    assert parsed.flags["--to"] == "si"
    assert parsed.ambiguous_value_options == [
        ("--to", "ie", ("none", "si", "iec", "iec-i")),
    ]


def test_choices_check_every_occurrence_of_a_scalar_flag():
    # GNU refuses the argument as it is scanned (`numfmt --to=bogus
    # --to=si` is refused for bogus), so the value the bag dropped is
    # checked too, in line order.
    parsed = parse_command(
        SPECS["numfmt"], ["--to=bogus", "--to=si", "1"], "/"
    )
    assert parsed.flags["--to"] == "si"
    assert parsed.invalid_value_options == [
        ("--to", "bogus", ("none", "si", "iec", "iec-i")),
    ]
    ok = parse_command(SPECS["numfmt"], ["--to=si", "--to=si", "1"], "/")
    assert ok.invalid_value_options == []


def test_the_first_refused_value_on_the_line_is_reported_first():
    # GNU stops at the first bad argument it reads, whatever its option
    # and whatever check refuses it, so the kinds tape carries each
    # refusal's tag in scan order for the reporter to follow.
    spec = CommandSpec(
        arguments=(
            Argument("-n", type="int"),
            Argument("--mode", choices=("a", "b")),
        )
    )
    parsed = parse_command(spec, ["--mode", "bad", "-n", "abc"], "/")
    assert parsed.option_error_kinds == ["value", "int"]
    assert parsed.invalid_value_options == [("--mode", "bad", ("a", "b"))]
    assert parsed.invalid_int_options == [("-n", "abc")]
    parsed = parse_command(
        SPECS["numfmt"], ["--from=bad1", "--to=bad2", "1"], "/"
    )
    assert parsed.option_error_kinds == ["value", "value"]
    assert [dest for dest, _, _ in parsed.invalid_value_options] == [
        "--from",
        "--to",
    ]


def test_refused_at_counts_what_the_tape_read_before_each_refusal():
    # GNU's getopt loop takes every option before the word it refuses, so
    # a program checking its own options in order reads that many first.
    spec = SPECS["sort"]
    parsed = parse_command(spec, ["--sort=bogus", "-n", "-S"], "/", "sort")
    assert parsed.refused_at == [2]
    assert parsed.option_error_kinds == ["needs_value"]
    assert (
        parse_command(spec, ["-n", "--sort=x"], "/", "sort").refused_at == []
    )
    assert parse_command(spec, ["--nope", "-n"], "/", "sort").refused_at == [0]
    # The letters of a cluster before the one refused are read first.
    for argv in (["-cCx"], ["-cCS"]):
        parsed = parse_command(spec, argv, "/", "sort")
        assert parsed.refused_at == [2]
        assert parsed.flags.occurrences == [("-c", True), ("-C", True)]
    choices = CommandSpec(
        arguments=(Argument("-n"), Argument("--mode", choices=("a", "b")))
    )
    parsed = parse_command(choices, ["-n", "1", "--mode=c", "-n", "2"], "/")
    assert parsed.refused_at == [1]
    # One entry per refusal, each where the tape stood when it was made:
    # du's loop goes on past each one.
    parsed = parse_command(
        SPECS["du"], ["--nope", "-d", "x", "--bogus", "-s", "--max"], "/", "du"
    )
    assert parsed.option_error_kinds == ["invalid", "invalid", "needs_value"]
    assert parsed.refused_at == [0, 1, 2]


def test_int_check_covers_every_occurrence_of_a_scalar_flag():
    spec = CommandSpec(arguments=(Argument("-n", type="int"),))
    parsed = parse_command(spec, ["-n", "abc", "-n", "3"], "/")
    assert parsed.flags["-n"] == "3"
    assert parsed.invalid_int_options == [("-n", "abc")]


@pytest.mark.parametrize("name", ["--port", "port"])
def test_int_typed_value_is_reported_not_raised(name):
    spec = CommandSpec(arguments=(Argument(name, type="int"),))
    prefix = [name] if name.startswith("-") else ["--"]
    parsed = parse_command(spec, [*prefix, "abc"], "/")
    assert parsed.invalid_int_options == [(name, "abc")]
    ok = parse_command(spec, [*prefix, "-42"], "/")
    assert ok.invalid_int_options == []
    assert (ok.flags[name] if name.startswith("-") else ok.texts()[0]) == "-42"


def test_int_typed_multiple_checks_every_value():
    spec = CommandSpec(
        arguments=(Argument("--id", type="int", action="append"),)
    )
    parsed = parse_command(spec, ["--id", "1", "--id", "x"], "/")
    assert parsed.invalid_int_options == [("--id", "x")]


def test_typed_values_reject_unicode_digits():
    # python's \d also matches Unicode digits (int('١٢') is 12), which
    # JS /\d/ and GNU's C-locale parsers reject — both languages must
    # report the same strings invalid.
    int_spec = CommandSpec(arguments=(Argument("--port", type="int"),))
    parsed = parse_command(int_spec, ["--port", "١٢"], "/")
    assert parsed.invalid_int_options == [("--port", "١٢")]
    float_spec = CommandSpec(arguments=(Argument("--q", type="float"),))
    parsed = parse_command(float_spec, ["--q", "٣.٥"], "/")
    assert parsed.invalid_float_options == [("--q", "٣.٥")]


@pytest.mark.parametrize("name", ["--ratio", "ratio"])
def test_float_typed_value_is_reported_not_raised(name):
    spec = CommandSpec(
        arguments=(
            Argument(
                name, type="float", nargs="+" if name == "ratio" else None
            ),
        )
    )
    prefix = [name] if name.startswith("-") else ["--"]
    parsed = parse_command(spec, [*prefix, "5x"], "/")
    assert parsed.invalid_float_options == [(name, "5x")]
    for good in ("2.5", "-3", ".5", "1e3", "+0.25"):
        ok = parse_command(spec, [*prefix, good], "/")
        assert ok.invalid_float_options == []
        assert (
            ok.flags[name] == good
            if name.startswith("-")
            else ok.texts() == [good]
        )
    for bad in ("inf", "nan", "1_000", "5x", "."):
        refused = parse_command(spec, [*prefix, bad], "/")
        assert refused.invalid_float_options == [(name, bad)]

    if name == "ratio":
        assert parse_command(
            spec, ["0.5", "bad", "2"], "/"
        ).invalid_float_options == [(name, "bad")]
