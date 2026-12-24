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
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from datetime import date, timedelta
from typing import Any, Protocol, TypeVar

from mirage.context import dotglob_active, extglob_active, session_visibility
from mirage.errors.constants import WALK_ERRORS
from mirage.errors.types import GlobLimitError
from mirage.rs.glob import Glob
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.fnmatch import (
    EXTGLOB_RE,
    QUOTED_CHARS,
    fnmatch,
    pattern_parts,
)
from mirage.utils.hidden import path_visible
from mirage.utils.key_prefix import rekey
from mirage.view.types import (
    FollowOperands,
    LinkTargetStat,
    SessionAccess,
)

logger = logging.getLogger(__name__)

GLOB_CHARS = ("*", "?", "[")


def has_glob_span(pattern: str) -> bool:
    """Whether a glob names a date range a windowed lister can move to.

    The kit's ``pattern_kinds`` table holds one of these per kind: a glob
    it answers True for reaches the lister and bypasses the index, and
    any other glob is filtered out of the ordinary cached listing.

    Args:
        pattern (str): the glob as typed.
    """
    return glob_span(pattern) is not None


def has_glob_prefix(pattern: str) -> bool:
    """Whether a glob starts with literal text a query can narrow on.

    The ``pattern_kinds`` twin of ``has_glob_span`` for a backend whose
    window is a row cap rather than a date range: the literal prefix
    becomes a prefix match in the query, so the cap covers the region
    the line named instead of the head of the table.

    Args:
        pattern (str): the glob as typed.
    """
    return bool(glob_prefix(pattern))


def glob_prefix(pattern: str | None) -> str:
    """The literal text a glob starts with, before its first metacharacter.

    A quoted glob character travels under a private mark and stands for
    that character literally, so the marks are restored here: `'*'ab*`
    asks for names starting with a real star.

    Args:
        pattern (str | None): the glob as typed, or None.

    Returns:
        str: the literal prefix, empty when the glob opens with a
        metacharacter or carries none at all.
    """
    if not pattern:
        return ""
    meta_index = -1
    for ch in GLOB_CHARS:
        idx = pattern.find(ch)
        if idx != -1 and (meta_index == -1 or idx < meta_index):
            meta_index = idx
    opener = EXTGLOB_RE.search(pattern) if extglob_active() else None
    if opener is not None and (
        meta_index == -1 or opener.start() < meta_index
    ):
        meta_index = opener.start()
    if meta_index == -1:
        return ""
    return unmark_globs(pattern[:meta_index])


def glob_stem_prefix(pattern: str | None, suffixes: Sequence[str]) -> str:
    """The literal prefix a glob puts on the stem of a leaf name.

    A leaf is a stem plus one of the renderer's suffixes, so a literal
    that has run into a suffix says nothing about the stem and the part
    that ran in is dropped: `12*.md` narrows to `12`, and `doc-1.m*`
    narrows to `doc-1` rather than asking for stems that start
    `doc-1.m`. Only a tail that spells the head of a suffix is dropped,
    which is what keeps a stem that contains a dot: `acct.2026*` narrows
    to `acct.2026`, where cutting at the first dot would narrow to
    `acct` and let the rows nobody asked for eat the window.

    Args:
        pattern (str | None): the glob as typed, or None.
        suffixes (Sequence[str]): the suffixes a leaf name can carry.

    Returns:
        str: the literal stem prefix, empty when there is none.
    """
    literal = glob_prefix(pattern)
    reached = 0
    for suffix in suffixes:
        for size in range(1, len(suffix) + 1):
            if literal.endswith(suffix[:size]):
                reached = max(reached, size)
    return literal[: len(literal) - reached]


def glob_span(pattern: str | None) -> tuple[date, date] | None:
    """The half-open range of dates a date-prefixed glob asks for.

    The literal prefix before the first metacharacter is read as a year,
    a month or a day, so ``2026-*`` spans a year and ``2026-01-05*`` one
    day. This is what lets a windowed listing honour a glob instead of
    filtering its own window: the backend moves the window to the span
    the line named.

    Args:
        pattern (str | None): the glob as typed, or None.

    Returns:
        tuple[date, date] | None: (start, end) with end exclusive, or
        None when the glob does not start with a date prefix.
    """
    return literal_span(glob_prefix(pattern))


