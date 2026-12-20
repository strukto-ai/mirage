from collections.abc import Sequence
from typing import Any

from mirage.accessor.wandb import WandbAccessor
from mirage.cache.index import IndexCacheStore
from mirage.core.wandb.config import WandbConfig
from mirage.core.wandb.fs.read import first_lines as _first_lines
from mirage.core.wandb.fs.read import read_many, read_stream
from mirage.core.wandb.fs.readdir import readdir
from mirage.core.wandb.fs.stat import stat
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileRead, FileStat, PathSpec, VFSName
from mirage.vfs.base import BaseVFS
from mirage.vfs.types import BatchStream, ReadDirOptions

VFS_MD = """\
```text
{prefix}
  <entity>/
    <project>/
      <run-id>/
        run.json
        config.json
        summary.json
        history.jsonl
        files/
```

- Read only; only configured entities are visible. Run ids are stable,
  display names may repeat.
- `run.json` holds identity, creator, sweep, group, tags, timestamps,
  notes and system metrics; its `read_only` is W&B's permission, not the
  mount mode.
- `history.jsonl` holds unsampled rows in logged order. A full read
  fails if the last step falls outside the configured range. A short
  preview can still succeed within that range.
- `summary.json` holds stored values, not history maxima.
- `files/` keeps run-relative paths; `files/wandb-metadata.json`
  describes the machine and environment."""


class WandbVFS(BaseVFS):
    accessor: WandbAccessor
    name: str = VFSName.WANDB
    vfs_md: str = VFS_MD

    def __init__(self, config: WandbConfig) -> None:
        super().__init__()
        self.config = config
        self.accessor = WandbAccessor(config)

    async def readdir(
        self,
        path: PathSpec,
        index: IndexCacheStore | None = None,
        *,
        options: ReadDirOptions = ReadDirOptions(),
    ) -> list[FileStat] | DirListing:
        return await readdir(self.accessor, path, index, options.limit)

    async def read(self, path: PathSpec) -> ByteSource:
        return read_stream(self.accessor, path)

    async def first_lines(self, path: PathSpec, n: int) -> bytes | None:
        return await _first_lines(self.accessor, path, n)

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        inline_bytes: int | None = None,
    ) -> BatchStream[FileRead]:
        if first_lines is not None or last_lines is not None:
            return None
        return read_many(self.accessor, paths, inline_bytes)

    async def stat(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> FileStat:
        return await stat(self.accessor, path, entry)

    def get_state(self) -> dict[str, Any]:
        return self.config_state(self.config)
