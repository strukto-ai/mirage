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
from collections.abc import Mapping

import pytest

from mirage.cache.write_batch import WriteBatch
from mirage.observe.record import OpRecord


def _record(path: str) -> OpRecord:
    return OpRecord(
        op="write",
        path=path,
        source="ram",
        bytes=1,
        timestamp=0,
        duration_ms=0,
    )


class _Store:
    """A store that writes a batch, noting each request it was handed."""

    def __init__(self, fail: Exception | None = None) -> None:
        self.requests: list[list[tuple[str, bytes]]] = []
        self.fail = fail

    async def flush(
        self, files: list[tuple[str, bytes]]
    ) -> Mapping[str, list[OpRecord]]:
        self.requests.append(files)
        await asyncio.sleep(0)
        if self.fail is not None:
            raise self.fail
        return {path: [_record(path)] for path, _ in files}


@pytest.mark.asyncio
async def test_each_store_gets_one_request_once_every_seat_arrives():
    # Two writes on one store and one on another join; the third seat
    # leaves. Nothing is sent until it does, then each store is asked
    # once and each write gets its own records back.
    batch = WriteBatch(4)
    one, two = _Store(), _Store()
    seats = [batch.seat() for _ in range(4)]
    joins = [
        asyncio.ensure_future(seats[0].join("a", one.flush, "/a/x", b"x")),
        asyncio.ensure_future(seats[1].join("b", two.flush, "/b/y", b"y")),
        asyncio.ensure_future(seats[2].join("a", one.flush, "/a/z", b"z")),
    ]
    await asyncio.sleep(0)
    assert one.requests == two.requests == []
    seats[3].leave()
    answers = await asyncio.gather(*joins)
    assert one.requests == [[("/a/x", b"x"), ("/a/z", b"z")]]
    assert two.requests == [[("/b/y", b"y")]]
    assert [[r.path for r in answer] for answer in answers] == [
        ["/a/x"],
        ["/b/y"],
        ["/a/z"],
    ]


@pytest.mark.asyncio
async def test_a_failed_request_fails_every_write_on_its_store():
    batch = WriteBatch(3)
    broken = _Store(PermissionError("refused"))
    fine = _Store()
    seats = [batch.seat() for _ in range(3)]
    joins = [
        asyncio.ensure_future(seats[0].join("a", broken.flush, "/x", b"x")),
        asyncio.ensure_future(seats[1].join("a", broken.flush, "/y", b"y")),
        asyncio.ensure_future(seats[2].join("b", fine.flush, "/z", b"z")),
    ]
    answers = await asyncio.gather(*joins, return_exceptions=True)
    assert isinstance(answers[0], PermissionError)
    assert isinstance(answers[1], PermissionError)
    assert [r.path for r in answers[2]] == ["/z"]


@pytest.mark.asyncio
async def test_a_write_cancelled_while_it_waits_strands_no_other():
    # The write whose arrival starts the request is cancelled as it
    # waits: the request runs as its own task, so the others still land,
    # and a write cancelled before the request goes is left out of it.
    batch = WriteBatch(3)
    store = _Store()
    seats = [batch.seat() for _ in range(3)]
    early = asyncio.ensure_future(seats[0].join("a", store.flush, "/e", b"e"))
    kept = asyncio.ensure_future(seats[1].join("a", store.flush, "/k", b"k"))
    await asyncio.sleep(0)
    early.cancel()
    last = asyncio.ensure_future(seats[2].join("a", store.flush, "/l", b"l"))
    while not store.requests:
        await asyncio.sleep(0)
    last.cancel()
    assert [r.path for r in await kept] == ["/k"]
    assert store.requests == [[("/k", b"k"), ("/l", b"l")]]


@pytest.mark.asyncio
async def test_a_write_cancelled_after_its_request_took_it_waits_for_it():
    # Its bytes are in the request, so it goes only once the request
    # settles, however often it is cancelled: its caller never lets the
    # file's name go before they land.
    gate = asyncio.Event()
    started = asyncio.Event()
    landed: list[str] = []

    async def flush(
        files: list[tuple[str, bytes]],
    ) -> Mapping[str, list[OpRecord]]:
        started.set()
        await gate.wait()
        landed.extend(path for path, _ in files)
        return {path: [_record(path)] for path, _ in files}

    batch = WriteBatch(1)
    write = asyncio.ensure_future(batch.seat().join("a", flush, "/x", b"x"))
    await started.wait()
    for _ in range(2):
        write.cancel()
        await asyncio.sleep(0)
        assert not write.done()
    gate.set()
    with pytest.raises(asyncio.CancelledError):
        await write
    assert landed == ["/x"]


@pytest.mark.asyncio
async def test_a_write_cancelled_before_the_request_ran_is_left_out():
    # The last seat leaves, which queues the request, and the waiting
    # write is cancelled once the request has queued its store's share,
    # so the share runs before the write does: its bytes stay out of the
    # request all the same, and its caller's cancel leaves the file as it
    # was.
    batch = WriteBatch(2)
    store = _Store()
    seats = [batch.seat() for _ in range(2)]
    write = asyncio.ensure_future(seats[0].join("a", store.flush, "/x", b"x"))
    await asyncio.sleep(0)
    seats[1].leave()
    await asyncio.sleep(0)
    write.cancel()
    with pytest.raises(asyncio.CancelledError):
        await write
    await asyncio.sleep(0)
    assert store.requests == []


@pytest.mark.asyncio
async def test_a_cancelled_request_lets_every_write_on_it_go():
    # Each write's answer is cancelled with it, so none waits for an
    # answer that would never come, the ones already sent included.
    async def flush(
        files: list[tuple[str, bytes]],
    ) -> Mapping[str, list[OpRecord]]:
        raise asyncio.CancelledError

    batch = WriteBatch(2)
    seats = [batch.seat() for _ in range(2)]
    joins = [
        asyncio.ensure_future(seats[0].join("a", flush, "/x", b"x")),
        asyncio.ensure_future(seats[1].join("a", flush, "/y", b"y")),
    ]
    answers = await asyncio.wait_for(
        asyncio.gather(*joins, return_exceptions=True), timeout=5
    )
    assert all(isinstance(a, asyncio.CancelledError) for a in answers)


@pytest.mark.asyncio
async def test_a_seat_joins_or_leaves_once():
    batch = WriteBatch(1)
    seat = batch.seat()
    assert seat.open
    seat.leave()
    seat.leave()
    assert not seat.open
