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

from mirage.accessor.dropbox import DropboxAccessor
from mirage.core.dropbox.fs.readdir import (
    stat_from_entry,
)
from mirage.core.dropbox.paths import check_path, spelled_otherwise
from mirage.errors.fs import enoent
from mirage.types import FileStat, FileType, PathSpec


async def _stat_from_api(
    accessor: DropboxAccessor, path: PathSpec
) -> FileStat:
    # Each existing component must agree with the exact names of a listing.
    entry = await check_path(accessor, path)
    if entry is None or spelled_otherwise(path, entry):
        raise enoent(path.virtual)
    return stat_from_entry(entry)


async def stat(accessor: DropboxAccessor, path: PathSpec) -> FileStat:
    """What is at ``path``, asked by its Dropbox path.

    Args:
        accessor (DropboxAccessor): Dropbox accessor.
        path (PathSpec): the path.
    """
    if not path.vfs_path.strip("/"):
        return FileStat(name="/", type=FileType.DIRECTORY)
    return await _stat_from_api(accessor, path)
