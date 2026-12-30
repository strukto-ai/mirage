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
from mirage.commands.spec.constants import PARSE_KEPT_CHARS, PARSES_KEPT
from mirage.commands.spec.parser import (
    parse_command,
    parse_to_kwargs,
    word_paths,
)
from mirage.commands.spec.types import Argument, CommandSpec


def test_grep_positional_pattern_then_path():
    parsed = parse_command(SPECS["grep"], ["orange", "/data/a.txt"], "/")
    assert parsed.texts() == ["orange"]
    assert parsed.paths() == ["/data/a.txt"]


def test_grep_dash_e_frees_positional_slot_for_path():
    parsed = parse_command(SPECS["grep"], ["-e", "orange", "/data/a.txt"], "/")
    assert parsed.flags["--regexp"] == ["orange"]
    assert parsed.texts() == []
    assert parsed.paths() == ["/data/a.txt"]


def test_grep_dash_e_with_flags_and_multiple_paths():
    parsed = parse_command(
        SPECS["grep"], ["-n", "-e", "pat", "/a.txt", "/b.txt"], "/"
    )
    assert parsed.flags["--line-number"] is True
    assert parsed.flags["--regexp"] == ["pat"]
    assert parsed.paths() == ["/a.txt", "/b.txt"]


def test_grep_dash_e_without_path_leaves_args_empty():
    parsed = parse_command(SPECS["grep"], ["-e", "orange"], "/")
    assert parsed.texts() == []
    assert parsed.paths() == []


def test_zgrep_dash_e_frees_positional_slot_for_path():
    parsed = parse_command(SPECS["zgrep"], ["-e", "orange", "/data/a.gz"], "/")
    assert parsed.flags["--regexp"] == ["orange"]
    assert parsed.texts() == []
    assert parsed.paths() == ["/data/a.gz"]


def test_grep_repeated_dash_e_accumulates_newline_joined():
    parsed = parse_command(
        SPECS["grep"], ["-e", "foo", "-e", "bar", "/a.txt"], "/"
    )
    assert parsed.flags["--regexp"] == ["foo", "bar"]
    assert parsed.texts() == []
    assert parsed.paths() == ["/a.txt"]


def test_grep_repeated_dash_e_attached_value_accumulates():
    parsed = parse_command(
        SPECS["grep"], ["-e", "foo", "-ebar", "/a.txt"], "/"
    )
    assert parsed.flags["--regexp"] == ["foo", "bar"]
    assert parsed.paths() == ["/a.txt"]


def test_non_multiple_value_flag_keeps_last_value():
    parsed = parse_command(SPECS["grep"], ["-m", "1", "-m", "2", "pat"], "/")
    assert parsed.flags["--max-count"] == "2"


def test_provided_by_only_skips_slot_when_flag_present():
    spec = CommandSpec(
        arguments=(
            Argument("-e"),
            Argument("text", nargs="?", metavar="", provided_by=("-e",)),
            Argument("paths", type="path", nargs="*", metavar=""),
        )
    )
    with_flag = parse_command(spec, ["-e", "pat", "/x"], "/")
    assert with_flag.paths() == ["/x"]
    without_flag = parse_command(spec, ["pat", "/x"], "/")
    assert without_flag.texts() == ["pat"]
    assert without_flag.paths() == ["/x"]


def test_grep_dash_f_frees_positional_and_routes_pattern_file():
    parsed = parse_command(SPECS["grep"], ["-f", "pats.txt", "a.txt"], "/data")
    assert parsed.flags["--file"] == ["/data/pats.txt"]
    assert parsed.texts() == []
    assert parsed.paths() == ["/data/a.txt"]
    assert parsed.path_flag_values == ["/data/pats.txt"]


def test_optional_long_path_value_routes_attached_argument():
    parsed = parse_command(
        SPECS["mktemp"], ["--tmpdir=staging", "file.XXXX"], "/data"
    )
    assert parsed.flags["--tmpdir"] == "/data/staging"
    assert parsed.path_flag_values == ["/data/staging"]


def test_find_expression_words_are_text_operands():
    # A rule may name them, and none is a start point.
    parsed = parse_command(
        SPECS["find"], ["d", "!", "(", "-name", "x", ")"], cwd="/w"
    )
    assert parsed.raw_operands == [
        ("d", "path"),
        ("!", "str"),
        ("(", "str"),
        (")", "str"),
    ]
    assert parsed.paths() == ["/w/d"]


