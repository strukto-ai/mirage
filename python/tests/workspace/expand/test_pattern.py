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

from mirage.shell.helpers import get_case_items
from mirage.shell.parse import parse
from mirage.utils.fnmatch import fnmatch
from mirage.utils.glob_walk import escape_glob
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.expand.pattern import expand_pattern
from mirage.workspace.session import SessionState
from mirage.workspace.session.session import vars_from_env


async def _fail_exec(*args: object, **kwargs: object) -> None:
    raise AssertionError("pattern expansion must not run commands here")


def _expand(snippet: str, env: dict[str, str] | None = None) -> str:
    root = parse(f"case x in {snippet}) :;; esac")
    patterns = get_case_items(root.children[0])[0][0]
    assert len(patterns) == 1
    session = SessionState(session_id="t", vars=vars_from_env(env or {}))
    return asyncio.run(
        expand_pattern(patterns[0], EvaluationContext(session), _fail_exec)
    )


def test_escaped_text_matches_itself_and_nothing_else():
    assert fnmatch("a*b", escape_glob("a*b"))
    assert not fnmatch("aXb", escape_glob("a*b"))
    assert fnmatch("[^a]", escape_glob("[^a]"))
    assert not fnmatch("b", escape_glob("[^a]"))


def test_unquoted_pattern_backslash_escapes():
    assert _expand(r"a\*b") == escape_glob("a*b")
    assert _expand(r"\?") == escape_glob("?")


def test_single_quoted_pattern_is_literal():
    assert _expand("'*'") == escape_glob("*")


def test_double_quoted_pattern_is_literal():
    assert _expand('"*"') == escape_glob("*")


def test_unquoted_word_keeps_globs_live():
    assert _expand("*") == "*"


def test_quoted_expansion_is_literal():
    assert _expand('"$x"', env={"x": "*"}) == escape_glob("*")


def test_unquoted_expansion_stays_a_live_pattern():
    assert _expand("$x", env={"x": "*"}) == "*"


def test_ansi_c_pattern_decodes_then_escapes():
    assert _expand(r"$'a\t*'") == "a\t" + escape_glob("*")


def test_translated_string_pattern_is_literal():
    assert _expand('$"a?"') == escape_glob("a?")


def test_concatenation_mixes_literal_and_live_segments():
    assert _expand("'a'*") == "a*"
    assert _expand("'*'\"?\"") == escape_glob("*?")


def test_tilde_expands_in_an_unquoted_pattern():
    assert _expand("~/x", env={"HOME": "/home/u"}) == "/home/u/x"


def test_a_pattern_of_many_pieces_expands_whole():
    assert _expand("x\\a" * 70000 + '""') == "xa" * 70000


def test_escaped_tilde_stays_literal():
    assert _expand(r"\~", env={"HOME": "/home/u"}) == "~"


def test_a_backslash_in_the_value_of_an_expansion_quotes():
    assert _expand("$x", env={"x": r"\*x*"}) == escape_glob("*") + "x*"
    assert _expand("$x", env={"x": r"[a\-c]"}) == f"[a{escape_glob('-')}c]"
    assert _expand("$x", env={"x": "a\\"}) == "a\\"
    assert _expand('"$x"', env={"x": r"\*"}) == escape_glob(r"\*")
