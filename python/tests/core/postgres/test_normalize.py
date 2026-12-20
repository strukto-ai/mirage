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

from mirage.core.postgres.normalize import bounded_jsonl, row_line


# A row line spells each number as TypeScript's JSON.stringify does: whole
# below 1e21, an exponent with its sign past it, no exponent down to 1e-6.
def test_a_row_line_spells_numbers_as_typescript_does():
    row = {"a": 1e19, "b": 0.00001, "c": 3.4e38, "d": {"n": [1.5e-7, 2.0]}}
    assert row_line(row) == (
        b'{"a":10000000000000000000,"b":0.00001,"c":3.4e+38,'
        b'"d":{"n":[1.5e-7,2]}}\n'
    )


def test_the_byte_limit_stops_rendering_at_the_first_overflow():
    rows = iter([{"x": "é"}, {"x": "more"}])
    assert bounded_jsonl(rows, 10) is None
    assert next(rows) == {"x": "more"}
    assert bounded_jsonl([{"x": "é"}], 11) == '{"x":"é"}\n'.encode()
