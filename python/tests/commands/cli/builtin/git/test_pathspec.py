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

from dataclasses import replace

import pytest

from mirage.commands.cli.builtin.git.errors import (
    EmptyPathspecError,
    GitError,
    OutsideRepositoryError,
    UnsupportedPathspecError,
)
from mirage.commands.cli.builtin.git.pathspec import (
    absolute_operand,
    covers,
    folder_pattern,
    left_whole,
    matched,
    may_hold,
    pathspec_patterns,
    pathspec_selects,
    pattern_roots,
    repo_relative,
    under,
    wildcard,
)
from mirage.commands.cli.builtin.git.types import PathPattern

from .conftest import (
    ALL_STAGED,
    AMBIGUOUS,
    FOLDERS,
    LOCATION,
    answers,
    printed,
    written,
)

# What git 2.50.1 prints for these lines at the top of ``FOLDERS``.
READS = {
    "ls-files -- ':!d'": "K/A.TXT a.txt b.md q*.txt q1.txt",
    "ls-files -- ':^d/e' ':(exclude)*.md'": (
        "K/A.TXT a.txt d/a.txt q*.txt q1.txt"
    ),
    "ls-files -- '*.txt' ':!d/'": "a.txt q*.txt q1.txt",
    "ls-files -- ':(glob)*.txt'": "a.txt q*.txt q1.txt",
    "ls-files -- ':(glob)**/a.txt'": "a.txt d/a.txt d/e/a.txt",
    "ls-files -- ':(literal)q*.txt'": "q*.txt",
    "ls-files -- 'q\\*.txt'": "q*.txt",
    "ls-files -- ':(icase)k/a.txt'": "K/A.TXT",
    "ls-files -- a.txt ':!a.txt'": "",
    "ls-files -- ':(top)' ':(exclude,glob)**/a.txt'": (
        "K/A.TXT b.md d/b.md q*.txt q1.txt"
    ),
    "ls-files -o -- ':!u/v'": "new.txt u/n.txt",
    "ls-files -m -- ':!d'": "K/A.TXT a.txt b.md",
    "grep -l two -- ':!d'": "K/A.TXT a.txt b.md",
    "grep -l two ':!d' ':!*.md'": "K/A.TXT a.txt",
    "grep -l one HEAD -- d ':!d/e'": "HEAD:d/a.txt HEAD:d/b.md",
    "diff --name-only -- ':!d'": "K/A.TXT a.txt b.md",
    "diff --name-only ':!d' ':!K'": "a.txt b.md",
    "diff --name-only HEAD -- '*.txt' ':!d/e'": "a.txt d/a.txt",
    "diff-files --name-only ':!d'": "K/A.TXT a.txt b.md",
    "diff-index --name-only HEAD ':!d'": "K/A.TXT a.txt b.md",
    (
        "diff-tree -r --root --name-only --no-commit-id HEAD ':!*.txt'"
    ): "K/A.TXT b.md d/b.md",
    "log --format=%s --name-only ':!d' ':!q*'": "one K/A.TXT a.txt b.md",
    "show --format= --name-only HEAD ':!*.txt'": "K/A.TXT b.md d/b.md",
    "rev-list --count HEAD ':!d'": "1",
    "shortlog -s HEAD ':!d'": "1 A",
    "status --short ':!d'": "M K/A.TXT M a.txt M b.md ?? new.txt ?? u/",
    "status --short -- ':!u/v'": (
        "M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt ?? new.txt ?? u/"
    ),
    "status --short -- ':!u/n.txt' ':!u/v'": (
        "M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt ?? new.txt"
    ),
    "status --short -- '*.md'": "M b.md ?? u/v/n.md",
}

