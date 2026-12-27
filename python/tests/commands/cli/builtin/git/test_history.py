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
from dulwich.objects import Commit
from dulwich.repo import MemoryRepo, Repo

from mirage.commands.cli.builtin.git import GIT
from mirage.commands.cli.builtin.git.errors import BadDateError, GitError
from mirage.commands.cli.builtin.git.format import subject
from mirage.commands.cli.builtin.git.history import (
    WalkEnds,
    _hits,
    _Simplifier,
    decoration_style,
    parse_flags,
    select,
)
from mirage.commands.cli.builtin.git.types import Decoration
from mirage.commands.spec import parse_command, parse_to_kwargs
from mirage.commands.spec.flag_view import FlagView
from tests.commands.cli.builtin.git.conftest import (
    AMBIGUOUS,
    TOPIC,
    answers,
    commit_file,
    printed,
)

NO_FLAGS: dict[str, object] = {}


def head_of(repo: Repo) -> Commit:
    """The commit HEAD points at.

    Args:
        repo (Repo): the repository to read.
    """
    commit = repo[repo.refs[b"HEAD"]]
    assert isinstance(commit, Commit)
    return commit


def subjects(repo_path, flags: dict[str, object]) -> list[str]:
    """Subjects of the commits a log invocation would print.

    Args:
        repo_path (Path): the repository's working tree.
        flags (dict[str, object]): raw flag kwargs.
    """
    with Repo(str(repo_path)) as repo:
        parsed = parse_flags(FlagView(flags))
        ends = WalkEnds((head_of(repo),))
        return [subject(c) for c in select(repo, ends, parsed)]


def test_flags_default_to_off():
    parsed = parse_flags(FlagView(NO_FLAGS))
    assert parsed.max_count is None
    assert not parsed.oneline
    assert not parsed.reverse
    assert parsed.pickaxe is None
    assert parsed.since is None and parsed.until is None


def test_iso_dates_are_read_as_epoch_seconds():
    parsed = parse_flags(FlagView({"since": "2026-01-16T11:10:00+00:00"}))
    assert parsed.since == 1768561800.0


def test_a_bare_epoch_second_is_accepted():
    assert parse_flags(FlagView({"until": "1768561800"})).until == 1768561800.0


def test_wording_git_accepts_but_we_do_not_is_refused_loudly():
    # git reads "2 weeks ago"; we do not. Refusing beats ignoring, which
    # would silently widen the window rather than narrow it.
    with pytest.raises(BadDateError):
        parse_flags(FlagView({"since": "2 weeks ago"}))


def test_history_is_newest_first(repo_path):
    assert subjects(repo_path, NO_FLAGS) == ["third", "second", "first"]


def test_max_count_cuts_from_the_newest_end(repo_path):
    assert subjects(repo_path, {"max_count": 2}) == ["third", "second"]


def test_reverse_flips_the_whole_walk(repo_path):
    assert subjects(repo_path, {"reverse": True}) == [
        "first",
        "second",
        "third",
    ]


def test_limit_applies_before_reverse(repo_path):
    # git cuts to -n against the newest commits and only then reverses,
    # so this is the newest one, not the oldest.
    assert subjects(repo_path, {"max_count": 1, "reverse": True}) == ["third"]


def test_pickaxe_selects_only_commits_that_change_the_count(repo_path):
    # "one" survives the third commit's rewrite to "one changed", so its
    # count never moves and only the commit that introduced it matches.
    assert subjects(repo_path, {"S": "one"}) == ["first"]


def test_pickaxe_with_reverse_names_the_introducing_commit(repo_path):
    assert subjects(repo_path, {"S": "changed", "reverse": True}) == ["third"]


def test_pickaxe_limit_counts_survivors_not_commits_visited(repo_path):
    # -n cannot be pushed into the walker while a pickaxe is active: the
    # limit counts commits that pass the filter. Two commits are newer
    # than the match, so a naive push-down would return nothing.
    assert subjects(repo_path, {"S": "one", "max_count": 1}) == ["first"]


def test_since_drops_everything_older(repo_path):
    with Repo(str(repo_path)) as repo:
        newest = head_of(repo).commit_time
    assert subjects(repo_path, {"since": str(newest + 60)}) == []


