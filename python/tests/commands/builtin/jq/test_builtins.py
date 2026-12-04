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
from pathlib import Path

import pytest

from .conftest import jq_eval

CASES = json.loads(
    (
        Path(__file__).resolve().parents[5] / "integ/fixtures/commands/jq.json"
    ).read_text()
)


@pytest.mark.parametrize(
    "name,program,value,outputs", CASES, ids=[case[0] for case in CASES]
)
def test_jq_program(name, program, value, outputs):
    if outputs is None:
        with pytest.raises(ValueError):
            jq_eval(value, program)
        return
    actual = jq_eval(value, program)
    assert actual == outputs
    # Python also compares 0 and 1 equal to jq's booleans.
    for result, expected in zip(actual, outputs, strict=True):
        if isinstance(expected, bool):
            assert result is expected
