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
import pytest_asyncio

from mirage.commands.cli.builtin.git import lazyfile
from mirage.commands.cli.builtin.git.lazyfile import LazyFile
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

CONTENT = bytes(range(256)) * 8
PATH = "/data/blob.bin"
SMALL_BLOCK = 64


@pytest.fixture
def block_size(monkeypatch):
    """Shrink the block so a small fixture still spans several of them.

    Args:
        monkeypatch (MonkeyPatch): pytest patcher.
    """
    monkeypatch.setattr(lazyfile, "PACK_BLOCK", SMALL_BLOCK)


async def opened(ws) -> LazyFile:
    """A LazyFile over the fixture blob.

    Args:
        ws (Workspace): the workspace holding the blob.
    """
    return LazyFile(
        ws.vfs,
        PathSpec.from_str_path(PATH, cwd="/"),
        len(CONTENT),
        asyncio.get_running_loop(),
    )


@pytest_asyncio.fixture
async def ram_ws():
    """A workspace holding one binary blob."""
    with Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.vfs.write(PATH, CONTENT)
        yield ws


@pytest.fixture
def fetches(monkeypatch) -> list[tuple[int, int]]:
    """Every range the reader fetches from the mount.

    Args:
        monkeypatch (MonkeyPatch): pytest patcher.
    """
    calls: list[tuple[int, int]] = []
    original = lazyfile.read_range

    async def counting(dispatch, path, offset, size):
        calls.append((offset, size))
        return await original(dispatch, path, offset, size)

    monkeypatch.setattr(lazyfile, "read_range", counting)
    return calls


@pytest.mark.asyncio
async def test_reading_everything_matches_the_file(ram_ws, block_size):
    f = await opened(ram_ws)
    assert await asyncio.to_thread(f.read_at, 0, len(CONTENT)) == CONTENT


@pytest.mark.asyncio
async def test_a_read_inside_one_block(ram_ws, block_size):
    f = await opened(ram_ws)
    assert await asyncio.to_thread(f.read_at, 4, 8) == CONTENT[4:12]


@pytest.mark.asyncio
async def test_a_read_spanning_several_blocks(ram_ws, block_size):
    # The case that matters: an object in a packfile rarely sits inside
    # one block, so the reader has to stitch them together.
    f = await opened(ram_ws)
    got = await asyncio.to_thread(
        f.read_at, SMALL_BLOCK - 3, SMALL_BLOCK * 2 + 6
    )
    assert got == CONTENT[SMALL_BLOCK - 3 : SMALL_BLOCK * 3 + 3]


@pytest.mark.asyncio
async def test_a_block_is_fetched_once(ram_ws, block_size, fetches):
    f = await opened(ram_ws)
    await asyncio.to_thread(f.read_at, 0, 4)
    await asyncio.to_thread(f.read_at, 8, 4)
    assert len(fetches) == 1


@pytest.mark.asyncio
async def test_a_read_only_fetches_the_blocks_it_lands_in(
    ram_ws, block_size, fetches
):
    f = await opened(ram_ws)
    await asyncio.to_thread(f.read_at, SMALL_BLOCK * 4, 2)
    assert fetches == [(SMALL_BLOCK * 4, SMALL_BLOCK)]


@pytest.mark.asyncio
async def test_a_long_read_is_fetched_whole_and_kept_nowhere(
    ram_ws, block_size, fetches
):
    f = await opened(ram_ws)
    length = SMALL_BLOCK * 5
    got = await asyncio.to_thread(f.read_at, 3, length)
    await asyncio.to_thread(f.read_at, 3, 1)
    assert got == CONTENT[3 : 3 + length]
    assert fetches == [(3, length), (0, SMALL_BLOCK)]


@pytest.mark.asyncio
async def test_the_last_blocks_read_are_kept_the_oldest_let_go(
    ram_ws, block_size, fetches, monkeypatch
):
    monkeypatch.setattr(lazyfile, "PACK_BLOCKS", 2)
    f = await opened(ram_ws)
    for block in (0, 1, 0, 2, 0, 1):
        await asyncio.to_thread(f.read_at, block * SMALL_BLOCK, 1)
    assert [offset // SMALL_BLOCK for offset, _ in fetches] == [0, 1, 2, 1]


@pytest.mark.asyncio
async def test_reading_past_the_end_stops_there(ram_ws, block_size):
    f = await opened(ram_ws)
    assert (
        await asyncio.to_thread(f.read_at, len(CONTENT) - 3, 99)
        == CONTENT[-3:]
    )


@pytest.mark.asyncio
async def test_reading_at_the_end_is_empty(ram_ws, block_size):
    f = await opened(ram_ws)
    assert await asyncio.to_thread(f.read_at, len(CONTENT), 4) == b""


@pytest.mark.asyncio
async def test_readers_on_several_threads_share_no_position(
    ram_ws, block_size, monkeypatch
):
    monkeypatch.setattr(lazyfile, "PACK_BLOCKS", 1)
    f = await opened(ram_ws)
    starts = range(0, len(CONTENT) - 40, 37)
    got = await asyncio.gather(
        *(asyncio.to_thread(f.read_at, start, 40) for start in starts)
    )
    assert got == [CONTENT[start : start + 40] for start in starts]
