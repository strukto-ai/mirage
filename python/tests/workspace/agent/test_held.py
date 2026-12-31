import pytest

from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.errors import ReadTooLongError
from mirage.workspace.agent.held import held_lines, whole_or_stream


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
    async def source():
        yield bytes(READ_BYTES - 1)
        yield b"\nmore"

    with pytest.raises(ReadTooLongError, match="read fewer with limit"):
        await held_lines(source(), 0, 2)


@pytest.mark.asyncio
async def test_what_a_source_reuses_is_copied():
    async def reused():
        buffer = bytearray(b"a\n")
        yield buffer
        buffer[:] = b"b\n"
        yield buffer

    assert await held_lines(reused(), 0, 2) == b"a\nb\n"
    assert await whole_or_stream(reused()) == b"a\nb\n"
