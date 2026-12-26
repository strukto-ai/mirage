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

from typing import Any, Literal

from pydantic import ValidationError

from mirage.auth.input import validate_resolved_auth, vfs_input
from mirage.auth.types import Auth
from mirage.core.mcp.client import MCPClient
from mirage.core.mcp.config import MCPMountConfig
from mirage.core.mcp.constants import SKILLS_DIR
from mirage.core.mcp.fs.read import read as _read
from mirage.core.mcp.fs.readdir import readdir as _readdir
from mirage.core.mcp.fs.stat import stat as _stat
from mirage.secrets.summary import error_summary
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import VFS
from mirage.vfs.errors import VFSConfigError

VFS_MD = """\
```text
{prefix}
  resources/
    <scheme>/<authority>/<path>
  skills/
    <skill>/SKILL.md
```"""

SKILLS_VFS_MD = """\
```text
{prefix}
  <skill>/SKILL.md
```"""


class MCPVFS(VFS):
    """An MCP server's resources as read-only files: each one under
    ``resources/`` by its URI, and each skill (a ``skill://`` resource,
    or a file of a skill the server lists) under ``skills/``; with
    ``view: skills`` only the skills, at the mount's root. Every listing
    asks the server again; a read asks for the one URI its path names."""

    client: MCPClient
    name: str = VFSName.MCP
    vfs_md: str = VFS_MD

    def __init__(
        self,
        config: MCPMountConfig | None = None,
        *,
        url: str | None = None,
        auth: Auth | None = None,
        view: Literal["all", "skills"] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        """Construct offline with resolved credentials.

        Args:
            config (MCPMountConfig | None): prevalidated server settings.
            url (str | None): MCP endpoint when no config is supplied.
            auth (Auth | None): optional resolved HTTP or OAuth 2 credential.
            view (Literal["all", "skills"] | None): resources and skills
                by default, or skills alone.
            headers (dict[str, str] | None): extra request headers.
        """
        super().__init__()
        if config is not None and any(
            value is not None for value in (url, view, headers)
        ):
            raise VFSConfigError("mcp: give config or server settings")
        if config is None or auth is not None:
            fields: dict[str, Any] = (
                config.model_dump(exclude_none=True)
                if config is not None
                else {"url": url}
            )
            if view is not None:
                fields["view"] = view
            if headers is not None:
                fields["headers"] = headers
            if auth is not None:
                if "auth" in fields or "oauth" in fields:
                    raise VFSConfigError("mcp: give only one credential")
                fields = vfs_input("mcp", {**fields, "auth": auth})
                validate_resolved_auth("mcp", fields)
            try:
                config = MCPMountConfig.model_validate(fields)
            except ValidationError as exc:
                raise VFSConfigError(f"mcp: {error_summary(exc)}") from None
        self.config = config
        self.client = MCPClient(self.config)
        self.base: tuple[str, ...] = ()
        if config.view == "skills":
            self.base = (SKILLS_DIR,)
            self.vfs_md = SKILLS_VFS_MD

    async def readdir(self, path: PathSpec) -> list[FileStat] | DirListing:
        return await _readdir(self.client, path, self.base)

    async def read(self, path: PathSpec) -> bytes:
        return await _read(self.client, path, self.base)

    async def stat(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> FileStat:
        return await _stat(self.client, path, entry, self.base)

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
