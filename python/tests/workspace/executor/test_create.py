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
"""The one place a shell redirect opens a file for writing.

Both `echo x > f` and `exec > f` route here, so the mode a fresh file
gets is decided once: 0666 masked by the session's umask, and left alone
under the default mask because a fresh file already renders as 644.
"""

import asyncio

import pytest

from mirage.io.constants import SPOOL_MEMORY_LIMIT
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import materialize
from mirage.shell.descriptors import FileDescription
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.create import (
    FileWriters,
    create_file,
    opened_stat,
    write_description,
)
from mirage.workspace.session.session import SessionState


class _Dispatch:
    def __init__(self, exists: bool) -> None:
        self.exists = exists
        self.calls: list[tuple[str, dict]] = []

    async def __call__(self, op: str, scope: PathSpec, **kwargs):
        self.calls.append((op, kwargs))
        if op == "stat" and not self.exists:
            raise FileNotFoundError(2, "No such file or directory")
        return None, None

    @property
    def ops(self) -> list[str]:
        return [op for op, _ in self.calls]


@pytest.mark.asyncio
async def test_default_umask_never_probes_or_sets_a_mode():
    dispatch = _Dispatch(exists=False)
    await create_file(
        dispatch, SessionState("s"), PathSpec.from_str_path("/data/f"), b"x"
    )
    assert dispatch.ops == ["write"]


@pytest.mark.asyncio
async def test_a_created_file_takes_the_masked_mode():
    dispatch = _Dispatch(exists=False)
    session = SessionState("s")
    session.umask = 0o077
    await create_file(
        dispatch, session, PathSpec.from_str_path("/data/f"), b"x"
    )
    assert dispatch.ops == ["stat", "write", "setattr"]
    assert dispatch.calls[-1][1]["mode"] == 0o600


@pytest.mark.asyncio
async def test_an_existing_file_keeps_its_mode():
    dispatch = _Dispatch(exists=True)
    session = SessionState("s")
    session.umask = 0o077
    await create_file(
        dispatch, session, PathSpec.from_str_path("/data/f"), b"x"
    )
    assert dispatch.ops == ["stat", "write"]


