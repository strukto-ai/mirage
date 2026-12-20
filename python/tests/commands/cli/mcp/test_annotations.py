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

from mirage.commands.cli.mcp.annotations import tool_read_only
from mirage.commands.cli.mcp.types import MCPTool
from mirage.types import JsonValue


@pytest.mark.parametrize(
    "annotations,expected",
    [
        ({"readOnlyHint": True}, True),
        ({"readOnlyHint": True, "destructiveHint": False}, True),
        ({"readOnlyHint": True, "destructiveHint": True}, False),
        ({"readOnlyHint": False}, False),
        ({"destructiveHint": False, "idempotentHint": True}, False),
        ({}, False),
        ({"readOnlyHint": 1}, False),
        ({"readOnlyHint": True, "destructiveHint": 0}, False),
    ],
)
def test_only_an_explicit_unambiguous_read_is_read_only(
    annotations: dict[str, JsonValue], expected: bool
) -> None:
    tool = MCPTool("items", "", {"type": "object"}, annotations)
    assert tool_read_only(tool) is expected
