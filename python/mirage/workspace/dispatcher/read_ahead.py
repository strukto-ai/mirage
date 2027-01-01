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

import functools
from collections.abc import Awaitable

from mirage.cache.errors import Unshared
from mirage.cache.manager import CacheManager
from mirage.concurrency.limiter import ConcurrencyLimiter
from mirage.types import FileStat, FileType, PathSpec
from mirage.workspace.mount import MountEntry
from mirage.workspace.planner.constants import READ_AHEAD_BYTES


def fits_read_ahead(entry: FileStat | None, batched: bool) -> bool:
    """Whether a read-ahead fetches a retained entry: a file its listing
    sizes within ``READ_AHEAD_BYTES``, and where
    the store reads a batch, also a file the listing does not size.

    Args:
        entry (FileStat | None): the retained index row, if any.
        batched (bool): whether the store reads a batch.
    """
    if entry is not None and entry.type is FileType.DIRECTORY:
        return False
    if entry is None or entry.size is None:
        return batched
    return entry.size <= READ_AHEAD_BYTES


async def answered(
    batch: Awaitable[dict[str, bytes]], virtual: str
) -> bytes | None:
    """The bytes a batch read answered for ``virtual``, None when it left
    the file out. A failed batch is ``Unshared``: a read of the file that
    joined the read-ahead fetches its own, since the file's own read can
    succeed where the batch failed.

    Args:
        batch (Awaitable[dict[str, bytes]]): the batch read, shared by
            every file it was asked for.
        virtual (str): the file's virtual path.
    """
    try:
        answers = await batch
    except Exception as exc:
        raise Unshared(f"read-ahead batch failed: {exc}") from exc
    return answers.get(virtual)


async def fill_alone(
    manager: CacheManager,
    mount: MountEntry,
    path: PathSpec,
    limiter: ConcurrencyLimiter,
) -> None:
    """Warm the read cache with one file's own read, holding a permit of
    the mount's ``limiter`` while it reads.

    Args:
        manager (CacheManager): the mount's cache.
        mount (MountEntry): the mount serving the file.
        path (PathSpec): the file.
        limiter (ConcurrencyLimiter): how many such reads run at once.
    """
    async with limiter.acquire():
        await manager.fill(
            path,
            functools.partial(mount.call, "read", path.virtual),
            ahead=True,
        )
