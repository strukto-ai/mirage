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
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from mirage.types import JsonValue

from .constants import MCP_SYSTEM, MCP_TOOLS, TAVILY_MCP
from .cost import credits
from .mcp_client import call_tool, function_tools
from .types import Arm, Run


async def call_tavily(
    session: ClientSession,
    run: Run,
    prefix: str,
    name: str,
    args: dict[str, JsonValue],
) -> tuple[str, bool]:
    """Send one tool call to Tavily's MCP server and count its credits.

    Args:
        session (ClientSession): the MCP session.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
        name (str): the tool.
        args (dict[str, JsonValue]): the tool's input.
    """
    print(f"{prefix} {name} {json.dumps(args, ensure_ascii=False)}")
    if name not in MCP_TOOLS:
        return f"{name} is not available in this task", True
    urls = args.get("urls")
    depth = args.get("search_depth") or args.get("extract_depth")
    run.tavily_credits += credits(
        name.removeprefix("tavily_"),
        str(depth or ""),
        len(urls) if isinstance(urls, list) else 1,
    )
    return await call_tool(session, prefix, name, args)


@asynccontextmanager
async def open_tavily(
    tavily_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The MCP arm: a fresh session with Tavily's MCP server, its search
    and extract tools as they come.

    Args:
        tavily_key (str): the key sent to the server.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    headers = {"Authorization": f"Bearer {tavily_key}"}
    timeout = httpx2.Timeout(150.0)
    async with httpx2.AsyncClient(headers=headers, timeout=timeout) as http:
        async with streamable_http_client(TAVILY_MCP, http_client=http) as (
            read,
            write,
        ):
            async with ClientSession(read, write) as session:
                await session.initialize()
                listed = await session.list_tools()
                yield Arm(
                    MCP_SYSTEM,
                    function_tools(listed.tools, MCP_TOOLS),
                    partial(call_tavily, session, run, prefix),
                )
