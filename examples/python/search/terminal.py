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
from functools import partial

import anyio
from mcp import ClientSession
from mcp.shared.memory import create_client_server_memory_streams
from pydantic import SecretStr

from mirage import MountMode, Workspace, mcp_cli
from mirage.commands.cli.builtin.tvly import TVLY
from mirage.core.tavily.config import TavilyConfig
from mirage.policy import CommandContext, CommandResultContext, Deny, Policy
from mirage.server.mcp import MirageMcpServer
from mirage.types import JsonValue
from mirage.vfs.ram import RAMVFS

from .constants import (
    CLI_SYSTEM,
    ENV,
    JINA_CLI_SYSTEM,
    JINA_MCP,
    JINA_NETWORK,
    JINA_PYTHON_SYSTEM,
    MACHINES,
    NETWORK,
    PROFILE,
    PROFILES,
    SHELL_TOOLS,
    TMP,
    TVLY_VERBS,
    WORKSPACE,
)
from .cost import credits
from .mcp_client import call_tool, function_tools
from .types import Arm, Run


def option_value(ctx: CommandContext, flag: str) -> str:
    """The value a command line gives a long option, or ``""``.

    Args:
        ctx (CommandContext): the command as policy sees it.
        flag (str): the option, such as ``--depth``.
    """
    words = list(ctx.words)
    for at, word in enumerate(words):
        name, eq, value = word.text.partition("=")
        if word.kind != "option" or name != flag:
            continue
        if eq:
            return value
        follows = words[at + 1] if at + 1 < len(words) else None
        return follows.text if follows and follows.kind == "value" else ""
    return ""


class TavilyCredits(Policy):
    """Counts the Tavily credits each tvly search and extract spends, once
    it exits 0: a command tvly refuses or whose request fails costs
    nothing. The workspace's profile refuses tvly's other verbs before
    this sees them.

    Args:
        run (Run): the counters to fill.
    """

    def __init__(self, run: Run) -> None:
        self.run = run

    async def post_command(self, ctx: CommandResultContext) -> Deny | None:
        verb = next((w.text for w in ctx.words if w.kind == "subcommand"), "")
        if ctx.command != "tvly" or verb not in TVLY_VERBS or ctx.exit_code:
            return None
        if any(w.text in ("-h", "--help") for w in ctx.words):
            return None
        flag = "--depth" if verb == "search" else "--extract-depth"
        operands = sum(w.kind == "operand" for w in ctx.words)
        self.run.tavily_credits += credits(
            verb, option_value(ctx, flag), operands
        )
        return None


def workspace(tavily_key: str, run: Run) -> Workspace:
    """The Mirage terminal for one question: RAM at ``/workspace`` (the
    cwd and HOME) and ``/tmp``, the default ``/dev``, ``tvly`` with only
    search and extract, and the network shut to all but Tavily.

    Args:
        tavily_key (str): the key the workspace's tvly carries.
        run (Run): the counters to fill.
    """
    ws = Workspace(
        {WORKSPACE: RAMVFS(), TMP: RAMVFS()},
        mode=MountMode.WRITE,
        network=NETWORK,
        env=ENV,
        profiles=PROFILES,
        profile=PROFILE,
        policies=[TavilyCredits(run)],
    )
    ws.register_cli("tvly", TVLY, TavilyConfig(api_key=SecretStr(tavily_key)))
    return ws


@asynccontextmanager
async def connect(server: MirageMcpServer) -> AsyncIterator[ClientSession]:
    """An MCP session with a Mirage MCP server in this process, over
    memory streams.

    Args:
        server (MirageMcpServer): the server.
    """
    async with create_client_server_memory_streams() as (
        (client_read, client_write),
        (server_read, server_write),
    ):
        async with anyio.create_task_group() as tasks:
            tasks.start_soon(
                partial(
                    server.server.run,
                    server_read,
                    server_write,
                    server.server.create_initialization_options(),
                )
            )
            async with ClientSession(client_read, client_write) as session:
                await session.initialize()
                yield session
            tasks.cancel_scope.cancel()


async def call_shell(
    session: ClientSession,
    prefix: str,
    name: str,
    args: dict[str, JsonValue],
) -> tuple[str, bool]:
    """Send one shell call to the workspace's MCP server; its output
    comes back whole, as an MCP tool's does.

    Args:
        session (ClientSession): the MCP session.
        prefix (str): the log prefix of this question and arm.
        name (str): the tool.
        args (dict[str, JsonValue]): the tool's input.
    """
    print(f"{prefix} $ {args.get('command', '')}")
    if name not in SHELL_TOOLS:
        return f"{name} is not available in this task", True
    return await call_tool(session, prefix, name, args)


async def jina_workspace(jina_key: str, python: bool = False) -> Workspace:
    """The Jina terminal for one question: the same mounts as
    ``workspace``, with Jina's MCP server installed as the ``jina`` CLI,
    its tools taken as flags, and the network shut to all but that server.

    Args:
        jina_key (str): the key the jina CLI carries.
        python (bool): whether ``python3`` runs too, on Monty, which needs
            the mounts in EXEC mode.
    """
    ws = Workspace(
        {WORKSPACE: RAMVFS(), TMP: RAMVFS()},
        mode=MountMode.EXEC if python else MountMode.WRITE,
        network=JINA_NETWORK,
        env=ENV,
        profiles=PROFILES,
        profile=PROFILE,
        machines=MACHINES if python else None,
    )
    config: dict[str, JsonValue] = {
        "url": JINA_MCP,
        "auth": {"type": "bearer", "token": jina_key},
        "flags": True,
    }
    ws.register_cli("jina", await mcp_cli(config), config)
    return ws


@asynccontextmanager
async def open_shell(
    ws: Workspace, system: str, prefix: str
) -> AsyncIterator[Arm]:
    """An arm whose only tool is the shell of ``ws``, served by Mirage's
    MCP server, closing the workspace after.

    Args:
        ws (Workspace): the question's workspace.
        system (str): the arm's instructions.
        prefix (str): the log prefix of this question and arm.
    """
    try:
        async with connect(MirageMcpServer(ws)) as session:
            listed = await session.list_tools()
            yield Arm(
                system,
                function_tools(listed.tools, SHELL_TOOLS),
                partial(call_shell, session, prefix),
            )
    finally:
        await ws.close()


@asynccontextmanager
async def open_terminal(
    tavily_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The CLI arm: a fresh workspace for one question with tvly.

    Args:
        tavily_key (str): the key the workspace's tvly carries.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    async with open_shell(
        workspace(tavily_key, run), CLI_SYSTEM, prefix
    ) as arm:
        yield arm


@asynccontextmanager
async def open_jina_terminal(
    jina_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The Jina CLI arm: a fresh workspace for one question with Jina's
    MCP server as the ``jina`` CLI.

    Args:
        jina_key (str): the key the jina CLI carries.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    ws = await jina_workspace(jina_key)
    async with open_shell(ws, JINA_CLI_SYSTEM, prefix) as arm:
        yield arm


@asynccontextmanager
async def open_jina_python_terminal(
    jina_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The Jina CLI arm with ``python3`` beside ``jina``, on the same
    files.

    Args:
        jina_key (str): the key the jina CLI carries.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    ws = await jina_workspace(jina_key, python=True)
    async with open_shell(ws, JINA_PYTHON_SYSTEM, prefix) as arm:
        yield arm
