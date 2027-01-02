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

import asyncio
import dataclasses
import errno
from datetime import date

import pytest

from mirage.context import reset_caller, set_current_session
from mirage.errors.fs import eacces, erofs
from mirage.errors.types import GlobLimitError
from mirage.shell.escapes import unescape_unquoted
from mirage.types import FileStat, FileType, HiddenPaths, PathSpec, Visibility
from mirage.utils.constants import QUOTED_CHARS
from mirage.utils.fnmatch import fnmatch
from mirage.utils.glob_walk import (
    escape_glob,
    expand_pattern,
    glob_prefix,
    glob_span,
    has_glob,
    is_word_shaped,
    literal_word,
    make_resolve_glob,
    mark_escaped_globs,
    mark_globs,
    resolve_glob_with,
    spell_match,
    unmark_globs,
)
from mirage.workspace.session.session import SessionState

TREE = {
    "/notion": ["/notion/pages", "/notion/databases"],
    "/notion/pages": [
        "/notion/pages/Demo_page__uuid1",
        "/notion/pages/Roadmap__uuid2",
    ],
    "/notion/pages/Demo_page__uuid1": [
        "/notion/pages/Demo_page__uuid1/page.md",
        "/notion/pages/Demo_page__uuid1/page.json",
    ],
    "/notion/pages/Roadmap__uuid2": [
        "/notion/pages/Roadmap__uuid2/page.json",
    ],
    "/": ["/alpha", "/beta.txt"],
    "/alpha": ["/alpha/b.txt"],
    "/box": ["/box/sub/", "/box/f.txt"],
}

CALLS: list[str] = []


async def fake_readdir(path, remaining_depth=1):
    CALLS.append(path.virtual)
    key = path.virtual.rstrip("/") or "/"
    if key not in TREE:
        raise FileNotFoundError(key)
    return TREE[key]


def glob_spec(virtual: str, prefix: str) -> PathSpec:
    last_slash = virtual.rfind("/")
    return PathSpec(
        virtual=virtual,
        directory=virtual[: last_slash + 1],
        vfs_path=virtual[len(prefix) :].strip("/"),
        pattern=virtual[last_slash + 1 :],
        resolved=False,
    )


@pytest.fixture(autouse=True)
def clear_calls():
    CALLS.clear()


def test_has_glob():
    assert has_glob("Demo_*")
    assert has_glob("x?")
    assert has_glob("[ab]")
    assert not has_glob("page.md")


def test_mark_globs_roundtrips_and_hides_from_has_glob():
    marked = mark_globs("a*b?c[d")
    assert not has_glob(marked)
    assert unmark_globs(marked) == "a*b?c[d"
    assert len(marked) == len("a*b?c[d")
    # Nothing else moves, and a text with no glob character is untouched.
    assert mark_globs("page.md") == "page.md"
    assert unmark_globs("page.md") == "page.md"


@pytest.mark.parametrize("ch", QUOTED_CHARS.values())
def test_each_quoted_character_is_marked_and_comes_back(ch):
    text = f"é{ch}a{ch * 2}"
    marked = escape_glob(text)
    assert ch not in marked
    assert unmark_globs(marked) == text
    assert mark_globs(text) == (text if ch in "]-^" else marked)


def test_mark_globs_is_per_character():
    # The word bash globs on the `?` alone: only the star is quoted.
    word = mark_globs("*") + "?.txt"
    assert has_glob(word)
    assert unmark_globs(word) == "*?.txt"
    assert fnmatch("*a.txt", word) and not fnmatch("ba.txt", word)


@pytest.mark.parametrize(
    ("live", "quoted", "rest", "matches", "misses"),
    [
        ("[a", "]", "b]", "]ab", "-c["),
        ("[a", "-", "c]", "-ac", "b]"),
        ("[", "^", "a]", "^a", "bc"),
        ("[", "!", "a]", "!a", "bc"),
        ("[", "[", "a]", "[a", "b]"),
        ("[!", "]", "a]", "b-", "]a"),
    ],
)
def test_a_quoted_character_is_a_member_of_its_bracket_expression(
    live, quoted, rest, matches, misses
):
    pattern = live + escape_glob(quoted) + rest
    assert [c for c in matches if not fnmatch(c, pattern)] == []
    assert [c for c in misses if fnmatch(c, pattern)] == []


