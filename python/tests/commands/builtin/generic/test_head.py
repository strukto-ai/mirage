import asyncio
from unittest.mock import AsyncMock

import pytest

from mirage.commands.builtin.generic.head import (
    HeadFlags,
    head_generic,
    head_multi,
    head_stream,
    parse_flags,
)
from mirage.commands.config import Context
from mirage.context import reset_caller, set_mount_gate
from mirage.errors.fs import eacces, efbig
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import close_quietly
from mirage.io.types import materialize
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from mirage.workspace.types import MountRow
from tests.commands.builtin.conftest import TrackedSource as _Tracked
from tests.fixtures.readers import readers


async def _head_generic(paths, ctx, *args, **kwargs):
    parsed = parse_flags(ctx.flags)
    assert isinstance(parsed, HeadFlags)
    return await head_generic(parsed, paths, ctx, *args, **kwargs)


async def _drain(gen):
    return b"".join([c async for c in gen])


async def _five_lines_in_two_chunks():
    yield b"1\n2\n"
    yield b"3\n4\n5\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "chunks,flags,expected",
    [
        ([b"hel", b"lo wor", b"ld"], {"c": 8}, b"hello wo"),
        ([b"a\nb", b"\nc\nd\n"], {"n": 2}, b"a\nb\n"),
        ([b"a\nb\nc"], {"n": -1}, b"a\nb\n"),
        ([b"a\nb\n", b"c\n", b"d"], {"n": -2}, b"a\nb\n"),
        ([b"a\nb\n", b"c\n", b"d\n"], {"n": -1}, b"a\nb\nc\n"),
    ],
)
async def test_head_reads_across_chunks(chunks, flags, expected):
    async def src():
        for chunk in chunks:
            yield chunk

    assert await _drain(head_stream(src(), **flags)) == expected


@pytest.mark.asyncio
async def test_head_writes_the_front_of_a_kept_chunk_without_copying_the_rest():
    # A copy of the rest per line written makes a long kept chunk quadratic.
    copied = 0

    class Chunk(bytes):
        def __getitem__(self, key):
            nonlocal copied
            piece = super().__getitem__(key)
            copied += len(piece)
            return Chunk(piece)

    async def src():
        yield Chunk(b"\n" * 1000)
        for _ in range(1000):
            yield Chunk(b"\n")

    assert await _drain(head_stream(src(), n=-1000)) == b"\n" * 1000
    assert copied <= 2000


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "count,expected", [(3, [b"1\n2\n", b"3\n"]), (-2, [b"1\n2\n3\n"])]
)
async def test_head_batches_the_lines_released_by_each_chunk(count, expected):
    # A piece per line costs a pipe a turn of the loop per line.
    pieces = [
        c async for c in head_stream(_five_lines_in_two_chunks(), n=count)
    ]
    assert pieces == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data,flags,expected",
    [
        (
            b"".join(b"%d\n" % i for i in range(1, 15)),
            {},
            b"".join(b"%d\n" % i for i in range(1, 11)),
        ),
        (b"a\nb\nc\nd\n", {"n": -1}, b"a\nb\nc\n"),
    ],
)
async def test_head_selects_lines(data, flags, expected):
    assert await _drain(head_stream(data, **flags)) == expected


@pytest.mark.asyncio
async def test_head_stops_consuming_stream_after_n_lines():
    consumed = []

    async def src():
        for line in [b"a\n", b"b\n", b"c\n", b"d\n", b"e\n"]:
            consumed.append(line)
            yield line

    chunks = [c async for c in head_stream(src(), n=2)]
    assert b"".join(chunks) == b"a\nb\n"
    assert consumed == [b"a\n", b"b\n"]


