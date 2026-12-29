import asyncio
from collections.abc import AsyncIterator
from contextlib import aclosing, suppress
from dataclasses import replace
from types import SimpleNamespace
from typing import cast

import pytest

from mirage.commands.builtin.generic.tail.tail import parse_flags, tail_generic
from mirage.commands.builtin.generic.tail.types import TailFlags
from mirage.commands.config import Context
from mirage.errors.fs import efbig
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.stream import close_quietly
from mirage.io.types import IOResult
from mirage.shell.console import Channel
from mirage.types import (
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
from tests.commands.builtin.generic.tail.conftest import Growing as _Growing
from tests.e2e.s3_mock import patch_s3_multi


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


async def _tail_generic(paths, ctx, *args, **kwargs):
    parsed = parse_flags(ctx.flags)
    assert isinstance(parsed, TailFlags)
    return await tail_generic(parsed, paths, ctx, *args, **kwargs)


def _paths(*names: str) -> list[PathSpec]:
    return [
        PathSpec(
            vfs_path=mount_key(n, ""), virtual=n, directory="/d", resolved=True
        )
        for n in names
    ]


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
async def test_follow_prints_what_a_file_gains_and_notes_truncation():
    fs = _Growing({"/d/log": b"l1\nl2\n"})
    stream, io = await _tail_generic(
        _paths("/d/log"), _follow_opts(), fs.stat, fs.read, fs.read_range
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
        _paths("/d/log"), _follow_opts(), fs.stat, fs.read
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
        _paths("/d/log"), _follow_opts(), fs.stat, fs.read, fs.read_range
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
    stream, io = await _tail_generic(_paths("/d/log"), ctx, fs.stat, fs.read)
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
        _paths("/d/log"), _follow_opts(lines="+2"), fs.stat, read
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
        _paths("/d/log", "/d/other"), _follow_opts(**count), fs.stat, read
    )
    assert b"".join(await _drain_for(stream, 0.1)) == b"==> /d/log <==\na\n"
    assert io.stderr == b"tail: error reading '/d/log': File too large\n"
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_follow_prints_a_repeated_operand_once_per_occurrence():
    fs = _Growing({"/d/f": b"l1\n"})
    stream, _ = await _tail_generic(
        _paths("/d/f", "/d/f"),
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
    # writes the name it was given. Mirrored in follow.test.ts.
    name = "/d/x" + chr(0xDCFF)
    fs = _Growing({name: b"l1\n"})
    stream, _ = await _tail_generic(
        _paths(name),
        _follow_opts(verbose=True),
        fs.stat,
        fs.read,
        fs.read_range,
    )
    chunks = await _drain_for(stream, 0.06)
    assert b"".join(chunks) == b"==> /d/x\xff <==\nl1\n"


@pytest.mark.asyncio
async def test_follow_name_with_retry_waits_for_a_directory_to_be_replaced():
    # Pinned on coreutils 9.7: `tail -F dir` reports the directory
    # without giving up, keeps the name, and announces `has become
    # accessible` once a file stands there.
    fs = _Growing({"/d/dir": None})
    stream, io = await _tail_generic(
        _paths("/d/dir"),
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
async def test_follow_switches_headers_as_files_take_turns():
    fs = _Growing({"/d/p": b"p\n", "/d/q": b"q\n"})
    stream, _ = await _tail_generic(
        _paths("/d/p", "/d/q"),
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
        _paths("/d/f"), _follow_opts(), fs.stat, fs.read, fs.read_range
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
@pytest.mark.parametrize("missing", [True, False])
async def test_follow_name_only_reports_a_missing_file_for_a_fs_error(missing):
    fs = _Growing({"/d/f": b"a\n"})

    async def read_range(p, offset, size):
        if offset:
            if missing:
                raise FileNotFoundError(p.virtual)
            raise RuntimeError("broken reader")
        async for chunk in fs.read_range(p, offset, size):
            yield chunk

    stream, io = await _tail_generic(
        _paths("/d/f"),
        _follow_opts(follow="name", sleep_interval="0"),
        fs.stat,
        fs.read,
        read_range,
    )
    assert stream is not None
    async with aclosing(stream), asyncio.timeout(5):
        assert await anext(stream) == b"a\n"
        fs.data["/d/f"] = b"a\nb\n"
        if not missing:
            with pytest.raises(RuntimeError, match="broken reader"):
                await anext(stream)
            return
        assert await anext(stream, None) is None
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