@pytest.mark.parametrize(
    "argv,expected",
    [
        (["--date-order", "--topo-order"], "topo"),
        (["--topo-order", "--date-order"], "date"),
        (["--topo-order", "--date-order", "--topo-order"], "topo"),
        (["--graph", "--date-order", "--topo-order"], "topo"),
        (["--date-order", "--graph"], "date"),
        (["-S", "--topo-order", "--date-order"], "date"),
    ],
)
def test_order_options_follow_the_last_typed_occurrence(argv, expected):
    spec = next(node for node in GIT.spec.subcommands if node.name == "log")
    parsed = parse_command(spec, argv, "/")
    assert parse_flags(FlagView(parse_to_kwargs(parsed))).order == expected


def log_subjects(repo_path, argv: list[str]) -> list[str]:
    """Subjects of the commits ``git log <argv>`` would print.

    Args:
        repo_path (Path): the repository's working tree.
        argv (list[str]): the words after ``git log``.
    """
    spec = next(node for node in GIT.spec.subcommands if node.name == "log")
    return subjects(repo_path, parse_to_kwargs(parse_command(spec, argv, "/")))


@pytest.mark.parametrize(
    "argv",
    [
        ["--max-count=2"],
        ["--max-count", "2"],
        ["-n", "2"],
        ["-n2"],
        ["-2"],
    ],
)
def test_every_spelling_of_the_count_cuts_the_same(repo_path, argv):
    assert log_subjects(repo_path, argv) == ["third", "second"]


@pytest.mark.parametrize(
    "argv,expected",
    [
        (["-n", "3", "--max-count=1"], ["third"]),
        (["--max-count=1", "-n", "3"], ["third", "second", "first"]),
        (["--max-count=-1"], ["third", "second", "first"]),
        (["-n", "-5"], ["third", "second", "first"]),
    ],
)
def test_the_last_count_wins_and_a_negative_one_is_no_limit(
    repo_path, argv, expected
):
    assert log_subjects(repo_path, argv) == expected


def test_grep_matches_a_line_of_the_body(repo_path):
    commit_file(repo_path, "c.txt", "c\n", "fourth\n\nMentions a needle.\n")
    assert log_subjects(repo_path, ["--grep=^Mentions"]) == ["fourth"]
    assert log_subjects(repo_path, ["--grep=^fourth.*needle"]) == []


def test_several_greps_are_alternatives(repo_path):
    assert log_subjects(repo_path, ["--grep=first", "--grep", "third"]) == [
        "third",
        "first",
    ]


def test_grep_never_reads_the_author(repo_path):
    assert log_subjects(repo_path, ["--grep=Test Author"]) == []


def test_the_count_applies_after_grep_and_before_reverse(repo_path):
    assert log_subjects(repo_path, ["--grep=ir", "--max-count=1"]) == ["third"]
    assert log_subjects(
        repo_path, ["--grep=ir", "--max-count=2", "--reverse"]
    ) == ["first", "third"]


@pytest.mark.parametrize("flag", ["-i", "--regexp-ignore-case"])
def test_ignore_case_reaches_grep_author_and_pickaxe(repo_path, flag):
    assert log_subjects(repo_path, ["--grep=THIRD"]) == []
    assert log_subjects(repo_path, ["--grep=THIRD", flag]) == ["third"]
    assert log_subjects(repo_path, ["--author=TEST AUTHOR"]) == []
    assert log_subjects(repo_path, ["--author=TEST AUTHOR", flag]) == [
        "third",
        "second",
        "first",
    ]
    assert log_subjects(repo_path, ["-S", "ONE"]) == []
    assert log_subjects(repo_path, ["-S", "ONE", flag]) == ["first"]


def test_author_and_grep_must_both_match(repo_path):
    assert log_subjects(repo_path, ["--author=Test", "--grep=second"]) == [
        "second"
    ]
    assert log_subjects(repo_path, ["--author=absent", "--grep=second"]) == []


@pytest.mark.parametrize(
    "argv,expected",
    [
        (["-E", "--grep=first|third"], ["third", "first"]),
        (["-E", "-F", "--grep=first|third"], []),
        (["-F", "-E", "--grep=first|third"], ["third", "first"]),
        (["--basic-regexp", "--grep=first|third"], []),
        (["-P", r"--grep=^\p{Ll}hird$"], ["third"]),
        (["-P", r"--grep=[\d]"], []),
        (["-P", "--grep=[[:alpha:]]irst"], ["first"]),
        (["-P", "--grep=f(?=irst)"], ["first"]),
        (["-P", "-i", "--grep=^THIRD$"], ["third"]),
        (["-P", "--grep=(?i)^THIRD$"], ["third"]),
        (["-P", r"--grep=\Athird\z"], ["third"]),
    ],
)
def test_the_last_pattern_syntax_reads_every_pattern(
    repo_path, argv, expected
):
    assert log_subjects(repo_path, argv) == expected