def test_grep_dash_e_and_dash_f_together():
    parsed = parse_command(
        SPECS["grep"], ["-e", "foo", "-f", "/p.txt", "/a.txt"], "/"
    )
    assert parsed.flags["--regexp"] == ["foo"]
    assert parsed.flags["--file"] == ["/p.txt"]
    assert parsed.paths() == ["/a.txt"]


def test_grep_repeated_dash_f_accumulates_and_routes_each_file():
    parsed = parse_command(
        SPECS["grep"], ["-f", "p1.txt", "-f", "p2.txt", "a.txt"], "/data"
    )
    assert parsed.flags["--file"] == ["/data/p1.txt", "/data/p2.txt"]
    assert parsed.paths() == ["/data/a.txt"]
    assert parsed.path_flag_values == ["/data/p1.txt", "/data/p2.txt"]


def test_rg_dash_e_frees_positional_and_accumulates():
    parsed = parse_command(SPECS["rg"], ["-e", "foo", "-e", "bar", "/x"], "/")
    assert parsed.flags["--regexp"] == ["foo", "bar"]
    assert parsed.texts() == []
    assert parsed.paths() == ["/x"]


def test_rg_dash_f_dash_stays_stdin_as_grep_does():
    # Resolved against the cwd, `-` became a pattern file named `/-`.
    parsed = parse_command(
        SPECS["rg"], ["-f", "-", "/a.txt"], "/data", cmd_name="rg"
    )
    assert parsed.flags["--file"] == ["-"]
    assert parsed.paths() == ["/a.txt"]


def test_awk_dash_f_frees_positional_slot_for_paths():
    parsed = parse_command(
        SPECS["awk"], ["-f", "/prog.awk", "/data/a.txt", "/data/b.txt"], "/"
    )
    assert parsed.texts() == []
    assert parsed.paths() == ["/data/a.txt", "/data/b.txt"]


def test_awk_repeated_dash_f_accumulates_and_routes_each_file():
    parsed = parse_command(
        SPECS["awk"], ["-f", "/p1.awk", "-f", "/p2.awk", "/data/a.txt"], "/"
    )
    assert parsed.flags["-f"] == ["/p1.awk", "/p2.awk"]
    assert parsed.texts() == []
    assert parsed.paths() == ["/data/a.txt"]


def test_overflow_operands_pass_through_like_last_slot():
    parsed = parse_command(
        SPECS["uniq"], ["a.txt", "b.txt", "c.txt"], cwd="/data"
    )
    assert [k for _, k in parsed.args] == ["path"] * 3

    parsed = parse_command(SPECS["tr"], ["a", "b", "extra.txt"], cwd="/data")
    assert [k for _, k in parsed.args] == ["str"] * 3


def test_required_option_reported_when_absent():
    spec = CommandSpec(arguments=(Argument("--out", required=True),))
    missing = parse_command(spec, [], "/")
    assert missing.missing_required_options == ["--out"]
    present = parse_command(spec, ["--out", "x"], "/")
    assert present.missing_required_options == []


def test_default_lands_as_if_typed_and_satisfies_required():
    spec = CommandSpec(
        arguments=(Argument("--mode", required=True, default="fast"),)
    )
    parsed = parse_command(spec, [], "/")
    assert parsed.flags["--mode"] == "fast"
    assert parsed.missing_required_options == []
    typed = parse_command(spec, ["--mode", "slow"], "/")
    assert typed.flags["--mode"] == "slow"


def test_path_default_resolves_and_routes():
    spec = CommandSpec(
        arguments=(Argument("--file", type="path", default="cfg.txt"),)
    )
    parsed = parse_command(spec, [], "/data")
    assert parsed.flags["--file"] == "/data/cfg.txt"
    assert parsed.path_flag_values == ["/data/cfg.txt"]


def test_multiple_default_lands_as_one_element_list():
    spec = CommandSpec(
        arguments=(
            Argument(
                "-f", "--file", type="path", action="append", default="cfg.txt"
            ),
        )
    )
    parsed = parse_command(spec, [], "/data")
    assert parsed.flags["--file"] == ["/data/cfg.txt"]
    assert parsed.path_flag_values == ["/data/cfg.txt"]
    typed = parse_command(spec, ["-f", "a", "-f", "b"], "/data")
    assert typed.flags["--file"] == ["/data/a", "/data/b"]


