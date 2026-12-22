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

from decimal import Decimal
from uuid import UUID

from mirage.core.postgres.normalize import bounded_jsonl, row_line


# A row line spells each number as TypeScript's JSON.stringify does: whole
# below 1e21, an exponent with its sign past it, no exponent down to 1e-6.
def test_a_row_line_spells_numbers_as_typescript_does():
    row = {"a": 1e19, "b": 0.00001, "c": 3.4e38, "d": {"n": [1.5e-7, 2.0]}}
    assert row_line(row) == (
        b'{"a":10000000000000000000,"b":0.00001,"c":3.4e+38,'
        b'"d":{"n":[1.5e-7,2]}}\n'
    )


# asyncpg hands numeric and uuid cells over as objects, an array of them as
# a list for each dimension.
def test_a_row_line_writes_a_cell_json_has_no_type_for_as_its_text():
    row = {
        "id": UUID(int=10),
        "price": Decimal("1.50"),
        "grid": [[[Decimal("2.0")], []], [[None], [0.5]]],
    }
    assert row_line(row) == (
        b'{"id":"00000000-0000-0000-0000-00000000000a","price":"1.50",'
        b'"grid":[[["2.0"],[]],[[null],[0.5]]]}\n'
    )


def test_the_byte_limit_stops_rendering_at_the_first_overflow():
    rows = iter([{"x": "é"}, {"x": "more"}])
    assert bounded_jsonl(rows, 10) is None
    assert next(rows) == {"x": "more"}
    assert bounded_jsonl([{"x": "é"}], 11) == '{"x":"é"}\n'.encode()
