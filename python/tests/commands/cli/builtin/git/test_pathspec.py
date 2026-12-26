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

from mirage.commands.cli.builtin.git.errors import (
    EmptyPathspecError,
    OutsideRepositoryError,
    UnsupportedPathspecError,
)
from mirage.commands.cli.builtin.git.pathspec import (
    absolute_operand,
    matched,
    pathspec_patterns,
    pathspec_selects,
    pattern_roots,
    repo_relative,
    under,
    wildcard,
)

from .conftest import LOCATION


def test_a_relative_operand_resolves_against_the_run_directory():
    # `-C` moves before anything else happens, so a pathspec is read
    # from where git ended up, not from where the shell is.
    assert absolute_operand("/repo/docs", "notes.md") == "/repo/docs/notes.md"


def test_an_absolute_operand_is_taken_as_given():
    assert absolute_operand("/repo/docs", "/repo/a.txt") == "/repo/a.txt"


def test_dot_segments_are_flattened():
    assert absolute_operand("/repo/docs", "../a.txt") == "/repo/a.txt"


def test_a_path_inside_the_tree_becomes_relative():
    assert repo_relative(LOCATION, "/repo", "docs/notes.md") == "docs/notes.md"


def test_the_tree_root_itself_is_the_empty_path():
    # What `git add .` from the top resolves to, and it means everything.
    assert repo_relative(LOCATION, "/repo", ".") == ""


def test_a_path_outside_the_tree_is_refused():
    with pytest.raises(OutsideRepositoryError):
        repo_relative(LOCATION, "/repo", "/elsewhere/a.txt")


def test_a_run_directory_below_the_root_still_resolves():
    assert repo_relative(LOCATION, "/repo/docs", "notes.md") == "docs/notes.md"


@pytest.mark.parametrize(
    "start,operand,relative",
    [
        ("/repo/docs", ":/", ""),
        ("/repo/docs", ":/a.txt", "a.txt"),
        ("/repo/docs", ":/docs/notes.md", "docs/notes.md"),
        ("/repo/docs", ":/:a.txt", "a.txt"),
        ("/repo/docs", ":///a.txt", "a.txt"),
        ("/repo/docs", ":/:", ""),
    ],
)
def test_top_magic_names_a_path_from_the_root(start, operand, relative):
    assert repo_relative(LOCATION, start, operand) == relative


@pytest.mark.parametrize("operand", [":/:/", ":/:/a.txt", ":/:/elsewhere/a"])
def test_a_rooted_path_after_the_top_magic_colon_is_refused(operand):
    with pytest.raises(OutsideRepositoryError):
        repo_relative(LOCATION, "/repo/docs", operand)


def test_without_magic_a_colon_is_part_of_the_path():
    assert (
        repo_relative(LOCATION, "/repo", ":/a.txt", magic=False) == ":/a.txt"
    )


def test_everything_is_under_the_root():
    assert under("docs/notes.md", "")


def test_a_sibling_is_not_under_a_directory():
    assert not under("documents/a.txt", "docs")


def test_a_child_is_under_its_directory():
    assert under("docs/a.txt", "docs")


def test_an_exact_file_selects_only_itself():
    assert matched({"a.txt", "a.txt.bak"}, "a.txt") == {"a.txt"}


def test_a_directory_selects_its_whole_subtree():
    paths = {"docs/a.md", "docs/deep/b.md", "other.txt"}
    assert matched(paths, "docs") == {"docs/a.md", "docs/deep/b.md"}


def test_the_root_selects_everything():
    paths = {"a.txt", "docs/b.md"}
    assert matched(paths, "") == paths


def test_a_name_that_is_both_a_file_and_a_directory_selects_both():
    paths = {"slot", "slot/child", "other"}
    assert matched(paths, "slot") == {"slot", "slot/child"}


@pytest.mark.parametrize(
    "path,patterns,expected",
    [
        ("docs/a.md", [""], True),
        ("docs/a.md", ["docs"], True),
        ("docs/a.md", ["doc"], False),
        ("docs/a.md", ["docs/a.md"], True),
        ("docs/sub/a.md", ["*.md"], True),
        ("docs/a.md", ["docs/*.txt", "*.md"], True),
        ("a.txt", ["docs"], False),
    ],
)
def test_a_pathspec_names_a_path_a_directory_or_a_glob(
    path, patterns, expected
):
    assert pathspec_selects(path, patterns) is expected


def test_top_magic_is_read_as_a_pattern_from_the_root():
    operands = [":/", ":/docs/", ":/*.md"]
    assert pathspec_patterns(LOCATION, "/repo/docs", operands) == (
        "",
        "docs/",
        "*.md",
    )


@pytest.mark.parametrize(
    "operand,error",
    [
        ("", EmptyPathspecError),
        (":(top)a.txt", UnsupportedPathspecError),
        (":!a.txt", UnsupportedPathspecError),
        (":/!a.txt", UnsupportedPathspecError),
        (":/^a.txt", UnsupportedPathspecError),
        ("/elsewhere/a.txt", OutsideRepositoryError),
    ],
)
def test_a_pathspec_git_refuses_or_this_build_lacks_is_refused(operand, error):
    with pytest.raises(error):
        pathspec_patterns(LOCATION, "/repo", [operand])


@pytest.mark.parametrize(
    "patterns, roots",
    [
        (["a.txt", "docs/"], ("a.txt", "docs")),
        (["src/*.py", "lib/x?/y"], ("src", "lib")),
        (["src/[ab].c"], ("src",)),
        (["*.c"], None),
        (["a.txt", ""], None),
        ([], None),
    ],
)
def test_pattern_roots_are_the_literal_paths_a_walk_must_reach(
    patterns: list[str], roots: tuple[str, ...] | None
):
    assert pattern_roots(patterns) == roots


@pytest.mark.parametrize(
    "word, pattern",
    [
        ("*.md", True),
        ("no?such", True),
        ("no[such", True),
        ("no]such", False),
        # A backslash takes the character after it as it is (git 2.50.1).
        (r"no\such", False),
        (r"no\*such", False),
        (r"no\\*such", True),
        (r"no\\\*such", False),
        (r"no\*such*", True),
        ("nosuch\\", False),
    ],
)
def test_a_word_is_a_pattern_by_a_wildcard_it_does_not_escape(
    word: str, pattern: bool
):
    assert wildcard(word) is pattern
