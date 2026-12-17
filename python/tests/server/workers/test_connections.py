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
import logging

import pytest

from mirage.concurrency.limiter import owned_task
from mirage.server.workers.connections import WorkerConnections


@pytest.fixture
def workers(tmp_path):
    return (
        WorkerConnections(str(tmp_path / "a.sock")),
        WorkerConnections(str(tmp_path / "b.sock")),
    )


@pytest.mark.asyncio
async def test_cancellation_while_queued_still_releases_the_reservation(
    workers,
):
    writer, reader = workers
    await writer.publish(["work"], [], [], reserving=True)
    async with writer._writer:
        final = owned_task(writer.publish([], [], [("work", "clone")]))
        final.cancel()
    with pytest.raises(asyncio.CancelledError):
        await final
    assert await reader.peers() == [
        {"binding": [], "deleting": [], "live": [["work", "clone"]]}
    ]


@pytest.mark.asyncio
async def test_reservations_fail_closed_but_a_committed_write_retries(
    workers, monkeypatch
):
    writer, reader = workers
    put = writer._records.put
    failures = iter((True, False, True, False))

    async def intermittent(name, record):
        if next(failures):
            raise OSError("write failed")
        await put(name, record)

    monkeypatch.setattr(writer._records, "put", intermittent)
    with pytest.raises(OSError, match="write failed"):
        await writer.publish(["work"], [], [], reserving=True)
    assert not await reader.peers()
    await writer.publish(["work"], [], [], reserving=True)
    await writer.publish([], [], [("work", "clone")])
    assert await reader.peers() == [
        {"binding": [], "deleting": [], "live": [["work", "clone"]]}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("supersede", [False, True])
async def test_retry_publishes_only_the_latest_state(
    workers, monkeypatch, caplog, supersede
):
    writer, reader = workers
    await writer.publish(["work"], [], [], reserving=True)
    put = writer._records.put
    unavailable = True

    async def flaky(name, record):
        if unavailable:
            raise OSError("disk full")
        await put(name, record)

    monkeypatch.setattr(writer._records, "put", flaky)
    try:
        await writer.publish([], [], [("work", "clone")])
        assert (await reader.peers())[0]["binding"] == ["work"]
        assert any(
            r.levelno == logging.WARNING
            and "connection usage is stale" in r.message
            for r in caplog.records
        )
        retry = writer._retry
        assert retry is not None
        unavailable = False
        if supersede:
            await writer.publish([], [], [])
        async with asyncio.timeout(5):
            await retry
        assert await reader.peers() == [
            {
                "binding": [],
                "deleting": [],
                "live": [] if supersede else [["work", "clone"]],
            }
        ]
    finally:
        await writer.close()


@pytest.mark.asyncio
async def test_close_cancels_pending_repairs(workers, monkeypatch):
    writer, _ = workers
    monkeypatch.setattr(writer._records, "put", _fail)
    await writer.publish([], [], [])
    retry = writer._retry
    assert retry is not None
    await writer.close()
    assert retry.done()


async def _fail(name, record):
    raise OSError("disk full")