def literal_span(literal: str) -> tuple[date, date] | None:
    """The half-open range of dates a literal year, month or day names.

    The reading ``glob_span`` applies to a glob's literal prefix, for a
    caller that cuts the prefix first; separators trailing the literal
    are ignored.

    Args:
        literal (str): the literal text, e.g. ``2026-01``.

    Returns:
        tuple[date, date] | None: (start, end) with end exclusive, or
        None when the literal is not a date prefix.
    """
    if not literal:
        return None
    parts = literal.rstrip("_-").split("-")
    try:
        if len(parts) == 1 and len(parts[0]) == 4:
            year = int(parts[0])
            return date(year, 1, 1), date(year + 1, 1, 1)
        if len(parts) == 2 and len(parts[0]) == 4 and len(parts[1]) == 2:
            year, month = int(parts[0]), int(parts[1])
            start = date(year, month, 1)
            if month == 12:
                return start, date(year + 1, 1, 1)
            return start, date(year, month + 1, 1)
        if (
            len(parts) == 3
            and len(parts[0]) == 4
            and len(parts[1]) == 2
            and len(parts[2]) == 2
        ):
            start = date(int(parts[0]), int(parts[1]), int(parts[2]))
            return start, start + timedelta(days=1)
    except ValueError:
        return None
    return None


# A quoted glob character keeps travelling as a character, under a
# private mark, because bash tracks quoting per character and not per
# word: `'*'?.txt` still globs, on the `?` alone, and matches only a
# name starting with a literal star. A mark is one character wide, so
# every length relation between a spec's virtual, directory,
# vfs_path and raw_path keeps holding, and no mark is a glob
# character, so `has_glob` already answers "does this word still glob".
# The marks are Unicode noncharacters, permanently unassigned and never
# valid interchange text -- the same impossible input `brace.py` assumes
# away when it delimits its inert atoms with NUL.
_GLOB_MARKS = {ch: mark for mark, ch in QUOTED_CHARS.items()}
_GLOB_CHAR_OF = {mark: ch for ch, mark in _GLOB_MARKS.items()}
_GLOB_CLASSES = {
    mark: f"[{ch}]" for mark, ch in _GLOB_CHAR_OF.items() if ch in GLOB_CHARS
}


def has_glob(
    segment: str,
    access: SessionAccess | None = None,
) -> bool:
    """Whether a path segment contains shell glob characters.

    Args:
        segment (str): one path component.
    """
    return any(ch in segment for ch in GLOB_CHARS) or (
        extglob_active(access) and EXTGLOB_RE.search(segment) is not None
    )


def _respell(text: str, spellings: dict[str, str]) -> str:
    """Write each character ``spellings`` names the way it says.

    One native pass for each of them the text holds, not a per-character
    loop: every expanded word is marked and unmarked, so a Python-level
    rebuild made the cost quadratic in a loop that grows one word
    (``while true; do export X=$X.; done``). ``str.translate`` is such a
    loop past the first character it changes, a lookup that fails for each
    of the rest, which held the event loop on a value of a few megabytes.

    Args:
        text (str): the text.
        spellings (dict[str, str]): what to write for each character, none
            of it a character named after it.
    """
    for ch, spelled in spellings.items():
        if ch in text:
            text = text.replace(ch, spelled)
    return text


def mark_globs(text: str) -> str:
    """Quote every glob character, the way enclosing quotes would.

    Args:
        text (str): text whose glob characters are literal.
    """
    return _respell(text, _GLOB_MARKS)


def unmark_globs(text: str) -> str:
    """The literal spelling: every quoted glob character as itself.

    Args:
        text (str): text that may carry glob marks.
    """
    return _respell(text, _GLOB_CHAR_OF)


