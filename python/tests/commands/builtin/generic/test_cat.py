import asyncio

import pytest

from mirage.commands.builtin.generic.cat import (
    CatFlags,
    cat_generic,
    display_lines,
)
from mirage.commands.config import Context
from mirage.errors.fs import efbig
from mirage.io.types import materialize
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.commands.builtin.conftest import TrackedSource as _Tracked


async def _drain(gen):
    return b"".join([c async for c in gen])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data,flags,expected",
    [
        (bytes(range(256)), {}, bytes(range(256))),
        (
            b"a\n\n\n\nb\n",
            {"number_lines": True, "show_ends": True, "squeeze_blank": True},
            b"     1\ta$\n     2\t$\n     3\tb$\n",
        ),
    ],
)
async def test_cat_renders_bytes(data, flags, expected):
    assert await _drain(display_lines(data, CatFlags(**flags))) == expected


@pytest.mark.asyncio
async def test_cat_number_lines_chunked_one_byte_at_a_time():
    """Worst-case chunking: every byte its own chunk. Result must match
    unbuffered input exactly."""

    async def src():
        for byte in b"a\nbb\nccc\n":
            yield bytes([byte])

    out = await _drain(display_lines(src(), CatFlags(number_lines=True)))
    assert out == b"     1\ta\n     2\tbb\n     3\tccc\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("piece", [b"x", b""], ids=["unended", "empty"])
async def test_display_lines_lets_a_cancel_into_ready_input(piece):
    # Every pull is ready and no line ends, so only the scan's own
    # checkpoint lets the loop run the cancel.
    async def src():
        for _ in range(2_000_000):
            yield piece

    loop = asyncio.get_running_loop()
    start = loop.time()
    out = display_lines(src(), CatFlags(number_lines=True))
    task = asyncio.ensure_future(_drain(out))
    loop.call_later(0.005, task.cancel)
    with pytest.raises(asyncio.CancelledError):
        await task
    assert loop.time() - start < 1


@pytest.mark.asyncio
async def test_cat_generic_without_display_flags_streams_each_chunk():
    """With no display flag cat passes chunks through as they come: the
    first is handed out before the source is asked for the next."""
    pulled: list[bytes] = []

    async def stat(p: PathSpec) -> FileStat:
        return FileStat(name=p.virtual, type=FileType.FILE)

    async def read(p: PathSpec):
        for chunk in (b"hel", b"lo\nwo", b"rld\n"):
            pulled.append(chunk)
            yield chunk

    out, _ = await cat_generic(
        [PathSpec.from_str_path("/a.txt")],
        [],
        Context(),
        stat,
        read,
    )
    stream = aiter(out)
    assert await anext(stream) == b"hel"
    assert pulled == [b"hel"]
    assert b"".join([chunk async for chunk in stream]) == b"lo\nworld\n"


@pytest.mark.asyncio
async def test_cat_generic_reports_a_refused_read_and_goes_on():
    """A table past its read cap stats fine and refuses the rest of the
    read; GNU cat keeps what it printed, reports the operand and prints
    the next one."""
    files = {"/a.txt": b"a1\n", "/b.txt": b"b1\nb2\n"}

    async def stat(p: PathSpec) -> FileStat:
        return FileStat(name=p.virtual, type=FileType.FILE)

    async def read(p: PathSpec):
        yield files[p.virtual]
        if p.virtual == "/a.txt":
            raise efbig(p)

    paths = [PathSpec.from_str_path(p) for p in files]
    out, io = await cat_generic(paths, [], Context(), stat, read)
    assert await materialize(out) == b"a1\nb1\nb2\n"
    assert io.stderr == b"cat: /a.txt: File too large\n"
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_display_lines_closes_its_source_when_its_reader_stops():
    # `cat -n f | head -1`: the reader stops after one line, and the read
    # it leaves unfinished releases its mount at once.
    src = _Tracked(b"a\nb\n", b"c\n")
    out = display_lines(src, CatFlags(number_lines=True))
    assert await out.__anext__() == b"     1\ta\n     2\tb\n"
    await out.aclose()
    assert src.closed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stderr"),
    [
        (
            "mkdir d; cat /dev/stdin < d; echo rc=$?",
            "cat: /dev/stdin: Is a directory\n",
        ),
        ("mkdir d; cat - < d; echo rc=$?", "cat: -: Is a directory\n"),
    ],
)
async def test_a_directory_on_stdin_is_named_as_the_operand_spells_it(
    line, stderr
):
    # GNU coreutils 9.7 (debian:stable-slim) names the failed read by the
    # operand as typed, `/dev/stdin` too, a lone operand as any other.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "rc=1\n",
            stderr,
        )
    finally:
        await ws.close()