@pytest.mark.parametrize(
    "argv,message",
    [
        (["--grep=\\("], "command line, '\\(': Unmatched ( or \\("),
        (["--author=\\("], "header, '\\(': Unmatched ( or \\("),
        (["--committer=\\("], "header, '\\(': Unmatched ( or \\("),
    ],
)
def test_a_refused_pattern_names_where_it_came_from(argv, message):
    spec = next(node for node in GIT.spec.subcommands if node.name == "log")
    kwargs = parse_to_kwargs(parse_command(spec, argv, "/"))
    with pytest.raises(GitError) as caught:
        parse_flags(FlagView(kwargs))
    assert str(caught.value) == message


@pytest.mark.parametrize(
    "pattern,line",
    [
        (r"a\-b\_c\ d", "a-b_c d"),
        ("[]x]", "]"),
        ("a{x}", "a{x}"),
    ],
)
def test_perl_punctuation_escapes_are_literal(pattern, line):
    flags = parse_flags(FlagView({"perl_regexp": True, "grep": [pattern]}))
    assert _hits(flags.greps[0], line)


@pytest.mark.parametrize(
    ("value", "style"),
    [
        (b"short", Decoration.SHORT),
        (b"full", Decoration.FULL),
        (b"no", Decoration.NONE),
        (b"", Decoration.NONE),
        (b"1", Decoration.SHORT),
        (b"auto", Decoration.NONE),
        (b"bogus", None),
        (b"Full", None),
    ],
)
def test_decoration_style_names_git_styles(
    value: bytes, style: Decoration | None
):
    assert decoration_style(value) is style


# Commits of one second: c1 on c0, and on c1 one for each branch, each
# remote-tracking ref, the annotated tag v1 and the detached HEAD.
ONE_SECOND = r"""
git init -q -b main /repo && cd /repo &&
t=$(git hash-object -w -t tree --stdin < /dev/null) &&
who='A <a@example.com> 1700000000 +0000' &&
c() {
  { printf 'tree %s\n' $t; [ -z "$2" ] || printf 'parent %s\n' $2
    printf 'author %s\ncommitter %s\n\n%s\n' "$who" "$who" $1
  } | git hash-object -w -t commit --stdin
} &&
base=$(c c1 $(c c0)) && head=$(c d1 $base) && tagged=$(c t1 $base) &&
at() { c $2 $base > .git/refs/$1; } && mkdir -p .git/refs/remotes/origin &&
at heads/b b1 && at heads/main m1 && at heads/z z1 &&
at remotes/origin/a a1 && at remotes/origin/main r1 &&
echo 'ref: refs/remotes/origin/main' > .git/refs/remotes/origin/HEAD &&
printf 'object %s\ntype commit\ntag v1\ntagger %s\n\nv1\n' $tagged "$who" |
  git hash-object -w -t tag --stdin > .git/refs/tags/v1 &&
echo $head > .git/HEAD
"""
SUBJECTS = "--no-commit-header --format=%s"


# Two more checkouts, each detached on a commit of its own.
LINKED = r"""
link() {
  mkdir -p .git/worktrees/$1 && echo $2 > .git/worktrees/$1/HEAD &&
  echo /$1/.git > .git/worktrees/$1/gitdir &&
  echo ../.. > .git/worktrees/$1/commondir
} &&
link two $(c x2 $base) && link one $(c x1 $base)
"""
# One commit under a ref of every kind.
LABELS = r"""
git init -q -b main /repo && cd /repo &&
who='A <a@example.com> 1700000000 +0000' &&
id=$(printf 'tree %s\nauthor %s\ncommitter %s\n\nc1\n' \
  $(git hash-object -w -t tree --stdin < /dev/null) "$who" "$who" |
  git hash-object -w -t commit --stdin) &&
for ref in heads/main heads/sub/x remotes/o/main tags/t stash stashed \
  notes/commits original/x; do
  mkdir -p .git/refs/$(dirname $ref) && echo $id > .git/refs/$ref
done
"""
# c1 and c2, then l1 and l2 on left, r1 and r2 on main, a second apart, and
# a history of its own on other, both its commits at second 0.
SIDES = r"""
git init -q -b main /repo && cd /repo &&
t=$(git hash-object -w -t tree --stdin < /dev/null) &&
c() {
  { printf 'tree %s\n' $t; [ -z "$3" ] || printf 'parent %s\n' $3
    printf 'author A <a@example.com> %s +0000\n' $2
    printf 'committer A <a@example.com> %s +0000\n\n%s\n' $2 $1
  } | git hash-object -w -t commit --stdin
} &&
base=$(c c2 2 $(c c1 1)) &&
c l2 4 $(c l1 3 $base) > .git/refs/heads/left &&
c r2 6 $(c r1 5 $base) > .git/refs/heads/main &&
c a2 0 $(c a1 0) > .git/refs/heads/other
"""


