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

from mirage.machine.idle import MachineIdle


class Told:
    """What a MachineIdle told its provider, in order."""

    def __init__(self) -> None:
        self.events: list[str] = []
        self.idle = MachineIdle(self.became_busy, self.became_idle)

    async def became_busy(self) -> None:
        self.events.append("busy")

    def became_idle(self) -> None:
        self.events.append("idle")


@pytest.mark.asyncio
async def test_the_first_work_says_busy_and_the_last_says_idle():
    told = Told()
    assert not told.idle.working
    async with told.idle.at_work():
        assert told.idle.working
        assert told.events == ["busy"]
    assert not told.idle.working
    async with told.idle.at_work():
        pass
    assert told.events == ["busy", "idle", "busy", "idle"]


@pytest.mark.asyncio
async def test_work_that_overlaps_is_one_busy_spell():
    told = Told()

    async def piece() -> None:
        async with told.idle.at_work():
            await asyncio.sleep(0.01)

    async with told.idle.at_work():
        await asyncio.gather(piece(), piece())
        assert told.events == ["busy"]
    assert told.events == ["busy", "idle"]


@pytest.mark.asyncio
async def test_every_piece_of_work_waits_for_busy():
    ready = asyncio.Event()
    started: list[str] = []

    async def became_busy() -> None:
        await ready.wait()

    idle = MachineIdle(became_busy, lambda: None)

    async def piece(name: str) -> None:
        async with idle.at_work():
            started.append(name)

    first = asyncio.create_task(piece("first"))
    second = asyncio.create_task(piece("second"))
    for _ in range(5):
        await asyncio.sleep(0)
    assert started == []
    ready.set()
    await asyncio.gather(first, second)
    assert sorted(started) == ["first", "second"]


@pytest.mark.asyncio
async def test_work_whose_busy_fails_still_ends_idle():
    events: list[str] = []

    async def became_busy() -> None:
        raise RuntimeError("no sandbox")

    idle = MachineIdle(became_busy, lambda: events.append("idle"))
    with pytest.raises(RuntimeError, match="no sandbox"):
        async with idle.at_work():
            events.append("ran")
    assert events == ["idle"]
    assert not idle.working


@pytest.mark.asyncio
async def test_a_piece_that_stops_waiting_leaves_the_rest_waiting_for_busy():
    ready = asyncio.Event()
    told: list[str] = []
    started: list[str] = []

    async def became_busy() -> None:
        told.append("busy")
        await ready.wait()

    idle = MachineIdle(became_busy, lambda: told.append("idle"))

    async def piece(name: str) -> None:
        async with idle.at_work():
            started.append(name)

    first = asyncio.create_task(piece("first"))
    second = asyncio.create_task(piece("second"))
    for _ in range(5):
        await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    for _ in range(5):
        await asyncio.sleep(0)
    assert started == []
    ready.set()
    await second
    assert started == ["second"]
    assert told == ["busy", "idle"]


@pytest.mark.asyncio
async def test_idle_is_told_only_once_busy_has_been():
    ready = asyncio.Event()
    told: list[str] = []

    async def became_busy() -> None:
        told.append("busy")
        await ready.wait()
        told.append("busy told")

    idle = MachineIdle(became_busy, lambda: told.append("idle"))

    async def piece() -> None:
        async with idle.at_work():
            pass

    only = asyncio.create_task(piece())
    for _ in range(5):
        await asyncio.sleep(0)
    only.cancel()
    with pytest.raises(asyncio.CancelledError):
        await only
    assert told == ["busy"]
    assert not idle.working
    ready.set()
    for _ in range(5):
        await asyncio.sleep(0)
    assert told == ["busy", "busy told", "idle"]


@pytest.mark.asyncio
async def test_work_that_comes_while_busy_is_still_told_waits_for_it():
    ready = asyncio.Event()
    told: list[str] = []
    started: list[str] = []

    async def became_busy() -> None:
        told.append("busy")
        await ready.wait()

    idle = MachineIdle(became_busy, lambda: told.append("idle"))

    async def piece(name: str) -> None:
        async with idle.at_work():
            started.append(name)

    first = asyncio.create_task(piece("first"))
    for _ in range(5):
        await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    second = asyncio.create_task(piece("second"))
    for _ in range(5):
        await asyncio.sleep(0)
    assert (told, started) == (["busy"], [])
    ready.set()
    await second
    assert (told, started) == (["busy", "idle"], ["second"])
