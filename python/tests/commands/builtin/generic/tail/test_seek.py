import pytest

from mirage.commands.builtin.generic.tail.seek import _held, _NameLost
from mirage.types import PathSpec


class _Moving:
    """A descriptor whose file the line renames, then removes."""

    def __init__(self) -> None:
        self.names: list[str | None] = ["/data/f", "/data/g", None]

    def named(self) -> str | None:
        return self.names.pop(0)


# tail reads a redirect's windows where the descriptor's file is as each is
# asked: at its new name once the line renames it; once the line removes
# it, a window fails where it would have started, the file then the
# descriptor's alone.
@pytest.mark.asyncio
async def test_each_window_of_a_redirect_reads_where_its_file_is_now():
    asked: list[str] = []

    async def read(path, offset=0, size=None):
        asked.append(path.virtual)
        yield b"x" * size

    window = _held(read, _Moving())
    got = []
    for offset in (0, 2):
        got.append(
            b"".join(
                [
                    chunk
                    async for chunk in window(
                        PathSpec.from_str_path("/data/f"),
                        offset=offset,
                        size=2,
                    )
                ]
            )
        )
    with pytest.raises(_NameLost) as gone:
        async for _ in window(
            PathSpec.from_str_path("/data/f"), offset=4, size=2
        ):
            pass
    assert got == [b"xx", b"xx"]
    assert gone.value.offset == 4
    assert asked == ["/data/f", "/data/g"]