def test_mark_escaped_globs_reads_backslashes_like_bash():
    def marked(text: str) -> bool:
        return has_glob(unescape_unquoted(mark_escaped_globs(text)))

    assert marked("Demo_*")
    assert marked("x?")
    assert marked("[ab]")
    assert not marked("page.md")
    assert not marked("\\*.txt")
    assert not marked("a\\?b")
    assert not marked("\\[ab]")
    assert marked("a\\*b*c")
    # An escaped backslash does not quote what follows it.
    assert marked("\\\\*")
    assert not marked("\\\\\\*")
    # A trailing backslash quotes nothing.
    assert not marked("a\\")


def test_literal_word_freezes_a_pattern_that_carried_marks():
    spec = PathSpec(
        virtual="/data/" + mark_globs("*") + "?.txt",
        directory="/data/",
        vfs_path=mark_globs("*") + "?.txt",
        pattern=mark_globs("*") + "?.txt",
        resolved=False,
    )
    out = literal_word(spec)
    assert isinstance(out, PathSpec)
    # The word after quote removal, and no pattern left to glob again.
    assert out.virtual == "/data/*?.txt"
    assert out.pattern is None
    assert out.resolved


def test_literal_word_leaves_an_unmarked_spec_untouched():
    spec = PathSpec(
        virtual="/data/*.txt",
        directory="/data/",
        vfs_path="*.txt",
        pattern="*.txt",
        resolved=False,
    )
    assert literal_word(spec) is spec
    assert literal_word("plain") == "plain"


@pytest.mark.asyncio
async def test_mid_path_glob_never_lists_pattern_dir():
    spec = glob_spec("/notion/pages/Demo_page__*/page.md", "/notion")
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == [
        "/notion/pages/Demo_page__uuid1/page.md"
    ]
    assert matched[0].vfs_path == "pages/Demo_page__uuid1/page.md"
    assert all("*" not in c for c in CALLS)


@pytest.mark.asyncio
async def test_last_component_glob():
    spec = glob_spec("/notion/pages/Demo*", "/notion")
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == ["/notion/pages/Demo_page__uuid1"]
    assert matched[0].resolved


@pytest.mark.asyncio
async def test_multiple_glob_segments():
    spec = glob_spec("/notion/pages/*__uuid*/page.json", "/notion")
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == [
        "/notion/pages/Demo_page__uuid1/page.json",
        "/notion/pages/Roadmap__uuid2/page.json",
    ]


@pytest.mark.asyncio
async def test_zero_match_returns_empty():
    spec = glob_spec("/notion/pages/Missing__*/page.md", "/notion")
    matched = await expand_pattern(fake_readdir, spec)
    assert matched == []


@pytest.mark.asyncio
async def test_non_directory_intermediate_skipped():
    spec = glob_spec("/*/b.txt", "")
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == ["/alpha/b.txt"]


@pytest.mark.asyncio
async def test_directory_shaped_spec():
    spec = PathSpec(
        virtual="/notion/pages/",
        directory="/notion/pages/",
        vfs_path="pages",
        pattern="Demo*",
        resolved=False,
    )
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == ["/notion/pages/Demo_page__uuid1"]


@pytest.mark.asyncio
async def test_cold_listing_directory_marker_is_not_part_of_the_name():
    # box, gdrive and dropbox mark a folder with a trailing slash on a cold
    # listing; the marker is not part of the name a match spells.
    spec = glob_spec("/box/*", "/box")
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == ["/box/f.txt", "/box/sub"]
    assert [m.vfs_path for m in matched] == ["f.txt", "sub"]


@pytest.mark.asyncio
async def test_root_mount_glob():
    spec = glob_spec("/a*", "")
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.virtual for m in matched] == ["/alpha"]
    assert matched[0].vfs_path == "alpha"


def test_spell_match_relative_midpath():
    assert spell_match("s*/x.txt", "/data/sub/x.txt", 2) == "sub/x.txt"


def test_spell_match_keeps_typed_head():
    assert spell_match("./sub/*.txt", "/data/sub/a.txt", 1) == "./sub/a.txt"
    assert spell_match("../s*/x.txt", "/data/sub/x.txt", 2) == "../sub/x.txt"


def test_spell_match_bare_and_absolute():
    assert spell_match("*.txt", "/data/a.txt", 1) == "a.txt"
    assert (
        spell_match("/data/s*/x.txt", "/data/sub/x.txt", 2)
        == "/data/sub/x.txt"
    )


def test_is_word_shaped():
    word = glob_spec("/data/s*/x.txt", "")
    assert is_word_shaped(word)
    assert not is_word_shaped(word.dir)


