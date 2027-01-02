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

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Protocol

from mirage.commands.cli.mcp.types import MCPTool
from mirage.types import JsonValue
from mirage.utils.activity import Activity


class Operation(Protocol):
    """Metadata shared by MCP tools and generated CLI functions."""

    @property
    def owner(self) -> Activity | None: ...

    @property
    def name(self) -> str: ...

    @property
    def source_name(self) -> str: ...

    @property
    def source_description(self) -> str: ...

    @property
    def kind(self) -> str: ...

    @property
    def mcp_tool(self) -> MCPTool | None: ...

    @property
    def shell_enabled(self) -> bool: ...

    @property
    def description(self) -> str: ...

    @property
    def input_schema(self) -> Mapping[str, JsonValue]: ...

    @property
    def definition(self) -> Mapping[str, JsonValue] | None: ...

    @property
    def result_schema(self) -> Mapping[str, JsonValue] | None: ...

    @property
    def words(self) -> tuple[str, ...]: ...


@dataclass(frozen=True, slots=True)
class Candidate[T]:
    """An eligible operation with the exact names of the requested interfaces."""

    value: T
    operation: Operation
    names: tuple[str, ...]
