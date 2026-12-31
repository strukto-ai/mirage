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

from collections.abc import AsyncIterator, Awaitable, Callable

from mirage.types import (
    FileEntry,
    FileSearchQuery,
    FileStat,
    FileType,
    PathSpec,
)
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.search_batch import (
    FileBatch,
)


class IndexedRAM(RAMVFS):
    search_covers_tree = True

    def __init__(self, hits: list[FileEntry]) -> None:
        super().__init__()
        self.hits = hits

        self.before_yield: Callable[[], Awaitable[None]] | None = None
        self.searches = 0

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry]:
        self.searches += 1
        return self.candidates()

    async def candidates(self) -> AsyncIterator[FileEntry]:
        if self.before_yield is not None:
            await self.before_yield()
        for entry in self.hits:
            yield entry


def hit(
    virtual: str, key: str, data: bytes = b"apple", revision: str | None = None
) -> FileEntry:
    return FileEntry(
        PathSpec.from_str_path(virtual, vfs_path=key),
        FileStat(
            name=key.rsplit("/", 1)[-1],
            type=FileType.FILE,
            size=len(data),
            revision=revision,
        ),
        data,
    )


async def search(ws: Workspace, scope: str) -> FileBatch:
    batch, _ = await ws.dispatch(
        "search_files",
        PathSpec.from_str_path(scope),
        query=FileSearchQuery(("apple",), False, False),
        inline_bytes=1024,
        prune=True,
    )
    assert isinstance(batch, FileBatch)
    return batch
