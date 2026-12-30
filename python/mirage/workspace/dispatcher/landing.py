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

import asyncio
from collections.abc import Awaitable, Iterable
from enum import Enum

from mirage.cache.staged.types import StagedFile
from mirage.errors.fs import edquot
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource
from mirage.types import PathSpec
from mirage.workspace.mount import MountEntry


class _Unheld(Enum):
    """A call a staged unit's stage leaves to the store."""

    UNHELD = "unheld"


UNHELD = _Unheld.UNHELD


async def collected(data: ByteSource, limit: int, path: PathSpec) -> bytes:
    """A streamed write's bytes, whole, for a unit to hold: a stream
    longer than every unit may hold together refuses the write with
    EDQUOT before the rest is read. Each chunk is copied as it comes, so a
    producer that reuses its buffer does not change what is held.

    Args:
        data (ByteSource): the write's bytes.
        limit (int): the workspace's ``staged_limit``.
        path (PathSpec): the file written, for the refusal.
    """
    if isinstance(data, bytes):
        return data
    chunks: list[bytes] = []
    size = 0
    try:
        async for chunk in data:
            size += len(chunk)
            if size > limit:
                raise edquot(path)
            chunks.append(bytes(chunk))
    finally:
        await close_quietly(data)
    return b"".join(chunks)


def cut_short(files: list[StagedFile], mounts: dict[str, MountEntry]) -> bool:
    """Whether a crash could cut a landing off with some of its files
    written: it takes more than one request. One file takes one, and so
    does one mount whose store writes every file in one batch.

    Args:
        files (list[StagedFile]): the files about to land.
        mounts (dict[str, MountEntry]): their mounts, by prefix.
    """
    if len(files) == 1:
        return False
    if len(mounts) > 1:
        return True
    mount = next(iter(mounts.values()))
    return not mount.batches_write() or any(held.appended for held in files)


async def await_all(work: Iterable[Awaitable[None]]) -> None:
    """Await every write of a landing, then raise what the first that
    failed raised: none outlives the names the landing holds, so a later
    write to one of them never lands under an earlier one still running.

    Args:
        work (Iterable[Awaitable[None]]): the writes, started together.
    """
    results = await asyncio.gather(*work, return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result


def landing_location(mount: MountEntry) -> str:
    """Where a mount keeps the bytes a landing writes, as its storage
    location names it; empty for a backend that names none (Box,
    Dropbox), which a restart cannot tell from another account or folder
    of the same service, so it writes nothing there.

    Args:
        mount (MountEntry): the mount.
    """
    return mount.vfs.storage_location() or ""