def test_args_turns_later_operands_into_text():
    parsed = parse_command(
        SPECS["jq"], ["--args", ".", "a", "/etc/passwd"], "/"
    )
    assert parsed.texts() == [".", "a", "/etc/passwd"]
    assert parsed.paths() == []


def test_jsonargs_turns_later_operands_into_text():
    parsed = parse_command(SPECS["jq"], ["--jsonargs", ".", "1"], "/")
    assert parsed.texts() == [".", "1"]
    assert parsed.paths() == []


def test_operands_stay_paths_without_the_args_flags():
    parsed = parse_command(SPECS["jq"], [".", "/d/a.json"], "/")
    assert parsed.texts() == ["."]
    assert parsed.paths() == ["/d/a.json"]


def test_jq_operands_typed_before_args_stay_input_files():
    # jq 1.8.2's option loop files each operand as it reads it: only the
    # operands after the first --args or --jsonargs are positional values.
    parsed = parse_command(
        SPECS["jq"], [".", "/d/a.json", "--args", "x", "/d/b.json"], "/", "jq"
    )
    assert parsed.texts() == [".", "x", "/d/b.json"]
    assert parsed.paths() == ["/d/a.json"]
    assert parsed.word_kinds == ["str", "path", "str", "str", "str"]


def test_jq_program_typed_after_jsonargs_is_still_the_program():
    parsed = parse_command(
        SPECS["jq"], ["--jsonargs", ".", "1", "--args", "a"], "/", "jq"
    )
    assert parsed.texts() == [".", "1", "a"]
    assert parsed.paths() == []


def test_jq_operands_after_dash_dash_keep_the_mode():
    parsed = parse_command(
        SPECS["jq"], [".", "--args", "--", "-x", "--jsonargs"], "/", "jq"
    )
    assert parsed.texts() == [".", "-x", "--jsonargs"]


def test_jq_args_after_dash_dash_is_an_input_file():
    parsed = parse_command(SPECS["jq"], [".", "--", "--args", "a"], "/", "jq")
    assert parsed.texts() == ["."]
    assert parsed.paths() == ["/--args", "/a"]


def test_jq_from_file_operand_before_args_is_an_input_file():
    parsed = parse_command(
        SPECS["jq"], ["-f", "p.jq", "in.json", "--args", "b"], "/d", "jq"
    )
    assert parsed.paths() == ["/d/in.json"]
    assert parsed.texts() == ["b"]


def test_tar_mode_typed_after_the_names_still_makes_them_members():
    # GNU tar 1.35 reads the whole line first: `tar -f a.tar d/m -t` lists
    # d/m, as `tar -f a.tar -t d/m` does.
    parsed = parse_command(
        SPECS["tar"], ["-f", "/d/a.tar", "d/m", "-t"], "/", "tar"
    )
    assert parsed.texts() == ["d/m"]
    assert parsed.paths() == []


def test_tar_old_style_cluster_parses_as_flags():
    parsed = parse_command(SPECS["tar"], ["xzf", "/data/a.tgz"], "/")
    assert parsed.flags["--extract"] is True
    assert parsed.flags["--gzip"] is True
    assert parsed.flags["--file"] == "/data/a.tgz"
    assert parsed.paths() == []
    assert parsed.path_flag_values == ["/data/a.tgz"]


def test_tar_old_style_cluster_word_is_text_not_a_path():
    # The cluster carries no dash, so without a TEXT kind the shape
    # heuristic would classify it and dispatch would re-read it as a
    # resolved path instead of letters.
    parsed = parse_command(SPECS["tar"], ["xzf", "/data/a.tgz"], "/")
    assert parsed.word_kinds == ["str", "path"]


def test_tar_old_style_operands_keep_their_argv_slots():
    parsed = parse_command(
        SPECS["tar"],
        ["czf", "/data/a.tgz", "/data/one.txt", "/data/two.txt"],
        "/",
    )
    assert parsed.paths() == ["/data/one.txt", "/data/two.txt"]
    assert parsed.word_kinds == ["str", "path", "path", "path"]


def test_tar_old_style_two_value_letters_bind_in_letter_order():
    parsed = parse_command(
        SPECS["tar"], ["xfC", "/data/a.tgz", "/data/out"], "/"
    )
    assert parsed.flags["--file"] == "/data/a.tgz"
    assert parsed.flags["--directory"] == ["/data/out"]


