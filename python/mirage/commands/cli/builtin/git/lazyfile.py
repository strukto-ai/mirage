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
import threading
from collections import OrderedDict

from mirage.bridge.sync import run_async_from_sync
from mirage.commands.cli.builtin.git.constants import PACK_BLOCK, PACK_BLOCKS
from mirage.commands.cli.builtin.git.io import read_range
from mirage.types import PathSpec
from mirage.workspace.files import Files

# Measured on a 19-pack, 400 MB repository reading one commit: 64 KiB
# costs 3.4 MB over 63 requests, 256 KiB costs 7.6 MB over 37, and 1 MiB
# costs 11.2 MB over 23. Smaller blocks buy bandwidth and spend
# round trips, which is the wrong way round on an object store where a
# GET is tens of milliseconds. 256 KiB is the middle.


class LazyFile:
    """Positional reads of a mount path, fetched in blocks.

    A read is served from a block cache and only the blocks it lands in
    are fetched, the last few kept, so the many small objects side by
    side in a pack cost one fetch: the same trick git plays with mmap
    windows, minus the kernel doing it for us. A read longer than a few
    blocks goes straight to the file and keeps nothing, as TypeScript's
    ``readBlocks`` does. Every read names its own offset, so readers on
    several threads share the cache and no position.

    Blocking by design. The dulwich object store is synchronous, so the
    caller runs it on a worker thread and each fetch is marshalled back
    onto the workspace's event loop.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): absolute virtual path of the file.
        size (int): the file's byte length.
        loop (asyncio.AbstractEventLoop): the loop serving the mount.
    """

    def __init__(
        self,
        vfs: Files,
        path: PathSpec,
        size: int,
        loop: asyncio.AbstractEventLoop,
    ) -> None:
        self._dispatch = vfs
        self._path = path
        self._size = size
        self._loop = loop
        self._blocks: OrderedDict[int, bytes] = OrderedDict()
        self._lock = threading.Lock()

    def _fetch(self, offset: int, size: int) -> bytes:
        """Read a range of the file from the mount.

        Args:
            offset (int): first byte to read.
            size (int): how many bytes to read.
        """
        return run_async_from_sync(
            read_range(self._dispatch, self._path, offset, size), self._loop
        )

    def _block(self, index: int) -> bytes:
        """Fetch one block, or serve it from the cache.

        Args:
            index (int): block number, counted in PACK_BLOCK-sized units.
        """
        with self._lock:
            cached = self._blocks.get(index)
            if cached is not None:
                self._blocks.move_to_end(index)
                return cached
        start = index * PACK_BLOCK
        data = self._fetch(start, min(PACK_BLOCK, self._size - start))
        with self._lock:
            self._blocks[index] = data
            self._blocks.move_to_end(index)
            while len(self._blocks) > PACK_BLOCKS:
                self._blocks.popitem(last=False)
        return data

    def read_at(self, offset: int, size: int) -> bytes:
        """Read ``size`` bytes from ``offset``, fewer past the end.

        Args:
            offset (int): first byte to read.
            size (int): how many bytes to read.
        """
        end = min(offset + size, self._size)
        if end - offset > PACK_BLOCK * 4:
            return self._fetch(offset, end - offset)
        chunks = []
        at = offset
        while at < end:
            index, inside = divmod(at, PACK_BLOCK)
            piece = self._block(index)[inside : inside + end - at]
            if not piece:
                break
            chunks.append(piece)
            at += len(piece)
        return b"".join(chunks)
