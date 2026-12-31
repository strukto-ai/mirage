import tracemalloc

import pytest

from mirage.io.constants import CHUNK_SIZE
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.errors import ReadTooLongError
from mirage.workspace.agent.held import held_lines, whole_or_stream


async def _first_just_fits():
    yield bytes(READ_BYTES - 1)
    yield b"\nmore"


async def _reused():
    buffer = bytearray(b"a\n")
    yield buffer
    buffer[:] = b"b\n"
    yield buffer


async def _lines(size):
    for _ in range(size // CHUNK_SIZE):
        yield b"line\n" + bytes(CHUNK_SIZE - 6) + b"\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [READ_BYTES, READ_BYTES + 1, 3 * READ_BYTES])
async def test_a_file_is_held_whole_or_streamed_again_and_closed(size):
    closed = []

    async def source():
        try:
            yield b""
            yield b"a\n"
            yield b"b" * (size - 4)
            yield b"\nc"
        finally:
            closed.append(True)

    found = await whole_or_stream(source())
    if size <= READ_BYTES:
        assert isinstance(found, bytes) and len(found) == size
    else:
        assert not isinstance(found, bytes) and not closed
        assert await held_lines(found, 0, 1) == b"a\n"
    assert closed == [True]


@pytest.mark.asyncio
async def test_fewer_lines_are_asked_for_when_the_first_just_fits():
    with pytest.raises(ReadTooLongError, match="read fewer with limit"):
        await held_lines(_first_just_fits(), 0, 2)


@pytest.mark.asyncio
async def test_what_a_source_reuses_is_copied():
    assert await held_lines(_reused(), 0, 2) == b"a\nb\n"
    assert await whole_or_stream(_reused()) == b"a\nb\n"


@pytest.mark.asyncio
async def test_a_replayed_start_is_not_held_beside_its_lines():
    if tracemalloc.is_tracing():
        pytest.skip("the peak is only this read's when nothing else traces")
    tracemalloc.start()
    try:
        found = await whole_or_stream(_lines(2 * READ_BYTES))
        assert not isinstance(found, bytes)
        count = READ_BYTES // CHUNK_SIZE - 1
        data = await held_lines(found, 0, 2 * count)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert data == (b"line\n" + bytes(CHUNK_SIZE - 6) + b"\n") * count
    assert peak < 2.5 * READ_BYTES


async def _crossing():
    yield b"one\n" + bytes(READ_BYTES - 4)
    yield b"x"
    raise OSError("connection reset")


@pytest.mark.asyncio
async def test_a_long_file_is_replayed_as_soon_as_it_proves_long():
    found = await whole_or_stream(_crossing())
    assert not isinstance(found, bytes)
    assert await held_lines(found, 0, 1) == b"one\n"


async def _numbered(count):
    for i in range(count):
        yield i.to_bytes(4, "little") + bytes(60)


@pytest.mark.asyncio
async def test_a_long_file_is_replayed_in_order_however_small_its_chunks():
    count = READ_BYTES // 64 + 1000
    found = await whole_or_stream(_numbered(count))
    assert not isinstance(found, bytes)
    data = b"".join([part async for part in found])
    assert data == b"".join([part async for part in _numbered(count)])
