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

from typing import Any

from mirage.accessor.mcp import MCPAccessor
from mirage.core.mcp.config import MCPMountConfig
from mirage.core.mcp.constants import SKILLS_DIR
from mirage.core.mcp.fs.read import read as _read
from mirage.core.mcp.fs.readdir import readdir as _readdir
from mirage.core.mcp.fs.stat import stat as _stat
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS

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


class MCPVFS(BaseVFS):
    """An MCP server's resources as read-only files: each one under
    ``resources/`` by its URI, and each skill (a ``skill://`` resource,
    or a file of a skill the server lists) under ``skills/``; with
    ``view: skills`` only the skills, at the mount's root. Every listing
    asks the server again; a read asks for the one URI its path names."""

    accessor: MCPAccessor
    name: str = VFSName.MCP
    vfs_md: str = VFS_MD

    def __init__(self, config: MCPMountConfig) -> None:
        super().__init__()
        self.config = config
        self.accessor = MCPAccessor(self.config)
        self.base: tuple[str, ...] = ()
        if config.view == "skills":
            self.base = (SKILLS_DIR,)
            self.vfs_md = SKILLS_VFS_MD

    async def readdir(self, path: PathSpec) -> list[FileStat] | DirListing:
        return await _readdir(self.accessor, path, self.base)

    async def read(self, path: PathSpec) -> bytes:
        return await _read(self.accessor, path, self.base)

    async def stat(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> FileStat:
        return await _stat(self.accessor, path, entry, self.base)

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
