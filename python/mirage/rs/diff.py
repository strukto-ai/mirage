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

import json
from collections.abc import AsyncGenerator
from contextlib import aclosing
from dataclasses import asdict
from typing import Literal, cast

from mirage.concurrency.limiter import owned_task, settle
from mirage.io.cooperative import chunks
from mirage.io.spool import ByteSpool
from mirage.io.types import ByteSource
from mirage.rs.diff_types import DiffOptions, InputFactory, PairResult
from mirage.rs.stream import merge_output, open_stream

KEPT_BYTES = 16 * 1024 * 1024


class _Kept:
    """A comparison's output: chunks in memory up to ``KEPT_BYTES``, what
    follows them in a spool."""

    def __init__(self) -> None:
        self.chunks: list[bytes] = []
        self.size = 0
        self.spool: ByteSpool | None = None

    async def add(self, chunk: bytes) -> None:
        if self.size < KEPT_BYTES:
            self.chunks.append(chunk)
            self.size += len(chunk)
            return
        if self.spool is None:
            self.spool = ByteSpool()
        await self.spool.append(chunk)

    async def parts(self) -> tuple[ByteSource, ...]:
        if self.spool is None:
            return tuple(self.chunks)
        return (*self.chunks, await self.spool.output())

    async def close(self) -> None:
        if self.spool is not None:
            await self.spool.close()


async def compare_pair(
    options: DiffOptions, old: InputFactory, new: InputFactory
) -> PairResult:
    """Compare two inputs, a slice of work at a time, so the loop goes on
    with its other tasks and a cancelled comparison stops where it is.

    Args:
        options (DiffOptions): how the engine compares and prints them.
        old (InputFactory): opens the old input when it is first read.
        new (InputFactory): opens the new one. A whole diff reads one
            after the other, ``-q`` both in step until it knows.
    """
    stream = open_stream("diff", asdict(options))
    sources: list[AsyncGenerator[bytes, None] | None] = [None, None]
    kept = _Kept()

    async def read(index: int) -> bytes | None:
        source = sources[index]
        if source is None:
            source = chunks(await (old, new)[index]())
            sources[index] = source
        return await anext(source, None)

    try:
        try:
            async with aclosing(merge_output(stream, read)) as output:
                async for chunk in output:
                    await kept.add(chunk)
        finally:
            try:
                if sources[0] is not None:
                    await sources[0].aclose()
            finally:
                if sources[1] is not None:
                    await sources[1].aclose()
        stderr = stream.take_stderr()
        found = json.loads(stream.metadata())
        return PairResult(
            found["outcome"],
            await kept.parts(),
            cast(Literal[0, 1, 2], stream.status()),
            (stderr,) if stderr else (),
            "binary" in found,
        )
    except BaseException:
        await settle(owned_task(kept.close()))
        raise
    finally:
        stream.close()
