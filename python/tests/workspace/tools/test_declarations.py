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
        {
            "$ref": "#/$defs/0",
            "$defs": {
                **{str(n): {"$ref": f"#/$defs/{n + 1}"} for n in range(20)},
                "20": {"type": "string"},
            },
        },
    ]
    for schema in invalid:
        assert "(args: unknown)" in _cli(schema)
    recursive: dict[str, JsonValue] = {"type": "array"}
    recursive["items"] = recursive
    assert len(_cli(recursive)) < 300


DATE: dict[str, JsonValue] = {
    "type": "object",
    "properties": {"year": {"type": "integer"}},
    "required": ["year"],
}
DEFS: dict[str, JsonValue] = {
    "Date": DATE,
    "a/b~1c d": {"type": "string"},
    "%FF": {"type": "string"},
    "%41%": {"type": "string"},
    "Alias": {"$ref": "#/$defs/Date"},
    "Node": {
        "type": "object",
        "properties": {
            "kids": {"type": "array", "items": {"$ref": "#/$defs/Node"}},
            "name": {"type": "string"},
        },
    },
    "Choice": {"anyOf": [{"type": "number"}, {"type": "string"}]},
}


@pytest.mark.parametrize(
    ("schema", "expected"),
    [
        ({"$ref": "#/$defs/Date"}, "{ year: number; }"),
        (
            {"anyOf": [{"$ref": "#/$defs/Date"}, {"type": "null"}]},
            "{ year: number; } | null",
        ),
        ({"$ref": "#/$defs/a~1b~01c%20d"}, "string"),
        ({"$ref": "#%2F$defs%2FDate"}, "{ year: number; }"),
        ({"$ref": "#/$defs/%FF"}, "string"),
        ({"$ref": "#/$defs/%41%"}, "string"),
        ({"$ref": "#/$defs/Alias"}, "{ year: number; }"),
        ({"$ref": "#/$defs/Choice/anyOf/1"}, "string"),
        ({"$ref": "#/$defs/Choice/anyOf/2"}, "unknown"),
        ({"$ref": "#/$defs/Choice/anyOf/" + "9" * 5000}, "unknown"),
        ({"$ref": "#/$defs/Choice/anyOf/length"}, "unknown"),
        (
            {"$ref": "#/$defs/Node"},
            "{ kids?: Array<unknown>; name?: string; }",
        ),
        ({"$ref": "#"}, "{ v?: unknown; }"),
        ({"$ref": "#Date"}, "unknown"),
        ({"$ref": 7, "allOf": 7, "type": "string"}, "string"),
        ({"$ref": "#/$defs/Gone", "type": "string"}, "string"),
        (
            {
                "$ref": "#/$defs/Date",
                "properties": {"zone": {"$ref": "#/$defs/Date"}},
            },
            "{ year: number; } & { zone?: { year: number; }; }",
        ),
        (
            {"allOf": [{"$ref": "#/$defs/Date"}], "type": "object"},
            "{ year: number; } & { [key: string]: unknown; }",
        ),
        (
            {
                "allOf": [{"type": "string"}, {"enum": ["cash", None]}],
                "type": "string",
            },
            'string & ("cash" | null)',
        ),
        (
            {
                "allOf": [{"$ref": "#/$defs/Date"}],
                "oneOf": [{"type": "string"}, {"type": "null"}],
            },
            "{ year: number; } & (string | null)",
        ),
        (
            {"allOf": [{"$ref": "#/$defs/Choice"}, {"minLength": 1}]},
            "number | string",
        ),
        ({"allOf": [{"minLength": 1}]}, "unknown"),
    ],
)
def test_references_and_all_of(
    schema: dict[str, JsonValue], expected: str
) -> None:
    text = _cli({"properties": {"v": schema}, "$defs": DEFS})
    assert f"(args: {{ v?: {expected}; }})" in text


def test_output_schema_follows_references() -> None:
    schema: dict[str, JsonValue] = {"type": "object"}
    output: dict[str, JsonValue] = {
        "type": "object",
        "properties": {"start": {"$ref": "#/$defs/Date"}},
        "$defs": DEFS,
    }
    tool = MCPTool("next", "", schema, {}, {"outputSchema": output})
    text = declaration(
        ToolFunction(
            "mcp__cal__next",
            ("cal", "next"),
            "",
            schema,
            json_words,
            operation=tool,
        )
    )
    assert "CallToolResult<{ start?: { year: number; }; }>" in text


def test_references_never_crowd_out_plain_arguments() -> None:
    wide: JsonValue = {
        "type": "object",
        "properties": {f"k{n}": {"type": "string"} for n in range(300)},
    }
    text = _cli(
        {
            "properties": {
                "a": {"$ref": "#/$defs/Alias"},
                "b": {"$ref": "#/$defs/Wide"},
                "z": {"enum": list(range(400))},
            },
            "$defs": {"Alias": {"$ref": "#/$defs/Wide"}, "Wide": wide},
        }
    )
    assert "a?: { k0?: string;" in text
    assert "b?: unknown;" in text
    assert "398 | 399;" in text


def test_oversized_references_keep_the_plain_type() -> None:
    long: JsonValue = {
        "type": "object",
        "properties": {"x": {"description": "y" * 9000, "type": "string"}},
    }
    text = _cli(
        {
            "properties": {
                "a": {"$ref": "#/$defs/Long"},
                "b": {"$ref": "#/$defs/Long"},
                "id": {"type": "string"},
            },
            "$defs": {"Long": long},
        }
    )
    assert "(args: { a?: unknown; b?: unknown; id?: string; })" in text