def mark_escaped_globs(text: str) -> str:
    """Mark the glob characters a backslash quotes in raw word text.

    Read the way bash reads an unquoted word: ``\\*`` is a quoted star
    and ``\\\\*`` is a literal backslash followed by a live star. The
    backslash is left in place for the quote-removal pass that follows,
    which drops it and leaves the mark behind.

    Args:
        text (str): a word's raw source text, escapes intact.
    """
    if "\\" not in text:
        return text
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            out.append(ch)
            out.append(_GLOB_MARKS.get(text[i + 1], text[i + 1]))
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def glob_pattern(segment: str) -> str:
    """A marked segment as the pattern fnmatch has to see.

    fnmatch has no escape character, so a quoted glob character is
    handed over as its own one-character class, exactly what
    :func:`escape_glob` builds for text that is literal throughout.
    Extended operators retain their marks until matching. Turning a
    quoted ``@`` into ``[@]`` inside ``[a"@"]`` would create a nested
    bracket expression; unquoting it could instead create a group.

    Args:
        segment (str): one path component, marks intact.
    """
    return _respell(segment, _GLOB_CLASSES)


def _unmark_spec(spec: PathSpec) -> PathSpec:
    """Drop the marks from a spec, leaving the literal path it names.

    Args:
        spec (PathSpec): a spec built from a marked word.
    """
    return dataclasses.replace(
        spec,
        virtual=unmark_globs(spec.virtual),
        directory=unmark_globs(spec.directory),
        vfs_path=unmark_globs(spec.vfs_path),
        raw_path=unmark_globs(spec.raw_path),
        pattern=None if spec.pattern is None else unmark_globs(spec.pattern),
    )


def _has_glob_marks(text: str) -> bool:
    """Whether text still carries a glob character quoting made literal.

    Args:
        text (str): any expanded text.
    """
    return any(mark in text for mark in _GLOB_CHAR_OF)


def literal_word(item: "str | PathSpec") -> "str | PathSpec":
    """The word after quote removal, once glob resolution is over.

    The marks come off here, and a word still carrying a pattern is
    frozen as its literal: that pattern outlived its marks (an unmatched
    glob, ``set -f``, a backend that could not resolve it), and reading
    the unmarked text as a pattern again would let a quoted
    metacharacter match -- ``rm '/data/*'?.txt`` would be back to
    reaching every name the live ``?`` alone would. A word that carried
    no marks is returned untouched.

    Args:
        item (str | PathSpec): one resolved word.
    """
    if isinstance(item, str):
        return unmark_globs(item)
    if not (
        _has_glob_marks(item.virtual) or _has_glob_marks(item.pattern or "")
    ):
        return item
    spec = _unmark_spec(item)
    if spec.pattern is None:
        return spec
    return dataclasses.replace(spec, pattern=None, resolved=True)


def escape_glob(text: str) -> str:
    """Encode text so the glob matcher reads every character literally.

    fnmatch has no escape character, so each special is wrapped in its
    own one-character class: ``*`` becomes ``[*]``. A ``]`` needs no
    treatment: outside a class it is already literal, and no class can
    open because every ``[`` gets wrapped. Extended operators retain the
    quote marks described by :func:`glob_pattern`.

    Args:
        text (str): literal text destined for a glob pattern.
    """
    return glob_pattern(mark_globs(text))


def is_word_shaped(p: PathSpec) -> bool:
    """Whether a pattern spec is a typed word (not a directory listing).

    A classify-shaped word puts the pattern inside ``virtual``
    (``/data/s*/x.txt`` with directory ``/data/s*/``); a dir-shaped spec
    (``PathSpec.dir``) sets ``virtual`` to the directory itself.

    Args:
        p (PathSpec): unresolved pattern spec.
    """
    return p.virtual.rstrip("/") != p.directory.rstrip("/")


def glob_parts(
    pattern: str,
    access: SessionAccess | None = None,
) -> list[str]:
    """Path components under the active shell's pattern grammar.

    Args:
        pattern (str): pathname with quote marks still intact.
    """
    return (
        pattern_parts(pattern)
        if extglob_active(access)
        else pattern.split("/")
    )


def spell_match(
    raw: str,
    virtual: str,
    walked: int,
    access: SessionAccess | None = None,
) -> str:
    """Spell a match the way bash expansion would.

    Bash rewrites only the glob segments of the typed word; everything
    before the first glob segment keeps its typed spelling, so
    ``../s*/x.txt`` expands to ``../sub/x.txt``. The walked tail has the
    same segment count in the typed word and in the match's virtual
    path, so the spelling is the typed head plus the match's last
    ``walked`` segments.

    Args:
        raw (str): the pattern word as typed (``PathSpec.raw_path``).
        virtual (str): one match's absolute virtual path.
        walked (int): segment count from the first glob segment on.
    """
    head = glob_parts(raw.rstrip("/"), access)[:-walked]
    tail = virtual.rstrip("/").split("/")[-walked:]
    return "/".join([*(unmark_globs(part) for part in head), *tail])


