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

from mcp import ClientSession
from mcp.types import Tool
from openai.types.responses import FunctionToolParam

from mirage.types import JsonValue


def function_tools(
    tools: list[Tool], names: tuple[str, ...]
) -> list[FunctionToolParam]:
    """The MCP tools named, as OpenAI function tools with the server's own
    descriptions and schemas.

    Args:
        tools (list[Tool]): what the server lists.
        names (tuple[str, ...]): the tools to keep.
    """
    return [
        {
            "type": "function",
            "name": tool.name,
            "description": tool.description or "",
            "parameters": tool.input_schema,
            "strict": False,
        }
        for tool in tools
        if tool.name in names
    ]


async def call_tool(
    session: ClientSession, prefix: str, name: str, args: dict[str, JsonValue]
) -> tuple[str, bool]:
    """Call one MCP tool and join its text, logging the start of a result
    the server marks as an error.

    Args:
        session (ClientSession): the MCP session.
        prefix (str): the log prefix of this question and arm.
        name (str): the tool.
        args (dict[str, JsonValue]): the tool's input.
    """
    result = await session.call_tool(name, args)
    text = "".join(c.text for c in result.content if c.type == "text")
    if result.is_error:
        print(f"{prefix} ! {' | '.join(text.strip().splitlines())[:300]}")
    return text or "(no output)", bool(result.is_error)
