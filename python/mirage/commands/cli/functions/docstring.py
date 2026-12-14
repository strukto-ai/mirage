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

PARAMETER_SECTIONS = frozenset(
    {
        "args",
        "arguments",
        "params",
        "parameters",
        "keyword args",
        "keyword arguments",
        "other args",
        "other arguments",
        "other params",
        "other parameters",
    }
)
HEADER = re.compile(r"([A-Za-z][A-Za-z -]*):")
ENTRY = re.compile(
    r"(\*{0,2}[^ \t:()]+)[ \t]*(?:\([^)]*\))?[ \t]*:[ \t]*([^\n]*)"
)


def cleaned(doc: str) -> str:
    """A docstring as ``inspect.cleandoc`` cleans it: tabs expanded, the
    first line's leading whitespace and the common indentation of the
    others removed, and blank lines at either end dropped.

    Args:
        doc (str): the docstring's value.
    """
    lines = doc.expandtabs().split("\n")
    margins = [
        len(line) - len(line.lstrip()) for line in lines[1:] if line.lstrip()
    ]
    lines[0] = lines[0].lstrip()
    if margins:
        margin = min(margins)
        lines[1:] = [line[margin:] for line in lines[1:]]
    while lines and not lines[-1]:
        lines.pop()
    while lines and not lines[0]:
        lines.pop(0)
    return "\n".join(lines)


def described(doc: str) -> tuple[str, dict[str, str]]:
    """A cleaned docstring's description and what it says of each
    parameter, in Google style.

    A section opens at a line such as ``Args:`` or ``Returns:``, a title
    and a colon alone, whose next line is indented under it, and runs
    while the lines stay indented under it. The description is the text
    above the first section. In an ``Args:``, ``Arguments:``,
    ``Parameters:`` or ``Params:`` section (``Keyword`` and ``Other``
    ones too), each line at the section's own indentation is
    ``name: text`` or ``name (type): text``, and a line indented deeper
    continues it, joined with a space.

    Args:
        doc (str): the cleaned docstring.
    """
    lines = doc.split("\n")
    first = len(lines)
    notes: dict[str, str] = {}
    at = 0
    while at < len(lines):
        header = HEADER.fullmatch(lines[at].strip())
        if header is None or not _opens_block(lines, at):
            at += 1
            continue
        first = min(first, at)
        indent = _indent(lines[at])
        stop = at + 1
        while stop < len(lines) and (
            not lines[stop].strip() or _indent(lines[stop]) > indent
        ):
            stop += 1
        if " ".join(header.group(1).lower().split()) in PARAMETER_SECTIONS:
            _entries(lines[at + 1 : stop], notes)
        at = stop
    return "\n".join(lines[:first]).strip(), notes


def _opens_block(lines: list[str], at: int) -> bool:
    following = next((line for line in lines[at + 1 :] if line.strip()), None)
    return following is not None and _indent(following) > _indent(lines[at])


def _entries(block: list[str], notes: dict[str, str]) -> None:
    lines = [line for line in block if line.strip()]
    if not lines:
        return
    base = _indent(lines[0])
    current = ""
    for line in lines:
        entry = (
            ENTRY.fullmatch(line.strip()) if _indent(line) <= base else None
        )
        if entry is not None:
            current = entry.group(1)
            notes[current] = entry.group(2).strip()
        elif current:
            notes[current] = f"{notes[current]} {line.strip()}".strip()


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip())
