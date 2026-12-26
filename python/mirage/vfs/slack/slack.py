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
from mirage.core.slack.client import SlackClient
from mirage.core.slack.fs.read import batch_read as _batch_read
from mirage.core.slack.fs.read import follow as _follow
from mirage.core.slack.fs.read import read_range as _read_range
from mirage.core.slack.fs.read import read_stream as _read_stream
from mirage.core.slack.fs.readdir import readdir as _readdir
from mirage.core.slack.fs.stat import stat as _stat
from mirage.core.slack.search import files_containing as _files_containing
from mirage.core.time_range import TimeRange
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.vfs.base import VFS
from mirage.vfs.slack.config import SlackConfig
from mirage.vfs.types import ReadDirOptions

VFS_MD = """\
```text
{prefix}
  channels/
    <channel-name>__<channel-id>/
      <yyyy-mm-dd>/
        chat.jsonl              # messages for that date
        files/                  # attachments shared that day
          <name>__<F-id>.<ext>  # cat downloads the bytes
        threads/                # only on a day with threads
          <ts>.jsonl            # one thread, parent first
  dms/
    <user-name>__<dm-id>/
      <yyyy-mm-dd>/
        chat.jsonl
        files/
          <name>__<F-id>.<ext>
  users/
    <username>__<user-id>.json  # user profile
```

- A channel, DM or user name is `<display-name>__<id>`; only `/` becomes
  `∕` (U+2215). `ls` the parent for exact names and quote names with
  spaces.
- `chat.jsonl` holds one message per line (`.text`, `.user`, `.ts`,
  `.files`). `.user` is a user id (`U…`); match it against
  `users/<username>__<user-id>.json`.
- `chat.jsonl` holds a thread's reply only if it was also sent to the
  channel; a message with `.reply_count` has its thread in
  `threads/<ts>.jsonl`, under the parent's day. A time range keeps the
  threads whose parent it holds.
- Without `start_time`/`end_time`, a channel lists the 90 days up to its
  newest message; a date glob finds earlier days.
- Slack search can skip unrelated days and threads. Files under
  `files/` are always read."""


class SlackVFS(VFS):
    client: SlackClient
    name: str = VFSName.SLACK
    caches_reads: bool = True
    # Every stat carries an exact size: chat.jsonl and users/*.json are
    # rendered at readdir from payloads the listing fetched (users.list is
    # payload-identical to users.info, verified live), file blobs carry
    # Slack's upload byte count, and a thread, which its listing names
    # without reading, is read by its stat.
    sizes_always_known: bool = True
    vfs_md: str = VFS_MD
    whole_word_search: bool = True
    search_needs_walk_limit: bool = True

    reads_ranges: bool = True
    # Slack search names channel and DM days and threads; users and file
    # blobs are read as usual.
    searchable = (
        "channels/*/*/chat.jsonl",
        "channels/*/*/threads/*.jsonl",
        "dms/*/*/chat.jsonl",
        "dms/*/*/threads/*.jsonl",
    )

    def __init__(
        self, config: SlackConfig | None = None, *, auth: Auth | None = None
    ) -> None:
        super().__init__()
        if config is None or auth is not None:
            fields = (
                config.model_dump(exclude_none=True)
                if config is not None
                else {}
            )
            config = SlackConfig.model_validate(
                resolved_vfs_input("slack", {**fields, "auth": auth})
            )
        self.config = config
        self.client = SlackClient(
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

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        if (
            not whole_word
            or self.walk_limit < 0
            or not self.client.transport.search_available()
        ):
            return None
        return await _files_containing(self.client, text, [path])

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
