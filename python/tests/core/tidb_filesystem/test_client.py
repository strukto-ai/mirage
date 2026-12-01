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
import errno
import socket

import aiohttp
import pytest
from aiohttp import web

from mirage.core.tidb_filesystem import client
from mirage.core.tidb_filesystem.client import (
    append_to,
    download,
    move,
    remove_tree,
    stat_entries,
    upload,
)
from mirage.core.tidb_filesystem.constants import MAX_UPLOAD_WORKERS
from mirage.core.tidb_filesystem.errors import TiDBFilesystemApiError
from mirage.io.spool import ByteSpool
from mirage.utils.ranges import ByteWindow
from tests.fixtures.drive9_api import PORT_ATTEMPTS, serve


@pytest.mark.asyncio
async def test_small_upload_is_one_put(accessor, drive9):
    await upload(accessor, "/root/a.txt", b"hello")

    assert drive9.files["/root/a.txt"] == b"hello"
    assert drive9.requests == [("PUT", "/root/a.txt?")]


@pytest.mark.asyncio
async def test_large_upload_goes_up_in_parts_without_the_token(
    accessor, drive9
):
    drive9.part_size = 20_000
    data = bytes(range(256)) * 300

    await upload(accessor, "/root/big.bin", data)

    assert drive9.files["/root/big.bin"] == data
    assert drive9.count("PUT", "/s3/upload") == 4
    assert drive9.leaked == []
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_failed_part_aborts_the_upload(accessor, drive9, monkeypatch):
    drive9.part_size = 20_000
    drive9.fail_parts = True
    monkeypatch.setattr(client, "PRESIGN_BATCH", 1)

    with pytest.raises(TiDBFilesystemApiError):
        await upload(accessor, "/root/big.bin", b"x" * 60_000)

    assert drive9.count("POST", "/v2/uploads/abort") == 1
    assert "/root/big.bin" not in drive9.files


@pytest.mark.asyncio
async def test_presign_asks_in_batches(accessor, drive9, monkeypatch):
    drive9.part_size = 10_000
    monkeypatch.setattr(client, "PRESIGN_BATCH", 2)

    await upload(accessor, "/root/big.bin", b"y" * 55_000)

    assert drive9.count("POST", "/v2/uploads/presign-batch") == 3
    assert drive9.files["/root/big.bin"] == b"y" * 55_000


@pytest.mark.asyncio
async def test_parts_go_up_a_few_at_a_time(accessor, drive9):
    drive9.part_size = 10_000
    drive9.part_delay = 0.02
    data = bytes(range(256)) * 400

    await upload(accessor, "/root/big.bin", data)

    assert drive9.peak == MAX_UPLOAD_WORKERS
    assert drive9.files["/root/big.bin"] == data


@pytest.mark.asyncio
async def test_a_spooled_body_goes_up_from_its_spool(accessor, drive9):
    drive9.part_size = 20_000
    data = bytes(range(256)) * 300
    async with ByteSpool(memory_limit=1_000) as spool:
        await spool.append(data)

        await upload(accessor, "/root/big.bin", spool)

    assert drive9.files["/root/big.bin"] == data


@pytest.mark.asyncio
async def test_append_sends_only_the_last_part_and_the_new_bytes(
    accessor, drive9
):
    drive9.part_size = 25_000
    head = bytes(range(256)) * 235
    drive9.files["/root/big.bin"] = head
    tail = b"tail" * 7_500

    assert await append_to(accessor, "/root/big.bin", tail) is True

    assert drive9.files["/root/big.bin"] == head + tail
    assert drive9.count("GET", "/s3/objects") == 1
    assert drive9.count("PUT", "/s3/upload") == 2
    assert drive9.count("PUT", "/root") == 0
    assert drive9.leaked == []
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_append_to_an_inline_file_sends_nothing(accessor, drive9):
    drive9.files["/root/a.txt"] = b"hello"

    assert await append_to(accessor, "/root/a.txt", b"!") is False

    assert drive9.files["/root/a.txt"] == b"hello"
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_append_to_a_file_of_another_size_aborts(accessor, drive9):
    drive9.files["/root/big.bin"] = b"x" * 70_000

    with pytest.raises(TiDBFilesystemApiError) as caught:
        await append_to(
            accessor, "/root/big.bin", bytes(40_000), base_size=60_000
        )

    assert caught.value.status == 412
    assert drive9.files["/root/big.bin"] == b"x" * 70_000
    assert drive9.count("PUT", "/s3/upload") == 0
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_append_to_a_file_cut_below_its_size_aborts(accessor, drive9):
    drive9.files["/root/big.bin"] = b"x" * 60_000

    with pytest.raises(TiDBFilesystemApiError) as caught:
        await append_to(
            accessor, "/root/big.bin", bytes(10_000), base_size=70_000
        )

    assert caught.value.status == 412
    assert drive9.files["/root/big.bin"] == b"x" * 60_000
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_append_to_a_missing_file_sends_nothing(accessor, drive9):
    assert await append_to(accessor, "/root/nope", b"!") is False

    assert "/root/nope" not in drive9.files