def glob_name_matches(
    name: str,
    pattern: str,
    access: SessionAccess | None = None,
) -> bool:
    """Whether one directory entry answers a pathname-expansion segment.

    `fnmatch` plus bash's leading-dot rule: a name that starts with `.`
    is matched only by a pattern that starts with `.` (so `*`, `?h` and
    `[.]h` all pass over `.h`), unless the session has `shopt -s
    dotglob`. This is pathname expansion's rule alone; `find -name` and
    `case` patterns match through `fnmatch` directly, and GNU agrees
    that `find -name '*'` sees dotfiles.

    Args:
        name (str): the entry's own name, no directory part.
        pattern (str): the segment, marks already resolved.
    """
    return fnmatch(
        name,
        pattern,
        extglob=extglob_active(access),
        period=not dotglob_active(access),
    )


_Parent = TypeVar("_Parent")
_Result = TypeVar("_Result")


async def glob_level(
    level: Sequence[_Parent],
    step: Callable[[_Parent], Awaitable[_Result]],
    concurrent_reads: Callable[[_Parent], int] | None,
) -> AsyncIterator[_Result]:
    """Keep at most one window of listings and consume it in parent order."""
    width = (
        max(1, min(map(concurrent_reads, level)))
        if concurrent_reads and level
        else 1
    )
    for start in range(0, len(level), width):
        batch = level[start : start + width]
        if len(batch) == 1:
            yield await step(batch[0])
        else:
            # A later parent can fail faster than the first failing one.
            results = await asyncio.gather(
                *(step(parent) for parent in batch), return_exceptions=True
            )
            for result in results:
                if isinstance(result, BaseException):
                    raise result
                yield result


async def _stats_together(
    stat_many: Callable[[list[PathSpec]], Awaitable[dict[str, FileStat]]],
    paths: list[PathSpec],
) -> dict[str, FileStat]:
    """The stats ``stat_many`` answers for ``paths``, by virtual path; none
    when it cannot ask, so each path is stat'ed on its own.

    Args:
        stat_many (Callable): the stats of several files asked together.
        paths (list[PathSpec]): the files.
    """
    try:
        return await stat_many(paths)
    except (FileNotFoundError, NotADirectoryError, PermissionError) as exc:
        logger.debug("glob: stats together failed: %s", exc)
        return {}


