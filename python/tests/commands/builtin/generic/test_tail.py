import asyncio
from collections.abc import AsyncIterator
from contextlib import aclosing, suppress
from dataclasses import replace
from types import SimpleNamespace
from typing import cast

import pytest

from mirage.commands.builtin.generic.tail import (
    TailFlags,
    _held,
    _NameLost,
    parse_flags,
    tail,
    tail_generic,
    tail_multi,
)
from mirage.commands.config import Context
from mirage.commands.spec.types import FlagValue
from mirage.errors.fs import eacces, efbig, enoent
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import close_quietly
from mirage.io.types import IOResult
from mirage.shell.console import Channel
from mirage.types import (
    FileStat,
    FileType,
    MountMode,
    PathSpec,
    ReadPolicy,
    ReadSpec,
)
from mirage.utils.key_prefix import mount_key
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from tests.e2e.s3_mock import patch_s3_multi


async def _tail_generic(paths, texts, ctx, *args, **kwargs):
    parsed = parse_flags(ctx.flags)
    assert isinstance(parsed, TailFlags)
    return await tail_generic(parsed, paths, texts, ctx, *args, **kwargs)


async def _drain(gen):
    return b"".join([c async for c in gen])


async def _stream(parts):
    for part in parts:
        yield part


def _paths(*names: str) -> list[PathSpec]:
    return [
        PathSpec(
            vfs_path=mount_key(n, ""), virtual=n, directory="/d", resolved=True
        )
        for n in names
    ]


_TWENTY = b"\n".join(f"line{i}".encode() for i in range(1, 21)) + b"\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body,kwargs,expected",
    [
        (_TWENTY, {}, _TWENTY[_TWENTY.index(b"line11") :]),
        (b"a\nb\nc\n", {"n": 0}, b""),
        # GNU/POSIX `tail -n -3` is the same as `tail -n 3`.
        (b"a\nb\nc\nd\ne\n", {"n": -3}, b"c\nd\ne\n"),
        (b"abc", {"c": 0}, b""),
        (bytes(range(256)), {"c": 10}, bytes(range(246, 256))),
        # GNU documents `tail -n +0` as `+1`.
        (b"a\nb\nc\n", {"from_line": 0}, b"a\nb\nc\n"),
        (b"\x00\x01\n\x02\x03\n", {"from_line": 2}, b"\x02\x03\n"),
        (b"abcdefghij", {"from_byte": 0}, b"abcdefghij"),
    ],
)
async def test_tail_cuts(body, kwargs, expected):
    assert await _drain(tail(body, **kwargs)) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body,kwargs,expected",
    [
        (b"a\nbb\nccc\n", {"n": 2}, b"bb\nccc\n"),
        (b"hello world", {"c": 5}, b"world"),
        (b"a\nb\nc\nd\n", {"from_line": 3}, b"c\nd\n"),
        (b"abcdef", {"from_byte": 4}, b"def"),
    ],
)
async def test_tail_reads_one_byte_chunks(body, kwargs, expected):
    parts = [bytes([byte]) for byte in body]
    assert await _drain(tail(_stream(parts), **kwargs)) == expected


@pytest.mark.asyncio
async def test_tail_writes_the_last_lines_in_one_piece():
    # A piece per line costs a pipe a turn of the loop per line.
    parts = [b"1\n", b"2\n", b"3\n", b"4\n", b"5"]
    assert [c async for c in tail(_stream(parts), n=2)] == [b"4\n5"]


@pytest.mark.asyncio
async def test_tail_counts_what_it_keeps_against_the_memory_budget():
    # tail holds every byte it may still print, and nothing downstream sees
    # those bytes until the input ends, so only tail can count them. _drain
    # joins the output and checks nothing: materialize checks the budget
    # itself, refuses the nine bytes below, and passes this test for a tail
    # that stopped counting.
    memory = MemoryBudget(8, lambda: 0)
    parts = [b"ab\n", b"cd\n", b"ef\n", b"gh"]
    out = await run_with_memory(memory, _drain(tail(_stream(parts), n=1)))
    assert out == b"gh"
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            memory, _drain(tail(_stream([b"abcd", b"efgh", b"i"]), n=1))
        )


@pytest.mark.asyncio
async def test_tail_c_counts_its_window_against_the_memory_budget():
    # The same for the -c window, drained by _drain for the same reason.
    memory = MemoryBudget(8, lambda: 0)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            memory, _drain(tail(_stream([b"abcd", b"efgh", b"i"]), c=100))
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "parts,kwargs,expected",
    [
        (
            [b"hel", b"lo\nwo", b"rld\n"],
            {"from_line": 1},
            [b"hel", b"lo\nwo", b"rld\n"],
        ),
        (
            [b"a\nb\nc", b"\nd\n", b"e\n"],
            {"from_line": 3},
            [b"c", b"\nd\n", b"e\n"],
        ),
        (
            [b"abc", b"defgh", b"ij"],
            {"from_byte": 3},
            [b"c", b"defgh", b"ij"],
        ),
    ],
)
async def test_tail_passes_chunks_through_once_the_skip_is_met(
    parts, kwargs, expected
):
    assert [c async for c in tail(_stream(parts), **kwargs)] == expected


# Both of tail's own flag refusals name the refused word through gnulib's
# quote(), so a byte outside 0x20-0x7e comes back escaped rather than
# interpolated raw. Every row measured against GNU coreutils 9.4 under
# `LC_ALL=C` with a raw `bytes` argv (`tail --follow=<w>`, `tail -s <w>`).
# Mirrored in tail.test.ts.
QUOTED_WORDS = [
    ("xé", r"x\303\251"),
    ("x\r", r"x\r"),
]


def _flags(flags: dict[str, FlagValue]) -> TailFlags:
    parsed = parse_flags(flags)
    assert isinstance(parsed, TailFlags)
    return parsed


def _refusal(flags: dict[str, FlagValue]) -> tuple[str, int]:
    parsed = parse_flags(flags)
    assert isinstance(parsed, IOResult)
    assert isinstance(parsed.stderr, bytes)
    return parsed.stderr.decode(), parsed.exit_code


