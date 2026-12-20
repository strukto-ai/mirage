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

from mirage.commands.cli.mcp.types import MCPTool
from mirage.types import JsonValue
from mirage.workspace.tools.declarations import declaration
from mirage.workspace.tools.functions import ToolFunction, json_words


def test_weather_declaration() -> None:
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"],
    }
    tool = MCPTool(
        "get_weather",
        "Return a sample temperature for Tokyo or Paris.",
        schema,
        {},
        {
            "outputSchema": {
                "type": "object",
                "additionalProperties": {
                    "anyOf": [{"type": "string"}, {"type": "integer"}]
                },
            }
        },
    )
    weather = ToolFunction(
        "mcp__weather__get_weather",
        ("weather", tool.name),
        tool.description,
        schema,
        json_words,
        operation=tool,
    )
    assert declaration(weather) == (
        "Return a sample temperature for Tokyo or Paris.\n\n"
        "exec tool declaration:\n```ts\n"
        "declare const tools: { mcp__weather__get_weather(args: { city: string; }): "
        "Promise<CallToolResult<{ [key: string]: string | number; }>>; };\n```"
    )


def test_atlas_declaration() -> None:
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {
            "path": {"type": "string"},
            "tail": {
                "type": "number",
                "description": "If provided, returns only the last N lines of the file",
            },
            "head": {
                "type": "number",
                "description": (
                    "If provided, returns only the first N lines of the file"
                ),
            },
        },
        "required": ["path"],
    }
    tool = MCPTool(
        "read_file",
        "Read the complete contents of a file as text. "
        "DEPRECATED: Use read_text_file instead.",
        schema,
        {},
        {
            "outputSchema": {
                "type": "object",
                "properties": {"content": {"type": "string"}},
                "required": ["content"],
            }
        },
    )
    read = ToolFunction(
        "mcp__atlas__read_file",
        ("atlas", tool.name),
        tool.description,
        schema,
        json_words,
        operation=tool,
    )
    assert declaration(read) == (
        "Read the complete contents of a file as text. "
        "DEPRECATED: Use read_text_file instead.\n\n"
        "exec tool declaration:\n```ts\n"
        "declare const tools: { mcp__atlas__read_file(args: {\n"
        "  // If provided, returns only the first N lines of the file\n"
        "  head?: number;\n"
        "  path: string;\n"
        "  // If provided, returns only the last N lines of the file\n"
        "  tail?: number;\n"
        "}): Promise<CallToolResult<{ content: string; }>>; };\n```"
    )


def _cli(schema: dict[str, JsonValue]) -> str:
    return declaration(
        ToolFunction(
            "mcp__orders__list", ("orders", "list"), "", schema, json_words
        )
    )


def test_cli_schema_and_quoted_names() -> None:
    text = _cli(
        {
            "properties": {
                "sort-by": {
                    "enum": ["name", "size", "name"],
                    "description": "Sort\nby\r\nfield\u2028only",
                },
                "ids": {
                    "type": "array",
                    "items": {"type": ["integer", "null"]},
                },
                "x`\nx": {"const": "x`"},
                "filter": {"oneOf": [{"type": "boolean"}, {"type": "string"}]},
                "unknown": {"$ref": "#/definitions/missing"},
            }
        }
    )
    assert '  // Sort by field only\n  "sort-by"?: "name" | "size";' in text
    assert "ids?: Array<number | null>;" in text
    assert r'"x\u0060\nx"?: "x\u0060";' in text
    assert "filter?: boolean | string;" in text
    assert "unknown?: unknown;" in text
    assert "Promise<CallToolResult>;" in text
    assert "args: { [key: string]: unknown; }" in _cli({"type": "object"})


def test_unknown_and_oversized_schemas() -> None:
    invalid: list[dict[str, JsonValue]] = [
        {"enum": [{"name": "x"}]},
        {"const": float("inf")},
        {"enum": list(range(1000))},
        {"type": ["string"] * 1000},
        {"properties": {"x" * 20_000: {"type": "string"}}},
        {"const": "x" * 20_000},
        {
            "type": "object",
            "properties": {"very_long": {"description": "猫" * 6000}},
        },
        {"type": "object", "properties": {str(n): {} for n in range(1000)}},
    ]
    for schema in invalid:
        assert "(args: unknown)" in _cli(schema)
    recursive: dict[str, JsonValue] = {"type": "array"}
    recursive["items"] = recursive
    assert len(_cli(recursive)) < 300