async def expand_pattern(
    readdir: Callable[..., Any],
    path: PathSpec,
    access: SessionAccess | None = None,
    stat: Callable[..., Any] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    stat_many: Callable[[list[PathSpec]], Awaitable[dict[str, FileStat]]]
    | None = None,
) -> list[PathSpec]:
    """Expand a glob PathSpec segment-by-segment via readdir.

    Mirrors bash globbing: every path component containing a glob
    character is matched against the entries of its (already expanded)
    parent directory, so a mid-path pattern (``pages/Demo_*/page.md``)
    never reaches the backend as a literal ``*`` path segment. An
    intermediate match that cannot be listed (a file, or a vanished
    entry) is skipped, matching bash's directories-only descent for
    non-final components. Fixed names in a row are one path: a last one is
    checked whole, and one a pattern follows is only listed.

    Args:
        readdir (Callable): readdir ``readdir(path)`` returning absolute
            virtual paths.
        path (PathSpec): unresolved spec whose ``vfs_path`` still
            contains the pattern.
        access (SessionAccess | None): the session's shell options.
        stat (Callable | None): stat ``stat(path)``, which checks the
            fixed names a pattern ends in with one call instead of listing
            their folders.
        concurrent_reads (Callable | None): how many folders of a mount
            are listed at once.
        stat_many (Callable | None): the stats of several files asked
            together; a fixed last name is checked under every folder of
            its level in one such call, and a file it leaves out by its
            own stat.
    """
    prefix = path.virtual[: len(path.virtual.rstrip("/")) - len(path.vfs_path)]
    segments = glob_parts(path.vfs_path, access) if path.vfs_path else []
    # Two spec shapes reach resolvers: a full pattern path (classify), where
    # the pattern is already the last segment, and a directory-shaped spec
    # (PathSpec.dir), where the pattern applies to the directory's entries.
    if path.pattern and (not segments or segments[-1] != path.pattern):
        segments = [*segments, path.pattern]
    first = next(
        (i for i, seg in enumerate(segments) if has_glob(seg, access)),
        len(segments) - 1,
    )
    # The head above the first glob segment is a real directory, so a
    # glob character quoted inside it is part of the name to list.
    base = unmark_globs(
        (prefix + "/".join(segments[:first])).rstrip("/") or "/"
    )
    level = [base]
    names: list[str] = []
    for depth, seg in enumerate(segments[first:], start=first):
        next_level: list[str] = []
        pattern = has_glob(seg, access)
        literal = unmark_globs(seg)
        fixed = (
            stat is not None and not pattern and literal not in ("", ".", "..")
        )
        if fixed:
            names.append(literal)
            if depth < len(segments) - 1:
                continue
            literal = "/".join(names)
        elif names:
            level = [
                parent.rstrip("/") + "/" + "/".join(names) for parent in level
            ]
            names = []
        known: dict[str, FileStat] = {}
        if fixed and stat_many is not None and len(level) > 1:
            # A fixed last name names files: their stats are asked together.
            known = await _stats_together(
                stat_many,
                [
                    PathSpec.from_str_path(
                        child, rekey(path.virtual, path.vfs_path, child)
                    )
                    for child in (
                        parent.rstrip("/") + "/" + literal for parent in level
                    )
                ],
            )
        # Made after the stats are asked, so a batch that fails leaves no
        # matcher to close.
        matcher = Glob(
            glob_pattern(seg),
            extglob_active(access),
            not dotglob_active(access),
        )

        async def children(parent: str) -> list[str]:
            try:
                if fixed and stat is not None:
                    child = parent.rstrip("/") + "/" + literal
                    if child in known:
                        return [child]
                    spec = PathSpec.from_str_path(
                        child, rekey(path.virtual, path.vfs_path, child)
                    )
                    try:
                        row = await stat(spec)
                    except PermissionError:
                        # Listing can be allowed even when stat is denied.
                        logger.debug(
                            "glob: stat denied for %s, listing parent", child
                        )
                        parent = child.rpartition("/")[0] or "/"
                    else:
                        return [child] if isinstance(row, FileStat) else []
                entries: list[str] = await readdir(
                    PathSpec(
                        virtual=parent,
                        directory=parent,
                        vfs_path=rekey(path.virtual, path.vfs_path, parent),
                        pattern=seg if pattern else None,
                    )
                )
                return entries
            except (
                FileNotFoundError,
                NotADirectoryError,
                PermissionError,
            ) as exc:
                logger.debug("glob: %s yields nothing: %s", parent, exc)
                return []

        try:
            async for entries in glob_level(level, children, concurrent_reads):
                # A cold listing marks a folder with a trailing slash (box,
                # gdrive, dropbox); the marker is not part of the name.
                for e in entries:
                    entry = e.rstrip("/")
                    if await matcher.matches_async(entry.rsplit("/", 1)[-1]):
                        next_level.append(entry)
        finally:
            matcher.close()
        # bash sorts a pathname expansion.
        level = sorted(set(next_level))
        if not level:
            return []
    matches = [
        PathSpec.from_str_path(e, rekey(path.virtual, path.vfs_path, e))
        for e in level
    ]
    # A typed word (raw differs from virtual) spells its matches; the
    # dir-shaped specs internal expansions build (PathSpec.dir) have no
    # typed form and keep the resolved virtual.
    if path.raw_path == path.virtual:
        return matches
    walked = len(segments) - first
    raw = path.raw_path
    return [
        dataclasses.replace(
            m, raw_path=spell_match(raw, m.virtual, walked, access)
        )
        for m in matches
    ]


