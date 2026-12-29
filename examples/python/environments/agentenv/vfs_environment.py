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

import asyncio
import base64
import logging
import os
import shlex
from collections.abc import Sequence

import frontmatter
import httpx
from agentenv_protocol import (
    DATA_OBJECTS_EXTENSION_URI,
    DEFAULT_ROLE,
    AgentEnvEnvironment,
    DataPart,
    FilePart,
    ToolContext,
    add_data,
    agent_skill,
    environment_card,
    extension,
    get_data,
    reset_data,
    tool,
)
from agentenv_protocol.types import FileWithBytes
from clock import GatewayClock
from constants import (
    ACTING_USER,
    CLOCK,
    LOG_SECONDS,
    LOGIN,
    SKILL_LEAD,
    SNAPSHOT,
)
from daemon import Daemon
from mcp import McpError
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent
from mirage_workspace import MirageWorkspace
from parts import content
from starlette.requests import Request
from starlette.responses import JSONResponse
from wire import connected

logger = logging.getLogger(__name__)


def file_part(path: str, data: bytes) -> FilePart:
    """A file as ``data/get`` answers it, under its
    ``data-objects/v1`` path.

    Args:
        path (str): its absolute path in the workspace.
        data (bytes): its bytes.
    """
    return FilePart(
        file=FileWithBytes(bytes=base64.b64encode(data).decode()),
        metadata={DATA_OBJECTS_EXTENSION_URI: {"path": path.lstrip("/")}},
    )


