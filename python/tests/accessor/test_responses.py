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

from mirage.accessor.responses import ListingBodies, ResponseCache
from mirage.cache.index.scope import command_scope
from mirage.types import ReadPolicy, ReadSpec


class _Service:
    def __init__(self) -> None:
        self.asked = 0

    async def answer(self) -> int:
        self.asked += 1
        return self.asked


@pytest.mark.asyncio
async def test_an_ungoverned_answer_is_kept_until_cleared():
    service, cache = _Service(), ResponseCache[str, int]()
    assert await cache.get("q", service.answer) == 1
    assert await cache.get("q", service.answer) == 1
    cache.clear()
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_a_fresh_mount_keeps_nothing():
    service, cache = _Service(), ResponseCache[str, int]()
    cache.govern(ReadSpec(policy=ReadPolicy.FRESH))
    assert await cache.get("q", service.answer) == 1
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_a_bounded_mount_keeps_an_answer_within_its_bound(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    service, cache = _Service(), ResponseCache[str, int]()
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=30))
    assert await cache.get("q", service.answer) == 1
    now[0] = 129.0
    assert await cache.get("q", service.answer) == 1
    now[0] = 130.0
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_the_strictest_bound_wins(monkeypatch):
    # The client's own bound when it is shorter, and the shorter of two
    # mounts' bounds for a client two mounts govern.
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    service, cache = _Service(), ResponseCache[str, int](5)
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=60))
    assert await cache.get("q", service.answer) == 1
    now[0] = 5.0
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_an_answer_is_kept_from_when_it_arrives(monkeypatch):
    # A fetch slower than the bound is kept for the bound once it lands,
    # as the file cache keeps a read from when it lands.
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    service, cache = _Service(), ResponseCache[str, int](1)

    async def slow() -> int:
        now[0] += 5.0
        return await service.answer()

    assert await cache.get("q", slow) == 1
    now[0] = 5.5
    assert await cache.get("q", slow) == 1
    now[0] = 6.0
    assert await cache.get("q", slow) == 2


@pytest.mark.asyncio
async def test_a_stricter_mount_drops_what_a_looser_one_kept():
    # Kept under a 600 s bound, an answer would outlive a 30 s one.
    service, cache = _Service(), ResponseCache[str, int]()
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    assert await cache.get("q", service.answer) == 1
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=30))
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_an_answer_that_raced_a_clear_is_not_kept():
    # The clear may be for the very write the answer predates.
    cache = ResponseCache[str, str]()
    started, release = asyncio.Event(), asyncio.Event()

    async def slow() -> str:
        started.set()
        await release.wait()
        return "before"

    asking = asyncio.create_task(cache.get("q", slow))
    await started.wait()
    cache.clear()
    release.set()
    assert await asking == "before"

    async def after() -> str:
        return "after"

    assert await cache.get("q", after) == "after"


@pytest.mark.asyncio
async def test_listed_bodies_belong_to_one_command_and_respect_invalidation():
    bodies = ListingBodies()
    bodies.collector()("x", b"outside")
    assert bodies.find("x") is None
    async with command_scope():
        keep = bodies.collector()
        keep("x", b"listed")
        assert bodies.find("x") == b"listed"
    async with command_scope():
        assert bodies.find("x") is None
        keep = bodies.collector()
        bodies.clear()
        keep("x", b"late")
        assert bodies.find("x") is None
        bodies.govern(ReadSpec(policy=ReadPolicy.FRESH))
        bodies.collector()("x", b"fresh")
        assert bodies.find("x") is None


@pytest.mark.asyncio
async def test_listed_bodies_share_file_and_byte_bounds_across_listings():
    bodies = ListingBodies()
    async with command_scope():
        keep = bodies.collector()
        keep("a", bytes(64 * 1024))
        bodies.collector()("b", b"x")
        assert bodies.find("b") is None
        keep("a", bytes(64 * 1024 + 1))
        assert bodies.find("a") is None
        for i in range(64):
            keep(str(i), b"")
        bodies.collector()("b", b"x")
        assert bodies.find("63") == b""
        assert bodies.find("b") is None
    async with command_scope():
        bodies.collector()("b", b"x")
        assert bodies.find("b") == b"x"


@pytest.mark.asyncio
async def test_listed_bodies_expire_from_arrival_not_from_last_hit(
    monkeypatch,
):
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    bodies = ListingBodies()
    bodies.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=60))
    async with command_scope():
        keep = bodies.collector()
        now[0] = 10.0
        keep("x", b"listed")
        now[0] = 10.4
        assert bodies.find("x") == b"listed"
        now[0] = 11.0
        assert bodies.find("x") is None
