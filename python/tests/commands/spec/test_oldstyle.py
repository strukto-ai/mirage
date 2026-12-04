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
from mirage.commands.spec.compile import compile_spec
from mirage.commands.spec.oldstyle import (
    expand_obsolete_count,
    expand_old_style,
)

TAR = compile_spec(SPECS["tar"])


def test_bools_only_cluster_becomes_dashed_flags():
    old = expand_old_style(TAR, ["xz"])
    assert old.argv == ["-x", "-z"]
    assert old.origins == [0, 0]
    assert old.needs_value is None


def test_value_letter_pulls_the_next_word():
    old = expand_old_style(TAR, ["xzf", "a.tgz"])
    assert old.argv == ["-x", "-z", "-f", "a.tgz"]
    assert old.origins == [0, 0, 0, 1]


def test_operands_follow_the_cluster_arguments():
    old = expand_old_style(TAR, ["czf", "a.tgz", "one.txt", "two.txt"])
    assert old.argv == ["-c", "-z", "-f", "a.tgz", "one.txt", "two.txt"]
    assert old.origins == [0, 0, 0, 1, 2, 3]


def test_two_value_letters_consume_words_in_letter_order():
    old = expand_old_style(TAR, ["xfC", "a.tgz", "out", "one.txt"])
    assert old.argv == ["-x", "-f", "a.tgz", "-C", "out", "one.txt"]
    assert old.origins == [0, 0, 1, 0, 2, 3]


def test_value_letter_before_a_bool_letter_keeps_both():
    # GNU: `tar cfz a.tgz f` gzips, so z is a flag and not f's value.
    old = expand_old_style(TAR, ["cfz", "a.tgz", "one.txt"])
    assert old.argv == ["-c", "-f", "a.tgz", "-z", "one.txt"]


def test_argument_is_taken_verbatim_even_when_dashed():
    # GNU looks for an archive literally named -C here.
    old = expand_old_style(TAR, ["xzf", "-C", "out"])
    assert old.argv == ["-x", "-z", "-f", "-C", "out"]
    assert old.origins == [0, 0, 0, 1, 2]


def test_undeclared_letter_becomes_an_undeclared_flag_token():
    old = expand_old_style(TAR, ["xQz", "a.tgz"])
    assert old.argv == ["-x", "-Q", "-z", "a.tgz"]
    assert old.needs_value is None


def test_value_letter_off_the_end_of_the_line_reports_itself():
    old = expand_old_style(TAR, ["xzf"])
    assert old.needs_value == "f"


def test_second_value_letter_off_the_end_reports_itself():
    old = expand_old_style(TAR, ["cfC", "a.tar"])
    assert old.needs_value == "C"


def test_dashed_first_word_is_left_alone():
    old = expand_old_style(TAR, ["-x", "-z", "-f", "a.tgz"])
    assert old.argv == ["-x", "-z", "-f", "a.tgz"]
    assert old.origins == [0, 1, 2, 3]


def test_double_dash_first_word_is_left_alone():
    old = expand_old_style(TAR, ["--extract", "--file", "a.tgz"])
    assert old.argv == ["--extract", "--file", "a.tgz"]


def test_empty_argv_is_left_alone():
    old = expand_old_style(TAR, [])
    assert old.argv == []
    assert old.origins == []


def test_empty_first_word_is_an_empty_cluster():
    # GNU reads `tar ""` as a cluster with no letters and refuses for
    # want of a mode, so the word is consumed, not treated as an operand.
    old = expand_old_style(TAR, ["", "one.txt"])
    assert old.argv == ["one.txt"]
    assert old.origins == [1]


