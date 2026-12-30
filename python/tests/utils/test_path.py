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

from mirage.utils.path import (
    ancestors,
    drop_trailing_segments,
    ends_at_dot,
    expand_tilde,
    glob_prefix_match,
    gnu_basename,
    gnu_dirname,
    norm,
    norm_dir,
    owner_prefix,
    parent,
    posix_normpath,
    resolve_path,
    resolve_symlinks,
    respell_one,
)


def test_norm_strips_and_adds_leading_slash():
    assert norm("a/b") == "/a/b"
    assert norm("/a/b/") == "/a/b"
    assert norm("///a///") == "/a"
    assert norm("") == "/"
    assert norm("/") == "/"


def test_norm_dir_yields_trailing_slash_form():
    assert norm_dir("a/b") == "/a/b/"
    assert norm_dir("/a/b/") == "/a/b/"
    assert norm_dir("///a///") == "/a/"
    assert norm_dir("") == "/"
    assert norm_dir("/") == "/"


def test_owner_prefix_takes_the_longest_boundary_match():
    prefixes = ["/", "/data/", "/data/inner/"]
    assert owner_prefix(prefixes, "/data/inner/x") == "/data/inner/"
    assert owner_prefix(prefixes, "/data/x") == "/data/"
    assert owner_prefix(prefixes, "/data") == "/data/"
    assert owner_prefix(prefixes, "/other") == "/"
    assert owner_prefix(prefixes, "/") == "/"


def test_owner_prefix_respects_path_boundaries():
    assert owner_prefix(["/data/"], "/database") is None
    assert owner_prefix(["/data"], "/data/x") == "/data"
    assert owner_prefix(["/data/"], "/data/") == "/data/"
    assert owner_prefix([], "/data") is None


def test_owner_prefix_keeps_the_input_spelling():
    assert owner_prefix(["/data"], "/data/x") == "/data"
    assert owner_prefix(["/data/"], "/data/x") == "/data/"
    assert owner_prefix(["data/"], "/data/x") == "data/"


def test_parent_of_normalized_key():
    assert parent("/a/b") == "/a"
    assert parent("/a") == "/"
    assert parent("/") == "/"
    assert parent("/a/b/c") == "/a/b"


def test_basename_simple():
    assert gnu_basename("/a/b/c.txt") == "c.txt"


def test_basename_no_slash():
    assert gnu_basename("c.txt") == "c.txt"


def test_basename_trailing_slash():
    assert gnu_basename("/a/b/") == "b"


def test_basename_multiple_trailing_slashes():
    assert gnu_basename("/a/b///") == "b"


def test_basename_root():
    assert gnu_basename("/") == "/"


def test_basename_empty():
    assert gnu_basename("") == ""


def test_basename_strip_suffix():
    assert gnu_basename("/a/b/c.txt", ".txt") == "c"


def test_basename_suffix_equal_to_base_not_stripped():
    assert gnu_basename("/a/.txt", ".txt") == ".txt"


def test_basename_suffix_not_matching():
    assert gnu_basename("/a/c.txt", ".md") == "c.txt"


def test_dirname_simple():
    assert gnu_dirname("/a/b/c.txt") == "/a/b"


def test_dirname_relative_nested():
    assert gnu_dirname("a/b") == "a"


def test_dirname_trailing_slash():
    assert gnu_dirname("/a/b/") == "/a"


def test_dirname_single_absolute():
    assert gnu_dirname("/a") == "/"


def test_dirname_single_relative():
    assert gnu_dirname("a") == "."


def test_dirname_root():
    assert gnu_dirname("/") == "/"


def test_dirname_empty():
    assert gnu_dirname("") == "."


def test_resolve_relative_against_cwd():
    assert resolve_path("file.txt", "/data/") == "/data/file.txt"


def test_resolve_parent_traversal():
    assert resolve_path("../file.txt", "/data/sub/") == "/data/file.txt"


def test_resolve_absolute_ignores_cwd():
    assert resolve_path("/abs/path", "/ignored") == "/abs/path"


def test_resolve_current_dir_segment():
    assert resolve_path("./x", "/a/b") == "/a/b/x"


