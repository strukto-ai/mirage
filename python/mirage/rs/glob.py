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
import threading
from collections.abc import Iterator
from functools import lru_cache, partial
from typing import Literal, TypeAlias, TypedDict, cast

from mirage._rs import Stream
from mirage.io.yield_budget import YieldBudget


class _Operation(TypedDict):
    kind: Literal["matches", "shape", "parts"]


_Reply: TypeAlias = bool | list[int] | list[list[int]]
_Dialect: TypeAlias = Literal["shell", "python"]

_CHUNK = 4096
_CACHE_SIZE = 256
# The longest name one native call compares while the event loop waits.
_LONG = 1 << 16


def _encoded(text: str) -> bytes:
    return text.encode("utf-32-le", "surrogatepass")


def _pieces(text: str) -> Iterator[bytes]:
    for start in range(0, len(text), _CHUNK):
        yield _encoded(text[start : start + _CHUNK])


def _config(
    pattern: str,
    extglob: bool,
    period: bool,
    dialect: _Dialect,
    nocase: bool = False,
) -> bytes:
    return json.dumps(
        {
            "pattern": [ord(ch) for ch in pattern],
            "dialect": dialect,
            "nocase": nocase,
            "extglob": extglob,
            "period": period,
            "operation": {"kind": "matches"},
        }
    ).encode()


def _reply(stream: Stream) -> _Reply:
    out = bytearray(stream.finish())
    while stream.busy():
        out.extend(stream.drain())
    return cast(_Reply, json.loads(out))


def _text(result: _Reply) -> str:
    assert isinstance(result, list)
    assert all(
        isinstance(unit, int) and not isinstance(unit, bool) for unit in result
    )
    return "".join(chr(unit) for unit in result if isinstance(unit, int))


class Glob:
    """One compiled pattern over character values, including lone surrogates.

    Args:
        pattern (str): pattern with quoting sentinels intact.
        extglob (bool): recognize extended pattern groups.
        period (bool): require an explicit leading pathname dot.
        dialect (str): shell or Python fnmatchcase grammar.
        nocase (bool): match letters in either case.
    """

    def __init__(
        self,
        pattern: str,
        extglob: bool = False,
        period: bool = False,
        dialect: _Dialect = "shell",
        nocase: bool = False,
    ) -> None:
        self._stream: Stream | None = Stream(
            "glob", _config(pattern, extglob, period, dialect, nocase)
        )
        self._subject: str | None = None
        self._budget = YieldBudget()

    def close(self) -> None:
        self._stream = None
        self._subject = None

    def _prepare(self, name: str, operation: _Operation) -> Stream:
        stream = self._stream
        assert stream is not None
        reuse = self._subject == name
        stream.begin(
            json.dumps({**operation, "reuse_subject": reuse}).encode()
        )
        self._subject = name
        return stream

    def _run(self, name: str, operation: _Operation) -> _Reply:
        reuse = self._subject == name
        stream = self._prepare(name, operation)
        if not reuse:
            stream.feed(_encoded(name))
        return _reply(stream)

    async def _run_async(self, name: str, operation: _Operation) -> _Reply:
        reuse = self._subject == name
        stream = self._prepare(name, operation)
        try:
            budget = self._budget
            if not reuse:
                for part in _pieces(name):
                    await budget.run()
                    stream.feed(part)
            out = bytearray(stream.finish())
            while stream.busy():
                await budget.run()
                out.extend(stream.drain())
            return cast(_Reply, json.loads(out))
        finally:
            del stream

    async def matches_async(self, name: str) -> bool:
        result = await self._run_async(name, {"kind": "matches"})
        assert isinstance(result, bool)
        return result

    def shape(self) -> str:
        return _text(self._run("", {"kind": "shape"}))

    def parts(self) -> list[str]:
        result = self._run("", {"kind": "parts"})
        assert isinstance(result, list)
        return [_text(cast(_Reply, part)) for part in result]


class GlobMatcher:
    """One compiled pattern asked whether whole names match, one native
    call per name, or none where the grammar reads the pattern as plain
    text and the name is compared with it here: what a filter walking
    many names needs.

    Args:
        pattern (str): pattern with quoting sentinels intact.
        extglob (bool): recognize extended pattern groups.
        period (bool): require an explicit leading pathname dot.
        dialect (str): shell or Python fnmatchcase grammar.
    """

    def __init__(
        self,
        pattern: str,
        extglob: bool = False,
        period: bool = False,
        dialect: _Dialect = "shell",
        nocase: bool = False,
    ) -> None:
        # A cached matcher answers every thread, and its test runs with the
        # GIL released: one test goes through the stream at a time.
        self._lock = threading.Lock()
        self._long = partial(Glob, pattern, extglob, period, dialect, nocase)
        self._stream = Stream(
            "glob", _config(pattern, extglob, period, dialect, nocase)
        )
        self._stream.begin(b'{"kind":"literal"}')
        literal = _reply(self._stream)
        self._literal = None if literal is None else _text(literal)

    def matches(self, name: str) -> bool:
        if self._literal is not None:
            return name == self._literal
        data = _encoded(name)
        with self._lock:
            return self._stream.test(data)

    async def matches_async(self, name: str) -> bool:
        """``matches``, yielding while a long name is compared.

        Args:
            name (str): the name, or any text.
        """
        if self._literal is not None or len(name) <= _LONG:
            return self.matches(name)
        # A stream of its own: a line cancelled midway leaves it part read.
        return await self._long().matches_async(name)


@lru_cache(maxsize=_CACHE_SIZE)
def glob_matcher(
    pattern: str,
    extglob: bool = False,
    period: bool = False,
    dialect: _Dialect = "shell",
    nocase: bool = False,
) -> GlobMatcher:
    """A compiled ``GlobMatcher``, shared by every caller asking the same.

    Args:
        pattern (str): pattern with quoting sentinels intact.
        extglob (bool): recognize extended pattern groups.
        period (bool): require an explicit leading pathname dot.
        dialect (str): shell or Python fnmatchcase grammar.
    """
    return GlobMatcher(pattern, extglob, period, dialect, nocase)


class AnyTailMatcher:
    """Several patterns asked, one native call per name, whether any
    matches the name whole or the part after any slash in it.

    Args:
        patterns (tuple[str, ...]): the patterns.
    """

    def __init__(self, patterns: tuple[str, ...]) -> None:
        # Shared like a GlobMatcher, so one test at a time goes through.
        self._lock = threading.Lock()
        self._stream = Stream(
            "glob_tails",
            json.dumps(
                {"patterns": [[ord(ch) for ch in p] for p in patterns]}
            ).encode(),
        )

    def matches(self, name: str) -> bool:
        data = _encoded(name)
        with self._lock:
            return self._stream.test(data)


@lru_cache(maxsize=_CACHE_SIZE)
def any_tail_matcher(patterns: tuple[str, ...]) -> AnyTailMatcher:
    """A compiled AnyTailMatcher, shared by every caller asking the same.

    Args:
        patterns (tuple[str, ...]): the patterns.
    """
    return AnyTailMatcher(patterns)
