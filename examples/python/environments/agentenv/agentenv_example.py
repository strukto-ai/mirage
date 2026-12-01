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
"""agent-env MCP envs as a Mirage workspace, served as an agent-env env.

``VFSEnvironment`` is an agent-env environment whose one tool is
``shell``: a bash line in a Mirage workspace with RAM at ``/`` and each
agent-env env it converts as a Mirage MCP CLI named after the env. A CLI
calls the env's gateway (``AgentEnv-Role``) as the acting user a task set
(``urn:agentenv:set-acting-user/v1``), else as the caller's role, so the
env gets the same tool calls as from an agent that holds its MCP tools,
and its tool access, triggers and judges still work. Each user the CLIs
act as gets a workspace of its own, which reaches the envs' hosts and
nothing else.

What agent-env asks of an env maps onto the workspace:

- ``urn:agentenv:clock/v1``: the workspace runs on the gateway's clock,
  its ``system_time`` and ``TZ``; a workspace the clock moved away from
  is cloned with an ``override`` naming the gateway's time, before the
  line runs, as each MCP server reads the gateway on each call.
- ``urn:agentenv:skill/v1``: the skill is the workspace's ``/SKILL.md``,
  with its ``/VFS.md`` beside it.
- ``data/add`` and ``data/get``: files under ``urn:agentenv:data-objects/v1``
  paths are the workspace's files; a Mirage snapshot is the whole
  workspace, which ``data/get`` answers when it names no paths and
  ``data/add`` loads.
- ``data/reset``: every workspace is deleted.

The workspaces live on a Mirage daemon, because agent-env serves
environments on mcp 1 while Mirage builds MCP CLIs on mcp 2. This folder
is the env, ``vfs``: its image (``Dockerfile``, ``start.sh``) runs the
daemon and this file, whose CLI ``gateway`` calls the gateway the env is
deployed behind. Put the folder in a bundle as ``envs/vfs`` and deploy it
behind the upstream MCP servers it converts, a multi env that names them,
as for Cooperation Bench (``hf://ScaleAI/cooperation-bench``):

    type = "multi"
    mcp_server_envs = [
      "coopbench-star-pm-v1-slack-server",
      "coopbench-star-pm-v1-gmail-server",
      ...
      "vfs",
    ]

A task deploys that env with ``gateway_mode = "performance"``: ``shell``
is a tool call that makes tool calls behind the same gateway, which a
consistent gateway, one call at a time, would wait on. It deploys the
solver as its own role and gives that role ``shell`` alone, and every
other role every tool but ``shell`` (``modify_env_tool_access``: disable
``shell`` for ``*``, disable ``*`` for the solver, enable ``shell`` for
the solver).

To run it outside agent-env, start the daemon with Mirage's Python and
this file with agent-env's, from the repo root:

    ./python/.venv/bin/python -m uvicorn mirage.server.daemon:app \\
        --port 8765
    MIRAGE_AUTH_TOKEN=$(cat ~/.mirage/auth_token) MCP_PORT=18899 \\
        <agent-env venv>/bin/python \\
        examples/python/environments/agentenv/agentenv_example.py \\
        gateway=http://127.0.0.1:<gateway port>/mcp
"""

import argparse
import asyncio
import base64
import json
import os
import shlex
import time
import uuid
from datetime import datetime
from urllib.parse import urlparse

