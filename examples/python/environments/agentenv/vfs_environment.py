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

import base64
import shlex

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
from constants import ACTING_USER, CLOCK, DAEMON, SKILL_LEAD, SNAPSHOT
from daemon import Daemon
from mcp.types import CallToolResult, TextContent
from workspaces import Workspaces


def frontmatter(text: str) -> tuple[str, str]:
    """A Mirage document's ``description`` and the body under its
    frontmatter.

    Args:
        text (str): the document.
    """
    _, sep, rest = text.partition("---\n")
    head, sep, body = rest.partition("\n---\n") if sep else ("", "", text)
    description = next(
        (
            line.removeprefix("description:").strip()
            for line in head.splitlines()
            if line.startswith("description:")
        ),
        "",
    )
    return description, body.lstrip("\n") if sep else text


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
    """agent-env envs as one Mirage workspace; its one tool is ``shell``.

    Args:
        envs (dict[str, str]): each env's name and its gateway's MCP
            endpoint.
        daemon (str): the Mirage daemon the workspaces live on.
        token (str | None): the daemon's bearer token.
    """

    def __init__(
        self,
        envs: dict[str, str],
        daemon: str = DAEMON,
        token: str | None = None,
    ) -> None:
        self.daemon = Daemon(daemon, token)
        self.clock = GatewayClock()
        self.workspaces = Workspaces(envs, self.daemon, self.clock)
        self.acting_user: str | None = None

    def user(self, role: str | None = None) -> str:
        """Who the CLIs act as for a caller: the acting user, else the
        caller's role, else the default role (the data plane's).

        Args:
            role (str | None): the caller's agent-env role.
        """
        return self.acting_user or role or DEFAULT_ROLE

    @extension(uri=ACTING_USER, description="Set the user the CLIs act as.")
    async def set_acting_user(self, user_email: str) -> dict:
        """Act as ``user_email`` from the next workspace on.

        Args:
            user_email (str): the agent-env role the CLIs call as.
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
        mounts and /SKILL.md the CLIs: each agent-env env is a CLI of its
        name, and `<env> <tool> '<JSON arguments>'` calls one as you."""
        workspace_id = await self.workspaces.get(
            self.user(context.caller.role)
        )
        done = await self.daemon.shell(workspace_id, command)
        text = done["stdout"]
        if done["stderr"]:
            text = f"{text}\n{done['stderr']}" if text else done["stderr"]
        return CallToolResult(
            content=[TextContent(type="text", text=text)],
            isError=done["exit_code"] != 0,
        )

    @agent_skill
    async def skill(self) -> tuple[str, str, dict[str, str]]:
        """The workspace's ``/SKILL.md``, with its ``/VFS.md`` beside it."""
        workspace_id = await self.workspaces.get(self.user())
        text = (await self.daemon.read(workspace_id, "/SKILL.md")).decode()
        description, body = frontmatter(text)
        vfs = (await self.daemon.read(workspace_id, "/VFS.md")).decode()
        return description, SKILL_LEAD + body, {"VFS.md": vfs}

    @add_data
    async def add(self, parts: list) -> None:
        """Write each file part at its ``data-objects/v1`` path, and load
        a Mirage snapshot part as the workspace.

        Args:
            parts (list): the parts agent-env hands over.
        """
        user = self.user()
        for part in parts:
            if not isinstance(part, FilePart) or not isinstance(
                part.file, FileWithBytes
            ):
                continue
            marker = (part.metadata or {}).get(DATA_OBJECTS_EXTENSION_URI)
            if marker is not None:
                workspace_id = await self.workspaces.get(user)
                path = "/" + marker["path"].lstrip("/")
                parent = path.rsplit("/", 1)[0] or "/"
                await self.daemon.shell(
                    workspace_id, f"mkdir -p {shlex.quote(parent)}"
                )
                await self.daemon.write(workspace_id, path, part.file.bytes)
            elif part.file.mimeType == SNAPSHOT:
                tar = base64.b64decode(part.file.bytes)
                await self.workspaces.load(user, tar)

    @get_data
    async def get(self, paths: list[str] | None = None) -> list:
        """The files under ``paths`` as ``data-objects/v1`` file parts,
        or the whole workspace as a Mirage snapshot when none are named.

        Args:
            paths (list[str] | None): the paths, relative to ``/``.
        """
        workspace_id = await self.workspaces.get(self.user())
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
                f"find {shlex.quote('/' + path.lstrip('/'))} -type f",
            )
            for line in found["stdout"].splitlines():
                data = await self.daemon.read(workspace_id, line)
                parts.append(file_part(line, data))
        return parts or [DataPart(data={})]

    @reset_data
    async def close(self) -> None:
        """Delete every workspace."""
        await self.workspaces.close()
