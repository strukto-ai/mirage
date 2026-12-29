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
import json
import logging
import os
import re
import secrets
import subprocess
import tempfile
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager

import anyio
import httpx
from constants import (
    DAEMON_PORT,
    DOCUMENTS,
    SNAPSHOT,
    STARTUP_SECONDS,
    STOP_SECONDS,
)

logger = logging.getLogger(__name__)

# What the daemon says of a program ahead of the output it collects.
CELL = re.compile(
    r"\AScript (?:running with cell ID \S+|completed|failed|terminated)\n"
)


class Daemon:
    """The Mirage daemon the workspaces live on, through its HTTP API.

    Args:
        url (str): the daemon's address.
        token (str | None): its bearer token.
    """

    def __init__(self, url: str, token: str | None = None) -> None:
        self.url = url
        self.headers = {"Authorization": f"Bearer {token}"} if token else {}
        self.http = httpx.AsyncClient(
            base_url=url, headers=self.headers, timeout=None
        )

    @classmethod
    @contextmanager
    def spawn(
        cls,
        python: str,
        port: int = DAEMON_PORT,
        ssh_port: int | None = None,
        authorized_keys: str | None = None,
        host_key: str | None = None,
    ) -> Iterator["Daemon"]:
        """Run a Mirage daemon on a loopback ``port`` while the context
        lasts, in a home and with a token of its own. It never exits
        idle: ``data/reset`` deletes every workspace, and the next task
        still needs it.

        Args:
            python (str): a Python with ``mirage-ai``.
            port (int): the port it listens on.
            ssh_port (int | None): where it also serves SSH, on every
                interface, a workspace's id as the login name; unset,
                it serves none.
            authorized_keys (str | None): the file of public keys its
                SSH server takes.
            host_key (str | None): the private host key its SSH server
                answers with; unset, it mints one in its home.
        """
        token = secrets.token_hex(16)
        url = f"http://127.0.0.1:{port}"
        ssh = (
            {}
            if ssh_port is None
            else {
                "MIRAGE_SSH_PORT": str(ssh_port),
                "MIRAGE_SSH_HOST": "0.0.0.0",
                "MIRAGE_SSH_AUTHORIZED_KEYS": authorized_keys or "",
                **(
                    {"MIRAGE_SSH_HOST_KEY_FILE": host_key}
                    if host_key is not None
                    else {}
                ),
            }
        )
        with tempfile.TemporaryDirectory(prefix="mirage-") as home:
            process = subprocess.Popen(
                [
                    python,
                    "-m",
                    "uvicorn",
                    "mirage.server.daemon:app",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(port),
                    "--log-level",
                    "warning",
                ],
                env={
                    **os.environ,
                    "MIRAGE_HOME": home,
                    "MIRAGE_AUTH_TOKEN": token,
                    "MIRAGE_IDLE_GRACE_SECONDS": "inf",
                    **ssh,
                },
            )
            try:
                deadline = time.monotonic() + STARTUP_SECONDS
                while not cls.healthy(url):
                    if (
                        process.poll() is not None
                        or time.monotonic() > deadline
                    ):
                        raise RuntimeError(
                            f"no Mirage daemon answered at {url}"
                        )
                    time.sleep(0.2)
                yield cls(url, token)
            finally:
                process.terminate()
                process.wait()

    @staticmethod
    def healthy(url: str) -> bool:
        """Whether the daemon at ``url`` answers ``/v1/health``.

        Args:
            url (str): the daemon's address.
        """
        try:
            return httpx.get(f"{url}/v1/health").is_success
        except httpx.TransportError as exc:
            logger.debug("no Mirage daemon answered at %s yet (%s)", url, exc)
            return False

    @staticmethod
    def new_id() -> str:
        """A fresh workspace id."""
        return f"vfs-{uuid.uuid4().hex[:16]}"

    async def create(self, config: dict) -> str:
        """Create a workspace from ``config``, with Mirage's documents.

        Args:
            config (dict): the workspace config.
        """
        workspace_id = self.new_id()
        response = await self.http.post(
            "/v1/workspaces", json={"id": workspace_id, "config": config}
        )
        response.raise_for_status()
        await self.expose_documents(workspace_id)
        return workspace_id

    async def clone(self, source: str, override: dict) -> str:
        """Clone ``source`` under ``override``, with Mirage's documents.

        Args:
            source (str): the workspace to clone.
            override (dict): the partial config the clone takes.
        """
        workspace_id = self.new_id()
        response = await self.http.post(
            f"/v1/workspaces/{source}/clone",
            json={"id": workspace_id, "override": override},
        )
        response.raise_for_status()
        await self.expose_documents(workspace_id)
        return workspace_id

    async def load(self, tar: bytes, override: dict) -> str:
        """Load a snapshot under ``override``, with Mirage's documents.

        Args:
            tar (bytes): the snapshot.
            override (dict): the partial config the load takes.
        """
        workspace_id = self.new_id()
        request = {"id": workspace_id, "override": override}
        response = await self.http.post(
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
        await self.expose_documents(workspace_id)
        return workspace_id

    async def expose_documents(self, workspace_id: str) -> None:
        """Expose Mirage's ``/VFS.md`` and ``/SKILL.md`` as live files in
        a workspace, which a clone or a load does not carry.

        Args:
            workspace_id (str): the workspace.
        """
        for kind, path in DOCUMENTS:
            response = await self.http.put(
                f"/v1/workspaces/{workspace_id}/{kind}-md",
                json={"path": path},
            )
            response.raise_for_status()

    async def document(self, workspace_id: str, kind: str) -> str:
        """A workspace's Mirage document, ``vfs`` or ``skill``.

        Args:
            workspace_id (str): the workspace.
            kind (str): the document.
        """
        response = await self.http.get(
            f"/v1/workspaces/{workspace_id}/{kind}-md"
        )
        response.raise_for_status()
        return response.text

    async def ran(self, workspace_id: str) -> int:
        """How many lines a workspace has run.

        Args:
            workspace_id (str): the workspace.
        """
        response = await self.http.get(
            f"/v1/workspaces/{workspace_id}", params={"verbose": True}
        )
        response.raise_for_status()
        return response.json()["internals"]["history_length"]

    async def shell(self, workspace_id: str, command: str) -> dict:
        """One shell line in a workspace, as the daemon answers it.

        Args:
            workspace_id (str): the workspace.
            command (str): the line.
        """
        response = await self.http.post(
            f"/v1/workspaces/{workspace_id}/shell", json={"command": command}
        )
        response.raise_for_status()
        return response.json()

    async def code_execute(self, workspace_id: str, code: str) -> dict:
        """One Code Mode program in a workspace, as the daemon answers it
        once it ends.

        Args:
            workspace_id (str): the workspace.
            code (str): the JavaScript program.
        """
        done = await self.call(workspace_id, "code_execute", {"code": code})
        said = []
        while cell := done.get("cell_id"):
            said.append(CELL.sub("", done["text"]))
            try:
                done = await self.call(
                    workspace_id, "code_wait", {"cell_id": cell}
                )
            except (asyncio.CancelledError, httpx.HTTPError, ValueError):
                await self.stop(workspace_id, cell)
                raise
        if said:
            done["text"] = "".join(said) + CELL.sub("", done["text"])
        return done

    async def stop(self, workspace_id: str, cell: str) -> None:
        """End a Code Mode program no one waits for any more. One the
        daemon does not end in time is left to it.

        Args:
            workspace_id (str): the workspace.
            cell (str): the program's ID.
        """
        with anyio.move_on_after(STOP_SECONDS, shield=True):
            try:
                await self.call(
                    workspace_id,
                    "code_wait",
                    {"cell_id": cell, "terminate": True},
                )
            except (httpx.HTTPError, ValueError) as exc:
                logger.debug("program %s was not stopped (%s)", cell, exc)

    async def call(
        self, workspace_id: str, name: str, arguments: dict
    ) -> dict:
        """One call of a workspace's tool, as the daemon answers it.

        Args:
            workspace_id (str): the workspace.
            name (str): the tool.
            arguments (dict): what it takes.
        """
        response = await self.http.post(
            f"/v1/workspaces/{workspace_id}/tools/call",
            json={"name": name, "arguments": arguments},
        )
        response.raise_for_status()
        return response.json()

    async def read(self, workspace_id: str, path: str) -> bytes:
        """A file's bytes in a workspace.

        Args:
            workspace_id (str): the workspace.
            path (str): its absolute path.
        """
        response = await self.http.post(
            f"/v1/workspaces/{workspace_id}/vfs/read", json={"path": path}
        )
        response.raise_for_status()
        return base64.b64decode(response.json()["data"])

    async def write(self, workspace_id: str, path: str, data: str) -> None:
        """Write a file in a workspace.

        Args:
            workspace_id (str): the workspace.
            path (str): its absolute path, whose parent exists.
            data (str): its bytes, base64.
        """
        response = await self.http.post(
            f"/v1/workspaces/{workspace_id}/vfs/write",
            json={"path": path, "data": data},
        )
        response.raise_for_status()

    async def snapshot(self, workspace_id: str) -> bytes:
        """A workspace's Mirage snapshot, a tar.

        Args:
            workspace_id (str): the workspace.
        """
        response = await self.http.get(
            f"/v1/workspaces/{workspace_id}/snapshot"
        )
        response.raise_for_status()
        return response.content

    async def delete(self, workspace_id: str) -> None:
        """Delete a workspace; a gone one is fine.

        Args:
            workspace_id (str): the workspace.
        """
        response = await self.http.delete(f"/v1/workspaces/{workspace_id}")
        if response.status_code != 404:
            response.raise_for_status()
