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
from unittest.mock import AsyncMock

import pytest

from mirage.io import IOResult
from mirage.shell.helpers import get_parts
from mirage.shell.parse import parse
from mirage.utils.glob_walk import escape_glob, unmark_globs
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.expand.parts import expand_words
from mirage.workspace.session import SessionState
from mirage.workspace.session.session import vars_from_env


def _words(cmd: str, env=None, stdout: bytes = b""):
    parts = get_parts(parse(cmd).named_children[0])
    session = SessionState(
        session_id="t", cwd="/", vars=vars_from_env(env or {})
    )
    execute_fn = AsyncMock(return_value=IOResult(stdout=stdout))
    return asyncio.run(
        expand_words(parts, EvaluationContext(session), execute_fn)
    )


def _read(cmd: str, **kw) -> tuple[str, str]:
    """One word's literal spelling and the pattern a matcher would see."""
    word = _words(cmd, **kw)[1]
    return unmark_globs(word), word


# A live metacharacter stays bare, one that quoting made literal arrives
# under its mark.
@pytest.mark.parametrize(
    "cmd,literal,pattern",
    [
        ("c /data/*.txt", "/data/*.txt", "/data/*.txt"),
        (
            "c '/data/*.txt'",
            "/data/*.txt",
            "/data/" + escape_glob("*") + ".txt",
        ),
        (
            'c "/data/*.txt"',
            "/data/*.txt",
            "/data/" + escape_glob("*") + ".txt",
        ),
        (
            "c /data/\\*.txt",
            "/data/*.txt",
            "/data/" + escape_glob("*") + ".txt",
        ),
        (
            "c '/data/?.txt'",
            "/data/?.txt",
            "/data/" + escape_glob("?") + ".txt",
        ),
        (
            "c '/data/[a].txt'",
            "/data/[a].txt",
            "/data/" + escape_glob("[") + "a].txt",
        ),
        (
            "c $'/data/*.txt'",
            "/data/*.txt",
            "/data/" + escape_glob("*") + ".txt",
        ),
        ("c /data/a.txt", "/data/a.txt", "/data/a.txt"),
    ],
)
def test_quoting_decides_each_metacharacter(cmd, literal, pattern):
    assert _read(cmd) == (literal, pattern)


# The heart of it: quoting is per character, so one word can carry both
# a live metacharacter and a quoted one (GNU bash 5.2.37, pinned).
@pytest.mark.parametrize(
    "cmd,literal,pattern",
    [
        ('c "/data/"*.txt', "/data/*.txt", "/data/*.txt"),
        (
            "c '/data/*'.txt",
            "/data/*.txt",
            "/data/" + escape_glob("*") + ".txt",
        ),
        (
            "c '/data/'x\\*.txt",
            "/data/x*.txt",
            "/data/x" + escape_glob("*") + ".txt",
        ),
        (
            'c "/data/*"?.txt',
            "/data/*?.txt",
            "/data/" + escape_glob("*") + "?.txt",
        ),
        (
            "c '/data/*'?.txt",
            "/data/*?.txt",
            "/data/" + escape_glob("*") + "?.txt",
        ),
        (
            "c '/data/*'*.txt",
            "/data/**.txt",
            "/data/" + escape_glob("*") + "*.txt",
        ),
        (
            "c /data/*'?'.txt",
            "/data/*?.txt",
            "/data/*" + escape_glob("?") + ".txt",
        ),
    ],
)
def test_a_word_mixes_live_and_quoted_metacharacters(cmd, literal, pattern):
    assert _read(cmd) == (literal, pattern)


def test_unquoted_expansion_value_is_live():
    assert _read("c $p", env={"p": "/data/*.txt"}) == (
        "/data/*.txt",
        "/data/*.txt",
    )


def test_quoted_expansion_value_is_literal():
    assert _read('c "$p"', env={"p": "/data/*.txt"}) == (
        "/data/*.txt",
        "/data/" + escape_glob("*") + ".txt",
    )


def test_quoted_expansion_beside_a_live_metacharacter():
    # bash: `"$p"?.txt` with p='*' globs on the `?` alone.
    assert _read('c "$p"?.txt', env={"p": "*"}) == (
        "*?.txt",
        escape_glob("*") + "?.txt",
    )


def test_command_substitution_words_are_live():
    words = _words("c $(inner)", stdout=b"*.txt plain")
    assert words[1:] == ["*.txt", "plain"]


def test_brace_quoted_alternative_stays_literal():
    words = _words("c {'*',x}")
    assert [(unmark_globs(w), w) for w in words[1:]] == [
        ("*", escape_glob("*")),
        ("x", "x"),
    ]


def test_brace_literal_template_glob_is_live():
    words = _words("c {a,b}*")
    assert words[1:] == ["a*", "b*"]


def test_brace_escaped_template_glob_is_literal():
    words = _words("c {a,b}.\\*")
    assert [(unmark_globs(w), w) for w in words[1:]] == [
        ("a.*", "a." + escape_glob("*")),
        ("b.*", "b." + escape_glob("*")),
    ]


def test_brace_unquoted_expansion_atom_is_live():
    words = _words("c {$p,x}", env={"p": "*.txt"})
    assert words[1:] == ["*.txt", "x"]


def test_a_substitution_splits_into_300000_words():
    lines = "\n".join(str(i) for i in range(1, 300_001)) + "\n"
    out = _words("c $(seq 1 300000)", stdout=lines.encode())
    assert len(out) == 300_001
    assert out[-1] == "300000"
