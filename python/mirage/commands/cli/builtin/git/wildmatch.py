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

from mirage.rs.glob import GlobMatcher, glob_matcher
from mirage.shell.bytes import byte_view
from mirage.utils.glob_walk import escape_glob

SLASH = "/"
STARS = re.compile(r"\*\*+")
SPECIAL = re.compile(r"[*?\[\\]")
CLASSES = frozenset(
    (
        "alnum",
        "alpha",
        "blank",
        "cntrl",
        "digit",
        "graph",
        "lower",
        "print",
        "punct",
        "space",
        "upper",
        "xdigit",
    )
)


def _bracket(pattern: str, at: int) -> tuple[str, int] | None:
    """The bracket expression open at ``at`` as the matcher reads one, and
    where the pattern goes on after it. None for one left open, or naming a
    class there is none of.

    A range whose ends are the wrong way round is its first character alone
    (git 2.50.1).

    Args:
        pattern (str): the pattern, in byte view.
        at (int): where its ``[`` is.
    """
    out = "["
    at += 1
    if pattern[at : at + 1] in ("!", "^"):
        out += "!"
        at += 1
    first, start = at, ""
    while at < len(pattern):
        member = pattern[at]
        if member == "]" and at > first:
            return out + "]", at + 1
        ranged = member == "-" and start != "" and pattern[at + 1 :] != ""
        if ranged and pattern[at + 1] != "]":
            at += 2 if pattern[at + 1] == "\\" else 1
            end = pattern[at : at + 1]
            if end > start:
                out += "-" + escape_glob(end)
            start = ""
            at += 1
            continue
        if pattern.startswith("[:", at):
            close = pattern.find("]", at + 2)
            if close < 0:
                return None
            if close > at + 2 and pattern[close - 1] == ":":
                name = pattern[at + 2 : close - 1]
                if name not in CLASSES:
                    return None
                out += f"[:{name}:]"
                start = ""
                at = close + 1
                continue
        if member == "\\":
            at += 1
            member = pattern[at : at + 1]
        out += escape_glob(member)
        start = member
        at += 1
    return None


def steps_of(pattern: str, exact: int = 0) -> list[str] | None:
    """A pattern as the matcher reads it, byte for byte and one folder at a
    time: cut at each slash no bracket expression holds. None for one git
    matches nothing by: a bracket expression it cannot read, or a backslash
    at the end.

    Args:
        pattern (str): the pattern.
        exact (int): how much of its start stands for itself.
    """
    steps = escape_glob(byte_view(pattern[:exact])).split(SLASH)
    typed = byte_view(pattern[exact:])
    at = 0
    while at < len(typed):
        char = typed[at]
        if char == "[":
            found = _bracket(typed, at)
            if found is None:
                return None
            steps[-1] += found[0]
            at = found[1]
            continue
        if char == "\\":
            at += 1
            if at == len(typed):
                return None
            char = escape_glob(typed[at])
        if char == SLASH:
            steps.append("")
        else:
            steps[-1] += char
        at += 1
    return steps


def literal_length(pattern: str, exact: int = 0) -> int:
    """How much of a pattern's start stands for itself.

    Args:
        pattern (str): the pattern.
        exact (int): how much of it does whatever it holds.
    """
    special = SPECIAL.search(pattern, exact)
    return len(pattern) if special is None else special.start()


class Wildmatch:
    """A pattern as git matches a whole path by it, read once and asked of
    many paths: a ``**`` that is a whole step goes through any number of
    folders, none among them unless it ends the pattern, and any other
    wildcard stays inside one step (git 2.50.1, on 1,500 generated
    patterns).

    git drops the literal start of both first, so ``**`` right after it
    stands at a start too.

    Args:
        pattern (str): the pattern.
        exact (int): how much of its start stands for itself.
    """

    def __init__(self, pattern: str, exact: int = 0) -> None:
        fixed = literal_length(pattern, exact)
        self._literal = fixed == len(pattern)
        self._start = pattern[:fixed]
        steps = steps_of(pattern[fixed:])
        # A `**` step has no matcher: it goes through folders.
        self._steps: list[GlobMatcher | None] | None = (
            None
            if steps is None
            else [
                None if STARS.fullmatch(step) else glob_matcher(step)
                for step in steps
            ]
        )

    def matches(self, path: str) -> bool:
        """Whether the pattern matches a path whole.

        Args:
            path (str): repository-relative path, surrogate-escaped.
        """
        if self._literal:
            return path == self._start
        if self._steps is None or not path.startswith(self._start):
            return False
        steps = byte_view(path[len(self._start) :]).split(SLASH)
        # The steps of the path each part of the pattern may start at.
        starts = {0}
        for index, matcher in enumerate(self._steps):
            if matcher is None:
                last = index == len(self._steps) - 1
                starts = set(range(min(starts) + last, len(steps) + 1))
            else:
                starts = {
                    at + 1
                    for at in starts
                    if at < len(steps) and matcher.matches(steps[at])
                }
            if not starts:
                return False
        return len(steps) in starts