@pytest.mark.parametrize("value,escaped", QUOTED_WORDS)
def test_follow_refusal_quotes_the_word(value, escaped):
    assert _refusal({"follow": value}) == (
        f"tail: invalid argument '{escaped}' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    )


@pytest.mark.parametrize("value,escaped", QUOTED_WORDS)
def test_sleep_interval_refusal_quotes_the_word(value, escaped):
    assert _refusal({"sleep_interval": f"1{value}"}) == (
        f"tail: invalid number of seconds: '1{escaped}'\n",
        1,
    )


# `-s` is `xstrtod` plus `0 <= s`, and the two halves answer separately.
# Every row measured on GNU coreutils 9.4 with a raw `bytes` argv
# (`tail -s <v> f`). Mirrored in tail.test.ts.
@pytest.mark.parametrize(
    "value",
    [
        "\r1",
        "0x.8p1",
        "infinity",
    ],
)
def test_sleep_interval_accepts_every_strtod_spelling(value):
    """strtod takes LEADING whitespace, hex floats and `inf` (exit 0)."""
    assert _flags({"sleep_interval": value}).interval >= 0


@pytest.mark.parametrize(
    "value",
    [
        "1\r",
        "0xp1",
        "nan",
    ],
)
def test_sleep_interval_refuses_what_gnu_refuses(value):
    """TRAILING whitespace is not strtod's, and `0 <= nan` is false.

    `tail -s $'1\r'` was accepted by both hosts before this, because
    python's `float()` and JavaScript's `Number()` both strip trailing
    whitespace where `xstrtod` demands the whole string be consumed.
    `nan` parses and is then refused by GNU's own `0 <= s`, while `inf`
    passes both.
    """
    assert _refusal({"sleep_interval": value})[1] == 1


# `tail --follow=d` and `--follow=n` both exit 0 (measured, coreutils
# 9.4): the two candidates share no prefix, so one letter is enough.
def test_follow_accepts_an_unambiguous_prefix():
    assert _flags({"follow": "d"}).follow
    assert not _flags({"follow": "d"}).follow_name
    assert _flags({"follow": "n"}).follow_name
    assert _refusal({"follow": "nn"})[0].startswith(
        "tail: invalid argument 'nn' for '--follow'\n"
    )


# `--pid` is a decimal with an optional plus, after blanks, that fits a
# pid_t; `--max-unchanged-stats` the same count, unbounded, and only
# checked (pinned on debian:stable-slim). Mirrored in tail.test.ts.
def test_a_pid_and_an_unchanged_stats_count_are_plain_decimals():
    assert _flags({"pid": " +5"}).pid == 5
    assert _flags({}).pid is None
    assert _refusal({"pid": "-1"}) == ("tail: invalid PID: '-1'\n", 1)
    assert _refusal({"pid": "2147483648"}) == (
        "tail: invalid PID: '2147483648': "
        "Value too large for defined data type\n",
        1,
    )
    assert _flags({"max_unchanged_stats": "18446744073709551616"}).pid is None
    assert _refusal({"max_unchanged_stats": "3k"}) == (
        "tail: invalid maximum number of unchanged stats between opens: "
        "'3k'\n",
        1,
    )


@pytest.mark.asyncio
async def test_a_follow_ends_once_its_pid_is_gone():
    ws = Workspace({"/r/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await (await ws.shell("printf 'a\\n' > /r/f")).stdout_str()
        io = await ws.shell(
            "(sleep 0.2; echo b >> /r/f) & "
            "tail -f -s 0.05 --pid=$! /r/f; echo rc=$?"
        )
        assert await io.stdout_str() == "a\nb\nrc=0\n"
        io = await ws.shell("tail --pid=1 /r/f")
        assert await io.stdout_str() == "a\nb\n"
        assert await io.stderr_str() == (
            "tail: warning: PID ignored; --pid=PID is useful only when "
            "following\n"
        )
    finally:
        await ws.close()


async def _bytes_read(p):
    return {"/a": b"a1\na2\na3\n", "/b": b"b1\nb2\n"}[p.virtual]


def _stream_read(p):
    async def gen():
        for ch in {"/a": [b"a1\n", b"a2\n"], "/b": [b"b1\n"]}[p.virtual]:
            yield ch

    return gen()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "read,n,headers,expected",
    [
        (_bytes_read, 1, False, b"a3\nb2\n"),
        (_stream_read, 5, True, b"==> /a <==\na1\na2\n\n==> /b <==\nb1\n"),
    ],
)
async def test_tail_multi(read, n, headers, expected):
    # A reader may hand bytes or a stream; headers separate the files.
    out = await _drain(
        tail_multi(_paths("/a", "/b"), read=read, n=n, show_headers=headers)
    )
    assert out == expected


# A reader that stops early closes what tail reads before tail's own close
# returns: a redirect's tail leaves the descriptor at the file's end as it
# closes, and the next command reads the descriptor from there.
@pytest.mark.asyncio
async def test_closing_tail_closes_the_input_it_reads_first():
    closed: list[str] = []

    def read(p):
        async def opened():
            try:
                yield b"a\n"
                yield b"b\n"
            finally:
                closed.append(p.virtual)

        return opened()

    out = tail_multi(_paths("/a"), read=read, selected=True)
    assert await anext(out) == b"a\n"
    await out.aclose()
    assert closed == ["/a"]


@pytest.mark.asyncio
async def test_tail_heads_no_operand_whose_open_is_refused():
    def read(p):
        async def opened():
            if p.virtual == "/locked":
                raise eacces(p)
            yield b"ok\n"

        return opened()

    fs = _Growing({"/locked": b"", "/small": b""})
    stream, io = await _tail_generic(
        _paths("/locked", "/small"),
        [],
        Context(flags={"lines": "1"}),
        fs.stat,
        read,
    )
    assert await _drain(stream) == b"==> /small <==\nok\n"
    assert io.exit_code == 1
    assert io.stderr == (
        b"tail: cannot open '/locked' for reading: Permission denied\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_at_header", [False, True])
async def test_tail_reports_a_failed_operand_and_prints_the_next(
    stop_at_header,
):
    async def last_lines(p: PathSpec, n: int) -> bytes:
        if p.virtual == "/big":
            raise efbig(p)
        if p.virtual == "/gone":
            raise enoent(p)
        return b"ok\n"

    fs = _Growing({"/big": b"", "/gone": b"", "/small": b""})
    stream, io = await _tail_generic(
        _paths("/big", "/gone", "/small"),
        [],
        Context(flags={"lines": "1"}),
        fs.stat,
        fs.read,
        last_lines=last_lines,
    )
    if stop_at_header:
        assert await anext(stream) == b"==> /big <==\n"
        await stream.aclose()
        assert (io.exit_code, io.stderr) == (
            1,
            b"tail: error reading '/big': File too large\n",
        )
        return
    assert await _drain(stream) == b"==> /big <==\n\n==> /small <==\nok\n"
    assert io.exit_code == 1
    assert io.stderr == (
        b"tail: error reading '/big': File too large\n"
        b"tail: cannot open '/gone' for reading: No such file or directory\n"
    )


class _Growing:
    """A fake mount whose files the test grows between polls."""

    def __init__(
        self, data: dict[str, bytes | None], sized: bool = True
    ) -> None:
        # A None entry is a directory.
        self.data = data
        self.sized = sized
        self.whole_reads = 0
        self.ranged = 0
        self.windows: list[int | None] = []

    async def stat(self, p: PathSpec) -> FileStat:
        if p.virtual not in self.data:
            raise FileNotFoundError(p.virtual)
        body = self.data[p.virtual]
        if body is None:
            return FileStat(
                name=p.virtual.rsplit("/", 1)[-1], type=FileType.DIRECTORY
            )
        return FileStat(
            name=p.virtual.rsplit("/", 1)[-1],
            size=len(body) if self.sized else None,
            type=FileType.FILE,
        )

    async def read(self, p: PathSpec) -> bytes:
        self.whole_reads += 1
        return self.data[p.virtual]

    async def read_range(
        self, p: PathSpec, offset: int, size: int | None
    ) -> AsyncIterator[bytes]:
        self.windows.append(size)
        end = None if size is None else offset + size
        window = self.data[p.virtual][offset:end]
        self.ranged += len(window)
        yield window


class _GoneAtRead(_Growing):
    """A fake whose file is gone at the read that follows a poll's stat,
    once, as a rotation landing between the two leaves it."""

    def __init__(
        self, data: dict[str, bytes | None], sized: bool = True
    ) -> None:
        super().__init__(data, sized)
        self.trip = False

    def _tripped(self, p: PathSpec) -> bool:
        if not self.trip:
            return False
        self.trip = False
        raise FileNotFoundError(p.virtual)

    async def read(self, p: PathSpec) -> bytes:
        self._tripped(p)
        return await super().read(p)

    async def read_range(
        self, p: PathSpec, offset: int, size: int | None
    ) -> AsyncIterator[bytes]:
        self._tripped(p)
        async for chunk in super().read_range(p, offset, size):
            yield chunk


async def _drain_for(gen, seconds: float) -> list[bytes]:
    chunks: list[bytes] = []

    async def drain() -> None:
        async for chunk in gen:
            chunks.append(chunk)

    task = asyncio.create_task(drain())
    await asyncio.sleep(seconds)
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task
    return chunks


def _follow_opts(**flags) -> Context:
    return Context(flags={"follow": True, "sleep_interval": "0.02", **flags})


@pytest.mark.asyncio
async def test_follow_prints_what_a_file_gains_and_notes_truncation():
    fs = _Growing({"/d/log": b"l1\nl2\n"})
    stream, io = await _tail_generic(
        _paths("/d/log"), [], _follow_opts(), fs.stat, fs.read, fs.read_range
    )

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += b"l3\n"
        await asyncio.sleep(0.06)
        fs.data["/d/log"] = b"z\n"
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += b"y\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.35)
    await grower
    assert b"".join(chunks) == b"l1\nl2\nl3\nz\ny\n"
    assert io.stderr == b"tail: /d/log: file truncated\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_follow_reads_whole_when_the_backend_has_no_range():
    fs = _Growing({"/d/log": b"a\n"})
    stream, _ = await _tail_generic(
        _paths("/d/log"), [], _follow_opts(), fs.stat, fs.read
    )

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += b"b\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.2)
    await grower
    assert b"".join(chunks) == b"a\nb\n"


@pytest.mark.asyncio
async def test_follow_reads_a_size_unknown_file_from_where_it_left_off():
    fs = _Growing({"/d/log": b"a\n"}, sized=False)
    stream, io = await _tail_generic(
        _paths("/d/log"), [], _follow_opts(), fs.stat, fs.read, fs.read_range
    )

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += b"b\n"
        await asyncio.sleep(0.06)
        fs.data["/d/log"] = b"z\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.25)
    await grower
    assert b"".join(chunks) == b"a\nb\nz\n"
    assert io.stderr == b"tail: /d/log: file truncated\n"
    assert fs.whole_reads == 1


class _Streamed(_Growing):
    """A fake with no ranged read whose whole read is a stream of
    ``CHUNK_SIZE`` pieces, and a dispatcher over it that records what each
    poll asks for."""

    def __init__(
        self, data: dict[str, bytes | None], sized: bool = True
    ) -> None:
        super().__init__(data, sized)
        self.asked: list[dict] = []

    async def read(self, p: PathSpec) -> AsyncIterator[bytes]:
        self.whole_reads += 1
        body = self.data[p.virtual]
        for at in range(0, len(body), CHUNK_SIZE):
            await asyncio.sleep(0)
            yield body[at : at + CHUNK_SIZE]

    async def dispatch(self, name: str, p: PathSpec, **kwargs):
        if name == "stat":
            return await self.stat(p), IOResult()
        self.asked.append(kwargs)
        return self.read(p), IOResult()


@pytest.mark.asyncio
@pytest.mark.parametrize("sized", [True, False], ids=["sized", "unsized"])
@pytest.mark.parametrize("dispatched", [False, True], ids=["bare", "dispatch"])
async def test_follow_streams_a_backend_with_no_range_past_what_it_showed(
    sized, dispatched
):
    # With no ranged read a poll reads the file whole, but as a stream it
    # skips through: what it prints comes a chunk at a time, never the
    # file joined, and a truncation is still noticed.
    fs = _Streamed({"/d/log": b"a\n"}, sized=sized)
    ctx = _follow_opts()
    if dispatched:
        ctx = replace(
            ctx, vfs=cast(Files, SimpleNamespace(dispatch=fs.dispatch))
        )
    stream, io = await _tail_generic(
        _paths("/d/log"), [], ctx, fs.stat, fs.read
    )
    big = b"x" * (3 * CHUNK_SIZE) + b"\n"

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += big
        await asyncio.sleep(0.08)
        fs.data["/d/log"] = b"z\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.3)
    await grower
    assert b"".join(chunks) == b"a\n" + big + b"z\n"
    assert io.stderr == b"tail: /d/log: file truncated\n"
    assert max(len(chunk) for chunk in chunks) <= CHUNK_SIZE
    assert all(
        ask == {"filetype": None, "direct": True, "stream": True}
        for ask in fs.asked
    )
    assert len(fs.asked) == (fs.whole_reads - 1 if dispatched else 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("sized", [True, False], ids=["sized", "unsized"])
async def test_follow_streams_a_ranged_poll_a_chunk_at_a_time(sized):
    # A backend that reads windows answers a poll with what the file
    # gained, which goes out as it is read, never joined first.
    fs = _Growing({"/d/log": b"a\n"}, sized=sized)
    stream, io = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    big = b"x" * (3 * CHUNK_SIZE) + b"\n"

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += big
        await asyncio.sleep(0.08)
        fs.data["/d/log"] = b"z\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.3)
    await grower
    assert b"".join(chunks) == b"a\n" + big + b"z\n"
    assert io.stderr == b"tail: /d/log: file truncated\n"
    assert max(len(chunk) for chunk in chunks) <= CHUNK_SIZE


@pytest.mark.asyncio
@pytest.mark.parametrize("sized", [True, False], ids=["sized", "unsized"])
async def test_follow_reads_a_large_gain_a_window_at_a_time(sized):
    # A poll asks a ranged backend for a window at a time, so a burst the
    # file gained is never one read of all of it.
    fs = _Growing({"/d/log": b"a\n"}, sized=sized)
    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    big = b"x" * (5 << 19) + b"\n"

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += big

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.3)
    await grower
    assert b"".join(chunks) == b"a\n" + big
    assert all(size is not None and size <= 1 << 20 for size in fs.windows)


@pytest.mark.asyncio
async def test_follow_reads_only_the_end_of_a_file_for_its_first_print():
    fs = _Growing({"/d/log": b"x" * (8 << 20) + b"\nlast\n"})
    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(lines="1"),
        fs.stat,
        fs.read,
        fs.read_range,
    )

    async def grow() -> None:
        await asyncio.sleep(0.05)
        fs.data["/d/log"] += b"more\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.15)
    await grower
    assert b"".join(chunks) == b"last\nmore\n"
    assert fs.whole_reads == 0
    assert fs.ranged < 1 << 20


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [{"lines": "0"}, {"bytes": "0"}])
async def test_a_zero_count_follow_prints_only_what_the_file_gains(count):
    fs = _Growing({"/d/log": b"old\n"}, sized=False)
    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(**count),
        fs.stat,
        fs.read,
        fs.read_range,
    )

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/log"] += b"new\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.2)
    await grower
    assert b"".join(chunks) == b"new\n"