@pytest.mark.asyncio
async def test_matches_spelled_from_typed_word():
    spec = glob_spec("/alpha/*.txt", "")
    typed = dataclasses.replace(spec, raw_path="alpha/*.txt")
    matched = await expand_pattern(fake_readdir, typed)
    assert [m.raw_path for m in matched] == ["alpha/b.txt"]
    assert [m.virtual for m in matched] == ["/alpha/b.txt"]


@pytest.mark.asyncio
async def test_dir_shaped_matches_keep_virtual():
    spec = glob_spec("/alpha/*.txt", "").dir
    matched = await expand_pattern(fake_readdir, spec)
    assert [m.raw_path for m in matched] == ["/alpha/b.txt"]


@pytest.mark.asyncio
async def test_resolve_glob_with_passes_resolved_through():
    spec = PathSpec.from_str_path("/alpha/b.txt", "alpha/b.txt")
    result = await resolve_glob_with(fake_readdir, [spec])
    assert result == [spec]
    assert CALLS == []


@pytest.mark.asyncio
async def test_resolve_glob_with_expands_pattern():
    spec = glob_spec("/alpha/*.txt", "")
    result = await resolve_glob_with(fake_readdir, [spec])
    assert [p.virtual for p in result] == ["/alpha/b.txt"]
    assert result[0].resolved


@pytest.mark.asyncio
async def test_resolve_glob_with_expands_mid_path_pattern():
    spec = glob_spec("/notion/pages/Demo_page__*/page.md", "/notion")
    result = await resolve_glob_with(fake_readdir, [spec])
    assert [p.virtual for p in result] == [
        "/notion/pages/Demo_page__uuid1/page.md"
    ]
    assert all("*" not in c for c in CALLS)


@pytest.mark.asyncio
async def test_resolve_glob_with_unmatched_word_stays_literal():
    spec = glob_spec("/notion/pages/Missing__*/page.md", "/notion")
    result = await resolve_glob_with(fake_readdir, [spec])
    assert len(result) == 1
    assert result[0].virtual == "/notion/pages/Missing__*/page.md"
    assert result[0].resolved
    assert result[0].pattern is None


@pytest.mark.asyncio
async def test_resolve_glob_with_unmatched_dir_shaped_dropped():
    spec = PathSpec(
        virtual="/notion/pages/",
        directory="/notion/pages/",
        vfs_path="pages",
        pattern="Missing*",
        resolved=False,
    )
    result = await resolve_glob_with(fake_readdir, [spec])
    assert result == []


@pytest.mark.asyncio
async def test_resolve_glob_with_refuses_past_the_limit_and_keeps_up_to_it():
    spec = glob_spec("/notion/pages/*", "/notion")
    with pytest.raises(GlobLimitError) as refused:
        await resolve_glob_with(fake_readdir, [spec], 1)
    assert str(refused.value) == (
        "/notion/pages/*: matches more than 1 files (walk_limit); "
        "narrow the path"
    )
    assert len(await resolve_glob_with(fake_readdir, [spec], 2)) == 2


@pytest.mark.asyncio
async def test_resolve_glob_with_no_cap_keeps_all_matches():
    spec = glob_spec("/notion/pages/*", "/notion")
    result = await resolve_glob_with(fake_readdir, [spec])
    assert len(result) == 2


@pytest.mark.asyncio
async def test_make_resolve_glob_binds_readdir():
    resolve = make_resolve_glob(fake_readdir)
    spec = glob_spec("/notion/pages/Demo_page__*/page.md", "/notion")
    result = await resolve([spec])
    assert [p.virtual for p in result] == [
        "/notion/pages/Demo_page__uuid1/page.md"
    ]


@pytest.mark.asyncio
async def test_make_resolve_glob_passthrough():
    resolve = make_resolve_glob(fake_readdir)
    resolved_spec = PathSpec.from_str_path(
        "/notion/pages/Roadmap__uuid2", "pages/Roadmap__uuid2"
    )
    result = await resolve([resolved_spec])
    assert result[0] is resolved_spec


@pytest.mark.asyncio
async def test_make_resolve_glob_zero_match_word_keeps_literal():
    resolve = make_resolve_glob(fake_readdir)
    spec = glob_spec("/notion/pages/*.nope", "/notion")
    out = await resolve([spec])
    assert len(out) == 1
    assert out[0].virtual == "/notion/pages/*.nope"
    assert out[0].pattern is None
    assert out[0].resolved


