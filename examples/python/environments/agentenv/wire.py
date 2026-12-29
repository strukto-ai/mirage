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

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import timedelta

from agentenv_protocol import ROLE_HEADER
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

ANSWER = timedelta(seconds=30)


@asynccontextmanager
async def connected(
    url: str, user: str, answer: timedelta = ANSWER
) -> AsyncIterator[ClientSession]:
    """A connection to an MCP server. What fails in it is raised as itself,
    out of the groups the client's tasks wrap it in.

    Args:
        url (str): the server.
        user (str): the agent-env role it is called as.
        answer (timedelta): how long one of its answers may take.
    """
    try:
        async with (
            streamablehttp_client(url, headers={ROLE_HEADER: user}) as (
                reader,
                writer,
                _,
            ),
            ClientSession(reader, writer, answer) as session,
        ):
            await session.initialize()
            yield session
    except ExceptionGroup as group:
        failed: Exception = group
        while isinstance(failed, ExceptionGroup):
            failed = failed.exceptions[0]
        raise failed from group
