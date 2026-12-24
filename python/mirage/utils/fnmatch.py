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

from mirage.rs.glob import Glob, glob_matcher

QUOTED_CHARS = {chr(0xFDD0 + i): ch for i, ch in enumerate("*?[@+!()|")}
EXTGLOB_RE = re.compile(r"[@?*+!]\(")
# The most steps one native call takes while the event loop waits. A match
# can take as many as the text's length times the pattern's, and reading the
# pattern as many as its own length squared.
_STEPS = 1 << 18


def pattern_shape(pattern: str) -> str:
    """Replace extended groups with wildcards for word classification.

    Args:
        pattern (str): shell word with quoting sentinels intact.
    """
    if not EXTGLOB_RE.search(pattern):
        return pattern
    glob = Glob(pattern, True)
    try:
        return glob.shape()
    finally:
        glob.close()


def pattern_parts(pattern: str) -> list[str]:
    """Split a pathname around slashes outside extended groups.

    Args:
        pattern (str): pathname with quoting sentinels intact.
    """
    if not EXTGLOB_RE.search(pattern):
        return pattern.split("/")
    glob = Glob(pattern, True)
    try:
        return glob.parts()
    finally:
        glob.close()


def fnmatch(
    name: str,
    pattern: str,
    *,
    extglob: bool = False,
    period: bool = False,
    nocase: bool = False,
) -> bool:
    """Match a case-sensitive shell pattern.

    Args:
        name (str): subject text.
        pattern (str): shell pattern with quoting sentinels intact.
        extglob (bool): recognize extended pattern groups.
        period (bool): require an explicit initial pathname dot.
    """
    return glob_matcher(pattern, extglob, period, nocase=nocase).matches(name)


async def fnmatch_async(
    name: str,
    pattern: str,
    *,
    extglob: bool = False,
    nocase: bool = False,
) -> bool:
    """``fnmatch`` for text and patterns of any length, yielding where a
    match could take long.

    Args:
        name (str): subject text.
        pattern (str): shell pattern with quoting sentinels intact.
        extglob (bool): recognize extended pattern groups.
        nocase (bool): match letters in either case.
    """
    size = len(pattern)
    if size * size <= _STEPS:
        matcher = glob_matcher(pattern, extglob, nocase=nocase)
        if matcher.literal is not None or size * len(name) <= _STEPS:
            return matcher.matches(name)
    # A stream of its own: a line cancelled midway leaves it part read.
    glob = Glob(pattern, extglob, nocase=nocase)
    try:
        return await glob.matches_async(name)
    finally:
        glob.close()


def fnmatchcase(name: str, pattern: str) -> bool:
    """Match Python's fnmatchcase dialect, including literal class carets.

    Args:
        name (str): subject text.
        pattern (str): Python fnmatchcase pattern.
    """
    return glob_matcher(pattern, dialect="python").matches(name)