@pytest.mark.asyncio
async def test_make_resolve_glob_zero_match_dir_shape_stays_empty():
    resolve = make_resolve_glob(fake_readdir)
    spec = glob_spec("/notion/pages/*.nope", "/notion").dir
    out = await resolve([spec])
    assert out == []


@pytest.mark.asyncio
async def test_resolve_glob_with_drops_hidden_matches():
    sess = SessionState(
        session_id="narrowed",
        visibility=Visibility(paths=HiddenPaths(patterns=("*.json",))),
    )
    token = set_current_session(sess)
    try:
        spec = glob_spec("/notion/pages/Demo_page__uuid1/page.*", "/notion")
        result = await resolve_glob_with(fake_readdir, [spec])
    finally:
        reset_caller(token)
    assert [r.virtual for r in result] == [
        "/notion/pages/Demo_page__uuid1/page.md"
    ]


@pytest.mark.asyncio
async def test_resolve_glob_with_all_hidden_falls_back_to_literal():
    sess = SessionState(
        session_id="narrowed",
        visibility=Visibility(paths=HiddenPaths(patterns=("*.json",))),
    )
    token = set_current_session(sess)
    try:
        spec = glob_spec("/notion/pages/Roadmap__uuid2/page.*", "/notion")
        result = await resolve_glob_with(fake_readdir, [spec])
    finally:
        reset_caller(token)
    assert len(result) == 1
    assert result[0].resolved
    assert result[0].pattern is None
    assert result[0].virtual == "/notion/pages/Roadmap__uuid2/page.*"


@pytest.mark.parametrize(
    "pattern,expected",
    [
        ("0001-*", (date(1, 1, 1), date(2, 1, 1))),
        ("0096-02-29*", (date(96, 2, 29), date(96, 3, 1))),
        ("2026-*", (date(2026, 1, 1), date(2027, 1, 1))),
        ("2026-01-*", (date(2026, 1, 1), date(2026, 2, 1))),
        ("2026-12-*", (date(2026, 12, 1), date(2027, 1, 1))),
        ("2026-01-05*", (date(2026, 1, 5), date(2026, 1, 6))),
        ("2026-01-05_*", (date(2026, 1, 5), date(2026, 1, 6))),
        ("2026-01-?", (date(2026, 1, 1), date(2026, 2, 1))),
        # No metacharacter at all is a literal name, not a span.
        ("2026-01-05", None),
        # A prefix that is not a date, an impossible date, and no glob.
        ("chat*", None),
        ("2026-13-*", None),
        ("2026-02-30*", None),
        ("0000-*", None),
        ("2_26-*", None),
        ("２０２６-*", None),
        ("9999-*", None),
        ("9999-12-*", None),
        ("9999-12-31*", None),
        ("", None),
        (None, None),
    ],
)
def test_glob_span_reads_the_literal_date_prefix(pattern, expected):
    assert glob_span(pattern) == expected


@pytest.mark.parametrize(
    "pattern,expected",
    [
        ("doc-1*", "doc-1"),
        ("doc-1?.md", "doc-1"),
        ("doc-1[0-9]", "doc-1"),
        # A metacharacter first leaves nothing to narrow on, and a word with
        # none at all is a literal name rather than a glob.
        ("*.md", ""),
        ("?abc*", ""),
        ("doc-10.md", ""),
        ("", ""),
        (None, ""),
    ],
)
def test_glob_prefix_reads_the_literal_head(pattern, expected):
    assert glob_prefix(pattern) == expected


def test_glob_prefix_restores_a_quoted_metacharacter():
    # A quoted star travels under a private mark and stands for a literal
    # star, so it belongs in the prefix as the character it names.
    assert glob_prefix(mark_globs("*") + "ab*") == "*ab"


async def fake_stat(path):
    key = path.virtual.rstrip("/") or "/"
    if key in TREE:
        return FileStat(name=key.rsplit("/", 1)[-1], type=FileType.DIRECTORY)
    parent = key.rsplit("/", 1)[0] or "/"
    if key in TREE.get(parent, []):
        return FileStat(name=key.rsplit("/", 1)[-1], type=FileType.FILE)
    raise FileNotFoundError(key)


def typed_spec(virtual: str, raw: str) -> PathSpec:
    return dataclasses.replace(glob_spec(virtual, ""), raw_path=raw)


