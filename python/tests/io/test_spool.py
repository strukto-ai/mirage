import asyncio
import errno
import threading
import tracemalloc
from collections.abc import AsyncIterator
from typing import Never

import pytest

from mirage.io.constants import CHUNK_SIZE, IO_BUFFER_SIZE
from mirage.io.spool import ByteSlice, ByteSpool
from mirage.io.types import materialize


def _full(*, mode: str) -> Never:
    raise OSError("scratch full")


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [0, 13, 2000000])
async def test_spill_replay_and_windows(limit: int) -> None:
    expected = bytes(range(256)) * 1400
    async with ByteSpool(limit) as spool:
        for start in range(0, len(expected), 777):
            await spool.append(expected[start : start + 777])
        assert spool.size == len(expected)
        assert await spool.read(262141, 11) == expected[262141:262152]
        assert await spool.read(0, 9) == expected[:9]
        assert await materialize(spool.stream()) == expected
        assert (
            await materialize(spool.stream(70000, 5000))
            == expected[70000:75000]
        )
        assert await spool.read(len(expected), 8) == b""
    with pytest.raises(ValueError, match="closed"):
        await spool.read(0, 1)
    await spool.close()


@pytest.mark.asyncio
async def test_fill_closes_source_when_spill_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    closed: list[bool] = []

    async def source() -> AsyncIterator[bytes]:
        try:
            yield b"content"
            raise AssertionError("must not pull again")
        finally:
            closed.append(True)

    monkeypatch.setattr("mirage.io.spool.tempfile.TemporaryFile", _full)
    async with ByteSpool(0) as spool:
        with pytest.raises(OSError, match="scratch full"):
            await spool.fill(source())
    assert closed == [True]


