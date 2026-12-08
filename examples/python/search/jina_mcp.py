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
from dataclasses import replace
from functools import partial

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from mirage.types import JsonValue

from .constants import (
    JINA_MCP,
    JINA_MCP_ONE_CALL_SYSTEM,
    JINA_MCP_SYSTEM,
    JINA_TOOLS,
)
from .mcp_client import call_tool, function_tools
from .types import Arm, Run


async def call_jina(
    session: ClientSession,
    prefix: str,
    name: str,
    args: dict[str, JsonValue],
) -> tuple[str, bool]:
    """Send one tool call to Jina's MCP server.

    Args:
        session (ClientSession): the MCP session.
        prefix (str): the log prefix of this question and arm.
        name (str): the tool.
        args (dict[str, JsonValue]): the tool's input.
    """
    print(f"{prefix} {name} {json.dumps(args, ensure_ascii=False)}")
    if name not in JINA_TOOLS:
        return f"{name} is not available in this task", True
    return await call_tool(session, prefix, name, args)


@asynccontextmanager
async def open_jina(
    jina_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The Jina MCP arm: a fresh session with Jina's MCP server, its
    search and read tools as they come.

    Args:
        jina_key (str): the key sent to the server.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    headers = {"Authorization": f"Bearer {jina_key}"}
    timeout = httpx2.Timeout(150.0)
    async with httpx2.AsyncClient(headers=headers, timeout=timeout) as http:
        async with streamable_http_client(JINA_MCP, http_client=http) as (
            read,
            write,
        ):
            async with ClientSession(read, write) as session:
                await session.initialize()
                listed = await session.list_tools()
                yield Arm(
                    JINA_MCP_SYSTEM,
                    function_tools(listed.tools, JINA_TOOLS),
                    partial(call_jina, session, prefix),
                )


@asynccontextmanager
async def open_jina_one_call(
    jina_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The Jina MCP arm held to one tool call a request, the pace the
    terminal arm keeps, with a prompt that says so.

    Args:
        jina_key (str): the key sent to the server.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    async with open_jina(jina_key, run, prefix) as arm:
        yield replace(
            arm, system=JINA_MCP_ONE_CALL_SYSTEM, parallel_tool_calls=False
        )
