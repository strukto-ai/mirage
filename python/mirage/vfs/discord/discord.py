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
from typing import Any

from mirage.auth.input import resolved_vfs_input
from mirage.auth.types import Auth
from mirage.core.discord.client import DiscordClient
from mirage.core.discord.fs.read import batch_read as _batch_read
from mirage.core.discord.fs.read import follow as _follow
from mirage.core.discord.fs.read import read_range as _read_range
from mirage.core.discord.fs.read import read_stream as _read_stream
from mirage.core.discord.fs.readdir import readdir as _readdir
from mirage.core.discord.fs.stat import stat as _stat
from mirage.core.time_range import TimeRange
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import VFS
from mirage.vfs.discord.config import DiscordConfig
from mirage.vfs.types import ReadDirOptions

VFS_MD = """\
```text
{prefix}
  <guild-name>__<guild-id>/
    channels/
      <channel-name>__<channel-id>/
        <yyyy-mm-dd>/
          chat.jsonl                # messages for that date
          files/                    # attachments shared that day
            <name>__<att-id>.<ext>  # cat downloads it from Discord's CDN
    members/
      <username>__<user-id>.json    # member profile
```

- A guild, channel, member or attachment name is `<display-name>__<id>`;
  only `/` becomes `∕` (U+2215). `ls` the parent for exact names and
  quote names with spaces.
- `chat.jsonl` holds one message per line (`.content`,
  `.author.username`, `.attachments`).
- Without `start_time`/`end_time`, a channel lists the 30 days up to its
  newest message; a date glob finds earlier days.
- `grep -r` on a channel reads every listed day, attachments included;
  they download from the CDN and binary ones produce noise."""


class DiscordVFS(VFS):
    client: DiscordClient
    name: str = VFSName.DISCORD
    caches_reads: bool = True
    # Every listed file carries an exact size: chat.jsonl and members/*.json
    # are rendered at readdir from payloads the listing already fetched, and
    # attachments carry Discord's CDN byte count.
    sizes_always_known: bool = True
    vfs_md: str = VFS_MD

    reads_ranges: bool = True

    def __init__(
        self, config: DiscordConfig | None = None, *, auth: Auth | None = None
    ) -> None:
        super().__init__()
        if config is None or auth is not None:
            fields = (
                config.model_dump(exclude_none=True)
                if config is not None
                else {}
            )
            config = DiscordConfig.model_validate(
                resolved_vfs_input("discord", {**fields, "auth": auth})
            )
        self.config = config
        self.client = DiscordClient(
            self.config,
            TimeRange.from_strings(config.start_time, config.end_time),
        )
        self.vfs_md = VFS_MD + self.client.time_range.vfs_md()

    async def readdir(
        self,
        path: PathSpec,
        entry: FileStat | None = None,
        *,
        options: ReadDirOptions = ReadDirOptions(),
    ) -> list[FileStat] | DirListing:
        return await _readdir(self.client, path, entry, limit=options.limit)

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> ByteSource:
        if not offset and size is None:
            return _read_stream(self.client, path, entry, parent)
        return await _read_range(
            self.client, path, offset, size, entry, parent
        )

    async def batch_read(
        self,
        paths: list[PathSpec],
        limit: int,
        entries: list[FileStat | None] | None = None,
        parents: list[FileStat | None] | None = None,
    ) -> dict[str, bytes]:
        unknown: list[FileStat | None] = [None] * len(paths)
        return await _batch_read(
            self.client, paths, limit, entries or unknown, parents or unknown
        )

    async def follow(
        self,
        path: PathSpec,
        n: int,
        interval: float,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> AsyncIterator[bytes] | None:
        return await _follow(
            self.client, path, n, interval, entry=entry, parent=parent
        )

    async def stat(
        self,
        path: PathSpec,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> FileStat:
        return await _stat(self.client, path, entry, parent)

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
