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

from time import perf_counter

import pytest
from dulwich.objects import Commit

from mirage.commands.cli.builtin.git import format as git_format
from mirage.commands.cli.builtin.git.errors import (
    BadPrettyError,
    UnsupportedPrettyError,
)
from mirage.commands.cli.builtin.git.format import (
    abbrev_length,
    message_block,
    oneline,
    preset_block,
    reads_commit,
    subject,
)
from mirage.commands.cli.builtin.git.types import MEDIUM, LogFormat
from mirage.shell.bytes import encode_text

AUTHOR = b"Dev Person <dev@example.com>"


def _commit(
    message: bytes, timestamp: int = 1768561800, offset: int = 0
) -> Commit:
    """Build a commit object for rendering tests.

    Args:
        message (bytes): the commit message.
        timestamp (int): author time, epoch seconds.
        offset (int): author timezone, seconds east of UTC.
    """
    commit = Commit()
    commit.tree = b"4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    commit.author = commit.committer = AUTHOR
    commit.author_time = commit.commit_time = timestamp
    commit.author_timezone = commit.commit_timezone = offset
    commit.message = message
    return commit


def _seven(oid: bytes) -> str:
    return oid.decode()[:7]


def render(template: str) -> str:
    """What a template prints of a commit that no ref names.

    Args:
        template (str): the placeholder string.
    """
    return git_format.render_template(template, _commit(b"m"), _seven, None)


@pytest.mark.parametrize(
    "message",
    [
        b"first line\n\nbody here\n",
        b"\r\n\r\nfirst\r\nline\r\n\r\nbody here\r\n",
    ],
)
def test_subject_is_the_first_paragraph(message):
    assert subject(_commit(message)) == "first line"


@pytest.mark.parametrize(
    "message,title,body",
    [
        ("  title \t\n \t\nbody", "  title", "body"),
        ("\u00a0title\n\nbody", "\u00a0title", "body"),
        ("title\v\n\nbody", "title\v", "body"),
        ("title\n\v\nbody", "title \v body", ""),
        ("one\n\n \t", "one", ""),
        ("one\n \n \t", "one", ""),
        ("one\n\n\r", "one", ""),
    ],
)
def test_subject_whitespace_matches_git_2_51_2(message, title, body):
    commit = _commit(message.encode())
    assert subject(commit) == title
    assert git_format.render_template("%s|%b|%B", commit, _seven, None) == (
        f"{title}|{body}|{message}"
    )


@pytest.mark.parametrize(
    "newline,blank", [("\n", ""), ("\r\n", ""), ("\n", " \t")]
)
def test_short_preset_keeps_subject_paragraph_lines(newline, blank):
    message = f"one{newline}continued{newline}{blank}{newline}body"
    assert preset_block(_commit(message.encode()), "short", _seven)[2:] == [
        "    one",
        "    continued",
    ]


def test_oneline_is_id_then_subject():
    commit = _commit(b"second commit\n")
    assert oneline(commit, _seven) == f"{_seven(commit.id)} second commit"


@pytest.mark.parametrize(
    "message",
    [b"title\n\nbody\n", b"title\r\n\r\nbody\r\n", b"\n\ntitle\n\nbody"],
)
def test_blank_message_lines_render_as_four_spaces(message):
    # git indents every line by four, blank ones included, so an empty
    # line inside a message carries trailing whitespace on purpose.
    assert message_block(_commit(message)) == [
        "    title",
        "    ",
        "    body",
    ]


@pytest.mark.parametrize("ending", ["", "\n", "\n \t", "\n \n\t"])
def test_display_trims_blank_edge_lines_without_changing_raw_message(ending):
    message = f" \t\ntitle\n\nbody{ending}"
    commit = _commit(message.encode())
    assert message_block(commit) == ["    title", "    ", "    body"]
    assert git_format.render_template("%B", commit, _seven, None) == message


@pytest.mark.parametrize("prefix", [False, True])
def test_display_handles_long_whitespace_runs_in_linear_time(prefix):
    padding = " " * 128_000
    title = padding + "title" if prefix else "title"
    body = "body" if prefix else "body" + padding
    commit = _commit(f"{title}\n\n{body}".encode())
    started = perf_counter()
    block = message_block(commit)
    rendered_subject = subject(commit)
    elapsed = perf_counter() - started
    assert block == [f"    {title}", "    ", "    body"]
    assert rendered_subject == title
    assert elapsed < 2.0


def test_an_open_color_is_text_told_in_linear_time():
    template = "%C(" * 100_000
    started = perf_counter()
    assert render(template) == template
    assert reads_commit(LogFormat("format", template))
    assert render("%C(" + template + ")%C(red") == "%C(red"
    assert not reads_commit(LogFormat("format", f"{template})%gd"))
    assert perf_counter() - started < 2.0


def test_medium_has_gits_header_block():
    commit = _commit(b"first commit\n")
    assert preset_block(commit, "medium", _seven) == [
        "Author: Dev Person <dev@example.com>",
        "Date:   Fri Jan 16 11:10:00 2026 +0000",
        "",
        "    first commit",
    ]


def test_a_merge_lists_its_parents_above_the_author():
    # git prints `Merge: <short> <short>` for any commit with more than
    # one parent, in both log and show.
    commit = _commit(b"merge side\n")
    commit.parents = [b"a" * 40, b"b" * 40]
    assert preset_block(commit, "medium", _seven)[:2] == [
        f"Merge: {'a' * 7} {'b' * 7}",
        "Author: Dev Person <dev@example.com>",
    ]