@pytest.mark.asyncio
async def test_failed_append_part_aborts_the_upload(accessor, drive9):
    drive9.part_size = 25_000
    drive9.files["/root/big.bin"] = b"x" * 60_000
    drive9.fail_parts = True

    with pytest.raises(TiDBFilesystemApiError):
        await append_to(accessor, "/root/big.bin", b"y" * 100)

    assert drive9.count("DELETE", "/v1/uploads/") == 1
    assert drive9.files["/root/big.bin"] == b"x" * 60_000
    assert drive9.uploads == {}


async def _cancel_once_a_part_is_in_flight(drive9, task) -> None:
    while drive9.in_flight == 0:
        await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


@pytest.mark.asyncio
async def test_a_cancelled_upload_is_aborted(accessor, drive9):
    drive9.part_size = 20_000
    drive9.part_delay = 0.5
    task = asyncio.create_task(
        upload(accessor, "/root/big.bin", b"x" * 60_000)
    )

    await _cancel_once_a_part_is_in_flight(drive9, task)

    assert drive9.count("POST", "/v2/uploads/abort") == 1
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_a_cancelled_append_is_aborted(accessor, drive9):
    drive9.part_size = 25_000
    drive9.files["/root/big.bin"] = b"x" * 60_000
    drive9.part_delay = 0.5
    task = asyncio.create_task(
        append_to(accessor, "/root/big.bin", b"y" * 100)
    )

    await _cancel_once_a_part_is_in_flight(drive9, task)

    assert drive9.count("DELETE", "/v1/uploads/") == 1
    assert drive9.files["/root/big.bin"] == b"x" * 60_000
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_append_plan_without_the_old_bytes_is_refused(accessor, drive9):
    drive9.part_size = 25_000
    drive9.files["/root/big.bin"] = b"x" * 60_000
    drive9.drop_read_urls = True

    with pytest.raises(TiDBFilesystemApiError, match="does not match"):
        await append_to(accessor, "/root/big.bin", b"y" * 100)

    assert drive9.count("PUT", "/s3/upload") == 0
    assert drive9.files["/root/big.bin"] == b"x" * 60_000
    assert drive9.uploads == {}


@pytest.mark.asyncio
async def test_large_read_follows_the_redirect_without_the_token(
    accessor, drive9
):
    data = bytes(range(256)) * 400
    drive9.files["/root/big.bin"] = data

    whole = await download(accessor, "/root/big.bin")
    part = await download(
        accessor, "/root/big.bin", window=ByteWindow(100, 50)
    )

    assert whole == data
    assert part == data[100:150]
    assert drive9.leaked == []


@pytest.mark.asyncio
async def test_inline_read_is_trimmed_to_the_window(accessor, drive9):
    drive9.files["/root/a.txt"] = b"0123456789"

    assert await download(
        accessor, "/root/a.txt", window=ByteWindow(2, 3)
    ) == (b"234")


@pytest.mark.asyncio
async def test_batch_stat_splits_at_the_limit(accessor, drive9, monkeypatch):
    monkeypatch.setattr(client, "BATCH_STAT_LIMIT", 2)
    drive9.files["/root/a"] = b"abc"
    drive9.dirs.add("/root/d")

    found = await stat_entries(
        accessor, ["/root/a", "/root/d", "/root/missing"]
    )

    assert [(e.name, e.is_dir, e.size) if e else None for e in found] == [
        ("a", False, 3),
        ("d", True, 0),
        None,
    ]
    assert drive9.count("POST", "/v1/fs:batch-stat") == 2


