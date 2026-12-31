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

import pytest

from tests.fixtures.dispatched_ops import path_of
from tests.fixtures.staged_units import staged_workspace, unit_of


@pytest.mark.asyncio
async def test_a_streamed_write_keeps_each_chunk_as_it_came():
    # A producer that reuses its buffer does not change what is held.
    ws, _ = staged_workspace()
    dispatch = ws._dispatcher.dispatch
    _, unit = unit_of(ws)
    buffer = bytearray(b"A")

    async def body():
        yield buffer
        buffer[0] = ord("B")
        yield buffer

    try:
        await dispatch("write", path_of("/data/a"), caller=unit, data=body())
        got, _ = await dispatch("read", path_of("/data/a"), caller=unit)
        assert got == b"AB"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_write_its_unit_outlived_lands_at_once():
    # The unit ended while the stream was read: the write is late, so it
    # lands at once and holds nothing in the ended unit.
    ws, _ = staged_workspace()
    dispatch = ws._dispatcher.dispatch
    stage, unit = unit_of(ws)
    pulled = asyncio.Event()
    gate = asyncio.Event()

    async def body():
        yield b"a"
        pulled.set()
        await gate.wait()
        yield b"b"

    try:
        writing = asyncio.create_task(
            dispatch("write", path_of("/data/a"), caller=unit, data=body())
        )
        await pulled.wait()
        stage.close()
        await ws._registry.write_out(stage, unit)
        gate.set()
        await writing
        got, _ = await dispatch("read", path_of("/data/a"))
        assert (got, bool(stage)) == (b"ab", False)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_streamed_write_that_writes_its_own_file_does_not_wait():
    # The stream is read before the write waits its turn on the file, so
    # an append the stream makes to the same file goes first, not into a
    # wait on the write that pulls it.
    ws, _ = staged_workspace()
    dispatch = ws._dispatcher.dispatch
    _, unit = unit_of(ws)

    async def body():
        await dispatch(
            "append", path_of("/data/f"), caller=unit, data=b"inner\n"
        )
        yield b"outer\n"

    try:
        await asyncio.wait_for(
            dispatch("append", path_of("/data/f"), caller=unit, data=body()),
            5,
        )
        got, _ = await dispatch("read", path_of("/data/f"), caller=unit)
        assert got == b"inner\nouter\n"
    finally:
        await ws.close()