@pytest.mark.asyncio
@pytest.mark.parametrize("piece", [b"x", b""], ids=["unended", "empty"])
@pytest.mark.parametrize("n", [1, -1])
async def test_head_lets_a_cancel_into_ready_input(n, piece):
    # Every pull is ready and no line ends, so only the scan's own
    # checkpoint lets the loop run the cancel.
    async def src():
        for _ in range(2_000_000):
            yield piece

    loop = asyncio.get_running_loop()
    start = loop.time()
    task = asyncio.ensure_future(_drain(head_stream(src(), n=n)))
    loop.call_later(0.005, task.cancel)
    with pytest.raises(asyncio.CancelledError):
        await task
    assert loop.time() - start < 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags", [{"c": 1}, {"n": 1}, {"n": 5}], ids=["bytes", "lines", "eof"]
)
async def test_head_closes_its_source_when_it_stops(flags):
    # At its limit or at the end alike: an unfinished read releases its
    # mount at once, not when the generator is collected.
    src = _Tracked(b"a\nb\n", b"c\n")
    await _drain(head_stream(src, **flags))
    assert src.closed


@pytest.mark.asyncio
async def test_head_multi_closes_the_operand_its_reader_stopped_on():
    sources = {"/d/a": _Tracked(b"a\n" * 50), "/d/b": _Tracked(b"b\n")}
    paths = [PathSpec.from_str_path(p) for p in sources]
    out = head_multi(paths, read=lambda p: sources[p.virtual], n=20)
    await out.__anext__()
    await out.aclose()
    assert sources["/d/a"].closed
    assert not sources["/d/b"].closed


async def _file_stat(p: PathSpec) -> FileStat:
    return FileStat(name=p.virtual, type=FileType.FILE)


def _counted_reads(body: bytes, reads: list[str]):
    def stream(p: PathSpec) -> bytes:
        reads.append(p.virtual)
        return body

    return stream


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,size,expected,window",
    [
        ({"lines": "1", "bytes": "3"}, 6, b"a\nb", 3),
        ({"bytes": "3", "lines": "1"}, 6, b"a\n", None),
        ({"bytes": "3"}, None, b"a\nb", 3),
        ({"bytes": "12"}, None, b"a\nb\nc\n", 12),
        ({"bytes": "6"}, 6, b"a\nb\nc\n", None),
        ({"bytes": "-2"}, 6, b"a\nb\n", None),
        ({"bytes": "10"}, 16, b"a\nb\nc\n", 10),
        ({"bytes": "2M"}, None, b"a\nb\nc\n", None),
        ({"bytes": "2M"}, 3 << 20, b"a\nb\nc\n", None),
    ],
)
async def test_head_uses_a_range_for_a_bounded_prefix(
    flags, size, expected, window
):
    data = b"a\nb\nc\n"
    reads: list[str] = []
    windows = []
    stats: list[str] = []

    async def stat(p: PathSpec) -> FileStat:
        stats.append(p.virtual)
        return FileStat(name=p.virtual, type=FileType.FILE, size=size)

    async def read_range(p: PathSpec, offset: int, size: int):
        windows.append((p.virtual, offset, size))
        yield data[offset : offset + size]

    out, io = await _head_generic(
        [PathSpec.from_str_path("/t")],
        Context(flags=flags),
        stat,
        _counted_reads(data, reads),
        read_range=read_range,
    )
    assert await materialize(out) == expected
    assert io.exit_code == 0
    assert stats == ["/t"]
    assert windows == ([] if window is None else [("/t", 0, window)])
    assert reads == (["/t"] if window is None else [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "room,expected",
    [(2, [(0, 2), (2, 2), (4, 1)]), (8, [(0, 5), (2, 3), (4, 1)])],
)
async def test_head_resumes_capped_ranges_within_the_memory_budget(
    room, expected
):
    data = b"abcdef"
    windows = []
    mount = MountRow(
        prefix="/",
        resource_type="s3",
        mode=MountMode.READ,
        calls=frozenset({"read", "read_range", "read_versioned_range"}),
    )
    vfs = Files(AsyncMock(), readers([mount]))

    async def stat(p: PathSpec) -> FileStat:
        return FileStat(
            name=p.virtual,
            type=FileType.FILE,
            size=len(data),
            fingerprint="v1",
        )

    async def read_range(p: PathSpec, offset: int, size: int):
        windows.append((offset, size))
        for byte in data[offset : offset + min(size, 2)]:
            yield bytes([byte])

    async def preview():
        out, _ = await _head_generic(
            [PathSpec.from_str_path("/t")],
            Context(flags={"bytes": "5"}, vfs=vfs),
            stat,
            _counted_reads(data, []),
            read_range=read_range,
        )
        return await _drain(out)

    token = set_mount_gate(mount.prefix, mount.mode)
    try:
        with pytest.raises(MemoryExhausted):
            await run_with_memory(MemoryBudget(4, lambda: 4), preview())
        assert not windows
        assert (
            await run_with_memory(MemoryBudget(room, lambda: 0), preview())
            == b"abcde"
        )
        assert windows == expected
    finally:
        reset_caller(token)


async def _first_lines_or_fail(p: PathSpec, n: int) -> bytes:
    if p.virtual == "/big":
        raise efbig(p)
    if p.virtual == "/locked":
        raise eacces(p)
    return b"ok\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags, asked",
    [
        ({}, 10),
        ({"lines": "2"}, 2),
        ({"lines": "0"}, None),
        ({"lines": "-1"}, None),
        ({"bytes": "3"}, None),
        ({"lines": "2", "zero_terminated": True}, None),
    ],
)
async def test_head_asks_first_lines_for_a_line_count(flags, asked):
    reads: list[str] = []
    calls: list[int] = []

    async def first_lines(p: PathSpec, n: int) -> bytes:
        calls.append(n)
        return b"a\nb\n"

    out, io = await _head_generic(
        [PathSpec.from_str_path("/t")],
        Context(flags=flags),
        _file_stat,
        _counted_reads(b"x\ny\nz\n", reads),
        first_lines,
    )
    data = await materialize(out)
    assert calls == ([] if asked is None else [asked])
    if asked is not None:
        assert (data, reads) == (b"a\nb\n", [])