def test_posix_normpath_folds_a_double_leading_slash():
    assert posix_normpath("//a/./b/../c") == "/a/c"


_HOMES = {"": "/home/u", "root": "/root"}


def test_expand_tilde_alone():
    assert expand_tilde("~", _HOMES) == "/home/u"


def test_expand_tilde_with_subpath():
    assert expand_tilde("~/file.txt", _HOMES) == "/home/u/file.txt"


def test_expand_tilde_root_home():
    assert expand_tilde("~/file.txt", {"": "/"}) == "/file.txt"


def test_expand_tilde_reads_a_user_the_homes_hold():
    assert expand_tilde("~root", _HOMES) == "/root"
    assert expand_tilde("~root/x", _HOMES) == "/root/x"


def test_expand_tilde_user_unchanged():
    assert expand_tilde("~other/x", _HOMES) == "~other/x"


def test_expand_tilde_non_leading_unchanged():
    assert expand_tilde("a~b", _HOMES) == "a~b"


def test_expand_tilde_plain_word_unchanged():
    assert expand_tilde("file.txt", _HOMES) == "file.txt"
    assert expand_tilde("~/x", None) == "~/x"


def test_resolve_symlinks_prefix_substitution():
    from mirage.utils.path import resolve_symlinks

    links = {"/a/link": "/a/real"}
    assert resolve_symlinks("/a/link/f.txt", links) == "/a/real/f.txt"
    assert resolve_symlinks("/a/link", links) == "/a/real"


def test_resolve_symlinks_relative_target_resolved_against_link_dir():
    from mirage.utils.path import resolve_symlinks

    links = {"/a/link": "real"}
    assert resolve_symlinks("/a/link", links) == "/a/real"


def test_resolve_symlinks_respects_path_boundary():
    from mirage.utils.path import resolve_symlinks

    links = {"/a/b": "/x"}
    assert resolve_symlinks("/a/bc", links) == "/a/bc"


def test_resolve_symlinks_no_links_is_identity():
    from mirage.utils.path import resolve_symlinks

    assert resolve_symlinks("/a/b", {}) == "/a/b"


@pytest.mark.parametrize(
    ("path", "resolved"),
    [
        ("/usr/local/bin/sed", "/usr/local/bin/sed"),
        ("/usr/bin/", "/usr/bin/"),
        ("/", "/"),
        ("//", "/"),
        ("/bin/sed", "/usr/bin/sed"),
        ("/a//b", "/a/b"),
        ("/a/./b", "/a/b"),
        ("/a/../bin/x", "/usr/bin/x"),
        ("a/b", "/a/b"),
    ],
)
def test_resolve_symlinks_hands_back_a_plain_unlinked_path(path, resolved):
    from mirage.utils.path import resolve_symlinks

    assert resolve_symlinks(path, {"/bin": "usr/bin"}) == resolved


def test_resolve_symlinks_cycle_raises():
    import pytest

    from mirage.utils.errors import CycleError
    from mirage.utils.path import resolve_symlinks

    links = {"/a": "/b", "/b": "/a"}
    with pytest.raises(CycleError):
        resolve_symlinks("/a", links)


def test_glob_prefix_match_basename_glob():
    assert glob_prefix_match("/a/x.log", "/a/*.log") is True
    assert glob_prefix_match("/a/x.txt", "/a/*.log") is False


def test_glob_prefix_match_star_does_not_cross_slash():
    assert glob_prefix_match("/a/d/x.log", "/a/*.log") is False


def test_glob_prefix_match_covers_descendants_of_matched_dir():
    assert glob_prefix_match("/a/dir/deep/x.txt", "/a/d*") is True
    assert glob_prefix_match("/a/other/x.txt", "/a/d*") is False


def test_glob_prefix_match_intermediate_segment_glob():
    assert glob_prefix_match("/a/one/b.txt", "/a/*/b.txt") is True
    assert glob_prefix_match("/a/one/c.txt", "/a/*/b.txt") is False


def test_ancestors_lists_proper_parents_outermost_first():
    assert ancestors("/a/b/c") == ["/a", "/a/b"]


def test_ancestors_of_a_root_child_is_empty():
    assert ancestors("/a") == []