@pytest.mark.asyncio
async def test_tree_delete_resends_after_busy(accessor, drive9):
    drive9.dirs.update({"/root/d", "/root/d/e"})
    drive9.files["/root/d/e/f"] = b"x"
    drive9.busy_deletes = 2

    await remove_tree(accessor, "/root/d")

    assert drive9.count("DELETE") == 3
    assert drive9.dirs == {"/root"}


@pytest.mark.asyncio
async def test_move_carries_a_non_latin_source(accessor, drive9):
    drive9.files["/root/你好 x.txt"] = b"hi"

    await move(accessor, "/root/你好 x.txt", "/root/moved.txt")

    assert drive9.files == {"/root/moved.txt": b"hi"}


def _has_loopback6() -> bool:
    try:
        with socket.socket(socket.AF_INET6) as probe:
            probe.bind(("::1", 0))
    except OSError:
        return False
    return True


@pytest.mark.asyncio
async def test_the_fake_serves_objects_on_each_address_localhost_names(drive9):
    # The objects' `localhost` resolves to ::1 first on most hosts. A fake
    # that held only 127.0.0.1 let another process's listener on [::1] at
    # its port take the object reads and reset them (a part read of an
    # append failed with `Connection reset by peer` on CI, 2026-12-01).
    if not _has_loopback6():
        pytest.skip("no IPv6 loopback, so localhost is 127.0.0.1 alone")
    drive9.files["/root/o.bin"] = b"object"
    port = drive9.object_url.rsplit(":", 1)[1]
    async with aiohttp.ClientSession() as session:
        async with session.get(
            f"http://[::1]:{port}/s3/objects/root/o.bin"
        ) as r:
            assert (r.status, await r.read()) == (200, b"object")


def _hold_loopback6(
    monkeypatch: pytest.MonkeyPatch, times: int
) -> tuple[dict[int, socket.socket], list[int]]:
    """Listen on ``[::1]`` at each of the fake's first ``times`` ports just
    before the fake does, as another process holding them would. A port
    the kernel hands out again keeps the listener it already has.

    Args:
        monkeypatch (pytest.MonkeyPatch): patches the fake's site class.
        times (int): how many of its tries to refuse.

    Returns:
        tuple[dict[int, socket.socket], list[int]]: the listeners by port,
        and the port of each try refused.
    """
    held: dict[int, socket.socket] = {}
    tried: list[int] = []

    class Site(web.TCPSite):
        async def start(self) -> None:
            if self._host == "::1" and len(tried) < times:
                tried.append(self._port)
                if self._port not in held:
                    holder = socket.socket(socket.AF_INET6)
                    holder.bind(("::1", self._port))
                    holder.listen()
                    held[self._port] = holder
            await super().start()

    monkeypatch.setattr(web, "TCPSite", Site)
    return held, tried


def test_the_fake_takes_another_port_when_loopback6_holds_its_own(
    monkeypatch,
):
    if not _has_loopback6():
        pytest.skip("no IPv6 loopback, so localhost is 127.0.0.1 alone")
    held, tried = _hold_loopback6(monkeypatch, 1)
    try:
        with serve() as fake:
            assert len(tried) == 1
            assert fake.url != f"http://127.0.0.1:{tried[0]}"
    finally:
        for holder in held.values():
            holder.close()


def test_the_fake_gives_up_once_loopback6_holds_every_port_it_tries(
    monkeypatch,
):
    if not _has_loopback6():
        pytest.skip("no IPv6 loopback, so localhost is 127.0.0.1 alone")
    held, tried = _hold_loopback6(monkeypatch, PORT_ATTEMPTS)
    try:
        with pytest.raises(OSError) as refused:
            with serve():
                pass
        assert refused.value.errno == errno.EADDRINUSE
        assert len(tried) == PORT_ATTEMPTS
        for port in held:
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", port))
    finally:
        for holder in held.values():
            holder.close()
