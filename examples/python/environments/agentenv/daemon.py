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
import json
import uuid

import httpx
from constants import DOCUMENTS, SNAPSHOT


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
        await self.documents(workspace_id)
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
        await self.documents(workspace_id)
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
        await self.documents(workspace_id)
        return workspace_id

    async def documents(self, workspace_id: str) -> None:
        """Write Mirage's ``/VFS.md`` and ``/SKILL.md`` in a workspace,
        which a clone or a load does not carry.

        Args:
            workspace_id (str): the workspace.
        """
        for kind, path in DOCUMENTS:
            response = await self.http.put(
                f"/v1/workspaces/{workspace_id}/{kind}-md",
                json={"path": path},
            )
            response.raise_for_status()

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
