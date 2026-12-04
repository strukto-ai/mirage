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

from mirage.commands.cli.builtin.hubspot import HUBSPOT
from mirage.commands.cli.builtin.hubspot.render import shown, table_text
from mirage.commands.spec.flag_view import FlagView

ROWS = [{"id": "1", "properties": {"name": "Ana", "x": None}}, {"id": "20"}]


def view(**flags):
    return FlagView(flags, HUBSPOT.spec.subcommands[0].subcommands[0])


def test_a_table_has_a_column_per_field():
    assert table_text(ROWS) == "id  name\n--  ----\n1   Ana\n20"


def test_a_cell_spells_a_line_break_out():
    note = {"id": "1", "properties": {"body": "one\r\ntwo\nthree"}}
    assert table_text([note]).splitlines()[2] == "1   one\\ntwo\\nthree"


def test_rows_print_as_the_format_asks():
    assert shown(view(), [{"id": "1"}]) == b'{"id":"1"}\n'
    assert shown(view(), []) == b""
    assert shown(view(format="table"), []) == b""
    page = shown(view(format="json"), [{"id": "1"}], "5").decode()
    assert page.endswith('"meta": {\n    "next": "5"\n  }\n}\n')