@pytest.mark.asyncio
async def test_both_redirect_forms_agree_end_to_end():
    """The reason this module exists: the rule used to be private to the
    plain-redirect path, so `exec > f` created a 644 file where
    `echo x > f` created a 600 one."""
    ws = Workspace({"data": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(
        "umask 077; echo z > /data/p; "
        "( exec > /data/e; echo z ); "
        "stat -c '%a %n' /data/p /data/e"
    )
    assert (await io.stdout_str()) == "600 /data/p\n600 /data/e\n"
    await ws.close()


async def _a_block_then_a_byte():
    yield b"a" * SPOOL_MEMORY_LIMIT
    yield b"b"


@pytest.mark.asyncio
async def test_a_failed_write_leaves_the_offset_after_what_landed():
    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if kwargs.get("admit_only"):
            return None, None
        if op == "stat":
            return FileStat(name="f", size=1 << 30, type=FileType.FILE), None
        if op == "pwrite":
            assert kwargs["offset"] == 3
            async for _ in kwargs["data"]:
                pass
            kwargs["report"].bytes = SPOOL_MEMORY_LIMIT - 7
            raise OSError(28, "No space left on device")
        return None, None

    file = FileDescription(
        PathSpec.from_str_path("/data/f"), opened=True, offset=3
    )
    with pytest.raises(OSError):
        await write_description(
            dispatch, SessionState("s"), file, _a_block_then_a_byte()
        )
    assert file.offset == 3 + SPOOL_MEMORY_LIMIT - 7


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "size,ops", [(0, ["stat", "write"]), (5, ["stat", "pwrite"])]
)
async def test_a_first_write_into_an_empty_file_lands_as_one_stream(size, ops):
    calls: list[str] = []

    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if kwargs.get("admit_only"):
            return None, None
        calls.append(op)
        if op == "stat":
            return FileStat(name="f", size=size, type=FileType.FILE), None
        if op in ("write", "pwrite"):
            await materialize(kwargs["data"])
        return None, None

    file = FileDescription(PathSpec.from_str_path("/data/f"), opened=True)
    await write_description(
        dispatch, SessionState("s"), file, _a_block_then_a_byte()
    )
    assert calls == ops
    assert file.offset == SPOOL_MEMORY_LIMIT + 1


@pytest.mark.asyncio
async def test_a_second_first_write_meanwhile_takes_the_windows():
    ops: list[str] = []
    release = asyncio.Event()

    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if kwargs.get("admit_only"):
            return None, None
        ops.append(op)
        if op == "stat":
            return FileStat(name="f", size=0, type=FileType.FILE), None
        if op == "write":
            await release.wait()
        if op in ("write", "pwrite"):
            await materialize(kwargs["data"])
        return None, None

    first = FileDescription(PathSpec.from_str_path("/data/f"), opened=True)
    second = FileDescription(PathSpec.from_str_path("/data/f"), opened=True)
    writing = asyncio.create_task(
        write_description(
            dispatch, SessionState("s"), first, _a_block_then_a_byte()
        )
    )
    while "write" not in ops:
        await asyncio.sleep(0)
    try:
        await asyncio.wait_for(
            write_description(dispatch, SessionState("s"), second, b"ab"), 5
        )
    finally:
        release.set()
    await writing
    assert ops == ["stat", "write", "pwrite"]
    assert (first.offset, second.offset) == (SPOOL_MEMORY_LIMIT + 1, 2)


@pytest.mark.asyncio
async def test_a_failed_first_write_leaves_the_offset_at_what_landed():
    landed = 0

    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if kwargs.get("admit_only"):
            return None, None
        nonlocal landed
        if op == "stat":
            return FileStat(name="f", size=landed, type=FileType.FILE), None
        if op == "write":
            async for part in kwargs["data"]:
                landed += len(part)
                raise OSError(28, "No space left on device")
        return None, None

    file = FileDescription(PathSpec.from_str_path("/data/f"), opened=True)
    with pytest.raises(OSError):
        await write_description(
            dispatch, SessionState("s"), file, _a_block_then_a_byte()
        )
    assert 0 < file.offset == landed


async def _endless():
    while True:
        yield b"a"


async def _refusing_dispatch(op: str, scope: PathSpec, **kwargs):
    if op in ("write", "append") and not kwargs.get("admit_only"):
        await close_quietly(kwargs["data"])
        raise PermissionError(13, "Permission denied")
    return None, None


@pytest.mark.asyncio
@pytest.mark.parametrize("append", [False, True])
async def test_a_write_refused_unread_closes_what_feeds_it(append):
    closed: list[bool] = []

    async def close() -> None:
        closed.append(True)

    file = FileDescription(PathSpec.from_str_path("/data/f"), append=append)
    with pytest.raises(PermissionError):
        await write_description(
            _refusing_dispatch,
            SessionState("s"),
            file,
            OutputStream(_endless(), close),
        )
    assert closed == [True]


@pytest.mark.asyncio
async def test_an_opened_stat_asks_the_name_the_file_has_until_kept():
    # Opening asks nothing. Each ask stats the name the file has now,
    # which a rename moves. Once kept, every ask gets what was kept, and
    # the file has no name to be read by.
    asked: list[str] = []

    async def dispatch(op, path, **kwargs):
        asked.append(f"{op} {path.virtual}")
        return FileStat(name="f", type=FileType.FILE, size=len(asked)), None

    fstat = opened_stat(dispatch, PathSpec.from_str_path("/data/f"), None)
    assert asked == []
    first = await fstat()
    fstat.where = PathSpec.from_str_path("/data/g")
    named = fstat.named()
    second = await fstat()
    fstat.keep(second)
    fstat.keep(None)
    third = await fstat()
    assert asked == ["stat /data/f", "stat /data/g"]
    assert [row.size for row in (first, second, third) if row] == [1, 2, 2]
    assert named is not None and named.virtual == "/data/g"
    assert fstat.named() is None


@pytest.mark.asyncio
async def test_an_opened_stat_names_the_file_its_links_lead_to():
    async def dispatch(op, path, **kwargs):
        return FileStat(name="f", type=FileType.FILE, size=1), None

    def follow(path: str) -> str:
        return path.replace("/data/link", "/data/real")

    fstat = opened_stat(dispatch, PathSpec.from_str_path("/data/link"), follow)
    assert fstat.where.virtual == "/data/real"


@pytest.mark.asyncio
async def test_an_opened_stat_answers_none_where_nothing_does():
    async def dispatch(op, path, **kwargs):
        raise FileNotFoundError(path.virtual)

    fstat = opened_stat(dispatch, PathSpec.from_str_path("/data/gone"), None)
    assert await fstat() is None


def _measured(
    found: FileStat, *, warm: bool = False, now: FileStat | None = None
):
    asked: list[str] = []

    async def dispatch(op, path, **kwargs):
        if kwargs.get("warm"):
            asked.append("warm")
            return (True if warm else None), None
        if kwargs.get("fresh"):
            asked.append("fresh")
            return (found if now is None else now), None
        asked.append(op)
        return found, None

    return dispatch, asked


@pytest.mark.asyncio
async def test_an_opened_stat_vouches_for_a_length_the_backend_still_gives():
    found = FileStat(name="f", type=FileType.FILE, size=5, mode=0o644)
    dispatch, asked = _measured(found)
    fstat = opened_stat(dispatch, PathSpec.from_str_path("/data/f"), None)
    assert await fstat.size() == 5
    assert asked == ["stat", "warm", "fresh"]


# A named pipe on a disk stats as a file of size zero with permission
# bits; a file the cache holds reads as that copy; a listing's size can
# be older than the file. None of them is a length to seek by.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "found,warm,now",
    [
        (
            FileStat(name="p", type=FileType.FILE, size=0, mode=0o644),
            False,
            None,
        ),
        (FileStat(name="f", type=FileType.FILE, size=5), True, None),
        (
            FileStat(name="f", type=FileType.FILE, size=5),
            False,
            FileStat(name="f", type=FileType.FILE, size=8),
        ),
        (FileStat(name="d", type=FileType.DIRECTORY), False, None),
        (FileStat(name="f", type=FileType.FILE, size=None), False, None),
    ],
)
async def test_an_opened_stat_vouches_for_no_length_it_cannot_trust(
    found, warm, now
):
    dispatch, _ = _measured(found, warm=warm, now=now)
    fstat = opened_stat(dispatch, PathSpec.from_str_path("/data/f"), None)
    assert await fstat.size() is None