@environment_card(name="vfs")
class VFSEnvironment(AgentEnvEnvironment):
    """The env gateway's tools as commands in a Mirage workspace, run with
    ``shell``. Where ``MIRAGE_QUICKJS_HOME`` is set, ``code_execute`` runs
    programs there too.

    Args:
        daemon (Daemon): the Mirage daemon the workspaces live on.
        gateway_url (str): the env gateway's MCP endpoint.
        services (Sequence[str]): the services that run on Mirage's
            mocks.
    """

    def __init__(
        self,
        daemon: Daemon,
        gateway_url: str,
        services: Sequence[str] = (),
    ) -> None:
        self.daemon = daemon
        self.gateway_url = gateway_url
        self.clock = GatewayClock()
        self.workspace = MirageWorkspace(
            gateway_url, daemon, self.clock, services
        )
        self.acting_user: str | None = None
        self.logging: asyncio.Task[None] | None = None

    def create_app(self) -> FastMCP:
        """The MCP server of the env's tools, ``code_execute`` where a
        workspace can run it."""
        app = super().create_app()
        if not os.environ.get("MIRAGE_QUICKJS_HOME"):
            app.remove_tool("code_execute")
        return app

    def user(self, role: str | None = None) -> str:
        """Who the tools are called as for a caller: the acting user,
        else the caller's role, else the default role (the data plane's).

        Args:
            role (str | None): the caller's agent-env role.
        """
        return self.acting_user or role or DEFAULT_ROLE

    def serve_login(self, ssh_port: int) -> None:
        """Answer ``GET /mirage/login`` with what an agent that runs its
        commands in the acting user's workspace over the daemon's SSH
        server logs in with: that workspace's id, brought onto the
        gateway's clock first, and the SSH port.

        Args:
            ssh_port (int): the daemon's SSH port.
        """

        async def login(request: Request) -> JSONResponse:
            user = self.user()
            workspace_id = await self.workspace.get(user)
            if self.workspace.services and (
                self.logging is None or self.logging.done()
            ):
                self.logging = asyncio.create_task(self.log_commands(user))
            return JSONResponse(
                {"workspace": workspace_id, "ssh_port": ssh_port, "user": user}
            )

        if self.mcp is None:
            self.create_app()
        self.mcp.custom_route(LOGIN, methods=["GET"])(login)

    async def log_commands(self, user: str) -> None:
        """Leave a call of ``user``'s in the gateway's log after the lines
        they run over SSH, one for those since the last look. The judges
        take a message that came after the last call in it as one the agent
        never saw, and a line that reads a mount or runs a service's CLI
        makes none.

        Args:
            user (str): who the lines run as.
        """
        logged = 0
        while True:
            try:
                ran = await self.daemon.ran(self.workspace.held[user])
                if ran != logged:
                    async with connected(self.gateway_url, user) as session:
                        answer = await session.call_tool("get_time", {})
                    if answer.isError:
                        logger.warning("a line of %s's was not logged", user)
                    else:
                        logged = ran
            except (httpx.HTTPError, McpError, OSError) as exc:
                logger.warning("a line of %s's was not logged (%r)", user, exc)
            await asyncio.sleep(LOG_SECONDS)

    def stop_logging(self) -> None:
        """End ``log_commands``."""
        if self.logging is not None:
            self.logging.cancel()
            self.logging = None

    @extension(
        uri=ACTING_USER, description="Set the user the tools are called as."
    )
    async def set_acting_user(self, user_email: str) -> dict:
        """Act as ``user_email`` from the next workspace on.

        Args:
            user_email (str): the agent-env role the tools are called as.
        """
        await self.close()
        self.acting_user = user_email
        return {"ok": True, "user_email": user_email}

    @extension(uri=CLOCK, description="Follow the env gateway's clock.")
    async def sync_time(
        self, env_get_time_url: str, timezone: str | None = None
    ) -> dict:
        """Run each next workspace on the gateway's clock, in its zone.

        Args:
            env_get_time_url (str): the gateway's ``/clock/time``.
            timezone (str | None): the IANA zone the env runs in.
        """
        await self.close()
        self.clock.sync(env_get_time_url, timezone)
        return {"ok": True}

    @tool()
    async def shell(
        self, command: str, context: ToolContext
    ) -> CallToolResult:
        """Run a bash command line in the workspace. /VFS.md lists the
        mounts and /SKILL.md the commands: each of the env's tools is a
        subcommand of `gateway` taking one option per argument,
        `gateway <tool> --<argument> <value>`, and calls it as you."""
        workspace_id = await self.workspace.get(self.user(context.caller.role))
        done = await self.daemon.shell(workspace_id, command)
        text = done["stdout"]
        if done["stderr"]:
            text = f"{text}\n{done['stderr']}" if text else done["stderr"]
        if done["decision"]:
            reason = f"policy denied: {done['decision']['reason']}"
            text = f"{text.rstrip()}\n{reason}"
        return CallToolResult(
            content=[TextContent(type="text", text=text)],
            isError=done["exit_code"] != 0,
        )

    @tool()
    async def code_execute(
        self, code: str, context: ToolContext
    ) -> CallToolResult:
        """Run JavaScript code to orchestrate/compose tool calls
        - Each call evaluates an async module in a fresh QuickJS context.
        - Call nested tools with `await tools.mcp__server__tool(args)`.
        - Use `Promise.all` for independent calls.
        - MCP results include `content`, optional `structuredContent`, and `isError`.

        Global helpers
        - `text(value)` appends output. `exit()` ends the script.
        - `store(key, value)` saves a serializable value for later calls in this session.
        - `load(key)` returns the saved value or `undefined` for a missing key.
        - `ALL_TOOLS` lists the enabled tools as `{ name, description }` entries.

        Filter `ALL_TOOLS` by name or description to find deferred tools.

        ### `tool_search`
        Use `await tools.tool_search({query: "..."})` to rank tools.
        Inspect the TypeScript declaration before calling `tools[match.name](args)`.

        exec tool declaration:
        ```ts
        declare const tools: { tool_search(args: {
          // Maximum number of tools to return. Defaults to 8.
          limit?: number;
          // Search query for deferred tools.
          query: string;
        }): Promise<{ tools: Array<{ description: string; name: string; }>; }>; };
        ```

        Searchable sources
        - gateway"""  # noqa: E501
        workspace_id = await self.workspace.get(self.user(context.caller.role))
        done = await self.daemon.code_execute(workspace_id, code)
        return CallToolResult(
            content=[TextContent(type="text", text=done["text"])],
            isError=done["is_error"],
        )

    @agent_skill
    async def skill(self) -> tuple[str, str, dict[str, str]]:
        """The workspace's ``/SKILL.md``, with its ``/VFS.md`` beside it."""
        workspace_id = await self.workspace.get(self.user())
        skill = frontmatter.loads(
            await self.daemon.document(workspace_id, "skill")
        )
        vfs = await self.daemon.document(workspace_id, "vfs")
        return (
            skill["description"],
            SKILL_LEAD + skill.content,
            {"VFS.md": vfs},
        )

    @add_data
    async def add(self, parts: list) -> None:
        """Write each file part at its ``data-objects/v1`` path, and load
        a Mirage snapshot part as the workspace.

        Args:
            parts (list): the parts agent-env hands over.
        """
        user = self.user()
        for part in parts:
            if not isinstance(part, FilePart):
                continue
            marker = (part.metadata or {}).get(DATA_OBJECTS_EXTENSION_URI)
            if marker is not None:
                workspace_id = await self.workspace.get(user)
                path = "/" + marker["path"].lstrip("/")
                parent = path.rsplit("/", 1)[0] or "/"
                await self.daemon.shell(
                    workspace_id, f"mkdir -p {shlex.quote(parent)}"
                )
                data = base64.b64encode(await content(part)).decode()
                await self.daemon.write(workspace_id, path, data)
            elif part.file.mimeType == SNAPSHOT:
                await self.workspace.load(user, await content(part))

    @get_data
    async def get(self, paths: list[str] | None = None) -> list:
        """The files under ``paths`` as ``data-objects/v1`` file parts,
        or the whole workspace as a Mirage snapshot when none are named.

        Args:
            paths (list[str] | None): the paths, relative to ``/``.
        """
        workspace_id = await self.workspace.get(self.user())
        if not paths:
            tar = await self.daemon.snapshot(workspace_id)
            snapshot = FileWithBytes(
                bytes=base64.b64encode(tar).decode(),
                mimeType=SNAPSHOT,
                name="snapshot.tar",
            )
            return [FilePart(file=snapshot)]
        parts: list = []
        for path in paths:
            found = await self.daemon.shell(
                workspace_id,
                f"find {shlex.quote('/' + path.lstrip('/'))} -type f -print0",
            )
            for name in found["stdout"].split("\0"):
                if name:
                    data = await self.daemon.read(workspace_id, name)
                    parts.append(file_part(name, data))
        return parts or [DataPart(data={})]

    @reset_data
    async def close(self) -> None:
        """Delete every workspace."""
        self.stop_logging()
        await self.workspace.close()