# The same from its folder ``d``.
BELOW = {
    "ls-files -- ':!e'": "a.txt b.md",
    "ls-files -- ':/' ':!e'": (
        "../K/A.TXT ../a.txt ../b.md a.txt b.md ../q*.txt ../q1.txt"
    ),
    "ls-files -- ':!/d/e'": "a.txt b.md",
    "ls-files -- ':'": "a.txt b.md e/a.txt",
    "grep -l two -- ':!e'": "a.txt",
    "diff --name-only -- ':!e'": "K/A.TXT a.txt b.md d/a.txt",
    "diff --name-only -- ':!/a.txt'": "K/A.TXT b.md d/a.txt d/e/a.txt",
    "log --format=%s --name-only -- ':!e' ':!../q*'": (
        "one K/A.TXT a.txt b.md d/a.txt d/b.md"
    ),
    "status --short -- ':!../u' ':!../K'": (
        "M ../a.txt M ../b.md M a.txt M e/a.txt ?? ../new.txt"
    ),
}

REFUSED = {
    "log ':!nosuch'": (128, "", AMBIGUOUS.format(":!nosuch")),
    "diff ':!nosuch'": (128, "", AMBIGUOUS.format(":!nosuch")),
    "grep one ':!nosuch'": (128, "", AMBIGUOUS.format(":!nosuch")),
    "show ':!nosuch'": (128, "", AMBIGUOUS.format(":!nosuch")),
    "log a.txt ':!nosuch'": (
        128,
        "",
        (
            "fatal: :!nosuch: no such path in the working tree.\n"
            "Use 'git <command> -- <path>...' to specify paths that do "
            "not exist locally.\n"
        ),
    ),
    "log ':/nosuch'": (128, "", AMBIGUOUS.format(":/nosuch")),
    "log ':(nosuch)d'": (
        128,
        "",
        "fatal: Invalid pathspec magic 'nosuch' in ':(nosuch)d'\n",
    ),
    "ls-files -- ':@d'": (
        128,
        "",
        "fatal: Unimplemented pathspec magic '@' in ':@d'\n",
    ),
    "ls-files -- ':(exclude'": (
        128,
        "",
        ("fatal: Missing ')' at the end of pathspec magic in ':(exclude'\n"),
    ),
    "ls-files -- ':(glob,literal)d'": (
        128,
        "",
        ("fatal: :(glob,literal)d: 'literal' and 'glob' are incompatible\n"),
    ),
    "ls-files -- ':!../x'": (
        128,
        "",
        "fatal: :!../x: '../x' is outside repository at '/repo'\n",
    ),
    "ls-files --error-unmatch a.txt nosuch 'x*' ':!b.md'": (
        1,
        "a.txt",
        (
            "error: pathspec 'nosuch' did not match any file(s) known to "
            "git\n"
            "error: pathspec 'x*' did not match any file(s) known to "
            "git\n"
            "Did you forget to 'git add'?\n"
        ),
    ),
    "ls-tree HEAD ':!d'": (
        128,
        "",
        (
            "fatal: :!d: pathspec magic not supported by this command: "
            "'exclude' (mnemonic: '!')\n"
        ),
    ),
    "ls-tree HEAD ':(icase,glob)d'": (
        128,
        "",
        (
            "fatal: :(icase,glob)d: pathspec magic not supported by this "
            "command: 'glob', 'icase'\n"
        ),
    ),
    "check-ignore ':!d'": (
        128,
        "",
        (
            "fatal: :!d: pathspec magic not supported by this command: "
            "'exclude' (mnemonic: '!')\n"
        ),
    ),
}

