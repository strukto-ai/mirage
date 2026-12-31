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

import math

import pytest

from mirage.utils.json import strict_json


def test_strict_json_reads_what_json_holds():
    assert strict_json('{"a": [1, 2.5, null]}') == {"a": [1, 2.5, None]}
    assert strict_json("1e999") == math.inf


@pytest.mark.parametrize("text", ["NaN", "[Infinity]", "-Infinity", "{", ""])
def test_strict_json_refuses_what_json_does_not_have(text):
    with pytest.raises(ValueError):
        strict_json(text)


def test_a_number_past_a_double_is_refused_when_it_must_be_finite():
    assert strict_json("[1.5, 2]", finite=True) == [1.5, 2]
    with pytest.raises(ValueError, match="1e999 is not a finite number"):
        strict_json("[1e999]", finite=True)