import httpx
from agentenv_protocol import (
    DATA_OBJECTS_EXTENSION_URI,
    DEFAULT_ROLE,
    ROLE_HEADER,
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
from mcp.types import CallToolResult, TextContent

DAEMON = "http://127.0.0.1:8765"
ACTING_USER = "urn:agentenv:set-acting-user/v1"
CLOCK = "urn:agentenv:clock/v1"
SNAPSHOT = "application/x-tar"
DOCUMENTS = (("vfs", "/VFS.md"), ("skill", "/SKILL.md"))
DRIFT_SECONDS = 1.0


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


@environment_card(name="vfs")
class VFSEnvironment(AgentEnvEnvironment):
    """agent-env envs as Mirage MCP CLIs; its one tool is ``shell``.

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
        self.envs = envs
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        self.daemon = httpx.AsyncClient(
            base_url=daemon, headers=headers, timeout=None
        )
        self.gateway = httpx.AsyncClient()
        self.workspaces: dict[str, str] = {}
        self.started: dict[str, tuple[float, float]] = {}
        self.opening = asyncio.Lock()
        self.acting_user: str | None = None
        self.time_url: str | None = None
        self.timezone: str | None = None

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
        self.time_url = env_get_time_url
        self.timezone = timezone
        return {"ok": True}

    def user(self, role: str | None = None) -> str:
        """Who the CLIs act as for a caller: the acting user, else the
        caller's role, else the default role (the data plane's).

        Args:
            role (str | None): the caller's agent-env role.
        """
        return self.acting_user or role or DEFAULT_ROLE

    async def gateway_time(self) -> str | None:
        """The gateway's time now, None before ``sync_time``."""
        if self.time_url is None:
            return None
        response = await self.gateway.get(self.time_url)
        response.raise_for_status()
        return response.json()["virtual_time"]

    def config(self, user: str, now: str | None) -> dict:
        """The Mirage workspace config whose CLIs call as ``user``.

        Args:
            user (str): the agent-env role the CLIs call as.
            now (str | None): the gateway's time, None for the host's.
        """
        auth = {"type": "header", "name": ROLE_HEADER, "token": user}
        hosts = {urlparse(url).hostname for url in self.envs.values()}
        clock: dict = {} if now is None else {"system_time": now}
        if self.timezone is not None:
            clock["env"] = {"TZ": self.timezone}
        return {
            **clock,
            "mounts": {"/": {"vfs": "ram", "mode": "write"}},
            "clis": {
                name: {
                    "cli": "mcp",
                    "machine": "in_process",
                    "config": {"url": url, "auth": auth},
                }
                for name, url in self.envs.items()
            },
            "network": {"allowed_domains": sorted(hosts)},
        }

    async def documents(self, workspace_id: str) -> None:
        """Write Mirage's ``/VFS.md`` and ``/SKILL.md`` in a workspace,
        which a clone or a load does not carry.

        Args:
            workspace_id (str): the workspace.
        """
        for kind, path in DOCUMENTS:
            response = await self.daemon.put(
                f"/v1/workspaces/{workspace_id}/{kind}-md",
                json={"path": path},
            )
            response.raise_for_status()

    def held(self, user: str, workspace_id: str, now: str | None) -> str:
        """Hold ``workspace_id`` as ``user``'s, started at ``now``.

        Args:
            user (str): who its CLIs act as.
            workspace_id (str): the workspace.
            now (str | None): the gateway's time it started at.
        """
        self.workspaces[user] = workspace_id
        if now is not None:
            started = datetime.fromisoformat(now).timestamp()
            self.started[user] = (started, time.monotonic())
        return workspace_id

    async def workspace(self, user: str) -> str:
        """The id of ``user``'s workspace, opened at its first call and
        moved onto the gateway's clock when it drifted off it.

        Args:
            user (str): who its CLIs act as.
        """
        async with self.opening:
            now = await self.gateway_time()
            held = self.workspaces.get(user)
            if held is None:
                workspace_id = f"vfs-{uuid.uuid4().hex[:16]}"
                response = await self.daemon.post(
                    "/v1/workspaces",
                    json={
                        "id": workspace_id,
                        "config": self.config(user, now),
                    },
                )
                response.raise_for_status()
                await self.documents(workspace_id)
                return self.held(user, workspace_id, now)
            if now is None or not self.drifted(user, now):
                return held
            workspace_id = f"vfs-{uuid.uuid4().hex[:16]}"
            response = await self.daemon.post(
                f"/v1/workspaces/{held}/clone",
                json={"id": workspace_id, "override": {"system_time": now}},
            )
            response.raise_for_status()
            await self.documents(workspace_id)
            await self.delete(held)
            return self.held(user, workspace_id, now)

    def drifted(self, user: str, now: str) -> bool:
        """Whether ``user``'s workspace clock reads more than a second off
        the gateway's, which a stopped, sped or moved clock does.

        Args:
            user (str): who its CLIs act as.
            now (str): the gateway's time.
        """
        started, at = self.started[user]
        shown = started + time.monotonic() - at
        return abs(datetime.fromisoformat(now).timestamp() - shown) > (
            DRIFT_SECONDS
        )

    async def run(self, workspace_id: str, command: str) -> dict:
        """One shell line in a workspace, as the daemon answers it.

        Args:
            workspace_id (str): the workspace.
            command (str): the line.
        """
        response = await self.daemon.post(
            f"/v1/workspaces/{workspace_id}/shell", json={"command": command}
        )
        response.raise_for_status()
        return response.json()

    async def read(self, workspace_id: str, path: str) -> bytes:
        """A file's bytes in a workspace.

        Args:
            workspace_id (str): the workspace.
            path (str): its absolute path.
        """
        response = await self.daemon.post(
            f"/v1/workspaces/{workspace_id}/vfs/read", json={"path": path}
        )
        response.raise_for_status()
        return base64.b64decode(response.json()["data"])

    @tool()
    async def shell(
        self, command: str, context: ToolContext
    ) -> CallToolResult:
        """Run a bash command line in the workspace. /VFS.md lists the
        mounts and /SKILL.md the CLIs: each agent-env env is a CLI of its
        name, and `<env> <tool> '<JSON arguments>'` calls one as you."""
        workspace_id = await self.workspace(self.user(context.caller.role))
        done = await self.run(workspace_id, command)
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
        workspace_id = await self.workspace(self.user())
        text = (await self.read(workspace_id, "/SKILL.md")).decode()
        description, body = frontmatter(text)
        lead = "Run these commands through this env's `shell` tool.\n\n"
        vfs = (await self.read(workspace_id, "/VFS.md")).decode()
        return description, lead + body, {"VFS.md": vfs}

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
                workspace_id = await self.workspace(user)
                path = "/" + marker["path"].lstrip("/")
                parent = path.rsplit("/", 1)[0] or "/"
                await self.run(workspace_id, f"mkdir -p {shlex.quote(parent)}")
                response = await self.daemon.post(
                    f"/v1/workspaces/{workspace_id}/vfs/write",
                    json={"path": path, "data": part.file.bytes},
                )
                response.raise_for_status()
            elif part.file.mimeType == SNAPSHOT:
                await self.load(user, base64.b64decode(part.file.bytes))

    async def load(self, user: str, tar: bytes) -> None:
        """Load a Mirage snapshot as ``user``'s workspace, on the
        gateway's clock, its CLIs given back the auth the snapshot
        redacted.

        Args:
            user (str): who its CLIs act as.
            tar (bytes): the snapshot.
        """
        async with self.opening:
            now = await self.gateway_time()
            workspace_id = f"vfs-{uuid.uuid4().hex[:16]}"
            clis = self.config(user, now)["clis"]
            override: dict = {"clis": clis}
            if now is not None:
                override["system_time"] = now
            request = {"id": workspace_id, "override": override}
            response = await self.daemon.post(
                "/v1/workspaces/load",
                files={
                    "request": (
                        "request.json",
                        json.dumps(request),
                        "application/json",
                    ),
                    "snapshot": ("snapshot.tar", tar, SNAPSHOT),
                },
            )
            response.raise_for_status()
            await self.documents(workspace_id)
            old = self.workspaces.get(user)
            if old is not None:
                await self.delete(old)
            self.held(user, workspace_id, now)

    @get_data
    async def get(self, paths: list[str] | None = None) -> list:
        """The files under ``paths`` as ``data-objects/v1`` file parts,
        or the whole workspace as a Mirage snapshot when none are named.

        Args:
            paths (list[str] | None): the paths, relative to ``/``.
        """
        workspace_id = await self.workspace(self.user())
        if not paths:
            response = await self.daemon.get(
                f"/v1/workspaces/{workspace_id}/snapshot"
            )
            response.raise_for_status()
            data = base64.b64encode(response.content).decode()
            snapshot = FileWithBytes(
                bytes=data, mimeType=SNAPSHOT, name="snapshot.tar"
            )
            return [FilePart(file=snapshot)]
        parts: list = []
        for path in paths:
            found = await self.run(
                workspace_id,
                f"find {shlex.quote('/' + path.lstrip('/'))} -type f",
            )
            for line in found["stdout"].splitlines():
                data = base64.b64encode(await self.read(workspace_id, line))
                parts.append(
                    FilePart(
                        file=FileWithBytes(bytes=data.decode()),
                        metadata={
                            DATA_OBJECTS_EXTENSION_URI: {
                                "path": line.lstrip("/")
                            }
                        },
                    )
                )
        return parts or [DataPart(data={})]

    async def delete(self, workspace_id: str) -> None:
        """Delete one workspace on the daemon; a gone one is fine.

        Args:
            workspace_id (str): the workspace.
        """
        response = await self.daemon.delete(f"/v1/workspaces/{workspace_id}")
        if response.status_code != 404:
            response.raise_for_status()

    @reset_data
    async def close(self) -> None:
        """Delete every workspace."""
        workspaces, self.workspaces = self.workspaces, {}
        self.started = {}
        for workspace_id in workspaces.values():
            await self.delete(workspace_id)


def parse_env(value: str) -> tuple[str, str]:
    """``NAME=URL`` as ``(name, url)``.

    Args:
        value (str): an env's name and its gateway's MCP endpoint.
    """
    name, sep, url = value.partition("=")
    if not sep or not name or not url:
        raise argparse.ArgumentTypeError(f"{value!r} is not NAME=URL")
    return name, url


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("envs", nargs="+", type=parse_env, metavar="NAME=URL")
    parser.add_argument("--daemon", default=DAEMON)
    args = parser.parse_args()
    token = os.environ.get("MIRAGE_AUTH_TOKEN")
    env = VFSEnvironment(dict(args.envs), args.daemon, token)
    try:
        env.serve()
    finally:
        for workspace_id in env.workspaces.values():
            httpx.delete(
                f"{args.daemon}/v1/workspaces/{workspace_id}",
                headers=env.daemon.headers,
            )


if __name__ == "__main__":
    main()
