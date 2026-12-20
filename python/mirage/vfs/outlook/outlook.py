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

from mirage.accessor.outlook import OutlookAccessor, OutlookConfig
from mirage.core.outlook.fs.read import read as _read
from mirage.core.outlook.fs.readdir import readdir as _readdir
from mirage.core.outlook.fs.stat import stat as _stat
from mirage.core.outlook.scope import SEARCHABLE
from mirage.core.outlook.search import files_containing as _files_containing
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS

VFS_MD = """\
```text
{prefix}
  <folder>/                                  # Inbox, Sent Items, ...
    <child folder>/                          # nested to any depth
    <yyyy-mm-dd>/
      <subject>__<message-id>.outlook.json   # the email, body included
      <subject>__<message-id>/               # its attachments, if any
        <attachment-name>
```

- `<folder>` is an Outlook mail folder by its display name; a child
  folder sits inside its parent beside the day directories, and one
  named like a date carries `__<folder-id>`.
- `<yyyy-mm-dd>` is the UTC day the message was received. A folder
  lists its most recent messages; listing a day, or globbing one such
  as `2026-03-*`, queries only those days.
- `ls` a day directory for the names rather than building `<subject>`.
- A `.outlook.json` is Microsoft Graph's own message JSON: `.subject`,
  `.from.emailAddress`, `.toRecipients[]`, `.ccRecipients[]`,
  `.receivedDateTime`, `.body.content` (plain text), `.hasAttachments`,
  `.conversationId`. Read state, flags and categories are not in it.
- The sibling directory holds attachments only (`cat` one for its bytes)
  and is absent when there are none.
- The mount is read-only."""


class OutlookVFS(BaseVFS):
    accessor: OutlookAccessor
    name: str = VFSName.OUTLOOK
    caches_reads: bool = True
    # An API-backed tree that changes rarely; a day-long index spares the
    # provider a full re-walk every 10 minutes. Mirrors the TypeScript
    # VFS.
    index_ttl: float = 86_400
    vfs_md: str = VFS_MD
    search_needs_walk_limit: bool = True
    # The listing keeps each message's text; an attachment is read as usual.
    searchable = SEARCHABLE

    def __init__(self, config: OutlookConfig) -> None:
        super().__init__()
        self.config = config
        self.accessor = OutlookAccessor(
            self.config, lambda: self.walk_limit >= 0
        )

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

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        if self.walk_limit < 0:
            return None
        return await _files_containing(self.accessor, text, [path])

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