@pytest.mark.asyncio
async def test_an_opened_stat_vouches_for_no_length_once_kept():
    found = FileStat(name="f", type=FileType.FILE, size=5)
    dispatch, asked = _measured(found)
    fstat = opened_stat(dispatch, PathSpec.from_str_path("/data/f"), None)
    fstat.keep(found)
    assert await fstat.size() is None
    assert asked == []


@pytest.mark.asyncio
async def test_a_write_that_waited_past_the_end_goes_straight_to_its_file():
    # A write still waiting for its turn as the level lets its files go
    # does not claim one: nothing would let that go again.
    session = SessionState(session_id="t")
    file = FileDescription(PathSpec.from_str_path("/data/f"), append=True)
    dispatch = _Dispatch(exists=True)
    files = FileWriters(dispatch, session)
    async with file.writing:
        late = asyncio.ensure_future(files.write(file, b"late\n"))
        await asyncio.sleep(0)
        await files.finish()
    await late
    assert file.emit is None
    assert not files.busy
    assert [op for op, _ in dispatch.calls] == ["append"]


@pytest.mark.asyncio
async def test_a_job_that_outlives_the_statement_goes_on_into_its_file():
    # What the job writes joins the stream the statement has open on the
    # file, and goes straight into the file once the statement has ended.
    landed: list[bytes] = []
    joined, over = asyncio.Event(), asyncio.Event()

    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if op == "append":
            landed.append(await materialize(kwargs["data"]))
        return None, None

    async def output():
        yield b"one\n"
        joined.set()
        await over.wait()
        yield b"two\n"

    session = SessionState(session_id="t")
    file = FileDescription(PathSpec.from_str_path("/data/f"), append=True)
    files = FileWriters(dispatch, session)
    await files.write(file, b"statement\n")
    job = asyncio.ensure_future(
        write_description(dispatch, session, file, output())
    )
    await joined.wait()
    await files.finish()
    over.set()
    await job
    assert landed == [b"statement\none\n", b"two\n"]