# The line, its answer, what it leaves staged and what differs from that.
# A folder whose name is a pattern, beside one that pattern matches.
STARRED = """
git init -q -b main /repo && cd /repo && mkdir 'a*' ab &&
echo one > 'a*/x.txt' && echo one > ab/x.txt &&
git add . && git commit -qm one &&
echo two > 'a*/x.txt' && echo two > ab/x.txt
""".strip()
WRITES = [
    *(
        (STARRED, f"-C 'a*' {line}", (0, "", ""), staged, "ab/x.txt")
        for line, staged in (
            ("add .", "M a*/x.txt"),
            ("add '*.txt'", "M a*/x.txt"),
            ("add -u ':(glob)**/*.txt'", "M a*/x.txt"),
            ("restore .", ""),
            ("restore '*.txt'", ""),
            ("checkout -- ':(icase)X.TXT'", ""),
            ("rm -qf '*.txt'", "D a*/x.txt"),
        )
    ),
    (
        FOLDERS,
        "add -- ':!d'",
        (0, "", ""),
        "M K/A.TXT M a.txt M b.md A new.txt A u/n.txt A u/v/n.md",
        "d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "add . ':!u' ':!*.md'",
        (0, "", ""),
        "M K/A.TXT M a.txt M d/a.txt M d/e/a.txt A new.txt",
        "b.md",
    ),
    (
        FOLDERS,
        "add '*.txt'",
        (0, "", ""),
        "M a.txt M d/a.txt M d/e/a.txt A new.txt A u/n.txt",
        "K/A.TXT b.md",
    ),
    (
        FOLDERS,
        "add -u ':!d'",
        (0, "", ""),
        "M K/A.TXT M a.txt M b.md",
        "d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "add -A -- u ':!u/v'",
        (0, "", ""),
        "A u/n.txt",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "add a.txt 'x*'",
        (128, "", "fatal: pathspec 'x*' did not match any files\n"),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "add ':(glob)nosuch'",
        (128, "", "fatal: pathspec ':(glob)nosuch' did not match any files\n"),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "add -u u",
        (
            128,
            "",
            "error: pathspec 'u' did not match any file(s) known to git\n",
        ),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "add -u 'u*'",
        (128, "", "fatal: pathspec 'u*' did not match any files\n"),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "rm -q --cached '*.txt'",
        (0, "", ""),
        "D a.txt D d/a.txt D d/e/a.txt D q*.txt D q1.txt",
        "K/A.TXT b.md",
    ),
    (
        FOLDERS,
        "rm -r -q --cached -- ':!d'",
        (0, "", ""),
        "D K/A.TXT D a.txt D b.md D q*.txt D q1.txt",
        "d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "rm --cached -- ':!d'",
        (128, "", "fatal: not removing '.' recursively without -r\n"),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "rm --cached ':/d'",
        (128, "", "fatal: not removing ':/d' recursively without -r\n"),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "rm --cached 'd/*'",
        (0, "rm 'd/a.txt' rm 'd/b.md' rm 'd/e/a.txt'", ""),
        "D d/a.txt D d/b.md D d/e/a.txt",
        "K/A.TXT a.txt b.md",
    ),
    (
        FOLDERS,
        "rm --cached 'x*'",
        (128, "", "fatal: pathspec 'x*' did not match any files\n"),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (FOLDERS, "checkout -- ':!d'", (0, "", ""), "", "d/a.txt d/e/a.txt"),
    (
        FOLDERS,
        "checkout -- nosuch a.txt 'x*' ':!d'",
        (
            1,
            "",
            (
                "error: pathspec 'nosuch' did not match any file(s) known to "
                "git\n"
                "error: pathspec 'x*' did not match any file(s) known to git\n"
            ),
        ),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        FOLDERS,
        "checkout -- nosuch ':!d'",
        (
            1,
            "",
            (
                "error: pathspec 'nosuch' did not match any file(s) known to "
                "git\n"
                "error: pathspec ':!d' did not match any file(s) known to "
                "git\n"
            ),
        ),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (FOLDERS, "restore ':!K'", (0, "", ""), "", "K/A.TXT"),
    (
        FOLDERS,
        "restore '*.md' 'x*'",
        (
            1,
            "",
            "error: pathspec 'x*' did not match any file(s) known to git\n",
        ),
        "",
        "K/A.TXT a.txt b.md d/a.txt d/e/a.txt",
    ),
    (
        ALL_STAGED,
        "reset -q -- ':!d'",
        (0, "", ""),
        "M d/a.txt M d/e/a.txt",
        "K/A.TXT a.txt b.md",
    ),
    (
        ALL_STAGED,
        "reset -q '*.txt' nosuch",
        (0, "", ""),
        "M K/A.TXT M b.md A u/v/n.md",
        "a.txt d/a.txt d/e/a.txt",
    ),
    (
        ALL_STAGED,
        "reset -q HEAD a.txt",
        (0, "", ""),
        (
            "M K/A.TXT M b.md M d/a.txt M d/e/a.txt A new.txt A u/n.txt "
            "A u/v/n.md"
        ),
        "a.txt",
    ),
    (
        ALL_STAGED,
        "reset -q nosuch a.txt",
        (128, "", AMBIGUOUS.format("nosuch")),
        (
            "M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A new.txt A "
            "u/n.txt A u/v/n.md"
        ),
        "",
    ),
    (
        ALL_STAGED,
        "reset -q nosuch -- a.txt",
        (128, "", "fatal: Failed to resolve 'nosuch' as a valid tree.\n"),
        (
            "M K/A.TXT M a.txt M b.md M d/a.txt M d/e/a.txt A new.txt A "
            "u/n.txt A u/v/n.md"
        ),
        "",
    ),
]


INSIDE = ["lib", "src", "src/i", "src/gen", "src/[id]"]


def patterns_of(*operands: str) -> tuple[PathPattern, ...]:
    """Pathspecs typed at the top of a repository.

    Args:
        operands (str): the pathspecs as typed.
    """
    return pathspec_patterns(LOCATION, "/repo", operands)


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


def test_a_doubled_leading_slash_is_one():
    assert repo_relative(LOCATION, "/repo", "//repo//a.txt") == "a.txt"


@pytest.mark.parametrize(
    "operand, path, magic",
    [
        (":/", "", ()),
        (":/a.txt", "a.txt", ()),
        (":///a.txt", "a.txt", ()),
        (":/:a.txt", "a.txt", ()),
        # Taken as typed after the top magic, where it names nothing.
        (":/:/a.txt", "/a.txt", ()),
        (":(top)d//../a.txt", "d//../a.txt", ()),
        (":", "docs", ()),
        ("::a.txt", "docs/a.txt", ()),
        (":a.txt", "docs/a.txt", ()),
        ("sub/", "docs/sub/", ()),
        ("../a.txt", "a.txt", ()),
        (":!a.txt", "docs/a.txt", ("exclude",)),
        (":^../a.txt", "a.txt", ("exclude",)),
        (":!/a.txt", "a.txt", ("exclude",)),
        (":/!a.txt", "a.txt", ("exclude",)),
        (":!:!a.txt", "docs/!a.txt", ("exclude",)),
        (":(exclude)*.md", "docs/*.md", ("exclude",)),
        (":(,literal,)*.md", "docs/*.md", ("literal",)),
        (":(exclude,glob)**/a", "docs/**/a", ("exclude", "glob")),
        (":(top,icase)A.txt", "A.txt", ("icase",)),
    ],
)
def test_magic_is_read_off_the_front_of_a_pathspec(
    operand: str, path: str, magic: tuple[str, ...]
):
    read = pathspec_patterns(LOCATION, "/repo/docs", ["x", operand])[1]
    named = ("exclude", "literal", "glob", "icase")
    assert (read.typed, read.path) == (operand, path)
    assert tuple(name for name in named if getattr(read, name)) == magic


def test_exclusions_alone_leave_out_of_a_folder():
    whole = pathspec_patterns(LOCATION, "/repo/docs", [":!a.txt"])
    here = pathspec_patterns(LOCATION, "/repo/docs", [":!a.txt"], "docs")
    both = pathspec_patterns(LOCATION, "/repo/docs", [":!a.txt", "."], "x")
    assert [item.path for item in whole] == ["docs/a.txt", ""]
    assert [item.path for item in here] == ["docs/a.txt", "docs"]
    assert [item.path for item in both] == ["docs/a.txt", "docs"]


def test_everything_is_under_the_root():
    assert under("docs/notes.md", "")


def test_a_sibling_is_not_under_a_directory():
    assert not under("documents/a.txt", "docs")


def test_a_child_is_under_its_directory():
    assert under("docs/a.txt", "docs")


def test_an_exact_file_selects_only_itself():
    (pattern,) = patterns_of("a.txt")
    assert matched({"a.txt", "a.txt.bak"}, pattern) == {"a.txt"}


def test_a_directory_selects_its_whole_subtree():
    paths = {"docs/a.md", "docs/deep/b.md", "other.txt"}
    (pattern,) = patterns_of("docs")
    assert matched(paths, pattern) == {"docs/a.md", "docs/deep/b.md"}


def test_the_root_selects_everything():
    paths = {"a.txt", "docs/b.md"}
    (pattern,) = patterns_of(".")
    assert matched(paths, pattern) == paths


def test_a_name_that_is_both_a_file_and_a_directory_selects_both():
    paths = {"slot", "slot/child", "other"}
    (pattern,) = patterns_of("slot")
    assert matched(paths, pattern) == {"slot", "slot/child"}


@pytest.mark.parametrize(
    "path, operands, expected",
    [
        ("docs/a.md", ["."], True),
        ("docs/a.md", ["docs"], True),
        ("docs/a.md", ["doc"], False),
        ("docs/a.md", ["docs/a.md"], True),
        ("docs/sub/a.md", ["*.md"], True),
        ("docs/a.md", ["docs/*.txt", "*.md"], True),
        ("a.txt", ["docs"], False),
        ("a.txt", ["a.txt/"], False),
        ("docs/a.md", [":/:/"], False),
        ("docs/a.md", [":!docs"], False),
        ("docs/a.md", [":!docs/"], False),
        ("docs/a.md", [":!docs/*.md"], False),
        ("docs/a.md", [":!sub"], True),
        ("docs/a.md", ["docs", ":!*.txt"], True),
        ("docs/a.md", ["docs/a.md", ":!docs"], False),
        # Every row below is git 2.50.1's own answer.
        ("docs/a.md", [":(glob)*.md"], False),
        ("docs/a.md", [":(glob)docs/*.md"], True),
        ("docs/sub/a.md", [":(glob)docs/*.md"], False),
        ("docs/sub/a.md", [":(glob)docs/**/*.md"], True),
        ("docs/a.md", [":(glob)docs/**/a.md"], True),
        ("docs/sub/a.md", [":(glob)docs/**"], True),
        ("docs/sub/a.md", [":(glob)docs/***/a.md"], True),
        ("docs/a.md", [":(glob)docs"], True),
        # `**` is one `*` unless it is a whole step of the pattern.
        ("docs/sub/a.md", [":(glob)docs/s**.md"], False),
        ("docs/*.md", [":(literal)docs/*.md"], True),
        ("docs/a.md", [":(literal)docs/*.md"], False),
        ("docs/*.md", ["docs/\\*.md"], True),
        ("docs/a.md", ["docs/\\*.md"], False),
        ("docs/a.md", [":(icase)DOCS/A.MD"], True),
        ("docs/a.md", [":(icase,glob)D?CS/*.Md"], True),
    ],
)
def test_a_pathspec_names_a_path_a_directory_or_a_glob(
    path: str, operands: list[str], expected: bool
):
    assert pathspec_selects(path, patterns_of(*operands)) is expected


def test_icase_leaves_the_folder_of_the_line_as_it_is_spelled():
    location = replace(LOCATION, prefix="docs/")
    specs = pathspec_patterns(location, "/repo/docs", [":(icase)A.md"])
    assert pathspec_selects("docs/a.md", specs)
    assert not pathspec_selects("DOCS/a.md", specs)


@pytest.mark.parametrize(
    "operand, error, words",
    [
        ("", EmptyPathspecError, "empty string is not a valid pathspec"),
        ("/elsewhere/a", OutsideRepositoryError, "/elsewhere/a: '/elsewhere"),
        (":!../x", OutsideRepositoryError, ":!../x: '../x' is outside"),
        (":(attr:x)a", UnsupportedPathspecError, "unsupported pathspec magic"),
        (":(no{})a", GitError, "Invalid pathspec magic 'no{}' in ':(no{})a'"),
        (":!@a", GitError, "Unimplemented pathspec magic '@' in ':!@a'"),
    ],
)
def test_a_pathspec_git_refuses_or_this_build_lacks_is_refused(
    operand: str, error: type[GitError], words: str
):
    with pytest.raises(error) as told:
        patterns_of(operand)
    assert str(told.value).startswith(words)


@pytest.mark.parametrize(
    "operands, roots",
    [
        (["a.txt", "docs/"], ("a.txt", "docs")),
        (["src/*.py", "lib/x?/y"], ("src", "lib")),
        (["src/[ab].c"], ("src",)),
        ([":(literal)src/[ab].c"], ("src/[ab].c",)),
        (["src", ":!src/gen"], ("src",)),
        (["*.c"], None),
        (["a.txt", "."], None),
        ([":(icase)src"], None),
        ([":!src"], None),
        ([], None),
    ],
)
def test_pattern_roots_are_where_every_named_path_lies(
    operands: list[str], roots: tuple[str, ...] | None
):
    assert pattern_roots(patterns_of(*operands)) == roots


@pytest.mark.parametrize(
    "operands, entered, whole, skipped",
    [
        (["src/a.c"], ["src"], [], []),
        (["src/"], INSIDE[1:], INSIDE[1:], []),
        (["src/*.c"], INSIDE[1:], [], []),
        (["src/[id]/a.c"], ["src", "src/i", "src/[id]"], [], []),
        ([":(glob)src/*.c"], ["src"], [], []),
        (
            [":(glob)src/*/a.c"],
            ["src", "src/i", "src/gen", "src/[id]"],
            [],
            [],
        ),
        ([":(icase)SRC/GEN"], ["src", "src/gen"], ["src/gen"], []),
        ([":!src/gen"], INSIDE, INSIDE, ["src/gen"]),
        ([":!src/*"], INSIDE, INSIDE, ["src", "src/i", "src/gen", "src/[id]"]),
        ([":!*/gen/*"], INSIDE, INSIDE, ["src/gen"]),
        ([":!*.c"], INSIDE, INSIDE, []),
        ([":(exclude,glob)**/gen/**"], INSIDE, INSIDE, ["src/gen"]),
        ([":(exclude,glob)src/*"], INSIDE, INSIDE, []),
    ],
)
def test_a_walk_goes_only_where_a_pathspec_may_name_something(
    operands: list[str],
    entered: list[str],
    whole: list[str],
    skipped: list[str],
):
    specs = patterns_of(*operands)
    assert [at for at in INSIDE if may_hold(at, specs)] == entered
    assert [at for at in INSIDE if covers(at, specs)] == whole
    assert [at for at in INSIDE if left_whole(at, specs)] == skipped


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


@pytest.mark.asyncio
async def test_the_reading_verbs_take_pathspec_magic():
    assert await answers(FOLDERS, READS) == printed(READS)


@pytest.mark.asyncio
async def test_an_exclusion_is_read_from_the_folder_the_line_runs_in():
    assert await answers(FOLDERS, BELOW, "/repo/d") == printed(BELOW)


@pytest.mark.asyncio
async def test_magic_that_cannot_be_read_is_refused():
    assert await answers(FOLDERS, REFUSED) == REFUSED


@pytest.mark.asyncio
@pytest.mark.parametrize("setup, line, answer, staged, left", WRITES)
async def test_the_writing_verbs_take_pathspec_magic(
    setup: str,
    line: str,
    answer: tuple[int, str, str],
    staged: str,
    left: str,
):
    assert await written(setup, line) == (answer, staged, left)


def test_a_folder_named_like_a_pattern_is_only_itself():
    paths = {"[id]/a", "i/a", "d"}
    assert matched(paths, folder_pattern("[id]")) == {"[id]/a"}
