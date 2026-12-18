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

from collections.abc import AsyncIterator

from mirage.types import FileStat, FileType, PathSpec


class Growing:
    """A fake mount whose files the test grows between polls."""

    def __init__(
        self, data: dict[str, bytes | None], sized: bool = True
    ) -> None:
        # A None entry is a directory.
        self.data = data
        self.sized = sized
        self.whole_reads = 0
        self.ranged = 0
        self.windows: list[int | None] = []

    async def stat(self, p: PathSpec) -> FileStat:
        if p.virtual not in self.data:
            raise FileNotFoundError(p.virtual)
        body = self.data[p.virtual]
        if body is None:
            return FileStat(
                name=p.virtual.rsplit("/", 1)[-1], type=FileType.DIRECTORY
            )
        return FileStat(
            name=p.virtual.rsplit("/", 1)[-1],
            size=len(body) if self.sized else None,
            type=FileType.FILE,
        )

    async def read(self, p: PathSpec) -> bytes:
        self.whole_reads += 1
        return self.data[p.virtual]

    async def read_range(
        self, p: PathSpec, offset: int, size: int | None
    ) -> AsyncIterator[bytes]:
        self.windows.append(size)
        end = None if size is None else offset + size
        window = self.data[p.virtual][offset:end]
        self.ranged += len(window)
        yield window