@pytest.mark.asyncio
async def test_a_reader_that_stops_at_the_header_closes_the_first_read():
    closed: list[str] = []

    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        try:
            yield b"a\n"
            yield b"b\n"
        finally:
            closed.append(p.virtual)

    fs = _Growing({"/d/log": b"a\nb\n"})
    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(lines="+1", verbose=True),
        fs.stat,
        read,
    )
    async with aclosing(stream) as output:
        assert (await anext(output)).startswith(b"==> ")
    assert closed == ["/d/log"]


@pytest.mark.asyncio
async def test_follow_reports_a_first_print_that_fails_partway():
    # A count of lines to skip reports the read error and drops the file;
    # under -n +1 the same error ends tail (see the next test).
    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        yield b"a\nb\n"
        raise efbig(p)

    fs = _Growing({"/d/log": b"a\nb\n"})
    stream, io = await _tail_generic(
        _paths("/d/log"), [], _follow_opts(lines="+2"), fs.stat, read
    )
    assert b"".join(await _drain_for(stream, 0.1)) == b"b\n"
    assert io.stderr == (
        b"tail: error reading '/d/log': File too large\n"
        b"tail: no files remaining\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [{"lines": "+1"}, {"bytes": "+1"}])
async def test_follow_ends_at_a_read_error_in_a_one_pass_print(count):
    # GNU reads a byte count, or -n +1, in one pass, and a read error there
    # exits 1 at once: the next operand never prints and nothing is
    # followed, so no `no files remaining` either.
    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        if p.virtual == "/d/log":
            yield b"a\n"
            raise efbig(p)
        yield b"other\n"

    fs = _Growing({"/d/log": b"a\n", "/d/other": b"other\n"})
    stream, io = await _tail_generic(
        _paths("/d/log", "/d/other"), [], _follow_opts(**count), fs.stat, read
    )
    assert b"".join(await _drain_for(stream, 0.1)) == b"==> /d/log <==\na\n"
    assert io.stderr == b"tail: error reading '/d/log': File too large\n"
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_follow_prints_a_repeated_operand_once_per_occurrence():
    fs = _Growing({"/d/f": b"l1\n"})
    stream, _ = await _tail_generic(
        _paths("/d/f", "/d/f"),
        [],
        _follow_opts(),
        fs.stat,
        fs.read,
        fs.read_range,
    )

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/f"] += b"l2\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.2)
    await grower
    assert b"".join(chunks) == (
        b"==> /d/f <==\nl1\n\n==> /d/f <==\nl1\n"
        b"\n==> /d/f <==\nl2\n\n==> /d/f <==\nl2\n"
    )


