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
from contextlib import aclosing
from typing import Any

import pytest

from mirage.commands.builtin.generic.crossmount.search import (
    SearchContext,
    SearchRequest,
    run_search,
)
from mirage.io.types import IOResult
from mirage.types import FileStat, FileType, PathSpec


async def _file(
    op: str, path: PathSpec, **_: Any
) -> tuple[FileStat, IOResult]:
    name = path.virtual.rsplit("/", 1)[-1]
    return FileStat(name=name, type=FileType.FILE), IOResult()


@pytest.mark.asyncio
async def test_a_reader_that_stops_inside_a_run_keeps_what_it_reported():
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))
    started = []
    closed = []

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual
        started.append(target)
        result = IOResult()

        async def out():
            try:
                yield f"{target}:x\n".encode()
                yield f"{target}:xx\n".encode()
            finally:
                closed.append(target)
                result.stderr = b"grep: /m1/c: Permission denied\n"
                result.exit_code = 2

        return out(), result

    stream, io = await run_search(
        SearchRequest(
            name="grep", paths=paths, texts=("x",), flags={"recursive": True}
        ),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    async with aclosing(stream) as output:
        assert await anext(output) == b"/m1/a:x\n"
    assert started == closed == ["/m1/a"]
    assert io.stderr == b"grep: /m1/c: Permission denied\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_cancellation_during_footer_buffering_closes_the_active_run():
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))
    waiting = asyncio.Event()
    blocked = asyncio.Event()
    started = []
    closed = []

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual
        started.append(target)
        result = IOResult()

        async def out():
            try:
                yield f"{target}:x\n".encode()
                waiting.set()
                await blocked.wait()
            finally:
                closed.append(target)
                result.stderr = b"rg: /m1/c: Permission denied\n"
                result.exit_code = 2

        return out(), result

    stream, io = await run_search(
        SearchRequest(
            name="rg", paths=paths, texts=("x",), flags={"stats": True}
        ),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    async with aclosing(stream) as output:
        pull = asyncio.create_task(anext(output))
        await waiting.wait()
        pull.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pull
    assert started == closed == ["/m1/a"]
    assert io.stderr == b"rg: /m1/c: Permission denied\n"
    assert io.exit_code == 2