class ResolveGlobFn(Protocol):
    """A glob resolver, bound to the readdir and stat it walks with:
    ``resolve(paths)``, the expansion of each operand in order.

    Named rather than left as `Callable[..., Any]`, because that erasure
    is what let the VFS base declare a wider parameter than any
    implementation accepts.
    """

    def __call__(
        self, paths: Sequence[PathSpec], /
    ) -> Awaitable[list[PathSpec]]: ...


def make_resolve_glob(
    readdir: Callable[..., Any],
    limit: int = -1,
    stat: Callable[..., Any] | None = None,
    target_stat: LinkTargetStat | None = None,
    access: SessionAccess | None = None,
    follow: FollowOperands | None = None,
    resolved: Callable[[list[PathSpec]], None] | None = None,
    exact_stat: Callable[..., Any] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    stat_many: Callable[[list[PathSpec]], Awaitable[dict[str, FileStat]]]
    | None = None,
) -> ResolveGlobFn:
    """Build a glob resolver, ``resolve(paths)``, over a readdir.

    Args:
        readdir (Callable): readdir ``readdir(path)``.
        limit (int): the most matches one pattern may have (the mount's
            ``walk_limit``); -1 for no cap.
        stat (Callable | None): stat ``stat(path)``, which is what lets a
            trailing slash keep directories only.
        target_stat (LinkTargetStat | None): the namespace's stat of what
            a link points at, resolved through the workspace, so a
            trailing slash can follow a link the way bash does.
        access (SessionAccess | None): the session's hides and shell
            options, else the current session's.
        follow (FollowOperands | None): the line's operand resolution,
            given to a typed word's matches.
        resolved (Callable[[list[PathSpec]], None] | None): told what
            each resolution answers, in order: the operands a command's
            reads are warmed ahead of.
        stat_many (Callable | None): the stats of several files asked
            together, for a fixed last name.
    """

    async def resolve_glob(paths: Sequence[PathSpec], /) -> list[PathSpec]:
        found = await resolve_glob_with(
            readdir,
            paths,
            limit,
            stat,
            target_stat,
            access,
            follow,
            exact_stat,
            concurrent_reads,
            stat_many,
        )
        if resolved is not None:
            resolved(found)
        return found

    return resolve_glob


async def _follow_matches(
    follow: FollowOperands, matched: list[PathSpec]
) -> list[PathSpec]:
    """The line's operand resolution over a word's matches.

    A followed name keeps its spelling but takes the target's key, which
    the walk leaves for the mount to stamp.

    Args:
        follow (FollowOperands): the line's operand resolution.
        matched (list[PathSpec]): the word's matches.
    """
    words: list[str | PathSpec] = [*matched]
    followed = await follow(words)
    return [
        f
        if f.virtual == m.virtual
        else dataclasses.replace(
            f, vfs_path=rekey(m.virtual, m.vfs_path, f.virtual)
        )
        for m, f in zip(matched, followed)
        if isinstance(f, PathSpec)
    ]


async def _is_directory(
    stat: Callable[..., Any] | None,
    match: PathSpec,
    target_stat: LinkTargetStat | None,
) -> bool:
    """Whether a match is a directory, the way a trailing slash asks.

    One stat per match, served from the index the readdir just filled. A
    link's own row is followed through ``target_stat``, which stats what
    the link reaches, so a link to a directory is kept and a link to a
    file or to nothing is dropped, bash's own rule for ``*/``. Without a
    stat function every match is kept, since nothing can tell them
    apart.

    Args:
        stat (Callable | None): stat ``stat(path)``.
        match (PathSpec): one match.
        target_stat (LinkTargetStat | None): the namespace's stat of
            what a link points at, None when it dangles.
    """
    if stat is None:
        return True
    try:
        row = await stat(match)
    except WALK_ERRORS:
        return False
    if (
        isinstance(row, FileStat)
        and row.type == FileType.SYMLINK
        and target_stat is not None
    ):
        target = await target_stat(match.virtual.rstrip("/"))
        return target is not None and target.type == FileType.DIRECTORY
    return isinstance(row, FileStat) and row.type == FileType.DIRECTORY


