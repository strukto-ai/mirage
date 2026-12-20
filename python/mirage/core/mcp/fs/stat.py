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

from mirage.accessor.mcp import MCPAccessor
from mirage.core.mcp.fs.readdir import absent, parts_of, rows_of
from mirage.types import FileStat, FileType, PathSpec


async def stat(
    accessor: MCPAccessor,
    path: PathSpec,
    entry: FileStat | None = None,
    base: tuple[str, ...] = (),
) -> FileStat:
    """A path's row: the one its parent's listing handed in, else the
    one the server's resources make.

    Args:
        accessor (MCPAccessor): the mount's server.
        path (PathSpec): the path.
        entry (FileStat | None): the row the parent's listing gave it.
        base (tuple[str, ...]): the names of the mount's root.

    Raises:
        FileNotFoundError: no resource lies at or under the path.
        NotADirectoryError: a resource lies above the path.
    """
    if entry is not None:
        return entry
    parts = parts_of(path, base)
    if len(parts) == len(base):
        return FileStat(name="/", type=FileType.DIRECTORY)
    rows = await rows_of(accessor)
    row = rows.get(parts)
    if row is None:
        raise absent(rows, parts, path)
    return row
