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
import re
from collections.abc import Mapping
from typing import Protocol

from mirage.commands.cli.mcp.types import MCPTool
from mirage.core.render.json import ecma_json_text
from mirage.types import JsonValue

_LIMIT = 16_384
_NODES = 512


def identifier(*parts: str) -> str:
    """The parts joined by ``__`` as one identifier of Python and of
    JavaScript: every other character reads ``_``.

    Args:
        *parts (str): the name's parts, such as a CLI and its verbs.
    """
    joined = "__".join(re.sub(r"[^0-9A-Za-z_]", "_", part) for part in parts)
    return f"_{joined}" if joined[:1].isdigit() else joined


class Operation(Protocol):
    """Metadata shared by MCP tools and generated CLI functions."""

    @property
    def name(self) -> str: ...

    @property
    def description(self) -> str: ...

    @property
    def input_schema(self) -> Mapping[str, JsonValue]: ...

    @property
    def definition(self) -> Mapping[str, JsonValue] | None: ...

    @property
    def words(self) -> tuple[str, ...]: ...

    @property
    def tool(self) -> MCPTool | None: ...

    @property
    def source_name(self) -> str | None: ...


def _literal(value: JsonValue) -> str:
    if isinstance(value, (list, dict)):
        return "unknown"
    if isinstance(value, str) and len(value) > _LIMIT:
        return "unknown"
    if isinstance(value, float) and not math.isfinite(value):
        return "unknown"
    return (
        ecma_json_text(value)
        .replace("`", "\\u0060")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _member(key: str) -> str:
    return (
        key
        if re.fullmatch(r"[a-zA-Z_$][\w$]*", key, re.ASCII)
        else _literal(key)
    )


def _union(parts: list[str]) -> str:
    if not parts or "unknown" in parts:
        return "unknown"
    return " | ".join(dict.fromkeys(parts))


class _Types:
    """Bound traversal separately from output, even for recursive schemas."""

    def __init__(self) -> None:
        self.left = _NODES

    def render(
        self, schema: "JsonValue | Mapping[str, JsonValue]", depth: int = 0
    ) -> str:
        if not isinstance(schema, Mapping) or depth >= 12 or not self.left:
            return "unknown"
        self.left -= 1
        if "const" in schema:
            return _literal(schema["const"])
        for key in ("enum", "oneOf", "anyOf"):
            choices = schema.get(key)
            if isinstance(choices, list):
                if len(choices) > self.left:
                    return "unknown"
                if key == "enum":
                    self.left -= len(choices)
                    return _union([_literal(value) for value in choices])
                return _union(
                    [self.render(part, depth + 1) for part in choices]
                )
        kind = schema.get("type")
        if isinstance(kind, list):
            if len(kind) > self.left:
                return "unknown"
            return _union(
                [
                    self.render({**schema, "type": part}, depth + 1)
                    for part in kind
                    if isinstance(part, str)
                ]
            )
        if kind in ("number", "integer"):
            return "number"
        if isinstance(kind, str) and kind in ("string", "boolean", "null"):
            return kind
        if kind == "array":
            return f"Array<{self.render(schema.get('items'), depth + 1)}>"
        if kind != "object" and "properties" not in schema:
            return "unknown"
        props = schema.get("properties")
        if not isinstance(props, dict) or not props:
            value = self.render(schema.get("additionalProperties"), depth + 1)
            return f"{{ [key: string]: {value}; }}"
        required = schema.get("required")
        if len(props) > self.left or (
            isinstance(required, list) and len(required) > _NODES
        ):
            return "unknown"
        fields = []
        for key in sorted(props):
            if len(key) > _LIMIT:
                return "unknown"
            prop = props[key]
            note = prop.get("description") if isinstance(prop, dict) else None
            if isinstance(note, str) and note[:_LIMIT].strip():
                fields.append("// " + " ".join(note[:_LIMIT].split()))
            optional = (
                "" if isinstance(required, list) and key in required else "?"
            )
            fields.append(
                f"{_member(key)}{optional}: {self.render(prop, depth + 1)};"
            )
        if any(line.startswith("//") or "\n" in line for line in fields):
            return "{\n  " + "\n".join(fields).replace("\n", "\n  ") + "\n}"
        return "{ " + " ".join(fields) + " }"


def _type_of(schema: Mapping[str, JsonValue]) -> str:
    text = _Types().render(schema)
    return text if len(text.encode()) <= _LIMIT else "unknown"


def declaration(function: Operation) -> str:
    """The description and TypeScript call signature in the JavaScript catalog.

    Args:
        function (Operation): a visible function with its JavaScript name.
    """
    args = _type_of(function.input_schema)
    output = (function.definition or {}).get("outputSchema")
    result = "CallToolResult"
    if isinstance(output, dict):
        result += f"<{_type_of(output)}>"
    description = function.description[:_LIMIT].strip()
    return (
        (description + "\n\n" if description else "")
        + "exec tool declaration:\n```ts\n"
        + f"declare const tools: {{ {_member(function.name)}(args: {args}): "
        + f"Promise<{result}>; }};\n```"
    )
