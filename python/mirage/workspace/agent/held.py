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

from collections import deque
from collections.abc import AsyncIterator
from contextlib import aclosing

from mirage.io.constants import CHUNK_SIZE
from mirage.io.cooperative import chunks
from mirage.io.memory import check_memory
from mirage.io.spool import ByteSpool
from mirage.io.stream import OutputStream, rechunk
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.errors import ReadTooLongError
from mirage.workspace.agent.io_text import line_window


async def held_lines(
    source: AsyncIterator[bytes], skip: int, limit: int
) -> bytes:
    """The lines ``line_window`` keeps, held whole.

    Args:
        source (AsyncIterator[bytes]): the open file.
        skip (int): number of leading lines to discard.
        limit (int): maximum number of lines to return.

    Raises:
        ReadTooLongError: they are over ``READ_BYTES``.
    """
    held = ByteSpool(READ_BYTES)
    newline = False
    async with aclosing(line_window(source, skip, limit)) as lines:
        async for data in lines:
            room = READ_BYTES - held.size
            newline = newline or b"\n" in data[:room]
            if len(data) > room:
                most = f"{READ_BYTES // 1024 // 1024} MiB"
                raise ReadTooLongError(
                    f"the lines asked for are over {most}; "
                    "read fewer with limit"
                    if newline
                    else f"line {skip + 1} is over {most}; read part of it "
                    "in a command, as with cut -c"
                )
            check_memory(held.size + len(data))
            await held.append(data)
    return await held.read(0, held.size)


async def whole_or_stream(
    source: AsyncIterator[bytes],
) -> bytes | OutputStream:
    """A file held whole, or, once it proves longer than ``READ_BYTES``,
    its stream again from the start.

    Args:
        source (AsyncIterator[bytes]): the open file.
    """
    stream = rechunk(chunks(source), CHUNK_SIZE)
    start: deque[bytes] = deque()
    size = 0
    long = False

    async def resumed() -> AsyncIterator[bytes]:
        # Each piece is let go of as it is handed on, so what a reader keeps
        # of them is not held twice.
        while start:
            yield start.popleft()
        async for data in stream:
            yield data

    try:
        async for data in stream:
            start.append(data)
            size += len(data)
            if size > READ_BYTES:
                long = True
                return OutputStream(resumed(), stream.aclose)
            check_memory(size)
        return b"".join(start)
    finally:
        if not long:
            await stream.aclose()
