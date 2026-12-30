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

from collections.abc import AsyncIterator, Sequence

from mirage.types import FileRead, FileStat, FileType, PathSpec
from mirage.vfs.base import VFS


class ReadsMany(VFS):
    name = "reads_many"

    def __init__(self, files: dict[str, bytes]) -> None:
        super().__init__()
        self.files = files
        self.asked = 0

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        return self.files[path.vfs_path][offset:][:size]

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead]:
        self.asked += 1

        async def rows() -> AsyncIterator[FileRead]:
            for path in paths:
                data = self.files[path.vfs_path]
                yield FileRead(
                    path,
                    data,
                    FileStat(
                        name=path.vfs_path,
                        type=FileType.FILE,
                        size=len(data),
                        fingerprint=f"v-{path.vfs_path}",
                        revision=f"r-{path.vfs_path}",
                    ),
                )

        return rows()