@pytest.mark.asyncio
async def test_all_starts_from_the_refs_by_name_and_head_last():
    # Commits of the same second print in the order the walk was given
    # them, so this is where each line starts (git 2.50.1).
    asked = {
        "log --format=%s --all": "b1 m1 z1 r1 a1 t1 d1 c1 c0",
        "log --format=%s --all main": "b1 m1 z1 r1 a1 t1 d1 c1 c0",
        "log --format=%s z --all": "z1 b1 m1 r1 a1 t1 d1 c1 c0",
        "log --format=%s --all b~2": "b1 m1 z1 r1 a1 t1 d1 c0 c1",
        "log --format=%s b~2 --all": "c0 b1 m1 z1 r1 a1 t1 d1 c1",
        "log --format=%s --reverse --all": "c0 c1 d1 t1 a1 r1 z1 m1 b1",
        "log --format=%s --topo-order --all": "b1 m1 z1 r1 a1 t1 d1 c1 c0",
        "log --format=%s --date-order --all": "b1 m1 z1 r1 a1 t1 d1 c1 c0",
        f"rev-list {SUBJECTS} --all": "b1 m1 z1 r1 a1 t1 d1 c1 c0",
        f"rev-list {SUBJECTS} z --all": "z1 b1 m1 r1 a1 t1 d1 c1 c0",
        "shortlog --all": "A (9): c0 c1 d1 t1 a1 r1 z1 m1 b1",
    }
    assert await answers(ONE_SECOND, asked) == printed(asked)


@pytest.mark.asyncio
async def test_all_needs_no_commit_at_head():
    unborn = "echo 'ref: refs/heads/new' > .git/HEAD\n"
    asked = {"log --format=%s --all": "b1 m1 z1 r1 a1 t1 c1 c0"}
    assert await answers(ONE_SECOND + unborn, asked) == printed(asked)


@pytest.mark.asyncio
async def test_all_ends_with_the_heads_of_the_other_checkouts():
    two = "--git-dir=/repo/.git/worktrees/two"
    asked = {
        "log --format=%s --all": "b1 m1 z1 r1 a1 t1 d1 x1 x2 c1 c0",
        f"rev-list {SUBJECTS} --all": "b1 m1 z1 r1 a1 t1 d1 x1 x2 c1 c0",
        "shortlog --all": "A (11): c0 c1 x2 x1 d1 t1 a1 r1 z1 m1 b1",
        # Its own HEAD, the main checkout's, then the other linked one's.
        f"{two} log --format=%s --all": "b1 m1 z1 r1 a1 t1 x2 d1 x1 c1 c0",
    }
    assert await answers(ONE_SECOND + LINKED, asked) == printed(asked)


@pytest.mark.asyncio
@pytest.mark.parametrize("ref", ["refs/heads/lost", "worktrees/one/HEAD"])
async def test_a_ref_whose_object_is_missing_stops_all_and_is_not_labelled(
    ref: str,
):
    lost = f"echo {'1' * 40} > .git/{ref}\n"
    label = "log -1 --format=%D main"
    assert await answers(ONE_SECOND + LINKED + lost, ["log --all", label]) == {
        "log --all": (128, "", f"fatal: bad object {ref}\n"),
        label: (0, "main", ""),
    }