@pytest.mark.asyncio
async def test_a_cancel_waits_for_what_a_commit_has_taken():
    # A command stopped as an op of the line commits its file (`{ echo a;
    # wc -l < f; } > f`) leaves there all it had written, and still stops.
    landed: list[bytes] = []
    writing, go = asyncio.Event(), asyncio.Event()

    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if op == "append":
            writing.set()
            await go.wait()
            landed.append(await materialize(kwargs["data"]))
        return None, None

    file = FileDescription(PathSpec.from_str_path("/data/f"), append=True)
    files = FileWriters(dispatch, SessionState(session_id="t"))
    await files.write(file, b"taken\n")
    held = asyncio.ensure_future(files.hold(file))
    await writing.wait()
    held.cancel()
    await asyncio.sleep(0)
    assert not held.done()
    go.set()
    with pytest.raises(asyncio.CancelledError):
        await held
    assert landed == [b"taken\n"]


@pytest.mark.asyncio
@pytest.mark.parametrize("unsized", [FileNotFoundError(), RuntimeError()])
async def test_a_descriptor_stays_put_when_its_store_has_no_size(unsized):
    # A long write that fails, and the look at where it stopped does too:
    # the write's own error is told, and a later one goes on from where it
    # began, not over the start of the file.
    file = FileDescription(PathSpec.from_str_path("/data/f"), offset=4)
    cut = RuntimeError("cut off")
    failed = asyncio.Event()

    async def dispatch(op: str, scope: PathSpec, **kwargs):
        if op == "append":
            async for _ in kwargs["data"]:
                failed.set()
                raise cut
        if op == "stat" and failed.is_set():
            raise unsized
        return FileStat(name="f", size=4, type=FileType.FILE), None

    files = FileWriters(dispatch, SessionState(session_id="t"))
    await files.write(file, b"one\n")
    await failed.wait()
    await files.write(file, b"two\n")
    await files.finish()
    assert files.failure == (file, cut)
    assert file.offset == 4


