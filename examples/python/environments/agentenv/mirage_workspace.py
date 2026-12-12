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
from collections.abc import Sequence
from urllib.parse import urlparse

import httpx
from agentenv_protocol import ROLE_HEADER
from clock import GatewayClock
from constants import GATEWAY, READ_TTL
from daemon import Daemon
from services import CLIS, GATEWAY_TOOLS, MOUNTED, NOT_OURS, account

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

    def clis(self, user: str) -> dict:
        """The ``clis`` entries: the gateway's MCP CLI, each tool a
        subcommand taking one option per argument, and the services' own
        CLIs, all calling as ``user``.

        Args:
            user (str): the agent-env role they call as.
        """
        auth = {"type": "header", "name": ROLE_HEADER, "token": user}
        config = {"url": self.gateway_url, "auth": auth}
        entry = {"cli": "mcp", "machine": "in_process"}
        own = {
            CLIS.get(name, name): {
                "cli": CLIS.get(name, name),
                "machine": "in_process",
                "config": account(name, user),
            }
            for name in self.services
        }
        if "gdrive" in self.services:
            # Most of the company's Drive is PDFs.
            own["pdftotext"] = {"cli": "pdftotext", "machine": "in_process"}
        return {GATEWAY: {**entry, "config": config}, **own}

    def mounts(self, user: str) -> dict:
        """The mounts of the services that have one, read as ``user``.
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
                "read": "bounded",
                "ttl": READ_TTL,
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
                **mounts,
            },
            "clis": self.clis(user),
            "network": {
                "allowed_domains": [
                    urlparse(self.gateway_url).hostname,
                    *self.services,
                ]
            },
        }
        if mounts:
            config["cache"] = {"type": "ram"}
        gateway = {
            command_word(name): "deny"
            for service in self.services
            for name in GATEWAY_TOOLS.get(service, ())
        }
        refused: dict = {GATEWAY: gateway} if gateway else {}
        if "gdrive" in self.services:
            refused["gws"] = dict.fromkeys(NOT_OURS, "deny")
        if refused:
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
        cloned onto the gateway's clock when it drifted off it.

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
            if now is None or (
                mark is not None and not self.clock.drifted(mark, now)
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
        """
        async with self.lock:
            now = await self.clock.now()
            override: dict = {
                "clis": self.clis(user),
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