@pytest.mark.asyncio
async def test_log_labels_the_refs_git_labels():
    usual = "HEAD -> main, tag: t, refs/stash, o/main, sub/x"
    rest = "tag: t, refs/stashed, refs/stash, o/main, refs/original/x, "
    every = f"HEAD -> main, {rest}refs/notes/commits, sub/x"
    asked = {
        "log --format=%D": usual,
        "log --format=%D --decorate=full": (
            "HEAD -> refs/heads/main, tag: refs/tags/t, refs/stash, "
            "refs/remotes/o/main, refs/heads/sub/x"
        ),
        "show -s --format=%D": usual,
        "rev-list --no-commit-header --format=%D HEAD": every,
        "-c log.initialDecorationSet=all log --format=%D": every,
        "-c log.initialDecorationSet=none log --format=%D": usual,
        # Naming what to leave out labels all the rest.
        "-c log.excludeDecoration=refs/notes log --format=%D": (
            f"HEAD -> main, {rest}sub/x"
        ),
        "-c log.excludeDecoration=heads/ log --format=%D": (
            f"HEAD, {rest}refs/notes/commits"
        ),
        "-c log.excludeDecoration='refs/*/x' log --format=%D": (
            "HEAD -> main, tag: t, refs/stashed, refs/stash, o/main, "
            "refs/notes/commits"
        ),
        "-c log.excludeDecoration=HEAD log --format=%D": (
            f"{rest}refs/notes/commits, sub/x, main"
        ),
    }
    assert await answers(LABELS, asked) == printed(asked)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "head, label",
    [
        ("refs/heads/one", "HEAD -> main, {}, two, sub/x, one"),
        ("refs/remotes/o/main", "HEAD, {}, two, sub/x, one, main"),
    ],
)
async def test_head_is_labelled_with_the_branch_its_chain_ends_at(
    head: str, label: str
):
    chain = (
        "echo 'ref: refs/heads/main' > .git/refs/heads/two\n"
        "echo 'ref: refs/heads/two' > .git/refs/heads/one\n"
        f"echo 'ref: {head}' > .git/HEAD\n"
    )
    asked = {"log --format=%D": label.format("tag: t, refs/stash, o/main")}
    assert await answers(LABELS + chain, asked) == printed(asked)


@pytest.mark.asyncio
async def test_the_mark_tells_the_sides_of_a_symmetric_range():
    marks = "--format=%m%s"
    asked = {
        f"log {marks} left...main": ">r2 >r1 <l2 <l1",
        f"log {marks} ...left": "<r2 <r1 >l2 >l1",
        f"log {marks} --all left...main": ">r2 >r1 <l2 <l1 >a2 >a1",
        f"log {marks} --stat left...main": ">r2 >r1 <l2 <l1",
        f"log {marks} --boundary left...main": ">r2 >r1 <l2 <l1 -c2",
        f"log {marks} --boundary left..main": ">r2 >r1 -c2",
        f"log {marks} --graph --boundary left...main": (
            "* >r2 * >r1 | * <l2 | * <l1 |/ o -c2"
        ),
        f"rev-list --no-commit-header {marks} left...main": ">r2 >r1 <l2 <l1",
        f"show -s {marks} left": ">l2",
        "log -1 --format=%%m%m left...main": "%m>",
        # The left end reaches a1 after a1 printed, unless all wait.
        f"log {marks} other~1 other...main": ">r2 >r1 >c2 >c1 >a1 <a2",
        f"log {marks} --reverse other~1 other...main": (
            "<a2 <a1 >c1 >c2 >r1 >r2"
        ),
    }
    assert await answers(SIDES, asked) == printed(asked)


@pytest.mark.asyncio
async def test_left_right_marks_a_commit_before_its_id():
    # A template prints no mark, and a graph draws it in place of the star
    # (git 2.50.1).
    r2, r1 = "5c49e25", "acdffc7ff718b2241943d471bd543a6387c8cf0d"
    asked = {
        "log --left-right --oneline --boundary left...main": (
            f"> {r2} r2 > acdffc7 r1 < aedb783 l2 < 43fa757 l1 - 320510e c2"
        ),
        "log --left-right --oneline --decorate -1 left...main": (
            f"> {r2} (HEAD -> main) r2"
        ),
        "log --left-right --pretty=short -1 main~1...left~2": (
            f"commit < {r1} Author: A <a@example.com> r1"
        ),
        "log --left-right --format=%s left...main": "r2 r1 l2 l1",
        "log --left-right --graph --boundary --format=%s left...main": (
            "> r2 > r1 | < l2 | < l1 |/ o c2"
        ),
        "rev-list --left-right --abbrev-commit --boundary left...main": (
            f">{r2} >acdffc7 <aedb783 <43fa757 -320510e"
        ),
        "rev-list --left-right --abbrev-commit --parents -1 main": (
            f">{r2} {r1}"
        ),
        "rev-list --left-right --abbrev-commit --format=%s -1 main": (
            f"commit >{r2} r2"
        ),
        "rev-list --left-right --graph --oneline --boundary left...main": (
            f"> {r2} r2 > acdffc7 r1 | < aedb783 l2 | < 43fa757 l1 "
            "|/ o 320510e c2"
        ),
    }
    assert await answers(SIDES, asked) == printed(asked)