@pytest.mark.asyncio
async def test_a_directory_that_refuses_its_listing_leaves_the_word():
    # bash skips a directory it cannot open: the word stays as typed.
    async def refusing(path, remaining_depth=1):
        if path.virtual.rstrip("/") == "/alpha":
            raise PermissionError(path.virtual)
        return await fake_readdir(path)

    words = [
        typed_spec("/alpha/*", "/alpha/*"),
        typed_spec("/al*/*", "/al*/*"),
    ]
    out = await resolve_glob_with(refusing, words)
    assert [(m.virtual, m.raw_path, m.pattern) for m in out] == [
        ("/alpha/*", "/alpha/*", None),
        ("/al*/*", "/al*/*", None),
    ]


# The command tier's own resolver honours a trailing slash the way the
# shell tier does (#1065): directories only, and one slash kept.


@pytest.mark.asyncio
async def test_trailing_slash_keeps_directories_only_and_the_slash():
    out = await resolve_glob_with(
        fake_readdir,
        [typed_spec("/*", "*/")],
        stat=fake_stat,
    )
    assert [(m.virtual, m.raw_path) for m in out] == [("/alpha", "alpha/")]


@pytest.mark.asyncio
async def test_trailing_slash_spells_an_absolute_word():
    out = await resolve_glob_with(
        fake_readdir,
        [typed_spec("/notion/p*", "/notion/p*/")],
        stat=fake_stat,
    )
    assert [m.raw_path for m in out] == ["/notion/pages/"]


@pytest.mark.asyncio
async def test_trailing_slash_without_a_stat_function_keeps_every_match():
    out = await resolve_glob_with(fake_readdir, [typed_spec("/*", "*/")])
    assert [m.raw_path for m in out] == ["alpha/", "beta.txt/"]


@pytest.mark.asyncio
async def test_trailing_slash_zero_match_keeps_the_typed_word():
    out = await resolve_glob_with(
        fake_readdir,
        [typed_spec("/zz*", "zz*/")],
        stat=fake_stat,
    )
    assert [(m.raw_path, m.pattern) for m in out] == [("zz*/", None)]


LINKED = {"/": ["/alpha", "/beta.txt", "/broken", "/flink", "/lnk"]}


async def linked_readdir(path, remaining_depth=1):
    return LINKED[path.virtual.rstrip("/") or "/"]


async def linked_stat(path):
    # The dispatcher's lstat: a link answers with its own row.
    name = path.virtual.rstrip("/").rsplit("/", 1)[-1]
    kinds = {"alpha": FileType.DIRECTORY, "beta.txt": FileType.FILE}
    return FileStat(name=name, type=kinds.get(name, FileType.SYMLINK))


async def linked_target_stat(virtual: str) -> FileStat | None:
    # What each link leads to: a directory, a file, nothing.
    name = virtual.rsplit("/", 1)[-1]
    if virtual == "/lnk":
        return FileStat(name=name, type=FileType.DIRECTORY)
    if virtual == "/flink":
        return FileStat(name=name, type=FileType.FILE)
    return None


@pytest.mark.asyncio
async def test_trailing_slash_follows_a_link_to_what_it_leads_to():
    # bash follows a link for `*/` and keeps it only when the target is
    # a directory; a dangling one is dropped like any file.
    out = await resolve_glob_with(
        linked_readdir,
        [typed_spec("/*", "*/")],
        stat=linked_stat,
        target_stat=linked_target_stat,
    )
    assert [m.raw_path for m in out] == ["alpha/", "lnk/"]


@pytest.mark.asyncio
async def test_trailing_slash_drops_a_link_it_cannot_follow():
    out = await resolve_glob_with(
        linked_readdir,
        [typed_spec("/*", "*/")],
        stat=linked_stat,
    )
    assert [m.raw_path for m in out] == ["alpha/"]


@pytest.mark.parametrize(
    "text", ["!", "a!b", "!(a|b)", "[^a-c]", "*?[@+!()|]-^"]
)
@pytest.mark.parametrize("extglob", [False, True])
def test_quoted_operators_match_only_their_literal_spelling(text, extglob):
    pattern = escape_glob(text)
    assert fnmatch(text, pattern, extglob=extglob)
    assert not fnmatch("different", pattern, extglob=extglob)


