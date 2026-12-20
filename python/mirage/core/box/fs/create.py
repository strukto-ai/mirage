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

from mirage.accessor.box import BoxAccessor
from mirage.core.box.fs.write import write
from mirage.types import FileStat, PathSpec


async def create(
    accessor: BoxAccessor,
    path: PathSpec,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> FileStat | None:
    # touch: create an empty file when absent. Box has no mtime-only API,
    # so touching an existing file is a no-op rather than a truncation.
    if entry is not None:
        return None
    return await write(accessor, path, b"", parent=parent)
