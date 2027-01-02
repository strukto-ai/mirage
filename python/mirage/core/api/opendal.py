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
from collections.abc import AsyncIterator, Awaitable

from opendal import AsyncOperator
from opendal.file import AsyncFile
from opendal.types import Entry


class Listing:
    """A folder's entries as opendal lists them, safe to cancel.

    opendal keeps an open request inside the listing, or the file, it is for.
    Cancel that request, and its answer may still come in before Python frees
    the listing. opendal then panics on Python's thread, which crashes the
    whole process. So nothing but this class holds the listing, and after a
    cancel opendal is the last to hold it, which frees it on a thread of
    opendal's own.

    Args:
        op (AsyncOperator): the operator to list through.
        path (str): the folder, ending in a slash.
        recursive (bool): every entry below it, not its children alone.
    """

    def __init__(
        self, op: AsyncOperator, path: str, recursive: bool = False
    ) -> None:
        self._op = op
        self._path = path
        self._recursive = recursive
        self._entries: AsyncIterator[Entry] | None = None

    def __aiter__(self) -> AsyncIterator[Entry]:
        return self

    async def __anext__(self) -> Entry:
        if self._entries is None:
            self._entries = aiter(
                await self._op.list(self._path, recursive=self._recursive)
            )
        try:
            return await anext(self._entries)
        except asyncio.CancelledError:
            # A step under way holds the listing for opendal, so Python lets
            # go between taking one more and cancelling it.
            last = asyncio.ensure_future(anext(self._entries))
            self._entries = None
            last.cancel()
            raise


class Upload:
    """A file written to opendal piece by piece, safe to cancel as a
    ``Listing`` is. It exists once it is closed.

    Args:
        file (AsyncFile): the file, open for writing and held nowhere else.
    """

    def __init__(self, file: AsyncFile) -> None:
        self._file = file

    async def write(self, data: bytes) -> None:
        """Send one piece.

        Args:
            data (bytes): the piece.
        """
        await self._finish(self._file.write(data))

    async def close(self) -> None:
        """Send what is left, and make the file exist."""
        await self._finish(self._file.close())

    async def _finish(self, call: Awaitable[int | None]) -> None:
        step = asyncio.ensure_future(call)
        try:
            await asyncio.wait((step,))
        except asyncio.CancelledError:
            # The step holds the file for opendal, so Python lets go first.
            del self._file
            if not step.cancel():
                # It ended as the cancel came, and nothing else reads how.
                step.exception()
            raise
        step.result()
