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

from mirage.commands.cli.builtin.git.wildmatch import (
    Wildmatch,
    literal_length,
    steps_of,
)


@pytest.mark.parametrize(
    ("pattern", "matches", "misses"),
    [
        # git 2.50.1, an ignore file's lines asked by `check-ignore`
        ("[[:digit:]]x", ["5x"], ["ax"]),
        ("[!a]x", ["-x"], ["ax", "éx"]),
        ("[]a]x", ["]x", "ax"], ["bx"]),
        ("[a\\]b]x", ["]x", "ax", "bx"], ["\\x"]),
        ("[a\\-c]x", ["-x", "ax", "cx"], ["bx"]),
        ("[a-c-e]x", ["bx", "-x", "ex"], ["dx"]),
        ("[b-a]x", ["bx"], ["ax", "-x"]),
        ("a[/]b", [], ["a/b"]),
        ("a[b/]x", ["abx"], ["a/x"]),
        ("[abc", [], ["[abc", "a"]),
        ("[[:foo:]]x", [], ["fx"]),
        ("a\\", [], ["a\\", "a"]),
        ("a\\/b", ["a/b"], ["a\\/b"]),
        ("\\*x", ["*x"], ["ax"]),
        ("*", ["a", ".a"], ["a/b"]),
        ("**", ["a", "a/b"], []),
        ("**/x", ["x", "a/x", "a/b/x"], ["ax"]),
        ("x/**", ["x/a", "x/a/b"], ["x"]),
        ("a/**/b", ["a/b", "a/x/b", "a/x/y/b"], ["ab"]),
        ("a**/b", ["ab", "a/b", "a/x/b"], ["axb"]),
        ("a.b", ["a.b"], ["axb"]),
    ],
)
def test_a_pattern_matches_the_paths_git_says(pattern, matches, misses):
    read = Wildmatch(pattern)
    assert [path for path in matches if not read.matches(path)] == []
    assert [path for path in misses if read.matches(path)] == []


def test_the_exact_start_stands_for_itself():
    read = Wildmatch("[d]/*.txt", exact=3)
    assert read.matches("[d]/a.txt")
    assert not read.matches("d/a.txt")
    assert literal_length("[d]/*.txt", 3) == 4
    assert literal_length("plain") == 5


def test_a_slash_inside_brackets_cuts_no_step():
    assert steps_of("a/[b/]*/c") == ["a", "[b/]*", "c"]
    assert steps_of("a[") is None
