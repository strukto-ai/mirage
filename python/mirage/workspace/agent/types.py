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

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from mirage.types import JsonValue


@dataclass(frozen=True, slots=True)
class ToolResult:
    """One tool's answer, before any framework's result shape.

    The two servers spell the failure flag differently -- MCP puts
    `isError` on the wire, the Claude Agent SDK takes `is_error` -- so
    the shared layer carries the fact and each server renders it.

    Args:
        text (str): The text handed back to the agent.
        is_error (bool): True when the call failed.
    """

    text: str
    is_error: bool = False
    mcp: dict[str, JsonValue] | None = None
    cell_id: str | None = None


@dataclass(frozen=True, slots=True)
class MCPTool:
    """One operation, with its MCP name, input schema and session-bound handler."""

    description: str
    input_schema: dict[str, JsonValue]
    execute: Callable[[Mapping[str, Any]], Awaitable[ToolResult]]
    name: str
    definition: Mapping[str, JsonValue] | None = None


@dataclass(frozen=True, slots=True)
class CodeTool(MCPTool):
    """A session's code tool for SDKs that accept JSON Schema and a handler."""

    name: str = "code_execute"
    raw_js: bool = False
    wait: MCPTool = field(kw_only=True)