@pytest.mark.asyncio
async def test_head_reads_a_file_first_lines_leaves_to_the_read():
    reads: list[str] = []

    async def first_lines(p: PathSpec, n: int) -> None:
        return None

    out, _ = await _head_generic(
        [PathSpec.from_str_path("/t")],
        Context(flags={"lines": "2"}),
        _file_stat,
        _counted_reads(b"x\ny\nz\n", reads),
        first_lines,
    )
    assert await materialize(out) == b"x\ny\n"
    assert reads == ["/t"]


@pytest.mark.asyncio
async def test_head_reads_standard_input_without_first_lines():
    async def first_lines(p: PathSpec, n: int) -> bytes:
        raise AssertionError(f"asked first_lines of {p.virtual}")

    out, io = await _head_generic(
        [PathSpec.from_str_path("-")],
        Context(flags={"lines": "1"}, stdin=b"in\nmore\n"),
        _file_stat,
        _counted_reads(b"", []),
        first_lines,
    )
    assert await materialize(out) == b"in\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_head_reports_a_failed_operand_and_prints_the_next():
    out, io = await _head_generic(
        [PathSpec.from_str_path("/big"), PathSpec.from_str_path("/small")],
        Context(flags={"lines": "1"}),
        _file_stat,
        _counted_reads(b"", []),
        _first_lines_or_fail,
    )
    assert await materialize(out) == (b"==> /big <==\n\n==> /small <==\nok\n")
    assert io.exit_code == 1
    assert await materialize(io.stderr) == (
        b"head: error reading '/big': File too large\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "names,expected",
    [
        (["/locked", "/small"], b"==> /small <==\nok\n"),
        (
            ["/small", "/locked", "/small"],
            b"==> /small <==\nok\n\n==> /small <==\nok\n",
        ),
    ],
)
async def test_head_prints_no_header_for_an_operand_it_may_not_open(
    names, expected
):
    out, io = await _head_generic(
        [PathSpec.from_str_path(name) for name in names],
        Context(flags={"lines": "1"}),
        _file_stat,
        _counted_reads(b"", []),
        _first_lines_or_fail,
    )
    assert await materialize(out) == expected
    assert io.exit_code == 1
    assert await materialize(io.stderr) == (
        b"head: cannot open '/locked' for reading: Permission denied\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,header,stderr",
    [
        (
            "/big",
            b"==> /big <==\n",
            b"head: error reading '/big': File too large\n",
        ),
        (
            "/locked",
            b"",
            b"head: cannot open '/locked' for reading: Permission denied\n",
        ),
    ],
)
async def test_head_v_keeps_one_failure_when_the_reader_stops_at_the_header(
    name, header, stderr
):
    out, io = await _head_generic(
        [PathSpec.from_str_path(name)],
        Context(flags={"lines": "1", "verbose": True}),
        _file_stat,
        _counted_reads(b"", []),
        _first_lines_or_fail,
    )
    first = await anext(out, b"")
    await close_quietly(out)
    assert first == header
    assert io.exit_code == 1
    assert await materialize(io.stderr) == stderr


