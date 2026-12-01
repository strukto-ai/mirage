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
from urllib.parse import urlparse

from agentenv_protocol import ROLE_HEADER
from clock import GatewayClock
from daemon import Daemon


class Workspaces:
    """One Mirage workspace per user the CLIs act as, on the gateway's
    clock: RAM at ``/`` and each agent-env env an MCP CLI of its name
    that calls the gateway as that user, reaching the envs' hosts and
    nothing else.

    Args:
        envs (dict[str, str]): each env's name and its gateway's MCP
            endpoint.
        daemon (Daemon): the daemon they live on.
        clock (GatewayClock): the clock they follow.
    """

    def __init__(
        self, envs: dict[str, str], daemon: Daemon, clock: GatewayClock
    ) -> None:
        self.envs = envs
        self.daemon = daemon
        self.clock = clock
        self.held: dict[str, str] = {}
        self.marks: dict[str, tuple[float, float]] = {}
        self.lock = asyncio.Lock()

    def clis(self, user: str) -> dict:
        """The ``clis`` entries whose MCP CLIs call the gateway as
        ``user``.

        Args:
            user (str): the agent-env role they call as.
        """
        auth = {"type": "header", "name": ROLE_HEADER, "token": user}
        return {
            name: {
                "cli": "mcp",
                "machine": "in_process",
                "config": {"url": url, "auth": auth},
            }
            for name, url in self.envs.items()
        }

    def config(self, user: str, now: str | None) -> dict:
        """The config of ``user``'s workspace, starting at ``now``.

        Args:
            user (str): the agent-env role its CLIs call as.
            now (str | None): the gateway's time, None for the host's.
        """
        hosts = sorted({urlparse(url).hostname for url in self.envs.values()})
        config: dict = {
            "mounts": {"/": {"vfs": "ram", "mode": "write"}},
            "clis": self.clis(user),
            "network": {"allowed_domains": hosts},
        }
        if now is not None:
            config["system_time"] = now
        if self.clock.timezone is not None:
            config["env"] = {"TZ": self.clock.timezone}
        return config

    def hold(self, user: str, workspace_id: str, now: str | None) -> str:
        """Hold ``workspace_id`` as ``user``'s, started at ``now``.

        Args:
            user (str): who its CLIs act as.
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
            user (str): who its CLIs act as.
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
            moved = await self.daemon.clone(held, {"system_time": now})
            await self.daemon.delete(held)
            return self.hold(user, moved, now)

    async def load(self, user: str, tar: bytes) -> None:
        """Load a Mirage snapshot as ``user``'s workspace, on the
        gateway's clock, its CLIs given back the auth the snapshot
        redacted.

        Args:
            user (str): who its CLIs act as.
            tar (bytes): the snapshot.
        """
        async with self.lock:
            now = await self.clock.now()
            override: dict = {"clis": self.clis(user)}
            if now is not None:
                override["system_time"] = now
            loaded = await self.daemon.load(tar, override)
            old = self.held.get(user)
            if old is not None:
                await self.daemon.delete(old)
            self.hold(user, loaded, now)

    async def close(self) -> None:
        """Delete every workspace."""
        held, self.held, self.marks = self.held, {}, {}
        for workspace_id in held.values():
            await self.daemon.delete(workspace_id)
