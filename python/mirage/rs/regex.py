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

import json
import struct
import threading
from bisect import bisect_right
from collections.abc import Mapping, Sequence
from functools import lru_cache
from itertools import accumulate
from typing import Literal, TypeAlias

from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import RegexError, SearchLimit, StreamRefusal
from mirage.rs.stream import OpenStream, open_stream
from mirage.shell.bytes import byte_view, encode_text, from_byte_view
from mirage.types import JsonValue

Span: TypeAlias = tuple[int, int]
Groups: TypeAlias = list[Span | None]
PosixDialect: TypeAlias = Literal["sed", "posix", "emacs"]
LineSyntax: TypeAlias = Literal["basic", "extended", "fixed", "perl"]

_UNSET = 0xFFFFFFFF
_SPECIAL = frozenset("\\.[]()*+?{}|^$")
_CACHE_SIZE = 256


def _latin1(data: bytes) -> str:
    return data.decode("latin-1")


def _byte_length(ch: str) -> int:
    return len(encode_text(ch))


def posix_escape(text: str) -> str:
    """``text`` as a POSIX extended expression that matches only itself.

    Args:
        text (str): the literal.
    """
    return "".join("\\" + ch if ch in _SPECIAL else ch for ch in text)


class _Subject:
    """A byte view as the bytes mirage-rs searches, and the way back from
    a byte offset to an index of the view.

    Args:
        text (str): one element per byte, or per character under ``utf8``.
        utf8 (bool): the view is text under a UTF-8 locale.
    """

    def __init__(self, text: str, utf8: bool) -> None:
        self.data = from_byte_view(text, utf8)
        self._ends: list[int] | None = (
            None
            if len(self.data) == len(text)
            else list(accumulate(_byte_length(ch) for ch in text))
        )

    def offset(self, index: int) -> int:
        if self._ends is None or index == 0:
            return index
        return self._ends[index - 1]

    def index(self, offset: int) -> int:
        if self._ends is None:
            return offset
        return bisect_right(self._ends, offset)


def _words(data: bytes) -> tuple[int, ...]:
    return struct.unpack(f"<{len(data) // 4}I", data)


def _spans(line: str, size: int, data: bytes) -> list[Span]:
    pairs = struct.iter_unpack("<II", data)
    if size == len(line):
        return list(pairs)
    # Extents arrive in order. Skip whole blocks between matches and
    # keep only the current position, even for a single very long line.
    pos = offset = 0

    def index(target: int) -> int:
        nonlocal pos, offset
        while target - offset >= 128 and pos + 128 <= len(line):
            width = len(encode_text(line[pos : pos + 128]))
            if offset + width > target:
                break
            pos += 128
            offset += width
        while offset < target:
            width = _byte_length(line[pos])
            if offset + width > target:
                break
            offset += width
            pos += 1
        return pos

    return [(index(start), index(stop)) for start, stop in pairs]


def _open(config: Mapping[str, JsonValue]) -> OpenStream:
    try:
        return open_stream("regex", config)
    except StreamRefusal as exc:
        raise RegexError(exc.message) from exc


