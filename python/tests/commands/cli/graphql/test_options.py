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

from mirage.commands.cli.graphql.options import option_schema
from mirage.types import JsonValue


def test_takes_an_id_as_text_on_the_command_line_in_a_list_too() -> None:
    properties: dict[str, JsonValue] = {
        "id": {"type": ["string", "integer"], "description": "Which one."},
        "ids": {
            "type": ["array", "null"],
            "items": {"type": ["string", "integer", "null"]},
        },
        "first": {"type": ["integer", "null"]},
        "filter": {},
    }
    assert option_schema(
        {"type": "object", "properties": properties, "required": ["id"]}
    ) == {
        "type": "object",
        "properties": {
            **properties,
            "id": {"type": ["string"], "description": "Which one."},
            "ids": {
                "type": ["array", "null"],
                "items": {"type": ["string", "null"]},
            },
        },
        "required": ["id"],
    }