@pytest.mark.asyncio
async def test_left_right_counts_the_two_sides_apart():
    # A boundary commit counts on the left when the left end reaches it.
    sides = {
        "left...main": "2 2",
        "left..main": "0 2",
        "main": "0 4",
        "left...left": "0 0",
        "left...main main...left": "4 0",
        "-3 left...main": "1 2",
        "--quiet left...main": "0 0",
        "--boundary left...main": "3 2",
        "--boundary left..main": "0 3",
        "--left-only left...main": "2 0",
    }
    asked = {
        f"rev-list --left-right --count {line}": counts
        for line, counts in sides.items()
    }
    assert await answers(SIDES, asked) == printed(asked)


@pytest.mark.asyncio
async def test_one_side_leaves_out_the_commits_of_the_other():
    # One it leaves out is not a boundary, and only the whole walk tells
    # which side a commit is on (git 2.50.1).
    asked = {
        "log --left-only --format=%s left...main": "l2 l1",
        "log --right-only --format=%s left...main": "r2 r1",
        "log --left-only --format=%s main": "",
        "log --right-only --format=%s main": "r2 r1 c2 c1",
        "log --left-only -1 --format=%s left...main": "l2",
        "log --right-only --reverse --format=%s left...main": "r1 r2",
        "log --left-only --graph --format=%s left...main": "* l2 * l1",
        "log --left-only --format=%m%s other~1 other...main": "<a1 <a2",
        "log --right-only --boundary --format=%m%s left...main --all": (
            ">r2 >r1 >a2 >a1 -c2"
        ),
        "rev-list --left-only --boundary --count left...main": "3",
        "shortlog --left-only left...main": "A (2): l1 l2",
    }
    assert await answers(SIDES, asked) == printed(asked)


@pytest.mark.asyncio
async def test_the_two_one_side_options_refuse_each_other():
    # git stops at the second of them and names it first (git 2.50.1).
    left = "options '--right-only' and '--left-only'"
    right = "options '--left-only' and '--right-only/--cherry'"
    asked = {
        "log --left-only --right-only main": left,
        "log --left-only --right-only --left-only main": left,
        "log --right-only --left-only main": right,
        "rev-list --right-only --left-only main": right,
    }
    assert await answers(SIDES, asked) == {
        line: (128, "", f"fatal: {names} cannot be used together\n")
        for line, names in asked.items()
    }


@pytest.mark.asyncio
async def test_not_swaps_what_the_words_after_it_show_and_hide():
    asked = {
        "log --format=%s main --not v1": "c3 mg t1 c2",
        "log --format=%s --not v1 --not main": "c3 mg t1 c2",
        "log --format=%s --not ^main~1": "mg t1 c2 c1",
        "log --format=%s --not main..origin/main": "c3 mg t1",
        "log --format=%s main --not --remotes": "c3 mg t1",
        "log --format=%s v1..topic --not": "t1",
        "log --format=%s --not -1": "c3",
        "rev-list --count --all --not main~1": "3",
        "rev-list --count main --not --glob=heads/t*": "3",
    }
    assert await answers(TOPIC, asked) == printed(asked)


@pytest.mark.asyncio
async def test_no_walk_shows_only_the_commits_a_line_names():
    asked = {
        "log --format=%s --no-walk v1 main topic --": "c3 t1 c1",
        "log --format=%s --no-walk=unsorted v1 main v1": "c1 c3",
        "log --format=%s --no-walk main~1 main -- d": "",
        "log --format=%s --no-walk main~1 main -- m d": "c3 mg",
        # What hides a commit makes the line a walk, and the last word wins.
        "log --format=%s --no-walk main ^main~1": "c3",
        "log --format=%s --no-walk main~2..main": "c3 mg t1",
        "log --format=%s main~2..main --no-walk v1 alone": "alone c3",
        "log --format=%s --no-walk topic --do-walk --": "t1 c1",
        "log --format=%s --no-walk --max-count=-1 topic --": "t1 c1",
        "log --format=%s --max-count=-1 --no-walk topic --": "t1",
        "shortlog -s --no-walk --max-count=2 main": "1 A",
        "rev-list --count --no-walk main ^blob": "5",
        # A boundary is not in the order of a walk here, but for its paths.
        "log --format=%m%s --boundary --no-walk main main~1^2": ">c3 >t1 "
        "-c1 -mg",
        "log --format=%m%s --boundary --no-walk main topic~0 -- d m": ">c3 "
        ">t1 -c1 -mg",
        "rev-list --count --no-walk main topic main --": "2",
    }
    assert await answers(TOPIC, asked) == printed(asked)
    refused = (
        "fatal: options '--no-walk' and '--graph' cannot be used together\n"
    )
    line = "log --graph --no-walk main"
    assert await answers(TOPIC, [line]) == {line: (128, "", refused)}