class _StreamPool:
    """The regex streams one compiled expression searches with.

    A search out of steps stays in its stream, busy, until the caller's
    drains finish it, so each search takes a stream of its own: an idle
    one, or a new one while every stream is in a search (another task's,
    or a git worker thread's). A stream a canceled search left busy still
    holds its subject, so it is dropped rather than given back. The lock
    guards only the idle list.

    Args:
        config (Mapping[str, JsonValue]): the regex stream's config.

    Raises:
        RegexError: the expression is refused.
    """

    def __init__(self, config: Mapping[str, JsonValue]) -> None:
        self._config = config
        self._lock = threading.Lock()
        self._idle = [_open(config)]
        self.metadata = json.loads(self._idle[0].metadata())

    def _take(self) -> OpenStream:
        with self._lock:
            if self._idle:
                return self._idle.pop()
        return _open(self._config)

    def _give(self, stream: OpenStream) -> None:
        if stream.busy():
            return
        with self._lock:
            self._idle.append(stream)

    async def ask(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> bytes:
        """The answer to ``request`` about ``data``, yielding to the loop
        between the drains of a long search.

        Args:
            request (Mapping[str, JsonValue]): the begin request.
            data (bytes): the subject.

        Raises:
            StreamRefusal: the search was refused, with what it found.
        """
        stream = self._take()
        try:
            stream.begin(request)
            parts = [stream.feed(data), stream.finish()]
            budget = YieldBudget()
            while stream.busy():
                await budget.run()
                parts.append(stream.drain())
            return b"".join(parts)
        finally:
            self._give(stream)

    def ask_blocking(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> bytes:
        """``ask`` for code already off the event loop, git's walks in
        their worker threads: the drains run back to back.

        Args:
            request (Mapping[str, JsonValue]): the begin request.
            data (bytes): the subject.

        Raises:
            StreamRefusal: the search was refused, with what it found.
        """
        stream = self._take()
        try:
            stream.begin(request)
            parts = [stream.feed(data), stream.finish()]
            while stream.busy():
                parts.append(stream.drain())
            return b"".join(parts)
        finally:
            self._give(stream)


class PosixRegex:
    """One POSIX expression, searched against whole subjects.

    A match is the leftmost one and the longest there; its groups lie
    where the first way of matching that text puts them, trying a
    repetition's longer counts and an alternation's earlier branches
    first. Offsets count elements of the byte view the subject arrives
    as. A search yields to the loop between the bounded calls of a long
    one; the ``_blocking`` forms are for git's walks, which run in
    worker threads.

    Args:
        pattern (str): the expression as a byte view.
        extended (bool): an extended expression rather than a basic one.
        dialect (PosixDialect): ``sed`` reads it as GNU sed does,
            ``posix`` as regcomp does for expr, nl, bash and git, and
            ``emacs`` in the syntax find's ``-regex`` defaults to.
        ignore_case (bool): letters match in either case.
        utf8 (bool): the views are text under a UTF-8 locale.
        multiline (bool): sed's ``M``: ``^`` and ``$`` match at each
            line's edges, and neither ``.`` nor a negated bracket
            expression matches a newline.

    Raises:
        RegexError: the expression is refused, worded as regerror words
            it.
    """

    def __init__(
        self,
        pattern: str,
        extended: bool = False,
        dialect: PosixDialect = "posix",
        ignore_case: bool = False,
        utf8: bool = False,
        multiline: bool = False,
    ) -> None:
        self.utf8 = utf8
        self._streams = _StreamPool(
            {
                "mode": "posix",
                "pattern": _latin1(from_byte_view(pattern, utf8)),
                "extended": extended,
                "dialect": dialect,
                "ignore_case": ignore_case,
                "utf8": utf8,
                "multiline": multiline,
            }
        )
        meta = self._streams.metadata
        self.groups: int = meta["groups"]
        needles = meta["needles"]
        # Texts one of which every match holds, when any are known.
        self.needles: tuple[bytes, ...] | None = (
            None
            if needles is None
            else tuple(needle.encode("ascii") for needle in needles)
        )

    def _groups(self, subject: _Subject, words: Sequence[int]) -> Groups:
        out: Groups = []
        for at in range(0, len(words), 2):
            start, end = words[at], words[at + 1]
            out.append(
                None
                if start == _UNSET
                else (subject.index(start), subject.index(end))
            )
        return out

    async def search(self, text: str, at: int = 0) -> Groups | None:
        """The leftmost-longest match at or after ``at``, and its groups.

        Args:
            text (str): the subject as a byte view.
            at (int): where the search starts; anchors still see the
                whole subject.
        """
        subject = _Subject(text, self.utf8)
        request: dict[str, JsonValue] = {
            "op": "search",
            "at": subject.offset(at),
        }
        words = _words(await self._streams.ask(request, subject.data))
        return self._groups(subject, words) if words else None

    def search_blocking(self, text: str) -> Groups | None:
        """``search`` from the start, for a git worker thread.

        Args:
            text (str): the subject as a byte view.
        """
        subject = _Subject(text, self.utf8)
        request: dict[str, JsonValue] = {"op": "search", "at": 0}
        words = _words(self._streams.ask_blocking(request, subject.data))
        return self._groups(subject, words) if words else None

    def contains_blocking(self, text: str) -> int:
        """How many times git's pickaxe counts the expression in ``text``:
        each match stays in its line, each search resumes where the last
        one ended (a character further after an empty one), and ``^``
        never holds where it resumes. The pickaxe runs in git's worker
        threads.

        Args:
            text (str): the subject as a byte view.
        """
        data = from_byte_view(text, self.utf8)
        return _words(self._streams.ask_blocking({"op": "contains"}, data))[0]

    async def matches(self, text: str) -> bool:
        """Whether the expression matches anywhere in ``text``, as sed's
        addresses ask: with no groups to place, a ``$`` reads a newline
        the match goes on to consume even in a pattern with groups.

        Args:
            text (str): the subject as a byte view.
        """
        data = from_byte_view(text, self.utf8)
        return _words(await self._streams.ask({"op": "test"}, data))[0] == 1


@lru_cache(maxsize=_CACHE_SIZE)
def posix_regex(
    pattern: str,
    extended: bool = False,
    dialect: PosixDialect = "posix",
    ignore_case: bool = False,
    utf8: bool = False,
    multiline: bool = False,
) -> PosixRegex:
    """A compiled ``PosixRegex``, shared by every caller asking the same.

    Args:
        pattern (str): the expression as a byte view.
        extended (bool): an extended expression.
        dialect (PosixDialect): whose reading.
        ignore_case (bool): letters match in either case.
        utf8 (bool): the views are text under a UTF-8 locale.
        multiline (bool): sed's ``M``.
    """
    return PosixRegex(pattern, extended, dialect, ignore_case, utf8, multiline)


class LineRegex:
    """grep's pattern list, matched against one line at a time: a line
    matches when any pattern does, and ``extents`` reads matches as -o
    prints them, the leftmost and longest across the list.

    Args:
        patterns (Sequence[str]): the patterns as byte views.
        syntax (LineSyntax): ``basic``, ``extended``, ``fixed`` or
            ``perl`` (one PCRE2 pattern, or under ``git`` any number).
        ignore_case (bool): -i.
        utf8 (bool): the lines are text under a UTF-8 locale.
        word (bool): -w.
        line (bool): -x, which outranks -w.
        git (bool): Git's POSIX syntax and its rules: for -o an empty match
            ends the line and each search sees only what is left of it, and
            for -w a pattern's own match is a word or passed over.
        origins (Sequence[str]): where grep says each pattern is from, as
            its refusal names them.

    Raises:
        RegexError: a pattern GNU grep refuses, in its wording.
    """

    def __init__(
        self,
        patterns: Sequence[str],
        syntax: LineSyntax,
        ignore_case: bool = False,
        utf8: bool = False,
        word: bool = False,
        line: bool = False,
        *,
        git: bool = False,
        origins: Sequence[str] = (),
    ) -> None:
        self.utf8 = utf8
        self.ignore_case = ignore_case
        self._streams = _StreamPool(
            {
                "mode": "lines",
                "patterns": [
                    _latin1(from_byte_view(part, utf8)) for part in patterns
                ],
                "syntax": syntax,
                "ignore_case": ignore_case,
                "utf8": utf8,
                "word": word,
                "line": line,
                "git": git,
                "origins": [byte_view(origin) for origin in origins],
            }
        )
        meta = self._streams.metadata
        self.warnings: tuple[str, ...] = tuple(meta["warnings"])
        needles = meta["needles"]
        self.needles: tuple[bytes, ...] | None = (
            None
            if needles is None
            else tuple(needle.encode("ascii") for needle in needles)
        )

    async def matches(self, line: str) -> bool:
        """Whether the line, without its terminator, matches.

        Args:
            line (str): the line as a byte view.

        Raises:
            SearchLimit: a -P search gave up at PCRE2's match limit.
        """
        data = from_byte_view(line, self.utf8)
        try:
            return await self._streams.ask({"op": "test"}, data) == b"\x01"
        except StreamRefusal as exc:
            raise SearchLimit(exc.message, []) from exc

    def matches_blocking(self, line: str) -> bool:
        """Match a line in a git walk already running off the event loop.

        Args:
            line (str): the line as a byte view, without its terminator.

        Raises:
            SearchLimit: a -P search gave up at PCRE2's match limit.
        """
        data = from_byte_view(line, self.utf8)
        try:
            return self._streams.ask_blocking({"op": "test"}, data) == b"\x01"
        except StreamRefusal as exc:
            raise SearchLimit(exc.message, []) from exc

    async def first(self, line: str) -> Span | None:
        """The leftmost match in the line, found without the rest of it.

        Args:
            line (str): the line as a byte view.

        Raises:
            SearchLimit: a -P search gave up at PCRE2's match limit.
        """
        subject = from_byte_view(line, self.utf8)
        try:
            found = await self._streams.ask({"op": "search"}, subject)
        except StreamRefusal as exc:
            raise SearchLimit(exc.message, []) from exc
        return next(iter(_spans(line, len(subject), found)), None)

    async def extents(self, line: str) -> list[Span]:
        """Each match grep -o prints from the line.

        Args:
            line (str): the line as a byte view.

        Raises:
            SearchLimit: a -P search gave up at PCRE2's match limit, after
                the matches it carries.
        """
        subject = from_byte_view(line, self.utf8)
        try:
            found = await self._streams.ask({"op": "extents"}, subject)
            return _spans(line, len(subject), found)
        except StreamRefusal as exc:
            raise SearchLimit(
                exc.message, _spans(line, len(subject), exc.output)
            ) from exc