def test_tar_old_style_value_letter_before_bool_letter():
    parsed = parse_command(SPECS["tar"], ["cfz", "/data/a.tgz"], "/")
    assert parsed.flags["--file"] == "/data/a.tgz"
    assert parsed.flags["--gzip"] is True


def test_tar_old_style_missing_argument_is_reported_not_raised():
    parsed = parse_command(SPECS["tar"], ["xzf"], "/")
    assert parsed.old_option_needs_value == "f"


def test_tar_old_style_undeclared_letter_reports_the_char():
    parsed = parse_command(SPECS["tar"], ["xQz", "/data/a.tgz"], "/")
    assert parsed.invalid_options == ["Q"]
    assert parsed.old_option_needs_value is None


def test_tar_dashed_line_reports_no_old_option():
    parsed = parse_command(
        SPECS["tar"], ["-x", "-z", "-f", "/data/a.tgz"], "/"
    )
    assert parsed.old_option_needs_value is None
    assert parsed.word_kinds == ["str", "str", "str", "path"]


def test_tar_old_style_still_accepts_long_options_after_the_cluster():
    parsed = parse_command(
        SPECS["tar"],
        ["xzf", "/data/a.tgz", "--strip-components", "1", "-C", "/data/out"],
        "/",
    )
    assert parsed.flags["--strip-components"] == "1"
    assert parsed.flags["--directory"] == ["/data/out"]


def test_old_option_style_is_off_for_every_other_command():
    # A first word with no dash stays an operand everywhere else.
    parsed = parse_command(SPECS["gzip"], ["dkf"], "/")
    assert parsed.paths() == ["/dkf"]
    assert parsed.old_option_needs_value is None


@pytest.mark.parametrize(
    "argv",
    [
        ["-o/data/s1.txt", "/data/in.txt"],
        ["-uo/data/s1.txt", "/data/in.txt"],
        ["--output=/data/s1.txt", "/data/in.txt"],
    ],
)
def test_option_word_carrying_its_path_is_text(argv):
    # A None kind sent the word to the shape heuristic, which read
    # `-o/data/s1.txt` as the relative path <cwd>/-o/data/s1.txt, so sort
    # got a phantom input file and no output option at all.
    parsed = parse_command(SPECS["sort"], argv, "/")
    assert parsed.word_kinds == ["str", "path"]
    assert parsed.path_flag_values == ["/data/s1.txt"]
    assert parsed.paths() == ["/data/in.txt"]


def test_value_word_keeps_its_option_kind():
    parsed = parse_command(
        SPECS["sort"], ["-o", "/data/s1.txt", "/data/in.txt"], "/"
    )
    assert parsed.word_kinds == ["str", "path", "path"]


def test_invalid_option_word_is_text():
    # GNU refuses the letter: `sort: invalid option -- '/'`. Read as a
    # path, the word reached dispatch resolved and was opened instead.
    parsed = parse_command(
        SPECS["sort"], ["-/data/x.txt", "/data/in.txt"], "/"
    )
    assert parsed.word_kinds == ["str", "path"]
    assert parsed.invalid_options == ["/"]


def test_dash_word_that_is_an_operand_keeps_the_operand_kind():
    after_end = parse_command(SPECS["head"], ["--", "-o/data/x.txt"], "/")
    assert after_end.word_kinds == ["str", "path"]
    # unzip has no long-option parser, so an undeclared `--` word is its
    # archive operand.
    lenient = parse_command(
        SPECS["unzip"], ["--a/b.zip"], "/", cmd_name="unzip"
    )
    assert lenient.word_kinds == ["path"]


def test_required_operand_is_reported_not_raised():
    # The parser classifies and reports; the dialect that words the
    # refusal is the caller's choice, which is why this is a list of
    # names rather than an exception.
    spec = CommandSpec(arguments=(Argument("PAGE_ID"),))
    empty = parse_command(spec, [], "/")
    assert empty.missing_required_operands == ["PAGE_ID"]
    filled = parse_command(spec, ["abc"], "/")
    assert filled.missing_required_operands == []

    for nargs, words, prefix, paths in (
        (None, ["report.txt"], [], ["/work/report.txt"]),
        (None, ["prefix", "report.txt"], ["prefix"], ["/work/report.txt"]),
        (2, ["a", "b"], [], ["/work/a", "/work/b"]),
        ("+", ["a"], [], ["/work/a"]),
        ("+", ["prefix", "a"], ["prefix"], ["/work/a"]),
    ):
        optional = CommandSpec(
            arguments=(
                Argument("prefix", nargs="?", choices=("prefix",)),
                Argument("FILE", type="path", nargs=nargs),
            )
        )
        parsed = parse_command(optional, words, "/work")
        assert parsed.missing_required_operands == []
        assert parsed.texts() == prefix
        assert parsed.paths() == paths
        assert parsed.option_error_kinds == []
        assert parsed.word_kinds == ["str"] * len(prefix) + ["path"] * len(
            paths
        )
        assert parse_command(
            optional, [], "/work"
        ).missing_required_operands == ["FILE"] * (
            nargs if isinstance(nargs, int) else 1
        )