# Mirage's own words, for a mount that is full: what a redirect onto the
# file says. The descriptor stays where the store stopped, so what fits
# still lands.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        (
            "exec 3>&1 > f; head -c 200 /dev/zero; echo rc=$? >&3; echo on "
            ">&3",
            "rc=1\non\n",
        ),
        (
            "exec 3> f; head -c 200 /dev/zero >&3; echo rc=$?; echo on >&3; "
            "echo rc=$?; cat f",
            "rc=1\nrc=0\non\n",
        ),
        (
            "exec 3> f; echo a >&3; head -c 200 /dev/zero >&3; echo rc=$?; "
            "echo on >&3; cat f",
            "rc=1\na\non\n",
        ),
        (
            "exec 3>> f; echo a >&3; head -c 200 /dev/zero >&3; echo rc=$?; "
            "echo on >&3; cat f",
            "rc=1\na\non\n",
        ),
        (
            "exec 3<> f; head -c 200 /dev/zero >&3; echo rc=$?; echo on >&3; "
            "cat f",
            "rc=1\non\n",
        ),
    ],
)
async def test_a_file_that_takes_no_more_fails_the_statement_alone(line, said):
    ws = Workspace({"/data": RAMVFS(capacity=100)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert await io.stdout_str() == said
        assert await io.stderr_str() == (
            "bash: line 1: f: Disk quota exceeded\n"
        )
    finally:
        await ws.close()


LIVE_FILES = [
    (
        "( exec > f; for i in 1 2; do echo $i; until [ -e go ]; do sleep "
        ".01; done; done ) & until [ -s f ]; do sleep .01; done; cat f; "
        "touch go; wait; cat f",
        "1\n1\n2\n",
        "",
        0,
    ),
    (
        "( exec > f; for i in 1 2 3; do echo $i; if [ $i = 2 ]; then touch "
        "up; sleep 100; fi; done ) & until [ -e up ]; do sleep .01; done; "
        "kill $!; wait 2> /dev/null; cat f",
        "1\n2\n",
        "",
        0,
    ),
    (
        "exec 3>&1 > f; { echo a; wc -c < f >&3; echo b; }; cat f >&3",
        "2\na\nb\n",
        "",
        0,
    ),
    (
        "exec 3>&1 > f; { echo a; mv f g; echo b; }; cat g >&3; ls f >&3 "
        "2> /dev/null || echo gone >&3",
        "a\nb\ngone\n",
        "",
        0,
    ),
    (
        "exec 3>&1 > f; { echo aa; : > f; echo b; }; tr '\\0' . < f >&3",
        "...b\n",
        "",
        0,
    ),
    (
        "exec 3>&1 > f; { echo a; rm f; echo b; }; ls f >&3 2> /dev/null "
        "|| echo gone >&3",
        "gone\n",
        "",
        0,
    ),
    (
        "exec 3>&1 > f; { echo a; echo c >> f; echo b; }; cat f >&3",
        "a\nb\n",
        "",
        0,
    ),
    (
        "exec 3>&1 >> f; { echo a; echo c >> f; echo b; }; cat f >&3",
        "a\nc\nb\n",
        "",
        0,
    ),
    (
        "exec 3>&1 > f 2>&1; { echo a; echo e >&2; tail -n 1 f >&3; echo "
        "b; }; cat f >&3",
        "e\na\ne\nb\n",
        "",
        0,
    ),
    (
        "exec 3> f; { echo a; echo b >&3; wc -c < f >&2; echo c; } >&3; cat f",
        "a\nb\nc\n",
        "4\n",
        0,
    ),
    (
        "exec 3> f; for i in 1 2; do echo $i; tail -n 1 f >&2; done >&3; "
        "cat f",
        "1\n2\n",
        "1\n2\n",
        0,
    ),
    (
        "( exec 3> f; { echo a; until [ -e go ]; do sleep .01; done; } >&3 "
        ") & until [ -s f ]; do sleep .01; done; cat f; touch go; wait",
        "a\n",
        "",
        0,
    ),
    (
        'exec 3>&1 > >(while read l; do echo "$l" > got; done); { echo a; '
        "until [ -e got ]; do sleep .01; done; cat got >&3; }",
        "a\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; cat f; echo b >&2; } 2> f; cat f",
        "a\na\nb\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; mv f g; echo b >&2; } 2> f; cat g; ls f 2> "
        "/dev/null || echo gone",
        "a\nb\ngone\n",
        "",
        0,
    ),
    (
        "{ echo a; echo e >&2; cat g; echo b; } > f 2> g; cat f g",
        "a\ne\nb\ne\n",
        "",
        0,
    ),
    (
        "for i in 1 2; do echo $i >&2; cat f; done 2> f",
        "1\n1\n2\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; { echo b >&2; } 2>> f; echo c >&2; } 2> f; cat f",
        "a\nc\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; exec 2> g; echo b >&2; cat f; } 2> f; cat f g",
        "a\na\nb\n",
        "",
        0,
    ),
    (
        "{ { until [ -e go ]; do sleep .01; done; echo late >&2; } & echo "
        "now >&2; } 2> f; cat f; touch go; wait; cat f",
        "now\nnow\nlate\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; until [ -e go ]; do sleep .01; done; } 2> f & until "
        "[ -s f ]; do sleep .01; done; cat f; touch go; wait",
        "a\n",
        "",
        0,
    ),
]


# A file an `exec` or a redirect has open takes each write as it is made,
# so the line's own commands, and a reader beside it, find it there.
# Outputs from bash 5.2 (debian:stable-slim).
@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), LIVE_FILES)
async def test_a_file_takes_each_write_as_it_is_made(
    line, stdout, stderr, status
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        async with asyncio.timeout(10):
            io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
