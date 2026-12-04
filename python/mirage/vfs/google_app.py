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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Generic, TypeVar

from mirage.accessor.google_api import GoogleApiAccessor
from mirage.core.google.client import TokenManager
from mirage.core.google.config import GoogleAppConfig
from mirage.core.google.events import app_delta_hook
from mirage.core.google.search import files_containing
from mirage.events.base import DeltaHook
from mirage.types import DirListing, FileStat, PathSpec
from mirage.vfs.base import BaseVFS

_A = TypeVar("_A", bound=GoogleApiAccessor)
_C = TypeVar("_C", bound=GoogleAppConfig)


@dataclass(frozen=True, slots=True)
class GoogleApp(Generic[_A]):
    mime: str
    vocabulary: frozenset[str]
    make_filename: Callable[[str, str, str], str]
    readdir: Callable[[_A, PathSpec], Awaitable[list[FileStat] | DirListing]]
    stat: Callable[[_A, PathSpec], Awaitable[FileStat]]
    unlink: Callable[[_A, PathSpec, FileStat | None], Awaitable[None]]
    rename: Callable[
        [_A, PathSpec, PathSpec, FileStat | None], Awaitable[None]
    ]


class GoogleAppVFS(BaseVFS, Generic[_A, _C]):
    """The owned/shared Drive tree behind a Docs, Sheets or Slides mount."""

    app: GoogleApp[_A]
    accessor: _A
    caches_reads: bool = True
    index_ttl: float = 86_400
    read_revalidatable: bool = True
    whole_word_search: bool = True
    search_needs_walk_limit: bool = True

    def __init__(self, config: _C, accessor: type[_A]) -> None:
        super().__init__()
        self.config = config
        self.accessor = accessor(config, TokenManager(config))

    async def readdir(self, path: PathSpec) -> list[FileStat] | DirListing:
        return await self.app.readdir(self.accessor, path)

    async def stat(self, path: PathSpec) -> FileStat:
        return await self.app.stat(self.accessor, path)

    async def unlink(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> None:
        await self.app.unlink(self.accessor, path, entry)

    async def rename(
        self, src: PathSpec, dst: PathSpec, entry: FileStat | None = None
    ) -> None:
        await self.app.rename(self.accessor, src, dst, entry)

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        if not whole_word or self.walk_limit < 0:
            return None
        app = self.app
        return await files_containing(
            self.accessor, app.readdir, app.mime, app.vocabulary, text, [path]
        )

    def delta_hook(self) -> DeltaHook:
        return app_delta_hook(
            self.accessor, self.app.mime, self.app.make_filename
        )

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