def test_a_flag_that_supplies_a_slot_satisfies_required():
    # provided_by is the declarative form of grep's `if (!pattern_given)`:
    # the slot is skipped, so it cannot also be missing.
    spec = CommandSpec(
        arguments=(
            Argument("-e", "--expr"),
            Argument("PATTERN", provided_by=("-e",)),
        )
    )
    assert parse_command(spec, [], "/").missing_required_operands == [
        "PATTERN"
    ]
    supplied = parse_command(spec, ["-e", "x"], "/")
    assert supplied.missing_required_operands == []
    with_file = CommandSpec(
        arguments=(
            *spec.arguments,
            Argument("prefix", nargs="?"),
            Argument("FILE", type="path"),
        )
    )
    supplied = parse_command(with_file, ["-e", "x", "file.txt"], "/work")
    assert supplied.missing_required_operands == []
    assert supplied.paths() == ["/work/file.txt"]
    assert supplied.texts() == []


def test_typed_dests_exclude_defaults_and_keep_scan_order():
    spec = CommandSpec(
        arguments=(
            Argument("--limit", type="int", default="25"),
            Argument("--sort"),
            Argument("--json", action="store_true"),
        )
    )
    # --limit is present in flags (the default landed) but was never
    # typed, which is the whole distinction a clap usage line needs.
    parsed = parse_command(spec, ["--json", "--sort", "x"], "/")
    assert parsed.flags["--limit"] == "25"
    assert parsed.typed_dests == ["--json", "--sort"]


def test_operand_base_rebases_the_operands_typed_after_it():
    # GNU tar's -C is a chdir for the operands that follow it, so the
    # archive (-f) stays relative to the session cwd while the files move.
    parsed = parse_command(
        SPECS["tar"],
        ["-czf", "out.tgz", "-C", "/work/check", "my_paper"],
        cwd="/home",
    )
    assert parsed.paths() == ["/work/check/my_paper"]
    assert parsed.flags["--file"] == "/home/out.tgz"
    assert parsed.flags["--directory"] == ["/work/check"]
    for nargs in (1, 2, 3):
        invalid = CommandSpec(
            arguments=(Argument("-C", type="path", nargs=nargs),),
            operand_base="-C",
        )
        with pytest.raises(ValueError, match="single-token path option"):
            parse_command(invalid, ["-C", *(["directory"] * nargs)], "/")


def test_operand_base_is_cumulative_like_a_real_chdir():
    parsed = parse_command(
        SPECS["tar"],
        ["-cf", "a.tar", "-C", "d1", "x", "-C", "../d2", "y"],
        cwd="/work",
    )
    assert parsed.paths() == ["/work/d1/x", "/work/d2/y"]
    # Every occurrence is kept in order: GNU chdirs at each one.
    assert parsed.flags["--directory"] == ["/work/d1", "/work/d2"]


def test_operand_base_only_moves_what_follows_it():
    parsed = parse_command(
        SPECS["tar"],
        ["-cf", "a.tar", "top.txt", "-C", "/work/e", "e.txt"],
        cwd="/work",
    )
    assert parsed.paths() == ["/work/top.txt", "/work/e/e.txt"]


def test_operand_base_survives_the_old_style_cluster():
    parsed = parse_command(
        SPECS["tar"], ["czf", "a.tgz", "-C", "sub", "x"], cwd="/work"
    )
    assert parsed.paths() == ["/work/sub/x"]
    assert parsed.word_bases[-1] == "/work/sub"


def test_word_bases_are_empty_without_an_operand_base():
    parsed = parse_command(SPECS["cat"], ["a.txt"], cwd="/work")
    assert parsed.word_bases == [None]