@pytest.mark.asyncio
async def test_skip_counts_the_commits_the_filters_keep():
    asked = {
        "log --format=%s --skip=2 main": "t1 c2 c1",
        "log --format=%s --skip=1 -2 main": "mg t1",
        "log --format=%s --skip=1 -2 --reverse main": "t1 mg",
        "log --format=%s --skip=1 --no-merges main": "t1 c2 c1",
        "log --format=%s --skip=1 main -- m": "c2 c1",
        "log --format=%s --skip=-1 main -1": "c3",
        # One passed by can still bound what prints after it.
        "log --format=%m%s --skip=1 --boundary origin/main..main": ">mg >t1 -c2 -c1",
    }
    assert await answers(TOPIC, asked) == printed(asked)


# Two tips and the commits below them, all of one second: x1 and y under m1,
# x2, a child of x1, under m2.
BELOW = r"""
git init -q -b main /repo && cd /repo &&
t=$(git hash-object -w -t tree --stdin < /dev/null) &&
c() {
  name=$1 at='A <a@example.com> 9 +0000' && shift &&
  { echo tree $t; for p in "$@"; do echo parent $p; done
    printf 'author %s\ncommitter %s\n\n%s\n' "$at" "$at" $name
  } | git hash-object -w -t commit --stdin
} &&
x0=$(c x0) && x1=$(c x1 $x0) && x2=$(c x2 $x1) && y=$(c y $x0) &&
c m1 $x1 $y > .git/refs/heads/m1 && c m2 $x2 > .git/refs/heads/m2 &&
echo $x2 > .git/refs/heads/x2 && echo $y > .git/refs/heads/y
"""


@pytest.mark.asyncio
async def test_a_boundary_prints_the_last_named_first_and_children_before_parents():
    asked = {
        "log --format=%m%s --boundary m1 m2 ^x2 ^y": ">m1 >m2 -x2 -x1 -y",
        "log --format=%m%s --boundary m2 m1 ^x2 ^y": ">m2 >m1 -y -x2 -x1",
        "log --format=%m%s --boundary --date-order m2 m1 ^x2 ^y": ">m2 >m1 -y -x2 -x1",
        "log --format=%m%s --boundary --reverse m2 m1 ^x2 ^y": "-x1 -x2 -y >m1 >m2",
        "log --format=%m%s --boundary -1 m1 m2": ">m1 -y -x1",
    }
    assert await answers(BELOW, asked) == printed(asked)


@pytest.mark.asyncio
async def test_a_commit_stands_for_its_parents_and_an_object_for_nothing():
    asked = {
        "log --format=%s main^!": "c3",
        "log --format=%s main~1^@": "t1 c2 c1",
        "log --format=%s main~1^-": "mg t1",
        "log --format=%s main~1^-2": "mg c2",
        "log --format=%s ^main~1^@ main": "c3 mg",
        "log --format=%s main:d": "",
        "log --format=%s main:d topic --": "t1 c1",
        "rev-list --count blob main": "5",
    }
    assert await answers(TOPIC, asked) == printed(asked)


@pytest.mark.asyncio
async def test_a_merge_with_only_hidden_parents_is_compared_with_them():
    # The merge on main has the same two parents as the one on again.
    asked = {
        "log --format=%s again..main -- d": "mg",
        "log --format=%s again..main -- m": "c3 mg",
        "log --format=%s again..main -- nosuch": "",
    }
    assert await answers(TOPIC, asked) == printed(asked)


@pytest.mark.asyncio
async def test_a_branch_with_no_commit_is_named():
    unborn = (
        "fatal: your current branch 'main' does not have any commits yet\n"
    )
    lines = ("log", "log --not", "log -- f", "show", "log --no-walk -1")
    asked = {line: (128, "", unborn) for line in lines}
    asked["log --all"] = (0, "", "")
    asked["rev-list --branches"] = (0, "", "")
    assert await answers("git init -q -b main /repo", asked) == asked