@pytest.mark.asyncio
@pytest.mark.parametrize("kwargs", [{"n": -100}, {"c": -100}])
async def test_head_minus_counts_its_window_against_the_memory_budget(kwargs):
    # head -n -N and -c -N hold back a window that may never be printed, so
    # only head can count it. _drain joins the output and checks nothing,
    # where materialize checks the budget itself; the refusal must be
    # head's.
    memory = MemoryBudget(8, lambda: 0)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            memory, _drain(head_stream(_four_lines(), **kwargs))
        )


async def _four_lines():
    for part in (b"ab\n", b"cd\n", b"ef\n", b"gh\n"):
        yield part


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"),
    [
        (
            "printf 'first\\nsecond\\n' > a; { head -n 1 -; cat; } < a",
            "first\nsecond\n",
            "",
            0,
        ),
        (
            "printf 'first\\nsecond\\n' > a; exec 3< a; head -n 1 - <&3; cat <&3",
            "first\nsecond\n",
            "",
            0,
        ),
        (
            "mkdir d; exec 3< d; head -n 1 - <&3; echo rc=$?",
            "rc=1\n",
            "head: error reading 'standard input': Is a directory\n",
            0,
        ),
        (
            "mkdir d; exec 3< d; head -n 1 - a <&3; echo rc=$?",
            "==> standard input <==\nrc=1\n",
            "head: error reading 'standard input': Is a directory\n"
            "head: cannot open 'a' for reading: No such file or directory\n",
            0,
        ),
    ],
)
async def test_head_reads_shared_stdin_as_gnu_head_does(
    line, stdout, stderr, status
):
    # GNU coreutils 9.7 (debian:stable-slim): `-` on a file leaves what
    # head did not take for the next reader, and on a directory the
    # failed read is reported after the header.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


