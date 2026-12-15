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
import os
import uuid
from collections.abc import AsyncIterator
from typing import Protocol

import pytest
import pytest_asyncio
import redis.asyncio as aioredis

from mirage.execution.job.table import JobTable
from mirage.execution.redis import RedisExecutionStore
from mirage.shell.console import Channel
from tests.fixtures.execution_store import PersistentStoreCases, line_of
from tests.fixtures.job_runners import run_forever

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


class Open(Protocol):
    def __call__(
        self, lease_seconds: float | None = ...
    ) -> RedisExecutionStore: ...


@pytest.fixture()
def prefix() -> str:
    return f"test:jobs:{uuid.uuid4().hex}:"


@pytest_asyncio.fixture()
async def stores(prefix: str) -> AsyncIterator[Open]:
    opened: list[RedisExecutionStore] = []

    def open_store(lease_seconds: float | None = 30.0) -> RedisExecutionStore:
        store = RedisExecutionStore(
            url=REDIS_URL, key_prefix=prefix, lease_seconds=lease_seconds
        )
        opened.append(store)
        return store

    yield open_store
    await opened[0].clear()
    for store in opened:
        await store.close()


class TestRedisExecutionStore(PersistentStoreCases):
    """Run the persistent store contract with Redis."""


@pytest.mark.asyncio
async def test_a_console_name_reaches_one_stream_from_any_store(
    stores: Open,
) -> None:
    first, second = stores(), stores()
    await first.console("c").append(Channel.STDOUT, b"hi")
    chunks, _, _ = await second.console("c").read_from(0)
    assert [c.data for c in chunks] == [b"hi"]


@pytest.mark.asyncio
async def test_one_daemon_holds_the_lease_while_it_renews(
    stores: Open,
) -> None:
    a, b = stores(lease_seconds=0.2), stores(lease_seconds=0.2)
    assert await a.holder() is None
    assert await a.lease("a") is None
    assert await b.lease("b") == "a"
    assert await b.holder() == "a"
    await b.release("b")
    assert await a.lease("a") is None
    await asyncio.sleep(0.3)
    assert await b.holder() is None
    assert await b.lease("b") is None
    assert await a.lease("a") == "b"
    await b.release("b")
    assert await a.holder() is None


@pytest.mark.asyncio
async def test_clear_drops_every_key_the_store_writes(
    stores: Open, prefix: str
) -> None:
    store = stores()
    await store.cas_set("s", {"generation": 1}, 0)
    await store.console("c").append(Channel.STDOUT, b"x")
    await store.lease("o")
    await store.publish("o", {"4": {"pid": 4}}, 4)
    await store.request_stop("o", 4, 15)
    store.note(line_of(1, ended_at=2.0))
    await store.clear()
    assert await store.load("s") is None
    assert [k async for k in store._client.scan_iter(f"{prefix}*")] == []


@pytest.mark.asyncio
async def test_a_daemons_processes_reach_every_store_and_go(
    stores: Open, prefix: str
) -> None:
    a, b = stores(), stores()
    record = {"pid": 2, "command": "sleep 30", "runs": []}
    await a.publish("a", {"2": record}, 2)
    assert await b.processes() == {"a": {"2": record}}
    await b.request_stop("a", 2, 15)
    await b.request_stop("a", 3, 9)
    assert await a.take_stops("a") == [(2, 15), (3, 9)]
    assert await a.take_stops("a") == []
    await a.publish("a", {})
    assert await b.processes() == {}
    assert [k async for k in a._client.scan_iter(f"{prefix}*")] == [
        f"{prefix}pid".encode()
    ]


@pytest.mark.asyncio
async def test_a_job_whose_daemon_died_ends_as_hung_up(stores: Open) -> None:
    a = JobTable(stores(lease_seconds=0.3))
    b = JobTable(stores(lease_seconds=0.3))
    await a.submit("sleep 30", run_forever, "/", session_id="s")
    assert a._lease is not None
    a._lease.cancel()
    await b.sync("s")
    async with asyncio.timeout(5):
        assert (await b.wait(1, "s")).exit_code == 129
    await a.kill_all()


@pytest.mark.asyncio
async def test_a_renewal_keeps_a_running_jobs_console(
    stores: Open, prefix: str
) -> None:
    store = stores()
    await store.console("c").append(Channel.STDOUT, b"x")
    client = aioredis.from_url(REDIS_URL)
    try:
        await client.expire(f"{prefix}console:c:stream", 5)
        store.note(line_of(1))
        async with asyncio.timeout(5):
            while not await client.exists(f"{prefix}records:lines"):
                await asyncio.sleep(0.01)
        await client.expire(f"{prefix}records:lines", 5)
        await store.lease("o", ["c"])
        assert await client.ttl(f"{prefix}console:c:stream") > 5
        assert await client.ttl(f"{prefix}records:lines") > 5
    finally:
        await client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["", "a:b", "sessions"])
async def test_a_name_the_key_filter_would_not_count_is_refused(
    stores: Open, name: str
) -> None:
    store = stores()
    with pytest.raises(ValueError):
        store.console(name)
    with pytest.raises(ValueError):
        await store.publish(name, {"1": {"pid": 1}}, 1)
    with pytest.raises(ValueError):
        await store.request_stop(name, 1, 15)


@pytest.mark.asyncio
async def test_a_glob_character_in_the_prefix_matches_only_itself(
    prefix: str,
) -> None:
    doomed = RedisExecutionStore(url=REDIS_URL, key_prefix=f"{prefix}w?:")
    kept = RedisExecutionStore(url=REDIS_URL, key_prefix=f"{prefix}w1:")
    try:
        await kept.cas_set("s", {"generation": 1}, 0)
        await kept.lease("k")
        await kept.publish("k", {"7": {"pid": 7}}, 7)
        scan = kept._client.scan_iter
        kept_keys = {key async for key in scan(f"{prefix}*")}
        await doomed.publish("d", {"8": {"pid": 8}}, 8)
        assert list(await doomed.processes()) == ["d"]
        await doomed.clear()
        assert {key async for key in scan(f"{prefix}*")} == kept_keys
    finally:
        await doomed.clear()
        await kept.clear()
        await doomed.close()
        await kept.close()