def test_ancestors_of_root_is_empty():
    assert ancestors("/") == []


def test_ancestors_tolerates_a_trailing_slash():
    assert ancestors("/a/b/") == ["/a"]


@pytest.mark.parametrize(
    "path,count,expected",
    [
        ("a/b/c", 1, "a/b"),
        ("/x/y/z", 2, "/x"),
        ("f.txt/sub", 1, "f.txt"),
        ("/data/mkc/f.txt/sub", 1, "/data/mkc/f.txt"),
        ("a.txt", 0, "a.txt"),
    ],
)
def test_drop_trailing_segments(path, count, expected):
    assert drop_trailing_segments(path, count) == expected


def test_drop_trailing_segments_is_clamped():
    # An ancestor name must stay a path; returning "" would quote nothing.
    assert drop_trailing_segments("/a", 1) == "/a"
    assert drop_trailing_segments("a/b", 5) == "a/b"


@pytest.mark.parametrize(
    "path,original,raw,expected",
    [
        ("/data/sub/x", "/data", ".", "./sub/x"),
        ("/data/sub", "/data/sub", "sub", "sub"),
        ("/data/x:hit", "/data", ".", "./x:hit"),
        ("/other/x", "/data", ".", "/other/x"),
        ("/data/x", "/data", "/data", "/data/x"),
    ],
)
def test_respell_one_respells_the_typed_base(path, original, raw, expected):
    assert respell_one(path, original, raw) == expected


@pytest.mark.parametrize(
    "path,original,expected",
    [
        ("/data/sub/x", "/data", "sub/x"),
        ("/data/x:hit", "/data", "x:hit"),
        ("/ram/a.txt:hello", "/", "ram/a.txt:hello"),
        ("/data", "/data", "."),
    ],
)
def test_respell_one_empty_raw_is_the_bare_no_operand_spelling(
    path, original, expected
):
    # GNU grep -r with no path operand prints names relative to the cwd
    # with no ./ prefix; the synthetic operand carries raw_path "".
    assert respell_one(path, original, "") == expected


def test_respell_one_root_original_collapses_to_raw():
    # A traversal rooted at "/" respells the root line itself: bare
    # form and typed "." both print ".", never "./".
    assert respell_one("/", "/", ".") == "."
    assert respell_one("/", "/", "") == "."
    assert respell_one("/ram/a.txt", "/", ".") == "./ram/a.txt"


@pytest.mark.parametrize(
    "path, links, expected",
    [
        ("/data/s/al", {"/data/s/al": "../a.txt"}, "/data/a.txt"),
        (
            "/data/s/al",
            {"/data/s/al": "../next", "/data/next": "./a.txt"},
            "/data/a.txt",
        ),
        ("/data/al", {"/data/al": "/data/s/../a.txt"}, "/data/a.txt"),
        ("/data/al/x", {"/data/al": "s/.."}, "/data/x"),
        (
            "/data/al",
            {"/data/al": "dir/../a.txt", "/data/dir": "/other/deep"},
            "/other/a.txt",
        ),
        ("/data/al", {"/data/al": "../../../../a.txt"}, "/a.txt"),
    ],
)
def test_link_targets_walk_dots_and_links_in_order(path, links, expected):
    assert resolve_symlinks(path, links) == expected


@pytest.mark.parametrize(
    "path, expected",
    [
        ("/data/al/", "/other/dir/"),
        ("/data/al/../", "/other/"),
        ("/data/plain/", "/data/plain/"),
        ("/data/root/", "/"),
    ],
)
def test_resolve_symlinks_preserves_directory_suffix(path, expected):
    links = {"/data/al": "/other/dir", "/data/root": "/"}
    assert resolve_symlinks(path, links) == expected


@pytest.mark.parametrize(
    "spelling,expected",
    [
        ("a/.", True),
        ("a/..//", True),
        ("..", True),
        ("a/b/", False),
        ("/", False),
        ("", False),
        (".a/", False),
    ],
)
def test_ends_at_dot(spelling, expected):
    assert ends_at_dot(spelling) is expected


def test_ends_at_dot_reads_a_long_run_of_slashes():
    assert ends_at_dot("/" * 200_000 + "x") is False