@pytest.mark.asyncio
async def test_spilled_writes_batch_at_the_requested_buffer_size(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with ByteSpool(0, buffer_size=8) as spool:
        writes: list[tuple[int, bytes]] = []
        write = spool._write

        def record(data: bytes | bytearray, offset: int) -> None:
            writes.append((offset, bytes(data)))
            write(data, offset)

        monkeypatch.setattr(spool, "_write", record)
        await spool.append(b"abcd")
        assert not writes
        await spool.append(b"efgh")
        assert writes == [(0, b"abcdefgh")]
        await spool.append(b"ij")
        assert await spool.read(0, 10) == b"abcdefghij"
        assert writes[-1] == (8, b"ij")


@pytest.mark.parametrize("size", [-1, 0])
def test_spool_requires_a_positive_buffer_size(size: int) -> None:
    with pytest.raises(ValueError, match="buffer size"):
        ByteSpool(buffer_size=size)


@pytest.mark.asyncio
async def test_a_spool_that_lost_a_write_fails_every_call_after(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with ByteSpool(4) as spool:
        await spool.append(b"kept")
        monkeypatch.setattr("mirage.io.spool.tempfile.TemporaryFile", _full)
        with pytest.raises(OSError, match="scratch full"):
            await spool.append(b"lost")
        monkeypatch.undo()
        with pytest.raises(OSError) as lost:
            await spool.append(b"more")
        assert lost.value.errno == errno.EIO
        with pytest.raises(OSError):
            await spool.read(0, 4)


@pytest.mark.asyncio
async def test_a_read_whose_flush_failed_writes_the_bytes_again_in_place(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with ByteSpool(0) as spool:
        await spool.append(b"abc")
        write = spool._write

        def partial(data: bytes, offset: int) -> None:
            monkeypatch.undo()
            write(data[:1], offset)
            raise OSError("scratch full")

        monkeypatch.setattr(spool, "_write", partial)
        with pytest.raises(OSError, match="scratch full"):
            await spool.read(0, 3)
        assert await spool.read(0, 3) == b"abc"
        assert await spool.read(3, 3) == b""


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [OSError, asyncio.CancelledError])
async def test_failed_refill_keeps_cached_bytes_at_their_offset(
    monkeypatch: pytest.MonkeyPatch,
    error: type[OSError | asyncio.CancelledError],
) -> None:
    def fail(offset: int, size: int) -> Never:
        raise error()

    async with ByteSpool(0) as spool:
        await spool.append(bytes(IO_BUFFER_SIZE) + b"x")
        assert spool.read_nowait(0, 1) is None
        assert await spool.read(0, 1) == b"\0"
        with monkeypatch.context() as patch:
            patch.setattr(spool, "_read", fail)
            with pytest.raises(error):
                await spool.read(IO_BUFFER_SIZE, 1)
            assert spool.read_nowait(0, 1) == b"\0"
            assert await spool.read(0, 1) == b"\0"
        assert await spool.read(IO_BUFFER_SIZE, 1) == b"x"


async def _cancel_during_write(spool: ByteSpool) -> None:
    entered, release = threading.Event(), threading.Event()
    write = spool._write

    def held(data: bytes | bytearray, offset: int) -> None:
        entered.set()
        assert release.wait(5)
        write(data, offset)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(spool, "_write", held)
        task = asyncio.create_task(spool.append(bytes(IO_BUFFER_SIZE)))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            task.cancel()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)


@pytest.mark.asyncio
@pytest.mark.parametrize("pending", [b"", b"abc"])
async def test_a_cancelled_append_leaves_the_spool_usable(
    pending: bytes,
) -> None:
    async with ByteSpool(0) as spool:
        await spool.append(pending)
        await _cancel_during_write(spool)
        await spool.append(b"xyz")
        assert await materialize(spool.stream()) == (
            pending + bytes(IO_BUFFER_SIZE) + b"xyz"
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("rollback_fails", [False, True])
async def test_cancelled_direct_append_rolls_back_partial_bytes(
    monkeypatch: pytest.MonkeyPatch, rollback_fails: bool
) -> None:
    async with ByteSpool(0) as spool:
        await spool.append(b"kept")
        assert await spool.read(0, 1) == b"k"
        file = await spool.file()
        write = file.write
        rollback_error = OSError("truncate failed")

        def partial(data: bytes) -> Never:
            write(data[:3])
            raise OSError("scratch full")

        def fail_truncate(size: int) -> Never:
            raise rollback_error

        with monkeypatch.context() as patch:
            patch.setattr(file, "write", partial)
            if rollback_fails:
                patch.setattr(file, "truncate", fail_truncate)
            await _cancel_during_write(spool)

        assert spool.size == 4
        if rollback_fails:
            with pytest.raises(OSError) as lost:
                await spool.read(0, 1)
            assert lost.value.errno == errno.EIO
            assert lost.value.__cause__ is rollback_error
            with pytest.raises(OSError, match="lost a write"):
                await spool.append(b"x")
            return
        assert await spool.read(4, 1) == b""
        assert await spool.gather([(0, 4), (4, 3)]) == b"kept"
        await spool.append(b"x")
        assert await spool.read(0, 8) == b"keptx"


@pytest.mark.asyncio
async def test_short_direct_write_fails_the_append(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with ByteSpool(0, buffer_size=4) as spool:
        file = await spool.file()
        write = file.write

        def short(data: bytes) -> int:
            return write(data[:1])

        monkeypatch.setattr(file, "write", short)
        with pytest.raises(OSError, match="short write"):
            await spool.append(b"lost")
        assert spool.size == 0
        with pytest.raises(OSError, match="lost a write"):
            await spool.read(0, 1)


@pytest.mark.asyncio
async def test_a_held_spool_closes_at_its_last_unhold() -> None:
    spool = ByteSpool()
    await spool.append(b"kept")
    spool.hold()
    spool.hold()
    await spool.close()
    await spool.unhold()
    assert await spool.read(0, 4) == b"kept"
    await spool.unhold()
    assert spool.closed


@pytest.mark.asyncio
async def test_a_byte_slice_sizes_and_slices_as_its_window() -> None:
    async with ByteSpool() as spool:
        await spool.append(b"0123456789")
        window = ByteSlice(spool, 2, 6)
        head, tail = window[:2], window[4:]
        assert len(window) == 6
        assert (head.offset, len(head)) == (2, 2)
        assert (tail.offset, len(tail)) == (6, 2)
        assert len(window[10:]) == 0
        assert await materialize(tail.stream()) == b"67"


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [0, 2000000])
async def test_overwrite_invalidates_cached_reads_and_keeps_size(
    limit: int,
) -> None:
    expected = bytearray(bytes(range(256)) * 1400)
    async with ByteSpool(limit) as spool:
        await spool.append(bytes(expected))
        assert await spool.read(16380, 20) == expected[16380:16400]
        expected[16380:16400] = b"x" * 20
        await spool.write(16380, b"x" * 20)
        assert spool.size == len(expected)
        assert await spool.read(16380, 20) == b"x" * 20
        assert await materialize(spool.stream()) == expected
        for offset in (-1, len(expected)):
            with pytest.raises(ValueError, match="within its size"):
                await spool.write(offset, b"x")
        await spool.append(b"tail")
        assert await spool.read(len(expected), 4) == b"tail"


@pytest.mark.asyncio
async def test_failed_overwrite_poisons_the_spool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with ByteSpool(0) as spool:
        await spool.append(b"abc")
        await spool.read(0, 3)
        original = spool._write

        def fail(data: bytes | bytearray, offset: int) -> Never:
            original(data[:1], offset)
            raise OSError("scratch full")

        monkeypatch.setattr(spool, "_write", fail)
        with pytest.raises(OSError, match="scratch full"):
            await spool.write(0, b"xy")
        with pytest.raises(OSError) as lost:
            await spool.read(0, 3)
        assert lost.value.errno == errno.EIO


@pytest.mark.asyncio
async def test_a_buffered_window_is_copied_once():
    size = 4 * 1024 * 1024
    async with ByteSpool(size) as spool:
        await spool.append(bytes(size))
        tracemalloc.start()
        try:
            data = await spool.read(0, size)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        assert len(data) == size
        assert peak < size * 1.5
        await spool.append(b"more")
        assert await spool.read(size, 4) == b"more"


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [0, 4 * CHUNK_SIZE])
async def test_drain_hands_on_every_byte_once_and_closes(limit):
    data = bytes(range(256)) * (3 * CHUNK_SIZE // 256) + b"end"
    spool = ByteSpool(limit)
    await spool.append(data)
    assert b"".join([part async for part in spool.drain()]) == data
    with pytest.raises(ValueError, match="closed"):
        await spool.read(0, 1)
