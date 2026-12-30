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
import logging
import os
from collections.abc import Sequence
from urllib.parse import urlparse

import httpx
from agentenv_protocol import ROLE_HEADER
from clock import GatewayClock
from constants import GATEWAY, HTTP_CLIENTS, READ_TTL
from daemon import Daemon
from services import (
    CLIS,
    GATEWAY_KEPT,
    GATEWAY_TOOLS,
    HOSTS,
    MOUNTED,
    MOUNTED_READS,
    MOUNTED_TOOLS,
    NOT_OURS,
    WALK_LIMITS,
    account,
)

logger = logging.getLogger(__name__)


def command_word(tool: str) -> str:
    """The subcommand an MCP CLI makes of a tool, as Mirage names it.

    Args:
        tool (str): the tool's MCP name.
    """
    return tool.replace("_", "-")


class MirageWorkspace:
    """One Mirage workspace per user the gateway's tools are called as,
    on the gateway's clock: RAM at ``/`` and each of the gateway's tools
    a command that calls it as that user, reaching its host and nothing
    else. A service on Mirage's mock is there as its own CLI and, where
    Mirage has one, a mount instead: its gateway tools' commands are
    refused.

    Args:
        gateway_url (str): the env gateway's MCP endpoint.
        daemon (Daemon): the daemon the workspaces live on.
        clock (GatewayClock): the clock they follow.
        services (Sequence[str]): the services on Mirage's mocks.
    """

    def __init__(
        self,
        gateway_url: str,
        daemon: Daemon,
        clock: GatewayClock,
        services: Sequence[str] = (),
    ) -> None:
        self.gateway_url = gateway_url
        self.daemon = daemon
        self.clock = clock
        self.services = services
        self.held: dict[str, str] = {}
        self.marks: dict[str, tuple[float, float]] = {}
        self.stale: set[str] = set()
        self.lock = asyncio.Lock()

    def tools(self, user: str) -> dict:
        """Register the gateway and service tools for one user.

        Args:
            user (str): the agent-env role they call as.
        """
        gateway = {
            "source": {"mcp": self.gateway_url},
            "config": {
                "auth": {"type": "header", "name": ROLE_HEADER, "token": user},
            },
            "interfaces": {"cli": True, "mcp": False},
        }
        tools = {GATEWAY: gateway}
        for name in self.services:
            cli = CLIS.get(name, name)
            # Drive's address passes on what a Gmail or Calendar env answers.
            at = "gdrive" if cli == "gws" else name
            tools[cli] = {"source": {"cli": cli}, "config": account(at, user)}
        if "gdrive" in self.services:
            # Most of the company's Drive is PDFs.
            tools["pdftotext"] = {"source": {"cli": "pdftotext"}}
        return tools

    def mounts(self, user: str) -> dict:
        """The mounts of the services that have one, read as ``user`` and
        written through their CLIs alone.
        Each keeps what it read for a second at most: the colleagues, the
        scripted events and the judges write to the same mocks through the
        gateway, past this workspace, so a file or listing kept longer
        could be stale. None of the mocks stamps the content token
        ``read: fresh`` checks against.

        Args:
            user (str): the user.
        """
        return {
            f"/{name}": {
                "vfs": name,
                "config": account(name, user),
                "mode": "read",
                "read": "bounded",
                "ttl": READ_TTL,
                **(
                    {"command_limits": {"@all": {"walk_limit": limit}}}
                    if (limit := WALK_LIMITS.get(name))
                    else {}
                ),
            }
            for name in self.services
            if name in MOUNTED
        }

    def config(self, user: str, now: str | None) -> dict:
        """The config of ``user``'s workspace, starting at ``now``.

        Args:
            user (str): the agent-env role its CLI calls as.
            now (str | None): the gateway's time, None for the host's.
        """
        mounts = self.mounts(user)
        config: dict = {
            "mounts": {
                "/": {"vfs": "ram", "mode": "write"},
                "/tmp": {"vfs": "ram", "mode": "write"},
                **mounts,
            },
            "tools": self.tools(user),
            "network": {
                "allowed_domains": [
                    urlparse(self.gateway_url).hostname,
                    *dict.fromkeys(
                        HOSTS.get(name, name) for name in self.services
                    ),
                ]
            },
        }
        if mounts:
            config["cache"] = {"type": "ram"}
        if os.environ.get("MIRAGE_QUICKJS_HOME"):
            config["machines"] = {
                "js": {"provider": "in_process", "runtime": "quickjs"}
            }
            # Mirage offers code_execute only where a mount may execute.
            config["mounts"]["/"]["mode"] = "exec"
        gateway = {
            command_word(name): {
                "decision": "deny",
                "reason": f"use the {CLIS.get(service, service)} command",
            }
            for service in self.services
            for name in GATEWAY_TOOLS.get(service, ())
            if name not in GATEWAY_KEPT
        }
        for service in self.services:
            for name, refusal in MOUNTED_TOOLS.get(service, {}).items():
                gateway[command_word(name)] = refusal
        # The gateway and the mocks take any caller at its word.
        refused: dict = dict.fromkeys(HTTP_CLIENTS, "deny")
        if gateway:
            refused[GATEWAY] = gateway
        for name in self.services:
            if name in MOUNTED_READS:
                refused.setdefault(CLIS.get(name, name), {}).update(
                    MOUNTED_READS[name]
                )
        if "gdrive" in self.services:
            refused["gws"].update(
                (name, "deny")
                for name, service in NOT_OURS.items()
                if service not in self.services
            )
        config["profiles"] = {"default": {"commands": refused}}
        if now is not None:
            config["system_time"] = now
        if self.clock.timezone is not None:
            config["env"] = {"TZ": self.clock.timezone}
        return config

    def hold(self, user: str, workspace_id: str, now: str | None) -> str:
        """Hold ``workspace_id`` as ``user``'s, started at ``now``.

        Args:
            user (str): who its CLI calls as.
            workspace_id (str): the workspace.
            now (str | None): the gateway's time it started at.
        """
        self.held[user] = workspace_id
        if now is not None:
            self.marks[user] = self.clock.mark(now)
        return workspace_id

    async def get(self, user: str) -> str:
        """The id of ``user``'s workspace, created at its first call and
        cloned onto the gateway's clock when it drifted off it. In Code
        Mode it is kept, its clock behind a gateway's that moved: a clone
        has no machines, so it would lose ``code_execute``.

        Args:
            user (str): who its CLI calls as.
        """
        async with self.lock:
            now = await self.clock.now()
            held = self.held.get(user)
            if held is None:
                created = await self.daemon.create(self.config(user, now))
                return self.hold(user, created, now)
            mark = self.marks.get(user)
            if (
                now is None
                or os.environ.get("MIRAGE_QUICKJS_HOME")
                or (mark is not None and not self.clock.drifted(mark, now))
            ):
                return held
            # Mounts of its own: the workspace it is cloned from is deleted.
            override = {"system_time": now, "mounts": self.mounts(user)}
            moved = await self.daemon.clone(held, override)
            self.hold(user, moved, now)
            await self.drop(held)
            return moved

    async def drop(self, workspace_id: str) -> None:
        """Delete a workspace another has replaced; one the daemon did not
        delete is deleted again at ``close``.

        Args:
            workspace_id (str): the workspace.
        """
        try:
            await self.daemon.delete(workspace_id)
        except httpx.HTTPError as exc:
            logger.debug(
                "workspace %s stays for close (%s)", workspace_id, exc
            )
            self.stale.add(workspace_id)

    async def load(self, user: str, tar: bytes) -> None:
        """Load a Mirage snapshot as ``user``'s workspace, on the
        gateway's clock, its CLI given back the auth the snapshot
        redacted.

        Args:
            user (str): who its CLI calls as.
            tar (bytes): the snapshot.

        Raises:
            ValueError: in Code Mode, whose machine a snapshot leaves out.
        """
        if os.environ.get("MIRAGE_QUICKJS_HOME"):
            raise ValueError(
                "a snapshot has no machines, so it would lose code_execute"
            )
        async with self.lock:
            now = await self.clock.now()
            override: dict = {
                "tools": self.tools(user),
                "mounts": self.mounts(user),
            }
            if now is not None:
                override["system_time"] = now
            loaded = await self.daemon.load(tar, override)
            old = self.held.get(user)
            self.hold(user, loaded, now)
            if old is not None:
                await self.drop(old)

    async def close(self) -> None:
        """Delete every workspace, after any clone or load under way. One
        the daemon did not delete stays for the next ``close``, which tries
        every other first, and the first failure is raised."""
        async with self.lock:
            pending = [*self.held.values(), *self.stale]
            self.held, self.marks, self.stale = {}, {}, set()
            failed: httpx.HTTPError | None = None
            for workspace_id in pending:
                try:
                    await self.daemon.delete(workspace_id)
                except httpx.HTTPError as exc:
                    self.stale.add(workspace_id)
                    failed = failed or exc
            if failed is not None:
                raise failed