def test_a_single_parent_commit_has_no_merge_line():
    commit = _commit(b"ordinary\n")
    commit.parents = [b"a" * 40]
    assert not any(
        line.startswith("Merge:")
        for line in preset_block(commit, "medium", _seven)
    )


# Measured against git 2.50.1 by building repositories of each size and
# reading the width off `git log --oneline`. The boundary is sharp, so
# both sides of it are pinned.
@pytest.mark.parametrize(
    "packed,width",
    [
        (0, 7),
        (3, 7),
        (10102, 7),
        (16383, 7),
        (16384, 8),
        (20102, 8),
        (65535, 8),
        (65536, 9),
        (70102, 9),
        (184401, 9),
    ],
)
def test_abbreviation_widens_with_the_object_count(packed, width):
    assert abbrev_length(packed) == width


def test_the_abbreviation_never_drops_below_gits_floor():
    # Two bits of object count would ask for one hex digit; git never
    # prints fewer than seven.
    assert abbrev_length(1) == 7


@pytest.mark.parametrize(
    "value,kind,template",
    [
        ("oneline", "oneline", None),
        ("medium", "medium", None),
        ("fuller", "fuller", None),
        ("format:%H", "format", "%H"),
        ("tformat:%H", "tformat", "%H"),
        ("%h %s", "tformat", "%h %s"),
        ("", "tformat", ""),
    ],
)
def test_parse_pretty_reads_gits_grammar(value, kind, template):
    fmt = git_format.parse_pretty(value)
    assert (fmt.kind, fmt.template) == (kind, template)


def test_parse_pretty_refuses_an_unknown_name_like_git():
    with pytest.raises(BadPrettyError, match="invalid --pretty format: bogus"):
        git_format.parse_pretty("bogus")


def test_parse_pretty_names_real_presets_it_lacks():
    with pytest.raises(UnsupportedPrettyError, match="unsupported"):
        git_format.parse_pretty("email")


def test_needs_decorations_scans_for_d_placeholders():
    assert git_format.needs_decorations(git_format.parse_pretty("%d"))
    assert git_format.needs_decorations(git_format.parse_pretty("a %D b"))
    assert not git_format.needs_decorations(git_format.parse_pretty("%h %s"))
    # %% consumes both characters, so %%d is a literal percent then text.
    assert not git_format.needs_decorations(git_format.parse_pretty("%%d"))
    assert not git_format.needs_decorations(MEDIUM)


def test_an_ident_without_an_email_is_all_name():
    commit = _commit(b"one\n")
    commit.author = b"nameless"
    assert git_format.render_template("%an|%ae", commit, _seven, None) == (
        "nameless|"
    )


def test_render_template_expands_the_placeholder_table():
    commit = _commit(b"subject line\n\nbody text\n")
    rendered = git_format.render_template(
        "%H|%h|%an|%ae|%at|%s|%b|%%|%x41|%n", commit, _seven, None
    )
    full = commit.id.decode()
    assert rendered == (
        f"{full}|{full[:7]}|Dev Person|dev@example.com|"
        f"1768561800|subject line|body text\n|%|A|\n"
    )


def test_render_template_keeps_unknown_placeholders_verbatim():
    commit = _commit(b"one\n")
    assert (
        git_format.render_template("%q %zz %x4", commit, _seven, None)
        == "%q %zz %x4"
    )


def test_render_template_folds_a_multiline_subject_paragraph():
    commit = _commit(b" \t\r\n\nline one\nline two\n\nbody\n")
    assert (
        git_format.render_template("%s|%f", commit, _seven, None)
        == "line one line two|line-one"
    )


def test_render_template_reads_decorations_from_the_table():
    commit = _commit(b"one\n")
    decor = {commit.id: ["HEAD -> main", "tag: v1"]}
    assert (
        git_format.render_template("%d", commit, _seven, decor)
        == " (HEAD -> main, tag: v1)"
    )
    assert (
        git_format.render_template("%D", commit, _seven, decor)
        == "HEAD -> main, tag: v1"
    )
    assert git_format.render_template("%d", commit, _seven, {}) == ""


def test_render_template_prints_the_mark_it_is_given():
    commit = _commit(b"one\n")
    render = git_format.render_template
    assert render("%m%s %%m", commit, _seven, None) == ">one %m"
    assert render("%m%s", commit, _seven, None, mark="<") == "<one"


def test_preset_blocks_shape_their_headers():
    commit = _commit(b"subject\n\nbody\n")
    short_lines = git_format.preset_block(commit, "short", _seven)
    assert short_lines[0] == "Author: Dev Person <dev@example.com>"
    assert short_lines[-1] == "    subject"
    full_lines = git_format.preset_block(commit, "full", _seven)
    assert full_lines[1] == "Commit: Dev Person <dev@example.com>"
    assert all(not line.startswith("Date:") for line in full_lines)
    fuller_lines = git_format.preset_block(commit, "fuller", _seven)
    assert fuller_lines[0].startswith("Author:     ")
    assert fuller_lines[1].startswith("AuthorDate: ")
    assert fuller_lines[2].startswith("Commit:     ")
    assert fuller_lines[3].startswith("CommitDate: ")


def test_render_template_names_raw_bytes_with_x():
    # %xHH is a byte, not a code point: %x80 must reach the wire as the
    # single byte 0x80, riding the shell's surrogate-escape convention.
    commit = _commit(b"subject\n")
    rendered = git_format.render_template("a%x80b%x00c", commit, _seven, None)
    assert rendered == "a\udc80b\x00c"
    assert encode_text(rendered) == b"a\x80b\x00c"