def test_quoted_bang_cannot_become_an_operator_after_expansion():
    pattern = "@(a" + escape_glob("!") + "(b|c)|d)"
    assert fnmatch("a!(b|c)", pattern, extglob=True)
    assert fnmatch("d", pattern, extglob=True)
    assert not fnmatch("ax", pattern, extglob=True)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "refusal",
    [eacces, lambda path: PermissionError(errno.EPERM, path.virtual), erofs],
)
async def test_denied_exact_stat_keeps_a_listable_name(refusal):
    async def denied(path):
        raise refusal(path)

    async def listing(path, remaining_depth=1):
        if path.virtual.endswith("/Roadmap__uuid2"):
            raise refusal(path)
        return await fake_readdir(path)

    spec = glob_spec("/notion/pages/*/page.md", "/notion")
    matched = await expand_pattern(listing, spec, stat=denied)
    assert [p.virtual for p in matched] == [
        "/notion/pages/Demo_page__uuid1/page.md"
    ]
    assert len(CALLS) == 2


@pytest.mark.asyncio
async def test_a_fixed_last_name_is_checked_under_every_folder_together():
    asked: list[list[str]] = []
    stated: list[str] = []
    found = "/notion/pages/Demo_page__uuid1/page.md"

    async def stat_many(paths):
        asked.append([p.virtual for p in paths])
        return {
            p.virtual: FileStat(name="page.md", type=FileType.FILE)
            for p in paths
            if p.virtual == found
        }

    async def stat(path):
        stated.append(path.virtual)
        raise FileNotFoundError(path.virtual)

    spec = glob_spec("/notion/pages/*/page.md", "/notion")
    matched = await expand_pattern(
        fake_readdir, spec, stat=stat, stat_many=stat_many
    )
    assert [p.virtual for p in matched] == [found]
    assert asked == [[found, "/notion/pages/Roadmap__uuid2/page.md"]]
    # The file the batch answered takes no stat; one it left out takes its own.
    assert stated == ["/notion/pages/Roadmap__uuid2/page.md"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("pattern", "below", "levels"),
    [
        ("/notion/pages/*", 0, [1]),
        ("/notion/pages/*", 2, [3]),
        ("/notion/pages/*/*.md", 0, [2, 1, 1]),
        ("/notion/pages/*/*.md", 1, [3, 2, 2]),
        ("/notion/*/Demo_page__uuid1/*.md", 0, [3, 2, 2, 1]),
    ],
)
async def test_a_listing_is_told_how_many_levels_follow(
    pattern, below, levels
):
    told: list[int] = []

    async def readdir(path, remaining_depth=1):
        told.append(remaining_depth)
        return await fake_readdir(path)

    resolve = make_resolve_glob(readdir)
    await resolve([glob_spec(pattern, "/notion")], below=below)
    assert told == levels


@pytest.mark.asyncio
async def test_several_words_expand_side_by_side():
    started: list[str] = []
    both = asyncio.Event()

    async def readdir(path, remaining_depth=1):
        started.append(path.virtual)
        if len(started) == 2:
            both.set()
        # Only a second word's listing lets the first one go on.
        await both.wait()
        return await fake_readdir(path)

    words = ["/notion/pages/*", "/notion/*", "/notion/pages/R*"]
    out = await resolve_glob_with(
        readdir,
        [glob_spec(word, "/notion") for word in words],
        concurrent_reads=lambda _: 2,
    )
    assert [p.virtual for p in out] == [
        "/notion/pages/Demo_page__uuid1",
        "/notion/pages/Roadmap__uuid2",
        "/notion/databases",
        "/notion/pages",
        "/notion/pages/Roadmap__uuid2",
    ]
    assert len(started) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("width", [1, 2, 3])
async def test_words_take_no_more_calls_at_once_than_the_mount(width):
    under_way, most = 0, 0

    async def readdir(path, remaining_depth=1):
        nonlocal under_way, most
        under_way += 1
        most = max(most, under_way)
        for _ in range(5):
            await asyncio.sleep(0)
        under_way -= 1
        return await fake_readdir(path)

    async def stat(path):
        await readdir(PathSpec.from_str_path("/notion/pages"))
        return FileStat(name=path.virtual, type=FileType.DIRECTORY)

    # A word that ends in a slash looks at each match too.
    for words in (
        ["/notion/pages/*/*.json"],
        ["/notion/pages/*/", "/notion/*/*"],
    ):
        most = 0
        await resolve_glob_with(
            readdir,
            [
                dataclasses.replace(
                    glob_spec(word.rstrip("/"), "/notion"), raw_path=word
                )
                for word in words * 3
            ],
            stat=stat,
            concurrent_reads=lambda _: width,
        )
        assert most == width