@pytest.mark.asyncio
async def test_follow_names_a_raw_byte_file_in_its_first_header():
    # A name byte that is not UTF-8 is written as that byte, as GNU tail
    # writes the name it was given. Mirrored in tail.test.ts.
    name = "/d/x" + chr(0xDCFF)
    fs = _Growing({name: b"l1\n"})
    stream, _ = await _tail_generic(
        _paths(name),
        [],
        _follow_opts(verbose=True),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    chunks = await _drain_for(stream, 0.06)
    assert b"".join(chunks) == b"==> /d/x\xff <==\nl1\n"


async def _printed(job, want: bytes) -> bytes:
    shown = b""
    for _ in range(40):
        shown = await job.console.snapshot(Channel.STDOUT)
        if shown == want:
            break
        await asyncio.sleep(0.05)
    return shown


@pytest.mark.asyncio
@pytest.mark.parametrize("warm", [False, True], ids=["cold", "warm"])
@pytest.mark.parametrize("policy", [ReadPolicy.FRESH, ReadPolicy.BOUNDED])
async def test_follow_prints_each_append_past_the_file_cache(policy, warm):
    # A follow polls at the dispatcher for what the backend holds now: neither
    # the cached body nor the stat the freshness probe kept has the bytes
    # it waits for, under either read policy.
    objects = {"log": b"l1\n"}
    vfs = S3VFS(
        S3Config(
            bucket="b",
            region="us-east-1",
            aws_access_key_id="x",
            aws_secret_access_key="x",
        )
    )
    with patch_s3_multi({"b": objects}):
        ws = Workspace(
            {"/s3": vfs}, mode=MountMode.WRITE, read=ReadSpec(policy=policy)
        )
        try:
            if warm:
                await (await ws.shell("cat /s3/log")).stdout_str()
            await ws.shell("tail -f -s 0.05 /s3/log &")
            job = ws.job_table.get(1, ws.default_session_id)
            assert job is not None
            assert await _printed(job, b"l1\n") == b"l1\n"
            for body in (b"l1\nl2\n", b"l1\nl2\nl3\n"):
                objects["log"] = body
                assert await _printed(job, body) == body
            assert (await ws.shell("kill %1")).exit_code == 0
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_follow_name_with_retry_waits_for_a_directory_to_be_replaced():
    # Pinned on coreutils 9.7: `tail -F dir` reports the directory
    # without giving up, keeps the name, and announces `has become
    # accessible` once a file stands there.
    fs = _Growing({"/d/dir": None})
    stream, io = await _tail_generic(
        _paths("/d/dir"),
        [],
        _follow_opts(F=True),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None

    async def replace() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/dir"] = b"born\n"

    grower = asyncio.create_task(replace())
    chunks = await _drain_for(stream, 0.2)
    await grower
    assert b"".join(chunks) == b"born\n"
    assert io.stderr == (
        b"tail: error reading '/d/dir': Is a directory\n"
        b"tail: /d/dir: cannot follow end of this type of file\n"
        b"tail: '/d/dir' has become accessible\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,suffix",
    [
        ({"follow": True}, b"; giving up on this name"),
        ({"follow": "descriptor", "retry": True}, b""),
    ],
)
async def test_follow_gives_up_on_a_directory_without_name_retry(
    flags, suffix
):
    # Pinned on coreutils 9.7: without --retry the suffix says so; a
    # descriptor follow with --retry drops the suffix but gives up too.
    fs = _Growing({"/d/dir": None})
    stream, io = await _tail_generic(
        _paths("/d/dir"),
        [],
        _follow_opts(**flags),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is None
    assert io.exit_code == 1
    assert io.stderr.endswith(
        b"tail: error reading '/d/dir': Is a directory\n"
        b"tail: /d/dir: cannot follow end of this "
        b"type of file" + suffix + b"\ntail: no files remaining\n"
    )


@pytest.mark.asyncio
async def test_retry_without_follow_warns_and_tails_anyway():
    # Pinned on coreutils 9.7: the warning comes first, the tail is
    # printed as if --retry were not there, and the status is the
    # operands' own.
    fs = _Growing({"/d/f": b"l1\nl2\n"})
    stream, io = await _tail_generic(
        _paths("/d/f"),
        [],
        Context(flags={"retry": True, "lines": "1"}),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None
    assert await _drain(stream) == b"l2\n"
    assert io.stderr == (
        b"tail: warning: --retry ignored; --retry is useful "
        b"only when following\n"
    )
    assert io.exit_code == 0
    stream, io = await _tail_generic(
        _paths("/d/nope"),
        [],
        Context(flags={"retry": True}),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is None
    assert io.stderr.startswith(
        b"tail: warning: --retry ignored; --retry is useful only when "
        b"following\ntail: "
    )
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_follow_switches_headers_as_files_take_turns():
    fs = _Growing({"/d/p": b"p\n", "/d/q": b"q\n"})
    stream, _ = await _tail_generic(
        _paths("/d/p", "/d/q"),
        [],
        _follow_opts(),
        fs.stat,
        fs.read,
        fs.read_range,
    )

    async def grow() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/p"] += b"p2\n"
        await asyncio.sleep(0.06)
        fs.data["/d/q"] += b"q2\n"
        await asyncio.sleep(0.06)
        fs.data["/d/q"] += b"q3\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.35)
    await grower
    assert b"".join(chunks) == (
        b"==> /d/p <==\np\n\n==> /d/q <==\nq\n"
        b"\n==> /d/p <==\np2\n\n==> /d/q <==\nq2\nq3\n"
    )


@pytest.mark.asyncio
async def test_retry_waits_for_a_file_to_appear():
    fs = _Growing({})
    stream, io = await _tail_generic(
        _paths("/d/later"),
        [],
        Context(flags={"F": True, "sleep_interval": "0.02"}),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None

    async def appear() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/later"] = b"born\n"

    grower = asyncio.create_task(appear())
    chunks = await _drain_for(stream, 0.25)
    await grower
    assert b"".join(chunks) == b"born\n"
    assert b"tail: '/d/later' has appeared;  following new file\n" in io.stderr


@pytest.mark.asyncio
async def test_retry_under_a_descriptor_covers_the_initial_open_only():
    fs = _Growing({})
    stream, io = await _tail_generic(
        _paths("/d/later"),
        [],
        Context(
            flags={"F": True, "follow": "descriptor", "sleep_interval": "0.02"}
        ),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None
    assert io.stderr.startswith(
        b"tail: warning: --retry only effective for the initial open\ntail: "
    )
    assert io.stderr.endswith(b"No such file or directory\n")

    async def appear_then_vanish() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/later"] = b"born\n"
        await asyncio.sleep(0.1)
        del fs.data["/d/later"]

    grower = asyncio.create_task(appear_then_vanish())
    chunks = await _drain_for(stream, 0.3)
    await grower
    assert b"".join(chunks) == b"born\n"
    assert io.stderr.endswith(
        b"tail: '/d/later' has appeared;  following new file\n"
    )


@pytest.mark.asyncio
async def test_follow_by_name_reports_a_file_that_vanishes():
    fs = _Growing({"/d/gone": b"x\n"})
    stream, io = await _tail_generic(
        _paths("/d/gone"),
        [],
        _follow_opts(follow="name"),
        fs.stat,
        fs.read,
        fs.read_range,
    )

    async def vanish() -> None:
        await asyncio.sleep(0.06)
        del fs.data["/d/gone"]

    grower = asyncio.create_task(vanish())
    chunks = await _drain_for(stream, 0.25)
    await grower
    assert b"".join(chunks) == b"x\n"
    # Pinned on coreutils 9.7: without --retry the loss is the bare
    # error, not the inaccessible name GNU words only while it waits.
    assert io.stderr == (
        b"tail: /d/gone: No such file or directory\ntail: no files remaining\n"
    )
    assert io.exit_code == 1


def test_follow_flags_parse_gnu_spellings():
    parsed = _flags({"F": True})
    assert parsed.follow and parsed.follow_name and parsed.retry
    assert _flags({"follow": "name"}).follow_name
    assert not _flags({"follow": True}).follow_name
    # Scan order is dict order: the later of -f/--follow and -F picks the
    # mode, and -F's --retry half stays on either way.
    later_descriptor = _flags({"F": True, "follow": "descriptor"})
    assert later_descriptor.follow and later_descriptor.retry
    assert not later_descriptor.follow_name
    later_f = _flags({"F": True, "follow": True})
    assert later_f.retry and not later_f.follow_name
    later_big_f = _flags({"follow": True, "F": True})
    assert later_big_f.retry and later_big_f.follow_name
    only_retry = _flags({"follow": "name", "retry": True})
    assert only_retry.follow_name and only_retry.retry
    assert not _flags({"retry": True}).follow
    assert _flags({"follow": True, "sleep_interval": "0.5"}).interval == 0.5


@pytest.mark.asyncio
@pytest.mark.parametrize("sized", [True, False])
async def test_follow_name_with_retry_waits_out_a_directory_replacing_the_file(
    sized,
):
    # Pinned on coreutils 9.7: a directory standing where the followed
    # file was is `has been replaced with an untailable file`; -F keeps
    # the name and reads the file that replaces it from the start, as
    # `has become accessible`. A size-unknown backend must not read the
    # directory whole to find that out.
    fs = _Growing({"/d/f": b"a\n"}, sized=sized)
    stream, io = await _tail_generic(
        _paths("/d/f"),
        [],
        _follow_opts(F=True),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None

    async def replace() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/f"] = None
        await asyncio.sleep(0.06)
        fs.data["/d/f"] = b"b\n"

    grower = asyncio.create_task(replace())
    chunks = await _drain_for(stream, 0.25)
    await grower
    assert b"".join(chunks) == b"a\nb\n"
    assert io.stderr == (
        b"tail: '/d/f' has been replaced with an untailable file\n"
        b"tail: '/d/f' has become accessible\n"
    )


@pytest.mark.asyncio
async def test_follow_descriptor_prints_nothing_while_a_directory_stands_there():
    # GNU keeps reading the descriptor it opened, which gains nothing.
    fs = _Growing({"/d/f": b"a\n"})
    stream, io = await _tail_generic(
        _paths("/d/f"), [], _follow_opts(), fs.stat, fs.read, fs.read_range
    )
    assert stream is not None

    async def replace() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/f"] = None

    grower = asyncio.create_task(replace())
    chunks = await _drain_for(stream, 0.2)
    await grower
    assert b"".join(chunks) == b"a\n"
    assert not io.stderr
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("sized", [True, False])
async def test_follow_name_treats_a_read_that_finds_nothing_as_inaccessible(
    sized,
):
    # A rotation can land between a poll's stat and its read; -F then
    # takes the same road as a failed stat, `has become inaccessible`,
    # and picks the name up again from the start when it is back.
    fs = _GoneAtRead({"/d/f": b"a\n"}, sized=sized)
    stream, io = await _tail_generic(
        _paths("/d/f"),
        [],
        _follow_opts(F=True),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None

    async def rotate() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/f"] = b"a\nb\n"
        fs.trip = True

    grower = asyncio.create_task(rotate())
    chunks = await _drain_for(stream, 0.3)
    await grower
    assert b"".join(chunks) == b"a\na\nb\n"
    assert io.stderr == (
        b"tail: '/d/f' has become inaccessible: No such file or directory\n"
        b"tail: '/d/f' has appeared;  following new file\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("flags", [{"F": True}, {"f": True, "retry": True}])
async def test_retry_waits_for_an_operand_whose_first_read_fails(flags):
    # The first read is the open (there is no handle to hold), so one
    # that fails after the operand's stat passed is a failed open:
    # reported as the stat's failure would have been, and waited for
    # under --retry, which covers the initial open under a descriptor
    # follow too.
    fs = _GoneAtRead({"/d/f": b"a\n"})
    fs.trip = True
    stream, io = await _tail_generic(
        _paths("/d/f"),
        [],
        _follow_opts(**flags),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None
    chunks = await _drain_for(stream, 0.3)
    assert b"".join(chunks) == b"a\n"
    assert io.exit_code == 1
    assert io.stderr == (
        (
            b"tail: warning: --retry only effective for the initial open\n"
            if "f" in flags
            else b""
        )
        + b"tail: cannot open '/d/f' for reading: No such file or directory\n"
        b"tail: '/d/f' has appeared;  following new file\n"
    )


@pytest.mark.asyncio
async def test_follow_without_retry_gives_up_on_a_failed_first_read():
    fs = _GoneAtRead({"/d/f": b"a\n"})
    fs.trip = True
    stream, io = await _tail_generic(
        _paths("/d/f"),
        [],
        _follow_opts(f=True),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None
    chunks = await _drain_for(stream, 0.3)
    assert chunks == []
    assert io.stderr == (
        b"tail: cannot open '/d/f' for reading: No such file or directory\n"
        b"tail: no files remaining\n"
    )
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_follow_name_without_retry_gives_up_on_a_read_that_finds_nothing():
    fs = _GoneAtRead({"/d/f": b"a\n"})
    stream, io = await _tail_generic(
        _paths("/d/f"),
        [],
        _follow_opts(follow="name"),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert stream is not None

    async def rotate() -> None:
        await asyncio.sleep(0.06)
        fs.data["/d/f"] = b"a\nb\n"
        fs.trip = True

    grower = asyncio.create_task(rotate())
    chunks = await _drain_for(stream, 0.3)
    await grower
    assert b"".join(chunks) == b"a\n"
    assert io.stderr == (
        b"tail: /d/f: No such file or directory\ntail: no files remaining\n"
    )
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_follow_infinite_interval_never_polls():
    """`tail -f -s inf` waits forever, so growth is never picked up.

    GNU accepts `inf`: its test is `xstrtod(...) && 0 <= s` and `inf`
    passes both halves (measured, coreutils 9.4). `asyncio.sleep(inf)`
    already waits, so this is a guard rather than a fix -- the
    TypeScript twin needed the fix, because `setTimeout` holds a 32-bit
    signed delay and clamps `Infinity` to 1ms, which polls continuously.
    Both hosts must report the same thing here: the first window and
    nothing after it.
    """
    fs = _Growing({"/d/log": b"l1\nl2\n"})
    stream, io = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(sleep_interval="inf"),
        fs.stat,
        fs.read,
        fs.read_range,
    )

    async def grow() -> None:
        await asyncio.sleep(0.04)
        fs.data["/d/log"] += b"l3\n"
        await asyncio.sleep(0.04)
        fs.data["/d/log"] += b"l4\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.25)
    await grower
    assert b"".join(chunks) == b"l1\nl2\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags, asked",
    [
        ({}, 10),
        ({"lines": "2"}, 2),
        ({"lines": "-2"}, 2),
        ({"lines": "+2"}, None),
        ({"bytes": "2"}, None),
    ],
)
async def test_tail_asks_last_lines_for_a_count_from_the_end(flags, asked):
    fs = _Growing({"/d/log": b"a\nb\nc\n"})
    calls: list[int] = []

    async def last_lines(p: PathSpec, n: int) -> bytes:
        calls.append(n)
        return b"c\n"

    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        Context(flags=flags),
        fs.stat,
        fs.read,
        None,
        last_lines,
    )
    data = await _drain(stream)
    assert calls == ([] if asked is None else [asked])
    if asked is not None:
        assert data == b"c\n"


@pytest.mark.asyncio
async def test_follow_streams_what_the_mount_hands_over_first_print_included():
    fs = _Growing({"/d/log": b"a\nb\nc\n"})
    landed = asyncio.Queue[bytes]()
    asked: list[int] = []

    async def last_lines(p: PathSpec, n: int) -> bytes:
        raise AssertionError("a follow asked for the last lines")

    async def added():
        yield b"c\n"
        while True:
            yield await landed.get()

    async def follow(p: PathSpec, n: int, interval: float):
        asked.append((n, interval))
        return added()

    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(lines="1"),
        fs.stat,
        fs.read,
        fs.read_range,
        last_lines,
        follow,
    )

    async def land() -> None:
        await asyncio.sleep(0.05)
        await landed.put(b"d\n")

    lander = asyncio.create_task(land())
    chunks = await _drain_for(stream, 0.15)
    await lander
    assert b"".join(chunks) == b"c\nd\n"
    assert asked == [(1, 0.02)]


@pytest.mark.asyncio
async def test_a_reader_that_stops_at_the_header_closes_the_follow():
    fs = _Growing({"/d/log": b"a\nb\nc\n"})
    closed: list[bool] = []

    class _Added:
        def __aiter__(self):
            return self

        async def __anext__(self) -> bytes:
            raise AssertionError("the follow was read")

        async def aclose(self) -> None:
            closed.append(True)

    async def last_lines(p: PathSpec, n: int) -> bytes:
        return b"c\n"

    async def follow(p: PathSpec, n: int, interval: float):
        return _Added()

    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(lines="1", verbose=True),
        fs.stat,
        fs.read,
        fs.read_range,
        last_lines,
        follow,
    )
    assert await anext(stream) == b"==> /d/log <==\n"
    await close_quietly(stream)
    assert closed == [True]


@pytest.mark.asyncio
async def test_a_polled_follow_reads_its_first_print_whole():
    # The polls go on from where the first print ended, so it is the
    # whole file's length, never the last lines' alone.
    fs = _Growing({"/d/log": b"a\nb\n"})

    async def last_lines(p: PathSpec, n: int) -> bytes:
        raise AssertionError("a polled follow asked for the last lines")

    async def follow(p: PathSpec, n: int, interval: float) -> None:
        return None

    stream, _ = await _tail_generic(
        _paths("/d/log"),
        [],
        _follow_opts(lines="1"),
        fs.stat,
        fs.read,
        fs.read_range,
        last_lines,
        follow,
    )

    async def grow() -> None:
        await asyncio.sleep(0.05)
        fs.data["/d/log"] += b"c\n"

    grower = asyncio.create_task(grow())
    chunks = await _drain_for(stream, 0.15)
    await grower
    assert b"".join(chunks) == b"b\nc\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,checks,expected",
    [
        ({"lines": "+2"}, 0, b"last"),
        ({"bytes": "+3"}, 0, b"last"),
        ({"bytes": "4"}, 1, b"last"),
    ],
)
async def test_tail_checks_size_only_to_seek(flags, checks, expected):
    fs = _Growing({"/d/log": b"x\nlast"})
    sizes = []

    async def size_of(path):
        sizes.append(path.virtual)
        return 6

    stream, io = await _tail_generic(
        _paths("/d/log"),
        [],
        Context(flags=flags),
        fs.stat,
        fs.read,
        fs.read_range,
        size_of=size_of,
    )
    assert sizes == []
    assert await _drain(stream) == expected
    assert io.exit_code == 0
    assert sizes == ["/d/log"] * checks
    assert fs.windows == [4] * checks


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sized,remaining,windows,whole_reads",
    [
        (True, 4, [4], 0),
        (False, 4, [], 1),
        (True, 0, [1], 0),
        (
            True,
            (1 << 20) + 1,
            [1 << 16, 1 << 16, 1 << 18, (1 << 19) + (1 << 17) + 1],
            0,
        ),
    ],
)
async def test_tail_seeks_past_a_large_prefix(
    sized, remaining, windows, whole_reads
):
    skip = 1 << 20
    data = b"x" * skip + b"y" * remaining
    fs = _Growing({"/d/log": data}, sized=sized)
    stream, io = await _tail_generic(
        _paths("/d/log"),
        [],
        Context(flags={"bytes": f"+{skip + 1}"}),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert await _drain(stream) == data[skip:]
    assert io.exit_code == 0
    assert fs.windows == windows
    assert fs.whole_reads == whole_reads


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "size,room,reread",
    [
        (3 * CHUNK_SIZE + 3, 1 << 20, 0),
        (3 * CHUNK_SIZE + 3, 2 * CHUNK_SIZE, 3 * CHUNK_SIZE),
        (1 << 20, 2 << 20, 0),
        ((1 << 20) + 1, 2 << 20, (1 << 20) - CHUNK_SIZE),
    ],
)
async def test_tail_reuses_only_the_windows_that_fit(size, room, reread):
    line = b"a" + b"b" * (size - CHUNK_SIZE - 3) + b"c" * CHUNK_SIZE
    fs = _Growing({"/d/log": b"x\n" + line})
    stream, io = await _tail_generic(
        _paths("/d/log"),
        [],
        Context(flags={"lines": "1"}),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    assert (
        await run_with_memory(MemoryBudget(room, lambda: 0), _drain(stream))
        == line
    )
    assert io.exit_code == 0
    assert fs.ranged == size + reread
    assert fs.whole_reads == 0


@pytest.mark.asyncio
async def test_tail_drops_the_suffix_when_a_short_window_forces_a_restart():
    fs = _Growing({"/d/log": b"x\n" + b"a" * (CHUNK_SIZE + 1)})

    async def short(path, *, offset, size):
        if offset == 0:
            fs.data[path.virtual] = b"x\nnew"
            yield b"x"
        else:
            yield b"a" * size

    stream, io = await _tail_generic(
        _paths("/d/log"),
        [],
        Context(flags={"lines": "1"}),
        fs.stat,
        fs.read,
        short,
    )
    assert await _drain(stream) == b"new"
    assert io.exit_code == 0
    assert fs.whole_reads == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,expected,maximum",
    [
        ({"lines": "2"}, 16, 16384),
        ({"bytes": "1000"}, 1000, 1000),
        ({"lines": str(2 << 20)}, 16 << 20, 17 << 20),
    ],
)
async def test_seekable_tail_keeps_only_a_range_window(
    flags, expected, maximum
):
    size = 40 << 20
    requested = 0
    block = b"1234567\n" * 2048

    async def stat(path):
        return FileStat(name="log", type=FileType.FILE, size=size)

    async def read(path):
        raise AssertionError("a known-size range reader must not scan forward")
        yield b""

    async def read_range(path, *, offset, size):
        nonlocal requested
        assert size <= 1 << 20
        requested += size
        for at in range(offset, offset + size, len(block)):
            count = min(len(block), offset + size - at)
            shift = at % 8
            yield (block + block[:8])[shift : shift + count]

    async def run():
        source, io = await _tail_generic(
            _paths("/d/log"), [], Context(flags=flags), stat, read, read_range
        )
        seen = 0
        async for part in source:
            assert len(part) <= 16384
            seen += len(part)
        assert seen == expected
        assert io.exit_code == 0

    await run_with_memory(MemoryBudget(32 << 20, lambda: 0), run())
    assert requested <= maximum + expected


@pytest.mark.asyncio
@pytest.mark.parametrize("flags", [{"lines": "1"}, {"bytes": "4"}])
async def test_a_zero_stat_size_does_not_hide_streamed_bytes(flags):
    data = b"first\nlast"

    async def stat(path):
        return FileStat(name="pipe", type=FileType.FILE, size=0, mode=0o600)

    async def read(path):
        yield data

    async def read_range(path, *, offset, size):
        raise AssertionError(
            f"a zero-size stat does not establish a seekable file: {data!r}"
        )
        yield b""

    source, io = await _tail_generic(
        _paths("/pipe"), [], Context(flags=flags), stat, read, read_range
    )
    assert await _drain(source) == b"last"
    assert io.exit_code == 0


def test_tail_q(env):
    env.create_file("a.txt", b"aaa\n")
    result = env.run("tail -q /data/a.txt")
    assert "aaa" in result


def test_tail_v(env):
    env.create_file("a.txt", b"aaa\n")
    result = env.run("tail -v /data/a.txt")
    assert "aaa" in result


GNU_TAIL = [
    (
        "seq 20 > f; tail f",
        "11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n",
        "",
        0,
    ),
    (
        "seq 20 > f; tail -n 3 f",
        "18\n19\n20\n",
        "",
        0,
    ),
    (
        "seq 20 > f; tail -n +18 f",
        "18\n19\n20\n",
        "",
        0,
    ),
    (
        "seq 20 > f; tail -c 6 f",
        "19\n20\n",
        "",
        0,
    ),
    (
        "seq 20 > f; tail -c +48 f",
        "\n20\n",
        "",
        0,
    ),
    (
        "seq 20 > f; seq 3 > g; tail -n 2 f g",
        "==> f <==\n19\n20\n\n==> g <==\n2\n3\n",
        "",
        0,
    ),
    (
        "seq 20 > f; seq 3 > g; tail -q -n 1 f g",
        "20\n3\n",
        "",
        0,
    ),
    (
        "seq 20 > f; tail -v -n 1 f",
        "==> f <==\n20\n",
        "",
        0,
    ),
    (
        "seq 5 > f; tail -n 0 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "tail nope; echo rc=$?",
        "rc=1\n",
        "tail: cannot open 'nope' for reading: No such file or directory\n",
        0,
    ),
    (
        "seq 20 > f; tail -n x f; echo rc=$?",
        "rc=1\n",
        "tail: invalid number of lines: 'x'\n",
        0,
    ),
    (
        "seq 20 > f; tail -3 f",
        "18\n19\n20\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\0c\\0' > f; tail -z -n 1 f | od -c | head -1",
        "0000000   c  \\0\n",
        "",
        0,
    ),
    (
        "seq 20 > f; tail -n 3 < f",
        "18\n19\n20\n",
        "",
        0,
    ),
    (
        "seq 5 > f; tail -c 0 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "seq 5 > f; tail -n -2 f",
        "4\n5\n",
        "",
        0,
    ),
    (
        "seq 5 > f; tail --lines=2 f",
        "4\n5\n",
        "",
        0,
    ),
    (
        "mkdir d; tail d; echo rc=$?",
        "rc=1\n",
        "tail: error reading 'd': Is a directory\n",
        0,
    ),
    (
        "seq 5 > f; tail -c 2K f | wc -c",
        "10\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; tail -c 2 f; echo",
        "bc\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -n 1 f nope; echo rc=$?",
        "==> f <==\n3\nrc=1\n",
        "tail: cannot open 'nope' for reading: No such file or directory\n",
        0,
    ),
    (
        "seq 3 > f; tail --bytes=+2 f",
        "\n2\n3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -f --pid=999999 f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -F --pid=999999 -n 1 f; echo rc=$?",
        "3\nrc=0\n",
        "",
        0,
    ),
    (
        "tail -f nope; echo rc=$?",
        "rc=1\n",
        "tail: cannot open 'nope' for reading: No such file or directory\n"
        "tail: no files remaining\n",
        0,
    ),
    (
        "mkdir d; tail -f d; echo rc=$?",
        "rc=1\n",
        "tail: error reading 'd': Is a directory\n"
        "tail: d: cannot follow end of this type of file; giving up on this name\n"
        "tail: no files remaining\n",
        0,
    ),
    (
        "seq 3 | tail -f -n 1; echo rc=$?",
        "3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail --retry -n 1 f; echo rc=$?",
        "3\nrc=0\n",
        "tail: warning: --retry ignored; --retry is useful only when following\n",
        0,
    ),
    (
        "seq 3 > f; tail --pid=1 -n 1 f; echo rc=$?",
        "3\nrc=0\n",
        "tail: warning: PID ignored; --pid=PID is useful only when following\n",
        0,
    ),
    (
        "seq 3 > f; tail -s 0.1 -n 1 f; echo rc=$?",
        "3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -s x -f f; echo rc=$?",
        "rc=1\n",
        "tail: invalid number of seconds: 'x'\n",
        0,
    ),
    (
        "seq 3 > f; tail --max-unchanged-stats=x -f f; echo rc=$?",
        "rc=1\n",
        "tail: invalid maximum number of unchanged stats between opens: 'x'\n",
        0,
    ),
    (
        "seq 3 > f; tail --pid=x -f f; echo rc=$?",
        "rc=1\n",
        "tail: invalid PID: 'x'\n",
        0,
    ),
    (
        "seq 3 > f; tail -n 1 -c 2 f",
        "3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -c 2 -n 1 f",
        "3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -c +x f; echo rc=$?",
        "rc=1\n",
        "tail: invalid number of bytes: '+x'\n",
        0,
    ),
    (
        "seq 3 > f; tail -n 99999999999999999999 f",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -c 99999999999999999999 f | wc -c",
        "6\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -n +0 f",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -c +0 f",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -n 1 f f",
        "==> f <==\n3\n\n==> f <==\n3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -n 1 - < f",
        "3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -n 1 -- - f < f",
        "==> standard input <==\n3\n\n==> f <==\n3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -1 f",
        "3\n",
        "",
        0,
    ),
    (
        "seq 3 > f; tail -n 2 --zero-terminated f | od -c | head -1",
        "0000000   1  \\n   2  \\n   3  \\n\n",
        "",
        0,
    ),
    (
        "seq 10 > f; tail -n 2 --quiet f",
        "9\n10\n",
        "",
        0,
    ),
    (
        "seq 10 > f; tail -n 2 --silent f f",
        "9\n10\n9\n10\n",
        "",
        0,
    ),
    (
        "seq 10 > f; tail -n 2 --verbose f",
        "==> f <==\n9\n10\n",
        "",
        0,
    ),
    (
        "seq 10 > f; tail --follow=name --pid=999999 -n 1 f; echo rc=$?",
        "10\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 10 > f; tail --follow=descriptor --pid=999999 -n 1 f; echo rc=$?",
        "10\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 10 > f; tail --follow=bogus f; echo rc=$?",
        "rc=1\n",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        0,
    ),
    (
        "seq 10 > f; tail -n 1 nope f; echo rc=$?",
        "==> f <==\n10\nrc=1\n",
        "tail: cannot open 'nope' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\nb' > f; tail -n 1 f; echo",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; tail -c 1 f | od -c | head -1",
        "0000000  \\n\n",
        "",
        0,
    ),
    (
        "printf '' > f; tail -n 3 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "seq 100000 > f; tail -n 2 f",
        "99999\n100000\n",
        "",
        0,
    ),
    (
        "seq 100000 > f; tail -c 7 f",
        "100000\n",
        "",
        0,
    ),
    (
        "seq 100000 > f; tail -n +99999 f",
        "99999\n100000\n",
        "",
        0,
    ),
    (
        "seq 100000 | tail -n 2",
        "99999\n100000\n",
        "",
        0,
    ),
    (
        "seq 100000 | tail -c 7",
        "100000\n",
        "",
        0,
    ),
    (
        "seq 100000 | tail -n +99999",
        "99999\n100000\n",
        "",
        0,
    ),
    (
        "stat; echo rc=$?",
        "rc=1\n",
        "stat: missing operand\nTry 'stat --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; tail -f < d; echo rc=$?",
        "rc=1\n",
        (
            "tail: error reading 'standard input': Is a directory\n"
            "tail: 'standard input': cannot follow end of this type of "
            "file; giving up on this name\n"
            "tail: no files remaining\n"
        ),
        0,
    ),
    (
        "mkdir d; tail -c1 -f < d; echo rc=$?",
        "rc=1\n",
        "tail: error reading 'standard input': Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf 'x\\n' > f; tail -c1 f d nosuch; echo rc=$?",
        ("==> f <==\n\n\n==> d <==\nrc=1\n"),
        "tail: error reading 'd': Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf 'x\\n' > f; tail -c1 - f < d; echo rc=$?",
        ("==> standard input <==\nrc=1\n"),
        "tail: error reading 'standard input': Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf 'x\\n' > f; tail -n +2 - f < d; echo rc=$?",
        ("==> standard input <==\n\n==> f <==\nrc=1\n"),
        "tail: error reading 'standard input': Is a directory\n",
        0,
    ),
    (
        "mkdir d; tail -f - nosuch < d; echo rc=$?",
        ("==> standard input <==\nrc=1\n"),
        (
            "tail: error reading 'standard input': Is a directory\n"
            "tail: 'standard input': cannot follow end of this type of "
            "file; giving up on this name\n"
            "tail: cannot open 'nosuch' for reading: "
            "No such file or directory\n"
            "tail: no files remaining\n"
        ),
        0,
    ),
    (
        "mkdir d; tail -f --retry < d; echo rc=$?",
        "rc=1\n",
        (
            "tail: warning: --retry only effective for the initial open\n"
            "tail: error reading 'standard input': Is a directory\n"
            "tail: 'standard input': cannot follow end of this type of file\n"
            "tail: no files remaining\n"
        ),
        0,
    ),
    (
        "mkdir 'a b'; tail -f 'a b'; echo rc=$?",
        "rc=1\n",
        (
            "tail: error reading 'a b': Is a directory\n"
            "tail: 'a b': cannot follow end of this type of "
            "file; giving up on this name\n"
            "tail: no files remaining\n"
        ),
        0,
    ),
    (
        "mkdir d; printf 'x\\n' > f; timeout 0.5 tail -f f - < d; echo rc=$?",
        ("==> f <==\nx\n\n==> standard input <==\nrc=124\n"),
        (
            "tail: error reading 'standard input': Is a directory\n"
            "tail: 'standard input': cannot follow end of this type of "
            "file; giving up on this name\n"
        ),
        0,
    ),
    (
        "mkdir d; printf 'x\\n' > f; tail -c1 -f d nosuch f; echo rc=$?",
        ("==> d <==\nrc=1\n"),
        "tail: error reading 'd': Is a directory\n",
        0,
    ),
    (
        "mkdir d; tail -c0 -f < d; echo rc=$?",
        "rc=1\n",
        "tail: error reading 'standard input': Is a directory\n",
        0,
    ),
    (
        "mkdir d; tail -f nosuch - < d; echo rc=$?",
        ("==> standard input <==\nrc=1\n"),
        (
            "tail: cannot open 'nosuch' for reading: "
            "No such file or directory\n"
            "tail: error reading 'standard input': Is a directory\n"
            "tail: 'standard input': cannot follow end of this type of "
            "file; giving up on this name\n"
            "tail: no files remaining\n"
        ),
        0,
    ),
    (
        "mkdir d e; printf 'x\\n' > f; timeout 0.5 tail -f d e f; echo rc=$?",
        ("==> d <==\n\n==> e <==\n\n==> f <==\nx\nrc=124\n"),
        (
            "tail: error reading 'd': Is a directory\n"
            "tail: d: cannot follow end of this type of "
            "file; giving up on this name\n"
            "tail: error reading 'e': Is a directory\n"
            "tail: e: cannot follow end of this type of "
            "file; giving up on this name\n"
        ),
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' | tail +2; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2 f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2l f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'abcdef' > f; tail +3c f; echo; echo rc=$?",
        "cdef\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '%s\\n' 1 2 3 4 5 6 7 8 9 10 11 12 > f; tail + f; echo rc=$?",
        "10\n11\n12\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; printf 'a\\nb\\n' > g; tail "
        "+2 f g; echo rc=$?",
        "==> f <==\n1\n2\n3\n\n==> g <==\na\nb\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -n 1 +2 f; echo rc=$?",
        "==> f <==\n3\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2 -q f; echo rc=$?",
        "1\n2\n3\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -q +2 f; echo rc=$?",
        "1\n2\n3\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; printf 'x\\n' > +2; tail +2 f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'x\\ny\\n' > +2; tail +2; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2b f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2x f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "tail: cannot open '+2x' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +0 f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +1 f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +9 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -- +2 f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2 -- f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' | tail +2 -; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +99999999999999999999 f; echo rc=$?",
        "rc=1\n",
        "tail: invalid number: '+99999999999999999999': Num"
        "erical result out of range\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2 f f; echo rc=$?",
        "==> f <==\n1\n2\n3\n\n==> f <==\n1\n2\n3\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 f f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2c f; echo rc=$?",
        "\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2 -n 1 f; echo rc=$?",
        "==> f <==\n3\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +2 -c 1 f; echo rc=$?",
        "==> f <==\n\nrc=1\n",
        "tail: cannot open '+2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail + 2 f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "tail: cannot open '+' for reading: No such file or directory\n"
        "tail: cannot open '2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail +-2 f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "tail: cannot open '+-2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2l f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'abcdef' > f; tail -3c f; echo; echo rc=$?",
        "def\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2b f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2x f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 -q f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -q -2 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 -n 1 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -n 1 -2 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 -- f; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -- -2 f; echo rc=$?",
        "==> f <==\n1\n2\n3\nrc=1\n",
        "tail: cannot open '-2' for reading: No such file or directory\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' | tail -2 -; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' | tail -2; echo rc=$?",
        "2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2q f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -q2 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 f -q; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 -q -v f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -1 -2 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 1\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -12 f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -99999999999999999999 f; echo rc=$?",
        "rc=1\n",
        "tail: invalid number: '-99999999999999999999': Num"
        "erical result out of range\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -c f; echo rc=$?",
        "rc=1\n",
        "tail: invalid number of bytes: 'f'\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -l f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -b f; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 f g; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -v -2 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 --verbose f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail --verbose -2 f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2c -q f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2c f f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -0 f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > f; tail -2 f --; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail +c f | wc -c; echo rc=$?",
        "8884\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail +l f | wc -l; echo rc=$?",
        "1991\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail +b f | wc -c; echo rc=$?",
        "3774\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2 -- | wc -l; echo rc=$?",
        "0\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail -x2 f; echo rc=$?",
        "rc=1\n",
        "tail: invalid option -- 'x'\n"
        "Try 'tail --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -x -2 f; echo rc=$?",
        "rc=1\n",
        "tail: invalid option -- 'x'\n"
        "Try 'tail --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2 -x f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail --bogus -2 f; echo rc=$?",
        "rc=1\n",
        "tail: unrecognized option '--bogus'\n"
        "Try 'tail --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2 --bogus f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2 --bogus; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail +2 --bogus; echo rc=$?",
        "rc=1\n",
        "tail: unrecognized option '--bogus'\n"
        "Try 'tail --help' for more information.\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2c f | wc -c; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail +1996l f; echo rc=$?",
        "1996\n1997\n1998\n1999\n2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2B f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2k f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2fl f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2ff f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -2cl f; echo rc=$?",
        "rc=1\n",
        "tail: option used in invalid context -- 2\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -02 f; echo rc=$?",
        "1999\n2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail +02 f | wc -l; echo rc=$?",
        "1999\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail -18446744073709551615 f | wc -l; echo rc=$?",
        "2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail -18446744073709551616 f | wc -l; echo rc=$?",
        "0\nrc=0\n",
        "tail: invalid number: '-18446744073709551616': Num"
        "erical result out of range\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -36028797018963968b f | wc -l; echo rc=$?",
        "0\nrc=0\n",
        "tail: invalid number: '-36028797018963968b'\n",
        0,
    ),
    (
        "seq 1 2000 > f; tail -n 99999999999999999999 f | wc -l; echo rc=$?",
        "2000\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 > f; tail - f | wc -l; echo rc=$?",
        "13\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 2000 | tail - | wc -l; echo rc=$?",
        "10\nrc=0\n",
        "",
        0,
    ),
    # GNU's option loop checks each value as it takes it and stops at the
    # first word getopt refuses, so a bad value typed before that word is
    # the one refused; typed after it, or valid, the word is.
    (
        "tail --follow= --nope",
        "",
        "tail: ambiguous argument '' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --follow=bogus --follow=name",
        "",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --follow=bogus --follow=name --nope",
        "",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --follow=bogus --nope",
        "",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --follow=bogus -n",
        "",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --follow=bogus -n x",
        "",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --follow=name --nope",
        "",
        "tail: unrecognized option '--nope'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --max-unchanged-stats=x --nope",
        "",
        "tail: invalid maximum number of unchanged stats between opens: 'x'\n",
        1,
    ),
    (
        "tail --nope --follow=bogus",
        "",
        "tail: unrecognized option '--nope'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail --pid=x --nope",
        "",
        "tail: invalid PID: 'x'\n",
        1,
    ),
    (
        "tail -c x --nope",
        "",
        "tail: invalid number of bytes: 'x'\n",
        1,
    ),
    (
        "tail -c y -n x",
        "",
        "tail: invalid number of bytes: 'y'\n",
        1,
    ),
    (
        "tail -f --follow=bogus --nope",
        "",
        "tail: invalid argument 'bogus' for '--follow'\n"
        "Valid arguments are:\n"
        "  - 'descriptor'\n"
        "  - 'name'\n"
        "Try 'tail --help' for more information.\n",
        1,
    ),
    (
        "tail -f -n x --nope",
        "",
        "tail: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "tail -n 1 -n x",
        "",
        "tail: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "tail -n x --follow=bogus",
        "",
        "tail: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "tail -n x --nope",
        "",
        "tail: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "tail -n x -c y",
        "",
        "tail: invalid number of lines: 'x'\n",
        1,
    ),
    (
        "tail -s x --nope",
        "",
        "tail: invalid number of seconds: 'x'\n",
        1,
    ),
    (
        "tail -s x --pid=y",
        "",
        "tail: invalid number of seconds: 'x'\n",
        1,
    ),
    (
        "printf 'a\\n' | tail --follow=name -f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' | tail -f --follow=name",
        "",
        "tail: cannot follow '-' by name\n",
        1,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_TAIL)
async def test_tail_answers_as_gnu_coreutils_does(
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


def test_an_integer_count_reaches_the_scan_as_its_digits():
    """A caller's flags may hold a count as an integer, which tail's scan
    reads as the digits a line would have typed."""
    assert _flags({"lines": 2}).counts.lines == 2


@pytest.mark.asyncio
async def test_tail_on_a_redirected_file_reads_its_end_and_leaves_it_read():
    """GNU's tail seeks a regular file on its input to the records it
    prints and leaves the offset at the end."""
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("seq 30000 > /data/f; seq 10 > /data/t")
        io = await ws.shell(
            "{ tail -n 2; echo cat:; cat; } < /data/f; "
            "{ head -n 1 > /dev/null; tail -n 3; } < /data/t; "
            "{ head -c 2 > /dev/null; tail -c 4; echo '|'; cat; } < /data/t; "
            "tail -n 1 /data/t - < /data/f"
        )
        assert await io.stdout_str() == (
            "29999\n30000\ncat:\n8\n9\n10\n\n10\n|\n"
            "==> /data/t <==\n10\n\n==> standard input <==\n30000\n"
        )
    finally:
        await ws.close()


class _Unreadable(RAMVFS):
    """A RAM mount whose ``f`` stats as a file but refuses its reads, as a
    host file the process may not read does."""

    def read(self, path, offset=0, size=None):
        if path.virtual.endswith("/f"):
            return _refused(path)
        return super().read(path, offset, size)


async def _refused(path):
    raise eacces(path)


# tail opens an operand before it prints from a byte past its end, as GNU's
# does, so a file it may not read fails there rather than printing nothing
# and exiting 0; a count of 0 opens nothing, as GNU's does not either.
@pytest.mark.asyncio
async def test_a_start_past_the_end_still_opens_the_file():
    vfs = _Unreadable()
    await vfs.write(PathSpec.from_str_path("/f"), b"abc\n")
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "tail -c +100 /data/f; echo rc=$?; tail -c +2000000 /data/f; "
            "echo rc=$?; tail -c +2 /data/f; echo rc=$?; tail -c 0 /data/f; "
            "echo rc=$?"
        )
        assert await io.stdout_str() == "rc=1\nrc=1\nrc=1\nrc=0\n"
        assert await io.stderr_str() == (
            "tail: cannot open '/data/f' for reading: Permission denied\n" * 3
        )
    finally:
        await ws.close()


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


# A redirect's file the line removes, or renames another over, while tail
# reads it in windows: the rest comes from the descriptor, which still
# reads the file, so tail prints all it promised, as GNU's does.
@pytest.mark.asyncio
@pytest.mark.parametrize("lose", ["rm /data/big", "mv /data/other /data/big"])
async def test_tail_reads_on_through_a_redirect_whose_file_loses_its_name(
    lose,
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "seq 1 600000 > /data/big; echo other > /data/other; "
            f"tail -c +1 < /data/big | {{ read -N 1 x; {lose}; cat; }} "
            "| cksum; seq 1 600000 | tail -c +2 | cksum"
        )
        first, second = (await io.stdout_str()).splitlines()
        assert first == second
    finally:
        await ws.close()
