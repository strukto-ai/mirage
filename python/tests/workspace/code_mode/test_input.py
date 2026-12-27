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

import pytest

from mirage.workspace.code_mode.input import CodeSource, parse_source


@pytest.mark.parametrize(
    "source, message",
    [
        ("// @exec: {\nexit()", "invalid @exec JSON"),
        ("// @exec: []\nexit()", "expected @exec options"),
        ('// @exec: {"unknown": 2}\nexit()', "expected @exec options"),
        ("// @exec: {}", "expected JavaScript after @exec"),
        ("// @exec: {}\n  \n", "expected JavaScript after @exec"),
    ],
)
def test_rejects_invalid_directives_before_execution(source, message):
    with pytest.raises(ValueError, match=message):
        parse_source(
            source, raw_js=True, yield_time_ms=None, max_output_tokens=None
        )


def test_directive_output_budget_keeps_the_callers_wait():
    parsed = parse_source(
        '// @exec: {"max_output_tokens": 0}\ntext(1)',
        raw_js=True,
        yield_time_ms=50,
        max_output_tokens=None,
    )
    assert parsed == CodeSource("text(1)", 50, 0)


def test_directive_cannot_override_a_zero_output_budget():
    with pytest.raises(ValueError, match="duplicate max_output_tokens"):
        parse_source(
            '// @exec: {"max_output_tokens": 10}\ntext(1)',
            raw_js=True,
            yield_time_ms=None,
            max_output_tokens=0,
        )