GNU_HEAD = [
    (
        "printf '1\\n2\\n3\\n' > f; head -2 f; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2 f f; echo rc=$?",
        "==> f <==\n1\n2\n\n==> f <==\n1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2 -q f f; echo rc=$?",
        "1\n2\n1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -q -2 f f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 2\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -n 1 -2 f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 2\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2 -n 1 f; echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2c f; echo; echo rc=$?",
        "1\n\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2b f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2l f; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2k f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2x f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- x\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2q f f; echo rc=$?",
        "1\n2\n1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2v f; echo rc=$?",
        "==> f <==\n1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -1 -2 f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 2\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2cq f f; echo; echo rc=$?",
        "1\n1\n\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2z f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head +2 f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "head: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -q2 f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 2\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -- -2 f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "head: cannot open '-2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -2m f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; head -99999999999999999999 f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2bc f | wc -c; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2cb f | wc -c; echo rc=$?",
        "1024\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2kc f | wc -c; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2k f | wc -c; echo rc=$?",
        "2048\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2b f | wc -c; echo rc=$?",
        "1024\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -1m f | wc -c; echo rc=$?",
        "8893\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2qc f | wc -c; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2lc f | wc -c; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2cl f | wc -c; echo rc=$?",
        "4\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2bk f | wc -c; echo rc=$?",
        "2048\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2kb f | wc -c; echo rc=$?",
        "1024\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2zz f | wc -c; echo rc=$?",
        "8893\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2vq f; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2qv f; echo rc=$?",
        "==> f <==\n1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2 -- f; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2 f --; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2n f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- n\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2c3 f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 3\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2 -c 3 f; echo; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -c 3 -2 f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 2\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2 f -q f | wc -l; echo rc=$?",
        "4\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2 f -3; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- 3\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -0 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -02 f; echo rc=$?",
        "1\n2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -2K f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- K\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2M f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- M\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2g f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- g\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2B f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- B\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2L f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- L\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2Q f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- Q\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2- f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- -\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2.5 f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- .\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -x2 f; echo rc=$?",
        "rc=1\n",
        "head: invalid option -- 'x'\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2 --bogus f; echo rc=$?",
        "rc=1\n",
        "head: unrecognized option '--bogus'\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head --bogus -2 f; echo rc=$?",
        "rc=1\n",
        "head: unrecognized option '--bogus'\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -2x --bogus f; echo rc=$?",
        "rc=1\n",
        "head: invalid trailing option -- x\n"
        "Try 'head --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -18446744073709551616 f | wc -l; echo rc=$?",
        "2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -18446744073709551616c f | wc -l; echo rc=$?",
        "2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -9999999999999999999b f | wc -l; echo rc=$?",
        "2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -99999999999999999999b f | wc -l; echo rc=$?",
        "2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head -n -2 f | wc -l; echo rc=$?",
        "1998\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; head - 2 f; echo rc=$?",
        "==> standard input <==\n"
        "\n"
        "==> f <==\n"
        "1\n"
        "2\n"
        "3\n"
        "4\n"
        "5\n"
        "6\n"
        "7\n"
        "8\n"
        "9\n"
        "10\n"
        "rc=1\n",
        "head: cannot open '2' for reading: No such file or directory\n",
        0,
    ),
    (
        "seq 1 2000 > f; head -- -2; echo rc=$?",
        "rc=1\n",
        "head: cannot open '-2' for reading: No such file or directory\n",
        0,
    ),
    (
        "seq 1 2000 | head -3; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 | head -3 -; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    # GNU's option loop checks each value as it takes it and stops at the
    # first word getopt refuses, so a bad value typed before that word is
    # the one refused; typed after it, or valid, the word is.
    (
        "head --nope -n x",
        "",
        "head: unrecognized option '--nope'\n"
        "Try 'head --help' for more information.\n",
        1,
    ),
    (
        "head -c 1 -n x -y",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -c x --nope",
        "",
        "head: invalid number of bytes: 'x'\n",
        1,
    ),
    (
        "head -c x -n y",
        "",
        "head: invalid number of bytes: 'x'\n",
        1,
    ),
    (
        "head -n 1 --nope",
        "",
        "head: unrecognized option '--nope'\n"
        "Try 'head --help' for more information.\n",
        1,
    ),
    (
        "head -n 1 -n x --nope",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -n x --nope",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -n x -c",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -n x -n 1",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -n x -n 1 --nope",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -n x -y",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "head -n y -c x",
        "",
        "head: invalid number of lines: 'y'\n",
        1,
    ),
    (
        "head -n1 -cx --nope",
        "",
        "head: invalid number of bytes: 'x'\n",
        1,
    ),
    (
        "head -nx --nope",
        "",
        "head: invalid number of lines: 'x'\n",
        1,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_HEAD)
async def test_head_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