async def resolve_glob_with(
    readdir: Callable[..., Any],
    paths: Sequence[PathSpec],
    limit: int = -1,
    stat: Callable[..., Any] | None = None,
    target_stat: LinkTargetStat | None = None,
    access: SessionAccess | None = None,
    follow: FollowOperands | None = None,
    exact_stat: Callable[..., Any] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    stat_many: Callable[[list[PathSpec]], Awaitable[dict[str, FileStat]]]
    | None = None,
) -> list[PathSpec]:
    """Shared resolve_glob loop over a backend's readdir.

    Resolved specs pass through, pattern specs expand segment-by-segment
    via :func:`expand_pattern` (mid-path aware, spelled as typed), an
    unmatched glob word stays the literal (bash with nullglob off: the
    command then errors on it like GNU), and a pattern matching more than
    ``limit`` paths is refused (``GlobLimitError``), not cut short; -1 for
    no limit. Per-backend glob modules bind their own readdir.

    The spec shape is how a caller chooses between the two answers, and
    the choice matters because the literal is not distinguishable from a
    match by looking at it: a file may be named exactly like the word
    that globbed for it. A word-shaped spec asks for bash's own answer,
    literal included. A directory-shaped spec (``PathSpec.dir``) asks for
    matches alone, so an empty list means nothing matched -- what a
    caller merging these matches with another source needs, since only it
    can tell whether the union is empty.

    Args:
        readdir (Callable): readdir ``readdir(path)`` returning absolute
            virtual paths.
        paths (Sequence[PathSpec]): specs to resolve.
        limit (int): the most matches one pattern may have; past it the
            glob is refused (``GlobLimitError``), not cut short. -1 for no
            cap.
        stat (Callable | None): stat ``stat(path)``;
            without it a trailing slash cannot drop the files it matched.
        target_stat (LinkTargetStat | None): the namespace's stat of what
            a link points at; without it a trailing slash drops every
            link.
        follow (FollowOperands | None): the line's operand resolution. A
            typed word's matches are the words bash would have put on the
            line, so a link one names resolves as the name typed would;
            an internal expansion's matches are left as listed.
        stat_many (Callable | None): the stats of several files asked
            together, for a fixed last name.
    """
    result: list[PathSpec] = []
    vis = session_visibility(access)
    for p in paths:
        if p.resolved:
            result.append(p)
        elif p.pattern:
            # A trailing slash asks for directories only, and every match
            # keeps one (`*/` -> `sub/`), the same rule the shell tier
            # applies in workspace/expand/globs.py. The slash is not part
            # of the spelling to rebuild, so it comes off the word here
            # and goes back on each match; the literal answer to a
            # zero-match glob is still the word as typed (#1065).
            dirs_only = p.raw_path.endswith("/") and p.raw_path != p.virtual
            word = (
                dataclasses.replace(p, raw_path=p.raw_path.rstrip("/"))
                if dirs_only
                else p
            )
            # The hidden filter sits here, in the one loop every backend's
            # resolve_glob runs through, because per-backend glob modules
            # bind raw readdirs that never pass the command guards.
            # It runs before the empty-match test so an all-hidden match set
            # reads as no matches and falls back to the literal word,
            # exactly what bash prints when nothing matched.
            matched = [
                m
                for m in await expand_pattern(
                    readdir,
                    word,
                    access,
                    exact_stat,
                    concurrent_reads,
                    stat_many,
                )
                if path_visible(vis, m.virtual)
            ]
            if dirs_only:
                kept: list[PathSpec] = []
                for m in matched:
                    if await _is_directory(stat, m, target_stat):
                        kept.append(
                            dataclasses.replace(m, raw_path=m.raw_path + "/")
                        )
                matched = kept
            if not matched and is_word_shaped(p):
                # bash with nullglob off: an unmatched glob word stays
                # the literal; the command then errors on it like GNU
                # (cat '*.nope' -> No such file or directory, exit 1).
                # The literal is the word after quote removal, so the
                # marks come off here. Dir-shaped specs (PathSpec.dir)
                # keep the empty result, which is what a caller that has
                # to merge these matches with another source asks for.
                result.append(
                    _unmark_spec(
                        dataclasses.replace(p, pattern=None, resolved=True)
                    )
                )
                continue
            if 0 <= limit < len(matched):
                raise GlobLimitError(unmark_globs(p.raw_path), limit)
            if follow is not None and is_word_shaped(p):
                matched = await _follow_matches(follow, matched)
            result.extend(matched)
        else:
            result.append(p)
    return result
