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

from mirage.accessor.onenote import OneNoteAccessor, OneNoteConfig
from mirage.core.onenote.fs.read import read as _read
from mirage.core.onenote.fs.readdir import readdir as _readdir
from mirage.core.onenote.fs.stat import stat as _stat
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS

VFS_MD = """\
```text
{prefix}
  <notebook>/                    # a notebook, by its name
    <section>/
      <title>__<page-id>.html    # a page, as OneNote renders it
    <section group>/             # nested to any depth
      <section>/
        <title>__<page-id>.html
```

- `<notebook>`, `<section group>` and `<section>` are display names.
  When two siblings share a name, the later one carries `__<id>`, as
  does a name shaped like a page file (`<title>__<page-id>.html`).
- A page file is the HTML OneNote answers for the page: its `<title>`,
  its creation time in `<meta name="created">`, then its paragraphs,
  headings, lists, tables and links. A to-do item carries
  `data-tag="to-do"`, and `data-tag="to-do:completed"` once ticked.
- A section lists its pages flat, subpages beside their parent.
- `ls` a section for the names rather than building `<title>`; `grep -r`
  reads every page below a directory.
- The mount is read-only."""


class OneNoteVFS(BaseVFS):
    accessor: OneNoteAccessor
    name: str = VFSName.ONENOTE
    caches_reads: bool = True
    # An API-backed tree that changes rarely; a day-long index spares the
    # provider a full re-walk every 10 minutes. Mirrors the TypeScript
    # VFS.
    index_ttl: float = 86_400
    vfs_md: str = VFS_MD

    def __init__(self, config: OneNoteConfig) -> None:
        super().__init__()
        self.config = config
        self.accessor = OneNoteAccessor(self.config)

    async def readdir(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> list[FileStat] | DirListing:
        return await _readdir(self.accessor, path, entry)

    async def read(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> bytes:
        return await _read(self.accessor, path, entry)

    async def stat(
        self,
        path: PathSpec,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> FileStat:
        return await _stat(self.accessor, path, entry, parent)

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