# There is no per-occurrence record beside the bag. GNU validates every
# value as getopt hands it over, so a scalar dest checks the value it is
# about to drop before the next one replaces it (the int and choices tests
# above), and a command that must see every value declares the option
# `multiple` (argparse's append).
def test_an_accumulating_option_keeps_every_value_for_the_command():
    parsed = parse_command(
        SPECS["nl"], ["-w", "abc", "-v", "xyz", "-w", "3"], "/"
    )
    assert parse_to_kwargs(parsed) == {
        "number_width": ["abc", "3"],
        "starting_line_number": ["xyz"],
    }


def test_the_kwargs_bag_carries_only_the_line_s_options():
    parsed = parse_command(
        SPECS["grep"], ["-e", "a", "-e", "b", "-m", "1", "-m", "2", "x"], "/"
    )
    kwargs = parse_to_kwargs(parsed)
    assert kwargs["regexp"] == ["a", "b"]
    assert kwargs["max_count"] == "2"
    assert set(kwargs) == {"regexp", "max_count"}


@pytest.mark.parametrize("argv", [["-O", "-"], ["-O-"]])
def test_wget_stdout_is_not_a_path_operand(argv):
    parsed = parse_command(
        SPECS["wget"],
        argv + ["https://example.test/"],
        "/data",
        cmd_name="wget",
    )
    assert parsed.flags["-O"] == "-"
    assert parsed.path_flag_values == []
    literal = parse_command(
        SPECS["wget"],
        ["-O", "./-", "https://example.test/"],
        "/data",
        cmd_name="wget",
    )
    assert literal.flags["-O"] == "/data/-"
    assert literal.path_flag_values == ["/data/-"]


def test_one_command_read_twice_is_read_once():
    spec = SPECS["grep"]
    first = parse_command(spec, ["-c", "x", "f"], "/")
    assert parse_command(spec, ["-c", "x", "f"], "/") is first
    assert parse_command(spec, ["-c", "x", "f"], "/w") is not first


def test_a_line_past_the_kept_length_is_read_afresh():
    spec = SPECS["grep"]
    words = ["-e", "x" * PARSE_KEPT_CHARS]
    assert parse_command(spec, words, "/") is not parse_command(
        spec, words, "/"
    )


def test_readings_stay_right_once_the_table_starts_over():
    spec = CommandSpec(arguments=(Argument("--count", type="int"),))
    for _ in range(2):
        for n in range(PARSES_KEPT + 1):
            parsed = parse_command(spec, ["--count", str(n)], "/")
            assert parsed.flags == {"--count": str(n)}


@pytest.mark.parametrize(
    "argv, expected",
    [
        (["-C", "a", "-Cb", "x"], [None, "/d/a", "/d/a/b", "/d/a/b/x"]),
        (
            ["-C", "a", "--directory=b", "x"],
            [None, "/d/a", "/d/a/b", "/d/a/b/x"],
        ),
        (
            ["-C", "a", "-cfrel.tar", "x"],
            [None, "/d/a", "/d/rel.tar", "/d/a/x"],
        ),
        (["--file=-", "-c", "x"], ["/d/-", None, "/d/x"]),
    ],
)
def test_word_paths_resolve_each_word_where_tar_reads_it(argv, expected):
    parsed = parse_command(SPECS["tar"], argv, "/d", "tar")
    paths = word_paths(parsed, argv, "/d", operands=True)
    assert [p.virtual if p is not None else None for p in paths] == expected


@pytest.mark.parametrize(
    "argv, expected",
    [
        (["-f", "-", "x"], [None, "/d/-", "/d/x"]),
        (["--file=", "x"], [None, "/d/x"]),
        (["--file=../p", "x"], ["/p", "/d/x"]),
    ],
)
def test_word_paths_name_no_file_for_an_empty_value_and_a_file_for_a_dash(
    argv, expected
):
    parsed = parse_command(SPECS["grep"], argv, "/d", "grep")
    paths = word_paths(parsed, argv, "/d", operands=True)
    assert [p.virtual if p is not None else None for p in paths] == expected


def test_word_paths_name_a_directory_for_a_dash_given_to_cp_t():
    argv = ["-t", "-", "a"]
    parsed = parse_command(SPECS["cp"], argv, "/d", "cp")
    paths = word_paths(parsed, argv, "/d", operands=True)
    assert [p.virtual if p is not None else None for p in paths] == [
        None,
        "/d/-",
        "/d/a",
    ]