@pytest.mark.asyncio
async def test_an_option_typed_without_its_value_is_one_git_lacks():
    setup = (
        "export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com && "
        "git init -q /repo && cd /repo && echo f > f && git add f && "
        "git commit -qm one"
    )
    lost = "fatal: unrecognized argument: --max-parents\n"
    asked = {
        f"{verb} --max-parents{rest}": (128, "", lost)
        for verb in ("log", "reflog")
        for rest in ("", " HEAD", "=1 --max-parents")
    }
    # The word after it is an operand, which is read first.
    for verb in ("log", "reflog", "rev-list"):
        asked[f"{verb} --min-parents 1"] = (128, "", AMBIGUOUS.format("1"))
    assert await answers(setup, asked) == asked
    unknown = "error: unknown option `{}'\nusage: git shortlog "
    usage = {
        "shortlog --glob x": unknown.format("--glob"),
        "shortlog --all --exclude": unknown.format("--exclude"),
        "shortlog --max-parents 1": unknown.format("--max-parents"),
        "rev-list --max-parents HEAD": "usage: git rev-list ",
    }
    for line, (code, out, err) in (await answers(setup, usage)).items():
        assert (code, out, err[: len(usage[line])]) == (129, "", usage[line])
    given = printed({"shortlog --glob='heads/*' -s --max-parents=0": "1 A"})
    assert await answers(setup, given) == given


@pytest.mark.asyncio
async def test_a_word_is_a_path_where_the_link_in_it_leads():
    setup = (
        "git init -q /repo && cd /repo && mkdir -p o/deep && echo f > f && "
        "echo o > o/out && ln -s o/deep link && git add f && "
        "git commit -qm one"
    )
    asked = {
        "log --format=%s link/../out": (0, "", ""),
        "log --format=%s link/../f": (128, "", AMBIGUOUS.format("link/../f")),
        "rev-parse link/../out": (0, "link/../out", ""),
    }
    assert await answers(setup, asked) == asked


@pytest.mark.asyncio
async def test_an_option_after_a_path_is_refused():
    def late(option: str) -> tuple[int, str, str]:
        return (
            128,
            "",
            f"fatal: option '{option}' must come before non-option arguments\n",
        )

    asked = {
        "log --format=%s main d --oneline": late("--oneline"),
        "rev-list main d -n 1": late("-n"),
        "diff --name-only main~1 d m --stat": late("--stat"),
        # A path that is also an option's value, and a verb whose own
        # options may follow the paths.
        "log --format=%s -S m m": (0, "", ""),
        "shortlog -s main d -n": (0, "2 A", ""),
        "log --format=%s main -- d --oneline": (0, "t1 c1", ""),
    }
    assert await answers(TOPIC, asked) == asked


def test_a_long_untouched_stretch_reaches_the_next_shown_commit():
    # A path left alone for longer than the interpreter recurses still
    # leads the graph from one commit that changed it to the next.
    simplify = _Simplifier(MemoryRepo(), ("f",), graph=True)
    ids = [b"%040x" % n for n in range(5000)]
    for child, parent in zip(ids, ids[1:]):
        simplify.followed[child] = (parent,)
        simplify.shown[child] = False
    simplify.followed[ids[-1]] = ()
    simplify.shown[ids[-1]] = True
    assert simplify._shown_below(ids[1]) == (ids[-1],)


@pytest.mark.parametrize(
    "syntax,pattern,text,locale,expected",
    [
        ("perl_regexp", r"t\Kwo", "two", "C", True),
        ("perl_regexp", r"\Qa.b\E", "a.b", "C", True),
        ("perl_regexp", r"\Qa.b\E", "axb", "C", False),
        # Under UTF-8 git reads Perl's classes as Unicode's (2.50.1).
        ("perl_regexp", r"^\w\b", "é", "C.UTF-8", True),
        ("perl_regexp", r"^\w", "é", "C", False),
        ("fixed_strings", "a.b", "a.b", "C", True),
        ("fixed_strings", "a.b", "axb", "C", False),
        ("fixed_strings", "CAFÉ", "café", "C", False),
        ("fixed_strings", "CAFÉ", "café", "C.UTF-8", True),
        ("fixed_strings", "\udcff", "a\udcffb", "C.UTF-8", True),
    ],
)
def test_shared_line_matcher_reads_the_pattern_bytes(
    syntax, pattern, text, locale, expected
):
    flags = parse_flags(
        FlagView(
            {syntax: True, "regexp_ignore_case": True, "grep": [pattern]}
        ),
        {"LC_ALL": locale},
    )
    for _ in range(2):
        assert _hits(flags.greps[0], text) is expected
