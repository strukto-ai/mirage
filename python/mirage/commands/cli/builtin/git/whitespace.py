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

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace

from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.constants import UNMERGED
from mirage.commands.cli.builtin.git.diff_output import Change, shown_path
from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.opcodes import line_opcodes
from mirage.commands.cli.builtin.git.patch import blob_data, byte_lines
from mirage.commands.cli.builtin.git.summary import BINARY_SNIFF
from mirage.shell.bytes import decode_text, encode_text

BLANK_END = re.compile(rb"[ \t\r]+\Z")
BLANK_LINE = re.compile(rb"[ \t\r\n]*\Z")
MARKER = re.compile(rb"(<{7}|={7}|>{7}|\|{7})([ \t\r]|$)")
RULES = {
    "blank-at-eol": ("at_eol",),
    "blank-at-eof": ("at_eof",),
    "trailing-space": ("at_eol", "at_eof"),
    "space-before-tab": ("before_tab",),
    "indent-with-non-tab": ("spaces",),
    "tab-in-indent": ("tabs",),
    "cr-at-eol": ("cr",),
}


@dataclass(frozen=True, slots=True)
class WhitespaceRules:
    """What ``core.whitespace`` has git call an error."""

    at_eol: bool
    at_eof: bool
    before_tab: bool
    spaces: bool
    tabs: bool
    cr: bool
    tab_width: int


DEFAULTS = WhitespaceRules(
    at_eol=True,
    at_eof=True,
    before_tab=True,
    spaces=False,
    tabs=False,
    cr=False,
    tab_width=8,
)


def parse_rules(value: bytes | None) -> WhitespaceRules:
    """The rules a ``core.whitespace`` value sets over git's defaults.

    Args:
        value (bytes | None): the config value; None when unset.

    Raises:
        GitError: both kinds of indent are to be refused.
    """
    rules = DEFAULTS
    for word in re.split(r"[,\s]+", decode_text(value or b"")):
        width = re.fullmatch(r"tabwidth=([1-9]\d?)", word)
        if width is not None:
            rules = replace(rules, tab_width=int(width[1]))
        for name in RULES.get(word.removeprefix("-"), ()):
            rules = replace(rules, **{name: not word.startswith("-")})
    if rules.spaces and rules.tabs:
        raise GitError(
            "cannot enforce both tab-in-indent and indent-with-non-tab"
        )
    return rules


def _faults(line: bytes, rules: WhitespaceRules) -> list[bytes]:
    body = line.removesuffix(b"\r") if rules.cr else line
    kept = BLANK_END.sub(b"", body) if rules.at_eol else body
    indent = kept[: len(kept) - len(kept.lstrip(b" \t"))]
    # A tab after a space is that fault alone.
    tabs = indent.replace(b" \t", b"") if rules.before_tab else indent
    found = (
        (kept != body, b"trailing whitespace"),
        (rules.before_tab and b" \t" in indent, b"space before tab in indent"),
        (
            rules.spaces
            and len(indent.rpartition(b"\t")[2]) >= rules.tab_width,
            b"indent with spaces",
        ),
        (rules.tabs and b"\t" in tabs, b"tab in indent"),
    )
    return [fault for wrong, fault in found if wrong]


def _blank_tail(lines: Sequence[bytes]) -> int:
    count = 0
    while count < len(lines) and BLANK_LINE.match(lines[-1 - count]):
        count += 1
    return count


def whitespace_errors(
    path: bytes,
    old: Sequence[bytes],
    new: Sequence[bytes],
    rules: WhitespaceRules,
) -> bytes:
    """What ``git diff --check`` prints of one file's added lines.

    Args:
        path (bytes): the file's path, printed as it is.
        old (Sequence[bytes]): the old side's lines, newlines kept.
        new (Sequence[bytes]): the new side's.
        rules (WhitespaceRules): what counts as an error.
    """
    out = []
    for tag, _, _, start, stop in line_opcodes(old, new):
        for at in range(start, stop) if tag != "equal" else ():
            line = new[at].removesuffix(b"\n")
            where = b"%s:%d: " % (path, at + 1)
            if MARKER.match(line):
                out.append(where + b"leftover conflict marker\n")
            faults = _faults(line, rules)
            if faults:
                out.append(b"%s%s.\n+%s\n" % (where, b", ".join(faults), line))
    blank = _blank_tail(new)
    if rules.at_eof and _blank_tail(old) < blank < len(new):
        at = len(new) - blank + 1
        out.append(b"%s:%d: new blank line at EOF.\n" % (path, at))
    return b"".join(out)


def check_changes(
    repo: BaseRepo,
    rows: Iterable[Change],
    rules: WhitespaceRules,
    relative: str = "",
) -> bytes:
    """What ``git diff --check`` prints of a comparison; empty when clean.

    A file now binary is passed over, as git does. The rules a
    ``.gitattributes`` sets for a path are not read.

    Args:
        repo (BaseRepo): repository to read blobs from.
        rows (Iterable[Change]): the comparison's changes.
        rules (WhitespaceRules): what counts as an error.
        relative (str): what ``--relative`` takes off the front of a name.
    """
    out = []
    for row in rows:
        if row.new is None or row.status == UNMERGED:
            continue
        old, new = blob_data(repo, row.old), blob_data(repo, row.new)
        named = row.path if row.names is None else row.names[1]
        if b"\0" not in new[:BINARY_SNIFF]:
            out.append(
                whitespace_errors(
                    encode_text(shown_path(named, relative)),
                    byte_lines(old),
                    byte_lines(new),
                    rules,
                )
            )
    return b"".join(out)