@pytest.mark.parametrize(
    ("argv", "words"),
    [
        (["+2"], ["-n", "+2"]),
        (["+2", "f"], ["-n", "+2", "f"]),
        (["-2", "f"], ["-n", "2", "f"]),
        (["-2", "-"], ["-n", "2", "-"]),
        (["+2", "--", "f"], ["-n", "+2", "--", "f"]),
        (["-2", "--"], ["-n", "2", "--"]),
        (["+3c", "f"], ["-c", "+3", "f"]),
        (["-2l", "f"], ["-n", "2", "f"]),
        (["+2b"], ["-c", "+1024"]),
        (["-2f", "f"], ["-n", "2", "-f", "f"]),
        (["+2lf", "f"], ["-n", "+2", "-f", "f"]),
        (["+", "f"], ["-n", "+10", "f"]),
        (["-b"], ["-c", "5120"]),
        (["-cf", "f"], ["-c", "10", "-f", "f"]),
        (["-02", "f"], ["-n", "2", "f"]),
        (["-18446744073709551615"], ["-n", "18446744073709551615"]),
        (["-" + "0" * 5000 + "2c"], ["-c", "2"]),
        (["+" + "0" * 5000 + "4"], ["-n", "+4"]),
    ],
)
def test_tail_reads_an_obsolete_count_in_its_first_word(argv, words):
    old = expand_obsolete_count("tail", argv)
    assert (old.argv, old.refusal) == (words, None)
    assert old.origins[: len(words) - len(argv) + 1] == [0] * (
        len(words) - len(argv) + 1
    )


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["-"],
        ["-c", "f"],
        ["-q", "f"],
        ["--", "+2"],
        ["+2", "f", "g"],
        ["+2", "-q"],
        ["-2", "-q", "f"],
        ["+2", "f", "--"],
        ["+2x", "f"],
        ["-2fl", "f"],
        ["-2cl", "f"],
        ["+-2", "f"],
        ["f"],
    ],
)
def test_tail_leaves_any_other_line_as_typed(argv):
    old = expand_obsolete_count("tail", argv)
    assert (old.argv, old.origins, old.refusal) == (
        argv,
        list(range(len(argv))),
        None,
    )


@pytest.mark.parametrize(
    ("argv", "refusal"),
    [
        (
            ["+99999999999999999999", "f"],
            "tail: invalid number: '+99999999999999999999': "
            "Numerical result out of range",
        ),
        (
            ["-18446744073709551616"],
            "tail: invalid number: '-18446744073709551616': "
            "Numerical result out of range",
        ),
        (
            ["-36028797018963968b", "f"],
            "tail: invalid number: '-36028797018963968b'",
        ),
        (
            ["-" + "9" * 5000],
            f"tail: invalid number: '-{'9' * 5000}': "
            "Numerical result out of range",
        ),
    ],
)
def test_tail_refuses_a_count_it_cannot_hold(argv, refusal):
    old = expand_obsolete_count("tail", argv)
    assert (old.argv, old.origins, old.refusal) == (
        argv[1:],
        list(range(1, len(argv))),
        refusal,
    )


@pytest.mark.parametrize(
    ("word", "words"),
    [
        ("-2", ["-n", "2"]),
        ("-02", ["-n", "2"]),
        ("-2l", ["-n", "2"]),
        ("-2c", ["-c", "2"]),
        ("-2b", ["-c", "1024"]),
        ("-2k", ["-c", "2048"]),
        ("-1m", ["-c", "1048576"]),
        ("-2bc", ["-c", "2"]),
        ("-2cb", ["-c", "1024"]),
        ("-2bk", ["-c", "2048"]),
        ("-2cl", ["-n", "2"]),
        ("-2lc", ["-c", "2"]),
        ("-2q", ["-n", "2", "-q"]),
        ("-2vq", ["-n", "2", "-v", "-q"]),
        ("-2cqz", ["-c", "2", "-q", "-z"]),
        ("-18446744073709551616", ["-n", "18446744073709551615"]),
        ("-99999999999999999999b", ["-c", "18446744073709551615"]),
        ("-" + "0" * 5000 + "2", ["-n", "2"]),
        ("-" + "9" * 5000 + "c", ["-c", "18446744073709551615"]),
    ],
)
def test_head_reads_an_obsolete_count_in_its_first_word(word, words):
    old = expand_obsolete_count("head", [word, "f", "-q"])
    assert (old.argv, old.refusal) == (words + ["f", "-q"], None)
    assert old.origins == [0] * len(words) + [1, 2]


@pytest.mark.parametrize("letter", ["x", "n", "3", "K", "M", "-", "."])
def test_head_refuses_a_letter_its_obsolete_count_does_not_take(letter):
    old = expand_obsolete_count("head", [f"-2c{letter}", "f"])
    assert (old.argv, old.origins, old.refusal) == (
        ["f"],
        [1],
        f"head: invalid trailing option -- {letter}\n"
        "Try 'head --help' for more information.",
    )


@pytest.mark.parametrize(
    "argv", [[], ["-q", "-2"], ["f", "-2"], ["-"], ["+2"]]
)
def test_head_leaves_any_other_first_word_as_typed(argv):
    old = expand_obsolete_count("head", argv)
    assert (old.argv, old.origins, old.refusal) == (
        argv,
        list(range(len(argv))),
        None,
    )
