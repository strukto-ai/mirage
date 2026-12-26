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

import json
from collections.abc import Mapping
from typing import Any

from mirage.auth.input import tool_input
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import Context
from mirage.commands.spec.types import CommandSpec
from mirage.core.api.base import BackendClient
from mirage.io.types import IOResult
from mirage.shell.bytes import encode_text
from mirage.tools.base import Tool
from mirage.tools.types import ToolSpec
from mirage.types import PathSpec
from mirage.workspace.tools.config import ToolBlock

type ToolInput = Mapping[str, Tool | ToolSpec | ToolBlock]


def tool_declaration(name: str, value: Tool | ToolSpec | ToolBlock) -> Any:
    """Keep handler instances outside the validated document."""
    if not isinstance(value, Tool):
        return tool_input(value)
    if value.source is None:
        if type(value).execute is Tool.execute:
            raise TypeError("Tool must implement execute")
        if value.auth is not None or value.options.keys() - {
            "auth",
            "interfaces",
        }:
            raise ValueError("a host-defined tool takes only interfaces")
        return {
            "source": {"cli": name},
            "interfaces": value.options.get("interfaces", {}),
        }
    return tool_input({"source": value.source, **value.options})


def host_cli(name: str, tool: Tool) -> CLI:
    """Bind a host tool through the same policy and lifecycle as a CLI."""

    async def invoke(
        _client: BackendClient,
        _paths: list[PathSpec],
        texts: list[str],
        _ctx: Context,
    ) -> tuple[bytes, IOResult]:
        result = await tool.execute(*texts)
        if isinstance(result, str):
            return encode_text(result), IOResult()
        text = json.dumps(
            result,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
        return text.encode("utf-8", "backslashreplace"), IOResult()

    return CLI(
        spec=CommandSpec(
            name=name, description=tool.description, arguments=tool.arguments
        ),
        handlers={"": CLIHandler(fn=invoke, write=tool.write)},
        host_tool=True,
    )
